import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_SPLIT_RATIO,
  MAX_SPLIT_RATIO,
  MIN_SPLIT_RATIO,
  clampSplitRatio,
  getParallelGroupKey,
  useParallelViewStore,
} from '@/store/parallelViewStore';
import {
  ParallelSplitHandle,
  getSplitGridTemplate,
} from '@/app/reader/components/ParallelSplitHandle';
import {
  PDF_DARK_INVERT_CLASS,
  applyPdfDarkInvert,
  getPdfDarkInvertFilter,
} from '@/app/reader/components/pdf/pdfDarkInvert';
import { PdfThumbnailsPanel } from '@/app/reader/components/pdf/PdfThumbnailsPanel';
import { PdfZoomLockToggle } from '@/app/reader/components/pdf/PdfZoomLockToggle';
import { shouldLockPdfHorizontalScroll } from '@/app/reader/components/pdf/pdfZoomLock';
import {
  applyHorizontalScrollLockToDocument,
  applyHorizontalScrollLockToFrames,
} from 'foliate-js/fixed-layout.js';
import { applyFixedlayoutStyles } from '@/utils/style';
import type { ViewSettings } from '@/types/book';

class MockIntersectionObserver {
  static instances: MockIntersectionObserver[] = [];
  callback: IntersectionObserverCallback;
  observe = vi.fn();
  unobserve = vi.fn();
  disconnect = vi.fn();
  root = null;
  rootMargin = '';
  thresholds: number[] = [];

  constructor(callback: IntersectionObserverCallback) {
    this.callback = callback;
    MockIntersectionObserver.instances.push(this);
  }

  trigger(target: Element) {
    this.callback(
      [{ isIntersecting: true, target } as IntersectionObserverEntry],
      this as unknown as IntersectionObserver,
    );
  }
}

const originalCreateObjectURL = URL.createObjectURL;
const originalRevokeObjectURL = URL.revokeObjectURL;

beforeEach(() => {
  useParallelViewStore.setState({ splitRatios: {}, parallelViews: [] });
  MockIntersectionObserver.instances = [];
  vi.stubGlobal(
    'IntersectionObserver',
    MockIntersectionObserver as unknown as typeof IntersectionObserver,
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    value: originalCreateObjectURL,
  });
  Object.defineProperty(URL, 'revokeObjectURL', {
    configurable: true,
    value: originalRevokeObjectURL,
  });
});

describe('parallelViewStore split ratios', () => {
  it('defaults to 50/50 and clamps to 20–80%', () => {
    const store = useParallelViewStore.getState();
    expect(store.getSplitRatio('book')).toBe(DEFAULT_SPLIT_RATIO);
    expect(clampSplitRatio(0.1)).toBe(MIN_SPLIT_RATIO);
    expect(clampSplitRatio(0.95)).toBe(MAX_SPLIT_RATIO);
    expect(clampSplitRatio(Number.NaN)).toBe(DEFAULT_SPLIT_RATIO);

    expect(store.setSplitRatio('book', 0.7)).toBe(0.7);
    expect(useParallelViewStore.getState().getSplitRatio('book')).toBe(0.7);
    useParallelViewStore.getState().setSplitRatio('book', 0.05);
    expect(useParallelViewStore.getState().getSplitRatio('book')).toBe(MIN_SPLIT_RATIO);
    useParallelViewStore.getState().setSplitRatio('book', 0.95);
    expect(useParallelViewStore.getState().getSplitRatio('book')).toBe(MAX_SPLIT_RATIO);

    useParallelViewStore.getState().resetSplitRatio('book');
    expect(useParallelViewStore.getState().getSplitRatio('book')).toBe(DEFAULT_SPLIT_RATIO);
  });

  it('stores a ratio per parallel group independent of key order', () => {
    const store = useParallelViewStore.getState();
    expect(getParallelGroupKey(['b', 'a', 'b', ''])).toBe('a|b');
    store.setGroupSplitRatio(['b', 'a'], 0.65);
    expect(useParallelViewStore.getState().getGroupSplitRatio(['a', 'b'])).toBe(0.65);
    useParallelViewStore.getState().resetGroupSplitRatio(['a', 'b']);
    expect(useParallelViewStore.getState().getGroupSplitRatio(['a', 'b'])).toBe(
      DEFAULT_SPLIT_RATIO,
    );
  });

  it('emits CSS Grid tracks for the two panes', () => {
    expect(getSplitGridTemplate(0.4)).toBe('minmax(0, 0.4fr) minmax(0, 0.6fr)');
    expect(getSplitGridTemplate(0.1)).toBe('minmax(0, 0.2fr) minmax(0, 0.8fr)');
  });
});

