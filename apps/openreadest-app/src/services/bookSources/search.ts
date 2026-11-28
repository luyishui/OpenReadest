import { searchCatalogs, SourceSearchError, SourceSearchHit } from '@/services/opds/sourceSearch';
import { OPDSCatalog, OPDSLink, OPDSPublication, REL } from '@/types/opds';

import { BookSourceError, BookSourceRecord, SourceItem } from './types';
import { getProvider } from './registry';

/** 聚合结果：保留 OPDS 命中结构，额外标记来源类型与持久化配置。 */
export interface UnifiedSourceHit extends SourceSearchHit {
  providerId: string;
  bookSource?: BookSourceRecord;
  /** JSON 源保留统一条目，下载时交给 provider.resolveDownload。 */
  items?: SourceItem[];
  /** JSON 源是否还有下一页；OPDS 命中直接沿用 SourceSearchHit 的值。 */
  hasMore?: boolean;
  /** 结果总数；目前只有 OPDS（OpenSearch totalResults）会提供。 */
  total?: number;
}

const FORMAT_MIME: Record<string, string> = {
  epub: 'application/epub+zip',
  pdf: 'application/pdf',
  mobi: 'application/x-mobipocket-ebook',
  azw: 'application/vnd.amazon.ebook',
  azw3: 'application/vnd.amazon.mobi8-ebook',
  fb2: 'application/x-fictionbook+xml',
  cbz: 'application/vnd.comicbook+zip',
  txt: 'text/plain',
  djvu: 'image/vnd.djvu',
};

/**
 * 把 provider 的统一条目映射回现有结果卡/详情消费的 OPDS 结构。
 * `href` 只是占位：真正下载地址由 provider.resolveDownload 在点击时解析，
 * 因此这里不带真实链接，避免 UI 绕过 provider。
 */
const toPublication = (item: SourceItem): OPDSPublication => {
  const format = item.format?.trim().toLowerCase().replace(/^\./, '') || undefined;
  const link = {
    rel: REL.ACQ,
    href: item.detailUrl ?? '',
    type: format ? FORMAT_MIME[format] : undefined,
    format,
    properties: { price: null },
    ...(item.sizeBytes ? { length: item.sizeBytes } : {}),
  } as unknown as OPDSLink;

  return {
    metadata: {
      title: item.title,
      identifier: item.id,
      author: item.authors.map((name) => ({ name, links: [] })),
      ...(item.description ? { description: item.description } : {}),
      ...(item.publisher ? { publisher: item.publisher } : {}),
      ...(item.published ? { published: item.published } : {}),
      ...(item.language ? { language: item.language } : {}),
      ...(item.pages ? { numberOfPages: item.pages } : {}),
    },
    links: [link],
    images: item.coverUrl
      ? [
          {
            href: item.coverUrl,
            rel: REL.COVER[0],
            properties: { price: null },
          } as OPDSLink,
        ]
      : [],
  };
};

const searchJsonSource = async (
  source: BookSourceRecord,
  query: string,
  page: number,
): Promise<UnifiedSourceHit> => {
  const baseURL = source.values['baseUrl'] ?? '';
  const catalog: OPDSCatalog = { id: source.id, name: source.displayName, url: baseURL };
  try {
    const provider = getProvider(source.providerId);
    const { items, hasMore } = await provider.search(
      { providerId: source.providerId, values: source.values },
      query,
      page,
    );
    return {
      catalog,
      publications: items.map(toPublication),
      baseURL,
      providerId: source.providerId,
      bookSource: source,
      items,
      hasMore,
    };
  } catch (error) {
    const code: SourceSearchError = error instanceof BookSourceError ? error.code : 'network';
    return {
      catalog,
      publications: [],
      baseURL,
      error: code,
      status: error instanceof BookSourceError ? error.status : undefined,
      message: error instanceof Error ? error.message : String(error),
      providerId: source.providerId,
      bookSource: source,
      hasMore: false,
    };
  }
};

/**
 * 统一聚合入口：OPDS 目录与用户注册的 JSON 源并发检索。
 * 单个源失败只标记该源，不抛出；返回顺序为 OPDS 在前、JSON 在后。
 */
export const searchBookSources = async (
  input: { catalogs?: OPDSCatalog[]; bookSources?: BookSourceRecord[] },
  query: string,
  page: number = 1,
): Promise<UnifiedSourceHit[]> => {
  const catalogs = (input.catalogs ?? []).filter((catalog) => !catalog.disabled);
  const sources = (input.bookSources ?? []).filter((source) => source.enabled);
  const pageNumber = Number.isFinite(page) ? Math.max(1, Math.floor(page)) : 1;

  const [opdsHits, jsonHits] = await Promise.all([
    searchCatalogs(catalogs, query, pageNumber),
    Promise.all(sources.map((source) => searchJsonSource(source, query, pageNumber))),
  ]);

  return [...opdsHits.map((hit) => ({ ...hit, providerId: 'opds' })), ...jsonHits];
};
