import { describe, expect, it, vi } from 'vitest';
import { BookNote } from '@/types/book';
import {
  addPdfBookNoteHighlights,
  clearPdfRectHighlights,
  ensurePdfRectHighlightLayer,
  PDF_RECT_HIGHLIGHT_LAYER_CLASS,
  PDF_SELECTION_RECT_HIGHLIGHT_LAYER_CLASS,
  renderPdfRectHighlights,
} from '@/app/reader/utils/pdfTextHighlight';

const createPdfDoc = (inner = '<span>Hello world</span>'): Document => {
  const doc = document.implementation.createHTMLDocument('pdf-page');
  doc.body.innerHTML =
    `<div id="canvas"></div><div class="textLayer">${inner}</div>` +
    '<div class="annotationLayer"></div>';
  return doc;
};

const createNote = (overrides: Partial<BookNote> = {}): BookNote => ({
  id: 'note-1',
  type: 'annotation',
  cfi: 'epubcfi(/6/2!/4/2)',
  note: '',
  createdAt: 0,
  updatedAt: 0,
  pageNumber: 1,
  pdfRects: [{ x: 0.1, y: 0.2, width: 0.3, height: 0.05 }],
  ...overrides,
});

describe('pdfTextHighlight rect fallback', () => {
  it('draws normalized rects in a layer beneath the text layer', () => {
    const doc = createPdfDoc();
    const count = renderPdfRectHighlights(
      doc,
      [
        {
          id: 'note-1',
          pdfRects: [
            { x: 0.1, y: 0.2, width: 0.3, height: 0.05 },
            { x: 0.5, y: 0.4, width: 0.2, height: 0.1 },
          ],
        },
      ],
      { color: '#ffd400' },
    );

    expect(count).toBe(2);
    const layer = doc.querySelector<HTMLElement>(`.${PDF_RECT_HIGHLIGHT_LAYER_CLASS}`);
    expect(layer).not.toBeNull();
    expect(layer!.nextElementSibling).toBe(doc.querySelector('.textLayer'));
    expect(layer!.children).toHaveLength(2);

    const first = layer!.children[0] as HTMLElement;
    expect(first.dataset['pdfNoteId']).toBe('note-1');
    expect(first.style.left).toBe('10%');
    expect(first.style.top).toBe('20%');
    expect(first.style.width).toBe('30%');
    expect(first.style.height).toBe('5%');
    expect(first.style.backgroundColor).not.toBe('');
  });

  it('reuses one layer and clears it when there is nothing to draw', () => {
    const doc = createPdfDoc();
    const first = ensurePdfRectHighlightLayer(doc);
    const second = ensurePdfRectHighlightLayer(doc);
    expect(second).toBe(first);

    renderPdfRectHighlights(doc, [{ id: 'a', pdfRects: [{ x: 0, y: 0, width: 1, height: 1 }] }]);
    expect(doc.querySelectorAll(`.${PDF_RECT_HIGHLIGHT_LAYER_CLASS}`)).toHaveLength(1);

    expect(renderPdfRectHighlights(doc, [])).toBe(0);
    expect(doc.querySelector(`.${PDF_RECT_HIGHLIGHT_LAYER_CLASS}`)).toBeNull();
  });

  it('clears every rect layer from a page', () => {
    const doc = createPdfDoc();
    renderPdfRectHighlights(doc, [{ id: 'a', pdfRects: [{ x: 0, y: 0, width: 1, height: 1 }] }]);
    expect(clearPdfRectHighlights(doc)).toBe(1);
    expect(doc.querySelector(`.${PDF_RECT_HIGHLIGHT_LAYER_CLASS}`)).toBeNull();
    expect(clearPdfRectHighlights(doc)).toBe(0);
  });

  it('keeps persisted-note and transient-selection layers independent', () => {
    const doc = createPdfDoc();
    renderPdfRectHighlights(doc, [
      { id: 'persisted', pdfRects: [{ x: 0.1, y: 0.1, width: 0.2, height: 0.05 }] },
    ]);
    renderPdfRectHighlights(
      doc,
      [{ id: 'selection', pdfRects: [{ x: 0.5, y: 0.5, width: 0.1, height: 0.1 }] }],
      { layerClass: PDF_SELECTION_RECT_HIGHLIGHT_LAYER_CLASS },
    );

    const persisted = doc.querySelector<HTMLElement>(`.${PDF_RECT_HIGHLIGHT_LAYER_CLASS}`);
    const selection = doc.querySelector<HTMLElement>(
      `.${PDF_SELECTION_RECT_HIGHLIGHT_LAYER_CLASS}`,
    );
    expect(persisted).not.toBeNull();
    expect(selection).not.toBeNull();
    expect(persisted!.children).toHaveLength(1);
    expect(selection!.children).toHaveLength(1);

    expect(clearPdfRectHighlights(doc, PDF_SELECTION_RECT_HIGHLIGHT_LAYER_CLASS)).toBe(1);
    expect(doc.querySelector(`.${PDF_SELECTION_RECT_HIGHLIGHT_LAYER_CLASS}`)).toBeNull();
    expect(doc.querySelector(`.${PDF_RECT_HIGHLIGHT_LAYER_CLASS}`)).not.toBeNull();

    expect(clearPdfRectHighlights(doc)).toBe(1);
    expect(doc.querySelector(`.${PDF_RECT_HIGHLIGHT_LAYER_CLASS}`)).toBeNull();
  });
});

