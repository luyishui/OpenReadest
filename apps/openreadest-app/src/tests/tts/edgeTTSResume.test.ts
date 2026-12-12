import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { TTSController } from '@/services/tts/TTSController';
import type { OpenAICompatibleConfig } from '@/services/tts/OpenAICompatibleTTSClient';

// jsdom does not implement CSS.escape, which foliate's TTS uses for mark ids.
if (typeof globalThis.CSS === 'undefined') {
  (globalThis as unknown as { CSS: { escape: (value: string) => string } }).CSS = {
    escape: (value: string) => value,
  };
}

const edge = vi.hoisted(() => ({ audioUrls: 0 }));

// The real Edge transport opens a WebSocket; only URL creation matters here.
vi.mock('@/libs/edgeTTS', () => {
  class EdgeSpeechTTS {
    static voices = [{ id: 'en-US-AriaNeural', name: 'Aria', lang: 'en-US', disabled: false }];
    async create() {}
    async createAudioUrl() {
      edge.audioUrls += 1;
      return `blob:edge-audio-${edge.audioUrls}`;
    }
  }
  return { EdgeSpeechTTS, EDGE_TTS_PROTOCOL: 'wss' };
});

const CONFIG: OpenAICompatibleConfig = {
  baseUrl: 'https://tts.example.test/v1/audio/speech',
  apiKey: 'sk-secret-key',
  model: 'tts-1',
  voice: 'alloy',
  format: 'mp3',
};

/**
 * Mirrors the browser contract that caused the regression: play() on an
 * element without a source rejects with NotSupportedError, and pausing while
 * play() is still starting rejects that pending promise with AbortError.
 */
class FakeAudio {
  static instances: FakeAudio[] = [];
  src = '';
  currentTime = 0;
  duration = 10;
  playbackRate = 1;
  preload = '';
  paused = true;
  playCalls = 0;
  onended: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  #playing = false;
  #pending: { reject: (error: Error) => void } | null = null;

  constructor() {
    FakeAudio.instances.push(this);
  }

  get playing() {
    return this.#playing;
  }

  setAttribute() {}

  getAttribute(name: string) {
    return name === 'src' ? this.src : null;
  }

  removeAttribute(name: string) {
    if (name === 'src') this.src = '';
  }

  play() {
    this.playCalls += 1;
    if (!this.src) {
      return Promise.reject(
        new DOMException('The element has no supported sources.', 'NotSupportedError'),
      );
    }
    this.paused = false;
    return new Promise<void>((resolve, reject) => {
      const pending = { reject };
      this.#pending = pending;
      setTimeout(() => {
        if (this.#pending !== pending) return;
        this.#pending = null;
        this.#playing = true;
        resolve();
      }, 0);
    });
  }

  pause() {
    if (this.#pending) {
      const pending = this.#pending;
      this.#pending = null;
      pending.reject(
        new DOMException('The play() request was interrupted by a call to pause().', 'AbortError'),
      );
    }
    this.#playing = false;
    this.paused = true;
  }
}

const makeView = (doc: Document) =>
  ({
    book: { sections: [{ createDocument: async () => doc }], dir: 'ltr' },
    renderer: { getContents: () => [{ doc, index: 0 }], primaryIndex: 0, goTo: vi.fn() },
    getCFI: () => 'cfi',
    resolveCFI: () => ({ index: 0, anchor: () => null }),
    language: { isCJK: false },
    tts: null,
  }) as never;

const makeController = async () => {
  const doc = document.implementation.createHTMLDocument('edge-resume');
  doc.body.innerHTML = '<p>First sentence. Second sentence.</p>';
  const controller = new TTSController(null, makeView(doc));
  await controller.init();
  await controller.initViewTTS();
  return controller;
};

const startPlayback = async (controller: TTSController) => {
  const view = controller.view as unknown as {
    tts: { start: () => string | undefined } | null;
  };
  await controller.speak(view.tts!.start()!);
  await vi.waitFor(() => expect(FakeAudio.instances.some((audio) => audio.playing)).toBe(true));
  return FakeAudio.instances[FakeAudio.instances.length - 1]!;
};

const collectErrors = (controller: TTSController) => {
  const errors: string[] = [];
  controller.addEventListener('tts-error', (event) => {
    errors.push((event as CustomEvent<{ message: string }>).detail.message);
  });
  return errors;
};

beforeEach(() => {
  localStorage.clear();
  edge.audioUrls = 0;
  FakeAudio.instances = [];
  vi.stubGlobal('Audio', FakeAudio);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('EdgeTTSClient resume safety', () => {
  it('restarts after a rate change without resuming the stopped audio element', async () => {
    const controller = await makeController();
    expect(controller.ttsClient.name).toBe('edge-tts');
    const audio = await startPlayback(controller);

    await controller.pause();
    expect(controller.state).toBe('paused');
    expect(audio.getAttribute('src')).toBeTruthy();

    const errors = collectErrors(controller);
    await controller.setRate(1.5);
    expect(controller.state).toBe('setrate-paused');

    const urlsBefore = edge.audioUrls;
    await controller.start();
    await vi.waitFor(() => expect(controller.state).toBe('playing'));
    await vi.waitFor(() => expect(edge.audioUrls).toBeGreaterThan(urlsBefore));

    expect(errors).toEqual([]);
    expect(audio.playCalls).toBeGreaterThanOrEqual(2);
    await controller.shutdown();
  });

  it('restarts with Edge after clearing BYOK leaves an empty paused source', async () => {
    const controller = await makeController();
    const audio = await startPlayback(controller);
    const errors = collectErrors(controller);

    expect(await controller.applyOpenAICompatibleConfig(CONFIG)).toBe(true);
    expect(controller.state).toBe('setvoice-paused');
    expect(audio.getAttribute('src')).toBe('');

    expect(await controller.applyOpenAICompatibleConfig(null)).toBe(false);
    expect(controller.ttsClient.name).toBe('edge-tts');
    expect(controller.state).toBe('setvoice-paused');
    // The client itself must also refuse to play a detached source.
    expect(await controller.ttsEdgeClient.resume()).toBe(false);

    const urlsBefore = edge.audioUrls;
    await controller.start();
    await vi.waitFor(() => expect(controller.state).toBe('playing'));
    await vi.waitFor(() => expect(edge.audioUrls).toBeGreaterThan(urlsBefore));

    expect(errors).toEqual([]);
    await controller.shutdown();
  });

  it('stays with Edge when BYOK validation fails and still restarts', async () => {
    const controller = await makeController();
    await startPlayback(controller);
    const errors = collectErrors(controller);

    expect(
      await controller.applyOpenAICompatibleConfig({ ...CONFIG, baseUrl: 'ftp://invalid' }),
    ).toBe(false);
    expect(controller.ttsClient.name).toBe('edge-tts');
    expect(controller.state).toBe('setvoice-paused');

    const urlsBefore = edge.audioUrls;
    await controller.start();
    await vi.waitFor(() => expect(controller.state).toBe('playing'));
    await vi.waitFor(() => expect(edge.audioUrls).toBeGreaterThan(urlsBefore));

    expect(errors).toEqual([]);
    await controller.shutdown();
  });
});
