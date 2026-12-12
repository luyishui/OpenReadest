/**
 * Helpers for word-level TTS highlighting.
 *
 * Clients that know word boundaries call `prepareSpeakWords` once per spoken
 * sentence and then `dispatchSpeakWord(index)` as words are reached. Clients
 * without boundary metadata can use the time-estimation helpers below to drive
 * the same controller API as a graceful fallback.
 */
export interface TTSWordOffset {
  start: number;
  end: number;
}

export interface TTSWordSegment extends TTSWordOffset {
  text: string;
}

const segmenterCache = new Map<string, Intl.Segmenter>();

const getSegmenter = (lang: string): Intl.Segmenter | null => {
  if (typeof Intl === 'undefined' || typeof Intl.Segmenter !== 'function') return null;
  const key = lang || 'und';
  let segmenter = segmenterCache.get(key);
  if (!segmenter) {
    try {
      segmenter = new Intl.Segmenter(lang || undefined, { granularity: 'word' });
      segmenterCache.set(key, segmenter);
    } catch {
      return null;
    }
  }
  return segmenter;
};

/** Split text into word-like segments with offsets into the original string. */
export const segmentWords = (text: string, lang = 'en'): TTSWordSegment[] => {
  if (!text.trim()) return [];
  const segmenter = getSegmenter(lang);
  if (segmenter) {
    const words: TTSWordSegment[] = [];
    for (const part of segmenter.segment(text)) {
      if (!part.isWordLike) continue;
      words.push({
        text: part.segment,
        start: part.index,
        end: part.index + part.segment.length,
      });
    }
    return words;
  }

  // Fallback for engines without Intl.Segmenter.
  const words: TTSWordSegment[] = [];
  const re = /[\p{L}\p{N}_'-]+/gu;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    words.push({ text: match[0], start: match.index, end: match.index + match[0].length });
  }
  return words;
};

/**
 * Match boundary words sequentially against the spoken text. Unmatched words
 * are skipped without advancing the cursor so later words still align.
 */
export const computeWordOffsets = (text: string, words: string[]): (TTSWordOffset | null)[] => {
  const offsets: (TTSWordOffset | null)[] = [];
  let cursor = 0;
  for (const word of words) {
    const trimmed = word.trim();
    if (!trimmed) {
      offsets.push(null);
      continue;
    }
    const index = text.indexOf(trimmed, cursor);
    if (index === -1) {
      offsets.push(null);
      continue;
    }
    offsets.push({ start: index, end: index + trimmed.length });
    cursor = index + trimmed.length;
  }
  return offsets;
};

/** Word index whose [start, end) contains charIndex, or the previous word. */
export const wordIndexAtChar = (words: TTSWordSegment[], charIndex: number): number => {
  if (words.length === 0) return -1;
  let result = 0;
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    if (word.start > charIndex) break;
    result = i;
    if (charIndex < word.end) return i;
  }
  return result;
};

/** Map a 0..1 playback fraction to a word index. */
export const wordIndexAtFraction = (wordCount: number, fraction: number): number => {
  if (wordCount <= 0) return -1;
  const clamped = Math.min(Math.max(fraction, 0), 0.9999);
  return Math.min(wordCount - 1, Math.max(0, Math.floor(clamped * wordCount)));
};

const isCJKChar = (char: string): boolean => /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/.test(char);

/**
 * Rough duration estimate used only when an engine cannot report audio
 * duration. Latin text reads at ~14 chars/s at 1x; CJK characters count more.
 */
export const estimateSpeechDuration = (text: string, rate = 1): number => {
  if (!text.trim()) return 0;
  let units = 0;
  for (const char of text) units += isCJKChar(char) ? 2.2 : 1;
  const seconds = units / (14 * Math.max(rate, 0.1));
  return Math.max(0.6, seconds);
};

/**
 * Extract the sub-range covering [start, end) of base.toString(). Walks text
 * nodes intersecting the base range, slicing boundary nodes the same way Range
 * stringification does.
 */
export const getTextSubRange = (base: Range, start: number, end: number): Range | null => {
  if (start < 0 || end <= start) return null;
  const root = base.commonAncestorContainer;
  const doc = root.ownerDocument ?? (root as Document);
  const textNodes = function* () {
    if (root.nodeType === Node.TEXT_NODE) {
      yield root as Text;
      return;
    }
    const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) yield node as Text;
  };

  let pos = 0;
  let startNode: Text | null = null;
  let startOffset = 0;
  for (const node of textNodes()) {
    if (!base.intersectsNode(node)) continue;
    const from = node === base.startContainer ? base.startOffset : 0;
    const to = node === base.endContainer ? base.endOffset : node.data.length;
    if (to <= from) continue;
    const len = to - from;
    if (!startNode && pos + len > start) {
      startNode = node;
      startOffset = from + (start - pos);
    }
    if (startNode && pos + len >= end) {
      const range = doc.createRange();
      range.setStart(startNode, startOffset);
      range.setEnd(node, from + (end - pos));
      return range;
    }
    pos += len;
  }
  return null;
};
