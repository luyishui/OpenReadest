import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import { render, cleanup, act, screen, fireEvent } from '@testing-library/react';
import { eventDispatcher } from '@/utils/event';

type Handler = () => void;

const state = vi.hoisted(() => ({
  appService: { isMobile: false, isIOSApp: false, hasSafeAreaInset: false } as object,
  session: null as unknown,
  controllers: [] as unknown[],
  // Hold the artwork fetch / controller init open to land a stop mid-start.
  imageGate: null as Promise<void> | null,
  initGate: null as Promise<void> | null,
  setTTSEnabled: null as unknown as (key: string, enabled: boolean) => void,
  view: { tts: { from: () => '<speak>hi</speak>' }, deselect: vi.fn(), isConnected: true },
  viewSettings: {
    ttsLocation: '',
    ttsHighlightOptions: { style: 'highlight', color: '#ffff00' },
    isEink: false,
    ttsRate: 1,
    showTTSBar: false,
    rtl: false,
  },
}));

vi.mock('@/libs/mediaSession', () => {
  class TauriMediaSession {
    handlers: Record<string, Handler> = {};
    setActive = vi.fn(async (_s: { active: boolean }) => {});
    updateMetadata = vi.fn(async () => {});
    updatePlaybackState = vi.fn(async () => {});
    setActionHandler(action: string, handler: Handler | null) {
      if (handler) this.handlers[action] = handler;
      else delete this.handlers[action];
    }
  }
  return {
    TauriMediaSession,
    getMediaSession: () => state.session,
    bindTTSMediaSessionActions: vi.fn(),
    deactivateTTSMediaSession: vi.fn(async () => {}),
    updateTTSMediaSessionMetadata: vi.fn(async () => {}),
    updateTTSMediaSessionPlaybackState: vi.fn(async () => {}),
  };
});

vi.mock('@/services/tts', () => {
  class TTSController extends EventTarget {
    state = 'playing';
    init = vi.fn(async () => {
      if (state.initGate) await state.initGate;
    });
    initViewTTS = vi.fn(async () => {});
    setLang = vi.fn();
    setRate = vi.fn(async () => {});
    speak = vi.fn(async () => {});
    setTargetLang = vi.fn();
    getSpeakingLang = vi.fn(() => 'en');
    start = vi.fn(async () => {});
    stop = vi.fn(async () => {});
    pause = vi.fn(async () => {});
    resume = vi.fn(async () => {});
    shutdown = vi.fn(async () => {});
    constructor() {
      super();
      state.controllers.push(this);
    }
  }
  return { TTSController, SILENCE_DATA: '' };
});

