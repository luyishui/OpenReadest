import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { usePdfSelection } from '@/app/reader/hooks/usePdfSelection';
import {
  PDF_RECT_HIGHLIGHT_LAYER_CLASS,
  PDF_SELECTION_RECT_HIGHLIGHT_LAYER_CLASS,
  renderPdfRectHighlights,
} from '@/app/reader/utils/pdfTextHighlight';

interface MockOverlayer {
  add: ReturnType<typeof vi.fn>;
  remove: ReturnType<typeof vi.fn>;
}

interface MockContent {
  index?: number;
  doc: Document;
  overlayer?: MockOverlayer;
}

interface MockView {
  getCFI: (index: number, range: Range) => string;
  renderer: { getContents: () => MockContent[] };
}

const mockState = vi.hoisted(() => ({ view: null as MockView | null }));

vi.mock('@/store/readerStore', () => ({
  useReaderStore: () => ({ getView: () => mockState.view }),
}));

const createPdfDoc = (text: string): Document => {
  const doc = document.implementation.createHTMLDocument('pdf-page');
  doc.body.innerHTML = `<div class="textLayer"><span>${text}</span></div>`;
  return doc;
};

const createRange = (doc: Document, start: number, end: number, nodeIndex = 0): Range => {
  const node = doc.querySelectorAll('.textLayer span')[nodeIndex]!.firstChild!;
  const range = doc.createRange();
  range.setStart(node, start);
  range.setEnd(node, end);
  return range;
};

const installPageSize = (doc: Document, width = 100, height = 100) => {
  Object.defineProperty(doc.documentElement, 'clientWidth', { configurable: true, value: width });
  Object.defineProperty(doc.documentElement, 'clientHeight', { configurable: true, value: height });
};

const createRangeWithRect = (doc: Document, start: number, end: number): Range => {
  const range = createRange(doc, start, end);
  Object.defineProperty(range, 'getClientRects', {
    configurable: true,
    value: () => [{ left: 0, top: 0, width: 10, height: 10 }],
  });
  return range;
};

const createCaretRange = (doc: Document, offset: number, nodeIndex = 0): Range => {
  const node = doc.querySelectorAll('.textLayer span')[nodeIndex]!.firstChild!;
  const range = doc.createRange();
  range.setStart(node, offset);
  range.collapse(true);
  return range;
};

const installCaret = (doc: Document, offset: number) => {
  Object.defineProperty(doc, 'caretRangeFromPoint', {
    configurable: true,
    value: () => createCaretRange(doc, offset),
  });
};

const setView = (contents: MockContent[]) => {
  mockState.view = {
    getCFI: (index) => `cfi-${index}`,
    renderer: { getContents: () => contents },
  };
  return contents;
};

afterEach(() => {
  cleanup();
  mockState.view = null;
});

