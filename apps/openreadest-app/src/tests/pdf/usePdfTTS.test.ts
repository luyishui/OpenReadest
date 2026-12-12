import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { usePdfTTS } from '@/app/reader/hooks/usePdfTTS';

interface MockView {
  renderer: {
    primaryIndex: number;
    getContents: () => { index?: number; doc: Document }[];
  };
}

const mockState = vi.hoisted(() => ({ view: null as MockView | null }));

vi.mock('@/store/readerStore', () => ({
  useReaderStore: () => ({ getView: () => mockState.view }),
}));

const createPdfDoc = (inner: string): Document => {
  const doc = document.implementation.createHTMLDocument('pdf-page');
  doc.body.innerHTML = `<div class="textLayer">${inner}</div>`;
  return doc;
};

const setView = (doc: Document) => {
  mockState.view = {
    renderer: {
      primaryIndex: 0,
      getContents: () => [{ index: 0, doc }],
    },
  };
};

afterEach(() => {
  cleanup();
  mockState.view = null;
});

describe('usePdfTTS', () => {
  it('exposes the cleaned page text, sentences and start range', () => {
    const doc = createPdfDoc('<span>This is a</span><br><span>sentence. Another one.</span>');
    setView(doc);
    const { result } = renderHook(() => usePdfTTS('book'));

    expect(result.current.getReadableText()).toBe('This is a sentence. Another one.');
    expect(result.current.canRead()).toBe(true);
    expect(result.current.getSentences().map((item) => item.text)).toEqual([
      'This is a sentence.',
      'Another one.',
    ]);
    const range = result.current.getStartRange();
    expect(range).not.toBeNull();
    expect(range!.collapsed).toBe(true);
  });

  it('reports an empty text layer and exposes no start range', () => {
    const doc = createPdfDoc('<span> </span>');
    setView(doc);
    const { result } = renderHook(() => usePdfTTS('book'));

    expect(result.current.canRead()).toBe(false);
    expect(result.current.getReadableText()).toBe('');
    expect(result.current.getStartRange()).toBeNull();
  });

  it('cleans a selection range for translation', () => {
    const doc = createPdfDoc('<span>an inter-</span><br><span>esting idea</span>');
    setView(doc);
    const { result } = renderHook(() => usePdfTTS('book'));

    const first = doc.querySelectorAll('.textLayer span')[0]!.firstChild!;
    const last = doc.querySelectorAll('.textLayer span')[1]!.firstChild!;
    const range = doc.createRange();
    range.setStart(first, 0);
    range.setEnd(last, 6);

    expect(result.current.getSelectionText(range, doc)).toBe('an interesting');
  });
});
