import { useCallback, useRef, useState } from 'react';
import { Overlayer } from 'foliate-js/overlayer.js';
import { useReaderStore } from '@/store/readerStore';
import { BookNote } from '@/types/book';
import {
  PdfBookNoteOptions,
  PdfSelectionSegment,
  PdfTextSelection,
  createPdfBookNotes,
  createPdfSelectionSegmentFromRange,
  createRangeFromTextLayerOffsets,
  getPdfSelectionKey,
  getPdfTextLayerLength,
  getRangeTextLayerOffsets,
  getTextLayerOffset,
  mergePdfSelectionSegments,
  replacePdfSelectionPage,
} from '../utils/pdfTextSelection';
import {
  addPdfBookNoteHighlights,
  PdfHighlightOptions,
  PdfHighlightView,
  PDF_SELECTION_RECT_HIGHLIGHT_LAYER_CLASS,
  clearPdfRectHighlights,
  renderPdfRectHighlights,
} from '../utils/pdfTextHighlight';

/**
 * Minimal shape of the foliate-js Overlayer used by the PDF selection hook.
 * Keeping it local avoids importing the private DOM-heavy implementation into
 * components that only need to draw a highlight.
 */
interface PdfOverlayer {
  add: (
    key: string,
    range: Range | ((doc: Document) => Range),
    draw: typeof Overlayer.highlight,
    options?: { color?: string },
  ) => void;
  remove: (key: string) => void;
}

export interface PdfSelectionCapture {
  index: number;
  doc: Document;
  /** Optional range; defaults to the document's current selection. */
  range?: Range;
}

export interface PdfSelectionExtension extends PdfSelectionCapture {
  /** Page-local point used to place the caret when extending across pages. */
  point?: { x: number; y: number };
}

export interface PdfSelectionHighlightOptions {
  color?: string;
}

type CaretDocument = Document & {
  caretRangeFromPoint?: (x: number, y: number) => Range | null;
  caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
};

const getNativeRange = (doc: Document): Range | null => {
  const selection = doc.getSelection?.();
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return null;
  return selection.getRangeAt(0);
};

const getCaretOffset = (doc: Document, point: { x: number; y: number }): number | null => {
  const caretDoc = doc as CaretDocument;
  const caretRange = caretDoc.caretRangeFromPoint?.(point.x, point.y);
  if (caretRange) {
    const offsets = getRangeTextLayerOffsets(doc, caretRange);
    if (offsets) return offsets.start;
  }
  const caretPosition = caretDoc.caretPositionFromPoint?.(point.x, point.y);
  if (caretPosition?.offsetNode) {
    return getTextLayerOffset(doc, caretPosition.offsetNode, caretPosition.offset);
  }
  return null;
};

/**
 * PDF-specific selection controller.
 *
 * Native browser selection cannot span iframes, and every PDF page is its own
 * iframe. `extendSelection` therefore implements the cross-page part
 * explicitly: the first selection establishes an anchor, then the caller can
 * extend to another loaded page (typically on Shift+click) and the segments are
 * merged into one logical selection with page-ordered text.
 *
 * The hook is deliberately integration-agnostic: Annotator.tsx / FoViewer are
 * Wave 3 assembly points, so this module exports a clean API and never edits
 * those hot files.
 */
