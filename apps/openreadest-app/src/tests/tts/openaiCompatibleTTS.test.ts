import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  DEFAULT_OPENAI_COMPATIBLE_CONFIG,
  isOpenAICompatibleConfigValid,
  loadOpenAICompatibleConfig,
  OpenAICompatibleConfig,
  OpenAICompatibleTTSClient,
  redactSecret,
  saveOpenAICompatibleConfig,
} from '@/services/tts/OpenAICompatibleTTSClient';
import { MemoryAudioCacheStorage, TTSAudioCache } from '@/services/tts/audioCache';
import { TTSController } from '@/services/tts/TTSController';
import { TTSUtils } from '@/services/tts/TTSUtils';
import type { TTSClient } from '@/services/tts/TTSClient';

// jsdom does not implement CSS.escape, which foliate's TTS uses for mark ids.
if (typeof globalThis.CSS === 'undefined') {
  (globalThis as unknown as { CSS: { escape: (value: string) => string } }).CSS = {
    escape: (value: string) => value,
  };
}

const CONFIG: OpenAICompatibleConfig = {
  baseUrl: 'https://tts.example.test/v1/audio/speech',
  apiKey: 'sk-secret-key',
  model: 'tts-1',
  voice: 'alloy',
  format: 'mp3',
};

const audioResponse = () =>
  new Response(new Blob(['audio'], { type: 'audio/mpeg' }), { status: 200 });

const makeClient = (timeoutMs = 100) =>
  new OpenAICompatibleTTSClient(
    undefined,
    null,
    CONFIG,
    new TTSAudioCache({ storage: new MemoryAudioCacheStorage() }),
    timeoutMs,
  );

const makeView = (doc: Document) =>
  ({
    book: { sections: [{ createDocument: async () => doc }], dir: 'ltr' },
    renderer: { getContents: () => [{ doc, index: 0 }], primaryIndex: 0, goTo: vi.fn() },
    getCFI: () => 'cfi',
    resolveCFI: () => ({ index: 0, anchor: () => null }),
    language: { isCJK: false },
    tts: null,
  }) as never;

