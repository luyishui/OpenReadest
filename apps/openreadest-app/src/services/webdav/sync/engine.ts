import { v4 as uuidv4 } from 'uuid';
import { AppService } from '@/types/system';
import { Book } from '@/types/book';
import { isTauriAppPlatform } from '@/services/environment';
import { WebDavClient } from '../client/WebDavClient';
import {
  WebDavProfile,
  WebDavConflictItem,
  WebDavSyncLogItem,
  WebDavSyncProgress,
} from '../models';
import { computeLocalFingerprint, LocalFingerprint } from './fingerprint';
import { mergeWebDavJsonContent } from './contentMerge';
import { stripDeviceLocalFieldsFromJsonText } from './deviceFields';
import {
  areLocalFingerprintsEqual,
  createEmptyWebDavSyncState,
  buildDeviceWebDavSyncBase,
  buildSharedWebDavSyncPublishState,
  dropRemovedSyncEntries,
  hasLocalAuthoritativeMarker,
  isLocalAuthoritativeOwner,
  isLocalAuthoritativeOwnerOnly,
  mergeWebDavSyncStates,
  stripLocalAuthoritativeMarker,
  toDeviceLocalWebDavSyncState,
  toSharedWebDavSyncState,
  upgradeLegacyLocalState,
  WebDavSyncStateEntry,
  WebDavSyncStateRemoteFingerprint,
  WebDavSyncStateV1,
} from './state';
import {
  getLocalSyncStatePath,
  getRemoteBookPaths,
  getRemoteLibraryPath,
  getRemoteSyncStatePath,
  getLocalBookPaths,
  getLocalLibraryPath,
  READEST_WEBDAV_BOOKS_DIR,
  READEST_WEBDAV_ROOT_DIRNAME,
  READEST_WEBDAV_SYSTEM_DIR,
} from './paths';
import { StatisticsDb } from '@/services/statistics/statisticsDb';
import {
  STATISTICS_SYNC_KEY,
  syncStatisticsWithWebDav,
} from '@/services/statistics/statisticsSync';
import { WORD_NOTES_SYNC_KEY, syncWordNotesWithWebDav } from './wordNotesSync';

type SyncCallbacks = {
  onProgress?: (progress: WebDavSyncProgress) => void;
  onLog?: (log: WebDavSyncLogItem) => void;
};

type SyncControl = {
  shouldPause?: () => boolean;
  waitUntilResumed?: () => Promise<void>;
  shouldCancel?: () => boolean;
};

/**
 * 远端探测（PROPFIND）的兜底间隔。
 * 增量短路：对"本地未变且远端指纹已知"的条目，在 remoteProbeAt 之后的时间窗内
 * 跳过 PROPFIND，直接信任状态里缓存的远端指纹；超过窗口后强制重新探测，
 * 保证远端被其他设备/外部工具改动时仍可被检测（检测延迟 ≤ 本间隔）。
 * 0 表示关闭短路（每轮全量探测），测试与手动严格场景可用。
 */
export const DEFAULT_REMOTE_PROBE_INTERVAL_MS = 30 * 60 * 1000;

