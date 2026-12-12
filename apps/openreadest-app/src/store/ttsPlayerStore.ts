import { create } from 'zustand';

import {
  bindTTSMediaSessionActions,
  deactivateTTSMediaSession,
  getMediaSession,
  TTSMediaSession,
  updateTTSMediaSessionMetadata,
  updateTTSMediaSessionPlaybackState,
} from '@/libs/mediaSession';
import type { TTSController } from '@/services/tts/TTSController';

export type TTSPlayerStatus = 'playing' | 'paused' | 'stopped';

export interface TTSPlayerBook {
  bookKey: string;
  bookHash: string;
  title: string;
  author: string;
  coverUrl: string;
}

export interface TTSPlayerSession {
  book: TTSPlayerBook;
  controller: TTSController;
  status: TTSPlayerStatus;
  sentences: string[];
  currentIndex: number;
  sectionIndex: number;
  rate: number;
  voiceId: string;
  voiceLang: string;
  /** True once the reader view is gone and playback is headless. */
  detached: boolean;
}

export interface ClaimSessionOptions {
  book: TTSPlayerBook;
  controller: TTSController;
  sentences: string[];
  currentIndex: number;
  sectionIndex: number;
  rate: number;
  voiceId: string;
  voiceLang: string;
}

export interface DetachSessionOptions {
  mediaSession?: TTSMediaSession | null;
  keepAliveAudio?: HTMLAudioElement | null;
  teardown?: () => Promise<void> | void;
}

interface TTSPlayerState {
  session: TTSPlayerSession | null;
  /** bookKey whose reader UI is currently mounted and owns the controls. */
  attachedReaderBookKey: string | null;

  claimSession: (options: ClaimSessionOptions) => void;
  attachReader: (bookKey: string) => void;
  detachReader: (bookKey: string) => void;
  detachToBackground: (bookKey: string, options?: DetachSessionOptions) => void;
  setSentences: (sentences: string[], currentIndex: number, sectionIndex: number) => void;
  setRateValue: (rate: number) => void;
  setVoiceValue: (voiceId: string, voiceLang: string) => void;

  play: () => Promise<void>;
  pause: () => Promise<void>;
  togglePlay: () => Promise<void>;
  next: () => Promise<void>;
  previous: () => Promise<void>;
  seekToSentence: (index: number) => Promise<void>;
  setRate: (rate: number) => Promise<void>;
  stop: () => Promise<void>;
  clearSession: (bookKey?: string, releaseMedia?: boolean) => Promise<void>;

  getSessionByHash: (bookHash: string) => TTSPlayerSession | null;
  hasDetachedSession: (controller: TTSController) => boolean;
}

type ControllerListeners = {
  controller: TTSController;
  onState: (event: Event) => void;
  onMark: () => void;
  onEnd: () => void;
  onError: () => void;
};

let controllerListeners: ControllerListeners | null = null;
let mediaSession: TTSMediaSession | null = null;
let mediaSessionOwned = false;
let keepAliveAudio: HTMLAudioElement | null = null;
let teardownCallback: (() => Promise<void> | void) | null = null;

const bookHashFromKey = (bookKey: string): string => bookKey.split('-')[0] || bookKey;

const sentenceAt = (session: TTSPlayerSession | null): string => {
  if (!session) return '';
  return session.sentences[session.currentIndex] || session.book.title;
};

const unsubscribeController = () => {
  if (!controllerListeners) return;
  const { controller, onState, onMark, onEnd, onError } = controllerListeners;
  controller.removeEventListener('tts-state-change', onState);
  controller.removeEventListener('tts-speak-mark', onMark);
  controller.removeEventListener('tts-end', onEnd);
  controller.removeEventListener('tts-error', onError);
  controllerListeners = null;
};

const releaseKeepAlive = () => {
  if (!keepAliveAudio) return;
  try {
    keepAliveAudio.pause();
    keepAliveAudio.removeAttribute('src');
    keepAliveAudio.load();
  } catch {
    // The element may already be detached by the browser.
  }
  keepAliveAudio = null;
};

const syncMediaMetadata = () => {
  const session = useTtsPlayerStore.getState().session;
  if (!mediaSession || !mediaSessionOwned || !session) return;
  void updateTTSMediaSessionMetadata(mediaSession, {
    title: sentenceAt(session),
    artist: session.book.author || session.book.title,
    album: session.book.title,
    artwork: session.book.coverUrl || undefined,
  });
};

const syncMediaPlaybackState = (playing: boolean) => {
  if (!mediaSession || !mediaSessionOwned) return;
  void updateTTSMediaSessionPlaybackState(mediaSession, playing);
};

