import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, screen, fireEvent, act } from '@testing-library/react';

const media = vi.hoisted(() => ({
  session: {
    metadata: null as unknown,
    playbackState: 'none',
    setActionHandler: vi.fn(),
  },
}));

vi.mock('@/libs/mediaSession', () => ({
  getMediaSession: () => media.session,
  bindTTSMediaSessionActions: vi.fn(),
  deactivateTTSMediaSession: vi.fn(async () => {}),
  updateTTSMediaSessionMetadata: vi.fn(async () => {}),
  updateTTSMediaSessionPlaybackState: vi.fn(async () => {}),
  TauriMediaSession: class {},
}));

const nav = vi.hoisted(() => ({
  router: { push: vi.fn() },
}));

vi.mock('next/navigation', () => ({
  useRouter: () => nav.router,
}));

vi.mock('@/utils/nav', () => ({
  navigateToReader: vi.fn(),
}));

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (key: string) => key,
}));

import MiniAudioPlayer from '@/components/MiniAudioPlayer';
import TTSLyricsView from '@/app/reader/components/tts/TTSLyricsView';
import { useTtsPlayerStore } from '@/store/ttsPlayerStore';
import { navigateToReader } from '@/utils/nav';

class FakeController extends EventTarget {
  state = 'playing';
  shutdown = vi.fn(async () => {});
  pause = vi.fn(async () => {
    this.state = 'paused';
    this.dispatchEvent(new CustomEvent('tts-state-change', { detail: { state: 'paused' } }));
  });
  resume = vi.fn(async () => {
    this.state = 'playing';
    this.dispatchEvent(new CustomEvent('tts-state-change', { detail: { state: 'playing' } }));
  });
  start = vi.fn(async () => {
    this.state = 'playing';
    this.dispatchEvent(new CustomEvent('tts-state-change', { detail: { state: 'playing' } }));
  });
  stop = vi.fn(async () => {});
  setRate = vi.fn(async () => {});
  forward = vi.fn(async () => {});
  backward = vi.fn(async () => {});
  speakSentenceAt = vi.fn(async () => true);
  detachView = vi.fn();

  lyrics = {
    sectionIndex: 0,
    sentences: ['First sentence.', 'Second sentence.', 'Third sentence.'],
    currentIndex: 0,
  };

  getLyrics = vi.fn(() => ({ ...this.lyrics }));
}

const BOOK_KEY = 'hash1-view1';
const BOOK = {
  bookKey: BOOK_KEY,
  bookHash: 'hash1',
  title: 'Background Book',
  author: 'Author',
  coverUrl: '/cover.png',
};

const claim = (controller: FakeController) => {
  useTtsPlayerStore.getState().claimSession({
    book: BOOK,
    controller: controller as never,
    sentences: controller.lyrics.sentences,
    currentIndex: controller.lyrics.currentIndex,
    sectionIndex: 0,
    rate: 1,
    voiceId: 'voice',
    voiceLang: 'en',
  });
};

const resetStore = async () => {
  const session = useTtsPlayerStore.getState().session;
  if (session) {
    await useTtsPlayerStore.getState().stop();
  }
  useTtsPlayerStore.setState({ session: null, attachedReaderBookKey: null });
};

beforeEach(() => {
  vi.clearAllMocks();
  // jsdom does not implement smooth scrolling.
  HTMLElement.prototype.scrollIntoView = vi.fn();
});

afterEach(async () => {
  cleanup();
  await resetStore();
});

