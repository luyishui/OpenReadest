'use client';

import clsx from 'clsx';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  PiArrowClockwise,
  PiCaretRight,
  PiCheck,
  PiDownloadSimple,
  PiGlobe,
  PiSlidersHorizontal,
  PiWarningCircle,
} from 'react-icons/pi';

import { CachedImage } from '@/components/CachedImage';
import { useEnv } from '@/context/EnvContext';
import { useTranslation } from '@/hooks/useTranslation';
import { getFileExtFromMimeType } from '@/libs/document';
import { searchBookSources, UnifiedSourceHit } from '@/services/bookSources/search';
import { getProvider } from '@/services/bookSources/registry';
import { BookSourceRecord, SourceItem } from '@/services/bookSources/types';
import { isWebAppPlatform } from '@/services/environment';
import {
  downloadProviderBook,
  downloadSourceBook,
  isDownloadableLink,
} from '@/services/opds/sourceDownload';
import { buildSourceItemKey, buildTransferKey } from '@/services/opds/sourceItemKey';
import { useLibraryStore } from '@/store/libraryStore';
import { Book } from '@/types/book';
import { REL, OPDSCatalog, OPDSLink, OPDSPublication } from '@/types/opds';
import { parseMediaType, resolveURL } from '@/app/opds/utils/opdsUtils';
import { getProxiedURL } from '@/app/opds/utils/opdsReq';
import { SourceBookDetail } from './SourceBookDetail';

interface OnlineSourceViewProps {
  query: string;
  catalogs: OPDSCatalog[];
  bookSources?: BookSourceRecord[];
  /** Incremented when the user presses Enter again for the same query. */
  searchNonce?: number;
  onRetrySearch?: () => void;
  onManageSources: () => void;
}

interface SearchItem {
  key: string;
  catalog: OPDSCatalog;
  publication: OPDSPublication;
  baseURL: string;
  providerId: string;
  bookSource?: BookSourceRecord;
  sourceItem?: SourceItem;
}

type TransferState = 'idle' | 'downloading' | 'done' | 'error';

interface TransferStatus {
  state: TransferState;
  progress: number;
}

