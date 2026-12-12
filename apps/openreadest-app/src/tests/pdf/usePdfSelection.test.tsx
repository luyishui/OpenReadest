import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { usePdfSelection } from '@/app/reader/hooks/usePdfSelection';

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
});