const normalizeEtag = (value?: string | null): string | undefined => {
  if (!value) return undefined;
  const normalized = value.replace(/^W\//, '').replace(/^"|"$/g, '');
  return normalized || undefined;
};

// RFC 7232：If-Match 必须携带带双引号的强 ETag（如 "abc123"）。服务器下发的
// ETag（PROPFIND getetag / PUT 响应头）经解析归一后是裸值，历史状态文件里存
// 的也可能是裸值；已含引号则原样使用，否则包上引号。真实服务器把 ETag 当
// 不透明字符串比较，发送裸值在严格校验的服务器上会失败。
const formatIfMatch = (etag?: string | null): string | undefined => {
  if (!etag) return undefined;
  return /^".*"$/s.test(etag) ? etag : `"${etag}"`;
};

const safeJsonParse = <T>(text: string): T | null => {
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
};

// 进程级"远端目录已确保存在"缓存：避免每轮对每个书目目录重复 MKCOL
//（真实服务器对已存在目录返回 405，客户端视为成功——但每轮 N×3 次往返
// 与 PROPFIND 同量级，是网络大头之一）。按 服务器+根路径+目录 维度缓存，
// 仅在 mkcol 成功（含 405=已存在）后写入；远端目录被整体删除时，后续
// PUT 会失败并上报（失败可见），不再依赖 MKCOL 隐式自愈。
const ensuredRemoteDirs = new Set<string>();
const remoteDirCacheKey = (profile: WebDavProfile, dir: string) =>
  `${profile.serverUrl}|${profile.remotePath ?? ''}|${dir}`;

// 墓碑清扫专用的"同一文件"判定：删除是不可逆操作，要求有证据相同才删。
// areLocalFingerprintsEqual 对"两端都缺"返回 true（常规同步语义），这里反过来：
// 两端必须至少有一对可比字段（md5 优先、size 兜底）且相等，才认为当前文件就是
// 墓碑删除时的那个文件；指纹不一致或不可比（含旧墓碑没有 local 指纹）→ 无法
// 证明同一文件 → 一律按复活处理（宁留不删，数据安全优先）。
const isSameLocalFileAsTombstone = (
  tombstoneLocal: WebDavSyncStateEntry['local'],
  current: WebDavSyncStateEntry['local'],
): boolean => {
  if (!tombstoneLocal || !current) return false;
  const comparable =
    (!!tombstoneLocal.md5 && !!current.md5) ||
    (typeof tombstoneLocal.size === 'number' && typeof current.size === 'number');
  if (!comparable) return false;
  return areLocalFingerprintsEqual(tombstoneLocal, current);
};

const areRemoteFingerprintsEqual = (
  a?: WebDavSyncStateEntry['remote'],
  b?: WebDavSyncStateEntry['remote'],
): boolean => {
  if (!a && !b) return true;
  if (!a || !b) return false;
  if (a.etag && b.etag) return a.etag === b.etag;
  if (a.lastModified && b.lastModified) return a.lastModified === b.lastModified;
  if (typeof a.size === 'number' && typeof b.size === 'number') return a.size === b.size;
  return false;
};

const parseHttpDateMs = (value?: string): number | undefined => {
  if (!value) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
};

// 合并并列时优先保留带「远端不可信」标记的条目（见 mergeWebDavSyncStates）：
// 主动清除/改写标记时，updatedAt 必须严格大于原条目，否则同一毫秒内清掉的标记
// 会被写侧重读合并重新加回来。
const bumpUpdatedAt = (entry?: WebDavSyncStateEntry): number =>
  Math.max(Date.now(), (entry?.updatedAt ?? 0) + 1);

// 放弃标记后条目只剩 updatedAt（例如本设备只从共享状态继承了 marker、没有任何
// 自己的 local/remote 基准）：空条目没有信息量，留着会以新的 updatedAt 参与
// 后续合并排序，直接把 key 移除并记入 removedKeys（发布视图里也一并移除）。
const isEmptySyncEntry = (entry: WebDavSyncStateEntry): boolean =>
  Object.keys(entry).every((key) => key === 'updatedAt');

/**
 * 放弃「远端不可信」标记（远端已被其他设备修复/改写/删除，标记前提不再成立）。
 * 返回新的 baseEntry（条目被移除时为空对象），调用方据此继续走正常判断流程。
 */
const abandonLocalAuthoritativeMarker = (
  state: WebDavSyncStateV1,
  itemKey: string,
  baseEntry: WebDavSyncStateEntry,
  removedKeys?: Set<string>,
): WebDavSyncStateEntry => {
  const abandoned: WebDavSyncStateEntry = {
    ...stripLocalAuthoritativeMarker(baseEntry),
    updatedAt: bumpUpdatedAt(baseEntry),
  };
  if (isEmptySyncEntry(abandoned)) {
    delete state.entries[itemKey];
    removedKeys?.add(itemKey);
    return {};
  }
  state.entries[itemKey] = abandoned;
  return abandoned;
};

const pickNewestSide = (conflict: WebDavConflictItem): 'local' | 'remote' => {
  const localAt = conflict.local?.observedAt;
  const remoteAt = parseHttpDateMs(conflict.remote?.lastModified);
  if (typeof localAt !== 'number' && typeof remoteAt !== 'number') return 'local';
  if (typeof localAt !== 'number') return 'remote';
  if (typeof remoteAt !== 'number') return 'local';
  return localAt >= remoteAt ? 'local' : 'remote';
};

const ensureRemoteDirsForFile = async (
  client: WebDavClient,
  profile: WebDavProfile,
  remoteFilePath: string,
) => {
  const parts = remoteFilePath.split('/').filter(Boolean);
  if (parts.length <= 1) return;
  const dirs = parts.slice(0, -1);
  let current = '';
  for (const dir of dirs) {
    current = current ? `${current}/${dir}` : dir;
    const cacheKey = remoteDirCacheKey(profile, `/${current}`);
    if (ensuredRemoteDirs.has(cacheKey)) continue;
    const result = await client.mkcol(`/${current}`);
    if (result.ok || result.status === 405) ensuredRemoteDirs.add(cacheKey);
  }
};

const ensureRemoteRoot = async (client: WebDavClient, profile: WebDavProfile) => {
  for (const dir of [
    `/${READEST_WEBDAV_ROOT_DIRNAME}`,
    `/${READEST_WEBDAV_BOOKS_DIR}`,
    `/${READEST_WEBDAV_SYSTEM_DIR}`,
  ]) {
    const cacheKey = remoteDirCacheKey(profile, dir);
    if (ensuredRemoteDirs.has(cacheKey)) continue;
    const result = await client.mkcol(dir);
    if (result.ok || result.status === 405) ensuredRemoteDirs.add(cacheKey);
  }
};

const uploadLocalFile = async (
  client: WebDavClient,
  appService: AppService,
  localPath: string,
  remotePath: string,
  options?: { ifMatch?: string },
) => {
  if (!isJsonPath(localPath) && isTauriAppPlatform()) {
    // 原生流式上传不支持 If-Match（tauriUpload 无条件头通道）；条件覆盖由
    // JSON/内存路径承担，流式路径仅用于非 JSON 书文件（不需要 If-Match 语义）。
    const absolutePath = await appService.resolveFilePath(localPath, 'Books');
    return client.putFileFromPath(remotePath, absolutePath);
  }

  if (!isJsonPath(localPath)) {
    // Web 非 JSON 书文件：直接上传原始 File/Blob，由 fetch 按需读取，避免整体读入
    // ArrayBuffer 导致大文件内存峰值/截断（#8）。上传后由调用方校验远端大小。
    const file = await appService.openFile(localPath, 'Books');
    return client.put(remotePath, file);
  }

  const data = (await appService.readFile(
    localPath,
    'Books',
    isJsonPath(localPath) ? 'text' : 'binary',
  )) as string | ArrayBuffer;
  if (typeof data === 'string') {
    // Part 4.3：JSON 出网前剥离设备本地字段（filePath 等不出网）。本地指纹
    // 始终按原始文件计算，远端指纹来自剥离后内容的 ETag，二者分开记录，
    // 剥离不会引入重传抖动。注意按远端路径判定 library.json（本地路径是
    // 相对 Books 目录的裸文件名，不含 Books/ 前缀）。
    const body = new TextEncoder().encode(stripSyncJson(remotePath, data));
    return client.put(remotePath, body, {
      contentType: 'application/json; charset=utf-8',
      ifMatch: options?.ifMatch,
    });
  }
  return client.put(remotePath, data);
};

const downloadRemoteFile = async (
  client: WebDavClient,
  appService: AppService,
  localPath: string,
  remotePath: string,
) => {
  const dirPath = localPath.split('/').slice(0, -1).join('/');
  if (dirPath) {
    await appService.createDir(dirPath, 'Books', true).catch(() => {});
  }

  if (!isJsonPath(localPath) && isTauriAppPlatform()) {
    const absolutePath = await appService.resolveFilePath(localPath, 'Books');
    return client.getFileToPath(remotePath, absolutePath);
  }

  const res = await client.get(remotePath);
  if (!res.ok || !res.data) return res;
  let content: string | ArrayBuffer = res.data;
  if (isJsonPath(localPath)) {
    // Part 4.3：远端 JSON 落地前剥离设备残留字段——旧远端数据可能携带
    // 其他设备的 filePath，不能把 A 设备的本地路径写进 B 设备。
    // （按远端路径判定 library.json，本地是裸文件名，见 uploadLocalFile。）
    content = stripSyncJson(remotePath, new TextDecoder().decode(res.data));
  }
  await appService.writeFile(localPath, 'Books', content);
  return { ok: true, status: res.status, headers: res.headers };
};

/**
 * 远端探测结果的三态语义：found / missing / unknown。
 * 仅 404/410（或明确 not found）才可判定"远端不存在"；网络失败、5xx、
 * 认证失败、超时等一律按 unknown 处理——把瞬时故障误判为"远端不存在"
 * 会触发本地删除并写墓碑（与 P1-2 本地读失败判定同族语义，数据安全优先）。
 */
type RemoteProbeResult =
  | { kind: 'missing' }
  | { kind: 'found'; fingerprint: WebDavSyncStateRemoteFingerprint }
  | { kind: 'unknown'; status?: number; error?: string };

const NOT_FOUND_STATUSES = new Set([404, 410]);

const readRemoteFingerprint = async (
  client: WebDavClient,
  remotePath: string,
): Promise<RemoteProbeResult> => {
  let remoteList;
  try {
    remoteList = await client.propfind(remotePath, { depth: '0' });
  } catch (error) {
    // 客户端通常把网络错误折叠为 ok:false（status 0），这里兜底防御
    return { kind: 'unknown', error: (error as Error).message || '远端探测失败' };
  }
  if (!remoteList.ok) {
    if (NOT_FOUND_STATUSES.has(remoteList.status)) return { kind: 'missing' };
    return { kind: 'unknown', status: remoteList.status, error: remoteList.error };
  }
  const resource = remoteList.data?.find((item) => !item.isCollection);
  return resource
    ? {
        kind: 'found',
        fingerprint: {
          etag: resource.etag,
          lastModified: resource.lastModified,
          size: resource.contentLength,
        },
      }
    : { kind: 'missing' };
};

const readLocalState = async (appService: AppService): Promise<WebDavSyncStateV1> => {
  const path = getLocalSyncStatePath();
  const exists = await appService.exists(path, 'Settings').catch(() => false);
  if (!exists) return createEmptyWebDavSyncState();
  const text = (await appService.readFile(path, 'Settings', 'text')) as string;
  const parsed = safeJsonParse<WebDavSyncStateV1>(text);
  if (!parsed || parsed.version !== 1) return createEmptyWebDavSyncState();
  return parsed;
};

const writeLocalState = async (appService: AppService, state: WebDavSyncStateV1): Promise<void> => {
  const path = getLocalSyncStatePath();
  const dirPath = path.split('/').slice(0, -1).join('/');
  if (dirPath) {
    await appService.createDir(dirPath, 'Settings', true).catch(() => {});
  }
  await appService.writeFile(path, 'Settings', JSON.stringify(state));
};

/**
 * 远端同步状态读取结果的三态语义：
 * - unknown=false：读到了合法的 v1 状态，或远端确实还没有状态文件
 *   （404/410 = 合法空状态）；
 * - unknown=true：GET 网络失败/5xx/认证失败，以及 200 但响应体为空（传输
 *   截断/存储损坏）、JSON 损坏、版本不兼容（未来版本客户端写入）——本轮对
 *   远端已有状态一无所知。
 * 把未知失败或损坏状态误判为空状态会让 stateDirty 恒真，末轮把 local-only
 * 状态写回远端，其他设备的指纹/墓碑全部丢失（与 readRemoteFingerprint 的
 * "探测失败 ≠ 远端不存在"同族语义，数据安全优先）。
 */
type RemoteStateReadResult = {
  state: WebDavSyncStateV1;
  unknown: boolean;
  status?: number;
  error?: string;
};

const readRemoteState = async (client: WebDavClient): Promise<RemoteStateReadResult> => {
  const res = await client.get(getRemoteSyncStatePath());
  if (!res.ok) {
    if (NOT_FOUND_STATUSES.has(res.status)) {
      return { state: createEmptyWebDavSyncState(), unknown: false };
    }
    return {
      state: createEmptyWebDavSyncState(),
      unknown: true,
      status: res.status,
      error: res.error,
    };
  }
  if (!res.data) {
    // 200 但响应体为空（传输截断/存储损坏）：不是合法空状态——按 unknown
    // 处理，本轮不回写同步状态。只有 404/410 才是合法空状态（见上）。
    return {
      state: createEmptyWebDavSyncState(),
      unknown: true,
      error: '远端同步状态文件为空',
    };
  }
  const text = new TextDecoder().decode(res.data);
  const parsed = safeJsonParse<WebDavSyncStateV1>(text);
  if (!parsed || parsed.version !== 1) {
    // 200 但 JSON 损坏或版本不兼容（未来版本客户端写入的状态）：覆写会清掉
    // 其他设备的指纹/墓碑，按 unknown 处理（复用既有的"本轮不回写"链路）。
    return {
      state: createEmptyWebDavSyncState(),
      unknown: true,
      error: '远端同步状态文件损坏或版本不兼容',
    };
  }
  return { state: parsed, unknown: false };
};

/**
 * 写入前重读远端共享状态（仅在写路径使用）：读不到/损坏时返回 state=null，
 * 调用方必须放弃本次写入——整份 JSON 覆盖会把其他设备的指纹与标记抹掉。
 */
const readSharedStateForWrite = async (
  client: WebDavClient,
): Promise<
  | { state: WebDavSyncStateV1; etag?: string; reason?: undefined }
  | { state: null; etag?: undefined; reason: string }
> => {
  const res = await client.get(getRemoteSyncStatePath());
  if (!res.ok) {
    if (NOT_FOUND_STATUSES.has(res.status)) {
      return { state: createEmptyWebDavSyncState() };
    }
    return {
      state: null,
      reason: res.error || `读取远端同步状态失败（${res.status || '未知错误'}）`,
    };
  }
  if (!res.data) return { state: null, reason: '远端同步状态文件为空' };
  const parsed = safeJsonParse<WebDavSyncStateV1>(new TextDecoder().decode(res.data));
  if (!parsed || parsed.version !== 1) {
    return { state: null, reason: '远端同步状态文件损坏或版本不兼容' };
  }
  return { state: parsed, etag: normalizeEtag(res.headers.get('etag')) };
};

/**
 * 共享状态写入（P1-4/P1-5）：绝不无条件 PUT 整份 JSON。
 * 1. 写入前重读远端状态，做条目级合并（mergeWebDavSyncStates）：本轮未处理的
 *    remote-only 条目（其他设备的活条目）原样保留，本设备更新过的条目按
 *    updatedAt 胜出——旧快照回写不会再抹掉刚发布的「远端不可信」标记。
 * 2. 带 If-Match 条件写；412 说明读后被并发改写，重读合并后重试一次。
 * 服务器不支持 If-Match 时忽略该头，退化为合并后的普通写入（仍保留条目级合并）。
 * removedKeys：本轮被主动删除的条目（墓碑复活等）。合并会把远端残留的旧墓碑
 * 重新加回来，所以每次合并（含 412 重试）后都要再删一次。
 */
const writeRemoteState = async (
  client: WebDavClient,
  profile: WebDavProfile,
  state: WebDavSyncStateV1,
  removedKeys?: Iterable<string>,
): Promise<{ ok: boolean; status: number; headers: Headers; error?: string }> => {
  const path = getRemoteSyncStatePath();
  await ensureRemoteDirsForFile(client, profile, path);
  const ourEntries = toSharedWebDavSyncState(state);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const current = await readSharedStateForWrite(client);
    if (!current.state) {
      return { ok: false, status: 0, headers: new Headers(), error: current.reason };
    }
    // 本设备本轮视图优先（含同毫秒并列）：它刚由最新探测/上传/标记结果构建；
    // 远端 current 只用于补齐本轮未处理的条目。
    const publish = mergeWebDavSyncStates(ourEntries, current.state);
    // 重读合并/412 重试会把要移除的条目又加回来：每次合并后按本轮删除集再删一次。
    dropRemovedSyncEntries(publish, ourEntries, removedKeys);
    const bytes = new TextEncoder().encode(JSON.stringify(publish));
    const res = await client.put(path, bytes, {
      contentType: 'application/json; charset=utf-8',
      ifMatch: formatIfMatch(current.etag),
    });
    if (res.ok) return res;
    if (res.status !== 412 || attempt > 0) return res;
    // 并发写入：远端状态在读取后已被改写，重读 + 重新合并后再试一次。
  }
  return { ok: false, status: 412, headers: new Headers(), error: '同步状态被并发修改' };
};

