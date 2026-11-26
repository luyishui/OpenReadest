import { fetchWithAuth } from '@/app/opds/utils/opdsReq';
import { READEST_OPDS_USER_AGENT } from '@/services/constants';
import { isWebAppPlatform } from '@/services/environment';

import { getByPath } from './jsonPath';
import {
  BookSourceConfig,
  BookSourceError,
  BookSourceProvider,
  ITEM_CACHE_LIMIT,
  SourceItem,
} from './types';

export const JSON_SEARCH_TIMEOUT_MS = 15000;

const DEFAULT_VALUE_KEY = 'apiKey';

type AuthType = 'none' | 'header' | 'query';

interface AuthSpec {
  type: AuthType;
  name: string;
  value: string;
  valueKey: string;
}

/** 搜索结果里的原始行只在内存里保留，供 resolveDownload 取下载地址。 */
const itemCache = new Map<string, unknown>();

const cacheKey = (values: Record<string, string>, itemId: string): string =>
  `${values['baseUrl'] ?? ''}|${values['search.path'] ?? ''}|${itemId}`;

const rememberRow = (key: string, row: unknown) => {
  if (itemCache.size >= ITEM_CACHE_LIMIT && !itemCache.has(key)) {
    const oldest = itemCache.keys().next().value;
    if (oldest !== undefined) itemCache.delete(oldest);
  }
  itemCache.set(key, row);
};

const resolveAuth = (values: Record<string, string>): AuthSpec => {
  const type = (values['auth.type'] ?? 'none') as AuthType;
  const name = values['auth.name']?.trim() ?? '';
  const valueKey = values['auth.valueFrom']?.trim() || DEFAULT_VALUE_KEY;
  return {
    type: type === 'header' || type === 'query' ? type : 'none',
    name,
    value: values[valueKey] ?? '',
    valueKey,
  };
};

const validateValues = (
  values: Record<string, string>,
): { ok: true } | { ok: false; reason: string } => {
  const baseUrl = values['baseUrl']?.trim() ?? '';
  if (!baseUrl) return { ok: false, reason: 'Base URL is required' };

  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return { ok: false, reason: 'Base URL must be an absolute URL' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: 'Base URL must start with http:// or https://' };
  }

  const searchPath = values['search.path'] ?? '';
  if (!searchPath.trim()) return { ok: false, reason: 'Search path is required' };
  // POST 把查询和页码放进 JSON body，路径本身可以不携带占位符；GET 只能靠查询串传参。
  const isPost = (values['search.method'] ?? 'GET').toUpperCase() === 'POST';
  if (!isPost && !searchPath.includes('{query}')) {
    return { ok: false, reason: 'Search path must contain {query} for GET requests' };
  }
  if (!values['search.itemsPath']?.trim()) {
    return { ok: false, reason: 'Items path is required' };
  }
  if (!values['mapping.id']?.trim()) {
    return { ok: false, reason: 'ID mapping is required' };
  }
  if (!values['mapping.title']?.trim()) {
    return { ok: false, reason: 'Title mapping is required' };
  }
  if (!values['mapping.download']?.trim()) {
    return { ok: false, reason: 'Download mapping is required' };
  }

  const auth = resolveAuth(values);
  if (auth.type !== 'none') {
    if (!auth.name) return { ok: false, reason: 'Authentication name is required' };
    if (!auth.value) {
      return {
        ok: false,
        reason: `Authentication value "${auth.valueKey}" is missing`,
      };
    }
  }
  return { ok: true };
};

const asString = (value: unknown): string => {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
};

/**
 * An empty mapping path must mean "not configured", not "return the whole row":
 * otherwise clearing the optional cover/download field exposes arbitrary row
 * fields as a URL.
 */
const mappedValue = (row: unknown, path?: string): unknown =>
  path?.trim() ? getByPath(row, path) : undefined;

const authorName = (author: unknown): string => {
  if (typeof author === 'string') return author;
  if (author && typeof author === 'object' && 'name' in author) return asString(author.name);
  return '';
};

const asAuthors = (value: unknown): string[] => {
  if (Array.isArray(value)) {
    return value.map(authorName).filter(Boolean);
  }
  if (typeof value === 'string') {
    return value
      .split(/[,;]/)
      .map((name) => name.trim())
      .filter(Boolean);
  }
  return [];
};

const asBytes = (value: unknown): number | undefined => {
  const numeric = typeof value === 'string' ? Number(value) : value;
  return typeof numeric === 'number' && Number.isFinite(numeric) && numeric > 0
    ? numeric
    : undefined;
};

const asUrl = (value: unknown): string | undefined => {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (value && typeof value === 'object') {
    if ('url' in value) {
      const url = asString(value.url);
      if (url) return url;
    }
    if ('href' in value) {
      const href = asString(value.href);
      if (href) return href;
    }
  }
  return undefined;
};

const resolveAbsolute = (raw: string, baseUrl: string): string | undefined => {
  try {
    return new URL(raw, baseUrl).toString();
  } catch {
    return undefined;
  }
};