describe('ParallelSplitHandle', () => {
  const renderHandle = (overrides: Partial<Parameters<typeof ParallelSplitHandle>[0]> = {}) => {
    const onRatioChange = vi.fn();
    const onReset = vi.fn();
    const view = render(
      <div data-testid='split-root' style={{ position: 'relative', width: 1000 }}>
        <ParallelSplitHandle
          ratio={0.5}
          onRatioChange={onRatioChange}
          onReset={onReset}
          {...overrides}
        />
      </div>,
    );
    const root = screen.getByTestId('split-root');
    Object.defineProperty(root, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({
        left: 0,
        top: 0,
        width: 1000,
        height: 500,
        right: 1000,
        bottom: 500,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }),
    });
    return {
      ...view,
      onRatioChange,
      onReset,
      handle: screen.getByTestId('parallel-split-handle'),
    };
  };

  const pointerMove = (clientX: number) => {
    const event = new MouseEvent('pointermove', {
      bubbles: true,
      cancelable: true,
      clientX,
    });
    window.dispatchEvent(event);
  };

  it('exposes accessible separator semantics', () => {
    const { handle } = renderHandle();
    expect(handle.getAttribute('role')).toBe('separator');
    expect(handle.getAttribute('aria-orientation')).toBe('vertical');
    expect(handle.getAttribute('aria-valuemin')).toBe('20');
    expect(handle.getAttribute('aria-valuemax')).toBe('80');
    expect(handle.getAttribute('aria-valuenow')).toBe('50');
    expect(handle.getAttribute('tabindex')).toBe('0');
  });

  it('drags with pointer events and clamps the ratio', () => {
    const { handle, onRatioChange } = renderHandle();
    fireEvent.pointerDown(handle, { pointerId: 1, clientX: 500 });
    pointerMove(700);
    expect(onRatioChange).toHaveBeenLastCalledWith(0.7);

    pointerMove(50);
    expect(onRatioChange).toHaveBeenLastCalledWith(MIN_SPLIT_RATIO);

    pointerMove(950);
    expect(onRatioChange).toHaveBeenLastCalledWith(MAX_SPLIT_RATIO);
  });

  it('supports keyboard resizing and reset', () => {
    const { handle, onRatioChange, onReset } = renderHandle();
    fireEvent.keyDown(handle, { key: 'ArrowRight' });
    expect(onRatioChange).toHaveBeenLastCalledWith(0.52);
    fireEvent.keyDown(handle, { key: 'ArrowLeft' });
    expect(onRatioChange).toHaveBeenLastCalledWith(0.48);
    fireEvent.keyDown(handle, { key: 'Home' });
    expect(onRatioChange).toHaveBeenLastCalledWith(MIN_SPLIT_RATIO);
    fireEvent.keyDown(handle, { key: 'End' });
    expect(onRatioChange).toHaveBeenLastCalledWith(MAX_SPLIT_RATIO);
    fireEvent.keyDown(handle, { key: 'Enter' });
    expect(onReset).toHaveBeenCalledTimes(1);
  });

  it('resets on double click and ignores input when disabled', () => {
    const { handle, onReset } = renderHandle();
    fireEvent.doubleClick(handle);
    expect(onReset).toHaveBeenCalledTimes(1);
    cleanup();

    const noReset = renderHandle({ onReset: undefined });
    fireEvent.doubleClick(noReset.handle);
    expect(noReset.onRatioChange).toHaveBeenCalledWith(DEFAULT_SPLIT_RATIO);
    cleanup();

    const disabled = renderHandle({ disabled: true });
    fireEvent.pointerDown(disabled.handle, { pointerId: 1, clientX: 500 });
    pointerMove(700);
    fireEvent.keyDown(disabled.handle, { key: 'ArrowRight' });
    expect(disabled.onRatioChange).not.toHaveBeenCalled();
  });
});

