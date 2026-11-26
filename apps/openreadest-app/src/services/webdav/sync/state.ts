export interface WebDavSyncStateFileFingerprint {
  size?: number;
  md5?: string;
  modifiedAt?: number;
  observedAt?: number;
}

export interface WebDavSyncStateRemoteFingerprint {
  etag?: string;
  lastModified?: string;
  size?: number;
}

export interface WebDavSyncStateEntry {
  local?: WebDavSyncStateFileFingerprint;
  remote?: WebDavSyncStateRemoteFingerprint;
  /**
   * 墓碑时间戳（毫秒），存在即表示该条目已删除。
   * 墓碑可携带删除前的内容指纹（local）：清扫时用它区分"删除那一刻就存在、
   * 此后未变的同一文件"与"删除后重新导入的同路径文件"。仅当 observed 为真
   * 时该指纹可信，见 observed。
   */
  deletedAt?: number;
  updatedAt?: number;
  /**
   * 最近一次对远端实际探测（PROPFIND）的时间戳（毫秒）。
   * 用于增量短路的兜底：条目在此时间窗内可信任缓存的 remote 指纹而跳过
   * PROPFIND；超过窗口后强制重新探测，保证远端被其他设备改动时可被检测。
   * 旧数据缺省 → 视为从未探测（首轮全量 PROPFIND），安全兼容。
   */
  remoteProbeAt?: number;
  /**
   * 墓碑专用：删除方设备当时确实观察到该文件（本设备自己的同步基准或当前文件），
   * local 内容指纹可用于同文件判定。旧版墓碑无此标记：其 local 可能继承自其他设备
   * （#18 的成因），读取时一律忽略。
   */
  observed?: boolean;
  /**
   * 本地状态专用，不出网：旧版本地状态遗留的活条目。旧版本把合并后的状态（含其他
   * 设备的 local+remote 配对）写进了本地状态文件，使用前必须按当前本地文件校验：
   * 本地文件存在且指纹一致才保留，否则按无基准（首次同步）处理（#20 自动同步路径）。
   */
  unverified?: boolean;
  /**
   * 上传后校验失败（或校验不可用）时由上传方写入：该条目的远端对象不可信。
   * 标记永不过期：只要本字段存在，任何 syncMode/冲突策略/设备都禁止下载该 key，
   * 直到一次**校验通过的上传**清除它（见同步引擎的上传后校验）。
   * 上传修复权限随时间放宽：
   * - 标记后 LOCAL_AUTHORITATIVE_TTL_MS 内：只有「标记方」可以上传修复；
   * - 超过该窗口后：任何有本地副本的设备都可以上传修复（标记方设备丢失/长期
   *   离线也不会永久卡死）。
   * 首次标记时间，重复失败不刷新（窗口以首次失败为基准）。
   * 共享状态需要发布这三个字段，否则跨设备保护失效。
   */
  localAuthoritativeAt?: number;
  /**
   * 标记方当时的本地内容指纹：只有当前本地文件与该指纹相等、且本设备自己的同步
   * 基准也是这份内容的设备，才算标记方，可以去修复/清标记。从未同步过该条目的
   * 设备没有基准，即使内容恰好相同也不是标记方（它不知道远端被写坏过）。
   * 随共享状态发布（活条目只剥 local，不剥这个字段）。
   */
  localAuthoritativeLocal?: WebDavSyncStateFileFingerprint;
  /**
   * 标记时观察到的坏远端指纹（上传后 PROPFIND 的结果，或 PUT 返回的 ETag）。
   * 上传修复前必须重新探测远端：远端指纹已不等于它 → 说明别人修好/改写过，
   * 放弃标记并按正常逻辑重新判断，绝不覆盖已校验的修复。
   * 随共享状态发布。
   */
  localAuthoritativeRemote?: WebDavSyncStateRemoteFingerprint;
}

/**
 * 「只有标记方可以上传修复」的窗口。超过后任何有本地副本的设备都可以上传修复。
 * 这**不是**标记的有效期：标记永不自动过期，下载在标记存续期间永久禁止。
 */
export const LOCAL_AUTHORITATIVE_TTL_MS = 24 * 60 * 60 * 1000;

/** 标记是否仍处于「只有标记方可以上传修复」的窗口内。 */
export const isLocalAuthoritativeOwnerOnly = (
  localAuthoritativeAt: number | undefined,
  now: number = Date.now(),
): boolean =>
  typeof localAuthoritativeAt === 'number' &&
  Number.isFinite(localAuthoritativeAt) &&
  now - localAuthoritativeAt < LOCAL_AUTHORITATIVE_TTL_MS;

