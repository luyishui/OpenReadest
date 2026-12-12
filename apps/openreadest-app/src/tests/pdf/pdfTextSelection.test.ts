import { describe, expect, it } from 'vitest';
import {
  PdfSelectionSegment,
  arePdfSelectionSegmentsAdjacent,
  createPdfBookNotes,
  createPdfSelectionSegmentFromRange,
  createRangeFromTextLayerOffsets,
  findPdfSelectionSegment,
  getPdfRangeText,
  getPdfSelectionKey,
  getPdfTextLayerLength,
  getPdfTextLayerText,
  getPdfTextLayerTextNodes,
  getRangeTextLayerOffsets,
  getTextLayerOffset,
  mergePdfSelectionSegments,
  normalizePdfHighlightRects,
  replacePdfSelectionPage,
} from '@/app/reader/utils/pdfTextSelection';

const createPdfDoc = (inner: string): Document => {
  const doc = document.implementation.createHTMLDocument('pdf-page');
  doc.body.innerHTML = `<div class="textLayer">${inner}</div>`;
  return doc;
};

const textNode = (doc: Document, text: string): Text => {
  const nodes = getPdfTextLayerTextNodes(doc);
  const node = nodes.find((item) => item.nodeValue === text);
  if (!node) throw new Error(`missing text node: ${text}`);
  return node;
};

const segment = (
  index: number,
  text: string,
  overrides: Partial<PdfSelectionSegment> = {},
): PdfSelectionSegment => ({
  index,
  pageNumber: index + 1,
  text,
  rawText: text,
  startOffset: overrides.startOffset ?? 0,
  endOffset: overrides.endOffset ?? text.length,
  rects: overrides.rects ?? [],
  cfi: overrides.cfi ?? `epubcfi(/6/${(index + 1) * 2}!/4/2)`,
  ...overrides,
});

describe('pdfTextSelection text layer offsets', () => {
  const html =
    '<span>Hello</span><span> </span><span>world</span><br>' +
    '<span>inter-</span><br><span>esting</span>';
  const doc = createPdfDoc(html);

  it('collects text nodes in order, ignoring br elements', () => {
    const nodes = getPdfTextLayerTextNodes(doc);
    expect(nodes.map((node) => node.nodeValue)).toEqual([
      'Hello',
      ' ',
      'world',
      'inter-',
      'esting',
    ]);
    expect(getPdfTextLayerLength(doc)).toBe(23);
    expect(getPdfTextLayerText(doc)).toBe('Hello worldinter-esting');
  });

  it('maps text boundaries to character offsets', () => {
    expect(getTextLayerOffset(doc, textNode(doc, 'Hello'), 0)).toBe(0);
    expect(getTextLayerOffset(doc, textNode(doc, 'Hello'), 99)).toBe(5);
    expect(getTextLayerOffset(doc, textNode(doc, 'world'), 0)).toBe(6);
    expect(getTextLayerOffset(doc, textNode(doc, 'inter-'), 6)).toBe(17);
    expect(getTextLayerOffset(doc, doc.body, 0)).toBeNull();
  });

  it('maps an element boundary by counting preceding text', () => {
    const spans = doc.querySelectorAll('span');
    expect(getTextLayerOffset(doc, spans[2]!, 0)).toBe(6);
  });

  it('rebuilds ranges from character offsets', () => {
    const range = createRangeFromTextLayerOffsets(doc, 0, 11);
    expect(range).not.toBeNull();
    expect(range!.toString()).toBe('Hello world');
    expect(getRangeTextLayerOffsets(doc, range!)).toEqual({ start: 0, end: 11 });

    const clamped = createRangeFromTextLayerOffsets(doc, -5, 999);
    expect(clamped!.toString()).toBe('Hello worldinter-esting');
    expect(createRangeFromTextLayerOffsets(doc, 5, 5)).toBeNull();
    expect(createRangeFromTextLayerOffsets(doc, -10, -1)).toBeNull();
  });

  it('inserts newlines for br elements when extracting range text', () => {
    const range = doc.createRange();
    range.setStart(textNode(doc, 'Hello'), 0);
    range.setEnd(textNode(doc, 'esting'), 6);
    expect(getPdfRangeText(doc, range)).toBe('Hello world\ninter-\nesting');
  });
});

