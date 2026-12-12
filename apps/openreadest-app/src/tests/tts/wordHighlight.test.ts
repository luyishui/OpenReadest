import { describe, it, expect } from 'vitest';
import {
  computeWordOffsets,
  estimateSpeechDuration,
  getTextSubRange,
  segmentWords,
  wordIndexAtChar,
  wordIndexAtFraction,
} from '@/services/tts/wordHighlight';

describe('wordHighlight helpers', () => {
  it('segments words with offsets into the original text', () => {
    const words = segmentWords('Hello, brave world!', 'en');
    expect(words.map((word) => word.text)).toEqual(['Hello', 'brave', 'world']);
    expect(words[0]).toMatchObject({ start: 0, end: 5 });
    expect(words[2]).toMatchObject({ start: 13, end: 18 });
  });

  it('maps boundary words onto the spoken sentence', () => {
    const offsets = computeWordOffsets('Hello, brave world!', ['Hello', 'world']);
    expect(offsets[0]).toEqual({ start: 0, end: 5 });
    expect(offsets[1]).toEqual({ start: 13, end: 18 });
    expect(computeWordOffsets('Hello', ['missing'])[0]).toBeNull();
  });

  it('finds the word at a character index and a playback fraction', () => {
    const words = segmentWords('one two three', 'en');
    expect(wordIndexAtChar(words, 0)).toBe(0);
    expect(wordIndexAtChar(words, 4)).toBe(1);
    expect(wordIndexAtChar(words, 99)).toBe(2);
    expect(wordIndexAtFraction(3, 0)).toBe(0);
    expect(wordIndexAtFraction(3, 0.5)).toBe(1);
    expect(wordIndexAtFraction(3, 1)).toBe(2);
    expect(wordIndexAtFraction(0, 0.5)).toBe(-1);
  });

  it('estimates a positive duration for CJK and Latin text', () => {
    expect(estimateSpeechDuration('hello world', 1)).toBeGreaterThan(0);
    expect(estimateSpeechDuration('你好世界你好世界', 1)).toBeGreaterThan(
      estimateSpeechDuration('abcdefgh', 1),
    );
  });

  it('extracts the word sub-range from the sentence range', () => {
    const doc = document.implementation.createHTMLDocument('range');
    doc.body.innerHTML = '<p>Hello brave world</p>';
    const paragraph = doc.querySelector('p')!;
    const base = doc.createRange();
    base.selectNodeContents(paragraph);
    const range = getTextSubRange(base, 6, 11);
    expect(range?.toString()).toBe('brave');
    expect(getTextSubRange(base, -1, 2)).toBeNull();
    expect(getTextSubRange(base, 5, 5)).toBeNull();
  });
});