/**
 * 本地指纹相等判定。两端都缺省视为相等（常规同步语义）。
 * 用于"本地文件自上次同步未变"与"当前内容是不是标记方写下的那份内容"。
 */
export const areLocalFingerprintsEqual = (
  a?: WebDavSyncStateFileFingerprint | null,
  b?: WebDavSyncStateFileFingerprint | null,
): boolean => {
  if (!a && !b) return true;
  if (!a || !b) return false;
  if (a.md5 && b.md5) return a.md5 === b.md5;
  if (typeof a.size === 'number' && typeof b.size === 'number') return a.size === b.size;
  return false;
};

export const hasLocalAuthoritativeMarker = (
  entry?: WebDavSyncStateEntry | null,
): entry is WebDavSyncStateEntry & { localAuthoritativeAt: number } =>
  typeof entry?.localAuthoritativeAt === 'number';

// 标记的新鲜度：updatedAt 随每次标记写入刷新（localAuthoritativeAt 只记首次，
// 供「仅标记方」窗口判定）。
const markerUpdatedAt = (entry?: WebDavSyncStateEntry | null): number =>
  typeof entry?.updatedAt === 'number' ? entry.updatedAt : 0;

// 标记的三个字段 + updatedAt：updatedAt 必须一起携带，否则 marker-only 条目
// 重新发布后会丢掉时间信息，下一次按新鲜度合并时退化成「都未知」。
const pickLocalAuthoritativeMarker = (
  entry?: WebDavSyncStateEntry,
): WebDavSyncStateEntry | null => {
  if (!hasLocalAuthoritativeMarker(entry)) return null;
  return {
    localAuthoritativeAt: entry.localAuthoritativeAt,
    ...(entry.localAuthoritativeLocal
      ? { localAuthoritativeLocal: entry.localAuthoritativeLocal }
      : {}),
    ...(entry.localAuthoritativeRemote
      ? { localAuthoritativeRemote: entry.localAuthoritativeRemote }
      : {}),
    ...(typeof entry.updatedAt === 'number' ? { updatedAt: entry.updatedAt } : {}),
  };
};

export const stripLocalAuthoritativeMarker = (
  entry: WebDavSyncStateEntry,
): WebDavSyncStateEntry => {
  if (!hasLocalAuthoritativeMarker(entry)) return entry;
  const {
    localAuthoritativeAt: _at,
    localAuthoritativeLocal: _local,
    localAuthoritativeRemote: _remote,
    ...rest
  } = entry;
  return rest;
};

/**
 * 标记是否由本设备产生（本地状态视角）：本设备自己的同步基准 local 必须就是
 * 标记方写下的那份内容。非标记方从共享状态看到标记时，自己的 local 是另一份
 * 内容（或根本没有 local），因此不会把别人的标记抄进本地状态。
 */
export const isOwnLocalAuthoritativeMarker = (
  entry?: WebDavSyncStateEntry,
): entry is WebDavSyncStateEntry & {
  localAuthoritativeAt: number;
  localAuthoritativeLocal: WebDavSyncStateFileFingerprint;
} =>
  hasLocalAuthoritativeMarker(entry) &&
  !!entry.localAuthoritativeLocal &&
  areLocalFingerprintsEqual(entry.local, entry.localAuthoritativeLocal);

/**
 * 本设备是否有资格修复/清除该标记（标记方判定）：
 * - 本设备自己的同步基准就是标记方那份内容（排除从未同步过的设备）；
 * - 当前本地文件仍是标记方上传失败时的内容（内容变了就不再是同一份修复对象）。
 */
export const isLocalAuthoritativeOwner = (
  entry: WebDavSyncStateEntry | undefined,
  localFingerprint?: WebDavSyncStateFileFingerprint | null,
): boolean => {
  if (!isOwnLocalAuthoritativeMarker(entry)) return false;
  if (!localFingerprint) return false;
  return areLocalFingerprintsEqual(localFingerprint, entry.localAuthoritativeLocal);
};

export interface WebDavSyncStateV1 {
  version: 1;
  updatedAt: number;
  entries: Record<string, WebDavSyncStateEntry>;
  /**
   * 本地状态文件格式，不出网。缺省为旧版（活条目可能混有其他设备的指纹），
   * LOCAL_STATE_FORMAT 起活条目只含本设备自己的指纹。共享状态版本号保持 1，
   * 旧客户端仍可读取。
   */
  localFormat?: number;
}

export const LOCAL_STATE_FORMAT = 2;

