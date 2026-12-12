import { BookNote, HighlightColor, HighlightStyle, PdfHighlightRect } from '@/types/book';
import { cleanPdfText, joinPdfPageTexts } from './pdfText';

/**
 * PDF selection anchors.
 *
 * A PDF page is its own document (one iframe/section per page), so the generic
 * foliate-js CFI for a range is only meaningful inside that page. For a stable
 * highlight we additionally keep:
 * - the 1-based page number / foliate section index;
 * - the character offsets into the pdf.js `.textLayer` (so the range can be
 *   rebuilt after the text layer is re-created);
 * - normalized page rectangles (so a rect fallback is possible even if the text
 *   layer changes).
 *
 * Keeping these as pure functions makes the cross-page merge and the BookNote
 * mapping testable without a browser or pdf.js.
 */

export const PDF_TEXT_LAYER_SELECTOR = '.textLayer';

const SHOW_ELEMENT = 1;
const SHOW_TEXT = 4;
const FILTER_ACCEPT = 1;
const FILTER_REJECT = 2;
const FILTER_SKIP = 3;

export interface PdfSelectionSegment {
  /** foliate-js section index (0-based). */
  index: number;
  /** 1-based page number stored in BookNote.pageNumber. */
  pageNumber: number;
  /** Cleaned text (line breaks joined, hyphenation repaired). */
  text: string;
  /** Raw text of the range, with `<br>` preserved as newlines. */
  rawText: string;
  startOffset: number;
  endOffset: number;
  /** Page-normalized (0..1) rects for scale-independent redraw. */
  rects: PdfHighlightRect[];
  cfi: string;
}

export interface PdfTextSelection {
  text: string;
  segments: PdfSelectionSegment[];
  primary: PdfSelectionSegment;
  cfi: string;
  index: number;
  pageNumber: number;
}

export interface PdfRectLike {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface PdfBookNoteOptions {
  idFactory?: (segment: PdfSelectionSegment, selection: PdfTextSelection) => string;
  style?: HighlightStyle;
  color?: HighlightColor;
  note?: string;
  bookHash?: string;
  metaHash?: string;
  now?: number;
}

const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value));

const round = (value: number): number => Math.round(value * 100000) / 100000;

export const getPdfTextLayer = (doc: Document): HTMLElement | null =>
  doc.querySelector<HTMLElement>(PDF_TEXT_LAYER_SELECTOR);

const isIgnoredTextNode = (node: Text): boolean => {
  const parent = node.parentElement;
  if (!parent) return true;
  if (parent.closest('.endOfContent')) return true;
  if (parent.closest('[role="img"]')) return true;
  const tag = parent.tagName;
  return tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEXTAREA';
};

/**
 * All text nodes inside the pdf.js text layer, in selection order. The
 * `.endOfContent` sentinel and `role="img"` placeholders are excluded because
 * they are not part of the selectable text.
 */
export const getPdfTextLayerTextNodes = (doc: Document): Text[] => {
  const layer = getPdfTextLayer(doc);
  if (!layer) return [];
  const nodes: Text[] = [];
  const walker = doc.createTreeWalker(layer, SHOW_TEXT, {
    acceptNode: (node) =>
      node.nodeType === 3 && !isIgnoredTextNode(node as Text) ? FILTER_ACCEPT : FILTER_REJECT,
  });
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.nodeType === 3) nodes.push(node as Text);
  }
  return nodes;
};

/** Raw text of the whole page, without synthetic line breaks. */
export const getPdfTextLayerText = (doc: Document): string =>
  getPdfTextLayerTextNodes(doc)
    .map((node) => node.nodeValue ?? '')
    .join('');

export const getPdfTextLayerLength = (doc: Document): number =>
  getPdfTextLayerTextNodes(doc).reduce((sum, node) => sum + (node.nodeValue?.length ?? 0), 0);

/**
 * Offset of a DOM boundary into the concatenated text-layer text. Supports both
 * text-node boundaries and element boundaries (e.g. a selection ending on a
 * span element after a drag).
 */
export const getTextLayerOffset = (
  doc: Document,
  container: Node,
  offset: number,
): number | null => {
  const layer = getPdfTextLayer(doc);
  if (!layer || !layer.contains(container)) return null;

  if (container.nodeType === 3) {
    const textNode = container as Text;
    let cursor = 0;
    for (const node of getPdfTextLayerTextNodes(doc)) {
      if (node === textNode) {
        return cursor + clamp(offset, 0, node.nodeValue?.length ?? 0);
      }
      cursor += node.nodeValue?.length ?? 0;
    }
    return null;
  }

  // Element boundary: count the text nodes before the boundary. `cloneContents`
  // drops the `<br>` elements (we only walk text nodes), which matches the
  // offsets used by `createRangeFromTextLayerOffsets`.
  const prefix = doc.createRange();
  try {
    prefix.setStart(layer, 0);
    prefix.setEnd(container, offset);
  } catch {
    return null;
  }
  const fragment = prefix.cloneContents();
  let total = 0;
  const walker = doc.createTreeWalker(fragment, SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    total += node.nodeValue?.length ?? 0;
  }
  return total;
};

