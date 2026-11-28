'use client';

import clsx from 'clsx';
import { getFeed } from 'foliate-js/opds.js';
import { useRouter } from 'next/navigation';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import ReactDOM from 'react-dom';
import {
  PiArrowLeft,
  PiCaretDown,
  PiCaretRight,
  PiCheck,
  PiDownloadSimple,
  PiListBullets,
  PiX,
} from 'react-icons/pi';

import { CachedImage } from '@/components/CachedImage';
import { useEnv } from '@/context/EnvContext';
import { useTranslation } from '@/hooks/useTranslation';
import { getFileExtFromMimeType } from '@/libs/document';
import { isWebAppPlatform } from '@/services/environment';
import { useThemeStore } from '@/store/themeStore';
import { useDeviceControlStore } from '@/store/deviceStore';
import { Book } from '@/types/book';
import { OPDSCatalog, OPDSFeed, OPDSLink, OPDSPublication, REL, SYMBOL } from '@/types/opds';
import { formatBytes, formatLanguage } from '@/utils/book';
import { eventDispatcher } from '@/utils/event';
import { navigateToReader } from '@/utils/nav';
import { fetchWithAuth, getProxiedURL } from '@/app/opds/utils/opdsReq';
import { isDownloadableLink } from '@/services/opds/sourceDownload';
import { buildTransferKey } from '@/services/opds/sourceItemKey';
import { parseMediaType, resolveURL } from '@/app/opds/utils/opdsUtils';

export interface SourceTransferStatus {
  state: 'idle' | 'downloading' | 'done' | 'error';
  progress: number;
}

interface SourceBookDetailProps {
  catalog: OPDSCatalog;
  publication: OPDSPublication;
  baseURL: string;
  providerId?: string;
  itemKey: string;
  transfers: Record<string, SourceTransferStatus>;
  booksByTransferKey: Record<string, Book>;
  /** Book already on the shelf, matched by the caller. */
  existingBook?: Book | null;
  onClose: () => void;
  onDownload: (link: OPDSLink) => Promise<Book | null>;
}

interface FormatOption {
  key: string;
  label: string;
  sortIndex: number;
  size: number | null;
  link: OPDSLink;
}

type TocStatus = 'idle' | 'loading' | 'ready' | 'empty' | 'error';

interface TocState {
  status: TocStatus;
  entries: string[];
}

const FORMAT_ORDER = ['epub', 'mobi', 'pdf'];
const TOC_REL_PATTERN = /navigation|toc|contents/i;
const TOC_TIMEOUT_MS = 15000;
const DESCRIPTION_CLAMP_LENGTH = 220;

const relsOf = (link: OPDSLink): string[] =>
  (Array.isArray(link.rel) ? link.rel : [link.rel ?? '']).filter(Boolean);

const isPaidLink = (link: OPDSLink): boolean =>
  relsOf(link).some((rel) => /\/(buy|borrow|subscribe)$/.test(rel));

/** Atom `link` length is the only size hint OPDS 1.2 carries; never invent one. */
const linkSize = (link: OPDSLink): number | null => {
  const length = (link as OPDSLink & { length?: string | number }).length;
  const properties = link.properties as
    | (OPDSLink['properties'] & { size?: string | number; fileSize?: string | number })
    | undefined;
  const raw = length ?? properties?.size ?? properties?.fileSize;
  const value = typeof raw === 'string' ? Number(raw) : raw;
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
};