describe('PDF dark inversion', () => {
  it('returns a hue-preserving filter only in dark mode with inversion enabled', () => {
    expect(getPdfDarkInvertFilter(false, true)).toBeNull();
    expect(getPdfDarkInvertFilter(true, false)).toBeNull();
    const filter = getPdfDarkInvertFilter(true, true);
    expect(filter).toContain('invert(1)');
    expect(filter).toContain('hue-rotate(180deg)');
    expect(filter).toContain('brightness(0.9)');
    expect(filter).toContain('contrast(0.95)');
    expect(getPdfDarkInvertFilter(true, true, { brightness: 2, contrast: 0.1 })).toContain(
      'brightness(1.5)',
    );
  });

  it('toggles the root class and CSS variable', () => {
    const doc = document.implementation.createHTMLDocument('pdf');
    const filter = getPdfDarkInvertFilter(true, true)!;
    applyPdfDarkInvert(doc, filter);
    expect(doc.documentElement.classList.contains(PDF_DARK_INVERT_CLASS)).toBe(true);
    expect(doc.documentElement.style.getPropertyValue('--pdf-dark-invert-filter')).toBe(filter);

    applyPdfDarkInvert(doc, null);
    expect(doc.documentElement.classList.contains(PDF_DARK_INVERT_CLASS)).toBe(false);
    expect(doc.documentElement.style.getPropertyValue('--pdf-dark-invert-filter')).toBe('');
  });

  it('injects the PDF rule through applyFixedlayoutStyles only for text-layer docs', () => {
    const pdfDoc = document.implementation.createHTMLDocument('pdf');
    pdfDoc.body.innerHTML = '<div id="canvas"><canvas></canvas></div><div class="textLayer"></div>';
    applyFixedlayoutStyles(
      pdfDoc,
      { overrideColor: true, invertImgColorInDark: true } as unknown as ViewSettings,
      { bg: '#000000', fg: '#ffffff', primary: '#ffffff', palette: {} as never, isDarkMode: true },
    );
    expect(pdfDoc.documentElement.classList.contains(PDF_DARK_INVERT_CLASS)).toBe(true);
    expect(pdfDoc.documentElement.style.getPropertyValue('--pdf-dark-invert-filter')).toContain(
      'hue-rotate(180deg)',
    );
    const style = pdfDoc.getElementById('fixed-layout-styles') as HTMLStyleElement;
    expect(style.textContent).toContain('var(--pdf-dark-invert-filter)');

    const epubDoc = document.implementation.createHTMLDocument('epub');
    epubDoc.body.innerHTML = '<div id="canvas"><canvas></canvas></div>';
    applyFixedlayoutStyles(
      epubDoc,
      { overrideColor: true, invertImgColorInDark: true } as unknown as ViewSettings,
      { bg: '#000000', fg: '#ffffff', primary: '#ffffff', palette: {} as never, isDarkMode: true },
    );
    expect(epubDoc.documentElement.classList.contains(PDF_DARK_INVERT_CLASS)).toBe(false);
  });
});