/**
 * P0：上传成功（PUT 2xx）但上传后校验失败（大小不一致 / 无法验证）后的状态收敛。
 *
 * 此时远端就是本次 PUT 写入的对象，可能被截断；也可能是 PROPFIND 瞬时 5xx
 * （远端其实完好）——两种情况都不能证明远端内容可信，但也都不能证明远端坏到
 * 可以丢弃。因此**绝不删除远端对象**：DELETE 既会抹掉可能完好/其他设备刚写入的
 * 新版本（P0），又会让对端看到「远端缺失」后重传它的旧版本，造成回滚；封面等
 * 非书目二进制被删还会级联触发对端的墓碑删除。
 *
 * 改为写一个共享的「远端不可信」标记（localAuthoritativeAt + 两个指纹）：
 * - 标记永不过期：只要标记存在，任何 syncMode/冲突策略/设备都禁止下载该 key，
 *   直到一次校验通过的上传清除它；
 * - 标记后 LOCAL_AUTHORITATIVE_TTL_MS 内，只有标记方（本设备基准与当前内容都等于
 *   localAuthoritativeLocal）可以上传修复；超过窗口后任何有本地副本的设备都可以
 *   上传修复（标记方设备丢失/长期离线不会永久卡死）；
 * - 修复前必须重新探测远端，并和 localAuthoritativeRemote 比对（PUT ETag 或上传后
 *   PROPFIND 结果）；远端已不是那个坏对象则放弃标记走正常流程；
 * - localAuthoritativeAt 只在首次标记时写入，重复失败不刷新（窗口以首次失败为基准）；
 * - 绝不写 deletedAt：墓碑会被清扫流程当成远端删除，反过来删本地文件；
 * - 标记随共享状态发布（toSharedWebDavSyncState），其他设备同样受保护。
 */
const markLocalAuthoritativeAfterFailedUpload = (
  state: WebDavSyncStateV1,
  itemKey: string,
  baseEntry: WebDavSyncStateEntry,
  localFingerprint: LocalFingerprint | null,
  probedRemote?: WebDavSyncStateRemoteFingerprint,
): void => {
  const now = Date.now();
  // 保护标记只用于活条目：即使 baseEntry 意外带墓碑字段，也不能让标记条目
  // 进入墓碑清扫流程（那会反向删除本地文件）。
  const {
    deletedAt: _deletedAt,
    observed: _observed,
    localAuthoritativeAt: _localAuthoritativeAt,
    localAuthoritativeLocal: _localAuthoritativeLocal,
    localAuthoritativeRemote: _localAuthoritativeRemote,
    unverified: _unverified,
    // 本次无法识别坏对象时这两个字段都不能留旧值：remote 由下方按本次证据重建。
    local: _local,
    remote: _remote,
    ...liveBase
  } = baseEntry;
  const markerLocal = localFingerprint ?? baseEntry.local;
  // P1-3：坏远端指纹只记录**本次**真的识别到的对象（PUT ETag 或上传后 PROPFIND）。
  // 本次无法识别（无 ETag + 后置 PROPFIND 失败）时清空 localAuthoritativeRemote
  // 与 remote，保持标记存续（只禁下载、允许修复）。绝不回退到上一轮的旧指纹：
  // 那个对象已被本次 PUT 覆盖，下一轮探测到新坏对象 R2 ≠ R1 会被误判成「别人已
  // 改写」而放弃标记，各设备随后就会下载 R2。也不回退 baseEntry.remote（上传前
  // 的旧基准，不是本次写入的对象）。
  const markerRemote = probedRemote;
  state.entries[itemKey] = {
    ...liveBase,
    ...(markerLocal ? { local: markerLocal } : {}),
    ...(markerRemote ? { remote: markerRemote } : {}),
    localAuthoritativeAt:
      typeof baseEntry.localAuthoritativeAt === 'number' ? baseEntry.localAuthoritativeAt : now,
    ...(markerLocal ? { localAuthoritativeLocal: markerLocal } : {}),
    ...(markerRemote ? { localAuthoritativeRemote: markerRemote } : {}),
    // 严格晚于原条目：同毫秒并列合并优先保留带标记的条目（见 mergeWebDavSyncStates）。
    updatedAt: Math.max(now, (baseEntry.updatedAt ?? 0) + 1),
    remoteProbeAt: now,
  };
};