vi.mock('@/context/EnvContext', () => ({ useEnv: () => ({ appService: state.appService }) }));
vi.mock('@/context/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('@/store/themeStore', () => ({ useThemeStore: () => ({ isDarkMode: false }) }));
vi.mock('@/store/settingsStore', () => ({
  useSettingsStore: () => ({ settings: { alwaysInForeground: false } }),
}));
vi.mock('@/store/bookDataStore', () => ({
  useBookDataStore: () => ({
    getBookData: () => ({
      book: {
        hash: 'book1',
        title: 'T',
        author: 'A',
        coverImageUrl: '',
        format: 'EPUB',
        primaryLanguage: 'en',
      },
    }),
  }),
}));
vi.mock('@/store/readerStore', () => ({
  useReaderStore: () => ({
    hoveredBookKey: '',
    getView: () => state.view,
    getProgress: () => ({ range: {}, location: '', sectionLabel: 'S' }),
    getViewSettings: () => state.viewSettings,
    setViewSettings: vi.fn(),
    setTTSEnabled: state.setTTSEnabled,
  }),
}));
vi.mock('@/store/proofreadStore', () => ({
  useProofreadStore: () => ({ getMergedRules: () => [] }),
}));
vi.mock('@/services/transformers/proofread', () => ({
  proofreadTransformer: { transform: vi.fn() },
}));
vi.mock('@/hooks/useTranslation', () => ({ useTranslation: () => (s: string) => s }));
vi.mock('@/hooks/useResponsiveSize', () => ({ useResponsiveSize: (n: number) => n }));
vi.mock('@/hooks/useTtsStatsRecorder', () => ({ useTtsStatsRecorder: () => {} }));
vi.mock('@/utils/image', () => ({
  fetchImageAsBase64: async () => {
    if (state.imageGate) await state.imageGate;
    return 'data:image/png;base64,';
  },
}));
vi.mock('@/utils/bridge', () => ({ invokeUseBackgroundAudio: vi.fn(async () => {}) }));
vi.mock('@/utils/cfi', () => ({ isCfiInLocation: () => false }));
vi.mock('@/utils/ssml', () => ({ parseSSMLLang: () => 'en' }));
vi.mock('@/utils/misc', () => ({ getLocale: () => 'en' }));
vi.mock('@/utils/sel', () => ({ getPopupPosition: () => ({}) }));
vi.mock('@/components/Overlay', () => ({ Overlay: () => null }));
vi.mock('@/components/Popup', async () => {
  const React = await import('react');
  return {
    default: ({ children }: { children?: React.ReactNode }) =>
      React.createElement('div', null, children),
  };
});
vi.mock('@/app/reader/components/tts/TTSPanel', async () => {
  const React = await import('react');
  return {
    default: (props: { isPlaying: boolean; onTogglePlay: () => void }) =>
      React.createElement(
        'div',
        { 'data-testid': 'tts-panel', 'data-playing': String(props.isPlaying) },
        React.createElement('button', {
          'data-testid': 'toggle-play',
          onClick: props.onTogglePlay,
        }),
      ),
  };
});
vi.mock('@/app/reader/components/tts/TTSIcon', async () => {
  const React = await import('react');
  return {
    default: (props: { isPlaying: boolean; onClick: () => void }) =>
      React.createElement('button', {
        'data-testid': 'tts-icon',
        'data-playing': String(props.isPlaying),
        onClick: props.onClick,
      }),
  };
});
vi.mock('@/app/reader/components/tts/TTSBar', () => ({ default: () => null }));

import TTSControl from '@/app/reader/components/tts/TTSControl';
import { TauriMediaSession } from '@/libs/mediaSession';
import type { MediaSessionState } from '@/libs/mediaSession';
import { useTtsPlayerStore } from '@/store/ttsPlayerStore';
import { TTSController } from '@/services/tts';

const KEY = 'book1-view1';
const insets = { top: 0, right: 0, bottom: 0, left: 0 };

// The mocked classes above: only the members the assertions read.
interface FakeSession {
  handlers: Record<string, Handler>;
  setActive: Mock<(s: MediaSessionState) => Promise<void>>;
  updatePlaybackState: Mock<(s: { playing: boolean }) => Promise<void>>;
}
interface FakeController extends EventTarget {
  state: string;
  pause: Mock<() => Promise<void>>;
  resume: Mock<() => Promise<void>>;
  start: Mock<() => Promise<void>>;
  speak: Mock<(ssml: string, oneTime?: boolean) => Promise<void>>;
  shutdown: Mock<() => Promise<void>>;
}

const session = () => state.session as FakeSession;
const lastController = () => state.controllers[state.controllers.length - 1] as FakeController;
const deinitCalls = () => session().setActive.mock.calls.filter(([s]) => !s.active).length;

const speak = () => act(async () => eventDispatcher.dispatch('tts-speak', { bookKey: KEY }));
const stop = () => act(async () => eventDispatcher.dispatch('tts-stop', { bookKey: KEY }));

beforeEach(() => {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as never;
  state.session = new TauriMediaSession();
  state.controllers = [];
  state.imageGate = null;
  state.initGate = null;
  state.setTTSEnabled = vi.fn();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(async () => {
  cleanup();
  await act(async () => {
    await useTtsPlayerStore.getState().stop();
  });
  vi.restoreAllMocks();
});

describe('TTSControl media session lifecycle', () => {
  it('activates the session when speaking starts', async () => {
    render(<TTSControl bookKey={KEY} gridInsets={insets} />);
    await speak();
    expect(session().setActive).toHaveBeenCalledWith(expect.objectContaining({ active: true }));
    expect(deinitCalls()).toBe(0);
  });

  it('releases a background session before activating the new reader session', async () => {
    const order: string[] = [];
    const backgroundKey = 'otherbook-view9';
    const oldController = new TTSController(null, state.view as never);
    useTtsPlayerStore.getState().claimSession({
      book: {
        bookKey: backgroundKey,
        bookHash: 'otherbook',
        title: 'Other',
        author: 'A',
        coverUrl: '',
      },
      controller: oldController,
      sentences: [],
      currentIndex: 0,
      sectionIndex: 0,
      rate: 1,
      voiceId: '',
      voiceLang: 'en',
    });
    useTtsPlayerStore.getState().detachToBackground(backgroundKey, {
      mediaSession: state.session as never,
    });

    session().setActive.mockImplementation(async (s) => {
      if (s.active) order.push('activate');
    });
    const media = await import('@/libs/mediaSession');
    vi.mocked(media.deactivateTTSMediaSession).mockImplementationOnce(async () => {
      order.push('deactivate');
    });

    render(<TTSControl bookKey={KEY} gridInsets={insets} />);
    await speak();

    expect(oldController.shutdown as unknown as Mock).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['deactivate', 'activate']);
    const activeSession = useTtsPlayerStore.getState().session;
    expect(activeSession?.controller).toBe(lastController());
    expect(activeSession?.detached).toBe(false);
  });

  it('hands the live session to the global player on unmount', async () => {
    const { unmount } = render(<TTSControl bookKey={KEY} gridInsets={insets} />);
    await speak();
    const controller = lastController();
    unmount();
    await act(async () => {});
    expect(controller.shutdown).not.toHaveBeenCalled();
    expect(deinitCalls()).toBe(0);
    const session = useTtsPlayerStore.getState().session;
    expect(session?.controller).toBe(controller);
    expect(session?.detached).toBe(true);
  });

  it('deactivates on Close/Back (tts-stop)', async () => {
    render(<TTSControl bookKey={KEY} gridInsets={insets} />);
    await speak();
    await stop();
    expect(lastController().shutdown).toHaveBeenCalledTimes(1);
    expect(deinitCalls()).toBe(1);
    expect(state.setTTSEnabled).toHaveBeenLastCalledWith(KEY, false);
  });

  it('treats a range-less tts-speak with a live controller as toggle-off', async () => {
    render(<TTSControl bookKey={KEY} gridInsets={insets} />);
    await speak();
    await speak();
    expect(state.controllers).toHaveLength(1);
    expect(lastController().shutdown).toHaveBeenCalledTimes(1);
    expect(deinitCalls()).toBe(1);
  });

  it('stops on the MediaSession stop action', async () => {
    render(<TTSControl bookKey={KEY} gridInsets={insets} />);
    await speak();
    await act(async () => session().handlers['stop']!());
    expect(lastController().shutdown).toHaveBeenCalledTimes(1);
    expect(lastController().pause).not.toHaveBeenCalled();
    expect(deinitCalls()).toBe(1);
  });

  it('stops at end of book', async () => {
    render(<TTSControl bookKey={KEY} gridInsets={insets} />);
    await speak();
    await act(async () => {
      lastController().dispatchEvent(new CustomEvent('tts-end'));
    });
    expect(lastController().shutdown).toHaveBeenCalledTimes(1);
    expect(deinitCalls()).toBe(1);
  });

  it('keeps the session on pause', async () => {
    render(<TTSControl bookKey={KEY} gridInsets={insets} />);
    await speak();
    await act(async () => session().handlers['pause']!());
    expect(lastController().pause).toHaveBeenCalledTimes(1);
    expect(lastController().shutdown).not.toHaveBeenCalled();
    expect(deinitCalls()).toBe(0);
  });

  it('is safe to stop twice and to unmount after a stop', async () => {
    const { unmount } = render(<TTSControl bookKey={KEY} gridInsets={insets} />);
    await speak();
    await stop();
    await stop();
    unmount();
    await act(async () => {});
    expect(deinitCalls()).toBe(1);
  });

  it('does nothing when the session was never activated', async () => {
    const { unmount } = render(<TTSControl bookKey={KEY} gridInsets={insets} />);
    await stop();
    unmount();
    await act(async () => {});
    expect(session().setActive).not.toHaveBeenCalled();
  });

  it('is a no-op on platforms without a media session', async () => {
    state.session = null;
    const { unmount } = render(<TTSControl bookKey={KEY} gridInsets={insets} />);
    await speak();
    await stop();
    unmount();
    await act(async () => {});
    expect(state.controllers).toHaveLength(1);
    expect(lastController().shutdown).toHaveBeenCalledTimes(1);
  });

  it('drops a start that was stopped while the artwork loaded', async () => {
    let release!: () => void;
    state.imageGate = new Promise<void>((r) => (release = r));
    render(<TTSControl bookKey={KEY} gridInsets={insets} />);
    act(() => {
      void eventDispatcher.dispatch('tts-speak', { bookKey: KEY });
    });
    await stop();
    await act(async () => release());
    expect(state.controllers).toHaveLength(0);
    expect(session().setActive).not.toHaveBeenCalled();
    expect(state.setTTSEnabled).not.toHaveBeenCalledWith(KEY, true);
  });

  it('ends stopped after a double tap during controller init', async () => {
    let release!: () => void;
    state.initGate = new Promise<void>((r) => (release = r));
    render(<TTSControl bookKey={KEY} gridInsets={insets} />);
    act(() => {
      void eventDispatcher.dispatch('tts-speak', { bookKey: KEY });
    });
    await act(async () => {
      await vi.waitFor(() => expect(state.controllers).toHaveLength(1));
    });
    await speak();
    await act(async () => release());
    expect(state.controllers).toHaveLength(1);
    expect(lastController().speak).not.toHaveBeenCalled();
    expect(lastController().shutdown).toHaveBeenCalled();
    expect(state.setTTSEnabled).toHaveBeenLastCalledWith(KEY, false);
    expect(state.setTTSEnabled).not.toHaveBeenCalledWith(KEY, true);
    expect(deinitCalls()).toBe(1);
  });

  it('hands a live session to the global player when the book view is closed', async () => {
    const view = state.view as { tts: unknown; isConnected: boolean };
    const originalTts = view.tts;
    render(<TTSControl bookKey={KEY} gridInsets={insets} />);
    await speak();
    const controller = lastController();

    // ReaderContent closes and removes the view before dispatching tts-stop.
    view.tts = null;
    view.isConnected = false;
    await stop();

    expect(controller.shutdown).not.toHaveBeenCalled();
    expect(deinitCalls()).toBe(0);
    const session = useTtsPlayerStore.getState().session;
    expect(session?.controller).toBe(controller);
    expect(session?.detached).toBe(true);

    view.tts = originalTts;
    view.isConnected = true;
    await act(async () => {
      await useTtsPlayerStore.getState().stop();
    });
  });

  it('syncs play/pause state from controller state events and pauses correctly', async () => {
    render(<TTSControl bookKey={KEY} gridInsets={insets} />);
    await speak();
    const controller = lastController();
    expect(screen.getByTestId('tts-icon').getAttribute('data-playing')).toBe('true');

    await act(async () => {
      controller.state = 'paused';
      controller.dispatchEvent(
        new CustomEvent('tts-state-change', { detail: { state: 'paused' } }),
      );
    });
    expect(screen.getByTestId('tts-icon').getAttribute('data-playing')).toBe('false');
    expect(session().updatePlaybackState).toHaveBeenCalledWith({ playing: false });

    fireEvent.click(screen.getByTestId('tts-icon'));
    expect(screen.getByTestId('tts-panel').getAttribute('data-playing')).toBe('false');
    await act(async () => {
      fireEvent.click(screen.getByTestId('toggle-play'));
    });
    expect(controller.resume).toHaveBeenCalledTimes(1);

    await act(async () => {
      controller.state = 'playing';
      controller.dispatchEvent(
        new CustomEvent('tts-state-change', { detail: { state: 'playing' } }),
      );
    });
    expect(screen.getByTestId('tts-icon').getAttribute('data-playing')).toBe('true');
    expect(session().updatePlaybackState).toHaveBeenCalledWith({ playing: true });
    await act(async () => {
      fireEvent.click(screen.getByTestId('toggle-play'));
    });
    expect(controller.pause).toHaveBeenCalledTimes(1);
  });

  it('starts playback after a BYOK config swap leaves a resumable state', async () => {
    render(<TTSControl bookKey={KEY} gridInsets={insets} />);
    await speak();
    const controller = lastController();

    await act(async () => {
      controller.state = 'setvoice-paused';
      controller.dispatchEvent(
        new CustomEvent('tts-state-change', { detail: { state: 'setvoice-paused' } }),
      );
    });
    expect(screen.getByTestId('tts-icon').getAttribute('data-playing')).toBe('false');
    expect(useTtsPlayerStore.getState().session?.status).toBe('paused');

    fireEvent.click(screen.getByTestId('tts-icon'));
    await act(async () => {
      fireEvent.click(screen.getByTestId('toggle-play'));
    });
    expect(controller.start).toHaveBeenCalledTimes(1);
    expect(controller.resume).not.toHaveBeenCalled();

    await act(async () => {
      controller.state = 'stopped';
      controller.dispatchEvent(
        new CustomEvent('tts-state-change', { detail: { state: 'stopped' } }),
      );
    });
    expect(screen.getByTestId('tts-icon').getAttribute('data-playing')).toBe('false');
    await act(async () => {
      fireEvent.click(screen.getByTestId('toggle-play'));
    });
    expect(controller.start).toHaveBeenCalledTimes(2);

    await act(async () => {
      controller.state = 'playing';
      controller.dispatchEvent(
        new CustomEvent('tts-state-change', { detail: { state: 'playing' } }),
      );
    });
    expect(useTtsPlayerStore.getState().session?.status).toBe('playing');
  });

  it('shows a sanitized error toast and stops on tts-error', async () => {
    render(<TTSControl bookKey={KEY} gridInsets={insets} />);
    await speak();
    const controller = lastController();
    const toast = vi.fn();
    eventDispatcher.on('toast', toast);

    await act(async () => {
      controller.dispatchEvent(
        new CustomEvent('tts-error', { detail: { message: '401 [redacted]' } }),
      );
    });

    expect(controller.shutdown).toHaveBeenCalledTimes(1);
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({
        detail: expect.objectContaining({ type: 'error' }),
      }),
    );
    await act(async () => {});
    expect(useTtsPlayerStore.getState().session).toBeNull();
    eventDispatcher.off('toast', toast);
  });

  it('restores the mini player after re-adopting and leaving a background session', async () => {
    const first = render(<TTSControl bookKey={KEY} gridInsets={insets} />);
    await speak();
    const controller = lastController();
    first.unmount();
    await act(async () => {});
    expect(useTtsPlayerStore.getState().session?.detached).toBe(true);
    expect(useTtsPlayerStore.getState().attachedReaderBookKey).toBeNull();

    const second = render(<TTSControl bookKey={KEY} gridInsets={insets} />);
    await act(async () => {});
    expect(useTtsPlayerStore.getState().attachedReaderBookKey).toBe(KEY);
    second.unmount();
    await act(async () => {});
    expect(useTtsPlayerStore.getState().attachedReaderBookKey).toBeNull();
    expect(useTtsPlayerStore.getState().session?.controller).toBe(controller);
    expect(controller.shutdown).not.toHaveBeenCalled();
  });

  it('does not steal a background session already attached to another pane', async () => {
    const controller = new TTSController(null, state.view as never);
    useTtsPlayerStore.getState().claimSession({
      book: {
        bookKey: 'book1-otherpane',
        bookHash: 'book1',
        title: 'T',
        author: 'A',
        coverUrl: '',
      },
      controller,
      sentences: [],
      currentIndex: 0,
      sectionIndex: 0,
      rate: 1,
      voiceId: '',
      voiceLang: 'en',
    });
    useTtsPlayerStore.getState().attachReader('book1-otherpane');

    render(<TTSControl bookKey={KEY} gridInsets={insets} />);
    await act(async () => {});
    expect(useTtsPlayerStore.getState().attachedReaderBookKey).toBe('book1-otherpane');
    expect(useTtsPlayerStore.getState().session?.book.bookKey).toBe('book1-otherpane');
  });
});