export const usePdfSelection = (bookKey: string) => {
  const { getView } = useReaderStore();
  const [selection, setSelection] = useState<PdfTextSelection | null>(null);
  const selectionRef = useRef<PdfTextSelection | null>(null);
  const highlightKeysRef = useRef<Set<string>>(new Set());
  const rectHighlightDocsRef = useRef<Set<Document>>(new Set());

  const commitSelection = useCallback((next: PdfTextSelection | null) => {
    selectionRef.current = next;
    setSelection(next);
    return next;
  }, []);

  const getLoadedContents = useCallback(() => {
    const view = getView(bookKey);
    return view?.renderer?.getContents?.() ?? [];
  }, [bookKey, getView]);

  const buildSegment = useCallback(
    (index: number, doc: Document, range: Range): PdfSelectionSegment | null => {
      const view = getView(bookKey);
      const cfi = view?.getCFI(index, range) ?? '';
      return createPdfSelectionSegmentFromRange({ doc, index, range, cfi });
    },
    [bookKey, getView],
  );

  const buildPageSegment = useCallback(
    (index: number, doc: Document, start: number, end: number): PdfSelectionSegment | null => {
      const range = createRangeFromTextLayerOffsets(doc, start, end);
      return range ? buildSegment(index, doc, range) : null;
    },
    [buildSegment],
  );

  const captureSelection = useCallback(
    ({ index, doc, range }: PdfSelectionCapture): PdfTextSelection | null => {
      const target = range ?? getNativeRange(doc);
      if (!target) return null;
      const segment = buildSegment(index, doc, target);
      if (!segment) return null;
      return commitSelection(mergePdfSelectionSegments([segment]));
    },
    [buildSegment, commitSelection],
  );

  const extendSelection = useCallback(
    ({ index, doc, range, point }: PdfSelectionExtension): PdfTextSelection | null => {
      const current = selectionRef.current;
      if (!current) return captureSelection({ index, doc, range });

      const firstIndex = current.segments[0]?.index ?? index;
      const lastIndex = current.segments[current.segments.length - 1]?.index ?? index;
      const segments: PdfSelectionSegment[] = [...current.segments];
      const targetRange = range ?? getNativeRange(doc);

      let segment: PdfSelectionSegment | null = null;
      if (targetRange) {
        segment = buildSegment(index, doc, targetRange);
      } else if (index >= firstIndex && index <= lastIndex) {
        // Extending within an already selected page: grow from the existing
        // segment towards the caret.
        const existing = current.segments.find((item) => item.index === index);
        const caret = point ? getCaretOffset(doc, point) : null;
        if (existing && caret != null) {
          segment =
            caret >= existing.startOffset
              ? buildPageSegment(index, doc, existing.startOffset, caret)
              : buildPageSegment(index, doc, caret, existing.endOffset);
        }
      } else if (index > lastIndex) {
        // Extend the anchor page through its remaining text before moving on;
        // a local selection on the last page must not drop its unselected tail.
        const lastSegment = current.segments[current.segments.length - 1];
        const lastContent = lastSegment
          ? getLoadedContents().find((item) => item.index === lastSegment.index)
          : undefined;
        if (lastSegment && lastContent?.doc) {
          const anchorEnd = getPdfTextLayerLength(lastContent.doc);
          if (anchorEnd > lastSegment.endOffset) {
            const anchor = buildPageSegment(
              lastSegment.index,
              lastContent.doc,
              lastSegment.startOffset,
              anchorEnd,
            );
            if (anchor) {
              const anchorIndex = segments.findIndex((item) => item.index === lastSegment.index);
              if (anchorIndex >= 0) segments[anchorIndex] = anchor;
              else segments.push(anchor);
            }
          }
        }
        // Forward selection: fill any skipped loaded pages completely, then
        // select the target page from its start to the caret.
        for (let page = lastIndex + 1; page < index; page++) {
          const content = getLoadedContents().find((item) => item.index === page);
          if (content?.doc) {
            const pageLength = getPdfTextLayerLength(content.doc);
            const full = buildPageSegment(page, content.doc, 0, pageLength);
            if (full) segments.push(full);
          }
        }
        const end = point ? (getCaretOffset(doc, point) ?? 0) : getPdfTextLayerLength(doc);
        const start = 0;
        if (end > start) segment = buildPageSegment(index, doc, start, end);
      } else {
        // Extend the anchor page back to its start before moving backwards.
        const firstSegment = current.segments[0];
        const firstContent = firstSegment
          ? getLoadedContents().find((item) => item.index === firstSegment.index)
          : undefined;
        if (firstSegment && firstContent?.doc && firstSegment.startOffset > 0) {
          const anchor = buildPageSegment(
            firstSegment.index,
            firstContent.doc,
            0,
            firstSegment.endOffset,
          );
          if (anchor) {
            const anchorIndex = segments.findIndex((item) => item.index === firstSegment.index);
            if (anchorIndex >= 0) segments[anchorIndex] = anchor;
            else segments.push(anchor);
          }
        }
        // Backward selection: fill skipped loaded pages, then select from the
        // caret to the end of the target page.
        for (let page = index + 1; page < firstIndex; page++) {
          const content = getLoadedContents().find((item) => item.index === page);
          if (content?.doc) {
            const pageLength = getPdfTextLayerLength(content.doc);
            const full = buildPageSegment(page, content.doc, 0, pageLength);
            if (full) segments.push(full);
          }
        }
        const end = getPdfTextLayerLength(doc);
        const start = point ? (getCaretOffset(doc, point) ?? end) : 0;
        if (end > start) segment = buildPageSegment(index, doc, start, end);
      }

      const hasSegmentChanges =
        segments.length !== current.segments.length ||
        segments.some((item, indexInList) => item !== current.segments[indexInList]);
      if (!segment) {
        // The target page may be empty or the caret may sit at its very start;
        // still commit any anchor/middle-page changes made above.
        return hasSegmentChanges ? commitSelection(mergePdfSelectionSegments(segments)) : current;
      }
      return commitSelection(mergePdfSelectionSegments(replacePdfSelectionPage(segments, segment)));
    },
    [buildPageSegment, buildSegment, captureSelection, commitSelection, getLoadedContents],
  );

  const clearSelectionHighlights = useCallback(
    (target?: PdfTextSelection | null) => {
      const view = getView(bookKey);
      if (!view) return;
      const contents = view.renderer.getContents();
      const keys = target
        ? new Set(
            target.segments.map((segment) => `${getPdfSelectionKey(target)}:${segment.index}`),
          )
        : new Set(highlightKeysRef.current);
      for (const key of keys) {
        for (const content of contents) {
          (content.overlayer as PdfOverlayer | undefined)?.remove(key);
        }
        highlightKeysRef.current.delete(key);
      }
      if (target) {
        for (const segment of target.segments) {
          const content = contents.find((item) => item.index === segment.index);
          if (content?.doc) {
            clearPdfRectHighlights(content.doc, PDF_SELECTION_RECT_HIGHLIGHT_LAYER_CLASS);
          }
        }
      } else {
        for (const doc of rectHighlightDocsRef.current) {
          clearPdfRectHighlights(doc, PDF_SELECTION_RECT_HIGHLIGHT_LAYER_CLASS);
        }
        rectHighlightDocsRef.current.clear();
      }
    },
    [bookKey, getView],
  );

  const clearSelection = useCallback(() => {
    clearSelectionHighlights();
    commitSelection(null);
  }, [clearSelectionHighlights, commitSelection]);

  const toBookNotes = useCallback((options: PdfBookNoteOptions = {}): BookNote[] => {
    const current = selectionRef.current;
    return current ? createPdfBookNotes(current, options) : [];
  }, []);

  const drawSelectionHighlights = useCallback(
    (options: PdfSelectionHighlightOptions = {}, target?: PdfTextSelection | null) => {
      const current = target ?? selectionRef.current;
      if (!current) return;
      const view = getView(bookKey);
      if (!view) return;
      clearSelectionHighlights();
      const color = options.color ?? '#ffd400';
      const selectionKey = getPdfSelectionKey(current);
      for (const segment of current.segments) {
        const content = view.renderer.getContents().find((item) => item.index === segment.index);
        if (!content?.doc) continue;
        const overlayer = content.overlayer as PdfOverlayer | undefined;
        const range = createRangeFromTextLayerOffsets(
          content.doc,
          segment.startOffset,
          segment.endOffset,
        );
        const key = `${selectionKey}:${segment.index}`;
        if (range && overlayer) {
          overlayer.add(key, range, Overlayer.highlight, { color });
          highlightKeysRef.current.add(key);
        } else if (segment.rects.length) {
          // The text layer changed under us; geometry still renders at any zoom.
          // Use the selection-only layer so persisted note rects stay intact.
          renderPdfRectHighlights(content.doc, [{ id: key, pdfRects: segment.rects }], {
            color,
            layerClass: PDF_SELECTION_RECT_HIGHLIGHT_LAYER_CLASS,
          });
          rectHighlightDocsRef.current.add(content.doc);
        }
      }
    },
    [bookKey, getView, clearSelectionHighlights],
  );

  const drawPdfNoteHighlights = useCallback(
    (notes: BookNote[], options: PdfHighlightOptions = {}) => {
      const view = getView(bookKey);
      if (!view) return { drawn: 0, fallback: 0 };
      return addPdfBookNoteHighlights(view as unknown as PdfHighlightView, notes, options);
    },
    [bookKey, getView],
  );

  return {
    selection,
    captureSelection,
    extendSelection,
    clearSelection,
    toBookNotes,
    drawSelectionHighlights,
    clearSelectionHighlights,
    drawPdfNoteHighlights,
  };
};
