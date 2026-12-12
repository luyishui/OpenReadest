import { Overlayer } from 'foliate-js/overlayer.js';
import { BookNote, PdfHighlightRect } from '@/types/book';

/**
 * Durable PDF highlight rendering helpers.
 *
 * A PDF highlight is persisted as a CFI plus page-normalized rects. The CFI can
 * be resolved back into a text-layer Range (the primary path, drawn through the
 * foliate Overlayer). If the text layer changed and the CFI no longer resolves,
 * the normalized rects are drawn into a scale-independent absolutely positioned
 * layer, so the highlight survives reopen/zoom even without the original text
 * nodes.
 */

export const PDF_RECT_HIGHLIGHT_LAYER_CLASS = 'pdf-rect-highlight-layer';
/** Transient selection fallbacks must not touch persisted-note rect layers. */
export const PDF_SELECTION_RECT_HIGHLIGHT_LAYER_CLASS = 'pdf-selection-rect-highlight-layer';

export interface PdfRectHighlightNote {
  id?: string;
  pdfRects?: PdfHighlightRect[] | undefined;
}

export interface PdfHighlightOverlayer {
  add: (
    key: string,
    range: Range,
    draw: typeof Overlayer.highlight,
    options?: { color?: string },
  ) => void;
  remove: (key: string) => void;
}

export interface PdfHighlightContent {
  index?: number;
  doc?: Document;
  overlayer?: unknown;
}

export interface PdfHighlightView {
  resolveCFI: (cfi: string) => {
    index: number;
    anchor: (doc: Document) => Range | null;
  };
  renderer: {
    getContents: () => PdfHighlightContent[];
  };
}

export interface PdfHighlightOptions {
  color?: string;
  /**
   * Layer class to draw into. Persisted notes keep the default class; the live
   * selection uses `PDF_SELECTION_RECT_HIGHLIGHT_LAYER_CLASS` so its redraw/
   * clear cannot erase restored note rects.
   */
  layerClass?: string;
}

export interface PdfHighlightDrawResult {
  /** Highlights drawn through the text-layer Overlayer. */
  drawn: number;
  /** Rects drawn from the geometry fallback (one per rect-bearing note). */
  fallback: number;
}

export const ensurePdfRectHighlightLayer = (
  doc: Document,
  layerClass: string = PDF_RECT_HIGHLIGHT_LAYER_CLASS,
): HTMLElement => {
  const existing = doc.querySelector<HTMLElement>(`.${layerClass}`);
  if (existing) return existing;
  const layer = doc.createElement('div');
  layer.className = layerClass;
  Object.assign(layer.style, {
    position: 'absolute',
    inset: '0',
    pointerEvents: 'none',
    zIndex: '0',
  });
  const textLayer = doc.querySelector('.textLayer');
  if (textLayer?.parentNode) textLayer.parentNode.insertBefore(layer, textLayer);
  else doc.body?.appendChild(layer);
  return layer;
};

/**
 * Draw one or more notes from their normalized page rects. Replaces the layer's
 * previous contents so a redraw cannot stack duplicates. Returns the number of
 * rectangles drawn.
 */
export const renderPdfRectHighlights = (
  doc: Document,
  notes: readonly PdfRectHighlightNote[],
  options: PdfHighlightOptions = {},
): number => {
  const layerClass = options.layerClass ?? PDF_RECT_HIGHLIGHT_LAYER_CLASS;
  const layer = ensurePdfRectHighlightLayer(doc, layerClass);
  layer.replaceChildren();
  const color = options.color ?? '#ffd400';
  let count = 0;
  for (const note of notes) {
    for (const rect of note.pdfRects ?? []) {
      const element = doc.createElement('div');
      if (note.id) element.dataset['pdfNoteId'] = note.id;
      Object.assign(element.style, {
        position: 'absolute',
        left: `${rect.x * 100}%`,
        top: `${rect.y * 100}%`,
        width: `${rect.width * 100}%`,
        height: `${rect.height * 100}%`,
        backgroundColor: color,
        opacity: '0.35',
        borderRadius: '2px',
        pointerEvents: 'none',
      });
      layer.appendChild(element);
      count++;
    }
  }
  if (count === 0) layer.remove();
  return count;
};

/** Remove PDF rect highlight layers from a page. Defaults to persisted notes. */
export const clearPdfRectHighlights = (
  doc: Document,
  layerClass: string = PDF_RECT_HIGHLIGHT_LAYER_CLASS,
): number => {
  const layers = doc.querySelectorAll<HTMLElement>(`.${layerClass}`);
  layers.forEach((layer) => layer.remove());
  return layers.length;
};

/**
 * Re-add persisted PDF notes to a view. Tries the durable CFI first; any note
 * whose CFI cannot be resolved (or whose page has no overlayer) falls back to
 * its normalized rects. Intended for the Wave 3 assembly of FoliateViewer.
 */
export const addPdfBookNoteHighlights = (
  view: PdfHighlightView,
  notes: readonly BookNote[],
  options: PdfHighlightOptions = {},
): PdfHighlightDrawResult => {
  const contents = view.renderer.getContents();
  const fallbackByDoc = new Map<Document, BookNote[]>();
  const color = options.color ?? '#ffd400';
  let drawn = 0;

  for (const note of notes) {
    let content = note.pageNumber
      ? contents.find((item) => item.index === note.pageNumber! - 1)
      : undefined;
    let range: Range | null = null;
    if (note.cfi) {
      try {
        const resolved = view.resolveCFI(note.cfi);
        content = contents.find((item) => item.index === resolved.index) ?? content;
        if (content?.doc) {
          range = resolved.anchor(content.doc) ?? null;
        }
      } catch {
        range = null;
      }
    }

    const overlayer = content?.overlayer as PdfHighlightOverlayer | undefined;
    if (range && overlayer) {
      overlayer.add(`pdf-note:${note.id}`, range, Overlayer.highlight, { color });
      drawn++;
    } else if (note.pdfRects?.length && content?.doc) {
      const list = fallbackByDoc.get(content.doc) ?? [];
      list.push(note);
      fallbackByDoc.set(content.doc, list);
    }
  }

  let fallback = 0;
  for (const [doc, docNotes] of fallbackByDoc) {
    fallback += renderPdfRectHighlights(doc, docNotes, options);
  }
  return { drawn, fallback };
};