// 条目集合的稳定签名：按 key 排序后比较，避免对象键顺序差异造成「恒 dirty」的
// 无意义回写（条目级内容相同即视为一致）。
const stateEntriesSignature = (state: WebDavSyncStateV1): string =>
  JSON.stringify(Object.entries(state.entries).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

// 同步方向：both 为双向收敛（自动同步/全量同步）；upload/download 为手动单向传输，
// 只沿指定方向搬运文件，绝不删除任何一端的文件，也不应用墓碑（#18/#20）。
export type WebDavSyncMode = 'upload' | 'download' | 'both';

export const syncWebDavSelection = async (
  appService: AppService,
  profile: WebDavProfile,
  options: {
    books: Book[];
    includeBookFiles?: boolean;
    includeConfig?: boolean;
    includeCovers?: boolean;
    includeLibrary?: boolean;
    /**
     * 阅读统计（System/statistics.json）行级合并同步，默认开启；调用方按
     * 「启用阅读统计」设置传入 false 即跳过。dryRun 时不同步。
     */
    includeStatistics?: boolean;
    /** Include cross-book word notes in a bidirectional sync. */
    includeWordNotes?: boolean;
    dryRun?: boolean;
    /**
     * 远端探测兜底间隔（毫秒）。默认 DEFAULT_REMOTE_PROBE_INTERVAL_MS（30 分钟）；
     * 传 0 关闭增量短路（每轮都对每个条目 PROPFIND）。见
     * DEFAULT_REMOTE_PROBE_INTERVAL_MS 的说明。
     */
    remoteProbeIntervalMs?: number;
    // 同步方向，默认 both。手动上传/下载入口必须显式传入单向模式。
    direction?: WebDavSyncMode;
  },
  callbacks?: SyncCallbacks,
  control?: SyncControl,
): Promise<{ conflicts: WebDavConflictItem[]; failures: WebDavSyncLogItem[] }> => {
  const client = new WebDavClient({
    serverUrl: profile.serverUrl,
    rootPath: profile.remotePath,
    username: profile.username,
    password: profile.password,
    allowInsecureTls: profile.allowInsecureTls,
    allowInsecureHttp: profile.allowInsecureHttp,
  });

  await ensureRemoteRoot(client, profile);

  const localStateRaw = await readLocalState(appService);
  // 旧版本地状态（缺 localFormat）里活条目的 local 指纹可能混有其它设备的配对，
  // 必须先在读取后立即升级成 unverified，由下方条目循环按当前本地文件校验后才
  // 可作为本设备基准。若跳过这一步，buildDeviceWebDavSyncBase 会把
  // localFormat: 2 直接写回本地，下一次读取再也识别不出这些不可信指纹，旧状态
  // 就会被当成本设备自己的同步基准（并可能以 observed 墓碑的形式发布给其它设备）。
  const localState = upgradeLegacyLocalState(localStateRaw);
  const remoteStateRead = await readRemoteState(client);
  const remoteState = remoteStateRead.state;
  const state = buildDeviceWebDavSyncBase(localState, remoteState);

  const includeLibrary = options.includeLibrary ?? true;
  const includeBookFiles = options.includeBookFiles ?? true;
  const includeConfig = options.includeConfig ?? true;
  const includeCovers = options.includeCovers ?? true;
  const includeStatistics = (options.includeStatistics ?? true) && !options.dryRun;
  const includeWordNotes = (options.includeWordNotes ?? false) && !options.dryRun;
  const syncMode: WebDavSyncMode = options.direction ?? 'both';

  // 书目文件条目额外携带该书在本地书架（library.json）中的存活状态：
  // 「移除设备副本」（deleteAction:'local'）只删 bookFile、保留书架活条目，
  // 文件缺失不等于本地删除——localDeletion 判定必须以 bookDeletedAt 为准，
  // 见下方 localDeletion 的注释。
  const items: Array<{
    key: string;
    localPath?: string;
    remotePath: string;
    bookDeletedAt?: number | null;
  }> = [];

  if (includeLibrary) {
    items.push({
      key: 'Books/library.json',
      localPath: getLocalLibraryPath(),
      remotePath: getRemoteLibraryPath(),
    });
  }

  for (const book of options.books) {
    const local = getLocalBookPaths(book);
    const remote = getRemoteBookPaths(book);
    if (includeBookFiles) {
      items.push({
        key: `Books/${local.bookFile}`,
        localPath: local.bookFile,
        remotePath: remote.bookFile,
        bookDeletedAt: book.deletedAt,
      });
    }
    if (includeCovers) {
      items.push({
        key: `Books/${local.coverFile}`,
        localPath: local.coverFile,
        remotePath: remote.coverFile,
      });
    }
    if (includeConfig) {
      items.push({
        key: `Books/${local.configFile}`,
        localPath: local.configFile,
        remotePath: remote.configFile,
      });
    }
  }

  const progress: WebDavSyncProgress = {
    totalItems: items.length + (includeStatistics ? 1 : 0) + (includeWordNotes ? 1 : 0),
    completedItems: 0,
    failedItems: 0,
  };
  callbacks?.onProgress?.(progress);

  const conflicts: WebDavConflictItem[] = [];
  const failures: WebDavSyncLogItem[] = [];
  const log = (
    direction: 'upload' | 'download',
    path: string,
    status: WebDavSyncLogItem['status'],
    message?: string,
  ) => {
    const item = {
      id: uuidv4(),
      timestamp: Date.now(),
      direction,
      path,
      status,
      message,
    };
    if (status === 'failed') {
      failures.push(item);
      progress.failedItems = (progress.failedItems ?? 0) + 1;
    }
    callbacks?.onLog?.(item);
  };

  // 远端状态读取失败（非 404）：本轮对远端已有状态一无所知。数据条目照常
  // 同步（每条有各自的探测容错），但状态持久化在末轮整体跳过——见函数尾部。
  if (remoteStateRead.unknown) {
    log(
      'download',
      getRemoteSyncStatePath(),
      'failed',
      `读取远端同步状态失败（${remoteStateRead.status || remoteStateRead.error || '未知错误'}），本轮不回写同步状态`,
    );
  }

  // 本轮被主动删除的条目（墓碑复活等）：发布视图里必须一并移除。
  const removedKeys = new Set<string>();

  let stateDirty =
    // 与升级前的原始本地状态比较：升级本身（unverified 标记 + localFormat）也要
    // 落盘，未在本轮处理的条目才能带着标记等待下次校验，而不是被直接当成可信基准。
    // 比较「本地实际会落盘的内容」而不是内存状态：从共享状态继承来、不属于本设备
    // 的标记只在内存里生效，不能被算成待落盘的本地变化。
    JSON.stringify(toDeviceLocalWebDavSyncState(state)) !== JSON.stringify(localStateRaw);

  if (!options.dryRun) {
    // 墓碑清理的作用域：墓碑可经共享状态文件（webdav-sync-state.json）到达
    // 从未做过全量同步的设备——该设备的本地 library.json 尚未墓碑化。此时若
    // 按全量 entries 清理，一次"只勾选部分书籍"的手动同步就会物理删除未选中
    // 书籍的本地文件，而 library.json 未同步更新 → 书架出现死链（点开报错），
    // 直到下次全量同步才自愈。因此非全量同步（includeLibrary:false）把清理
    // 限制在本次同步条目集合内：选中的书自身带墓碑照常应用删除；未选中条目
    // 的删除传播延迟到下一次全量同步，与 library.json 的收口保持原子。
    // 全量同步（includeLibrary:true）保持全局清理不变。
    // （resolveWebDavConflicts 不经过本循环，无此问题。）
    const selectedKeys = new Set(items.map((i) => i.key));
    for (const [key, entry] of Object.entries(state.entries)) {
      if (!entry.deletedAt || !key.startsWith('Books/')) continue;
      // 单向手动传输不应用墓碑：删除传播只属于双向收敛。
      if (syncMode !== 'both') continue;
      if (!includeLibrary && !selectedKeys.has(key)) continue;
      const localPath = key.slice('Books/'.length);

      // 本地存在时区分"删除前的旧文件"与"删除后重新导入的文件"，任一即复活：
      // - 文件修改时间晚于墓碑时间 → 重新导入 → 复活（清除墓碑，让正常流程重新上传）
      // - 无法获取修改时间（web 平台/JSON 文件）或读取失败（IO 抖动）→ 保守复活，
      //   宁可保留本地文件也不误删（数据安全优先）
      // - 墓碑携带的删除前 local 指纹与当前指纹不一致（或不可比）→ 不是删除时
      let localFingerprint: LocalFingerprint | null = null;
      try {
        localFingerprint = await computeLocalFingerprint(appService, localPath, 'Books');
      } catch {
        // 本地读取失败（IO 抖动/权限）：本地状态未知，整条目跳过——绝不能
        // 落到「fingerprint=null 继续往下走远端删除」，否则一次瞬时 stat
        // 失败就会把远端备份删掉（数据安全优先）。
        continue;
      }
      const revived =
        !!localFingerprint &&
        (typeof localFingerprint.modifiedAt !== 'number' ||
          localFingerprint.modifiedAt > entry.deletedAt ||
          !isSameLocalFileAsTombstone(entry.local, localFingerprint));
      if (revived) {
        delete state.entries[key];
        removedKeys.add(key);
        stateDirty = true;
        continue;
      }

      if (localFingerprint) {
        // 删除前的旧文件 → 应用删除
        try {
          await appService.deleteFile(localPath, 'Books');
          log('download', key, 'completed', '已应用远端删除墓碑');
        } catch (error) {
          log('download', key, 'failed', (error as Error).message || '本地删除失败');
          continue;
        }
      } else {
        // 本地已无该文件：远端删除传播只在「本地确实删了文件」或全量收敛时
        // 才允许。此处不做远端删除——非全量同步里这可能是用户在下载页勾选
        // 了带墓碑的书（意图是下载而非删除），墓碑经状态合并而来时远端可能
        // 仍有文件；删除传播交给条目循环按下载/上传语义处理。
        continue;
      }

      const remoteDeletedAt = remoteState.entries[key]?.deletedAt ?? 0;
      if (remoteDeletedAt < entry.deletedAt) {
        const remotePath = `${READEST_WEBDAV_ROOT_DIRNAME}/${key}`;
        const remoteDelete = await client.delete(remotePath);
        if (!remoteDelete.ok && remoteDelete.status !== 404) {
          log('upload', key, 'failed', remoteDelete.error || '远端删除失败');
        }
      }
    }
  }

  for (const item of items) {
    while (control?.shouldPause?.() && control?.waitUntilResumed && !control?.shouldCancel?.()) {
      await control.waitUntilResumed();
    }
    if (control?.shouldCancel?.()) break;

    progress.currentPath = item.key;
    callbacks?.onProgress?.({ ...progress });

    let baseEntry = state.entries[item.key] ?? {};
    let localFingerprint: LocalFingerprint | null = null;
    if (item.localPath) {
      try {
        localFingerprint = await computeLocalFingerprint(
          appService,
          item.localPath,
          'Books',
          // unverified 基准可能来自其它设备：它的 md5/size/mtime 不能作为
          // "本地文件自上次同步未变"的捷径依据（size+mtime 恰好相同时会把
          // 外设备 md5 原样带回来），必须按当前本地文件重新计算指纹。
          baseEntry.unverified ? undefined : baseEntry.local,
        );
      } catch {
        // 本地读取失败（IO 抖动/权限）：跳过该条目并保持状态不变，
        // 避免把瞬时故障误判为"本地删除"而删掉远端备份。
        log('upload', item.key, 'failed', '本地文件读取失败，已跳过本次同步');
        progress.completedItems += 1;
        callbacks?.onProgress?.({ ...progress });
        continue;
      }
    }
    // P1：旧版本地状态遗留的活条目（upgradeLegacyLocalState 标记的 unverified）。
    // 其 local+remote 配对可能来自其它设备：只有当前本地文件存在且指纹一致，
    // 才能证明这是本设备自己的同步基准，此时去掉标记、照常参与同步。
    // 否则只丢弃不可信的 local（remote 与其余字段保留，作为「远端已知、本地无
    // 基准」的输入），按无本地基准处理——不能整条删掉：删掉后本地存在会被判成
    // 「本地变更 + 远端变更」冲突，本地已删则会重新下载远端文件留下僵尸副本。
    // 也尤其不能保留 baseEntry.local，否则 markDeleted 的 observedTombstone 判据
    // (b) 会把外设备指纹标成 observed 发布出去（对端据此判定"同一文件"而误删本地），
    // localDeletion 也会据它删除对端文件。
    if (baseEntry.unverified && !baseEntry.deletedAt) {
      const { unverified: _unverified, ...verifiedEntry } = baseEntry;
      if (localFingerprint && areLocalFingerprintsEqual(localFingerprint, baseEntry.local)) {
        baseEntry = verifiedEntry;
        state.entries[item.key] = verifiedEntry;
      } else {
        const { local: _untrustedLocal, ...withoutLocal } = verifiedEntry;
        baseEntry = withoutLocal;
        state.entries[item.key] = withoutLocal;
      }
      stateDirty = true;
    }
    // 「远端不可信」标记：只要存在，该 key 就永久禁止下载（任何 syncMode/冲突
    // 策略/设备），直到一次校验通过的上传清除它。上传修复权限随时间放宽：
    // - 标记后 LOCAL_AUTHORITATIVE_TTL_MS 内：只有标记方（本设备同步基准与当前
    //   内容都等于标记内容）可以修复；从未同步过该条目的设备没有基准，即使内容
    //   相同也不是标记方（探针 C）；
    // - 超过窗口后：任何有本地副本的设备都可以上传修复（标记方消失不会永久卡死）。
    let markerActive = hasLocalAuthoritativeMarker(baseEntry);
    const markerOwner = markerActive && isLocalAuthoritativeOwner(baseEntry, localFingerprint);
    const markerOwnerOnly = isLocalAuthoritativeOwnerOnly(baseEntry.localAuthoritativeAt);
    const localExists = !!localFingerprint;
    const localChanged =
      localExists && !areLocalFingerprintsEqual(localFingerprint ?? undefined, baseEntry.local);

    // 增量短路：仅当"本地文件存在且自上次同步未变 + 远端指纹已知（上次完整同步
    // 验证过） + 条目无墓碑 + 远端在最近 remoteProbeAt 时间窗内被实际探测过"时，
    // 才可跳过本轮 PROPFIND，直接信任缓存的远端指纹。此时唯一可能的结论是
    // "无需同步"（远端变更的检测由时间窗外的强制探测兜底）；任何删除/冲突/
    // 传输判定路径都不走缓存，保证正确性（不引入"远端被改而本地无感知"的回归，
    // 仅在窗口内把检测延迟约束在时间窗内）。标记条目永不走短路：修复前必须
    // 重新探测远端，确认它还是不是标记时记录的那个坏对象。
    const probeIntervalMs = options.remoteProbeIntervalMs ?? DEFAULT_REMOTE_PROBE_INTERVAL_MS;
    const remoteProbeFresh =
      typeof baseEntry.remoteProbeAt === 'number' &&
      Date.now() - baseEntry.remoteProbeAt < probeIntervalMs;
    const canSkipRemoteProbe =
      // JSON files (config.json / library.json) carry progress and notes, so a
      // cached probe could hide a newer reading position for up to the probe
      // interval. Always probe JSON; binaries keep the incremental shortcut.
      !isJsonPath(item.remotePath) &&
      !markerActive &&
      !!localFingerprint &&
      !baseEntry.deletedAt &&
      !!baseEntry.remote &&
      !localChanged &&
      remoteProbeFresh;

    let remoteSnapshot: RemoteProbeResult;
    let remoteProbeAt: number | undefined;
    if (canSkipRemoteProbe) {
      remoteSnapshot = { kind: 'found', fingerprint: baseEntry.remote! };
    } else {
      remoteSnapshot = await readRemoteFingerprint(client, item.remotePath);
      if (remoteSnapshot.kind === 'unknown') {
        // 远端状态未知：跳过该条目的删除/覆盖/传输判定并记入 failures。
        // 绝不能按"远端不存在"继续——否则一次瞬时故障就会把未变化的本地
        // 文件当成"远端已删除"而删除本地并写墓碑，下一轮再把远端备份删掉。
        log(
          'download',
          item.key,
          'failed',
          `远端探测失败（${remoteSnapshot.error || remoteSnapshot.status || '未知错误'}），已跳过本次同步`,
        );
        progress.completedItems += 1;
        callbacks?.onProgress?.({ ...progress });
        continue;
      }
      remoteProbeAt = Date.now();
    }
    const remoteFingerprint =
      remoteSnapshot.kind === 'found' ? remoteSnapshot.fingerprint : undefined;
    const remoteExists = remoteSnapshot.kind === 'found';
    const remoteChanged =
      remoteExists && !areRemoteFingerprintsEqual(remoteFingerprint, baseEntry.remote);

    // 修复前必须重新探测远端（markerActive 时上面已强制 PROPFIND）：
    // - 远端指纹已不是标记时观察到的那个坏对象 → 别人已经修复/改写过（或远端被
    //   删除），标记的前提消失。放弃标记并按正常逻辑重新判断（绝不覆盖已验证的修复）。
    // - 标记缺少坏远端指纹（PUT 2xx 但既无 ETag 又无法 PROPFIND 的极端情况）：
    //   无法比对，但标记永不自动过期，不能因此永久禁止上传修复；按「远端仍可能
    //   是坏对象」处理——只允许符合权限的设备上传修复，下载仍然禁止。
    let markerAbandoned = false;
    // 放弃标记后若远端大小与本地指纹大小不一致，说明两端确实是不同对象（可能是
    // 别的设备写坏的截断对象）。此时必须进入冲突/修复分支（可见），绝不能因为
    // local/remote 都「未变」落到「无需同步」，让坏远端永久留存（P1-1 事故）。
    let abandonedRemoteSizeMismatch = false;
    if (markerActive) {
      const markedRemote = baseEntry.localAuthoritativeRemote;
      const remoteStillMarkedBad =
        remoteExists &&
        !!markedRemote &&
        areRemoteFingerprintsEqual(remoteFingerprint, markedRemote);
      if (!remoteExists) {
        baseEntry = abandonLocalAuthoritativeMarker(state, item.key, baseEntry, removedKeys);
        markerActive = false;
        stateDirty = true;
        markerAbandoned = true;
        log(
          'download',
          item.key,
          'skipped',
          '远端对象已不存在，放弃「远端不可信」标记，按正常逻辑重新判断',
        );
      } else if (!!markedRemote && !remoteStillMarkedBad) {
        // 放弃后若普通条目只剩 updatedAt，abandonLocalAuthoritativeMarker 已把 key
        // 移除并加入 removedKeys；后续正常流程若重新上传成功会再写回活条目
        //（removedKeys 只删除发布视图里没有本轮最新基准的条目）。
        baseEntry = abandonLocalAuthoritativeMarker(state, item.key, baseEntry, removedKeys);
        markerActive = false;
        stateDirty = true;
        markerAbandoned = true;
        abandonedRemoteSizeMismatch =
          !!localFingerprint &&
          typeof localFingerprint.size === 'number' &&
          typeof remoteFingerprint?.size === 'number' &&
          remoteFingerprint.size !== localFingerprint.size;
        log(
          'download',
          item.key,
          'skipped',
          '远端已被其他设备改写，放弃「远端不可信」标记，按正常逻辑重新判断',
        );
      }
    }
    const markerRepair = markerActive && !markerAbandoned;
    // 标记存续期间下载永久禁止（任何 syncMode/策略/设备）；只有满足上传权限的
    // 设备可以修复：窗口内仅标记方，窗口过后任何有本地副本的设备。
    const mayUploadRepair = markerRepair && localExists && (markerOwner || !markerOwnerOnly);

    let completedTransfer: 'upload' | 'download' | 'merge' | null = null;
    let operationFailed = false;
    let deletionHandled = false;
    let lastUploadResponse:
      | { ok: boolean; status: number; headers: Headers; error?: string }
      | undefined;

    const upload = async () => {
      progress.currentDirection = 'upload';
      callbacks?.onProgress?.({ ...progress });
      if (options.dryRun) {
        log('upload', item.key, 'skipped', '模拟执行');
        return;
      }
      try {
        await ensureRemoteDirsForFile(client, profile, item.remotePath);
        const res = await uploadLocalFile(client, appService, item.localPath!, item.remotePath);
        lastUploadResponse = res;
        if (res.ok) {
          completedTransfer = 'upload';
          log('upload', item.key, 'completed');
        } else {
          operationFailed = true;
          log('upload', item.key, 'failed', res.error || '上传失败');
        }
      } catch (e) {
        operationFailed = true;
        log('upload', item.key, 'failed', (e as Error).message || '上传失败');
      }
    };

    const download = async () => {
      progress.currentDirection = 'download';
      callbacks?.onProgress?.({ ...progress });
      if (options.dryRun) {
        log('download', item.key, 'skipped', '模拟执行');
        return;
      }
      // 标记存续期间永久禁止下载：远端对象可能是截断/损坏的那一份。这里再加一道
      // 兜底，保证任何分支、任何 syncMode/冲突策略都不会把不可信对象写回本地。
      if (hasLocalAuthoritativeMarker(state.entries[item.key])) {
        log('download', item.key, 'skipped', '远端副本不可信，标记存续期间禁止下载，已跳过');
        return;
      }
      // P1-6 fail-closed：远端同步状态读不到时，本轮的 local/remote 基准与标记
      // （包括「远端不可信」）全都不可知，无法判断远端对象是不是被写坏/截断的那个。
      // 禁止一切下载覆盖（上传不受影响）；下一次状态可读后自动恢复。
      if (remoteStateRead.unknown) {
        log(
          'download',
          item.key,
          'skipped',
          localExists
            ? '读取远端同步状态失败，远端副本可信度未知，已跳过下载（本地文件保持不变）'
            : '读取远端同步状态失败，远端副本可信度未知，已跳过下载',
        );
        return;
      }
      try {
        const res = await downloadRemoteFile(client, appService, item.localPath!, item.remotePath);
        if (!res.ok) {
          operationFailed = true;
          log('download', item.key, 'failed', res.error || '下载失败');
          return;
        }
        completedTransfer = 'download';
        log('download', item.key, 'completed');
      } catch (e) {
        operationFailed = true;
        log('download', item.key, 'failed', (e as Error).message || '下载失败');
      }
    };

    type MergeOutcome = 'merged' | 'unmergeable' | 'not-applicable' | 'failed';

    const mergeJson = async (): Promise<MergeOutcome> => {
      if (!item.localPath || !isJsonPath(item.localPath)) return 'not-applicable';
      if (options.dryRun) {
        log('upload', item.key, 'skipped', '模拟合并');
        return 'merged';
      }
      try {
        const localText = (await appService.readFile(item.localPath, 'Books', 'text')) as string;
        const remoteResponse = await client.get(item.remotePath);
        if (!remoteResponse.ok || !remoteResponse.data) {
          operationFailed = true;
          log(
            'upload',
            item.key,
            'failed',
            remoteResponse.error || `读取远端内容失败（${remoteResponse.status || '未知错误'}）`,
          );
          return 'failed';
        }
        // Part 4.3：合并前先剥离远端内容中的设备残留字段——旧远端数据可能
        // 携带其他设备的 filePath，不能经合并写进本设备；本地文本保持原样
        //（本设备自己的 filePath/downloadedAt 等字段要留在本地）。
        const remoteText = stripSyncJson(item.key, new TextDecoder().decode(remoteResponse.data));
        const merged = mergeWebDavJsonContent(item.key, localText, remoteText);
        if (!merged) return 'unmergeable';

        // 上传内容同样剥离（合并结果包含本地原始字段）；写入本地的是未
        // 剥离的合并结果。两条链路的指纹各自独立记录，无重传抖动。
        const uploadText = stripSyncJson(item.key, merged.text);
        const uploadResult = await client.put(
          item.remotePath,
          new TextEncoder().encode(uploadText),
          {
            contentType: 'application/json; charset=utf-8',
            ifMatch: formatIfMatch(remoteFingerprint?.etag),
          },
        );
        lastUploadResponse = uploadResult;
        if (!uploadResult.ok) {
          operationFailed = true;
          log('upload', item.key, 'failed', uploadResult.error || '合并上传失败');
          return 'failed';
        }
        await appService.writeFile(item.localPath, 'Books', merged.text);
        completedTransfer = 'merge';
        log('upload', item.key, 'completed', '已合并两端内容');
        return 'merged';
      } catch (error) {
        operationFailed = true;
        log('upload', item.key, 'failed', (error as Error).message || '内容合并失败');
        return 'failed';
      }
    };

    const synchronizedBefore = !!baseEntry.local && !!baseEntry.remote && !baseEntry.deletedAt;
    // 「移除设备副本」（deleteAction:'local'）只删 bookFile、保留书架活条目
    // （无 deletedAt），是「未下载」语义而非删除语义。localDeletion 需要本地
    // 显式删除的证据：书目文件条目仅当 bookDeletedAt 存在（用户在书架删书）
    // 时，文件缺失才可判本地删除；非书目条目（cover/config/library）没有对应
    // 的存活标记，保持原有判据（它们不与「移除设备副本」共享路径）。
    // 书目文件条目总是带 bookDeletedAt 键（值为 Book.deletedAt：number=显式
    // 删除 / null|undefined=书架活条目）；cover/config/library 条目不带该键。
    const isBookFileItem = 'bookDeletedAt' in item;
    const localEntryDeleted = item.bookDeletedAt != null;
    // P1-4：带「远端不可信」标记 + 用户显式删书（书架条目已删除）：删除意图优先。
    // 标记只禁止下载不可信远端，不能把用户的删除永久拦截（否则远端对象与标记都
    // 留着）。markDeleted 会写墓碑（新条目对象本身不含三个标记字段）并按现有
    // 逻辑删远端；无本地副本的普通标记条目（书架条目仍存活）依旧跳过。
    const markerExplicitDeletion = markerRepair && localEntryDeleted;
    const localDeletion =
      synchronizedBefore &&
      !localExists &&
      remoteExists &&
      !remoteChanged &&
      (!isBookFileItem || localEntryDeleted);
    // 对称防护：远端文件缺失对书目条目同样不等于"远端已删"——书架活条目
    // （bookDeletedAt 为空）的书可能只是从未上传、或远端被外部清空/其他设备
    // 「移除设备副本」以外的路径删过，此时正确动作是落到上传分支回补远端
    // （localExists && !remoteExists → upload），而非把本地实体文件删掉。
    // 经引擎的远端删除必留状态墓碑，由 tombstoneCleanup 分支（带删除前指纹
    // 比对）负责本地删除传播；无墓碑的 remoteDeletion 仅当书架条目已显式
    // 删除（localEntryDeleted）时成立。bothDeleted 同理（见下，同一判据）。
    const remoteDeletion =
      synchronizedBefore &&
      localExists &&
      !remoteExists &&
      !localChanged &&
      (!isBookFileItem || localEntryDeleted);
    const bothDeleted =
      synchronizedBefore && !localExists && !remoteExists && (!isBookFileItem || localEntryDeleted);

    // 墓碑条目 + 本地文件存在时的复活判定（与墓碑循环同一套判据）：
    // 墓碑循环读取瞬时失败（IO 抖动）或同步中途重新导入时，这里可能先于
    // 墓碑循环遇到带墓碑的条目——若不复活，tombstoneCleanup 会销毁
    // 重新导入的同路径文件。复活条件：mtime 缺失/晚于墓碑，或墓碑携带的
    // 删除前 local 指纹与当前指纹不一致/不可比（无法证明是同一文件）。
    let tombstoneCleared = false;
    if (baseEntry.deletedAt && localExists) {
      const revived =
        typeof localFingerprint?.modifiedAt !== 'number' ||
        (localFingerprint?.modifiedAt ?? 0) > baseEntry.deletedAt ||
        !isSameLocalFileAsTombstone(baseEntry.local, localFingerprint ?? undefined);
      if (revived) {
        delete state.entries[item.key];
        removedKeys.add(item.key);
        stateDirty = true;
        tombstoneCleared = true;
      }
    }
    const tombstoneCleanup =
      !!baseEntry.deletedAt && !tombstoneCleared && (localExists || remoteExists);
    // 下载意图保护：书架活条目（bookDeletedAt 为空）的书目文件即使带墓碑，
    // 也绝不向远端发删除——「移除设备副本」留下的活条目 + 状态合并来的
    // 墓碑 + 远端实有文件，正是下载页「同步下载」的场景，远端存在即应
    // 恢复下载而非删远端。仅在本地书被显式删除（或非书目条目）时才允许
    // 墓碑驱动的远端删除收敛。
    const allowRemoteTombstoneDelete = !isBookFileItem || localEntryDeleted;

    const markDeleted = async () => {
      if (options.dryRun) {
        log(localDeletion ? 'upload' : 'download', item.key, 'skipped', '模拟删除');
        deletionHandled = true;
        return;
      }
      try {
        if (
          localDeletion ||
          markerExplicitDeletion ||
          (tombstoneCleanup && remoteExists && allowRemoteTombstoneDelete)
        ) {
          const result = await client.delete(item.remotePath);
          if (!result.ok && result.status !== 404) throw new Error(result.error || '远端删除失败');
          log('upload', item.key, 'completed', '已同步本地删除');
        }
        // 镜像闸门：书目活条目不因「远端缺文件/带墓碑」而删本地实体——
        // 远端缺失对书目条目只意味着"未上传/待回补"（上方 remoteDeletion
        // 已收窄），墓碑驱动的本地删除同样要求书架条目已显式删除。
        if (
          (remoteDeletion ||
            (markerExplicitDeletion && localExists) ||
            (tombstoneCleanup && localExists && allowRemoteTombstoneDelete)) &&
          item.localPath
        ) {
          await appService.deleteFile(item.localPath, 'Books');
          log('download', item.key, 'completed', '已同步远端删除');
        }
        const deletedAt = Date.now();
        // 墓碑携带删除前的本地指纹：清扫时据此区分"删除时的同一文件"
        // （指纹一致且 mtime 未变 → 可删）与"删除后重新导入的同路径文件"
        // （指纹不一致 → 复活），见 isSameLocalFileAsTombstone。
        // 仅当本设备确实观察过该文件时才标记 observed（共享状态据此决定是否发布
        // 指纹）：(a) 当前本地文件存在，指纹刚算出；(b) 基准条目由本设备自己的
        // 活条目（无墓碑）提供 local，或继承自可信墓碑（observed）。
        // 「远端不可信」标记期间的 local 不参与 (b)：那个基准是在远端校验失败的
        // 上下文中写的，不能拿它给对端提供「同一文件」的删除证据。
        // 例外：显式删书（markerExplicitDeletion）时标记在本次写入中被清除，
        // 本设备自己的基准描述的就是刚被用户删掉的那份文件，可以观察并发布。
        const baselineLocalTrusted = !markerActive || markerExplicitDeletion;
        const baselineLocal = baseEntry.local;
        const observedTombstone =
          !!localFingerprint ||
          (baselineLocalTrusted &&
            !!baselineLocal &&
            (!baseEntry.deletedAt || !!baseEntry.observed));
        state.entries[item.key] = {
          local: localFingerprint ?? (baselineLocalTrusted ? baselineLocal : undefined),
          deletedAt,
          // P2：必须严格晚于原条目，否则同毫秒合并会被带标记的旧条目顶掉。
          updatedAt: bumpUpdatedAt(baseEntry),
          ...(observedTombstone ? { observed: true } : {}),
        };
        stateDirty = true;
        deletionHandled = true;
      } catch (error) {
        operationFailed = true;
        deletionHandled = true;
        log(
          localDeletion ? 'upload' : 'download',
          item.key,
          'failed',
          (error as Error).message || '删除同步失败',
        );
      }
    };

    // 书架活条目 + 本地缺文件 + 远端有文件的墓碑条目（下载页勾选带墓碑的
    // 书/「移除设备副本」后的自动同步）：按下载意图恢复——清掉墓碑让条目
    // 落到正常下载分支（远端存在即拉回本地），绝不向远端发删除、也不重
    // 写生墓碑。墓碑在状态里先清，避免 markDeleted 把它又写回去。
    let tombstoneForCleanup = tombstoneCleanup;
    if (tombstoneForCleanup && !localExists && remoteExists && !allowRemoteTombstoneDelete) {
      delete state.entries[item.key];
      removedKeys.add(item.key);
      stateDirty = true;
      tombstoneForCleanup = false;
    }

    if (markerRepair && !markerExplicitDeletion) {
      // 标记存续期间：不下载、不删除。只有满足上传权限的设备可以用本地副本重传，
      // 上传后校验通过才清标记（见下方上传后验证）。显式删书（markerExplicitDeletion）
      // 例外：删除意图优先，落到下方删除分支。
      if (syncMode === 'download') {
        log('download', item.key, 'skipped', '远端副本不可信，标记存续期间禁止下载，已跳过');
      } else if (!localExists) {
        log(
          'download',
          item.key,
          'skipped',
          markerOwnerOnly
            ? '远端副本不可信且本地无副本，等待标记方修复，已跳过'
            : '远端副本不可信且本地无副本，等待修复，已跳过',
        );
      } else if (!mayUploadRepair) {
        log(
          'download',
          item.key,
          'skipped',
          '远端副本不可信（上传校验未通过），等待标记方修复，已跳过',
        );
      } else {
        await upload();
      }
    } else if (syncMode === 'upload') {
      // 仅上传：本地有文件且与远端不一致（或远端缺失）才上传；不写本地、不删任何一端。
      if (localExists && (!remoteExists || localChanged || remoteChanged)) {
        await upload();
      } else {
        log('upload', item.key, 'skipped', localExists ? '无需同步' : '本地无文件，仅上传模式跳过');
      }
    } else if (syncMode === 'download') {
      // 仅下载：远端有文件且与本地不一致（或本地缺失）才下载；不上传、不删任何一端。
      if (remoteExists && (!localExists || localChanged || remoteChanged)) {
        await download();
      } else {
        log(
          'download',
          item.key,
          'skipped',
          remoteExists ? '无需同步' : '远端无文件，仅下载模式跳过',
        );
      }
    } else if (
      localDeletion ||
      markerExplicitDeletion ||
      remoteDeletion ||
      bothDeleted ||
      tombstoneForCleanup
    ) {
      await markDeleted();
    } else if (abandonedRemoteSizeMismatch || (localChanged && remoteChanged)) {
      const conflict: WebDavConflictItem = {
        // 冲突必须归属检出它的 profile：resolve 用该 profile 的服务器/凭据
        // 收敛，跨 profile 错配会把本地内容上传到错误的服务器。
        profileId: profile.id,
        path: item.key,
        local: localFingerprint ?? undefined,
        remote: remoteFingerprint,
      };
      const outcome = await mergeJson();
      if (outcome === 'merged' || outcome === 'failed') {
        // merged: converged. failed: mergeJson already set operationFailed and
        // logged exactly one failure; fall through so the loop-end progress
        // increment still runs.
      } else if (profile.conflictStrategy === 'manual') {
        conflicts.push(conflict);
        log('download', item.key, 'conflict', '检测到冲突');
        progress.completedItems += 1;
        callbacks?.onProgress?.({ ...progress });
        continue;
      } else {
        const winner =
          profile.conflictStrategy === 'local'
            ? 'local'
            : profile.conflictStrategy === 'remote'
              ? 'remote'
              : pickNewestSide(conflict);
        await (winner === 'remote' ? download() : upload());
      }
    } else if (localExists && !remoteExists) {
      await upload();
    } else if (!localExists && remoteExists) {
      await download();
    } else if (localChanged && !remoteChanged) {
      const canContentMerge =
        syncMode === 'both' && remoteExists && isJsonPath(item.remotePath);
      if (canContentMerge) {
        // A stale periodic/layout save may carry an older location. Merge
        // before uploading so a newer remote reading position is not
        // overwritten. failed is already logged by mergeJson and never
        // overwrites either side; unmergeable is skipped conservatively.
        const outcome = await mergeJson();
        if (outcome === 'unmergeable' || outcome === 'not-applicable') {
          log('upload', item.key, 'skipped', '内容合并不可用，已跳过本轮');
        }
      } else {
        await upload();
      }
    } else if (!localChanged && remoteChanged) {
      const canContentMerge =
        syncMode === 'both' && localExists && isJsonPath(item.remotePath);
      if (canContentMerge) {
        // Remote layout edits can carry an older location; merge instead of
        // downloading over a newer local reading position.
        const outcome = await mergeJson();
        if (outcome === 'unmergeable' || outcome === 'not-applicable') {
          log('download', item.key, 'skipped', '内容合并不可用，已跳过本轮');
        }
      } else {
        await download();
      }
    } else {
      log('upload', item.key, 'skipped', '无需同步');
    }

    if (!deletionHandled && !options.dryRun && !operationFailed && completedTransfer) {
      let nextLocal = localFingerprint ?? undefined;
      let nextRemote = remoteFingerprint;

      if (completedTransfer === 'upload' || completedTransfer === 'merge') {
        // 上传后验证（防假成功）：优先使用 PUT 响应头的 ETag——
        // 服务器返回 ETag 即确认资源已落盘为该实体，无需再 PROPFIND 一次；
        // 服务器未返回 ETag（或原生流式上传不携带响应头）时退回 PROPFIND 验证。
        const putEtag = normalizeEtag(lastUploadResponse?.headers.get('etag'));
        // 兼容性取舍：部分 WebDAV 服务器不回 getcontentlength，此时远端大小未知，
        // 只要 PROPFIND 已确认文件存在就视为上传成功，不因缺少大小而误判失败。
        // 仅二进制上传（非 JSON）需要防截断校验：JSON 出网前会剥离设备字段，大小不可比。
        const isBinaryUpload = completedTransfer === 'upload' && !isJsonPath(item.key);
        const expectedSize = isBinaryUpload ? localFingerprint?.size : undefined;
        if (putEtag && typeof expectedSize !== 'number') {
          nextRemote = { etag: putEtag };
        } else {
          const uploadedRemote = await readRemoteFingerprint(client, item.remotePath);
          const uploadedSize =
            uploadedRemote.kind === 'found' ? uploadedRemote.fingerprint?.size : undefined;
          if (uploadedRemote.kind !== 'found' || !uploadedRemote.fingerprint) {
            operationFailed = true;
            log('upload', item.key, 'failed', '上传后无法验证远端文件');
            if (isBinaryUpload) {
              // PUT 已返回 2xx：远端此刻就是本次写入的对象，只是无法确认内容完整
              //（PROPFIND 瞬时 5xx 时远端甚至可能完好）。不删除远端，只广播
              //「远端不可信」标记，阻止各设备把它下载回来；下一轮用本地副本重传。
              // 坏远端指纹优先用 PUT 返回的 ETag（它就是本次写入对象的身份），
              // 下一轮据此判断远端是否被其他设备改写。
              markLocalAuthoritativeAfterFailedUpload(
                state,
                item.key,
                baseEntry,
                localFingerprint,
                putEtag ? { etag: putEtag } : undefined,
              );
              stateDirty = true;
            }
          } else if (
            typeof expectedSize === 'number' &&
            typeof uploadedSize === 'number' &&
            uploadedSize !== expectedSize
          ) {
            operationFailed = true;
            log(
              'upload',
              item.key,
              'failed',
              '上传后远端文件大小不一致（本地 ' + expectedSize + '，远端 ' + uploadedSize + '）',
            );
            if (isBinaryUpload) {
              // P0：远端已被本次 PUT 写坏（截断）。绝不 DELETE（可能误删好对象，
              // 且对端会把"远端缺失"当成本地删除/重传旧版本）；写共享标记让所有
              // 设备在修复前都拒绝下载这个对象（见函数注释）。
              markLocalAuthoritativeAfterFailedUpload(
                state,
                item.key,
                baseEntry,
                localFingerprint,
                uploadedRemote.fingerprint,
              );
              stateDirty = true;
            }
          } else if (
            typeof expectedSize === 'number' &&
            typeof uploadedSize !== 'number' &&
            markerRepair
          ) {
            // P2：修复上传必须 fail-closed。服务器没回 contentLength 时，本次
            // 修复是否完整写入无法证明——不能当校验通过清掉标记（那会让各设备
            // 重新下载一个未验证的对象）。普通上传保持下方兼容语义。
            operationFailed = true;
            log(
              'upload',
              item.key,
              'failed',
              '修复上传后远端未返回大小，无法校验完整性，已保留「远端不可信」标记',
            );
            markLocalAuthoritativeAfterFailedUpload(
              state,
              item.key,
              baseEntry,
              localFingerprint,
              uploadedRemote.fingerprint,
            );
            stateDirty = true;
          } else {
            nextRemote = uploadedRemote.fingerprint;
          }
        }
      }
      if (completedTransfer === 'download' || completedTransfer === 'merge') {
        try {
          nextLocal = item.localPath
            ? ((await computeLocalFingerprint(appService, item.localPath, 'Books')) ?? undefined)
            : undefined;
        } catch {
          nextLocal = undefined;
        }
        if (!nextLocal) {
          operationFailed = true;
          log('download', item.key, 'failed', '下载后无法验证本地文件');
        }
      }

      if (!operationFailed) {
        const updatedEntry: WebDavSyncStateEntry = {
          local: nextLocal,
          remote: nextRemote,
          // 单调递增：清除标记/改写标记的条目必须严格晚于原条目，否则同毫秒并列
          // 合并会优先保留带标记的旧条目（见 mergeWebDavSyncStates）。
          updatedAt: bumpUpdatedAt(baseEntry),
          remoteProbeAt: remoteProbeAt ?? Date.now(),
        };
        if (JSON.stringify(updatedEntry) !== JSON.stringify(baseEntry)) {
          state.entries[item.key] = updatedEntry;
          stateDirty = true;
        }
      }
    } else if (
      !options.dryRun &&
      !deletionHandled &&
      !operationFailed &&
      !completedTransfer &&
      remoteProbeAt &&
      // JSON always bypasses the probe cache, so refreshing remoteProbeAt for
      // it would dirty the sync state on every round for no benefit.
      !isJsonPath(item.remotePath)
    ) {
      // 本轮做了远端探测但无需传输（保持同步）：只刷新探测时间戳，
      // 使后续轮次可命中增量短路；不改动 local/remote 指纹（探测结果
      // 与传输无关时不应覆盖缓存，避免掩盖远端变化信号）。
      const current = state.entries[item.key];
      if (current && (current.remoteProbeAt ?? 0) < remoteProbeAt) {
        state.entries[item.key] = { ...current, remoteProbeAt };
        stateDirty = true;
      }
    }

    progress.completedItems += 1;
    callbacks?.onProgress?.({ ...progress });
  }

  // 跨书词条独立文件：严格 schema 校验 + 强 ETag If-Match，只在双向/自动同步运行。
  if (includeWordNotes && !control?.shouldCancel?.()) {
    while (control?.shouldPause?.() && control?.waitUntilResumed && !control?.shouldCancel?.()) {
      await control.waitUntilResumed();
    }
    if (!control?.shouldCancel?.()) {
      progress.currentPath = WORD_NOTES_SYNC_KEY;
      progress.currentDirection = 'upload';
      callbacks?.onProgress?.({ ...progress });
      try {
        const { createWordNotesSyncStore } = await import('@/helpers/wordNotes');
        const result = await syncWordNotesWithWebDav(client, createWordNotesSyncStore(appService));
        log(
          'upload',
          WORD_NOTES_SYNC_KEY,
          result.status === 'failed'
            ? 'failed'
            : result.status === 'pushed'
              ? 'completed'
              : 'skipped',
          result.status === 'failed' ? result.error : '已合并跨书词条',
        );
      } catch (error) {
        log(
          'upload',
          WORD_NOTES_SYNC_KEY,
          'failed',
          (error as Error).message || '跨书词条同步失败',
        );
      }
      progress.completedItems += 1;
      callbacks?.onProgress?.({ ...progress });
    }
  }

  // 阅读统计不走文件级指纹/冲突流程：拉取远端快照行级合并进本地库，再带
  // If-Match 推回合并结果（412 即重新拉取合并），多设备并发不丢行。
  if (includeStatistics && !control?.shouldCancel?.()) {
    progress.currentPath = STATISTICS_SYNC_KEY;
    progress.currentDirection = 'upload';
    callbacks?.onProgress?.({ ...progress });
    try {
      const result = await syncStatisticsWithWebDav(client, await StatisticsDb.open(appService));
      if (result.status === 'failed') {
        log('upload', STATISTICS_SYNC_KEY, 'failed', result.error);
      } else if (result.status === 'pushed') {
        log('upload', STATISTICS_SYNC_KEY, 'completed', '已合并阅读统计');
      } else {
        log('upload', STATISTICS_SYNC_KEY, 'skipped', '无需同步');
      }
    } catch (error) {
      log('upload', STATISTICS_SYNC_KEY, 'failed', (error as Error).message || '阅读统计同步失败');
    }
    progress.completedItems += 1;
    callbacks?.onProgress?.({ ...progress });
  }

  // 共享状态发布视图（P1-5）：保留本轮未处理的其他设备条目，避免把它删掉；
  // 也用同一视图判断是否需要写回，避免 stateDirty 恒真、每轮重写。
  const publishState = buildSharedWebDavSyncPublishState(state, remoteState, removedKeys);
  const sharedPublish = toSharedWebDavSyncState(publishState);
  const sharedDirty = stateEntriesSignature(sharedPublish) !== stateEntriesSignature(remoteState);

  if (!options.dryRun && (stateDirty || sharedDirty)) {
    // 本地状态与共享状态解耦：本地是本设备私有基准（含「远端不可信」标记），
    // 先无条件落盘，再尝试写共享状态。共享状态写入失败/被并发改写时，本轮成功
    // 传输得到的本地基准与标记都不会丢，下一轮仍能据此判断。
    if (!remoteStateRead.unknown) {
      // 本地与共享状态的 updatedAt 保持一致：否则每次合并都会因为「共享更新」
      // 让本地状态看起来是脏的，导致每轮重写（P1-5 的一部分）。
      state.updatedAt = Date.now();
      publishState.updatedAt = Math.max(publishState.updatedAt, state.updatedAt);
    }
    try {
      await writeLocalState(appService, toDeviceLocalWebDavSyncState(state));
    } catch (error) {
      log(
        'upload',
        getLocalSyncStatePath(),
        'failed',
        (error as Error).message || '写入本地同步状态失败',
      );
    }
    if (remoteStateRead.unknown) {
      // 远端状态读取失败：本轮读到的"空状态"只是占位，写回远端会把合并结果
      // （local-only 状态）覆盖上去，清掉其他设备的指纹/墓碑。放弃本轮远端状态
      // 持久化（本地已落盘，保护标记与基准都不丢）。
    } else {
      // writeRemoteState 内部还会重读并做条目级合并（并发保护）；removedKeys 在
      // 每次合并后重新删除，避免被重读合并加回来。
      const remoteStateResult = await writeRemoteState(client, profile, publishState, removedKeys);
      if (!remoteStateResult.ok) {
        log(
          'upload',
          getRemoteSyncStatePath(),
          'failed',
          remoteStateResult.error || '写入远端同步状态失败',
        );
      }
    }
  }

  return { conflicts, failures };
};

const isJsonPath = (path: string): boolean => {
  return path.toLowerCase().endsWith('.json');
};

const isLibraryJsonItem = (path: string): boolean => {
  const normalized = path.replaceAll('\\', '/');
  return normalized === 'Books/library.json' || normalized.endsWith('/library.json');
};

// Part 4.3：设备本地字段剥离只作用于 library.json（出网索引）。其余出网
// JSON 已排查不含设备本地字段（见 deviceFields.ts 顶部说明），不做多余
// 的 parse/stringify。
const stripSyncJson = (path: string, text: string): string => {
  return isLibraryJsonItem(path) ? stripDeviceLocalFieldsFromJsonText(text) : text;
};

export type WebDavConflictResolution = {
  /** 同步条目键（与冲突项 path 一致，如 'Books/<hash>/config.json'） */
  path: string;
  keep: 'local' | 'remote';
};

export type WebDavConflictResolutionResult = WebDavConflictResolution & {
  ok: boolean;
  message?: string;
};

const resolveConflictItem = async (
  appService: AppService,
  client: WebDavClient,
  profile: WebDavProfile,
  state: WebDavSyncStateV1,
  resolution: WebDavConflictResolution,
  removedKeys?: Set<string>,
): Promise<WebDavConflictResolutionResult> => {
  const fail = (message: string): WebDavConflictResolutionResult => ({
    ...resolution,
    ok: false,
    message,
  });

  if (!resolution.path.startsWith('Books/') || !resolution.path.slice('Books/'.length)) {
    return fail('不支持的冲突条目路径');
  }
  const localPath = resolution.path.slice('Books/'.length);
  const remotePath = `${READEST_WEBDAV_ROOT_DIRNAME}/${resolution.path}`;

  let localFingerprint: LocalFingerprint | null = null;
  try {
    localFingerprint = await computeLocalFingerprint(appService, localPath, 'Books');
  } catch (error) {
    return fail((error as Error).message || '本地文件读取失败');
  }

  const base = state.entries[resolution.path];
  let markerEntry = base && hasLocalAuthoritativeMarker(base) ? base : undefined;

  const remoteProbe = await readRemoteFingerprint(client, remotePath);
  if (remoteProbe.kind === 'unknown') {
    return fail(`远端探测失败（${remoteProbe.error || remoteProbe.status || '未知错误'}）`);
  }
  const remoteFingerprint = remoteProbe.kind === 'found' ? remoteProbe.fingerprint : undefined;

  // P1-1：与自动同步同一规则——修复前先比对探测到的远端与标记时记录的坏对象。
  // 远端已不是那个坏对象（其他设备已校验修复/改写，或对象已删除）→ 标记前提
  // 消失：放弃标记（本地与共享状态都会落盘）后走正常解决流程。此时 keep:'remote'
  // 不再被拒；同轮先 keep:'remote' 成功收敛后，后续 keep:'local' 会命中下方收敛
  // 短路，不会用旧副本覆盖已校验的修复。
  if (markerEntry) {
    const markedRemote = markerEntry.localAuthoritativeRemote;
    const remoteStillMarkedBad =
      remoteProbe.kind === 'found' &&
      !!markedRemote &&
      areRemoteFingerprintsEqual(remoteFingerprint, markedRemote);
    if (remoteProbe.kind === 'missing' || (!!markedRemote && !remoteStillMarkedBad)) {
      abandonLocalAuthoritativeMarker(state, resolution.path, markerEntry, removedKeys);
      markerEntry = undefined;
    }
  }

  // 「远端不可信」标记仍存续（远端仍是标记时记录的坏对象，或标记缺少坏远端
  // 指纹而无法证明已被修复；标记永不自动过期）：
  // - keep:'remote' 一律拒绝：绝不下载不可信的远端对象；
  // - keep:'local' 允许，但必须走下方上传后校验；上传权限与自动同步一致：
  //   窗口内只有标记方，窗口过后任何有本地副本的设备。
  if (markerEntry) {
    if (resolution.keep === 'remote') {
      return fail(
        '远端副本不可信（上传校验未通过），标记存续期间禁止下载，请等待标记方修复或保持本地重传',
      );
    }
    if (!localFingerprint) {
      return fail('远端副本不可信（上传校验未通过），本地无副本可供修复，已拒绝');
    }
    if (
      isLocalAuthoritativeOwnerOnly(markerEntry.localAuthoritativeAt) &&
      !isLocalAuthoritativeOwner(markerEntry, localFingerprint)
    ) {
      return fail('远端副本不可信（上传校验未通过），只有标记方可以上传修复，已拒绝本次手动解决');
    }
  }

  // 收敛检查：两端指纹已与状态记录一致 → 冲突已被（可能在本轮解决前由
  // 其他设备）解决，无需再传输，直接视为已解决。
  // unverified 的 local 指纹未经本设备校验（旧版本地状态可能混有其它设备的
  // 配对），不能作为"已收敛"的证据，按无基准处理。
  // 标记存续期间不能走收敛短路：标记方需要真的重传一次并校验，标记才会被清除。
  const baseLocal = base && !base.unverified ? base.local : undefined;
  if (
    !markerEntry &&
    localFingerprint &&
    remoteFingerprint &&
    areLocalFingerprintsEqual(localFingerprint, baseLocal) &&
    areRemoteFingerprintsEqual(remoteFingerprint, base?.remote)
  ) {
    return { ...resolution, ok: true };
  }

  if (resolution.keep === 'local') {
    if (!localFingerprint) return fail('本地文件不存在，无法保留本地版本');
    await ensureRemoteDirsForFile(client, profile, remotePath);
    const put = await uploadLocalFile(client, appService, localPath, remotePath, {
      // If-Match 保护：远端在探测后被并发改动时拒绝覆盖（服务器不支持
      // If-Match 时忽略该头，退化为无条件覆盖，与旧行为一致）。
      ifMatch: formatIfMatch(remoteFingerprint?.etag),
    });
    if (!put.ok) return fail(put.error || '上传失败');
    const putEtag = normalizeEtag(put.headers.get('etag'));
    // 上传后校验对**所有** keep:'local' 生效（不只在标记分支）：PUT 2xx 不代表
    // 远端对象完整，截断上传同样返回 2xx。二进制按大小比对；不一致或无法验证时
    // 写「远端不可信」标记并返回失败，其他设备不会再把截断对象下载回去。
    const expectedSize = !isJsonPath(localPath) ? localFingerprint.size : undefined;
    if (typeof expectedSize === 'number') {
      const verify = await readRemoteFingerprint(client, remotePath);
      if (verify.kind !== 'found' || !verify.fingerprint) {
        markLocalAuthoritativeAfterFailedUpload(
          state,
          resolution.path,
          state.entries[resolution.path] ?? {},
          localFingerprint,
          putEtag ? { etag: putEtag } : undefined,
        );
        return fail('上传后无法验证远端文件，已标记远端不可信');
      }
      if (typeof verify.fingerprint.size === 'number' && verify.fingerprint.size !== expectedSize) {
        markLocalAuthoritativeAfterFailedUpload(
          state,
          resolution.path,
          state.entries[resolution.path] ?? {},
          localFingerprint,
          verify.fingerprint,
        );
        return fail(
          `上传后远端文件大小不一致（本地 ${expectedSize}，远端 ${verify.fingerprint.size}），已标记远端不可信`,
        );
      }
      if (typeof verify.fingerprint.size !== 'number' && markerEntry) {
        // P2：修复上传（标记存续）时服务器没回 contentLength → 无法证明修复
        // 已完整写入，必须 fail-closed 保留标记，不能当校验通过。
        markLocalAuthoritativeAfterFailedUpload(
          state,
          resolution.path,
          state.entries[resolution.path] ?? {},
          localFingerprint,
          verify.fingerprint,
        );
        return fail('修复上传后远端未返回大小，无法校验完整性，已保留「远端不可信」标记');
      }
      state.entries[resolution.path] = {
        local: localFingerprint,
        remote: verify.fingerprint,
        updatedAt: bumpUpdatedAt(base),
        remoteProbeAt: Date.now(),
      };
      return { ...resolution, ok: true };
    }
    // JSON：出网前会剥离设备字段、大小不可比；ETag 或 PROPFIND 确认存在即可。
    if (!putEtag) {
      const verify = await readRemoteFingerprint(client, remotePath);
      if (verify.kind !== 'found' || !verify.fingerprint) {
        return fail('上传后无法验证远端文件');
      }
      state.entries[resolution.path] = {
        local: localFingerprint,
        remote: verify.fingerprint,
        updatedAt: bumpUpdatedAt(base),
        remoteProbeAt: Date.now(),
      };
      return { ...resolution, ok: true };
    }
    state.entries[resolution.path] = {
      local: localFingerprint,
      remote: { etag: putEtag },
      updatedAt: bumpUpdatedAt(base),
      remoteProbeAt: Date.now(),
    };
    return { ...resolution, ok: true };
  }

  if (remoteProbe.kind !== 'found') return fail('远端文件不存在，无法保留远端版本');
  const download = await downloadRemoteFile(client, appService, localPath, remotePath);
  if (!download.ok) return fail(download.error || '下载失败');
  let nextLocal: LocalFingerprint | undefined;
  try {
    nextLocal = (await computeLocalFingerprint(appService, localPath, 'Books')) ?? undefined;
  } catch {
    nextLocal = undefined;
  }
  if (!nextLocal) return fail('下载后无法验证本地文件');
  state.entries[resolution.path] = {
    local: nextLocal,
    remote: remoteProbe.fingerprint,
    updatedAt: bumpUpdatedAt(base),
    remoteProbeAt: Date.now(),
  };
  return { ...resolution, ok: true };
};

/**
 * 手动冲突解决（Part 4.4）：对冲突条目执行用户选择的单向覆盖（保留本地 →
 * 上传本地内容；保留远端 → 下载远端内容），并把同步状态收敛为"两端一致"，
 * 使下一轮同步不再重复报告同一冲突（P2-5 收口：冲突从静默跳过变为可见可解）。
 * 只收敛指定条目、不跑全量同步；每条独立执行，单条失败不影响其余条目。
 */
export const resolveWebDavConflicts = async (
  appService: AppService,
  profile: WebDavProfile,
  resolutions: WebDavConflictResolution[],
): Promise<WebDavConflictResolutionResult[]> => {
  const client = new WebDavClient({
    serverUrl: profile.serverUrl,
    rootPath: profile.remotePath,
    username: profile.username,
    password: profile.password,
    allowInsecureTls: profile.allowInsecureTls,
    allowInsecureHttp: profile.allowInsecureHttp,
  });

  // 与 syncWebDavSelection 同一规则：旧版本地状态先升级成 unverified，避免本轮
  // 把混入的外设备指纹当成本设备基准收敛（也不会把 localFormat 2 直接盖在未校验
  // 的旧条目上）。
  const localState = upgradeLegacyLocalState(await readLocalState(appService));
  const remoteStateRead = await readRemoteState(client);
  if (remoteStateRead.unknown) {
    // fail-closed：远端同步状态读不到时，无法判断远端对象是不是被写坏/截断的那一个
    //（也看不到其他设备发布的「远端不可信」标记）。在**任何传输之前**整体拒绝，
    // 不做 PROPFIND、不读写远端文件、也不改状态。
    return resolutions.map((resolution) => ({
      ...resolution,
      ok: false,
      message: '读取远端同步状态失败，无法确认远端副本可信，已拒绝本次冲突解决',
    }));
  }
  const remoteState = remoteStateRead.state;
  const state = buildDeviceWebDavSyncBase(localState, remoteState);
  const entriesBefore = JSON.stringify(state.entries);
  // 放弃标记后只剩 updatedAt 的空条目会被移除：发布视图里也必须一并删掉，
  // 否则写入前重读合并会把共享状态里的旧标记条目又加回来（P2）。
  const removedKeys = new Set<string>();

  const results: WebDavConflictResolutionResult[] = [];
  for (const resolution of resolutions) {
    // 标记条目的拒绝规则（keep:'remote' 永久禁止、keep:'local' 按上传权限）由
    // resolveConflictItem 统一处理，这里不再前置跳过。
    results.push(
      await resolveConflictItem(appService, client, profile, state, resolution, removedKeys),
    );
  }

  if (JSON.stringify(state.entries) !== entriesBefore) {
    state.updatedAt = Date.now();
    // P0：先无条件落盘本地状态，再尝试写共享状态。共享写可能失败（500/412/
    // 网络），但本地基准与「远端不可信」标记必须保住：否则一次截断上传留下的
    // 标记会随共享写失败一起丢失，其他设备下一轮就会把截断对象下载回来。
    // 共享写失败只影响跨设备传播，不能丢本地保护状态。
    try {
      await writeLocalState(appService, toDeviceLocalWebDavSyncState(state));
    } catch {
      // 本地写失败不阻止共享写：标记仍能经共享状态到达其他设备。
    }
    const remoteStateResult = await writeRemoteState(client, profile, state, removedKeys);
    if (!remoteStateResult.ok) {
      // 传输已生效但共享状态未持久化：下一轮同步会重新探测并可能再次报冲突
      // （可重试、无数据丢失）——如实上报而非谎报已收敛。本地保护状态已落盘。
      return results.map((r) =>
        r.ok
          ? { ...r, ok: false, message: '写入远端同步状态失败（本地保护状态已保存），请重试' }
          : r,
      );
    }
  }
  return results;
};