export interface TextLayerOffsetRange {
  start: number;
  end: number;
}

export const getRangeTextLayerOffsets = (
  doc: Document,
  range: Range,
): TextLayerOffsetRange | null => {
  const start = getTextLayerOffset(doc, range.startContainer, range.startOffset);
  const end = getTextLayerOffset(doc, range.endContainer, range.endOffset);
  if (start == null || end == null) return null;
  return start <= end ? { start, end } : { start: end, end: start };
};

/**
 * Rebuild a DOM range from character offsets into the text layer. Returns null
 * when the requested range is empty or outside the layer.
 */
export const createRangeFromTextLayerOffsets = (
  doc: Document,
  start: number,
  end: number,
): Range | null => {
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  const nodes = getPdfTextLayerTextNodes(doc);
  const total = nodes.reduce((sum, node) => sum + (node.nodeValue?.length ?? 0), 0);
  if (total === 0) return null;

  const from = clamp(Math.min(start, end), 0, total);
  const to = clamp(Math.max(start, end), 0, total);
  if (from === to) return null;

  let startNode: Text | null = null;
  let startOffset = 0;
  let endNode: Text | null = null;
  let endOffset = 0;
  let cursor = 0;

  for (const node of nodes) {
    const length = node.nodeValue?.length ?? 0;
    const next = cursor + length;
    if (!startNode && from >= cursor && from <= next) {
      startNode = node;
      startOffset = from - cursor;
    }
    if (!endNode && to >= cursor && to <= next) {
      endNode = node;
      endOffset = to - cursor;
    }
    cursor = next;
  }

  if (!startNode || !endNode) return null;
  const range = doc.createRange();
  try {
    range.setStart(startNode, startOffset);
    range.setEnd(endNode, endOffset);
  } catch {
    return null;
  }
  return range.collapsed ? null : range;
};

/**
 * Text of a range inside the PDF text layer, inserting a newline for every
 * `<br>` so line-break cleanup has real boundaries to work with. Range.toString()
 * itself concatenates text nodes and drops `<br>`, which is why a naive copy
 * produces `endstart` instead of `end\nstart`.
 */
export const getPdfRangeText = (doc: Document, range: Range): string => {
  const fragment = range.cloneContents();
  let text = '';
  const walker = doc.createTreeWalker(fragment, SHOW_TEXT | SHOW_ELEMENT, {
    acceptNode: (node) => {
      if (node.nodeType === 3) {
        const parent = (node as Text).parentElement;
        if (
          parent?.closest('.endOfContent') ||
          parent?.closest('[role="img"]') ||
          parent?.closest('script, style')
        ) {
          return FILTER_REJECT;
        }
        return FILTER_ACCEPT;
      }
      if (node.nodeType === 1) {
        const element = node as Element;
        if (element.tagName === 'BR') return FILTER_ACCEPT;
        return element.tagName === 'SCRIPT' || element.tagName === 'STYLE'
          ? FILTER_REJECT
          : FILTER_SKIP;
      }
      return FILTER_SKIP;
    },
  });
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.nodeType === 3) text += node.nodeValue ?? '';
    else if (node.nodeType === 1 && (node as Element).tagName === 'BR') text += '\n';
  }
  return text;
};

/**
 * Normalize client rects to page-relative 0..1 coordinates. Using fractions
 * instead of pixels keeps a stored highlight aligned after any zoom, DPR or
 * viewport change.
 */
export const normalizePdfHighlightRects = (
  rects: readonly PdfRectLike[],
  pageWidth: number,
  pageHeight: number,
): PdfHighlightRect[] => {
  if (!(pageWidth > 0) || !(pageHeight > 0)) return [];
  const result: PdfHighlightRect[] = [];
  for (const rect of rects) {
    const left = clamp(rect.left, 0, pageWidth);
    const top = clamp(rect.top, 0, pageHeight);
    const right = clamp(rect.left + rect.width, 0, pageWidth);
    const bottom = clamp(rect.top + rect.height, 0, pageHeight);
    const width = right - left;
    const height = bottom - top;
    if (width < 0.5 || height < 0.5) continue;
    result.push({
      x: round(left / pageWidth),
      y: round(top / pageHeight),
      width: round(width / pageWidth),
      height: round(height / pageHeight),
    });
  }
  return result.sort((a, b) => a.y - b.y || a.x - b.x);
};

export const getPdfRangeClientRects = (range: Range): DOMRect[] => {
  if (typeof range.getClientRects !== 'function') return [];
  return Array.from(range.getClientRects());
};

export const getPdfPageSize = (doc: Document): { width: number; height: number } => {
  const layer = getPdfTextLayer(doc);
  const width = Math.max(doc.documentElement?.clientWidth ?? 0, layer?.clientWidth ?? 0);
  const height = Math.max(doc.documentElement?.clientHeight ?? 0, layer?.clientHeight ?? 0);
  return { width, height };
};