const buildFormatOptions = (publication: OPDSPublication): FormatOption[] => {
  const links = (publication.links ?? []).filter((link) =>
    relsOf(link).some((rel) => rel.includes(REL.ACQ)),
  );

  // One option per format; prefer the freely downloadable link over buy/borrow.
  const groups = new Map<string, OPDSLink>();
  for (const link of links) {
    const mediaType = parseMediaType(link.type)?.mediaType;
    // 只提供在线阅读页的条目不是可下载格式。
    if (!isDownloadableLink(link)) continue;
    const explicit = link.format?.trim().toLowerCase().replace(/^\./, '');
    const ext = explicit || getFileExtFromMimeType(mediaType);
    const key = ext || mediaType || link.href;
    const existing = groups.get(key);
    if (!existing || (isPaidLink(existing) && !isPaidLink(link))) {
      groups.set(key, link);
    }
  }

  return Array.from(groups, ([key, link]) => {
    const mediaType = parseMediaType(link.type)?.mediaType;
    const explicit = link.format?.trim();
    const ext = explicit || getFileExtFromMimeType(mediaType);
    const subtype = mediaType?.split('/')[1] ?? mediaType;
    const sortIndex = FORMAT_ORDER.indexOf(ext);
    return {
      key,
      label: (ext || subtype || '').toUpperCase(),
      sortIndex: sortIndex === -1 ? FORMAT_ORDER.length : sortIndex,
      size: linkSize(link),
      link,
    };
  }).sort((a, b) => a.sortIndex - b.sortIndex);
};

const authorsLabel = (publication: OPDSPublication): string =>
  (publication.metadata?.author ?? [])
    .map((author) => (typeof author === 'string' ? author : author.name))
    .filter(Boolean)
    .join(', ');

const publisherLabel = (publication: OPDSPublication): string => {
  const publisher = publication.metadata?.publisher;
  if (!publisher) return '';
  if (typeof publisher === 'string') return publisher;
  const list = publisher as Array<string | { name?: string }> | { name?: string };
  if (Array.isArray(list)) {
    return list
      .map((item) => (typeof item === 'string' ? item : item?.name))
      .filter(Boolean)
      .join(', ');
  }
  return list.name ?? '';
};

/** Keep the source's own date precision instead of inventing a day. */
const publishedLabel = (value?: string): string => {
  if (!value) return '';
  return value.match(/^\d{4}(-\d{2}(-\d{2})?)?/)?.[0] ?? value;
};

const coverLink = (publication: OPDSPublication): OPDSLink | undefined => {
  const images = publication.images ?? [];
  return images.find((img) => REL.COVER.some((rel) => img.rel?.includes(rel))) ?? images[0];
};