const releaseMediaSession = async () => {
  const session = mediaSession;
  mediaSession = null;
  mediaSessionOwned = false;
  if (!session) return;
  await deactivateTTSMediaSession(session);
};

const applyMediaSessionActions = () => {
  if (!mediaSession) return;
  bindTTSMediaSessionActions(mediaSession, {
    play: () => void useTtsPlayerStore.getState().play(),
    pause: () => void useTtsPlayerStore.getState().pause(),
    stop: () => void useTtsPlayerStore.getState().stop(),
    next: () => void useTtsPlayerStore.getState().next(),
    previous: () => void useTtsPlayerStore.getState().previous(),
    seekForward: () => void useTtsPlayerStore.getState().next(),
    seekBackward: () => void useTtsPlayerStore.getState().previous(),
  });
};

const subscribeController = (controller: TTSController) => {
  unsubscribeController();

  const onState = (event: Event) => {
    const { state } = (event as CustomEvent<{ state: string }>).detail;
    const session = useTtsPlayerStore.getState().session;
    if (!session || session.controller !== controller) return;

    let status: TTSPlayerStatus | null = null;
    if (state === 'playing') status = 'playing';
    else if (state.includes('paused')) status = 'paused';
    if (!status || status === session.status) return;

    useTtsPlayerStore.setState({ session: { ...session, status } });
    syncMediaPlaybackState(status === 'playing');
  };

  const onMark = () => {
    const state = useTtsPlayerStore.getState();
    const session = state.session;
    if (!session || session.controller !== controller) return;
    const lyrics = controller.getLyrics?.();
    if (lyrics) {
      useTtsPlayerStore.setState({
        session: {
          ...session,
          sentences: lyrics.sentences,
          currentIndex: lyrics.currentIndex,
          sectionIndex: lyrics.sectionIndex,
        },
      });
    }
    syncMediaMetadata();
  };

  const onEnd = () => {
    const state = useTtsPlayerStore.getState();
    const session = state.session;
    if (!session || session.controller !== controller) return;
    if (session.detached && !state.attachedReaderBookKey) {
      // Headless end of book with no reader UI: the store owns teardown.
      void state.stop();
    } else {
      // The mounted reader's tts-end handler owns shutdown and media release;
      // only clear the relayed state here to avoid double teardown.
      unsubscribeController();
      useTtsPlayerStore.setState({ session: null, attachedReaderBookKey: null });
    }
  };

  const onError = () => {
    const state = useTtsPlayerStore.getState();
    const session = state.session;
    if (!session || session.controller !== controller) return;
    if (session.detached || !state.attachedReaderBookKey) {
      void state.stop();
    } else {
      // The mounted reader's tts-error handler owns shutdown/media release.
      unsubscribeController();
      useTtsPlayerStore.setState({ session: null, attachedReaderBookKey: null });
    }
  };

  controller.addEventListener('tts-state-change', onState);
  controller.addEventListener('tts-speak-mark', onMark);
  controller.addEventListener('tts-end', onEnd);
  controller.addEventListener('tts-error', onError);
  controllerListeners = { controller, onState, onMark, onEnd, onError };
};

