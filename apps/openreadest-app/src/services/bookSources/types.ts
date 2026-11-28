export interface BookSourceProvider {
  id: string;
  kind: 'opds' | 'json';
  displayName: string;
  /** 该 provider 需要用户填写的字段（域名、账号等） */
  fields: Array<{
    key: string;
    label: string;
    type: 'url' | 'text' | 'password';
    required: boolean;
  }>;
  validate(config: BookSourceConfig): Promise<
    | { ok: true; session?: { userId: string; userKey: string } }
    | { ok: false; reason: string }
  >;
  search(
    config: BookSourceConfig,
    query: string,
    page: number,
  ): Promise<{
    items: SourceItem[];
    hasMore: boolean;
  }>;
  resolveDownload(
    config: BookSourceConfig,
    item: SourceItem,
  ): Promise<{
    url: string;
    headers?: Record<string, string>;
    format?: string;
  }>;
}

export interface BookSourceConfig {
  providerId: string;
  /** 用户在表单里填的域名/账号；键名与 provider.fields 的 key 对应。 */
  values: Record<string, string>;
}

export interface SourceItem {
  id: string;
  title: string;
  authors: string[];
  coverUrl?: string;
  format?: string;
  sizeBytes?: number;
  detailUrl?: string;
  description?: string;
  publisher?: string;
  published?: string;
  language?: string;
  pages?: number;
}

/** 用户注册并持久化在 settings.bookSources 里的源。 */
export interface BookSourceRecord extends BookSourceConfig {
  /** 源的稳定标识，用于结果卡片与下载缓存键。 */
  id: string;
  displayName: string;
  enabled: boolean;
}

export type BookSourceErrorCode =
  | 'invalid-config'
  | 'network'
  | 'timeout'
  | 'http'
  | 'auth'
  | 'parse';

/** Provider 内部统一抛出的错误；聚合层据此生成单源失败结果。 */
export class BookSourceError extends Error {
  readonly code: BookSourceErrorCode;
  readonly status?: number;

  constructor(code: BookSourceErrorCode, message: string, status?: number) {
    super(message);
    this.name = 'BookSourceError';
    this.code = code;
    this.status = status;
  }
}

/** 分页时给缓存设上限，避免长时间搜索后常驻内存。 */
export const ITEM_CACHE_LIMIT = 500;
