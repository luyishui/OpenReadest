import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from '@/hooks/useTranslation';

export type PdfThumbnailResult = string | Blob | null | undefined;

export interface PdfThumbnailsPanelProps {
  pageCount: number;
  /** 1-based current page, used for the selected state. */
  currentPage: number;
  /** Resolve a page thumbnail; a Blob is converted to an object URL and revoked on eviction. */
  getThumbnail: (pageNumber: number) => PdfThumbnailResult | Promise<PdfThumbnailResult>;
  onSelectPage: (pageNumber: number) => void;
  /** Maximum number of loaded thumbnail Bitmaps/URLs kept in memory. */
  maxCached?: number;
  className?: string;
}

/**
 * Lazy PDF page-thumbnail rail.
 *
 * Only thumbnails that approach the visible area are requested (via
 * IntersectionObserver). The cache is a small LRU: evicted object URLs are
 * revoked and off-screen images are dropped, so a 500-page PDF cannot keep
 * hundreds of decoded pages alive. Clicking a thumbnail jumps to that page.
 *
 * The panel takes a `getThumbnail` function instead of importing pdf.js, so it
 * is testable in jsdom and can be mounted by Wave 3 without touching
 * FoliateViewer.
 */
export const PdfThumbnailsPanel = ({
  pageCount,
  currentPage,
  getThumbnail,
  onSelectPage,
  maxCached = 24,
  className = '',
}: PdfThumbnailsPanelProps) => {
  const _ = useTranslation();
  const [thumbnails, setThumbnails] = useState<Record<number, string>>({});
  const containerRef = useRef<HTMLDivElement>(null);
  const itemsRef = useRef<Map<number, HTMLButtonElement>>(new Map());
  const cacheRef = useRef<Map<number, string>>(new Map());
  const ownedUrlsRef = useRef<Set<string>>(new Set());
  const loadingRef = useRef<Set<number>>(new Set());
  const observerRef = useRef<IntersectionObserver | null>(null);
  const mountedRef = useRef(true);

  const releaseUrl = useCallback((url: string) => {
    if (!ownedUrlsRef.current.has(url)) return;
    ownedUrlsRef.current.delete(url);
    try {
      URL.revokeObjectURL(url);
    } catch {
      // Some test/browser environments do not implement revocation.
    }
  }, []);

  const evictOverflow = useCallback(() => {
    const limit = Math.max(1, maxCached);
    const evicted: number[] = [];
    while (cacheRef.current.size > limit) {
      const oldest = cacheRef.current.keys().next().value as number | undefined;
      if (oldest === undefined) break;
      const url = cacheRef.current.get(oldest);
      cacheRef.current.delete(oldest);
      if (url) releaseUrl(url);
      evicted.push(oldest);
    }
    if (evicted.length > 0) {
      setThumbnails((previous) => {
        const next = { ...previous };
        for (const page of evicted) delete next[page];
        return next;
      });
    }
  }, [maxCached, releaseUrl]);

  const loadThumbnail = useCallback(
    async (pageNumber: number) => {
      if (pageNumber < 1 || pageNumber > pageCount) return;
      if (cacheRef.current.has(pageNumber) || loadingRef.current.has(pageNumber)) return;
      loadingRef.current.add(pageNumber);
      try {
        const result = await getThumbnail(pageNumber);
        if (!result || !mountedRef.current) return;
        let url: string;
        if (typeof result === 'string') {
          url = result;
        } else {
          if (typeof URL.createObjectURL !== 'function') return;
          url = URL.createObjectURL(result);
          ownedUrlsRef.current.add(url);
        }
        cacheRef.current.set(pageNumber, url);
        setThumbnails((previous) => ({ ...previous, [pageNumber]: url }));
        evictOverflow();
      } catch (error) {
        console.warn('Failed to load PDF thumbnail', pageNumber, error);
      } finally {
        loadingRef.current.delete(pageNumber);
      }
    },
    [evictOverflow, getThumbnail, pageCount],
  );

  const registerItem = useCallback((pageNumber: number, element: HTMLButtonElement | null) => {
    const previous = itemsRef.current.get(pageNumber);
    if (previous && previous !== element) {
      observerRef.current?.unobserve(previous);
    }
    if (element) {
      itemsRef.current.set(pageNumber, element);
      observerRef.current?.observe(element);
    } else {
      itemsRef.current.delete(pageNumber);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    const ownedUrls = ownedUrlsRef.current;
    const cache = cacheRef.current;
    const loading = loadingRef.current;
    return () => {
      mountedRef.current = false;
      observerRef.current?.disconnect();
      observerRef.current = null;
      for (const url of ownedUrls) {
        try {
          URL.revokeObjectURL(url);
        } catch {
          // Ignore unavailable revocation.
        }
      }
      ownedUrls.clear();
      cache.clear();
      loading.clear();
    };
  }, []);

  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') {
      // jsdom/old WebViews: load only the current page, not the whole book.
      void loadThumbnail(currentPage);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const pageNumber = Number((entry.target as HTMLElement).dataset['pageNumber']);
          if (Number.isFinite(pageNumber)) void loadThumbnail(pageNumber);
        }
      },
      { root: containerRef.current, rootMargin: '200px' },
    );
    observerRef.current = observer;
    itemsRef.current.forEach((element) => observer.observe(element));
    return () => {
      observer.disconnect();
      if (observerRef.current === observer) observerRef.current = null;
    };
  }, [currentPage, loadThumbnail]);

  const pages = Array.from({ length: Math.max(0, pageCount) }, (_, index) => index + 1);

  return (
    <div
      ref={containerRef}
      data-testid='pdf-thumbnails-panel'
      aria-label={_('PDF page thumbnails')}
      className={`flex w-40 shrink-0 flex-col gap-2 overflow-y-auto p-2 ${className}`}
    >
      {pages.map((pageNumber) => {
        const isCurrent = pageNumber === currentPage;
        const thumbnail = thumbnails[pageNumber];
        return (
          <button
            key={pageNumber}
            ref={(element) => registerItem(pageNumber, element)}
            type='button'
            data-page-number={pageNumber}
            data-testid={`pdf-thumbnail-${pageNumber}`}
            aria-label={_('Go to page {{page}}', { page: pageNumber })}
            aria-current={isCurrent ? 'page' : undefined}
            onClick={() => onSelectPage(pageNumber)}
            className={`flex flex-col items-center gap-1 rounded border p-1 transition-colors ${
              isCurrent ? 'border-blue-500 bg-blue-50' : 'border-transparent hover:bg-gray-100'
            }`}
          >
            <div className='flex h-24 w-full items-center justify-center overflow-hidden bg-gray-50 text-xs text-gray-400'>
              {thumbnail ? (
                // Blob/data URLs from pdf.js cannot be optimized by next/image.
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={thumbnail}
                  alt=''
                  draggable={false}
                  className='h-full w-full object-contain'
                />
              ) : (
                <span>{pageNumber}</span>
              )}
            </div>
            <span className='text-xs tabular-nums'>{pageNumber}</span>
          </button>
        );
      })}
    </div>
  );
};

export default PdfThumbnailsPanel;