describe('pdfTextSelection segment creation', () => {
  it('cleans hyphenation and normalizes highlight rects', () => {
    const doc = createPdfDoc('<span>inter-</span><br><span>esting</span>');
    const range = doc.createRange();
    range.setStart(textNode(doc, 'inter-'), 0);
    range.setEnd(textNode(doc, 'esting'), 6);
    Object.defineProperty(range, 'getClientRects', {
      value: () => [{ left: 10, top: 20, width: 100, height: 10 }],
    });

    const result = createPdfSelectionSegmentFromRange({
      doc,
      index: 3,
      range,
      cfi: 'epubcfi(/6/8!/4/2)',
      pageWidth: 200,
      pageHeight: 100,
    });

    expect(result).toEqual({
      index: 3,
      pageNumber: 4,
      text: 'interesting',
      rawText: 'inter-\nesting',
      startOffset: 0,
      endOffset: 12,
      rects: [{ x: 0.05, y: 0.2, width: 0.5, height: 0.1 }],
      cfi: 'epubcfi(/6/8!/4/2)',
    });
  });

  it('returns null when the range has no selectable text', () => {
    const doc = createPdfDoc('<span> </span>');
    const range = doc.createRange();
    range.selectNodeContents(doc.querySelector('.textLayer')!);
    expect(
      createPdfSelectionSegmentFromRange({
        doc,
        index: 0,
        range,
        cfi: '',
        pageWidth: 100,
        pageHeight: 100,
      }),
    ).toBeNull();
  });
});

describe('pdfTextSelection merging', () => {
  it('orders pages and rejoins the text across a page boundary', () => {
    const selection = mergePdfSelectionSegments([
      segment(1, 'sentence.', { cfi: 'page-2' }),
      segment(0, 'This is a', { cfi: 'page-1' }),
    ]);

    expect(selection).not.toBeNull();
    expect(selection!.segments.map((item) => item.index)).toEqual([0, 1]);
    expect(selection!.text).toBe('This is a sentence.');
    expect(selection!.pageNumber).toBe(1);
    expect(selection!.cfi).toBe('page-1');
  });

  it('joins CJK pages without a space', () => {
    const selection = mergePdfSelectionSegments([segment(0, '这是第一页'), segment(1, '第二页。')]);
    expect(selection!.text).toBe('这是第一页第二页。');
  });

  it('inserts a paragraph break across a skipped page', () => {
    const selection = mergePdfSelectionSegments([segment(0, 'First.'), segment(2, 'Third.')]);
    expect(selection!.text).toBe('First.\n\nThird.');
  });

  it('keeps the longest segment when a page appears twice', () => {
    const selection = mergePdfSelectionSegments([
      segment(0, 'short', { startOffset: 0, endOffset: 5 }),
      segment(0, 'longer text', { startOffset: 0, endOffset: 11 }),
    ]);
    expect(selection!.segments).toHaveLength(1);
    expect(selection!.text).toBe('longer text');
  });

  it('ignores empty segments', () => {
    expect(mergePdfSelectionSegments([segment(0, '  ')])).toBeNull();
    expect(mergePdfSelectionSegments([])).toBeNull();
  });

  it('reports adjacency only for consecutive pages', () => {
    expect(arePdfSelectionSegmentsAdjacent([segment(0, 'a'), segment(1, 'b')])).toBe(true);
    expect(arePdfSelectionSegmentsAdjacent([segment(0, 'a'), segment(2, 'b')])).toBe(false);
    expect(arePdfSelectionSegmentsAdjacent([])).toBe(false);
  });

  it('finds a page inside a multi-page selection', () => {
    const selection = mergePdfSelectionSegments([segment(0, 'a'), segment(1, 'b')])!;
    expect(findPdfSelectionSegment(selection, 1)?.text).toBe('b');
    expect(findPdfSelectionSegment(selection, 2)).toBeUndefined();
    expect(findPdfSelectionSegment(null, 0)).toBeUndefined();
  });

  it('builds a stable selection key', () => {
    const selection = mergePdfSelectionSegments([
      segment(0, 'a', { startOffset: 2, endOffset: 3 }),
      segment(1, 'b', { startOffset: 4, endOffset: 5 }),
    ])!;
    expect(getPdfSelectionKey(selection)).toBe('pdf:1:2-3|2:4-5');
  });

  it('replaces one page without disturbing the others', () => {
    const replaced = replacePdfSelectionPage(
      [segment(0, 'first'), segment(1, 'old second')],
      segment(1, 'new second'),
    );
    expect(replaced.map((item) => item.text)).toEqual(['first', 'new second']);

    const appended = replacePdfSelectionPage([segment(0, 'first')], segment(1, 'second'));
    expect(appended.map((item) => item.index)).toEqual([0, 1]);
  });
});