describe('PDF zoom horizontal lock', () => {
  it('locks above 100% or when the user asks', () => {
    expect(shouldLockPdfHorizontalScroll(100)).toBe(false);
    expect(shouldLockPdfHorizontalScroll(101)).toBe(true);
    expect(shouldLockPdfHorizontalScroll(150, null)).toBe(true);
    expect(shouldLockPdfHorizontalScroll(100, true)).toBe(true);
  });

  it('lets the user explicitly unlock while zoomed in', () => {
    expect(shouldLockPdfHorizontalScroll(150, false)).toBe(false);
    expect(shouldLockPdfHorizontalScroll(100, false)).toBe(false);
  });

  it('propagates the lock class to newly loaded page documents', () => {
    const doc = document.implementation.createHTMLDocument('pdf');
    applyHorizontalScrollLockToDocument(doc, true);
    expect(doc.documentElement.classList.contains('horizontal-scroll-locked')).toBe(true);
    applyHorizontalScrollLockToDocument(doc, false);
    expect(doc.documentElement.classList.contains('horizontal-scroll-locked')).toBe(false);
    expect(() => applyHorizontalScrollLockToDocument(null, true)).not.toThrow();
  });

  it('applies the lock to hidden pre-rendered iframes as well as visible ones', () => {
    const root = document.createElement('div');
    const visible = document.createElement('iframe');
    const hiddenWrapper = document.createElement('div');
    hiddenWrapper.style.visibility = 'hidden';
    const hidden = document.createElement('iframe');
    hiddenWrapper.append(hidden);
    root.append(visible, hiddenWrapper);
    document.body.append(root);
    try {
      applyHorizontalScrollLockToFrames(root, true);
      expect(
        visible.contentDocument!.documentElement.classList.contains('horizontal-scroll-locked'),
      ).toBe(true);
      expect(
        hidden.contentDocument!.documentElement.classList.contains('horizontal-scroll-locked'),
      ).toBe(true);

      applyHorizontalScrollLockToFrames(root, false);
      expect(
        hidden.contentDocument!.documentElement.classList.contains('horizontal-scroll-locked'),
      ).toBe(false);
    } finally {
      root.remove();
    }
  });

  it('hides the toggle until the PDF is zoomed and toggles state', () => {
    const { rerender } = render(
      <PdfZoomLockToggle zoomLevel={100} locked={false} onToggle={vi.fn()} />,
    );
    expect(screen.queryByTestId('pdf-zoom-lock-toggle')).toBeNull();

    const onToggle = vi.fn();
    rerender(<PdfZoomLockToggle zoomLevel={150} locked={false} onToggle={onToggle} />);
    const button = screen.getByTestId('pdf-zoom-lock-toggle');
    expect(button.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(button);
    expect(onToggle).toHaveBeenCalledWith(true);

    rerender(<PdfZoomLockToggle zoomLevel={150} locked onToggle={onToggle} />);
    expect(screen.getByTestId('pdf-zoom-lock-toggle').getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByTestId('pdf-zoom-lock-toggle'));
    expect(onToggle).toHaveBeenLastCalledWith(false);
  });
});

describe('PdfThumbnailsPanel', () => {
  const mockObjectUrls = () => {
    let next = 0;
    const createObjectURL = vi.fn(() => `blob:thumb-${++next}`);
    const revokeObjectURL = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: createObjectURL,
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      value: revokeObjectURL,
    });
    return { createObjectURL, revokeObjectURL };
  };

  it('lazy-loads visible thumbnails and jumps on click', async () => {
    mockObjectUrls();
    const getThumbnail = vi.fn(async (page: number) => new Blob([`page-${page}`]));
    const onSelectPage = vi.fn();
    render(
      <PdfThumbnailsPanel
        pageCount={5}
        currentPage={2}
        getThumbnail={getThumbnail}
        onSelectPage={onSelectPage}
      />,
    );

    const observer = MockIntersectionObserver.instances[0]!;
    expect(observer.observe).toHaveBeenCalledTimes(5);
    expect(getThumbnail).not.toHaveBeenCalled();

    observer.trigger(screen.getByTestId('pdf-thumbnail-1'));
    await waitFor(() => expect(getThumbnail).toHaveBeenCalledWith(1));
    await waitFor(() =>
      expect(screen.getByTestId('pdf-thumbnail-1').querySelector('img')).not.toBeNull(),
    );

    fireEvent.click(screen.getByTestId('pdf-thumbnail-4'));
    expect(onSelectPage).toHaveBeenCalledWith(4);
    expect(screen.getByTestId('pdf-thumbnail-4').getAttribute('aria-current')).toBeNull();
    expect(screen.getByTestId('pdf-thumbnail-2').getAttribute('aria-current')).toBe('page');
  });

  it('evicts the oldest thumbnail and revokes its object URL', async () => {
    const { revokeObjectURL } = mockObjectUrls();
    const getThumbnail = vi.fn(async (page: number) => new Blob([`page-${page}`]));
    const { unmount } = render(
      <PdfThumbnailsPanel
        pageCount={5}
        currentPage={1}
        getThumbnail={getThumbnail}
        onSelectPage={vi.fn()}
        maxCached={2}
      />,
    );
    const observer = MockIntersectionObserver.instances[0]!;

    for (const page of [1, 2, 3]) {
      observer.trigger(screen.getByTestId(`pdf-thumbnail-${page}`));
      await waitFor(() => expect(getThumbnail).toHaveBeenCalledWith(page));
    }
    await waitFor(() => expect(revokeObjectURL).toHaveBeenCalledWith('blob:thumb-1'));
    await waitFor(() =>
      expect(screen.getByTestId('pdf-thumbnail-1').querySelector('img')).toBeNull(),
    );

    unmount();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:thumb-2');
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:thumb-3');
  });
});
