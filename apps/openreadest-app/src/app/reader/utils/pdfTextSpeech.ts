import { cleanPdfText } from './pdfText';
import { getPdfRangeText, getPdfTextLayer, getPdfTextLayerTextNodes } from './pdfTextSelection';

/**
 * PDF speech/translation text stream helpers.
 *
 * The PDF text layer is line-oriented `<span>` grid, not prose. Translation and
 * TTS need the same cleaned continuous text as copy/annotations: repair
 * hyphenation, join hard-wrapped lines and keep paragraph blanks. Sentence
 * splitting uses `Intl.Segmenter` so locale-specific punctuation (CJK full
 * stops, English periods) is handled by the platform.
 */

export interface PdfSentence {
  text: string;
  startOffset: number;
  endOffset: number;
}

export const getPdfPageRawText = (doc: Document): string => {
  const layer = getPdfTextLayer(doc);
  if (!layer) return '';
  const range = doc.createRange();
  range.selectNodeContents(layer);
  return getPdfRangeText(doc, range);
};

/** Continuous, cleaned text of one PDF page, suitable for translation/TTS. */
export const getPdfPageReadableText = (doc: Document): string =>
  cleanPdfText(getPdfPageRawText(doc));

export const hasPdfSelectableText = (doc: Document): boolean =>
  getPdfTextLayerTextNodes(doc).some((node) => /[^\s]/.test(node.nodeValue ?? ''));

export const splitPdfSentences = (text: string, lang?: string): PdfSentence[] => {
  if (!text.trim()) return [];
  let segmenter: Intl.Segmenter;
  try {
    segmenter = new Intl.Segmenter(lang, { granularity: 'sentence' });
  } catch {
    segmenter = new Intl.Segmenter(undefined, { granularity: 'sentence' });
  }
  const sentences: PdfSentence[] = [];
  for (const part of segmenter.segment(text)) {
    const value = part.segment.trim();
    if (!value) continue;
    sentences.push({
      text: value,
      startOffset: part.index,
      endOffset: part.index + part.segment.length,
    });
  }
  return sentences;
};

export const getPdfPageSentences = (doc: Document, lang?: string): PdfSentence[] =>
  splitPdfSentences(getPdfPageReadableText(doc), lang);

/**
 * Range used to start reading a PDF page: the user's selection when it belongs
 * to this page's text layer, otherwise a collapsed caret at the first visible
 * character (page top). `view.tts.from(range)` resolves both forms to the
 * sentence containing the range.
 */
export const getPdfTTSStartRange = (doc: Document, selection?: Range | null): Range | null => {
  const layer = getPdfTextLayer(doc);
  if (!layer) return null;

  if (selection && layer.contains(selection.commonAncestorContainer)) {
    return selection.cloneRange();
  }

  for (const node of getPdfTextLayerTextNodes(doc)) {
    const text = node.nodeValue ?? '';
    const offset = text.search(/\S/);
    if (offset < 0) continue;
    const range = doc.createRange();
    range.setStart(node, offset);
    range.collapse(true);
    return range;
  }
  return null;
};
