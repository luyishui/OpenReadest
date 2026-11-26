import { getFeed, getOpenSearch, SYMBOL as FOLIATE_SYMBOL } from 'foliate-js/opds.js';

import { fetchWithAuth } from '@/app/opds/utils/opdsReq';
import { isSearchLink, MIME, parseMediaType, resolveURL } from '@/app/opds/utils/opdsUtils';
import { isWebAppPlatform } from '@/services/environment';
import { OPDSFeed, OPDSLink, OPDSCatalog, OPDSPublication, OPDSSearch, SYMBOL } from '@/types/opds';

export type SourceSearchError =
  | 'timeout'
  | 'network'
  | 'not-opds'
  | 'no-search'
  | 'http'
  | 'invalid-config'
  | 'auth'
  | 'parse';

export interface SourceSearchHit {
  catalog: OPDSCatalog;
  publications: OPDSPublication[];
  /** Base URL used to resolve relative cover / acquisition links. */
  baseURL: string;
  error?: SourceSearchError;
  status?: number;
  /** Provider/diagnostic detail; the UI can show it in a tooltip. */
  message?: string;
  /** Whether the returned feed advertises a `rel=next` page. */
  hasMore?: boolean;
  /** OpenSearch `totalResults` when the feed publishes one. */
  total?: number;
}

const SEARCH_TIMEOUT_MS = 15000;
const SEARCH_PAGE_SIZE = '20';

class SearchError extends Error {
  code: SourceSearchError;
  status?: number;