describe('pdfTextSelection BookNote mapping', () => {
  it('creates one note per page with page number and rects', () => {
    const selection = mergePdfSelectionSegments([
      segment(0, 'First page', {
        startOffset: 1,
        endOffset: 11,
        rects: [{ x: 0.1, y: 0.2, width: 0.3, height: 0.04 }],
        cfi: 'cfi-1',
      }),
      segment(1, 'Second page', {
        startOffset: 2,
        endOffset: 13,
        rects: [{ x: 0.2, y: 0.3, width: 0.4, height: 0.05 }],
        cfi: 'cfi-2',
      }),
    ])!;

    const notes = createPdfBookNotes(selection, {
      style: 'highlight',
      color: 'yellow',
      note: 'remember this',
      bookHash: 'book-hash',
      now: 1234,
    });

    expect(notes).toHaveLength(2);
    expect(notes[0]).toMatchObject({
      id: 'pdf-1-1-11',
      type: 'annotation',
      cfi: 'cfi-1',
      text: 'First page',
      style: 'highlight',
      color: 'yellow',
      note: 'remember this',
      pageNumber: 1,
      pdfRects: [{ x: 0.1, y: 0.2, width: 0.3, height: 0.04 }],
      bookHash: 'book-hash',
      createdAt: 1234,
      updatedAt: 1234,
    });
    expect(notes[1]).toMatchObject({
      id: 'pdf-2-2-13',
      cfi: 'cfi-2',
      pageNumber: 2,
      text: 'Second page',
    });
  });

  it('allows callers to provide stable ids', () => {
    const selection = mergePdfSelectionSegments([segment(0, 'text')])!;
    const notes = createPdfBookNotes(selection, {
      idFactory: (item) => `note-${item.pageNumber}`,
    });
    expect(notes[0]!.id).toBe('note-1');
  });
});

describe('pdfTextSelection rect normalization', () => {
  it('clamps rects to the page and filters degenerate boxes', () => {
    const rects = normalizePdfHighlightRects(
      [
        { left: -10, top: -10, width: 50, height: 20 },
        { left: 190, top: 90, width: 30, height: 30 },
        { left: 10, top: 10, width: 0.1, height: 0.1 },
      ],
      200,
      100,
    );
    expect(rects).toEqual([
      { x: 0, y: 0, width: 0.2, height: 0.1 },
      { x: 0.95, y: 0.9, width: 0.05, height: 0.1 },
    ]);
  });

  it('sorts by row then column', () => {
    expect(
      normalizePdfHighlightRects(
        [
          { left: 50, top: 50, width: 10, height: 10 },
          { left: 10, top: 10, width: 10, height: 10 },
          { left: 30, top: 10, width: 10, height: 10 },
        ],
        100,
        100,
      ).map((rect) => [rect.x, rect.y]),
    ).toEqual([
      [0.1, 0.1],
      [0.3, 0.1],
      [0.5, 0.5],
    ]);
  });

  it('returns an empty list for an unknown page size', () => {
    expect(normalizePdfHighlightRects([{ left: 0, top: 0, width: 10, height: 10 }], 0, 0)).toEqual(
      [],
    );
  });
});