describe('usePdfSelection capture and cross-page extension', () => {
  it('captures a single-page selection', () => {
    const doc = createPdfDoc('Hello');
    setView([{ index: 0, doc }]);
    const { result } = renderHook(() => usePdfSelection('book'));

    act(() => {
      result.current.captureSelection({ index: 0, doc, range: createRange(doc, 0, 5) });
    });

    expect(result.current.selection?.text).toBe('Hello');
    expect(result.current.selection?.segments).toHaveLength(1);
    expect(result.current.selection?.cfi).toBe('cfi-0');
  });

  it('extends forward to the next page from its start to the caret', () => {
    const first = createPdfDoc('Hello');
    const second = createPdfDoc('World');
    setView([
      { index: 0, doc: first },
      { index: 1, doc: second },
    ]);
    installCaret(second, 5);
    const { result } = renderHook(() => usePdfSelection('book'));

    act(() => {
      result.current.captureSelection({ index: 0, doc: first, range: createRange(first, 0, 5) });
    });
    act(() => {
      result.current.extendSelection({ index: 1, doc: second, point: { x: 1, y: 1 } });
    });

    expect(result.current.selection?.text).toBe('Hello World');
    expect(result.current.selection?.segments.map((segment) => segment.index)).toEqual([0, 1]);
    expect(result.current.toBookNotes().map((note) => note.pageNumber)).toEqual([1, 2]);
  });

  it('extends backward to the previous page from the caret to its end', () => {
    const first = createPdfDoc('Hello');
    const second = createPdfDoc('World');
    setView([
      { index: 0, doc: first },
      { index: 1, doc: second },
    ]);
    installCaret(first, 2);
    const { result } = renderHook(() => usePdfSelection('book'));

    act(() => {
      result.current.captureSelection({ index: 1, doc: second, range: createRange(second, 0, 5) });
    });
    act(() => {
      result.current.extendSelection({ index: 0, doc: first, point: { x: 1, y: 1 } });
    });

    expect(result.current.selection?.text).toBe('llo World');
    expect(result.current.selection?.segments.map((segment) => segment.index)).toEqual([0, 1]);
  });

  it('extends the anchor page tail when extending forward', () => {
    const first = createPdfDoc('Hello');
    const second = createPdfDoc('World');
    setView([
      { index: 0, doc: first },
      { index: 1, doc: second },
    ]);
    installCaret(second, 3);
    const { result } = renderHook(() => usePdfSelection('book'));

    act(() => {
      // Local selection "l" (offset 2..3) on page 1; forward extension must
      // keep the unselected "llo" tail up to the page boundary.
      result.current.captureSelection({ index: 0, doc: first, range: createRange(first, 2, 3) });
    });
    act(() => {
      result.current.extendSelection({ index: 1, doc: second, point: { x: 1, y: 1 } });
    });

    expect(result.current.selection?.text).toBe('llo Wor');
    expect(result.current.selection?.segments).toHaveLength(2);
  });

  it('extends the anchor page head when extending backward', () => {
    const first = createPdfDoc('Hello');
    const second = createPdfDoc('World');
    setView([
      { index: 0, doc: first },
      { index: 1, doc: second },
    ]);
    installCaret(first, 2);
    const { result } = renderHook(() => usePdfSelection('book'));

    act(() => {
      // Local selection "rl" (offset 2..4) on page 2; backward extension must
      // keep the unselected "Wo" head up to the anchor page start.
      result.current.captureSelection({ index: 1, doc: second, range: createRange(second, 2, 4) });
    });
    act(() => {
      result.current.extendSelection({ index: 0, doc: first, point: { x: 1, y: 1 } });
    });

    expect(result.current.selection?.text).toBe('llo Worl');
    expect(result.current.selection?.segments).toHaveLength(2);
  });

  it('keeps the anchor tail when the forward target page has no caret range', () => {
    const first = createPdfDoc('Hello');
    const second = createPdfDoc('World');
    setView([
      { index: 0, doc: first },
      { index: 1, doc: second },
    ]);
    installCaret(second, 0);
    const { result } = renderHook(() => usePdfSelection('book'));

    act(() => {
      result.current.captureSelection({ index: 0, doc: first, range: createRange(first, 2, 3) });
    });
    act(() => {
      result.current.extendSelection({ index: 1, doc: second, point: { x: 0, y: 0 } });
    });

    expect(result.current.selection?.text).toBe('llo');
    expect(result.current.selection?.segments).toHaveLength(1);
  });

  it('keeps the anchor head when the backward target page has no caret range', () => {
    const first = createPdfDoc('Hello');
    const second = createPdfDoc('World');
    setView([
      { index: 0, doc: first },
      { index: 1, doc: second },
    ]);
    installCaret(first, 5);
    const { result } = renderHook(() => usePdfSelection('book'));

    act(() => {
      result.current.captureSelection({ index: 1, doc: second, range: createRange(second, 2, 4) });
    });
    act(() => {
      result.current.extendSelection({ index: 0, doc: first, point: { x: 100, y: 0 } });
    });

    expect(result.current.selection?.text).toBe('Worl');
    expect(result.current.selection?.segments).toHaveLength(1);
  });

  it('includes skipped loaded pages in a forward cross-page selection', () => {
    const first = createPdfDoc('A');
    const second = createPdfDoc('B');
    const third = createPdfDoc('C');
    setView([
      { index: 0, doc: first },
      { index: 1, doc: second },
      { index: 2, doc: third },
    ]);
    installCaret(third, 1);
    const { result } = renderHook(() => usePdfSelection('book'));

    act(() => {
      result.current.captureSelection({ index: 0, doc: first, range: createRange(first, 0, 1) });
    });
    act(() => {
      result.current.extendSelection({ index: 2, doc: third, point: { x: 1, y: 1 } });
    });

    expect(result.current.selection?.text).toBe('A B C');
    expect(result.current.selection?.segments.map((segment) => segment.index)).toEqual([0, 1, 2]);
  });

  it('extends within the same page from the existing start to the caret', () => {
    const doc = createPdfDoc('Hello');
    setView([{ index: 0, doc }]);
    installCaret(doc, 5);
    const { result } = renderHook(() => usePdfSelection('book'));

    act(() => {
      result.current.captureSelection({ index: 0, doc, range: createRange(doc, 0, 2) });
    });
    act(() => {
      result.current.extendSelection({ index: 0, doc, point: { x: 1, y: 1 } });
    });

    expect(result.current.selection?.text).toBe('Hello');
    expect(result.current.selection?.segments).toHaveLength(1);
  });
});