export interface CreatePdfSelectionSegmentOptions {
  doc: Document;
  index: number;
  range: Range;
  cfi: string;
  pageWidth?: number;
  pageHeight?: number;
}

/** Build one page's contribution to a (possibly multi-page) PDF selection. */
export const createPdfSelectionSegmentFromRange = ({
  doc,
  index,
  range,
  cfi,
  pageWidth,
  pageHeight,
}: CreatePdfSelectionSegmentOptions): PdfSelectionSegment | null => {
  const offsets = getRangeTextLayerOffsets(doc, range);
  if (!offsets) return null;
  const rawText = getPdfRangeText(doc, range);
  const text = cleanPdfText(rawText);
  if (!text.trim()) return null;

  const size =
    pageWidth && pageHeight ? { width: pageWidth, height: pageHeight } : getPdfPageSize(doc);
  const rects = normalizePdfHighlightRects(getPdfRangeClientRects(range), size.width, size.height);

  return {
    index,
    pageNumber: index + 1,
    text,
    rawText,
    startOffset: offsets.start,
    endOffset: offsets.end,
    rects,
    cfi,
  };
};

export interface MergePdfSelectionOptions {
  dehyphenate?: boolean;
  mergeCjk?: boolean;
}

/**
 * Merge page segments into one logical selection. Segments are ordered by page;
 * a duplicate page keeps the longest selection. Adjacent pages are joined like
 * a soft line break; a page gap becomes a paragraph break.
 */
export const mergePdfSelectionSegments = (
  segments: readonly PdfSelectionSegment[],
  options: MergePdfSelectionOptions = {},
): PdfTextSelection | null => {
  const byIndex = new Map<number, PdfSelectionSegment>();
  for (const segment of segments) {
    if (!segment || !segment.text.trim()) continue;
    const existing = byIndex.get(segment.index);
    if (!existing) {
      byIndex.set(segment.index, segment);
      continue;
    }
    const existingLength = existing.endOffset - existing.startOffset;
    const segmentLength = segment.endOffset - segment.startOffset;
    if (segmentLength >= existingLength) byIndex.set(segment.index, segment);
  }

  const ordered = Array.from(byIndex.values()).sort((a, b) => a.index - b.index);
  if (ordered.length === 0) return null;

  let text = ordered[0]!.text;
  for (let i = 1; i < ordered.length; i++) {
    const previous = ordered[i - 1]!;
    const current = ordered[i]!;
    if (current.index > previous.index + 1) {
      text = `${text.replace(/\n+$/, '')}\n\n${current.text}`;
    } else {
      text = joinPdfPageTexts([text, current.text], options);
    }
  }

  const primary = ordered[0]!;
  return {
    text,
    segments: ordered,
    primary,
    cfi: primary.cfi,
    index: primary.index,
    pageNumber: primary.pageNumber,
  };
};

/** Stable identity for a selection, independent of how it was dragged. */
export const getPdfSelectionKey = (selection: PdfTextSelection): string =>
  `pdf:${selection.segments
    .map((segment) => `${segment.pageNumber}:${segment.startOffset}-${segment.endOffset}`)
    .join('|')}`;

export const findPdfSelectionSegment = (
  selection: PdfTextSelection | null,
  index: number,
): PdfSelectionSegment | undefined =>
  selection?.segments.find((segment) => segment.index === index);

/**
 * Replace the contribution of one page (or append it) without disturbing the
 * other pages. Used when a cross-page selection is extended or re-dragged.
 */
export const replacePdfSelectionPage = (
  segments: readonly PdfSelectionSegment[],
  segment: PdfSelectionSegment,
): PdfSelectionSegment[] => {
  const next = segments.filter((item) => item.index !== segment.index);
  next.push(segment);
  return next;
};

/**
 * Map a selection to the existing BookNote model. A multi-page selection
 * produces one note per page; each note carries its page number and normalized
 * rects, while `selection.text` remains the joined text for copy/translation.
 */
export const createPdfBookNotes = (
  selection: PdfTextSelection,
  options: PdfBookNoteOptions = {},
): BookNote[] => {
  const now = options.now ?? Date.now();
  return selection.segments.map((segment) => {
    const id =
      options.idFactory?.(segment, selection) ??
      `pdf-${segment.pageNumber}-${segment.startOffset}-${segment.endOffset}`;
    return {
      id,
      type: 'annotation',
      cfi: segment.cfi,
      text: segment.text,
      style: options.style,
      color: options.color,
      note: options.note ?? '',
      pageNumber: segment.pageNumber,
      pdfRects: segment.rects,
      bookHash: options.bookHash,
      metaHash: options.metaHash,
      createdAt: now,
      updatedAt: now,
    };
  });
};

/** Whether every page in the selection is directly adjacent to the next. */
export const arePdfSelectionSegmentsAdjacent = (
  segments: readonly PdfSelectionSegment[],
): boolean => {
  for (let i = 1; i < segments.length; i++) {
    if (segments[i]!.index !== segments[i - 1]!.index + 1) return false;
  }
  return segments.length > 0;
};
