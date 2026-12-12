/**
 * 协议无关的远端存储适配器契约。
 *
 * 不变量：
 * - 适配器只负责传输与能力声明，不得在此层做内容合并；现有 contentMerge、lease、
 *   fingerprint、墓碑与 statisticsSync 逻辑由上层引擎复用。
 * - stat/getText/getBytes 在目标不存在时返回 null；其余失败必须抛出 SyncAdapterError，
 *   便于上层按 code/status 决定重试或冲突处理。
 * - capabilities.supportsStrongIfMatch 为 false 时，若调用方传入 ifMatch/ifNoneMatch，
 *   适配器必须抛 SyncAdapterError('unsupported')，不得静默忽略条件写，避免并发覆盖。
 */

/** 同步后端类型；iCloud 明确不在本轮范围内。 */
export type SyncProviderType = 'webdav' | 's3' | 'onedrive' | 'gdrive';

/** 统一错误码，供多后端错误归一化与 UI 文案映射。 */
export type SyncAdapterErrorCode =
  | 'not-found'
  | 'unauthorized'
  | 'forbidden'
  | 'conflict'
  | 'rate-limited'
  | 'network'
  | 'unsupported'
  | 'invalid-response'
  | 'unknown';

export interface SyncAdapterErrorOptions {
  /** HTTP 状态码；非 HTTP 后端可缺省。 */
  status?: number;
  /** 是否允许上层直接重试；缺省按错误码与状态码推断。 */
  retryable?: boolean;
  /** 原始异常，仅用于日志与诊断，不得包含用户书籍正文。 */
  cause?: unknown;
}

export class SyncAdapterError extends Error {
  readonly providerId: SyncProviderType;
  readonly code: SyncAdapterErrorCode;
  readonly status?: number;
  readonly retryable: boolean;
  override readonly cause?: unknown;

  constructor(
    providerId: SyncProviderType,
    code: SyncAdapterErrorCode,
    message: string,
    options: SyncAdapterErrorOptions = {},
  ) {
    super(message);
    this.name = 'SyncAdapterError';
    this.providerId = providerId;
    this.code = code;
    this.status = options.status;
    this.retryable =
      options.retryable ??
      (code === 'network' ||
        code === 'rate-limited' ||
        (options.status !== undefined && options.status >= 500));
    this.cause = options.cause;
  }
}

/** 后端能力位；上层据此决定是否使用条件写、目录探测或分片上传。 */
export interface RemoteStorageCapabilities {
  /** 是否支持强 ETag/If-Match 条件写；为 false 时上层需退化为租约/指纹校验。 */
  supportsStrongIfMatch: boolean;
  /** 是否支持目录语义；对象存储（S3）通常为 false，需用前缀模拟。 */
  supportsDirectories: boolean;
  /** 单次上传上限（字节）；缺省表示由后端自行限制。 */
  maxSingleUploadBytes?: number;
}

/** stat 的归一化结果；不存在的路径返回 null 而不是抛错。 */
export interface RemoteFileStat {
  path: string;
  isDirectory: boolean;
  size: number | null;
  etag: string | null;
  /** Unix epoch 毫秒；后端不提供时为 null。 */
  lastModified: number | null;
}

/** list 的单条目；对象存储可能不返回目录项。 */
export interface RemoteFileEntry {
  path: string;
  isDirectory?: boolean;
  size?: number;
  etag?: string;
  lastModified?: number;
}

export interface PutBytesOptions {
  contentType?: string;
  /** 强条件写：仅当远端 ETag 匹配时成功；无强 ETag 能力的后端必须抛 unsupported。 */
  ifMatch?: string;
  /** 强条件写：仅当远端不存在时成功；无强 ETag 能力的后端必须抛 unsupported。 */
  ifNoneMatch?: string;
}

export interface TransferOptions {
  /** 用于用户取消；适配器应在 SAFE 边界检查并在取消时抛 network/unknown。 */
  signal?: AbortSignal;
  /** 已传输字节与可选总字节；仅用于 UI 进度，不得记录路径或内容。 */
  onProgress?: (transferred: number, total?: number) => void;
}

export interface RemoteWriteResult {
  etag?: string;
  lastModified?: number;
}

/**
 * 统一远端存储接口。现有 WebDAV 客户端在 Wave 1 包装为该接口；
 * S3/OneDrive/Google Drive 后续只实现本契约，不修改同步引擎核心。
 */
export interface RemoteStorageAdapter {
  readonly providerId: SyncProviderType;
  readonly capabilities: RemoteStorageCapabilities;

  /** 轻量连通性与鉴权检查；失败时抛 SyncAdapterError。 */
  testConnection(): Promise<void>;

  /** 可选：确保基础目录/桶前缀存在；对象存储可空实现。 */
  ensureBaseLayout?(): Promise<void>;

  /** 读取元数据；不存在返回 null。 */
  stat(path: string): Promise<RemoteFileStat | null>;

  /** 列出前缀下的文件；不存在的前缀返回空数组。 */
  list(prefix: string): Promise<RemoteFileEntry[]>;

  /** 读取 UTF-8 文本；不存在返回 null。 */
  getText(path: string): Promise<string | null>;

  /** 读取二进制；不存在返回 null。 */
  getBytes(path: string): Promise<Uint8Array | null>;

  /** 写入二进制；条件写语义见 PutBytesOptions。 */
  putBytes(path: string, body: Uint8Array, opts?: PutBytesOptions): Promise<RemoteWriteResult>;

  /** 流式下载到本地文件，避免大书进入 JS 堆内存。 */
  downloadToFile(remotePath: string, localPath: string, opts?: TransferOptions): Promise<void>;

  /** 从本地文件流式上传；ifMatch/ifNoneMatch 语义与 putBytes 一致。 */
  uploadFromFile(
    localPath: string,
    remotePath: string,
    opts?: PutBytesOptions & TransferOptions,
  ): Promise<RemoteWriteResult>;

  /** 删除文件或空目录；不存在视为成功（幂等）。 */
  delete(path: string): Promise<void>;
}