beforeEach(() => {
  localStorage.clear();
  // jsdom does not implement media playback; individual tests can still
  // install a fake Audio element for the playback path.
  HTMLMediaElement.prototype.pause = vi.fn();
  HTMLMediaElement.prototype.play = vi.fn(async () => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('OpenAICompatibleTTSClient', () => {
  it('validates and persists configuration locally', () => {
    expect(isOpenAICompatibleConfigValid({ ...CONFIG, baseUrl: 'ftp://nope' })).toBe(false);
    expect(loadOpenAICompatibleConfig()).toBeNull();

    saveOpenAICompatibleConfig(CONFIG);
    expect(loadOpenAICompatibleConfig()).toEqual(CONFIG);
  });

  it('sends a Bearer request with the configured payload', async () => {
    const client = makeClient();
    const fetchMock = vi.fn(async () => audioResponse());
    vi.stubGlobal('fetch', fetchMock);
    client.setCacheContext('book-hash', 3);
    await client.setRate(4.5);

    const blob = await client.synthesize('Hello world', new AbortController().signal);
    expect(blob.size).toBeGreaterThan(0);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(CONFIG.baseUrl);
    expect((init.headers as Record<string, string>)['Authorization']).toBe(
      `Bearer ${CONFIG.apiKey}`,
    );
    expect(JSON.parse(String(init.body))).toEqual({
      model: CONFIG.model,
      input: 'Hello world',
      voice: CONFIG.voice,
      response_format: 'mp3',
      speed: 4,
    });
  });

  it('serves a cache hit without any network request', async () => {
    const client = makeClient();
    const fetchMock = vi.fn(async () => audioResponse());
    vi.stubGlobal('fetch', fetchMock);
    client.setCacheContext('book-hash', 3);

    await client.synthesize('Hello world');
    await client.synthesize('Hello world');

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('reports 401/429 errors without leaking the API key', async () => {
    const client = makeClient();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('denied', { status: 401, statusText: 'Unauthorized' })),
    );

    await expect(client.synthesize('Hello')).rejects.toMatchObject({ status: 401 });

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('slow down', { status: 429, statusText: 'Too Many' })),
    );
    const error = await client.synthesize('Hello').catch((err: Error) => err);
    expect(error).toBeInstanceOf(Error);
    expect((error as { status?: number }).status).toBe(429);
    expect((error as Error).message).not.toContain(CONFIG.apiKey);
  });

  it('redacts the API key from network errors', async () => {
    const client = makeClient();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error(`network failed for ${CONFIG.apiKey}`);
      }),
    );

    const error = await client.synthesize('Hello').catch((err: Error) => err);
    expect((error as Error).message).toContain('[redacted]');
    expect((error as Error).message).not.toContain(CONFIG.apiKey);
    expect(redactSecret(`x ${CONFIG.apiKey} y`, CONFIG.apiKey)).toBe('x [redacted] y');
  });

  it('times out a hung request', async () => {
    const client = makeClient(10);
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () =>
              reject(new DOMException('Aborted', 'AbortError')),
            );
          }),
      ),
    );

    await expect(client.synthesize('Hello')).rejects.toThrow(/timed out/);
  });

  it('exposes custom voices and does not claim word boundaries', async () => {
    const client = makeClient();
    await client.init();
    const groups = await client.getVoices('en');
    expect(groups[0]?.id).toBe('openai-compatible');
    expect(groups[0]?.voices.map((voice) => voice.id)).toContain('alloy');
    expect(client.supportsWordBoundaries()).toBe(false);
    expect(client.getGranularities()).toEqual(['sentence']);
    expect(client.getVoiceId()).toBe(DEFAULT_OPENAI_COMPATIBLE_CONFIG.voice);
  });

  it('stops the active client before enabling or clearing BYOK', async () => {
    const doc = document.implementation.createHTMLDocument('byok-swap');
    const controller = new TTSController(null, makeView(doc));
    const stop = vi.fn(async () => {});
    controller.ttsClient = { name: 'fake', initialized: true, stop } as unknown as TTSClient;
    controller.state = 'playing';

    expect(await controller.applyOpenAICompatibleConfig(CONFIG)).toBe(true);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(controller.state).toBe('setvoice-paused');
    const client = controller.getOpenAICompatibleClient();
    expect(client).not.toBeNull();
    expect(controller.ttsClient.name).toBe('openai-compatible');
    const byokStop = vi.spyOn(client!, 'stop');

    await controller.applyOpenAICompatibleConfig(null);
    expect(stop).toHaveBeenCalledTimes(1);
    // One stop before the swap and one from the client's shutdown.
    expect(byokStop).toHaveBeenCalledTimes(2);
    expect(controller.state).toBe('setvoice-paused');
    expect(controller.ttsClient.name).toBe('edge-tts');
    expect(TTSUtils.getPreferredClient()).not.toBe('openai-compatible');
    await controller.shutdown();
  });

  it('starts playback with the newly enabled BYOK client', async () => {
    const doc = document.implementation.createHTMLDocument('byok-start');
    doc.body.innerHTML = '<p>First sentence. Second sentence.</p>';
    const controller = new TTSController(null, makeView(doc));
    controller.setBookHash('book-hash');
    await controller.initViewTTS();
    expect(await controller.applyOpenAICompatibleConfig(CONFIG)).toBe(true);
    controller.getLyrics();
    controller.setSentenceBySentence(true);

    const fetchMock = vi.fn(async () => audioResponse());
    vi.stubGlobal('fetch', fetchMock);
    class FakeAudio {
      onended: (() => void) | null = null;
      onerror: (() => void) | null = null;
      src = '';
      preload = '';
      playbackRate = 1;
      pause() {}
      removeAttribute() {}
      play() {
        queueMicrotask(() => this.onended?.());
        return Promise.resolve();
      }
    }
    vi.stubGlobal('Audio', FakeAudio);
    const originalCreateObjectUrl = URL.createObjectURL;
    const originalRevokeObjectUrl = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => 'blob:fake-audio');
    URL.revokeObjectURL = vi.fn();
    try {
      await controller.start();
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
      await vi.waitFor(() => expect(controller.state).toBe('stop-paused'));
      const firstCall = fetchMock.mock.calls[0] as unknown as [string] | undefined;
      expect(firstCall?.[0]).toBe(CONFIG.baseUrl);
      expect(controller.getOpenAICompatibleClient()?.getVoiceId()).toBe(CONFIG.voice);
    } finally {
      URL.createObjectURL = originalCreateObjectUrl;
      URL.revokeObjectURL = originalRevokeObjectUrl;
    }
    await controller.shutdown();
  });

  it('exits playing and emits a sanitized tts-error on playback failure', async () => {
    const doc = document.implementation.createHTMLDocument('byok-playback-error');
    doc.body.innerHTML = '<p>First sentence. Second sentence.</p>';
    const controller = new TTSController(null, makeView(doc));
    controller.setBookHash('book-hash');
    await controller.initViewTTS();
    expect(await controller.applyOpenAICompatibleConfig(CONFIG)).toBe(true);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('denied', { status: 401, statusText: 'Unauthorized' })),
    );
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const errors: string[] = [];
    controller.addEventListener('tts-error', (event) => {
      errors.push((event as CustomEvent<{ message: string }>).detail.message);
    });
    const view = controller.view as unknown as {
      tts: { start: () => string | undefined } | null;
    };
    await controller.speak(view.tts!.start()!);

    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(controller.state).toBe('stopped');
    expect(errors[0]).toContain('401');
    expect(errors[0]).not.toContain(CONFIG.apiKey);
    await controller.shutdown();
  });

  it('keeps playback working when cache reads and writes fail', async () => {
    const failingCache = {
      getAudio: vi.fn(async () => {
        throw new Error('IndexedDB unavailable');
      }),
      putAudio: vi.fn(async () => {
        throw new Error('QuotaExceededError');
      }),
    } as unknown as TTSAudioCache;
    const client = new OpenAICompatibleTTSClient(undefined, null, CONFIG, failingCache, 100);
    const fetchMock = vi.fn(async () => audioResponse());
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const blob = await client.synthesize('Hello');
    expect(blob.size).toBeGreaterThan(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(failingCache.getAudio).toHaveBeenCalledTimes(1);
    expect(failingCache.putAudio).toHaveBeenCalledTimes(1);
    await client.shutdown();
  });

  it('caches the current chapter through the controller and reuses it', async () => {
    const doc = document.implementation.createHTMLDocument('byok-cache');
    doc.body.innerHTML = '<p>First sentence. Second sentence.</p><p>Third sentence.</p>';
    const controller = new TTSController(null, makeView(doc));
    controller.setBookHash('book-hash');
    await controller.initViewTTS();
    expect(await controller.applyOpenAICompatibleConfig(CONFIG)).toBe(true);

    const fetchMock = vi.fn(async () => audioResponse());
    vi.stubGlobal('fetch', fetchMock);

    const first = await controller.cacheCurrentChapter();
    expect(first).toMatchObject({ cached: 0, synthesized: 3, total: 3 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(await controller.getAudioCacheStats()).toMatchObject({ count: 3 });

    const second = await controller.cacheCurrentChapter();
    expect(second).toMatchObject({ cached: 3, synthesized: 0, total: 3 });
    expect(fetchMock).toHaveBeenCalledTimes(3);

    await controller.clearAudioCache();
    expect(await controller.getAudioCacheStats()).toEqual({ count: 0, bytes: 0 });
    await controller.shutdown();
  });

  it('plays a pre-cached chapter with punctuation rewrites without network requests', async () => {
    const doc = document.implementation.createHTMLDocument('byok-offline');
    doc.body.innerHTML = '<p>He paused—then left. She said……nothing.</p>';
    const controller = new TTSController(null, makeView(doc));
    controller.setBookHash('book-hash');
    await controller.initViewTTS();
    expect(await controller.applyOpenAICompatibleConfig(CONFIG)).toBe(true);

    const fetchMock = vi.fn(async () => audioResponse());
    vi.stubGlobal('fetch', fetchMock);
    await controller.cacheCurrentChapter();
    const fetchesAfterCache = fetchMock.mock.calls.length;
    expect(fetchesAfterCache).toBe(2);
    fetchMock.mockRejectedValue(new Error('offline'));

    class FakeAudio {
      onended: (() => void) | null = null;
      onerror: (() => void) | null = null;
      src = '';
      preload = '';
      playbackRate = 1;
      pause() {}
      removeAttribute() {}
      play() {
        queueMicrotask(() => this.onended?.());
        return Promise.resolve();
      }
    }
    vi.stubGlobal('Audio', FakeAudio);
    const originalCreateObjectUrl = URL.createObjectURL;
    const originalRevokeObjectUrl = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => 'blob:fake-audio');
    URL.revokeObjectURL = vi.fn();

    try {
      controller.setSentenceBySentence(true);
      const view = controller.view as unknown as {
        tts: { start: () => string | undefined } | null;
      };
      const ssml = view.tts?.start();
      expect(ssml).toBeTruthy();
      await controller.speak(ssml!);
      await vi.waitFor(() => expect(controller.state).toBe('stop-paused'));

      // Second sentence exercises the sentence-scoped from(range) path too.
      await controller.forward(true);
      await vi.waitFor(() => expect(controller.state).toBe('stop-paused'));
      expect(fetchMock).toHaveBeenCalledTimes(fetchesAfterCache);
    } finally {
      URL.createObjectURL = originalCreateObjectUrl;
      URL.revokeObjectURL = originalRevokeObjectUrl;
    }
    await controller.shutdown();
  });
});