export const customJsonProvider: BookSourceProvider = {
  id: 'custom-json',
  kind: 'json',
  displayName: 'Generic JSON',
  fields: [
    { key: 'baseUrl', label: 'Base URL', type: 'url', required: true },
    { key: 'apiKey', label: 'API Key', type: 'password', required: false },
  ],

  validate: async (config) => validateValues(config.values),

  search: async (config, query, page) => {
    const values = config.values;
    const validation = validateValues(values);
    if (!validation.ok) throw new BookSourceError('invalid-config', validation.reason);

    const baseUrl = (values['baseUrl'] ?? '').trim();
    const searchPath = (values['search.path'] ?? '')
      .replace('{query}', encodeURIComponent(query))
      .replace('{page}', String(page));
    const auth = resolveAuth(values);

    let url: URL;
    try {
      url = new URL(searchPath, baseUrl);
    } catch {
      throw new BookSourceError('invalid-config', 'Search path is not a valid URL');
    }
    if (auth.type === 'query') url.searchParams.set(auth.name, auth.value);

    const headers: Record<string, string> = {
      'User-Agent': READEST_OPDS_USER_AGENT,
      Accept: 'application/json',
    };
    if (auth.type === 'header') headers[auth.name] = auth.value;
    // The API key is in the URL for query auth, so the proxy cannot infer it
    // from a header; mark it explicitly to keep the response out of the cache.
    if (auth.type === 'query' && isWebAppPlatform()) headers['X-Proxy-Auth'] = '1';

    const method = (values['search.method'] ?? 'GET').toUpperCase() === 'POST' ? 'POST' : 'GET';
    const body = method === 'POST' ? JSON.stringify({ query, page }) : undefined;
    if (body) headers['Content-Type'] = 'application/json';

    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;

    const run = async (): Promise<{ items: SourceItem[]; hasMore: boolean }> => {
      const res = await fetchWithAuth(url.toString(), '', '', isWebAppPlatform(), {
        method,
        headers,
        body,
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new BookSourceError('http', `HTTP ${res.status}`, res.status);
      }

      let data: unknown;
      try {
        data = await res.json();
      } catch {
        throw new BookSourceError('parse', 'Response is not valid JSON');
      }

      const itemsPath = values['search.itemsPath'] ?? '';
      const rows = getByPath(data, itemsPath);
      if (!Array.isArray(rows)) {
        throw new BookSourceError('parse', `Items path "${itemsPath}" did not resolve to an array`);
      }

      const items: SourceItem[] = [];
      rows.forEach((raw, index) => {
        if (controller.signal.aborted) {
          throw new BookSourceError('timeout', 'Search timed out');
        }
        const title = asString(mappedValue(raw, values['mapping.title']));
        if (!title) return;

        const id = asString(mappedValue(raw, values['mapping.id'])) || `p${page}:${index}`;
        rememberRow(cacheKey(values, id), raw);

        const cover = asUrl(mappedValue(raw, values['mapping.cover']));
        const format = asString(mappedValue(raw, values['mapping.format']));
        const size = asBytes(mappedValue(raw, values['mapping.size']));
        items.push({
          id,
          title,
          authors: asAuthors(mappedValue(raw, values['mapping.author'])),
          ...(cover ? { coverUrl: resolveAbsolute(cover, baseUrl) ?? cover } : {}),
          ...(format ? { format: format.trim().toLowerCase().replace(/^\./, '') } : {}),
          ...(size ? { sizeBytes: size } : {}),
        });
      });

      const hasMorePath = values['search.hasMorePath']?.trim();
      const hasMore = hasMorePath ? Boolean(getByPath(data, hasMorePath)) : false;
      return { items, hasMore };
    };

    try {
      // 与 OPDS 检索一致：不依赖传输层尊重 AbortSignal，用 Promise.race 保证超时。
      // iOS 15 / macOS 12 WebView 不支持静态 withResolvers，改为捕获 reject。
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new BookSourceError('timeout', 'Search timed out'));
        }, JSON_SEARCH_TIMEOUT_MS);
      });
      return await Promise.race([run(), timeout]);
    } catch (error) {
      if (error instanceof BookSourceError) throw error;
      const aborted = controller.signal.aborted || (error as Error)?.name === 'AbortError';
      throw new BookSourceError(
        aborted ? 'timeout' : 'network',
        aborted ? 'Search timed out' : 'Network request failed',
      );
    } finally {
      clearTimeout(timer);
    }
  },

  resolveDownload: async (config: BookSourceConfig, item: SourceItem) => {
    const values = config.values;
    const baseUrl = values['baseUrl']?.trim() ?? '';
    const row = itemCache.get(cacheKey(values, item.id));
    if (row === undefined) {
      throw new BookSourceError('parse', 'Item is no longer available; search again');
    }

    const rawUrl = asUrl(mappedValue(row, values['mapping.download']));
    if (!rawUrl) {
      throw new BookSourceError('parse', 'Download mapping did not resolve to a URL');
    }
    const url = resolveAbsolute(rawUrl, baseUrl);
    if (!url) throw new BookSourceError('parse', 'Download URL is invalid');

    const downloadUrl = new URL(url);
    if (downloadUrl.protocol !== 'http:' && downloadUrl.protocol !== 'https:') {
      throw new BookSourceError('invalid-config', 'Download URL must start with http:// or https://');
    }

    // Do not attach the configured API key to a cross-origin download URL
    // (JSON sources often point at a CDN different from baseUrl).
    let sameOrigin = false;
    try {
      sameOrigin = downloadUrl.origin === new URL(baseUrl).origin;
    } catch {
      sameOrigin = false;
    }
    const auth = resolveAuth(values);
    const headers: Record<string, string> = {};
    if (sameOrigin) {
      if (auth.type === 'header') headers[auth.name] = auth.value;
      if (auth.type === 'query') {
        downloadUrl.searchParams.set(auth.name, auth.value);
        if (isWebAppPlatform()) headers['X-Proxy-Auth'] = '1';
      }
    }

    const format = asString(mappedValue(row, values['mapping.format']));
    return {
      url: downloadUrl.toString(),
      headers,
      format: format ? format.trim().toLowerCase().replace(/^\./, '') : item.format,
    };
  },
};
