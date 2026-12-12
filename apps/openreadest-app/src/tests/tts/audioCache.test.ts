import { describe, it, expect, vi } from 'vitest';
import {
  IndexedDbAudioCacheStorage,
  MemoryAudioCacheStorage,
  TTSAudioCache,
  TTSAudioCacheStorage,
} from '@/services/tts/audioCache';

const blobOf = (text: string) => new Blob([text], { type: 'audio/mpeg' });

const makeCache = (storage?: TTSAudioCacheStorage, maxBytes = 1024) =>
  new TTSAudioCache({ storage: storage ?? new MemoryAudioCacheStorage(), maxBytes });

describe('TTSAudioCache', () => {
  it('builds keys from every cache dimension', () => {
    const base = {
      bookHash: 'book',
      sectionIndex: 1,
      voiceId: 'alloy',
      rate: 1,
      text: 'hello',
    };
    const key = TTSAudioCache.buildKey(base);
    expect(key).toBe(TTSAudioCache.buildKey(base));
    // Lyrics text is trimmed while SSML marks keep a trailing space.
    expect(TTSAudioCache.buildKey({ ...base, text: 'hello ' })).toBe(key);
    expect(key).not.toBe(TTSAudioCache.buildKey({ ...base, bookHash: 'other' }));
    expect(key).not.toBe(TTSAudioCache.buildKey({ ...base, sectionIndex: 2 }));
    expect(key).not.toBe(TTSAudioCache.buildKey({ ...base, voiceId: 'nova' }));
    expect(key).not.toBe(TTSAudioCache.buildKey({ ...base, rate: 1.5 }));
    expect(key).not.toBe(TTSAudioCache.buildKey({ ...base, text: 'other' }));
  });

  it('caches a chapter, reports progress, and reuses hits', async () => {
    const cache = makeCache();
    const synthesize = vi.fn(async (text: string) => blobOf(text.repeat(10)));
    const progress = vi.fn();

    const first = await cache.cacheChapter({
      bookHash: 'book',
      sectionIndex: 0,
      voiceId: 'alloy',
      rate: 1,
      texts: ['one', 'two'],
      synthesize,
      onProgress: progress,
    });
    expect(first).toMatchObject({ cached: 0, synthesized: 2, total: 2 });
    expect(synthesize).toHaveBeenCalledTimes(2);
    expect(progress.mock.calls).toEqual([
      [1, 2],
      [2, 2],
    ]);

    const second = await cache.cacheChapter({
      bookHash: 'book',
      sectionIndex: 0,
      voiceId: 'alloy',
      rate: 1,
      texts: ['one', 'two'],
      synthesize,
    });
    expect(second).toMatchObject({ cached: 2, synthesized: 0, total: 2 });
    expect(synthesize).toHaveBeenCalledTimes(2);
  });

  it('aborts safely and keeps completed entries', async () => {
    const cache = makeCache();
    const abort = new AbortController();
    const synthesize = vi.fn(async (text: string) => {
      abort.abort();
      return blobOf(text);
    });

    await expect(
      cache.cacheChapter({
        bookHash: 'book',
        sectionIndex: 0,
        voiceId: 'alloy',
        rate: 1,
        texts: ['one', 'two'],
        synthesize,
        signal: abort.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(synthesize).toHaveBeenCalledTimes(1);
    const stats = await cache.getStats();
    expect(stats.count).toBe(0);
  });

  it('reports size and clears the cache', async () => {
    const cache = makeCache();
    await cache.putAudio('k1', blobOf('12345'), {
      bookHash: 'book',
      sectionIndex: 0,
      voiceId: 'alloy',
      rate: 1,
      textHash: 'h1',
    });
    const stats = await cache.getStats();
    expect(stats.count).toBe(1);
    expect(stats.bytes).toBe(5);

    await cache.clear();
    expect(await cache.getStats()).toEqual({ count: 0, bytes: 0 });
    expect(await cache.getAudio('k1')).toBeNull();
  });

  it('retries IndexedDB open after a failure instead of caching the rejected promise', async () => {
    const open = vi.fn(() => {
      const request = {
        error: new Error('denied'),
        result: undefined,
        onerror: null,
        onsuccess: null,
        onupgradeneeded: null,
      } as unknown as IDBOpenDBRequest;
      queueMicrotask(() => (request.onerror as () => void)?.());
      return request;
    });
    vi.stubGlobal('indexedDB', { open });
    try {
      const storage = new IndexedDbAudioCacheStorage();
      await expect(storage.get('k')).rejects.toThrow();
      await expect(storage.get('k')).rejects.toThrow();
      expect(open).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('evicts the oldest entries when exceeding the byte budget', async () => {
    const cache = makeCache(new MemoryAudioCacheStorage(), 12);
    const put = (key: string) =>
      cache.putAudio(key, blobOf('123456'), {
        bookHash: 'book',
        sectionIndex: 0,
        voiceId: 'alloy',
        rate: 1,
        textHash: key,
      });
    await put('k1');
    await new Promise((resolve) => setTimeout(resolve, 2));
    await put('k2');
    await new Promise((resolve) => setTimeout(resolve, 2));
    await put('k3');

    const stats = await cache.getStats();
    expect(stats.count).toBeLessThanOrEqual(2);
    expect(stats.bytes).toBeLessThanOrEqual(12);
  });
});
