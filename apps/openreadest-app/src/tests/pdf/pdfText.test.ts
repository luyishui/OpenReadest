import { describe, expect, it } from 'vitest';
import {
  cleanPdfSelectionText,
  cleanPdfText,
  isCjkCharacter,
  joinPdfPageTexts,
  joinPdfTextLines,
} from '@/app/reader/utils/pdfText';

describe('pdfText.cleanPdfText', () => {
  it('joins hard-wrapped English lines with single spaces', () => {
    expect(cleanPdfText('The quick brown\nfox jumps over\nthe lazy dog.')).toBe(
      'The quick brown fox jumps over the lazy dog.',
    );
  });

  it('repairs words broken with a trailing hyphen', () => {
    expect(cleanPdfText('This is an inter-\nesting book.')).toBe('This is an interesting book.');
  });

  it('keeps the hyphen when the next line starts with a capital', () => {
    expect(cleanPdfText('A state-\nOf-the-art system')).toBe('A state-Of-the-art system');
  });

  it('joins CJK lines without inserting spaces', () => {
    expect(cleanPdfText('这是第一行\n这是第二行。')).toBe('这是第一行这是第二行。');
  });

  it('keeps blank-line paragraph separators', () => {
    expect(cleanPdfText('第一段第一行\n第一段第二行\n\n第二段第三行')).toBe(
      '第一段第一行第一段第二行\n\n第二段第三行',
    );
  });

  it('adds a space when a Latin line meets a CJK line', () => {
    expect(cleanPdfText('使用 React\n构建界面')).toBe('使用 React 构建界面');
    expect(cleanPdfText('Rendering PDF\n文本层')).toBe('Rendering PDF 文本层');
  });

  it('does not insert spaces before closing punctuation', () => {
    expect(cleanPdfText('Hello\n, world')).toBe('Hello, world');
    expect(cleanPdfText('你好\n，世界')).toBe('你好，世界');
  });

  it('removes soft hyphens and normalizes non-breaking spaces', () => {
    expect(cleanPdfText('co\u00adoperate\u00a0every day')).toBe('cooperate every day');
  });

  it('can collapse paragraphs into a single space when requested', () => {
    expect(cleanPdfText('Hello\n\nWorld', { preserveParagraphs: false })).toBe('Hello World');
  });

  it('is an alias for selection text cleanup', () => {
    expect(cleanPdfSelectionText('line one\nline two')).toBe('line one line two');
  });
});

describe('pdfText.joinPdfTextLines', () => {
  it('returns the non-empty side for empty inputs', () => {
    expect(joinPdfTextLines('', 'next')).toBe('next');
    expect(joinPdfTextLines('previous', '')).toBe('previous');
  });

  it('removes a hyphen before a lowercase continuation', () => {
    expect(joinPdfTextLines('well-', 'known')).toBe('wellknown');
  });

  it('keeps a hyphen before an uppercase continuation', () => {
    expect(joinPdfTextLines('state-', 'Of-the-art')).toBe('state-Of-the-art');
  });

  it('does not add a space after an opening quote', () => {
    expect(joinPdfTextLines('“', '你好')).toBe('“你好');
  });
});

describe('pdfText.joinPdfPageTexts', () => {
  it('rejoins a sentence split across a page boundary', () => {
    expect(joinPdfPageTexts(['This is a', 'sentence.'])).toBe('This is a sentence.');
  });

  it('rejoins CJK pages without a space', () => {
    expect(joinPdfPageTexts(['这是第一页', '第二页。'])).toBe('这是第一页第二页。');
  });

  it('skips empty pages', () => {
    expect(joinPdfPageTexts(['', '   ', 'Page text'])).toBe('Page text');
    expect(joinPdfPageTexts(['', ''])).toBe('');
  });

  it('keeps an explicit blank line at a page boundary', () => {
    expect(joinPdfPageTexts(['Para one.\n\n', 'Para two.'])).toBe('Para one.\n\nPara two.');
    expect(joinPdfPageTexts(['Para one.', '\n\nPara two.'])).toBe('Para one.\n\nPara two.');
    expect(joinPdfPageTexts(['Para one.\n', 'Para two.'])).toBe('Para one. Para two.');
  });

  it('can ignore page-boundary paragraphs when requested', () => {
    expect(joinPdfPageTexts(['Para one.\n\n', 'Para two.'], { preserveParagraphs: false })).toBe(
      'Para one. Para two.',
    );
  });

  it('cleans each page before joining', () => {
    expect(joinPdfPageTexts(['an inter-', 'esting idea'])).toBe('an interesting idea');
  });
});

describe('pdfText.isCjkCharacter', () => {
  it('detects Han, Kana, Hangul and CJK punctuation', () => {
    expect(isCjkCharacter('中')).toBe(true);
    expect(isCjkCharacter('あ')).toBe(true);
    expect(isCjkCharacter('한')).toBe(true);
    expect(isCjkCharacter('。')).toBe(true);
    expect(isCjkCharacter('A')).toBe(false);
    expect(isCjkCharacter('1')).toBe(false);
    expect(isCjkCharacter('')).toBe(false);
  });
});