describe('ttsPlayerStore and MiniAudioPlayer', () => {
  it('hides the mini player inside the matching reader and shows it after detaching', async () => {
    const controller = new FakeController();
    claim(controller);
    const { rerender } = render(<MiniAudioPlayer />);
    expect(screen.queryByTestId('mini-audio-player')).toBeNull();

    await act(async () => {
      useTtsPlayerStore.getState().detachToBackground(BOOK_KEY);
    });
    rerender(<MiniAudioPlayer />);

    expect(screen.getByTestId('mini-audio-player')).toBeTruthy();
    expect(screen.getByText('Background Book')).toBeTruthy();
    expect(screen.getByText('First sentence.')).toBeTruthy();
    expect(controller.detachView).toHaveBeenCalledTimes(1);
  });

  it('dispatches play, pause, previous, next and stop to the session', async () => {
    const controller = new FakeController();
    claim(controller);
    await act(async () => {
      useTtsPlayerStore.getState().detachToBackground(BOOK_KEY);
    });
    render(<MiniAudioPlayer />);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
    });
    expect(controller.pause).toHaveBeenCalledTimes(1);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    });
    expect(controller.resume).toHaveBeenCalledTimes(1);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Previous Sentence' }));
      fireEvent.click(screen.getByRole('button', { name: 'Next Sentence' }));
    });
    expect(controller.backward).toHaveBeenCalledWith(true);
    expect(controller.forward).toHaveBeenCalledWith(true);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Stop reading aloud' }));
    });
    expect(controller.shutdown).toHaveBeenCalledTimes(1);
    expect(useTtsPlayerStore.getState().session).toBeNull();

    const { deactivateTTSMediaSession } = await import('@/libs/mediaSession');
    expect(deactivateTTSMediaSession).toHaveBeenCalled();
  });

  it('replays a sentence-paused session instead of resuming dead audio', async () => {
    const controller = new FakeController();
    controller.state = 'stop-paused';
    claim(controller);
    await act(async () => {
      useTtsPlayerStore.getState().detachToBackground(BOOK_KEY);
    });
    render(<MiniAudioPlayer />);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    });

    expect(controller.start).toHaveBeenCalledTimes(1);
    expect(controller.resume).not.toHaveBeenCalled();
  });

  it('cycles the playback rate from the mini player', async () => {
    const controller = new FakeController();
    claim(controller);
    await act(async () => {
      useTtsPlayerStore.getState().detachToBackground(BOOK_KEY);
    });
    render(<MiniAudioPlayer />);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Playback Speed' }));
    });

    expect(controller.setRate).toHaveBeenCalledWith(1.25);
    expect(useTtsPlayerStore.getState().session?.rate).toBe(1.25);
  });

  it('opens the reader for the background session', async () => {
    const controller = new FakeController();
    claim(controller);
    await act(async () => {
      useTtsPlayerStore.getState().detachToBackground(BOOK_KEY);
    });
    render(<MiniAudioPlayer />);

    fireEvent.click(screen.getAllByRole('button', { name: /Open Book/ })[0]!);

    expect(navigateToReader).toHaveBeenCalledWith(nav.router, ['hash1']);
  });
});

describe('TTSLyricsView', () => {
  it('highlights the current sentence and follows tts-speak-mark', async () => {
    const controller = new FakeController();
    claim(controller);
    render(<TTSLyricsView bookKey={BOOK_KEY} />);

    expect(screen.getByTestId('tts-lyrics-active').textContent).toBe('First sentence.');

    controller.lyrics.currentIndex = 2;
    await act(async () => {
      controller.dispatchEvent(
        new CustomEvent('tts-speak-mark', { detail: { text: 'Third sentence.' } }),
      );
    });

    expect(screen.getByTestId('tts-lyrics-active').textContent).toBe('Third sentence.');
    expect(HTMLElement.prototype.scrollIntoView).toHaveBeenCalledWith({
      block: 'center',
      behavior: 'smooth',
    });
  });

  it('jumps playback to the tapped sentence', async () => {
    const controller = new FakeController();
    claim(controller);
    render(<TTSLyricsView bookKey={BOOK_KEY} />);

    await act(async () => {
      fireEvent.click(screen.getByText('Second sentence.'));
    });

    expect(controller.speakSentenceAt).toHaveBeenCalledWith(1);
    expect(useTtsPlayerStore.getState().session?.status).toBe('playing');
    expect(useTtsPlayerStore.getState().session?.currentIndex).toBe(1);
  });
});