export const createEmptyWebDavSyncState = (): WebDavSyncStateV1 => ({
  version: 1,
  // 0 so an empty fallback state never wins the merge against a real synced state
  updatedAt: 0,
  entries: {},
});

const getEntryUpdatedAt = (entry: WebDavSyncStateEntry, stateUpdatedAt: number): number => {
  return Math.max(entry.updatedAt ?? stateUpdatedAt, entry.deletedAt ?? 0);
};

// P1-2：普通条目的 remote 是否就是 marker 记录的坏对象。持有旧快照的设备可能
// 先下载了坏远端，再以更晚的 updatedAt 把普通条目写回；若按 updatedAt 让它胜出，
// marker 就被顶掉，其他设备随后会再次下载坏对象。只有 remote 确实等于 marker
// 记录的坏远端（证明它描述的是同一个坏对象）时才推翻 updatedAt 规则；没有这个
// 相等关系时仍按 updatedAt 合并（远端已被修复/改写时 marker 本来就该让路）。
const describesMarkedBadRemote = (
  plainEntry: WebDavSyncStateEntry,
  markedEntry: WebDavSyncStateEntry,
): boolean => {
  if (plainEntry.deletedAt) return false;
  const bad = markedEntry.localAuthoritativeRemote;
  const remote = plainEntry.remote;
  if (!bad || !remote) return false;
  if (remote.etag && bad.etag) return remote.etag === bad.etag;
  if (remote.lastModified && bad.lastModified) return remote.lastModified === bad.lastModified;
  if (typeof remote.size === 'number' && typeof bad.size === 'number') {
    return remote.size === bad.size;
  }
  return false;
};

export const mergeWebDavSyncStates = (
  a: WebDavSyncStateV1,
  b: WebDavSyncStateV1,
): WebDavSyncStateV1 => {
  const entries: Record<string, WebDavSyncStateEntry> = {};
  const keys = new Set([...Object.keys(a.entries), ...Object.keys(b.entries)]);

  for (const key of keys) {
    const aEntry = a.entries[key];
    const bEntry = b.entries[key];
    if (!aEntry) {
      entries[key] = bEntry!;
      continue;
    }
    if (!bEntry) {
      entries[key] = aEntry;
      continue;
    }

    const aUpdatedAt = getEntryUpdatedAt(aEntry, a.updatedAt);
    const bUpdatedAt = getEntryUpdatedAt(bEntry, b.updatedAt);
    const aMarked = hasLocalAuthoritativeMarker(aEntry);
    const bMarked = hasLocalAuthoritativeMarker(bEntry);
    // P1-2：普通条目若描述的就是 marker 记录的坏远端，不得以更新的 updatedAt
    // 顶掉 marker——保留 marker 的字段与更新时间（它们是跨设备保护信号），
    // 普通条目只提供自己的 local/remote 基准。
    const forcedMarker =
      !aMarked && bMarked && describesMarkedBadRemote(aEntry, bEntry)
        ? bEntry
        : aMarked && !bMarked && describesMarkedBadRemote(bEntry, aEntry)
          ? aEntry
          : null;
    if (forcedMarker) {
      const plain = forcedMarker === aEntry ? bEntry : aEntry;
      const marker = pickLocalAuthoritativeMarker(forcedMarker);
      entries[key] = marker ? { ...stripLocalAuthoritativeMarker(plain), ...marker } : plain;
    } else if (aUpdatedAt === bUpdatedAt) {
      // 同毫秒并列的优先级：墓碑 > 「远端不可信」标记 > 普通条目。
      // 墓碑必须最先判：删除记录丢一次就再也不会传播（cover/config 没有
      // bookDeletedAt 兜底）；而标记与基准常常写在同一毫秒（自动同步连跑
      // 两轮），若让无标记的旧条目胜出，其他设备随后就会下载坏远端。
      if (aEntry.deletedAt || bEntry.deletedAt) {
        entries[key] = bEntry.deletedAt && !aEntry.deletedAt ? bEntry : aEntry;
      } else if (aMarked !== bMarked) {
        entries[key] = bMarked ? bEntry : aEntry;
      } else {
        entries[key] = aEntry;
      }
    } else {
      entries[key] = aUpdatedAt > bUpdatedAt ? aEntry : bEntry;
    }
  }

  return {
    version: 1,
    updatedAt: Math.max(a.updatedAt, b.updatedAt),
    entries,
  };
};