export const useTtsPlayerStore = create<TTSPlayerState>((set, get) => ({
  session: null,
  attachedReaderBookKey: null,

  claimSession: (options) => {
    const current = get().session;
    if (current && current.controller !== options.controller) {
      unsubscribeController();
      void current.controller.shutdown().catch(() => {});
      void releaseMediaSession();
      releaseKeepAlive();
    }

    const session: TTSPlayerSession = {
      book: options.book,
      controller: options.controller,
      status: options.controller.state === 'playing' ? 'playing' : 'paused',
      sentences: options.sentences,
      currentIndex: options.currentIndex,
      sectionIndex: options.sectionIndex,
      rate: options.rate,
      voiceId: options.voiceId,
      voiceLang: options.voiceLang,
      detached: false,
    };
    subscribeController(options.controller);
    set({ session, attachedReaderBookKey: options.book.bookKey });
    syncMediaPlaybackState(session.status === 'playing');
  },

  attachReader: (bookKey) => {
    const { session } = get();
    if (!session) return;
    if (session.book.bookHash !== bookHashFromKey(bookKey)) return;
    set({
      attachedReaderBookKey: bookKey,
      session: { ...session, book: { ...session.book, bookKey } },
    });
  },

  detachReader: (bookKey) => {
    if (get().attachedReaderBookKey !== bookKey) return;
    set({ attachedReaderBookKey: null });
  },

  detachToBackground: (bookKey, options = {}) => {
    const session = get().session;
    if (!session || session.book.bookKey !== bookKey) return;

    try {
      session.controller.detachView?.();
    } catch (error) {
      console.warn('Failed to detach TTS view:', error);
    }

    const status: TTSPlayerStatus = session.controller.state === 'playing' ? 'playing' : 'paused';
    set({
      session: { ...session, status, detached: true },
      attachedReaderBookKey: null,
    });

    mediaSession = options.mediaSession ?? mediaSession ?? getMediaSession();
    mediaSessionOwned = !!mediaSession;
    if (mediaSession) {
      applyMediaSessionActions();
      void updateTTSMediaSessionPlaybackState(mediaSession, status === 'playing');
      syncMediaMetadata();
    }

    if (options.keepAliveAudio) {
      releaseKeepAlive();
      keepAliveAudio = options.keepAliveAudio;
    }
    if (options.teardown) {
      teardownCallback = options.teardown;
    }
  },

  setSentences: (sentences, currentIndex, sectionIndex) => {
    const session = get().session;
    if (!session) return;
    set({ session: { ...session, sentences, currentIndex, sectionIndex } });
  },

  setRateValue: (rate) => {
    const session = get().session;
    if (!session) return;
    set({ session: { ...session, rate } });
  },

  setVoiceValue: (voiceId, voiceLang) => {
    const session = get().session;
    if (!session) return;
    set({ session: { ...session, voiceId, voiceLang } });
  },

  play: async () => {
    const session = get().session;
    if (!session) return;
    if (session.controller.state === 'playing') return;
    set({ session: { ...session, status: 'playing' } });
    syncMediaPlaybackState(true);
    if (session.controller.state === 'paused') {
      await session.controller.resume().catch((error) => console.error(error));
    } else {
      // 'stop-paused' can mean the sentence-mode auto-pause; start() replays
      // that sentence. Other paused variants resume from their cursor.
      await session.controller.start().catch((error) => console.error(error));
    }
  },

  pause: async () => {
    const session = get().session;
    if (!session) return;
    if (session.controller.state !== 'playing') return;
    set({ session: { ...session, status: 'paused' } });
    syncMediaPlaybackState(false);
    await session.controller.pause().catch((error) => console.error(error));
  },

  togglePlay: async () => {
    const session = get().session;
    if (!session) return;
    if (session.status === 'playing') {
      await get().pause();
    } else {
      await get().play();
    }
  },

  next: async () => {
    const session = get().session;
    if (!session) return;
    await session.controller.forward(true).catch((error) => console.error(error));
    syncMediaMetadata();
  },

  previous: async () => {
    const session = get().session;
    if (!session) return;
    await session.controller.backward(true).catch((error) => console.error(error));
    syncMediaMetadata();
  },

  seekToSentence: async (index) => {
    const session = get().session;
    if (!session) return;
    set({ session: { ...session, status: 'playing', currentIndex: index } });
    syncMediaPlaybackState(true);
    await session.controller.speakSentenceAt(index).catch((error) => console.error(error));
  },

  setRate: async (rate) => {
    const session = get().session;
    if (!session) return;
    set({ session: { ...session, rate } });
    const controller = session.controller;
    if (controller.state === 'playing') {
      await controller.stop().catch((error) => console.error(error));
      await controller.setRate(rate).catch((error) => console.error(error));
      await controller.start().catch((error) => console.error(error));
    } else {
      await controller.setRate(rate).catch((error) => console.error(error));
    }
  },

  stop: async () => {
    const session = get().session;
    unsubscribeController();
    set({ session: null, attachedReaderBookKey: null });
    await releaseMediaSession();
    releaseKeepAlive();
    const teardown = teardownCallback;
    teardownCallback = null;
    if (teardown) {
      try {
        await teardown();
      } catch (error) {
        console.warn('TTS teardown failed:', error);
      }
    }
    if (session) {
      await session.controller.shutdown().catch((error) => console.error(error));
    }
  },

  clearSession: async (bookKey, releaseMedia = false) => {
    const session = get().session;
    if (session && bookKey && session.book.bookKey !== bookKey) return;
    if (session) {
      unsubscribeController();
      set({ session: null, attachedReaderBookKey: null });
    }
    if (releaseMedia || mediaSessionOwned) {
      await releaseMediaSession();
    }
    if (releaseMedia || mediaSessionOwned) {
      releaseKeepAlive();
      const teardown = teardownCallback;
      teardownCallback = null;
      if (teardown) {
        try {
          await teardown();
        } catch (error) {
          console.warn('TTS teardown failed:', error);
        }
      }
    }
  },

  getSessionByHash: (bookHash) => {
    const session = get().session;
    return session?.book.bookHash === bookHash ? session : null;
  },

  hasDetachedSession: (controller) => {
    const session = get().session;
    return !!session && session.controller === controller && session.detached;
  },
}));
