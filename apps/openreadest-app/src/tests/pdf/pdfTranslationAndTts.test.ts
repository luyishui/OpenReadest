import { describe, expect, it } from 'vitest';
import { TTS } from 'foliate-js/tts.js';
import { textWalker } from 'foliate-js/text-walker.js';
import { Book } from '@/types/book';
import { isTranslationAvailable, resolveBookLanguage } from '@/services/translators/utils';
import { joinPdfPageTexts } from '@/app/reader/utils/pdfText';
import {
  getPdfPageReadableText,
  getPdfPageSentences,
  getPdfTTSStartRange,
  hasPdfSelectableText,
  splitPdfSentences,
} from '@/app/reader/utils/pdfTextSpeech';

const createBook = (overrides: Partial<Book> = {}): Book => ({
  hash: 'pdf-hash',
  format: 'PDF',
  title: 'Sample PDF',
  author: '',
  createdAt: 0,
  updatedAt: 0,
  ...overrides,
});

const createPdfDoc = (inner: string): Document => {
  const doc = document.implementation.createHTMLDocument('pdf-page');
  doc.body.innerHTML = `<div class="textLayer">${inner}</div>`;
  return doc;
};

describe('PDF translation availability', () => {
  it('enables translation for a PDF with a primary language', () => {
    const book = createBook({ primaryLanguage: 'en' });
    expect(isTranslationAvailable(book, 'zh')).toBe(true);
    expect(isTranslationAvailable(book, 'en')).toBe(false);
  });

  it('falls back to the PDF metadata language', () => {
    expect(
      isTranslationAvailable(
        createBook({ primaryLanguage: '', metadata: { title: '', author: '', language: 'fr' } }),
        'zh',
      ),
    ).toBe(true);
    expect(
      isTranslationAvailable(
        createBook({
          primaryLanguage: '',
          metadata: { title: '', author: '', language: ['ja', 'en'] },
        }),
        'zh',
      ),
    ).toBe(true);
  });

  it('detects the language from a text sample for metadata-less PDFs', () => {
    const sample =
      'This is a long English paragraph extracted from the PDF text layer. It has enough text for detection.';
    expect(isTranslationAvailable(createBook({ primaryLanguage: '' }), 'zh', sample)).toBe(true);
    expect(isTranslationAvailable(createBook({ primaryLanguage: '' }), 'zh', 'short')).toBe(false);
  });

  it('does not enable translation without any language evidence', () => {
    expect(isTranslationAvailable(createBook({ primaryLanguage: '' }), 'zh')).toBe(false);
    expect(isTranslationAvailable(null, 'zh')).toBe(false);
  });

  it('keeps the existing behavior for non-PDF books', () => {
    const epub = createBook({ format: 'EPUB', primaryLanguage: 'en' });
    expect(isTranslationAvailable(epub, 'zh')).toBe(true);
  });

  it('resolves primary, metadata and detected languages in priority order', () => {
    expect(
      resolveBookLanguage(
        createBook({ primaryLanguage: 'de', metadata: { title: '', author: '', language: 'fr' } }),
      ),
    ).toBe('de');
    expect(
      resolveBookLanguage(
        createBook({ primaryLanguage: 'und', metadata: { title: '', author: '', language: 'fr' } }),
      ),
    ).toBe('fr');
    expect(
      resolveBookLanguage(
        createBook({ primaryLanguage: '' }),
        'This is a long enough English sample for detection.',
      ),
    ).toBe('en');
    expect(resolveBookLanguage(createBook({ primaryLanguage: '' }))).toBe('');
  });
});

describe('PDF text stream cleanup', () => {
  it('joins hard-wrapped lines before translation', () => {
    const doc = createPdfDoc('<span>This is a</span><br><span>sentence.</span>');
    expect(getPdfPageReadableText(doc)).toBe('This is a sentence.');
  });

  it('repairs hyphenated line breaks', () => {
    const doc = createPdfDoc('<span>an inter-</span><br><span>esting idea</span>');
    expect(getPdfPageReadableText(doc)).toBe('an interesting idea');
  });

  it('joins CJK lines without spaces', () => {
    const doc = createPdfDoc('<span>这是第一</span><br><span>页的正文。</span>');
    expect(getPdfPageReadableText(doc)).toBe('这是第一页的正文。');
  });

  it('reports an empty image-only text layer', () => {
    const doc = createPdfDoc('<span> </span>');
    expect(getPdfPageReadableText(doc)).toBe('');
    expect(hasPdfSelectableText(doc)).toBe(false);
    expect(getPdfPageSentences(doc)).toEqual([]);
  });
});

describe('PDF sentence splitting and TTS start', () => {
  it('splits PDF text into sentence-level chunks', () => {
    const doc = createPdfDoc('<span>This is a sentence. </span><span>Another sentence.</span>');
    const sentences = getPdfPageSentences(doc);
    expect(sentences.map((sentence) => sentence.text)).toEqual([
      'This is a sentence.',
      'Another sentence.',
    ]);
    expect(sentences[0]!.startOffset).toBe(0);
  });

  it('splits CJK sentences at full stops', () => {
    expect(splitPdfSentences('这是第一句。这是第二句。', 'zh').map((item) => item.text)).toEqual([
      '这是第一句。',
      '这是第二句。',
    ]);
  });

  it('starts at the first visible character when there is no selection', () => {
    const doc = createPdfDoc('<span>  Hello world</span>');
    const range = getPdfTTSStartRange(doc);
    expect(range).not.toBeNull();
    expect(range!.collapsed).toBe(true);
    expect(range!.startOffset).toBe(2);
    expect(range!.startContainer.nodeValue).toBe('  Hello world');
  });

  it('starts from the current selection when it belongs to the page', () => {
    const doc = createPdfDoc('<span>Hello world</span>');
    const node = doc.querySelector('.textLayer span')!.firstChild!;
    const selection = doc.createRange();
    selection.setStart(node, 0);
    selection.setEnd(node, 5);
    const range = getPdfTTSStartRange(doc, selection);
    expect(range!.toString()).toBe('Hello');
  });

  it('returns null for a page with no selectable text', () => {
    const doc = createPdfDoc('<span> </span>');
    expect(getPdfTTSStartRange(doc)).toBeNull();
  });

  it('generates sentence-level SSML for a PDF text layer', () => {
    const doc = createPdfDoc('<span>This is a sentence. </span><span>Another sentence.</span>');
    const tts = new TTS(doc, textWalker, undefined, () => {}, 'sentence');
    const ssml = tts.start();
    expect(ssml).toBeTruthy();
    expect(ssml).toContain('mark');
    expect(ssml).toContain('This is a sentence.');
  });

  it('joins consecutive PDF pages into a continuous text stream', () => {
    const first = createPdfDoc('<span>First page.</span>');
    const second = createPdfDoc('<span>Second page.</span>');
    expect(joinPdfPageTexts([getPdfPageReadableText(first), getPdfPageReadableText(second)])).toBe(
      'First page. Second page.',
    );
  });
});