// 旧版本地状态升级：活条目的 local 指纹无法证明来自本设备，标记为 unverified，
// 由同步引擎在处理该条目时按当前本地文件校验；未处理的条目带着标记落盘，
// 下次再验。墓碑原样保留（其 local 是否可信由 observed 决定）。
export const upgradeLegacyLocalState = (state: WebDavSyncStateV1): WebDavSyncStateV1 => {
  if (state.localFormat === LOCAL_STATE_FORMAT) return state;
  const entries: Record<string, WebDavSyncStateEntry> = {};
  for (const [key, entry] of Object.entries(state.entries)) {
    entries[key] = !entry.deletedAt && entry.local ? { ...entry, unverified: true } : entry;
  }
  return { ...state, entries, localFormat: LOCAL_STATE_FORMAT };
};

// 共享状态（远端 webdav-sync-state.json）只发布跨设备有意义的信息：远端指纹、墓碑，
// 以及「远端不可信」标记的三个字段（localAuthoritativeAt/Local/Remote——不发布它们，
// 其他设备就会把截断的远端当成正常版本下载，或用自己的旧副本覆盖别人的修复）。
// 活条目的 local 指纹是设备私有的同步基准，发布出去会让其他设备把自己未变的文件
// 误判为本地变更/本地删除（#20 与 library.json 覆盖回退同根）；但
// localAuthoritativeLocal 是标记的判据而非同步基准，必须保留。墓碑只在 observed 时
// 保留删除前的内容指纹；旧版墓碑的指纹不再传播。unverified/localFormat 不出网。
export const toSharedWebDavSyncState = (state: WebDavSyncStateV1): WebDavSyncStateV1 => {
  const entries: Record<string, WebDavSyncStateEntry> = {};
  for (const [key, entry] of Object.entries(state.entries)) {
    // 三个 localAuthoritative* 字段都不在剥离列表里：它们必须随共享状态发布。
    const { local, unverified: _unverified, observed: _observed, ...shared } = entry;
    entries[key] =
      entry.deletedAt && entry.observed && local ? { ...shared, local, observed: true } : shared;
  }
  return { version: 1, updatedAt: state.updatedAt, entries };
};

// 本地状态（Settings 下的设备私有状态）只保留本设备自己产生的「远端不可信」标记：
// 非标记方从共享状态看到的标记只在内存视图里生效，不能落进本地状态，否则共享标记
// 清除后它会长期残留，把本设备永久挡在同步之外（探针 J）。
// 判断依据是 isOwnLocalAuthoritativeMarker：本地基准必须是标记方那份内容。
export const toDeviceLocalWebDavSyncState = (state: WebDavSyncStateV1): WebDavSyncStateV1 => {
  const entries: Record<string, WebDavSyncStateEntry> = {};
  for (const [key, entry] of Object.entries(state.entries)) {
    const ownEntry = isOwnLocalAuthoritativeMarker(entry)
      ? entry
      : stripLocalAuthoritativeMarker(entry);
    // 剥掉标记后什么都不剩（只有共享状态里那条标记、本设备从未同步过该条目）：
    // 不要在本地状态里留空条目，否则它会以 state.updatedAt 参与后续合并排序。
    if (Object.keys(ownEntry).length === 0) continue;
    entries[key] = ownEntry;
  }
  return { ...state, entries, localFormat: LOCAL_STATE_FORMAT };
};