describe('usePdfSelection highlight lifecycle', () => {
  it('draws and clears the active selection overlay', () => {
    const doc = createPdfDoc('Hello');
    const overlayer = { add: vi.fn(), remove: vi.fn() };
    setView([{ index: 0, doc, overlayer }]);
    const { result } = renderHook(() => usePdfSelection('book'));

    act(() => {
      result.current.captureSelection({ index: 0, doc, range: createRange(doc, 0, 2) });
    });
    act(() => {
      result.current.drawSelectionHighlights({ color: '#ff0000' });
    });

    const key = 'pdf:1:0-2:0';
    expect(overlayer.add).toHaveBeenCalledTimes(1);
    expect(overlayer.add.mock.calls[0]![0]).toBe(key);
    expect(overlayer.add.mock.calls[0]![3]).toEqual({ color: '#ff0000' });

    act(() => {
      result.current.clearSelection();
    });

    expect(result.current.selection).toBeNull();
    expect(overlayer.remove).toHaveBeenCalledWith(key);
  });

  it('clears highlights from the previous selection before redrawing a new one', () => {
    const doc = createPdfDoc('Hello');
    const overlayer = { add: vi.fn(), remove: vi.fn() };
    setView([{ index: 0, doc, overlayer }]);
    const { result } = renderHook(() => usePdfSelection('book'));

    act(() => {
      result.current.captureSelection({ index: 0, doc, range: createRange(doc, 0, 2) });
    });
    act(() => {
      result.current.drawSelectionHighlights({ color: '#ff0000' });
    });
    act(() => {
      result.current.captureSelection({ index: 0, doc, range: createRange(doc, 1, 4) });
    });
    act(() => {
      result.current.drawSelectionHighlights({ color: '#00ff00' });
    });

    expect(overlayer.remove).toHaveBeenCalledWith('pdf:1:0-2:0');
    expect(overlayer.add).toHaveBeenCalledWith(
      'pdf:1:1-4:0',
      expect.any(Object),
      expect.any(Function),
      { color: '#00ff00' },
    );
  });

  it('keeps persisted note rect layers when a selection fallback is cleared', () => {
    const doc = createPdfDoc('Hello');
    installPageSize(doc);
    setView([{ index: 0, doc }]);
    renderPdfRectHighlights(doc, [
      { id: 'persisted', pdfRects: [{ x: 0.1, y: 0.1, width: 0.2, height: 0.05 }] },
    ]);
    expect(doc.querySelector(`.${PDF_RECT_HIGHLIGHT_LAYER_CLASS}`)).not.toBeNull();

    const { result } = renderHook(() => usePdfSelection('book'));
    act(() => {
      result.current.captureSelection({
        index: 0,
        doc,
        range: createRangeWithRect(doc, 0, 2),
      });
    });
    act(() => {
      // No overlayer -> the live selection uses the selection-only rect layer.
      result.current.drawSelectionHighlights({ color: '#ff0000' });
    });
    expect(doc.querySelector(`.${PDF_SELECTION_RECT_HIGHLIGHT_LAYER_CLASS}`)).not.toBeNull();

    act(() => {
      result.current.clearSelection();
    });
    expect(doc.querySelector(`.${PDF_SELECTION_RECT_HIGHLIGHT_LAYER_CLASS}`)).toBeNull();
    const persisted = doc.querySelector<HTMLElement>(`.${PDF_RECT_HIGHLIGHT_LAYER_CLASS}`);
    expect(persisted).not.toBeNull();
    expect(persisted!.children).toHaveLength(1);
  });
});