const htmlToPlainText = (value: string): string => {
  if (!value) return '';
  if (!/<[a-z][\s\S]*>/i.test(value)) return value.trim();
  const withBreaks = value
    .replace(/<\/(p|div|li|h[1-6]|blockquote|tr)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n');
  const doc = new DOMParser().parseFromString(withBreaks, 'text/html');
  return (doc.body?.textContent ?? '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
};

const fetchTocEntries = async (
  tocLink: OPDSLink,
  baseURL: string,
  catalog: OPDSCatalog,
): Promise<string[]> => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TOC_TIMEOUT_MS);
  try {
    const url = resolveURL(tocLink.href, baseURL);
    const res = await fetchWithAuth(url, catalog.username, catalog.password, isWebAppPlatform(), {
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    const doc = new DOMParser().parseFromString(await res.text(), 'text/xml');
    const feed = getFeed(doc) as OPDSFeed | null;
    if (!feed) return [];

    const navigationTitles = (feed.navigation ?? []).map((item) => item.title?.trim() ?? '');
    const publicationTitles = (feed.publications ?? []).map(
      (item) => item.metadata?.title?.trim() ?? '',
    );
    return [...navigationTitles, ...publicationTitles].filter(Boolean);
  } finally {
    clearTimeout(timer);
  }
};

interface TocSheetProps {
  bookTitle: string;
  entries: string[];
  status: TocStatus;
  isMobile: boolean;
  onRetry: () => void;
  onClose: () => void;
}

const TocSheet: React.FC<TocSheetProps> = ({
  bookTitle,
  entries,
  status,
  isMobile,
  onRetry,
  onClose,
}) => {
  const _ = useTranslation();
  const { appService } = useEnv();
  const { safeAreaInsets } = useThemeStore();
  const safeAreaTop =
    isMobile && appService?.hasSafeAreaInset && safeAreaInsets?.top ? safeAreaInsets.top : 0;
  const safeAreaBottom =
    isMobile && appService?.hasSafeAreaInset && safeAreaInsets?.bottom ? safeAreaInsets.bottom : 0;

  return (
    <div className='fixed inset-0 z-[110] flex items-center justify-center'>
      <div
        className='absolute inset-0 bg-black/50'
        onClick={onClose}
        role='presentation'
        aria-hidden='true'
      />
      <div
        role='dialog'
        aria-modal='true'
        aria-label={_('TOC')}
        className={clsx(
          'bg-base-100 relative z-10 flex flex-col overflow-hidden',
          isMobile
            ? 'h-full w-full'
            : 'border-base-content/10 h-[560px] max-h-[85vh] w-[480px] max-w-[calc(100vw-3rem)] rounded-2xl border shadow-2xl',
        )}
      >
        <header
          className='border-base-content/10 flex h-[64px] flex-none items-center gap-2 border-b px-4 sm:h-14 sm:px-6'
          style={
            isMobile
              ? {
                  height: `calc(64px + ${safeAreaTop}px + env(safe-area-inset-top))`,
                  paddingTop: `calc(${safeAreaTop}px + env(safe-area-inset-top))`,
                }
              : undefined
          }
        >
          {isMobile && (
            <button
              type='button'
              aria-label={_('Back')}
              className='btn btn-ghost h-8 min-h-8 w-8 p-0'
              onClick={onClose}
            >
              <PiArrowLeft className='h-5 w-5' />
            </button>
          )}
          <div className='min-w-0'>
            <h2 className='text-base font-semibold'>{_('TOC')}</h2>
            <p className='text-base-content/50 truncate text-[11px]'>
              {[
                bookTitle,
                entries.length > 0 ? _('{{count}} chapters', { count: entries.length }) : null,
              ]
                .filter(Boolean)
                .join(' · ')}
            </p>
          </div>
          <span className='flex-1' />
          {!isMobile && (
            <button
              type='button'
              aria-label={_('Close')}
              className='bg-base-300/65 btn btn-ghost h-6 min-h-6 w-6 rounded-full p-0'
              onClick={onClose}
            >
              <PiX className='h-4 w-4' />
            </button>
          )}
        </header>

        <div
          className='hide-scrollbar-mobile min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-4 sm:px-6'
          style={
            isMobile
              ? { paddingBottom: `max(1rem, ${safeAreaBottom}px, env(safe-area-inset-bottom))` }
              : undefined
          }
        >
          {status === 'loading' || status === 'idle' ? (
            <div className='text-base-content/60 flex h-32 items-center justify-center gap-2 text-sm'>
              <span className='loading loading-spinner loading-xs' />
              {_('Loading')}...
            </div>
          ) : status === 'error' ? (
            <div className='flex h-32 flex-col items-center justify-center gap-3 text-center'>
              <p className='text-base-content/60 text-sm'>
                {_('Failed to load the table of contents')}
              </p>
              <button type='button' className='btn btn-sm rounded-lg' onClick={onRetry}>
                {_('Retry')}
              </button>
            </div>
          ) : entries.length === 0 ? (
            <div className='text-base-content/50 flex h-32 items-center justify-center text-sm'>
              {_('No chapters found')}
            </div>
          ) : (
            <div className='py-1'>
              {entries.map((title, index) => (
                <div
                  key={`${index}-${title}`}
                  className='border-base-content/5 flex h-11 items-center gap-3 border-b text-sm'
                >
                  <span className='text-base-content/40 w-6 flex-none text-[11px] tabular-nums'>
                    {String(index + 1).padStart(2, '0')}
                  </span>
                  <span className='min-w-0 flex-1 truncate'>{title}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export const SourceBookDetail: React.FC<SourceBookDetailProps> = ({
  catalog,
  publication,
  baseURL,
  providerId,
  itemKey,
  transfers,
  booksByTransferKey,
  existingBook,
  onClose,
  onDownload,
}) => {
  const _ = useTranslation();
  const router = useRouter();
  const { appService } = useEnv();
  const { safeAreaInsets } = useThemeStore();
  const { acquireBackKeyInterception, releaseBackKeyInterception } = useDeviceControlStore();

  const [windowIsMobile, setWindowIsMobile] = useState(
    () => typeof window !== 'undefined' && window.innerWidth <= 640,
  );
  const [formatIndex, setFormatIndex] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const [tocOpen, setTocOpen] = useState(false);
  const [toc, setToc] = useState<TocState>({ status: 'idle', entries: [] });
  const tocRequestRef = useRef(0);

  const isMobile = !!appService?.isMobile || windowIsMobile;
  const safeAreaTop =
    isMobile && appService?.hasSafeAreaInset && safeAreaInsets?.top ? safeAreaInsets.top : 0;
  const safeAreaBottom =
    isMobile && appService?.hasSafeAreaInset && safeAreaInsets?.bottom ? safeAreaInsets.bottom : 0;

  useEffect(() => {
    const onResize = () => setWindowIsMobile(window.innerWidth <= 640);
    onResize();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const formats = useMemo(() => buildFormatOptions(publication), [publication]);
  const activeFormat = formats[Math.min(formatIndex, formats.length - 1)];
  const formatLabel = activeFormat?.label || _('Other');

  const cover = coverLink(publication);
  const coverURL = cover ? resolveURL(cover.href, baseURL) : null;
  const displayCoverURL =
    coverURL && isWebAppPlatform() ? getProxiedURL(coverURL) : coverURL;
  const title = publication.metadata?.title ?? '';
  const authors = authorsLabel(publication);
  const publisher = publisherLabel(publication);
  const published = publishedLabel(publication.metadata?.published);
  const language = publication.metadata?.language
    ? formatLanguage(publication.metadata.language as string | string[] | undefined)
    : '';

  const descriptionSource = useMemo(() => {
    const content = publication.metadata?.[SYMBOL.CONTENT];
    return content?.value ?? publication.metadata?.description ?? '';
  }, [publication.metadata]);
  const description = useMemo(
    () => htmlToPlainText(descriptionSource),
    [descriptionSource],
  );
  const canExpand = description.length > DESCRIPTION_CLAMP_LENGTH;

  const metaLine = [
    activeFormat ? formatLabel : '',
    activeFormat?.size ? formatBytes(activeFormat.size) : '',
    language,
  ]
    .filter(Boolean)
    .join(' · ');

  const publicationFields = [
    { label: _('Publisher'), value: publisher },
    { label: _('Published'), value: published },
    { label: _('Language'), value: language },
    {
      label: _('Pages'),
      value: publication.metadata?.numberOfPages
        ? String(publication.metadata.numberOfPages)
        : '',
    },
  ].filter((field) => field.value);

  const tocLink = useMemo(
    () =>
      (publication.links ?? []).find((link) =>
        relsOf(link).some((rel) => TOC_REL_PATTERN.test(rel)),
      ),
    [publication.links],
  );

  const loadToc = useCallback(async () => {
    if (!tocLink) return;
    const requestId = ++tocRequestRef.current;
    setToc((prev) => ({ status: 'loading', entries: prev.entries }));
    try {
      const entries = await fetchTocEntries(tocLink, baseURL, catalog);
      if (tocRequestRef.current !== requestId) return;
      setToc({ status: entries.length > 0 ? 'ready' : 'empty', entries });
    } catch (error) {
      console.error('Failed to load the source table of contents:', error);
      if (tocRequestRef.current !== requestId) return;
      setToc({ status: 'error', entries: [] });
    }
  }, [tocLink, baseURL, catalog]);

  const tocOpenRef = useRef(tocOpen);
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    tocOpenRef.current = tocOpen;
  }, [tocOpen]);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent | CustomEvent): boolean => {
      const isBack =
        event instanceof CustomEvent
          ? (event as CustomEvent<{ keyName?: string }>).detail?.keyName === 'Back'
          : event.key === 'Escape';
      if (!isBack) return false;
      if (tocOpenRef.current) {
        setTocOpen(false);
      } else {
        onCloseRef.current();
      }
      if (event instanceof CustomEvent) {
        event.preventDefault?.();
      } else {
        event.stopPropagation();
      }
      return true;
    };
    const onWindowKeyDown = (event: KeyboardEvent) => {
      onKeyDown(event);
    };
    const onNativeKeyDown = (event: CustomEvent) => onKeyDown(event);
    window.addEventListener('keydown', onWindowKeyDown);
    if (appService?.isAndroidApp) {
      acquireBackKeyInterception?.();
      eventDispatcher.onSync('native-key-down', onNativeKeyDown);
    }
    return () => {
      window.removeEventListener('keydown', onWindowKeyDown);
      if (appService?.isAndroidApp) {
        releaseBackKeyInterception?.();
        eventDispatcher.offSync('native-key-down', onNativeKeyDown);
      }
    };
  }, [appService?.isAndroidApp, acquireBackKeyInterception, releaseBackKeyInterception]);

  const activeTransferKey = activeFormat ? buildTransferKey(itemKey, activeFormat.link) : '';
  const transfer = activeTransferKey ? transfers[activeTransferKey] : undefined;
  const downloadedBook = activeTransferKey ? booksByTransferKey[activeTransferKey] : undefined;
  const book = downloadedBook ?? existingBook ?? null;
  const inLibrary = !!book || transfer?.state === 'done';
  // A title match only means the shelf already has *a* book with this title.
  // Keep a secondary download entry so another edition/format is still reachable.
  const downloadedThis = !!downloadedBook || transfer?.state === 'done';
  // Each format has its own transfer/book slot, so no format-label comparison
  // is needed (TXT is imported as EPUB and must still count as downloaded).
  const canDownloadActive = !!activeFormat && !downloadedThis;
  const downloading = transfer?.state === 'downloading';
  const progress = Math.max(0, Math.min(100, transfer?.progress ?? 0));
  const downloadError = transfer?.state === 'error';

  const handleDownload = async () => {
    if (!activeFormat || downloading) return;
    await onDownload(activeFormat.link);
  };

  const handleRead = () => {
    if (!book) return;
    navigateToReader(router, [book.hash]);
  };

  const openToc = () => {
    setTocOpen(true);
    if (toc.status === 'idle' || toc.status === 'error') {
      void loadToc();
    }
  };

  const generateCachedImageUrl = useCallback(async (url: string) => url, []);

  const renderToc = () => {
    if (!tocLink) {
      // Z-Library exposes EPUB chapters only after download; other sources may
      // also omit a navigation link. Keep the designed TOC slot with an
      // explicit hint instead of silently dropping the section.
      if (isMobile) {
        return (
          <div className='bg-base-200/70 flex w-full items-center gap-2 rounded-lg px-3 py-2.5 text-left'>
            <PiListBullets className='text-base-content/60 h-4 w-4 flex-none' />
            <span className='text-sm'>{_('TOC')}</span>
            <span className='text-base-content/50 truncate text-xs'>
              {_('Available after download')}
            </span>
            <span className='flex-1' />
            <PiCaretRight className='text-base-content/20 h-4 w-4 flex-none' />
          </div>
        );
      }
      return (
        <div className='border-base-content/10 border-t pt-3'>
          <div className='flex items-center gap-2'>
            <span className='text-base-content/60 text-xs'>{_('TOC')}</span>
            <span className='text-base-content/40 text-[11px]'>
              {_('Available after download')}
            </span>
          </div>
        </div>
      );
    }

    if (isMobile) {
      return (
        <button
          type='button'
          onClick={openToc}
          className='bg-base-200/70 flex w-full items-center gap-2 rounded-lg px-3 py-2.5 text-left'
        >
          <PiListBullets className='text-base-content/60 h-4 w-4 flex-none' />
          <span className='text-sm'>{_('TOC')}</span>
          {toc.status === 'ready' && toc.entries.length > 0 && (
            <span className='text-base-content/50 truncate text-xs'>
              {_('{{count}} chapters', { count: toc.entries.length })}
            </span>
          )}
          <span className='flex-1' />
          <PiCaretRight className='text-base-content/40 h-4 w-4 flex-none' />
        </button>
      );
    }

    return (
      <div className='border-base-content/10 border-t pt-3'>
        <div className='flex items-center gap-2'>
          <span className='text-base-content/60 text-xs'>{_('TOC')}</span>
          {toc.status === 'ready' && toc.entries.length > 0 && (
            <span className='text-base-content/40 text-[11px]'>
              {_('{{count}} chapters', { count: toc.entries.length })}
            </span>
          )}
          <span className='flex-1' />
          <button type='button' className='text-primary text-xs hover:underline' onClick={openToc}>
            {_('View All')} ›
          </button>
        </div>

        {toc.status === 'loading' ? (
          <div className='text-base-content/50 mt-1.5 flex items-center gap-2 text-xs'>
            <span className='loading loading-spinner loading-xs' />
            {_('Loading')}...
          </div>
        ) : toc.status === 'idle' ? null : toc.status === 'error' ? (
          <div className='text-base-content/50 mt-1.5 flex items-center gap-2 text-xs'>
            {_('Failed to load the table of contents')}
            <button type='button' className='text-primary hover:underline' onClick={loadToc}>
              {_('Retry')}
            </button>
          </div>
        ) : toc.status === 'empty' ? (
          <p className='text-base-content/50 mt-1.5 text-xs'>{_('No chapters found')}</p>
        ) : (
          <div className='mt-1.5 space-y-0.5'>
            {toc.entries.slice(0, 3).map((chapter, index) => (
              <div
                key={`${index}-${chapter}`}
                className='text-base-content/70 flex items-center gap-2 text-xs'
              >
                <span className='text-base-content/40 w-6 flex-none text-[11px] tabular-nums'>
                  {String(index + 1).padStart(2, '0')}
                </span>
                <span className='truncate'>{chapter}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    );
  };

  const content = (
    <div className='fixed inset-0 z-[100] flex items-center justify-center'>
      <div
        className='absolute inset-0 bg-black/50'
        onClick={onClose}
        role='presentation'
        aria-hidden='true'
      />
      <div
        role='dialog'
        aria-modal='true'
        aria-label={_('Book Details')}
        className={clsx(
          'bg-base-100 relative z-10 flex flex-col overflow-hidden',
          isMobile
            ? 'h-full w-full'
            : 'border-base-content/10 h-[600px] max-h-[calc(100vh-3rem)] w-[820px] max-w-[calc(100vw-3rem)] rounded-2xl border shadow-2xl',
        )}
      >
        <header
          className='border-base-content/10 flex h-[64px] flex-none items-center gap-2 border-b px-4 sm:h-14 sm:px-6'
          style={
            isMobile
              ? {
                  height: `calc(64px + ${safeAreaTop}px + env(safe-area-inset-top))`,
                  paddingTop: `calc(${safeAreaTop}px + env(safe-area-inset-top))`,
                }
              : undefined
          }
        >
          {isMobile ? (
            <button
              type='button'
              aria-label={_('Back')}
              className='btn btn-ghost h-8 min-h-8 w-8 p-0'
              onClick={onClose}
            >
              <PiArrowLeft className='h-5 w-5' />
            </button>
          ) : null}
          <h2 className='text-base font-semibold'>{_('Book Details')}</h2>
          <span className='flex-1' />
          {!isMobile && (
            <button
              type='button'
              aria-label={_('Close')}
              className='bg-base-300/65 btn btn-ghost h-6 min-h-6 w-6 rounded-full p-0'
              onClick={onClose}
            >
              <PiX className='h-4 w-4' />
            </button>
          )}
        </header>

        <div className='hide-scrollbar-mobile min-h-0 flex-1 overflow-y-auto overscroll-contain'>
          <div
            className={clsx(isMobile ? 'block px-4 pb-4 pt-4' : 'flex items-start gap-6 px-6 py-6')}
          >
            <div className={clsx('flex-none', isMobile && 'flex flex-col items-center')}>
              <div
                className={clsx(
                  'bg-base-300 relative overflow-hidden rounded',
                  isMobile ? 'h-[175px] w-[120px]' : 'h-[263px] w-[180px] shadow-lg',
                )}
              >
                {displayCoverURL ? (
                  <CachedImage
                    src={displayCoverURL}
                    alt={title}
                    fill
                    sizes={isMobile ? '120px' : '180px'}
                    className='object-cover'
                    onGenerateCachedImageUrl={generateCachedImageUrl}
                  />
                ) : (
                  <div className='text-base-content/70 flex h-full w-full items-end p-3 text-xs font-semibold leading-snug'>
                    {title}
                  </div>
                )}
              </div>
              <div
                className={clsx(
                  'text-base-content/50 mt-2 flex items-center gap-1.5 text-[11px]',
                  isMobile && 'justify-center',
                )}
              >
                <span className='bg-base-300 text-base-content/60 rounded px-1.5 py-0.5 text-[10px]'>
                  {providerId === 'zlib'
                    ? 'Z-Library'
                    : providerId === 'custom-json'
                      ? 'JSON'
                      : 'OPDS'}
                </span>
                <span className='max-w-[180px] truncate'>{catalog.name}</span>
              </div>
            </div>

            <div className={clsx('min-w-0 flex-1', isMobile ? 'mt-3 space-y-3' : 'space-y-4')}>
              <div>
                <h1
                  className={clsx(
                    'font-semibold leading-snug',
                    isMobile ? 'text-center text-xl' : 'text-[22px]',
                  )}
                >
                  {title}
                </h1>
                {authors && (
                  <p
                    className={clsx('text-base-content/60 mt-1 text-sm', isMobile && 'text-center')}
                  >
                    {authors}
                  </p>
                )}
                {metaLine && (
                  <p
                    className={clsx('text-base-content/50 mt-1 text-xs', isMobile && 'text-center')}
                  >
                    {metaLine}
                  </p>
                )}
              </div>

              {formats.length > 0 && (
                <section>
                  <p className='text-base-content/60 mb-1.5 text-xs'>{_('Choose Format')}</p>
                  <div className='flex flex-wrap gap-2'>
                    {formats.map((option, index) => {
                      const selected = option === activeFormat;
                      return (
                        <button
                          key={option.key}
                          type='button'
                          onClick={() => setFormatIndex(index)}
                          className={clsx(
                            'flex h-8 flex-1 items-center justify-center gap-1.5 rounded-md border px-3 text-xs transition-colors sm:flex-none',
                            selected
                              ? 'border-primary bg-primary/10 text-primary font-medium'
                              : 'border-base-content/20 text-base-content/70 hover:border-base-content/40',
                          )}
                        >
                          {selected && <span className='bg-primary h-1.5 w-1.5 rounded-full' />}
                          <span>
                            {option.label || _('Other')}
                            {option.size ? ` ${formatBytes(option.size)}` : ''}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </section>
              )}

              {description && (
                <section>
                  <p className='text-base-content/60 mb-1.5 text-xs'>{_('Description')}</p>
                  <div className='relative'>
                    <p
                      className={clsx(
                        'text-base-content/80 whitespace-pre-line text-sm leading-relaxed',
                        !expanded && canExpand && 'line-clamp-4',
                      )}
                    >
                      {description}
                    </p>
                    {canExpand && (
                      <button
                        type='button'
                        aria-label={expanded ? _('Show Less') : _('Show More')}
                        title={expanded ? _('Show Less') : _('Show More')}
                        className={clsx(
                          'text-primary',
                          isMobile
                            ? expanded
                              ? 'relative mt-1 ml-auto flex h-8 w-8 items-center justify-center rounded-full bg-base-100'
                              : 'absolute bottom-0 right-0 flex h-8 w-8 items-center justify-center rounded-full bg-base-100'
                            : 'mt-1 flex items-center gap-1 text-xs hover:underline',
                        )}
                        onClick={() => setExpanded((value) => !value)}
                      >
                        {!isMobile && (expanded ? _('Show Less') : _('Show More'))}
                        <PiCaretDown
                          className={clsx(
                            'h-4 w-4 transition-transform',
                            expanded && 'rotate-180',
                          )}
                        />
                      </button>
                    )}
                  </div>
                </section>
              )}

              {publicationFields.length > 0 && (
                <div
                  className={clsx('flex flex-wrap', isMobile ? 'justify-between gap-3' : 'gap-8')}
                >
                  {publicationFields.map((field) => (
                    <div key={field.label} className='flex flex-col gap-0.5'>
                      <span className='text-base-content/50 text-[11px]'>{field.label}</span>
                      <span className='text-base-content/80 text-xs'>{field.value}</span>
                    </div>
                  ))}
                </div>
              )}

              {renderToc()}
            </div>
          </div>
        </div>

        <div
          className='border-base-content/10 flex-none border-t px-4 py-3 sm:px-6 sm:py-4'
          style={
            isMobile
              ? { paddingBottom: `max(1.5rem, ${safeAreaBottom}px, env(safe-area-inset-bottom))` }
              : undefined
          }
        >
          {downloading ? (
            <div className='flex w-full flex-col gap-1.5'>
              <div className='flex items-center justify-between text-xs'>
                <span className='text-primary'>{_('Downloading')}...</span>
                <span className='text-primary tabular-nums'>{progress}%</span>
              </div>
              <div className='bg-base-300 h-1 overflow-hidden rounded-full'>
                <div
                  className='bg-primary h-full transition-all'
                  style={{ width: `${progress}%` }}
                />
              </div>
            </div>
          ) : inLibrary ? (
            <div
              className={clsx(
                'flex gap-2',
                isMobile ? 'w-full flex-col' : 'items-center justify-end',
              )}
            >
              <div className={clsx('flex items-center gap-2', isMobile && 'w-full')}>
                <span className='badge badge-outline badge-success h-[30px] gap-1 rounded-full px-2.5 text-xs'>
                  <PiCheck className='h-3.5 w-3.5' />
                  {_('In library')}
                </span>
                {book && (
                  <button
                    type='button'
                    className={clsx(
                      'btn btn-primary h-9 min-h-9 rounded-full sm:rounded-lg',
                      isMobile && 'h-11 min-h-11 flex-1',
                    )}
                    onClick={handleRead}
                  >
                    {_('Start Reading')}
                  </button>
                )}
              </div>
              {canDownloadActive && (
                <button
                  type='button'
                  className={clsx(
                    'btn btn-outline h-9 min-h-9 rounded-full sm:rounded-lg',
                    isMobile && 'h-11 min-h-11 w-full',
                  )}
                  onClick={handleDownload}
                >
                  <PiDownloadSimple className='h-4 w-4' />
                  {`${downloadError ? _('Retry') : _('Download')} ${formatLabel}`}
                </button>
              )}
            </div>
          ) : (
            <div
              className={clsx(
                'flex items-center gap-3',
                isMobile ? 'w-full' : 'justify-end',
              )}
            >
              {!isMobile && activeFormat && (
                <span className='text-base-content/50 text-xs'>
                  {_('Added to your library after download')}
                </span>
              )}
              <button
                type='button'
                className={clsx(
                  'btn btn-primary rounded-full sm:rounded-lg',
                  isMobile ? 'h-11 min-h-11 flex-1' : 'h-9 min-h-9',
                )}
                onClick={handleDownload}
                disabled={!activeFormat}
              >
                <PiDownloadSimple className='h-4 w-4' />
                {!activeFormat
                  ? _('No downloadable format')
                  : `${downloadError ? _('Retry') : _('Download')} ${formatLabel}`}
              </button>
            </div>
          )}
        </div>
      </div>

      {tocOpen && tocLink && (
        <TocSheet
          bookTitle={title}
          entries={toc.entries}
          status={toc.status}
          isMobile={isMobile}
          onRetry={loadToc}
          onClose={() => setTocOpen(false)}
        />
      )}
    </div>
  );

  return ReactDOM.createPortal(content, document.body);
};

export default SourceBookDetail;