describe('pdfTextHighlight persisted notes', () => {
  it('draws a stored note through its CFI range and overlayer', () => {
    const doc = createPdfDoc();
    const textNode = doc.querySelector('.textLayer span')!.firstChild!;
    const range = doc.createRange();
    range.setStart(textNode, 0);
    range.setEnd(textNode, 5);
    const add = vi.fn();
    const overlayer = { add, remove: vi.fn() };
    const view = {
      resolveCFI: () => ({ index: 0, anchor: () => range }),
      renderer: { getContents: () => [{ index: 0, doc, overlayer }] },
    };

    const result = addPdfBookNoteHighlights(view, [createNote()], { color: '#ff0000' });

    expect(result).toEqual({ drawn: 1, fallback: 0 });
    expect(add).toHaveBeenCalledTimes(1);
    expect(add.mock.calls[0]![0]).toBe('pdf-note:note-1');
    expect(add.mock.calls[0]![1]).toBe(range);
    expect(add.mock.calls[0]![3]).toEqual({ color: '#ff0000' });
    expect(doc.querySelector(`.${PDF_RECT_HIGHLIGHT_LAYER_CLASS}`)).toBeNull();
  });

  it('falls back to normalized rects when the CFI no longer resolves', () => {
    const doc = createPdfDoc();
    const view = {
      resolveCFI: () => {
        throw new Error('stale cfi');
      },
      renderer: { getContents: () => [{ index: 0, doc, overlayer: undefined }] },
    };
    const note = createNote({
      pdfRects: [
        { x: 0.1, y: 0.1, width: 0.2, height: 0.05 },
        { x: 0.1, y: 0.2, width: 0.2, height: 0.05 },
      ],
    });

    const result = addPdfBookNoteHighlights(view, [note]);

    expect(result).toEqual({ drawn: 0, fallback: 2 });
    const layer = doc.querySelector<HTMLElement>(`.${PDF_RECT_HIGHLIGHT_LAYER_CLASS}`);
    expect(layer).not.toBeNull();
    expect(layer!.children).toHaveLength(2);
  });

  it('uses the page number to find the fallback page when the cfi is empty', () => {
    const doc = createPdfDoc();
    const view = {
      resolveCFI: vi.fn(),
      renderer: { getContents: () => [{ index: 0, doc }] },
    };
    const result = addPdfBookNoteHighlights(view, [createNote({ cfi: '' })]);

    expect(view.resolveCFI).not.toHaveBeenCalled();
    expect(result).toEqual({ drawn: 0, fallback: 1 });
  });

  it('skips notes with neither a cfi nor rects', () => {
    const doc = createPdfDoc();
    const view = {
      resolveCFI: vi.fn(),
      renderer: { getContents: () => [{ index: 0, doc }] },
    };
    expect(addPdfBookNoteHighlights(view, [createNote({ cfi: '', pdfRects: [] })])).toEqual({
      drawn: 0,
      fallback: 0,
    });
  });
});