const normalizeTitle = (value: string) =>
  value
    .toLowerCase()
    .replace(/[\s\-—_:：·,，.。!！?？'"“”‘’()（）[\]【】]/g, '')
    .trim();

const normalizeAuthor = (value: string) =>
  value
    .toLowerCase()
    .replace(/[\s\-—_:：·,，.。!！?？'"“”‘’()（）[\]【】]/g, '')
    .trim();

const sourceHostname = (url?: string) => {
  if (!url) return '';
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
};

const sourceDisplayName = (name: string | undefined, url: string | undefined) =>
  name?.trim() || sourceHostname(url);

const MAX_VISIBLE_SOURCE_NAMES = 4;

const acquisitionLinks = (publication: OPDSPublication): OPDSLink[] =>
  (publication.links ?? []).filter((link) => {
    const rels = Array.isArray(link.rel) ? link.rel : [link.rel ?? ''];
    return rels.some((rel) => rel.includes(REL.ACQ));
  });

const pickAcquisition = (publication: OPDSPublication): OPDSLink | undefined => {
  const links = acquisitionLinks(publication).filter(isDownloadableLink);
  return (
    links.find((link) => /epub/i.test(link.type ?? '')) ??
    links.find((link) => /pdf/i.test(link.type ?? '')) ??
    links[0]
  );
};

const formatLabel = (link?: OPDSLink): string | null => {
  if (!link) return null;
  const explicit = link.format?.trim();
  if (explicit) return explicit.toUpperCase();
  if (!link.type) return null;
  const parsed = parseMediaType(link.type);
  if (!parsed) return null;
  return getFileExtFromMimeType(parsed.mediaType)?.toUpperCase() ?? parsed.mediaType;
};

const authorLabel = (publication: OPDSPublication): string =>
  (publication.metadata?.author ?? [])
    .map((author) => (typeof author === 'string' ? author : author.name))
    .filter(Boolean)
    .join(', ');

const coverLink = (publication: OPDSPublication): OPDSLink | undefined => {
  const images = publication.images ?? [];
  return images.find((img) => REL.COVER.some((rel) => img.rel?.includes(rel))) ?? images[0];
};

/**
 * Merge a newly fetched page into the hits already on screen, keyed by source.
 * `append` keeps previous items (mobile "Load more"), `replace` swaps them for
 * the fetched page (desktop pager) but never drops a source's items when that
 * source failed on this page, and `errors-only` only refreshes error state after
 * a page request produced no results at all.
 */
type PageMergeMode = 'append' | 'replace' | 'errors-only';

const mergePageHits = (
  base: UnifiedSourceHit[],
  incoming: UnifiedSourceHit[],
  mode: PageMergeMode,
): UnifiedSourceHit[] => {
  const merged = base.map((hit) => ({ ...hit }));
  const byCatalog = new Map(merged.map((hit) => [hit.catalog.id, hit]));

  for (const hit of incoming) {
    const existing = byCatalog.get(hit.catalog.id);
    if (!existing) {
      const added = { ...hit };
      merged.push(added);
      byCatalog.set(added.catalog.id, added);
      continue;
    }
    if (mode === 'append') {
      existing.publications = [...existing.publications, ...hit.publications];
      if (hit.items) existing.items = [...(existing.items ?? []), ...hit.items];
    } else if (mode === 'replace' && !hit.error) {
      existing.publications = hit.publications;
      existing.items = hit.items;
    }
    if (hit.total !== undefined) existing.total = hit.total;
    if (hit.error) {
      existing.error = hit.error;
      existing.status = hit.status;
      // A failed page must not erase the previous page's hasMore: otherwise the
      // "Load more"/"Next" control disappears and the user cannot retry.
    } else {
      existing.hasMore = hit.hasMore;
      existing.error = undefined;
      existing.status = undefined;
    }
  }

  return merged;
};

export const OnlineSourceView: React.FC<OnlineSourceViewProps> = ({
  query,
  catalogs,
  bookSources = [],
  searchNonce = 0,
  onRetrySearch,
  onManageSources,
}) => {
  const _ = useTranslation();
  const { appService, envConfig } = useEnv();
  const library = useLibraryStore((state) => state.library);

  const [hits, setHits] = useState<UnifiedSourceHit[]>([]);
  const [finishedQuery, setFinishedQuery] = useState('');
  const [finishedSourceKey, setFinishedSourceKey] = useState('');
  const [dismissedErrors, setDismissedErrors] = useState<Set<string>>(new Set());
  const [transfers, setTransfers] = useState<Record<string, TransferStatus>>({});
  const [booksByTransferKey, setBooksByTransferKey] = useState<Record<string, Book>>({});
  const [selectedItem, setSelectedItem] = useState<SearchItem | null>(null);
  const [searching, setSearching] = useState(false);
  // The page belongs to a search session (query + enabled source set). Deriving
  // it from the session key resets to page 1 for a session we have not paged in;
  // a fresh page-1 search for a previously paged session resets it explicitly
  // once its results land (see the search effect below).
  const [pageSession, setPageSession] = useState({ key: '', page: 1 });
  const [pageLoading, setPageLoading] = useState(false);
  // Query/token guard: any query or source-set change invalidates in-flight page loads.
  const requestToken = useRef(0);
  const activeQueryRef = useRef('');

  const [windowIsMobile, setWindowIsMobile] = useState(
    () => typeof window !== 'undefined' && window.innerWidth <= 640,
  );
  useEffect(() => {
    const onResize = () => setWindowIsMobile(window.innerWidth <= 640);
    onResize();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  const isMobile = !!appService?.isMobile || windowIsMobile;
  const enabledCatalogs = useMemo(
    () => catalogs.filter((catalog) => !catalog.disabled),
    [catalogs],
  );
  const enabledBookSources = useMemo(
    () => bookSources.filter((source) => source.enabled),
    [bookSources],
  );
  const enabledSources = useMemo(
    () => [
      ...enabledCatalogs.map((catalog) => ({
        id: catalog.id,
        name: sourceDisplayName(catalog.name, catalog.url),
      })),
      ...enabledBookSources.map((source) => ({
        id: source.id,
        name: sourceDisplayName(source.displayName, source.values['baseUrl']),
      })),
    ],
    [enabledCatalogs, enabledBookSources],
  );

  const shelfTitles = useMemo(
    () =>
      new Set(
        library.filter((book) => !book.deletedAt).map((book) => normalizeTitle(book.title ?? '')),
      ),
    [library],
  );

  const trimmedQuery = query.trim();
  const sourceKey = useMemo(
    () => enabledSources.map((source) => source.id).join('|'),
    [enabledSources],
  );
  const sessionKey = `${trimmedQuery}\u0000${sourceKey}`;
  const page = pageSession.key === sessionKey ? pageSession.page : 1;

  useEffect(() => {
    const trimmed = query.trim();
    // Keep the stale-page guard in sync with the latest query; loadPage compares
    // against this before applying a fetched page.
    activeQueryRef.current = trimmed;
    const token = ++requestToken.current;
    if (!trimmed || enabledSources.length === 0) {
      // Reset after the effect body: React forbids synchronous setState here,
      // and a stale reset must not wipe a newer query's results.
      queueMicrotask(() => {
        if (token !== requestToken.current) return;
        setHits([]);
        setFinishedQuery('');
        setFinishedSourceKey('');
        setDismissedErrors(new Set());
        setPageSession({ key: '', page: 1 });
        setPageLoading(false);
        setSearching(false);
      });
      return;
    }

    // Queue the spinner state so the effect body itself does not synchronously
    // trigger a cascading render. A new query/retry also un-dismisses errors so
    // a source that failed again is visible.
    queueMicrotask(() => {
      if (token === requestToken.current) {
        setSearching(true);
        setDismissedErrors(new Set());
      }
    });
    searchBookSources({ catalogs: enabledCatalogs, bookSources: enabledBookSources }, trimmed).then(
      (results) => {
        if (token !== requestToken.current) return;
        setPageLoading(false);
        setSearching(false);
        setHits(results);
        setFinishedQuery(trimmed);
        setFinishedSourceKey(sourceKey);
        // The list now shows page 1 of this session; drop any page number left
        // over from an earlier visit to the same query+source key (e.g. A → B → A
        // or a parent rerender that started a fresh page-1 search).
        setPageSession({ key: sessionKey, page: 1 });
      },
    );

    return () => {
      if (requestToken.current === token) requestToken.current += 1;
    };
    // searchNonce is an intentional re-run trigger for pressing Enter again
    // with the same query after a failure.
  }, [
    query,
    enabledCatalogs,
    enabledBookSources,
    enabledSources.length,
    sourceKey,
    sessionKey,
    searchNonce,
  ]);

  const pending =
    trimmedQuery.length > 0 &&
    (searching || finishedQuery !== trimmedQuery || finishedSourceKey !== sourceKey);
  const visibleHits = useMemo(
    () => (finishedQuery === trimmedQuery && finishedSourceKey === sourceKey ? hits : []),
    [finishedQuery, trimmedQuery, finishedSourceKey, sourceKey, hits],
  );
  const hasMore = visibleHits.some((hit) => hit.hasMore);
  const sourcesWithItems = visibleHits.filter((hit) => hit.publications.length > 0);
  // Only expose a total when the visible results come from a single source that
  // reports one; summing totals from mixed sources would misreport "shown".
  const shownTotal = sourcesWithItems.length === 1 ? sourcesWithItems[0]?.total : undefined;

  const loadPage = async (nextPage: number) => {
    const requestedQuery = activeQueryRef.current;
    if (
      !requestedQuery ||
      nextPage < 1 ||
      pageLoading ||
      finishedQuery !== trimmedQuery ||
      finishedSourceKey !== sourceKey
    )
      return;
    const requestedSessionKey = sessionKey;
    const token = ++requestToken.current;
    setPageLoading(true);

    let results: UnifiedSourceHit[] = [];
    try {
      results = await searchBookSources(
        { catalogs: enabledCatalogs, bookSources: enabledBookSources },
        requestedQuery,
        nextPage,
      );
    } catch (error) {
      console.error('Online source page load failed:', error);
    }
    // A query or source change started a newer request; drop this stale page.
    if (token !== requestToken.current || requestedQuery !== activeQueryRef.current) return;

    setPageLoading(false);
    const hasContent = results.some((hit) => !hit.error && hit.publications.length > 0);
    setHits((prev) =>
      mergePageHits(prev, results, !hasContent ? 'errors-only' : isMobile ? 'append' : 'replace'),
    );
    // Failed or empty pages keep the current results and page number visible.
    if (hasContent) setPageSession({ key: requestedSessionKey, page: nextPage });
  };

  const items = useMemo<SearchItem[]>(() => {
    const seenKeys = new Set<string>();
    const collected: SearchItem[] = [];
    const pageKey = isMobile ? 'm' : page;
    visibleHits.forEach((hit) => {
      hit.publications.forEach((publication, index) => {
        const link = pickAcquisition(publication);
        const { key, stableId } = buildSourceItemKey({
          catalogId: hit.catalog.id,
          publication,
          index,
          pageKey,
          href: link?.href,
          mediaType: link?.type,
        });
        // Only real identifiers may dedupe across pages. Entries without one
        // keep their page/index key so a same-title book is never swallowed.
        if (stableId && seenKeys.has(key)) return;
        if (stableId) seenKeys.add(key);
        collected.push({
          key,
          catalog: hit.catalog,
          publication,
          baseURL: hit.baseURL,
          providerId: hit.providerId,
          bookSource: hit.bookSource,
          sourceItem: hit.items?.[index],
        });
      });
    });
    return collected;
  }, [visibleHits, isMobile, page]);

  const errorHits = visibleHits.filter(
    (hit) => hit.error && !dismissedErrors.has(`${hit.catalog.id}:${hit.error}`),
  );

  const errorReason = (code?: string): string => {
    switch (code) {
      case 'timeout':
        return _('Timed out');
      case 'network':
        return _('Network error');
      case 'not-opds':
        return _('Not an OPDS feed');
      case 'no-search':
        return _('Search not supported');
      case 'auth':
        return _('Authentication required');
      case 'invalid-config':
        return _('Source configuration is invalid');
      case 'parse':
        return _('Source returned invalid data');
      case 'http':
        return _('Source error');
      default:
        return _('Unavailable');
    }
  };
  const errorDetail = errorHits
    .map((hit) => `${hit.catalog.name}: ${hit.message || errorReason(hit.error)}`)
    .join('\n');

  const generateCachedImageUrl = useCallback(async (url: string) => url, []);

  const setTransfer = (key: string, status: TransferStatus) => {
    setTransfers((prev) => ({ ...prev, [key]: status }));
  };

  const handleDownload = async (item: SearchItem, link?: OPDSLink): Promise<Book | null> => {
    if (!appService) return null;
    const target = link ?? pickAcquisition(item.publication);
    const canDownload = (item.bookSource && item.sourceItem) || target;
    if (!canDownload) return null;
    // One result can expose EPUB + PDF at the same time. Track each format
    // separately so a failed PDF cannot overwrite a completed EPUB or send the
    // card's retry back to the default EPUB.
    const transferKey = buildTransferKey(item.key, target);
    if (transfers[transferKey]?.state === 'downloading') return null;

    setTransfer(transferKey, { state: 'downloading', progress: 0 });
    try {
      const book =
        item.bookSource && item.sourceItem
          ? await downloadProviderBook({
              appService,
              provider: getProvider(item.bookSource.providerId),
              config: {
                providerId: item.bookSource.providerId,
                values: item.bookSource.values,
              },
              item: item.sourceItem,
              library: () => [...useLibraryStore.getState().library],
              onProgress: (progress) =>
                setTransfer(transferKey, { state: 'downloading', progress }),
            })
          : await downloadSourceBook({
              appService,
              catalog: item.catalog,
              link: target!,
              baseURL: item.baseURL,
              library: () => [...useLibraryStore.getState().library],
              onProgress: (progress) =>
                setTransfer(transferKey, { state: 'downloading', progress }),
            });
      if (!book) {
        setTransfer(transferKey, { state: 'error', progress: 0 });
        return null;
      }
      // Merge against the current store, not the array captured before the
      // download started: another book may have finished while this one was
      // downloading, and a stale snapshot would remove it from the shelf.
      try {
        await useLibraryStore.getState().updateBooks(envConfig, [book]);
      } catch (error) {
        console.error('Failed to merge downloaded book into the library:', error);
      }
      setBooksByTransferKey((prev) => ({ ...prev, [transferKey]: book }));
      setTransfer(transferKey, { state: 'done', progress: 100 });
      return book;
    } catch (error) {
      console.error('Online source download failed:', error);
      setTransfer(transferKey, { state: 'error', progress: 0 });
      return null;
    }
  };

  // The detail view needs a Book to open the reader; the card itself only knows
  // "already in library" by title, so resolve the matching shelf entry here.
  const selectedShelfBook = useMemo(() => {
    if (!selectedItem) return null;
    const title = normalizeTitle(selectedItem.publication.metadata?.title ?? '');
    if (!title) return null;
    const authors = (selectedItem.publication.metadata?.author ?? [])
      .map((author) => normalizeAuthor(typeof author === 'string' ? author : author.name))
      .filter(Boolean);
    return library.find((book) => {
      if (book.deletedAt || normalizeTitle(book.title ?? '') !== title) return false;
      if (authors.length === 0) return true;
      const bookAuthor = normalizeAuthor(book.author ?? '');
      // If either side has no author metadata, fall back to the accepted
      // title-only match; when both have one, avoid opening a same-title book
      // by a different author.
      if (!bookAuthor) return true;
      return authors.some((author) => bookAuthor.includes(author) || author.includes(bookAuthor));
    });
  }, [library, selectedItem]);

  const renderEmpty = () => (
    <div className='flex flex-grow items-center justify-center px-6 py-10'>
      <div className='w-full max-w-[560px] text-center'>
        <div className='bg-base-300/60 mx-auto mb-5 flex h-14 w-14 items-center justify-center rounded-2xl'>
          <PiGlobe className='text-base-content/70 h-7 w-7' />
        </div>
        <h2 className='mb-2 text-lg font-semibold'>
          {_('Search your online sources to find a book')}
        </h2>
        <p className='text-base-content/60 mb-6 text-sm'>
          {_('Type a title and press Enter. Results come from the catalog sources you enabled.')}
        </p>
        <div className='bg-base-300/40 border-base-content/10 rounded-xl border p-4 text-left'>
          <div className='mb-2 flex items-center justify-between'>
            <span className='text-base-content/50 text-xs'>{_('Available sources')}</span>
            <span className='text-success text-xs'>
              {_('{{count}} enabled', { count: enabledSources.length })}
            </span>
          </div>
          {enabledSources.length > 0 ? (
            <div className='flex flex-wrap items-center gap-1.5'>
              {enabledSources.slice(0, MAX_VISIBLE_SOURCE_NAMES).map((source) => (
                <span
                  key={source.id}
                  title={source.name}
                  className='bg-base-100/80 text-base-content/70 max-w-[200px] truncate rounded-full px-2.5 py-1 text-xs'
                >
                  {source.name}
                </span>
              ))}
              {enabledSources.length > MAX_VISIBLE_SOURCE_NAMES && (
                <span className='bg-base-100/80 text-base-content/50 rounded-full px-2.5 py-1 text-xs'>
                  +{enabledSources.length - MAX_VISIBLE_SOURCE_NAMES}
                </span>
              )}
            </div>
          ) : (
            <span className='text-base-content/50 text-xs'>{_('No sources enabled')}</span>
          )}
          <div className={clsx('mt-3 flex', isMobile ? 'w-full' : 'justify-end')}>
            <button
              type='button'
              className={clsx(
                'btn btn-outline btn-sm justify-between rounded-xl border-base-content/20 px-3 text-base-content sm:min-h-9 sm:justify-start sm:gap-2 sm:rounded-lg',
                isMobile ? 'min-h-11 w-full' : 'w-auto',
              )}
              onClick={onManageSources}
            >
              <span className='flex items-center gap-2'>
                <PiSlidersHorizontal className='h-4 w-4' />
                {_('Manage sources')}
              </span>
              <PiCaretRight className='h-4 w-4' />
            </button>
          </div>
        </div>
      </div>
    </div>
  );

  if (!trimmedQuery || enabledSources.length === 0) {
    return <div className='flex flex-grow flex-col overflow-hidden'>{renderEmpty()}</div>;
  }

  return (
    <div className='flex flex-grow flex-col overflow-hidden'>
      {errorHits.length > 0 && (
        <div className='bg-warning/10 mx-4 mt-2 flex items-center gap-2 rounded-lg px-3 py-2 text-xs sm:mx-6'>
          <PiWarningCircle className='text-warning h-4 w-4 shrink-0' />
          <span className='text-base-content/80 flex-1 truncate' title={errorDetail}>
            {errorHits.map((hit) => `${hit.catalog.name} · ${errorReason(hit.error)}`).join(' · ')}
          </span>
          {onRetrySearch && (
            <button
              type='button'
              className='btn btn-ghost btn-xs h-6 min-h-6 shrink-0'
              onClick={onRetrySearch}
            >
              {_('Retry')}
            </button>
          )}
          <button
            className='text-base-content/50 hover:text-base-content/80'
            onClick={() =>
              setDismissedErrors(new Set(errorHits.map((hit) => `${hit.catalog.id}:${hit.error}`)))
            }
            aria-label={_('Dismiss')}
          >
            ✕
          </button>
        </div>
      )}

      <div className='flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-4 sm:px-6'>
        <h2 className='truncate text-base font-semibold'>
          {_('Search results for "{{query}}"', {
            query: pending ? trimmedQuery : finishedQuery,
          })}
        </h2>
        {!pending && (
          <span className='text-base-content/50 shrink-0 text-xs'>
            {_('{{sources}} sources · {{count}} items', {
              sources: visibleHits.filter((hit) => hit.publications.length > 0).length,
              count: items.length,
            })}
          </span>
        )}
        {!pending && shownTotal !== undefined && (
          <span className='text-base-content/50 shrink-0 text-xs'>
            {_('Showing {{shown}} of {{total}}', { shown: items.length, total: shownTotal })}
          </span>
        )}
      </div>

      {pending ? (
        <div className='flex flex-grow items-center justify-center'>
          <span className='loading loading-spinner loading-md' />
        </div>
      ) : items.length === 0 ? (
        <div className='text-base-content/60 flex flex-grow items-center justify-center px-6 text-sm'>
          {_('No results found')}
        </div>
      ) : (
        <div
          className={clsx(
            'hide-scrollbar-mobile flex-grow overflow-y-auto px-4 pb-6 sm:px-6',
            isMobile ? 'space-y-2.5 pt-0' : 'grid grid-cols-2 gap-3 pt-3 xl:grid-cols-4',
          )}
        >
          {items.map((item) => {
            const link = pickAcquisition(item.publication);
            const cover = coverLink(item.publication);
            const coverURL = cover ? resolveURL(cover.href, item.baseURL) : null;
            const displayCoverURL =
              coverURL && isWebAppPlatform() ? getProxiedURL(coverURL) : coverURL;
            const status = transfers[buildTransferKey(item.key, link)];
            const downloadedThis = status?.state === 'done';
            const normalizedTitle = normalizeTitle(item.publication.metadata?.title ?? '');
            const titleMatched = !!normalizedTitle && shelfTitles.has(normalizedTitle);
            const alreadyInShelf = downloadedThis || titleMatched;
            const format = formatLabel(link);

            return (
              <div
                key={item.key}
                className={clsx(
                  'bg-base-100 border-base-content/5 flex gap-3 rounded-xl border p-3',
                  isMobile ? 'items-start' : 'flex-col sm:flex-row',
                )}
              >
                <div
                  role='button'
                  tabIndex={0}
                  onClick={() => setSelectedItem(item)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      setSelectedItem(item);
                    }
                  }}
                  className={clsx(
                    'flex min-w-0 flex-1 cursor-pointer gap-3 text-left',
                    'focus-visible:outline-primary focus-visible:outline focus-visible:outline-2',
                    isMobile ? 'items-start' : 'flex-col sm:flex-row',
                  )}
                >
                  <div
                    className={clsx(
                      'bg-base-300 relative shrink-0 overflow-hidden rounded',
                      isMobile ? 'h-[84px] w-14' : 'h-[92px] w-16',
                    )}
                  >
                    {displayCoverURL ? (
                      <CachedImage
                        src={displayCoverURL}
                        alt={item.publication.metadata?.title ?? ''}
                        fill
                        sizes='96px'
                        className='object-cover'
                        onGenerateCachedImageUrl={generateCachedImageUrl}
                      />
                    ) : (
                      <div className='text-base-content/70 flex h-full w-full items-center justify-center p-1 text-center text-[10px]'>
                        {item.publication.metadata?.title}
                      </div>
                    )}
                  </div>

                  <div className='min-w-0 flex-1'>
                    <div className='truncate text-sm font-semibold'>
                      {item.publication.metadata?.title}
                    </div>
                    <div className='text-base-content/60 mt-0.5 truncate text-xs'>
                      {authorLabel(item.publication) || item.catalog.name}
                    </div>
                    <div className='text-base-content/50 mt-1 text-xs'>
                      {[
                        format,
                        link?.properties?.price?.value
                          ? `${link.properties.price.currency} ${link.properties.price.value}`
                          : null,
                      ]
                        .filter(Boolean)
                        .join(' · ') || _('Unknown format')}
                    </div>
                    <div className='mt-1.5 flex items-center gap-2'>
                      <span className='bg-base-300 text-base-content/60 rounded px-1.5 py-0.5 text-[10px]'>
                        {item.catalog.name}
                      </span>
                    </div>
                    {status?.state === 'downloading' && (
                      <div className='bg-base-300 mt-2 h-[3px] overflow-hidden rounded'>
                        <div
                          className='bg-primary h-full transition-all'
                          style={{ width: `${status.progress}%` }}
                        />
                      </div>
                    )}
                  </div>
                </div>

                <div
                  className={clsx(
                    'flex shrink-0 self-end',
                    !isMobile && 'items-center gap-2',
                    isMobile && alreadyInShelf && 'flex-col items-end gap-1.5',
                  )}
                >
                  {alreadyInShelf && (
                    <span className='border-success/40 text-success flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs'>
                      <PiCheck className='h-3.5 w-3.5' />
                      {_('In library')}
                    </span>
                  )}
                  {!downloadedThis && (
                    <button
                      type='button'
                      className={clsx(
                        'btn btn-ghost btn-sm btn-square rounded-lg text-base-content/60 hover:text-base-content',
                        'h-11 min-h-11 w-11 sm:h-8 sm:min-h-8 sm:w-8',
                        status?.state === 'downloading' && 'btn-disabled',
                      )}
                      onClick={() => handleDownload(item, link)}
                      disabled={status?.state === 'downloading' || !link}
                      aria-label={
                        status?.state === 'downloading'
                          ? _('Downloading')
                          : status?.state === 'error'
                            ? _('Retry')
                            : _('Download')
                      }
                      title={
                        status?.state === 'downloading'
                          ? _('Downloading')
                          : status?.state === 'error'
                            ? _('Retry')
                            : _('Download')
                      }
                    >
                      {status?.state === 'downloading' ? (
                        <span className='loading loading-spinner loading-xs' />
                      ) : status?.state === 'error' ? (
                        <PiArrowClockwise className='h-4 w-4' />
                      ) : (
                        <PiDownloadSimple className='h-4 w-4' />
                      )}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
          {isMobile ? (
            <div className='flex flex-col items-center gap-2 pt-1'>
              {hasMore ? (
                <button
                  className='btn btn-outline btn-sm w-full rounded-lg'
                  onClick={() => loadPage(page + 1)}
                  disabled={pageLoading}
                >
                  {pageLoading && <span className='loading loading-spinner loading-xs' />}
                  {_('Load more')}
                </button>
              ) : page > 1 ? (
                <span className='text-base-content/50 text-xs'>{_('All results loaded')}</span>
              ) : null}
            </div>
          ) : page > 1 || hasMore ? (
            <div className='col-span-2 mt-2 flex items-center justify-center gap-3 xl:col-span-4'>
              <button
                className='btn btn-sm rounded-lg'
                onClick={() => loadPage(page - 1)}
                disabled={page <= 1 || pageLoading}
                aria-label={_('Previous page')}
              >
                {_('Previous')}
              </button>
              <span className='text-base-content/60 flex items-center text-xs'>
                {pageLoading ? (
                  <span className='loading loading-spinner loading-xs' />
                ) : (
                  _('Page {{page}}', { page })
                )}
              </span>
              <button
                className='btn btn-sm rounded-lg'
                onClick={() => loadPage(page + 1)}
                disabled={!hasMore || pageLoading}
                aria-label={_('Next page')}
              >
                {_('Next')}
              </button>
            </div>
          ) : null}
        </div>
      )}
      {selectedItem && (
        <SourceBookDetail
          key={selectedItem.key}
          catalog={selectedItem.catalog}
          publication={selectedItem.publication}
          baseURL={selectedItem.baseURL}
          providerId={selectedItem.providerId}
          itemKey={selectedItem.key}
          transfers={transfers}
          booksByTransferKey={booksByTransferKey}
          existingBook={selectedShelfBook}
          onClose={() => setSelectedItem(null)}
          onDownload={(link) => handleDownload(selectedItem, link)}
        />
      )}
    </div>
  );
};

export default OnlineSourceView;