  constructor(code: SourceSearchError, message: string, status?: number) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

// 有些源的 OpenSearch 描述把 HTML 搜索页放在第一个 <Url>，Atom feed 放第二个；
// foliate 的 getOpenSearch 会取 $urls[0]，于是把网页当 feed 解析。这里把最匹配
// 的 <Url> 移到最前，并优先选择带 profile=opds-catalog 的 Atom 模板，同时保留
// 其他 Atom 候选，避免把真正可用的 OPDS 模板删掉。
const isOpdsAtomType = (type: string | null): boolean => {
  const parsed = parseMediaType(type ?? undefined);
  return (
    parsed?.mediaType === MIME.ATOM &&
    parsed.parameters['profile']?.toLowerCase() === 'opds-catalog'
  );
};

const preferAtomSearchDoc = (doc: Document): Document => {
  const urls = Array.from(doc.getElementsByTagNameNS('*', 'Url'));
  if (urls.length <= 1) return doc;
  const rank = (url: Element): number => {
    const type = url.getAttribute('type');
    if (isOpdsAtomType(type)) return 0;
    if (parseMediaType(type ?? undefined)?.mediaType === MIME.ATOM) return 1;
    return 2;
  };
  const best = urls.reduce(
    (acc, url, index) => (rank(url) < rank(urls[acc] as Element) ? index : acc),
    0,
  );
  if (best === 0) return doc;
  const clone = doc.cloneNode(true) as Document;
  const cloneUrls = Array.from(clone.getElementsByTagNameNS('*', 'Url'));
  const bestNode = cloneUrls[best];
  const firstNode = cloneUrls[0];
  if (bestNode?.parentNode && firstNode) {
    bestNode.parentNode.insertBefore(bestNode, firstNode);
  }
  return clone;
};

const isAtomDocument = (doc: Document): boolean =>
  doc.documentElement?.localName === 'feed' &&
  doc.getElementsByTagNameNS('*', 'parsererror').length === 0;

/** OPDS 1.2 may return publications either directly or inside <group> elements. */
const publicationsOf = (feed: OPDSFeed | null): OPDSPublication[] => [
  ...(feed?.publications ?? []),
  ...(feed?.groups ?? []).flatMap((group) => group.publications ?? []),
];

// foliate 把 OPDS 的 content/summary 写在它自己模块内的 Symbol 上，和
// `@/types/opds` 里声明的 Symbol 不是同一个。在这里做一次适配，避免上层
// 用 SYMBOL.CONTENT 永远取不到简介。
const attachPublicationContent = (feed: OPDSFeed | null): OPDSFeed | null => {
  for (const publication of publicationsOf(feed)) {
    const metadata = publication.metadata as unknown as Record<symbol, unknown>;
    const content = metadata[FOLIATE_SYMBOL.CONTENT];
    if (content) metadata[SYMBOL.CONTENT] = content;
  }
  return feed;
};

const fetchDocument = async (
  url: string,
  catalog: OPDSCatalog,
  signal: AbortSignal,
): Promise<{ doc: Document; baseURL: string }> => {
  const useProxy = isWebAppPlatform();
  const res = await fetchWithAuth(url, catalog.username, catalog.password, useProxy, { signal });
  if (!res.ok) {
    throw new SearchError('http', `HTTP ${res.status}`, res.status);
  }
  const text = await res.text();
  const doc = new DOMParser().parseFromString(text, 'text/xml');
  return { doc, baseURL: res.url || url };
};

/** 把 OpenSearch 模板展开成实际查询 URL（与 OPDS 页面 quickSearch 的规则一致）。 */
const buildSearchURL = (search: OPDSSearch, query: string, baseURL: string): string => {
  const values = new Map<string, string>();
  for (const param of search.params ?? []) {
    if (param.name === 'count') {
      values.set(param.name, SEARCH_PAGE_SIZE);
    } else if (param.name === 'startPage') {
      values.set(param.name, '1');
    } else if (param.name === 'searchTerms') {
      values.set(param.name, query);
    } else {
      values.set(param.name, param.value ?? '');
    }
  }

  const map = new Map<string | undefined, Map<string | null, string>>();
  for (const param of search.params ?? []) {
    // 默认命名空间在 foliate 的 getOpenSearch().search() 里是 `undefined`，
    // 不能用 `null`：Map 会区分两者，用 null 会让 searchTerms 回落成空串。
    const ns = param.ns ?? undefined;
    if (!map.has(ns)) map.set(ns, new Map());
    map.get(ns)!.set(param.name, values.get(param.name) ?? '');
  }

  return resolveURL(
    search.search(map as unknown as Map<string | null, Map<string | null, string>>),
    baseURL,
  );
};

/** 结果 feed 的下页链接；foliate 会把 rel 按空格切成数组，两种形态都要认。 */
const findNextLink = (feed: OPDSFeed | null): OPDSLink | undefined =>
  feed?.links?.find((link) => {
    const rel = link.rel;
    if (!rel) return false;
    return typeof rel === 'string' ? rel.split(/\s+/).includes('next') : rel.includes('next');
  });

/** OpenSearch 的 totalResults；foliate 把它映射到 metadata.numberOfItems。 */
const getFeedTotal = (feed: OPDSFeed | null): number | undefined => {
  const total = feed?.metadata?.numberOfItems;
  return typeof total === 'number' && Number.isFinite(total) ? total : undefined;
};

/** 入口 feed → rel=search 链接 → OpenSearch 描述 / Atom 模板 → 第一页结果 URL。 */
const resolveResultURL = async (
  catalog: OPDSCatalog,
  query: string,
  signal: AbortSignal,
): Promise<string> => {
  const entry = await fetchDocument(catalog.url, catalog, signal);
  if (!isAtomDocument(entry.doc)) {
    throw new SearchError('not-opds', 'Not an OPDS feed');
  }
  const feed = getFeed(entry.doc) as OPDSFeed | null;
  if (!feed) {
    throw new SearchError('not-opds', 'Not an OPDS feed');
  }

  const searchLink = feed.links?.find(isSearchLink);
  if (!searchLink) {
    throw new SearchError('no-search', 'Catalog does not advertise search');
  }

  let search: OPDSSearch | null = null;
  let baseURL = entry.baseURL;

  if (parseMediaType(searchLink.type)?.mediaType === MIME.OPENSEARCH) {
    const descURL = resolveURL(searchLink.href, entry.baseURL);
    const desc = await fetchDocument(descURL, catalog, signal);
    try {
      search = getOpenSearch(preferAtomSearchDoc(desc.doc));
    } catch {
      // 描述文档不是合法的 OpenSearch（缺 Url 元素）——归类为「不提供检索」，
      // 不要落到 network，否则用户会以为是网络故障。
      throw new SearchError('no-search', 'Invalid OpenSearch description');
    }
    baseURL = desc.baseURL;
  } else {
    // Atom 模板：直接替换 {searchTerms}（URL 里可能是 %7B/searchTerms%7D 形态）。
    const template = searchLink.href.replace(
      /%7BsearchTerms(%3F|\?)?%7D/gi,
      (_match, optional: string | undefined) => `{searchTerms${optional ? '?' : ''}}`,
    );
    search = {
      metadata: {},
      params: [],
      search: () => template.replace(/\{searchTerms\??\}/g, encodeURIComponent(query)),
    };
  }

  if (!search) {
    throw new SearchError('no-search', 'Search description could not be parsed');
  }

  return buildSearchURL(search, query, baseURL);
};

/**
 * 在单个 OPDS 源里搜索。
 *
 * 流程：拉入口 feed → 找 rel=search 链接 → 读 OpenSearch 描述（或直接展开
 * Atom 模板）→ 请求结果 feed。page > 1 时从第一页结果 feed 出发，沿
 * `rel=next` 逐跳前进到目标页；每一跳与首页共用同一个 15s 预算和
 * AbortController。请求目标页超出末页时返回空页并标记 hasMore=false。
 * 任何一步失败都只标记该源，不影响其他源。
 */
export const searchCatalog = async (
  catalog: OPDSCatalog,
  query: string,
  page: number = 1,
  timeoutMs: number = SEARCH_TIMEOUT_MS,
): Promise<SourceSearchHit> => {
  const controller = new AbortController();
  const startPage = Number.isFinite(page) ? Math.max(1, Math.floor(page)) : 1;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const run = async (): Promise<SourceSearchHit> => {
    const resultURL = await resolveResultURL(catalog, query, controller.signal);

    let result = await fetchDocument(resultURL, catalog, controller.signal);
    if (!isAtomDocument(result.doc)) {
      throw new SearchError('not-opds', 'Search result is not an OPDS feed');
    }
    let resultFeed = attachPublicationContent(getFeed(result.doc) as OPDSFeed | null);
    let baseURL = result.baseURL;

    for (let current = 1; current < startPage; current += 1) {
      if (controller.signal.aborted) {
        throw new SearchError('timeout', 'Search timed out');
      }
      const nextLink = findNextLink(resultFeed);
      if (!nextLink) {
        // 已经是最后一页：明确返回空页，让调用方停止「加载更多」，
        // 而不是把它当成源故障。
        return {
          catalog,
          publications: [],
          baseURL,
          hasMore: false,
          total: getFeedTotal(resultFeed),
        };
      }
      const nextURL = resolveURL(nextLink.href, baseURL);
      result = await fetchDocument(nextURL, catalog, controller.signal);
      if (!isAtomDocument(result.doc)) {
        throw new SearchError('not-opds', 'Search result is not an OPDS feed');
      }
      resultFeed = attachPublicationContent(getFeed(result.doc) as OPDSFeed | null);
      baseURL = result.baseURL;
    }

    return {
      catalog,
      // Grouped OPDS feeds put their entries under feed.groups[*].publications.
      publications: publicationsOf(resultFeed),
      baseURL,
      hasMore: Boolean(findNextLink(resultFeed)),
      total: getFeedTotal(resultFeed),
    };
  };

  try {
    // 不依赖传输层尊重 AbortSignal：有些 fetch 实现会忽略 signal，
    // 这里用 Promise.race 保证超时一定返回。
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new SearchError('timeout', 'Search timed out'));
      }, timeoutMs);
    });
    return await Promise.race([run(), timeout]);
  } catch (error) {
    if (error instanceof SearchError) {
      return {
        catalog,
        publications: [],
        baseURL: catalog.url,
        error: error.code,
        status: error.status,
        message: error.message,
      };
    }
    const aborted = controller.signal.aborted || (error as Error)?.name === 'AbortError';
    return {
      catalog,
      publications: [],
      baseURL: catalog.url,
      error: aborted ? 'timeout' : 'network',
      message: error instanceof Error ? error.message : undefined,
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
};

/** 并发搜索多个源；每个源独立失败，返回顺序与输入一致。 */
export const searchCatalogs = async (
  catalogs: OPDSCatalog[],
  query: string,
  page: number = 1,
): Promise<SourceSearchHit[]> => {
  const enabled = catalogs.filter((catalog) => !catalog.disabled);
  const results = await Promise.all(
    enabled.map((catalog) => searchCatalog(catalog, query, page)),
  );
  return results;
};