// 本设备本轮的同步基准：墓碑按合并规则从共享状态继承（旧版墓碑去掉不可信的
// 内容指纹）；活条目只取本设备自己的 local+remote 配对（本地状态）。本设备从未
// 同步过的活条目没有基准，按首次同步处理；继承他人的远端指纹会掩盖对方上传的新版本。
// 「远端不可信」标记是跨设备信号，但只有当它是共享状态里那一份时才带到本设备条目上：
// - 本地状态自己写过标记、而共享状态里已经没有（别人修复成功或写入被顶掉）时，
//   自产标记保留到下一轮由「修复前重新探测」处理（远端已变则放弃标记，标记本身
//   不会自动过期）；他产标记就地丢弃；
// - 从未同步过该条目的设备只继承标记本身，不继承别人的指纹，且由于没有本地基准，
//   永远不被判为标记方（只跳过，不上传）。
export const buildDeviceWebDavSyncBase = (
  localState: WebDavSyncStateV1,
  remoteState: WebDavSyncStateV1,
): WebDavSyncStateV1 => {
  const merged = mergeWebDavSyncStates(localState, remoteState);
  const entries: Record<string, WebDavSyncStateEntry> = {};
  for (const [key, entry] of Object.entries(merged.entries)) {
    if (entry.deletedAt) {
      // 墓碑不需要保护标记：它只描述删除，且标记若残留会让清扫流程之外的分支误判。
      const tombstone = stripLocalAuthoritativeMarker(entry);
      if (tombstone.observed) {
        entries[key] = tombstone;
      } else {
        const { local: _local, ...rest } = tombstone;
        entries[key] = rest;
      }
      continue;
    }
    const rawOwn = localState.entries[key];
    // 空条目（旧实现或清理后的残留）不算本设备基准。
    const raw = rawOwn && Object.keys(rawOwn).length > 0 ? rawOwn : undefined;
    // 本设备基准只认活条目：本设备自己记的墓碑与共享状态里更新的活条目冲突时，
    // 不能把旧墓碑当成基准（否则旧删除会经本设备状态重新生效）。
    const own = raw && !raw.deletedAt ? raw : undefined;
    const ownMarker = pickLocalAuthoritativeMarker(own);
    const sharedMarker = pickLocalAuthoritativeMarker(remoteState.entries[key]);
    // 标记按新鲜度合并，而不是让共享状态无条件覆盖本设备：
    // 共享状态写入失败/被旧快照回写时，它可能停留在更早的坏远端指纹上（R1），
    // 而本设备本地状态记录的是最近一次真正写坏的对象（R2）。用 R1 去探测会把
    // 「远端仍是本设备写坏的那个对象」误判成「远端已被别人改写」，于是放弃标记
    // → 两端都「未变」→ 无需同步，坏远端永久留存（探针 GS）。
    // 只有本设备自己的标记（基准就是标记内容）才允许压过共享标记：他产残留
    // 不得借新的 updatedAt 长期占据，见探针 J。
    const preferOwnMarker =
      !!ownMarker &&
      isOwnLocalAuthoritativeMarker(own) &&
      // 时间相同也取本设备标记：本设备知道远端就是自己写坏的那个对象，而共享状态
      // 可能只是同毫秒的旧快照（写入失败的上一轮）。
      (!sharedMarker || markerUpdatedAt(ownMarker) >= markerUpdatedAt(sharedMarker));
    const marker = preferOwnMarker ? ownMarker : sharedMarker;
    if (own) {
      entries[key] = marker
        ? { ...stripLocalAuthoritativeMarker(own), ...marker }
        : stripLocalAuthoritativeMarker(own);
    } else if (marker) {
      // 本设备从未同步过该条目（没有自己的 local+remote 基准），但远端对象被
      // 标记为不可信：只继承标记本身。否则首次同步的设备会直接下载这个坏远端。
      entries[key] = marker;
    }
  }
  return { ...merged, entries, localFormat: LOCAL_STATE_FORMAT };
};

/**
 * 共享状态发布视图：本设备的条目 + 本轮未处理的其他设备条目。
 * buildDeviceWebDavSyncBase 只保留墓碑与本设备活条目（其他设备的活条目对本设备
 * 没有基准意义），如果把它直接写回共享状态，就会删掉其他设备刚发布的远端指纹，
 * 且 stateDirty 恒为真、每轮重写。按 updatedAt 合并可同时满足：本设备本轮更新的
 * 条目（updatedAt 已刷新）胜出，其他设备更晚的条目也保留。
 * removedKeys：本轮被主动删除的条目（墓碑复活等），必须从发布视图里移除，
 * 否则远端残留的旧墓碑会经合并再传播回来。
 */
/**
 * 从发布视图里移除本轮被主动删除的条目（墓碑复活等）。
 * 合并（含写入前重读、412 重试）会把远端残留的旧墓碑/旧条目重新加回来，所以每次
 * 合并后都要再删一次；本轮稍后重新写成活条目的 key 不能删（keepState 里有它）。
 */
export const dropRemovedSyncEntries = (
  state: WebDavSyncStateV1,
  keepState: WebDavSyncStateV1,
  removedKeys?: Iterable<string>,
): WebDavSyncStateV1 => {
  if (!removedKeys) return state;
  for (const key of removedKeys) {
    if (keepState.entries[key]) continue;
    delete state.entries[key];
  }
  return state;
};

export const buildSharedWebDavSyncPublishState = (
  deviceState: WebDavSyncStateV1,
  remoteState: WebDavSyncStateV1,
  removedKeys?: Iterable<string>,
): WebDavSyncStateV1 => {
  // 本设备视图放第一个参数：时间戳并列时 mergeWebDavSyncStates 取前者。同毫秒内
  // 刚写下的标记必须压过共享状态里的旧条目，否则标记会被静默丢掉（探针 GS）。
  const publish = mergeWebDavSyncStates(deviceState, remoteState);
  return dropRemovedSyncEntries(publish, deviceState, removedKeys);
};
