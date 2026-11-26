import { getFileExtFromMimeType } from '@/libs/document';
import { MIME, parseMediaType, resolveURL, validateOPDSURL } from '@/app/opds/utils/opdsUtils';
import { needsProxy, probeAuth } from '@/app/opds/utils/opdsReq';
import { READEST_OPDS_USER_AGENT } from '@/services/constants';
import { isWebAppPlatform } from '@/services/environment';
import {
  searchCatalog,
  type SourceSearchError,
  type SourceSearchHit,
} from '@/services/opds/sourceSearch';
import { type OPDSLink, type OPDSCatalog, type OPDSPublication, REL } from '@/types/opds';

import {
  BookSourceError,
  ITEM_CACHE_LIMIT,
  type BookSourceConfig,
  type BookSourceProvider,
  type SourceItem,
} from './types';

interface CachedAcquisition {
  link: OPDSLink;
  baseURL: string;
}

/** Only send catalog credentials to the catalog itself, never to a CDN it links to. */
const isSameOrigin = (first: string, second: string): boolean => {
  try {
    return new URL(first).origin === new URL(second).origin;
  } catch {
    return false;
  }
};

// 检索结果里的条目在点击下载时只剩 id，这里缓存原始 acquisition 链接，
// 用 FIFO + 上限避免长会话把整本目录攒在内存里。
const acquisitions = new Map<string, CachedAcquisition>();

const cacheAcquisition = (key: string, value: CachedAcquisition): void => {
  acquisitions.delete(key);
  if (acquisitions.size >= ITEM_CACHE_LIMIT) {
    const oldest = acquisitions.keys().next().value;
    if (oldest !== undefined) acquisitions.delete(oldest);
  }
  acquisitions.set(key, value);
};

/** OPDS 的 rel 可能是字符串或字符串数组（foliate 两种都给）。 */
const relsOf = (link: OPDSLink): string[] =>
  (Array.isArray(link.rel) ? link.rel : [link.rel ?? '']).filter((rel): rel is string =>
    Boolean(rel),
  );

const authorsOf = (publication: OPDSPublication): string[] => {
  // OPDS 1.2 的 author 是 Atom person，但有些源直接给字符串。
  const authors = (publication.metadata?.author ?? []) as unknown as Array<
    string | { name?: string } | undefined
  >;
  return authors
    .map((author) => (typeof author === 'string' ? author : author?.name))
    .filter((name): name is string => Boolean(name));
};

const formatOf = (link?: OPDSLink): string | undefined =>
  getFileExtFromMimeType(parseMediaType(link?.type)?.mediaType) || undefined;

const sizeOf = (link?: OPDSLink): number | undefined => {
  if (!link) return undefined;
  const length = (link as OPDSLink & { length?: string | number }).length;
  const properties = link.properties as
    | (OPDSLink['properties'] & { size?: string | number })
    | undefined;
  const raw = length ?? properties?.size;
  const value = typeof raw === 'string' ? Number(raw) : raw;
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
};

const hostOf = (url: string): string => {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
};

const toCatalog = (values: Record<string, string>): OPDSCatalog => {
  const url = (values['url'] ?? '').trim();
  const catalog: OPDSCatalog = {
    id: values['id'] || url,
    name: values['name'] || hostOf(url),
    url,
  };
  const username = values['username']?.trim();
  const password = values['password'];
  if (username) catalog.username = username;
  if (password) catalog.password = password;
  return catalog;
};

