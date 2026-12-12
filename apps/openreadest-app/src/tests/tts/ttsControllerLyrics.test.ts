import { describe, it, expect, vi } from 'vitest';
import { TTSController } from '@/services/tts/TTSController';
import type { TTSClient } from '@/services/tts/TTSClient';
import type { TTSGranularity } from '@/services/tts/types';

// jsdom does not implement CSS.escape, which foliate's TTS uses for mark ids.
if (typeof globalThis.CSS === 'undefined') {
  (globalThis as unknown as { CSS: { escape: (value: string) => string } }).CSS = {
    escape: (value: string) => value,
  };
}

const makeView = (doc: Document) =>
  ({
    book: { sections: [{ createDocument: async () => doc }], dir: 'ltr' },
    renderer: {
      getContents: () => [{ doc, index: 0 }],
      primaryIndex: 0,
      goTo: vi.fn(),
    },
    getCFI: () => 'cfi',
    resolveCFI: () => ({ index: 0, anchor: () => null }),
    language: { isCJK: false },
    tts: null,
  }) as never;

const makeClient = (): TTSClient => ({
  name: 'fake-tts',
  initialized: true,
  init: vi.fn(async () => true),
  shutdown: vi.fn(async () => {}),
  speak: vi.fn(async function* () {
    // Stop after the first chunk so the controller does not auto-advance the
    // whole section during the test.
    yield { code: 'error' as const, message: 'test-stop' };
  }),
  pause: vi.fn(async () => true),
  resume: vi.fn(async () => true),
  stop: vi.fn(async () => {}),
  setPrimaryLang: vi.fn(),
  setRate: vi.fn(async () => {}),
  setPitch: vi.fn(async () => {}),
  setVoice: vi.fn(async () => {}),
  getAllVoices: vi.fn(async () => []),
  getVoices: vi.fn(async () => []),
  getGranularities: () => ['sentence'] as TTSGranularity[],
  getVoiceId: () => 'fake-voice',
  getSpeakingLang: () => 'en',
});

const makeDoc = () => {
  const doc = document.implementation.createHTMLDocument('lyrics');
  doc.body.innerHTML = '<p>First sentence. Second sentence.</p><p>Third sentence.</p>';
  return doc;
};

describe('TTSController lyrics and headless playback', () => {
  it('enumerates the current section and jumps to a tapped sentence', async () => {
    const doc = makeDoc();
    const controller = new TTSController(null, makeView(doc));
    const client = makeClient();
    controller.ttsClient = client;

    await controller.initViewTTS();
    const lyrics = controller.getLyrics();
    expect(lyrics?.sentences).toEqual(['First sentence.', 'Second sentence.', 'Third sentence.']);

    const marks: string[] = [];
    controller.addEventListener('tts-speak-mark', (event) => {
      marks.push((event as CustomEvent<{ text: string }>).detail.text);
    });

    await controller.speakSentenceAt(1);
    await vi.waitFor(() => expect(client.speak).toHaveBeenCalled());
    await vi.waitFor(() => expect(marks).toContain('Second sentence.'));

    expect(controller.getLyrics()?.currentIndex).toBe(1);
    await controller.shutdown();
  });

  it('moves the lyric cursor on paused next/previous', async () => {
    const doc = makeDoc();
    const controller = new TTSController(null, makeView(doc));
    controller.ttsClient = makeClient();
    await controller.initViewTTS();
    await controller.speakSentenceAt(0);
    await vi.waitFor(() => expect(controller.getLyrics()?.currentIndex).toBe(0));

    controller.state = 'paused';
    await controller.forward(true);
    expect(controller.getLyrics()?.currentIndex).toBe(1);

    await controller.backward(true);
    expect(controller.getLyrics()?.currentIndex).toBe(0);
    await controller.shutdown();
  });

  it('keeps lyrics and navigation available after the view is detached', async () => {
    const doc = makeDoc();
    const controller = new TTSController(null, makeView(doc));
    controller.ttsClient = makeClient();
    await controller.initViewTTS();

    expect(controller.isViewAttached).toBe(true);
    controller.detachView();
    expect(controller.isViewAttached).toBe(false);

    // view.close() nulls the public TTS handle; the controller keeps its own.
    const view = controller.view as unknown as { tts: unknown };
    view.tts = null;
    expect(controller.getLyrics()?.sentences).toHaveLength(3);
    await controller.shutdown();
  });
});
