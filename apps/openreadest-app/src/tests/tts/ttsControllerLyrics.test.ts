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
    resolveCFI: () => ({
      index: 0,
      anchor: (target: Document) => {
        const range = target.createRange();
        range.selectNodeContents(target.body);
        return range;
      },
    }),
    language: { isCJK: false },
    tts: null,
  }) as never;

const makeClient = (
  outcome: 'end' | 'error' | 'stall' = 'stall',
  supportsWords = false,
): TTSClient => ({
  name: 'fake-tts',
  initialized: true,
  init: vi.fn(async () => true),
  shutdown: vi.fn(async () => {}),
  speak: vi.fn(async function* () {
    if (outcome === 'stall') {
      // Leave the controller in 'playing' without auto-advancing the section.
      yield { code: 'boundary' as const, message: 'test-stall' };
      return;
    }
    yield { code: outcome, message: 'test-stop' };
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
  supportsWordBoundaries: () => supportsWords,
  getVoiceId: () => 'fake-voice',
  getSpeakingLang: () => 'en',
});

const makeDoc = () => {
  const doc = document.implementation.createHTMLDocument('lyrics');
  doc.body.innerHTML = '<p>First sentence. Second sentence.</p><p>Third sentence.</p>';
  return doc;
};

const makeLongDoc = () => {
  const doc = document.implementation.createHTMLDocument('long-lyrics');
  doc.body.innerHTML =
    '<p>First sentence. Second sentence. Third sentence.</p><p>Fourth sentence.</p>';
  return doc;
};

const makeMultiSectionView = (docs: Document[]) => {
  let currentIndex = 0;
  const view = {
    book: { sections: docs.map((doc) => ({ createDocument: async () => doc })), dir: 'ltr' },
    renderer: {
      getContents: () => [{ doc: docs[currentIndex], index: currentIndex }],
      primaryIndex: 0,
      goTo: vi.fn(async ({ index }: { index: number }) => {
        currentIndex = index;
        view.renderer.primaryIndex = index;
      }),
    },
    getCFI: () => 'cfi',
    resolveCFI: () => ({
      index: currentIndex,
      anchor: (target: Document) => {
        const range = target.createRange();
        range.selectNodeContents(target.body);
        return range;
      },
    }),
    language: { isCJK: false },
    tts: null,
  };
  return view as never;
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

  it('pauses after one sentence in sentence mode and replays it on start', async () => {
    const doc = makeDoc();
    const controller = new TTSController(null, makeView(doc));
    const client = makeClient('end');
    controller.ttsClient = client;
    await controller.initViewTTS();
    controller.setSentenceBySentence(true);

    const paused = vi.fn();
    controller.addEventListener('tts-sentence-paused', paused);

    await controller.speakSentenceAt(0);
    await vi.waitFor(() => expect(controller.state).toBe('stop-paused'));
    expect(paused).toHaveBeenCalled();

    const calls = vi.mocked(client.speak).mock.calls;
    const playbackCall = calls.find((call) => call[2] === false);
    expect(playbackCall?.[3]).toEqual({ stopAfterFirstMark: true });

    const callsBefore = calls.length;
    await controller.start();
    await vi.waitFor(() =>
      expect(vi.mocked(client.speak).mock.calls.length).toBeGreaterThan(callsBefore),
    );
    const replayCall = vi
      .mocked(client.speak)
      .mock.calls.find((call) => call[2] === false && call[0].includes('First sentence.'));
    expect(replayCall).toBeTruthy();
    await controller.shutdown();
  });

  it('starts an A-B loop and returns to A after reaching B', async () => {
    const doc = makeDoc();
    const controller = new TTSController(null, makeView(doc));
    const client = makeClient('end');
    controller.ttsClient = client;
    await controller.initViewTTS();
    controller.setSentenceBySentence(true);

    await controller.speakSentenceAt(0);
    await vi.waitFor(() => expect(controller.state).toBe('stop-paused'));
    expect(controller.setABStart()).toBe(true);

    await controller.speakSentenceAt(1);
    await vi.waitFor(() => expect(controller.state).toBe('stop-paused'));
    expect(controller.setABEnd()).toBe(true);
    controller.setABLoopCount(1);

    const callsBefore = vi.mocked(client.speak).mock.calls.length;
    expect(controller.startABLoop()).toBe(true);
    expect(controller.getABLoopState().state).toBe('looping');

    await vi.waitFor(() =>
      expect(vi.mocked(client.speak).mock.calls.length).toBeGreaterThan(callsBefore + 1),
    );
    await vi.waitFor(() => expect(controller.state).toBe('stop-paused'));
    expect(controller.getABLoopState().state).toBe('idle');

    const texts = vi
      .mocked(client.speak)
      .mock.calls.filter((call) => call[2] === false)
      .map((call) => String(call[0]));
    expect(texts.some((text) => text.includes('First sentence.'))).toBe(true);
    expect(texts.some((text) => text.includes('Second sentence.'))).toBe(true);
    await controller.shutdown();
    expect(controller.getABLoopState().state).toBe('idle');
  });

  it('rebases to A when an A-B loop starts during playback', async () => {
    const doc = makeDoc();
    const controller = new TTSController(null, makeView(doc));
    const client = makeClient('stall');
    controller.ttsClient = client;
    await controller.initViewTTS();

    await controller.speakSentenceAt(0);
    await vi.waitFor(() => expect(controller.getLyrics()?.currentIndex).toBe(0));
    expect(controller.state).toBe('playing');
    expect(controller.setABStart()).toBe(true);

    await controller.speakSentenceAt(1);
    await vi.waitFor(() => expect(controller.getLyrics()?.currentIndex).toBe(1));
    expect(controller.setABEnd()).toBe(true);

    const callsBefore = vi.mocked(client.speak).mock.calls.length;
    expect(controller.startABLoop()).toBe(true);
    await vi.waitFor(() =>
      expect(vi.mocked(client.speak).mock.calls.length).toBeGreaterThan(callsBefore),
    );
    const lastPlayback = vi
      .mocked(client.speak)
      .mock.calls.filter((call) => call[2] === false)
      .at(-1);
    expect(String(lastPlayback?.[0])).toContain('First sentence.');
    await controller.shutdown();
  });

  it('continues with the next sentence after an A-B loop finishes mid-paragraph', async () => {
    const doc = makeLongDoc();
    const controller = new TTSController(null, makeView(doc));
    const client = makeClient('end');
    controller.ttsClient = client;
    await controller.initViewTTS();
    controller.setSentenceBySentence(true);

    await controller.speakSentenceAt(0);
    await vi.waitFor(() => expect(controller.state).toBe('stop-paused'));
    expect(controller.setABStart()).toBe(true);

    await controller.speakSentenceAt(1);
    await vi.waitFor(() => expect(controller.state).toBe('stop-paused'));
    expect(controller.setABEnd()).toBe(true);
    controller.setABLoopCount(1);
    controller.setSentenceBySentence(false);

    expect(controller.startABLoop()).toBe(true);
    await vi.waitFor(() => {
      const texts = vi
        .mocked(client.speak)
        .mock.calls.filter((call) => call[2] === false)
        .map((call) => String(call[0]));
      expect(texts.some((text) => text.includes('Fourth sentence.'))).toBe(true);
    });

    const texts = vi
      .mocked(client.speak)
      .mock.calls.filter((call) => call[2] === false)
      .map((call) => String(call[0]));
    const third = texts.findIndex((text) => text.includes('Third sentence.'));
    const fourth = texts.findIndex((text) => text.includes('Fourth sentence.'));
    expect(third).toBeGreaterThanOrEqual(0);
    expect(fourth).toBeGreaterThan(third);
    await controller.shutdown();
  });

  it('advances sentence practice into the next section instead of dead-ending', async () => {
    const first = document.implementation.createHTMLDocument('section-one');
    first.body.innerHTML = '<p>Alpha starts here. Beta goes there.</p>';
    const second = document.implementation.createHTMLDocument('section-two');
    second.body.innerHTML = '<p>Beta one.</p>';
    const controller = new TTSController(null, makeMultiSectionView([first, second]));
    const client = makeClient('end');
    controller.ttsClient = client;
    await controller.initViewTTS();
    controller.setSentenceBySentence(true);

    await controller.speakSentenceAt(1);
    await vi.waitFor(() => expect(controller.state).toBe('stop-paused'));
    await controller.forward(true);

    await vi.waitFor(() => {
      const texts = vi
        .mocked(client.speak)
        .mock.calls.filter((call) => call[2] === false)
        .map((call) => String(call[0]));
      expect(texts.some((text) => text.includes('Beta one.'))).toBe(true);
    });
    await vi.waitFor(() => expect(controller.state).toBe('stop-paused'));
    expect(controller.getLyrics()?.sectionIndex).toBe(1);
    await controller.shutdown();
  });

  it('surfaces playback errors and leaves the playing state', async () => {
    const doc = makeDoc();
    const controller = new TTSController(null, makeView(doc));
    const client = makeClient('error');
    controller.ttsClient = client;
    await controller.initViewTTS();

    const errors: string[] = [];
    controller.addEventListener('tts-error', (event) => {
      errors.push((event as CustomEvent<{ message: string }>).detail.message);
    });

    await controller.speakSentenceAt(0);
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(controller.state).toBe('stopped');
    expect(errors[0]).toBe('test-stop');
    await controller.shutdown();
  });

  it('prepares and dispatches word ranges for supporting clients', async () => {
    const doc = makeDoc();
    const controller = new TTSController(null, makeView(doc));
    const client = makeClient('end', true);
    controller.ttsClient = client;
    await controller.initViewTTS();
    controller.setSentenceBySentence(true);

    await controller.speakSentenceAt(0);
    await vi.waitFor(() => expect(controller.state).toBe('stop-paused'));

    const words: Range[] = [];
    controller.addEventListener('tts-highlight-word', (event) => {
      words.push((event as CustomEvent<Range>).detail);
    });
    controller.prepareSpeakWords(['First', 'sentence']);
    expect(words).toHaveLength(1);
    controller.dispatchSpeakWord(1);
    expect(words).toHaveLength(2);

    // Rewritten text that does not map onto the rendered sentence must fall
    // back to the sentence highlight, not leave a stale word/previous mark.
    controller.prepareSpeakWords(['unmatched']);
    expect(words).toHaveLength(2);
    await controller.shutdown();
  });
});