const toSourceItem = (
  publication: OPDSPublication,
  baseURL: string,
  index: number,
): { item: SourceItem; acquisition?: OPDSLink } => {
  const title = publication.metadata?.title ?? '';
  const links = publication.links ?? [];
  const acquisition = links.find((link) => relsOf(link).some((rel) => rel.includes(REL.ACQ)));
  const id = publication.metadata?.identifier || acquisition?.href || `${title}:${index}`;

  const item: SourceItem = { id, title, authors: authorsOf(publication) };

  const cover =
    publication.images?.find((image) =>
      relsOf(image).some((rel) => REL.COVER.some((coverRel) => rel.includes(coverRel))),
    ) ?? publication.images?.[0];
  if (cover) item.coverUrl = resolveURL(cover.href, baseURL);

  const format = formatOf(acquisition);
  if (format) item.format = format;

  const size = sizeOf(acquisition);
  if (size) item.sizeBytes = size;

  const detail = links.find((link) => parseMediaType(link.type)?.mediaType === MIME.HTML);
  if (detail) item.detailUrl = resolveURL(detail.href, baseURL);

  return { item, acquisition };
};

const toSearchError = (code: SourceSearchError, status?: number): BookSourceError => {
  switch (code) {
    case 'timeout':
      return new BookSourceError('timeout', 'Search timed out');
    case 'network':
      return new BookSourceError('network', 'Network request failed');
    case 'http':
      return new BookSourceError('http', status ? `HTTP ${status}` : 'HTTP request failed', status);
    default:
      // not-opds / no-search：目录可达但没有可用的检索入口。
      return new BookSourceError('parse', 'Catalog is not OPDS or does not support search');
  }
};

const validate = async (
  config: BookSourceConfig,
): Promise<{ ok: true } | { ok: false; reason: string }> => {
  const values = config.values ?? {};
  const url = (values['url'] ?? '').trim();
  if (!url) return { ok: false, reason: 'URL is required' };

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, reason: 'Invalid URL format' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: 'Invalid URL format' };
  }

  const result = await validateOPDSURL(
    url,
    values['username']?.trim() || undefined,
    values['password'] || undefined,
    isWebAppPlatform(),
  );
  return result.isValid
    ? { ok: true }
    : { ok: false, reason: result.error || 'Invalid OPDS catalog' };
};

const search = async (
  config: BookSourceConfig,
  query: string,
  _page: number,
): Promise<{ items: SourceItem[]; hasMore: boolean }> => {
  const catalog = toCatalog(config.values ?? {});
  const hit: SourceSearchHit = await searchCatalog(catalog, query);

  if (hit.error) throw toSearchError(hit.error, hit.status);

  const items = hit.publications.map((publication, index) => {
    const { item, acquisition } = toSourceItem(publication, hit.baseURL, index);
    if (acquisition) {
      cacheAcquisition(`${catalog.url}|${item.id}`, { link: acquisition, baseURL: hit.baseURL });
    }
    return item;
  });

  // OPDS 1.2 的 OpenSearch 第一页不接受 page 参数，这里只返回当前页。
  return { items, hasMore: false };
};

const resolveDownload = async (
  config: BookSourceConfig,
  item: SourceItem,
): Promise<{ url: string; headers?: Record<string, string>; format?: string }> => {
  const values = config.values ?? {};
  const catalogURL = (values['url'] ?? '').trim();
  const cached = acquisitions.get(`${catalogURL}|${item.id}`);
  if (!cached) {
    throw new BookSourceError('parse', 'Download link is not available; search this source again');
  }

  const url = resolveURL(cached.link.href, cached.baseURL);
  const headers: Record<string, string> = {
    'User-Agent': READEST_OPDS_USER_AGENT,
    Accept: '*/*',
  };

  const username = values['username']?.trim();
  const password = values['password'];
  if ((username || password) && isSameOrigin(url, catalogURL)) {
    const authorization = await probeAuth(url, username, password, needsProxy(url));
    if (authorization) headers['Authorization'] = authorization;
  }

  const format = formatOf(cached.link);
  return {
    url,
    headers,
    ...(format ? { format } : {}),
  };
};

export const opdsProvider: BookSourceProvider = {
  id: 'opds',
  kind: 'opds',
  displayName: 'OPDS',
  fields: [
    { key: 'url', label: 'URL', type: 'url', required: true },
    { key: 'username', label: 'Username (optional)', type: 'text', required: false },
    { key: 'password', label: 'Password (optional)', type: 'password', required: false },
  ],
  validate,
  search,
  resolveDownload,
};
