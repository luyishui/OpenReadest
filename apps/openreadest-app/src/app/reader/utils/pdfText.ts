/**
 * PDF text cleanup helpers.
 *
 * The pdf.js text layer is a grid of absolutely positioned `<span>`s with a
 * `<br>` at the end of every visual line. Copying or annotating a selection
 * therefore yields hard line breaks in the middle of sentences, hyphenated
 * words split across lines, and (for CJK text) breaks between characters that
 * belong to the same paragraph. These functions turn that raw selection back
 * into readable prose for copy, translation, TTS and annotation excerpts.
 *
 * The functions are intentionally pure and independent of pdf.js so they can be
 * shared by the PDF selection hook and covered by unit tests.
 */

export interface PdfTextCleanupOptions {
  /** Re-join words broken at the end of a line (`inter-\nesting`). */
  dehyphenate?: boolean;
  /** Join CJK lines without inserting a space. */
  mergeCjk?: boolean;
  /** Keep blank-line paragraph separators instead of collapsing them. */
  preserveParagraphs?: boolean;
}

const SOFT_HYPHEN = '\u00ad';
const LINE_END_HYPHEN_RE = /[-\u2010\u2011]$/;
const LOWERCASE_LATIN_RE = /^[a-z\u00df-\u00f6\u00f8-\u00ff\u0101-\u017f]$/;
const LATIN_WORD_RE = /^[A-Za-z0-9\u00c0-\u024f]$/;

// Punctuation that must hug the preceding character (no extra space before).
const NO_SPACE_BEFORE = new Set(Array.from('，。、；：！？）》」』】〕”’…·,.;:!?%)]}>'));
// Punctuation that must hug the following character (no extra space after).
const NO_SPACE_AFTER = new Set(Array.from('（《「『【〔“‘([{<'));

/**
 * Whether a character belongs to a CJK script (Han, Kana, Hangul, CJK
 * punctuation and full-width forms). Surrogate pairs are handled by reading the
 * first code point.
 */
export const isCjkCharacter = (char: string): boolean => {
  if (!char) return false;
  const codePoint = char.codePointAt(0);
  if (codePoint == null) return false;
  return (
    (codePoint >= 0x2e80 && codePoint <= 0x2fff) ||
    (codePoint >= 0x3000 && codePoint <= 0x303f) ||
    (codePoint >= 0x3040 && codePoint <= 0x30ff) ||
    (codePoint >= 0x3400 && codePoint <= 0x4dbf) ||
    (codePoint >= 0x4e00 && codePoint <= 0x9fff) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xfe30 && codePoint <= 0xfe4f) ||
    (codePoint >= 0xff00 && codePoint <= 0xffef) ||
    (codePoint >= 0x20000 && codePoint <= 0x2fa1f) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7af)
  );
};

const firstCharacter = (text: string): string => {
  if (!text) return '';
  const codePoint = text.codePointAt(0);
  return codePoint == null ? '' : String.fromCodePoint(codePoint);
};

const lastCharacter = (text: string): string => {
  if (!text) return '';
  const codePoints = Array.from(text);
  return codePoints[codePoints.length - 1] ?? '';
};

/**
 * Join two visual lines. The caller is responsible for trimming the lines and
 * for paragraph breaks (blank lines); this only decides the in-paragraph
 * separator.
 */
export const joinPdfTextLines = (
  previous: string,
  next: string,
  options: PdfTextCleanupOptions = {},
): string => {
  if (!previous) return next;
  if (!next) return previous;
  const { dehyphenate = true, mergeCjk = true } = options;

  let line = previous;
  // A soft hyphen is an invisible break hint; drop it before joining.
  if (line.endsWith(SOFT_HYPHEN)) line = line.slice(0, -1);

  const nextFirst = firstCharacter(next);
  if (dehyphenate && LINE_END_HYPHEN_RE.test(line)) {
    if (LOWERCASE_LATIN_RE.test(nextFirst) || (mergeCjk && isCjkCharacter(nextFirst))) {
      // `inter-` + `esting` -> `interesting`
      return line.slice(0, -1) + next;
    }
    // `state-` + `Of-the-art` -> keep the hyphen but do not insert a space.
    return line + next;
  }

  const prevLast = lastCharacter(line);
  if (NO_SPACE_BEFORE.has(nextFirst) || NO_SPACE_AFTER.has(prevLast)) {
    return line + next;
  }
  if (mergeCjk && isCjkCharacter(prevLast) && isCjkCharacter(nextFirst)) {
    return line + next;
  }
  if (LATIN_WORD_RE.test(prevLast) || LATIN_WORD_RE.test(nextFirst)) {
    return `${line} ${next}`;
  }
  return `${line} ${next}`;
};

const normalizeWhitespace = (raw: string): string =>
  raw
    .replace(/\r\n?/g, '\n')
    .replace(/\u00ad/g, '')
    .replace(/[\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]/g, ' ')
    .replace(/\u200b/g, '');

/**
 * Clean a raw PDF selection / text-layer string:
 * - normalize line endings and exotic spaces;
 * - collapse hard line breaks inside a paragraph into spaces (or nothing for
 *   CJK), dehyphenating words split across lines;
 * - keep blank-line paragraph separators.
 */
export const cleanPdfText = (raw: string, options: PdfTextCleanupOptions = {}): string => {
  if (!raw) return '';
  const { preserveParagraphs = true } = options;
  const lines = normalizeWhitespace(raw)
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim());

  const paragraphs: string[] = [];
  let current = '';
  for (const line of lines) {
    if (!line) {
      if (current) {
        paragraphs.push(current);
        current = '';
      }
      continue;
    }
    current = joinPdfTextLines(current, line, options);
  }
  if (current) paragraphs.push(current);

  return paragraphs.join(preserveParagraphs ? '\n\n' : ' ');
};

/** Alias used when the cleaned string is stored in a BookNote or clipboard. */
export const cleanPdfSelectionText = cleanPdfText;

/**
 * Join the text of consecutive PDF pages, e.g. a selection that spans a page
 * boundary. The page boundary is a soft wrap: a sentence split across pages is
 * rejoined like a line break inside a page. Explicit blank lines at a page
 * boundary still produce a paragraph break.
 */
export const joinPdfPageTexts = (
  pages: readonly string[],
  options: PdfTextCleanupOptions = {},
): string => {
  const { preserveParagraphs = true } = options;
  const entries = pages
    .map((page) => ({
      text: cleanPdfText(page, options),
      leadingBlank: /^\s*\n[ \t]*\n/.test(page),
      trailingBlank: /\n[ \t]*\n\s*$/.test(page),
    }))
    .filter((entry) => entry.text.trim().length > 0);
  if (entries.length === 0) return '';

  let result = entries[0]!.text;
  for (let i = 1; i < entries.length; i++) {
    const previous = entries[i - 1]!;
    const current = entries[i]!;
    if (preserveParagraphs && (previous.trailingBlank || current.leadingBlank)) {
      result = `${result.replace(/\n+$/, '')}\n\n${current.text}`;
    } else {
      result = joinPdfTextLines(result, current.text, options);
    }
  }
  return result;
};
