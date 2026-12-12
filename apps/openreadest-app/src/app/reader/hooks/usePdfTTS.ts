import { useCallback } from 'react';
import { useReaderStore } from '@/store/readerStore';
import { getPrimaryContent } from '@/types/view';
import { cleanPdfText } from '../utils/pdfText';
import { getPdfRangeText } from '../utils/pdfTextSelection';
import {
  getPdfPageReadableText,
  getPdfPageSentences,
  getPdfTTSStartRange,
  hasPdfSelectableText,
  PdfSentence,
} from '../utils/pdfTextSpeech';

/**
 * PDF TTS/translation bridge.
 *
 * `TTSController` already enumerates PDF text-layer pages as sentence blocks
 * (foliate-js `tts.js`), so this hook does not duplicate the TTS engine. It
 * provides the missing PDF-specific text stream:
 * - cleaned page text for translation and SSML preprocessing;
 * - sentence enumeration for UI/progress;
 * - a start range from a selection or the page top;
 * - a hard answer for "this PDF has no selectable text layer" so the caller can
 *   show a friendly message instead of starting a silent TTS loop.
 *
 * TTSControl.tsx is owned by the W1-C track and FoliateViewer is a frozen hub
 * file, so the hook is exported as a clean contract for Wave 3 assembly.
 */
export const usePdfTTS = (bookKey: string) => {
  const { getView } = useReaderStore();

  const getPageDoc = useCallback(
    (index?: number): Document | null => {
      const view = getView(bookKey);
      if (!view?.renderer) return null;
      const content =
        index == null
          ? getPrimaryContent(view.renderer)
          : view.renderer.getContents().find((item) => item.index === index);
      return content?.doc ?? null;
    },
    [bookKey, getView],
  );

  const getReadableText = useCallback(
    (index?: number): string => {
      const doc = getPageDoc(index);
      return doc ? getPdfPageReadableText(doc) : '';
    },
    [getPageDoc],
  );

  const getSentences = useCallback(
    (index?: number): PdfSentence[] => {
      const doc = getPageDoc(index);
      return doc ? getPdfPageSentences(doc) : [];
    },
    [getPageDoc],
  );

  const canRead = useCallback(
    (index?: number): boolean => {
      const doc = getPageDoc(index);
      return doc ? hasPdfSelectableText(doc) : false;
    },
    [getPageDoc],
  );

  const getStartRange = useCallback(
    (selection?: Range | null, index?: number): Range | null => {
      const doc = getPageDoc(index);
      return doc ? getPdfTTSStartRange(doc, selection) : null;
    },
    [getPageDoc],
  );

  const getSelectionText = useCallback((range: Range, doc?: Document | null): string => {
    const target = doc ?? range.startContainer.ownerDocument;
    if (!target) return '';
    return cleanPdfText(getPdfRangeText(target, range));
  }, []);

  return {
    getPageDoc,
    getReadableText,
    getSentences,
    canRead,
    getStartRange,
    getSelectionText,
  };
};
