import clsx from 'clsx';
import React, { useState, useRef, useEffect, useCallback, useMemo } from 'react';
import { useEnv } from '@/context/EnvContext';
import { useAuth } from '@/context/AuthContext';
import { useThemeStore } from '@/store/themeStore';
import { useSettingsStore } from '@/store/settingsStore';
import { useBookDataStore } from '@/store/bookDataStore';
import { useReaderStore } from '@/store/readerStore';
import { useProofreadStore } from '@/store/proofreadStore';
import { useTtsPlayerStore } from '@/store/ttsPlayerStore';
import { TransformContext } from '@/services/transformers/types';
import { proofreadTransformer } from '@/services/transformers/proofread';
import { useTranslation } from '@/hooks/useTranslation';
import { useResponsiveSize } from '@/hooks/useResponsiveSize';
import { TTSController, SILENCE_DATA, TTSMark, TTSHighlightOptions } from '@/services/tts';
import { ABLoopSnapshot } from '@/services/tts/abLoop';
import { useTtsStatsRecorder } from '@/hooks/useTtsStatsRecorder';
import { getMediaSession, TauriMediaSession } from '@/libs/mediaSession';
import { getPopupPosition, Position } from '@/utils/sel';
import { eventDispatcher } from '@/utils/event';
import { parseSSMLLang } from '@/utils/ssml';
import { throttle } from '@/utils/throttle';
import { Insets } from '@/types/misc';
import { Overlay } from '@/components/Overlay';
import { fetchImageAsBase64 } from '@/utils/image';
import { invokeUseBackgroundAudio } from '@/utils/bridge';
import { isCfiInLocation } from '@/utils/cfi';
import { getLocale } from '@/utils/misc';
import Popup from '@/components/Popup';
import TTSPanel from './TTSPanel';
import TTSIcon from './TTSIcon';
import TTSBar from './TTSBar';
import TTSLyricsView from './TTSLyricsView';
import TTSByokSettings from './TTSByokSettings';

const POPUP_WIDTH = 282;
const POPUP_HEIGHT = 205;
const POPUP_PADDING = 10;

const DEFAULT_AB_LOOP: ABLoopSnapshot = {
  state: 'idle',
  aIndex: null,
  bIndex: null,
  completedLoops: 0,
  maxLoops: 3,
  sectionIndex: -1,
};

const readABLoopState = (controller: TTSController): ABLoopSnapshot =>
  controller.getABLoopState?.() ?? DEFAULT_AB_LOOP;

interface TTSControlProps {
  bookKey: string;
  gridInsets: Insets;
}

const TTSControl: React.FC<TTSControlProps> = ({ bookKey, gridInsets }) => {
  const _ = useTranslation();
  const { appService } = useEnv();
  const { user } = useAuth();
  const { isDarkMode } = useThemeStore();
  const { settings } = useSettingsStore();
  const { getBookData } = useBookDataStore();
  const { hoveredBookKey, getView, getProgress, getViewSettings } = useReaderStore();
  const { setViewSettings, setTTSEnabled } = useReaderStore();
  const { getMergedRules } = useProofreadStore();
  const viewSettings = getViewSettings(bookKey);
  const [ttsLang, setTtsLang] = useState<string>('en');
  const [isPlaying, setIsPlaying] = useState(false);
  const [isPaused, setIsPaused] = useState(false);
  const [showIndicator, setShowIndicator] = useState(false);
  const [showPanel, setShowPanel] = useState(false);
  const [showLyrics, setShowLyrics] = useState(false);
  const [showByokSettings, setShowByokSettings] = useState(false);
  const [voiceRefreshKey, setVoiceRefreshKey] = useState(0);
  const [sentenceMode, setSentenceMode] = useState(false);
  const [abLoopState, setAbLoopState] = useState<ABLoopSnapshot>(DEFAULT_AB_LOOP);
  const [showTTSBar, setShowTTSBar] = useState(() => !!viewSettings?.showTTSBar);
  const [panelPosition, setPanelPosition] = useState<Position>();
  const [trianglePosition, setTrianglePosition] = useState<Position>();

  const [timeoutOption, setTimeoutOption] = useState(0);
  const [timeoutTimestamp, setTimeoutTimestamp] = useState(0);
  const [timeoutFunc, setTimeoutFunc] = useState<ReturnType<typeof setTimeout> | null>(null);

  const hoverTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [showIndicatorWithinTimeout, setShowIndicatorWithinTimeout] = useState(true);

  const popupPadding = useResponsiveSize(POPUP_PADDING);
  const maxWidth = window.innerWidth - 2 * popupPadding;
  const popupWidth = Math.min(maxWidth, useResponsiveSize(POPUP_WIDTH));
  const popupHeight = useResponsiveSize(POPUP_HEIGHT);

  const iconRef = useRef<HTMLDivElement>(null);
  const unblockerAudioRef = useRef<HTMLAudioElement | null>(null);
  const ttsControllerRef = useRef<TTSController | null>(null);
  const mediaSessionRef = useRef<TauriMediaSession | MediaSession | null>(null);
  const mediaSessionActiveRef = useRef(false);
  // Bumped by every stop, unmount and new start; a start that sees it change bails out.
  const startGenRef = useRef(0);
  const [ttsController, setTtsController] = useState<TTSController | null>(null);
  const [ttsClientsInited, setTtsClientsInitialized] = useState(false);

  // Reading statistics: time spent listening counts as reading (P3).
  useTtsStatsRecorder(bookKey, isPlaying, ttsController);

  // A background session from a previously closed reader keeps playing. Adopt
  // it when the same book reopens so the in-reader controls stay authoritative
  // instead of spawning a second controller.
  useEffect(() => {
    if (ttsControllerRef.current) return;
    const bookHash = bookKey.split('-')[0]!;
    const store = useTtsPlayerStore.getState();
    const { attachedReaderBookKey } = store;
    const session = store.getSessionByHash(bookHash);
    if (!session || session.controller.state === 'stopped') return;
    // Never steal a session owned by another pane; only adopt a background
    // session or one with no mounted reader.
    if (attachedReaderBookKey && attachedReaderBookKey !== bookKey) return;
    if (!session.detached && attachedReaderBookKey !== null) return;
    const controller = session.controller;
    ttsControllerRef.current = controller;
    setTtsController(controller);
    setTtsClientsInitialized(true);
    setShowIndicator(true);
    setIsPlaying(controller.state === 'playing');
    setIsPaused(controller.state.includes('paused'));
    setSentenceMode(!!controller.sentenceBySentence);
    setAbLoopState(readABLoopState(controller));
    setTTSEnabled(bookKey, true);
    useTtsPlayerStore.getState().attachReader(bookKey);
    const speakingLang = controller.getSpeakingLang?.();
    if (speakingLang) setTtsLang(speakingLang);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookKey]);

  // this enables WebAudio to play even when the mute toggle switch is ON
  const unblockAudio = () => {
    if (unblockerAudioRef.current) return;
    unblockerAudioRef.current = document.createElement('audio');
    unblockerAudioRef.current.setAttribute('x-webkit-airplay', 'deny');
    unblockerAudioRef.current.addEventListener('play', () => {
      if ('mediaSession' in navigator) {
        navigator.mediaSession.metadata = null;
      }
    });
    unblockerAudioRef.current.preload = 'auto';
    unblockerAudioRef.current.loop = true;
    unblockerAudioRef.current.src = SILENCE_DATA;
    unblockerAudioRef.current.play();
  };

  const releaseUnblockAudio = () => {
    if (!unblockerAudioRef.current) return;
    try {
      unblockerAudioRef.current.pause();
      unblockerAudioRef.current.currentTime = 0;
      unblockerAudioRef.current.removeAttribute('src');
      unblockerAudioRef.current.src = '';
      unblockerAudioRef.current.load();
      unblockerAudioRef.current = null;
    } catch (err) {
      console.warn('Error releasing unblock audio:', err);
    }
  };

  const initMediaSession = async (isStale: () => boolean = () => false) => {
    // Reuse a live session on restart so its native listeners are not duplicated.
    const mediaSession = mediaSessionRef.current ?? getMediaSession();
    if (!mediaSession) return;

    mediaSessionRef.current = mediaSession;

    if (mediaSession instanceof TauriMediaSession) {
      const bookData = getBookData(bookKey);
      const progress = getProgress(bookKey);
      if (!bookData || !bookData.book) return;
      const { title, author, coverImageUrl } = bookData.book;
      const { sectionLabel } = progress || {};

      let artworkImage = '/icon.png';
      try {
        artworkImage = await fetchImageAsBase64(coverImageUrl || '/icon.png');
      } catch {
        artworkImage = await fetchImageAsBase64('/icon.png');
      }
      // A stop or a newer start while the artwork loaded already owns this session.
      if (isStale() || mediaSessionRef.current !== mediaSession) return;

      mediaSessionActiveRef.current = true;
      await mediaSession.setActive({
        active: true,
        keepAppInForeground: settings.alwaysInForeground,
        notificationTitle: _('Read Aloud'),
        notificationText: _('Ready to read aloud'),
        foregroundServiceTitle: _('Read Aloud'),
        foregroundServiceText: _('Ready to read aloud'),
      });
      if (isStale()) return;
      mediaSession.updateMetadata({
        title: title,
        artist: sectionLabel || title,
        album: author,
        artwork: artworkImage,
      });
    }
  };

  // Idempotent. Only a session that was activated (Android) is released, exactly
  // once: set_media_session_active(false) stops the foreground service and removes
  // the notification. A no-op when never activated and on other platforms.
  const deinitMediaSession = async () => {
    const mediaSession = mediaSessionRef.current;
    mediaSessionRef.current = null;
    if (!mediaSessionActiveRef.current || !(mediaSession instanceof TauriMediaSession)) return;
    mediaSessionActiveRef.current = false;
    await mediaSession.setActive({
      active: false,
      keepAppInForeground: settings.alwaysInForeground,
    });
  };

  useEffect(() => {
    const startGen = startGenRef;
    return () => {
      startGen.current++;
      const controller = ttsControllerRef.current;
      const store = useTtsPlayerStore.getState();
      const session = store.session;
      const detached = controller ? store.hasDetachedSession(controller) : false;
      const liveSession =
        !!controller && session?.controller === controller && controller.state !== 'stopped';

      // Always release the reader attachment, even for an adopted (already
      // detached) session; otherwise MiniAudioPlayer stays hidden forever.
      store.detachReader(bookKey);

      if (controller && liveSession) {
        // Route changes, pane closes and desktop grid closes can unmount the
        // reader before ReaderContent dispatches tts-stop. Hand the live
        // session to the global player instead of killing the audio.
        store.detachToBackground(bookKey, {
          mediaSession: mediaSessionRef.current,
          keepAliveAudio: unblockerAudioRef.current,
          teardown: async () => {
            if (appService?.isIOSApp) {
              await invokeUseBackgroundAudio({ enabled: false });
            }
          },
        });
        mediaSessionRef.current = null;
        mediaSessionActiveRef.current = false;
        unblockerAudioRef.current = null;
      } else if (controller && !detached) {
        controller.shutdown();
        store.clearSession(bookKey, true);
      }

      ttsControllerRef.current = null;
      // A detached session and its media session/keep-alive audio now belong
      // to the global player store.
      if (!detached && !liveSession) {
        releaseUnblockAudio();
        deinitMediaSession();
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    eventDispatcher.on('tts-speak', handleTTSSpeak);
    eventDispatcher.on('tts-stop', handleTTSStop);
    return () => {
      eventDispatcher.off('tts-speak', handleTTSSpeak);
      eventDispatcher.off('tts-stop', handleTTSStop);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!ttsController || !bookKey) return;
    const bookData = getBookData(bookKey);
    if (!bookData || !bookData.book) return;
    const { title, author, coverImageUrl } = bookData.book;

    const handleNeedAuth = () => {
      eventDispatcher.dispatch('toast', {
        message: _('Please log in to use advanced TTS features'),
        type: 'error',
        timeout: 5000,
      });
    };

    const handleSpeakMark = (e: Event) => {
      const progress = getProgress(bookKey);
      const { sectionLabel } = progress || {};
      const mark = (e as CustomEvent<TTSMark>).detail;

      if (mediaSessionRef.current) {
        const mediaSession = mediaSessionRef.current;
        if (mediaSession instanceof TauriMediaSession) {
          mediaSession.updateMetadata({
            title: mark?.text || '',
            artist: sectionLabel || title,
            album: author,
            artwork: '',
          });
        } else {
          mediaSession.metadata = new MediaMetadata({
            title: mark?.text || '',
            artist: sectionLabel || title,
            album: author,
            artwork: [{ src: coverImageUrl || '/icon.png', sizes: '512x512', type: 'image/png' }],
          });
        }
      }
    };

    const handleHighlightMark = (e: Event) => {
      const range = (e as CustomEvent<Range>).detail;
      const view = getView(bookKey);
      const progress = getProgress(bookKey);
      const viewSettings = getViewSettings(bookKey);
      if (!range || !view || !progress || !viewSettings) return;

      const { location } = progress;
      const { index } = view.resolveCFI(location);
      const cfi = view?.getCFI(index, range);
      if (cfi) {
        viewSettings.ttsLocation = cfi || '';
        setViewSettings(bookKey, viewSettings);
      }

      const docs = view.renderer.getContents();
      if (docs.some(({ doc }) => (doc.getSelection()?.toString().length ?? 0) > 0)) {
        return;
      }

      if (!view.renderer.scrolled) {
        view.renderer.scrollToAnchor(range);
      } else {
        const rect = range.getBoundingClientRect();
        const { start, size, viewSize, sideProp } = view.renderer;
        const positionStart = rect[sideProp === 'height' ? 'y' : 'x'] + viewSettings.marginTopPx;
        const positionEnd = rect[sideProp === 'height' ? 'height' : 'width'] + positionStart;
        const offsetStart = view.book.dir === 'rtl' ? viewSize - positionStart : positionStart;
        const offsetEnd = view.book.dir === 'rtl' ? viewSize - positionEnd : positionEnd;

        const showHeader = viewSettings.showHeader;
        const showFooter = viewSettings.showFooter;
        const showBarsOnScroll = viewSettings.showBarsOnScroll;
        const headerScrollOverlap = showHeader && showBarsOnScroll ? 44 : 0;
        const footerScrollOverlap = showFooter && showBarsOnScroll ? 44 : 0;
        const scrollingOverlap = viewSettings.scrollingOverlap;
        const endInNextView = offsetEnd > start + size - footerScrollOverlap - scrollingOverlap;
        const startInPrevView = offsetStart < start + headerScrollOverlap + scrollingOverlap;
        if (endInNextView || startInPrevView) {
          const scrollTo = offsetStart - headerScrollOverlap - scrollingOverlap;
          view.renderer.scrollToAnchor(scrollTo / viewSize);
        }
      }
    };

    const handleABLoopChange = (e: Event) => {
      setAbLoopState((e as CustomEvent<ABLoopSnapshot>).detail);
    };
    const syncMediaPlaybackState = (playing: boolean) => {
      const mediaSession = mediaSessionRef.current;
      if (mediaSession instanceof TauriMediaSession) {
        void mediaSession.updatePlaybackState({ playing });
      } else if (mediaSession) {
        mediaSession.playbackState = playing ? 'playing' : 'paused';
      }
    };
    const handleSentencePaused = () => {
      setIsPlaying(false);
      setIsPaused(true);
      syncMediaPlaybackState(false);
    };
    const handleStateChange = (e: Event) => {
      const state = (e as CustomEvent<{ state: string }>).detail.state;
      if (state === 'playing') {
        setIsPlaying(true);
        setIsPaused(false);
        syncMediaPlaybackState(true);
      } else if (state.includes('paused')) {
        setIsPlaying(false);
        setIsPaused(true);
        syncMediaPlaybackState(false);
      } else if (state === 'stopped') {
        setIsPlaying(false);
        setIsPaused(false);
        syncMediaPlaybackState(false);
      }
    };
    const handleTTSError = (e: Event) => {
      const message = (e as CustomEvent<{ message?: string }>).detail?.message;
      setIsPlaying(false);
      setIsPaused(false);
      syncMediaPlaybackState(false);
      eventDispatcher.dispatch('toast', {
        message: message ? `${_('Read aloud failed')}: ${message}` : _('Read aloud failed'),
        type: 'error',
        timeout: 5000,
      });
      void handleStop(bookKey);
    };

    setSentenceMode(!!ttsController.sentenceBySentence);
    setAbLoopState(readABLoopState(ttsController));

    ttsController.addEventListener('tts-need-auth', handleNeedAuth);
    ttsController.addEventListener('tts-speak-mark', handleSpeakMark);
    ttsController.addEventListener('tts-highlight-mark', handleHighlightMark);
    ttsController.addEventListener('tts-ab-loop-change', handleABLoopChange);
    ttsController.addEventListener('tts-sentence-paused', handleSentencePaused);
    ttsController.addEventListener('tts-state-change', handleStateChange);
    ttsController.addEventListener('tts-error', handleTTSError);
    return () => {
      ttsController.removeEventListener('tts-need-auth', handleNeedAuth);
      ttsController.removeEventListener('tts-speak-mark', handleSpeakMark);
      ttsController.removeEventListener('tts-highlight-mark', handleHighlightMark);
      ttsController.removeEventListener('tts-ab-loop-change', handleABLoopChange);
      ttsController.removeEventListener('tts-sentence-paused', handleSentencePaused);
      ttsController.removeEventListener('tts-state-change', handleStateChange);
      ttsController.removeEventListener('tts-error', handleTTSError);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ttsController, bookKey]);

  const getTTSTargetLang = useCallback((): string | null => {
    const ttsReadAloudText = viewSettings?.ttsReadAloudText;
    if (viewSettings?.translationEnabled && ttsReadAloudText === 'translated') {
      return viewSettings?.translateTargetLang || getLocale();
    } else if (viewSettings?.translationEnabled && ttsReadAloudText === 'source') {
      const bookData = getBookData(bookKey);
      return bookData?.book?.primaryLanguage || '';
    }
    return null;
  }, [
    bookKey,
    getBookData,
    viewSettings?.translationEnabled,
    viewSettings?.ttsReadAloudText,
    viewSettings?.translateTargetLang,
  ]);

  useEffect(() => {
    ttsControllerRef.current?.setTargetLang(getTTSTargetLang() || '');
  }, [getTTSTargetLang]);

  const transformCtx: TransformContext = useMemo(
    () => ({
      bookKey,
      viewSettings: getViewSettings(bookKey)!,
      userLocale: getLocale(),
      content: '',
      transformers: [],
      reversePunctuationTransform: true,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const preprocessSSMLForTTS = useCallback(
    async (ssml: string) => {
      const rules = getMergedRules(bookKey);
      const viewSettings = getViewSettings(bookKey)!;
      const ttsOnlyRules = rules.filter(
        (rule) =>
          rule.enabled && rule.onlyForTTS && (rule.scope === 'book' || rule.scope === 'library'),
      );
      if (ttsOnlyRules.length === 0) return ssml;

      transformCtx['content'] = ssml;
      transformCtx['viewSettings'] = viewSettings;
      ssml = await proofreadTransformer.transform(transformCtx, {
        docType: 'text/xml',
        onlyForTTS: true,
      });
      return ssml;
    },
    [bookKey, getMergedRules, getViewSettings, transformCtx],
  );

  const handleSectionChange = useCallback(
    async (sectionIndex: number) => {
      const view = getView(bookKey);
      const sections = view?.book.sections;
      if (!sections || sectionIndex < 0 || sectionIndex >= sections.length) return;
      const resolved = view.resolveNavigation(sectionIndex);
      // awaited so the controller reads the next section only once it is rendered
      await view.renderer.goTo?.(resolved);
    },
    [bookKey, getView],
  );

  const getTTSHighlightOptions = useCallback(
    (ttsHighlightOptions: TTSHighlightOptions, isEink: boolean) => {
      const einkBgColor = isDarkMode ? '#000000' : '#ffffff';
      const color = isEink ? einkBgColor : ttsHighlightOptions.color;
      return {
        ...ttsHighlightOptions,
        color,
      };
    },
    [isDarkMode],
  );

  useEffect(() => {
    const ttsHighlightOptions = viewSettings?.ttsHighlightOptions;
    if (ttsControllerRef.current && ttsHighlightOptions) {
      ttsControllerRef.current.initViewTTS(
        getTTSHighlightOptions(ttsHighlightOptions, viewSettings.isEink),
      );
    }
  }, [viewSettings?.ttsHighlightOptions, viewSettings?.isEink, getTTSHighlightOptions]);

  const handleTTSSpeak = async (event: CustomEvent) => {
    const { bookKey: ttsBookKey, range, oneTime = false } = event.detail;
    if (bookKey !== ttsBookKey) return;

    // Only the Speak toggle dispatches a range-less tts-speak. With a live
    // controller its ttsEnabled view is stale, so honour it as toggle-off.
    if (!range && ttsControllerRef.current) {
      await handleStop(bookKey);
      return;
    }

    const view = getView(bookKey);
    const progress = getProgress(bookKey);
    const viewSettings = getViewSettings(bookKey);
    const bookData = getBookData(bookKey);
    if (!view || !progress || !viewSettings || !bookData || !bookData.book) return;
    if (bookData.book?.format === 'PDF') {
      eventDispatcher.dispatch('toast', {
        message: _('TTS not supported for PDF'),
        type: 'warning',
      });
      return;
    }

    let ttsFromRange = range;
    if (!ttsFromRange && viewSettings.ttsLocation) {
      const { location } = progress;
      const ttsCfi = viewSettings.ttsLocation;
      if (isCfiInLocation(ttsCfi, location)) {
        const { index, anchor } = view.resolveCFI(ttsCfi);
        const { doc } = view.renderer.getContents().find((x) => x.index === index) || {};
        if (doc) {
          ttsFromRange = anchor(doc);
        }
      }
    }
    if (!ttsFromRange) {
      ttsFromRange = progress.range;
    }

    const primaryLang = bookData.book.primaryLanguage;

    // Supersede any start still awaiting; handleStop bumps the generation too.
    const gen = ++startGenRef.current;
    const isStale = () => startGenRef.current !== gen;

    if (ttsControllerRef.current) {
      ttsControllerRef.current.stop();
      ttsControllerRef.current = null;
    }

    let controller: TTSController | null = null;
    // Superseded mid-start: release only what this start built, never touch state.
    const abandon = async () => {
      const local = controller;
      if (!local) return;
      if (ttsControllerRef.current === local) {
        ttsControllerRef.current = null;
        setTtsController(null);
      }
      try {
        await local.shutdown();
      } catch (err) {
        console.warn('Error shutting down superseded TTS controller:', err);
      }
    };

    try {
      // A background session owns the OS media session. Release it before this
      // reader activates a new one; otherwise the old wrapper's deactivate can
      // stop the freshly activated native foreground service or clobber the
      // shared web media session.
      if (useTtsPlayerStore.getState().session) {
        await useTtsPlayerStore.getState().stop();
        if (isStale()) return;
        if (ttsControllerRef.current) {
          ttsControllerRef.current = null;
          setTtsController(null);
        }
      }
      if (appService?.isIOSApp) {
        await invokeUseBackgroundAudio({ enabled: true });
        if (isStale()) return;
      }
      if (appService?.isMobile) {
        unblockAudio();
      }
      await initMediaSession(isStale);
      if (isStale()) return;
      setTtsClientsInitialized(false);

      if (!oneTime) {
        setShowIndicator(true);
      }
      const ttsController = new TTSController(
        appService,
        view,
        !!user?.id,
        preprocessSSMLForTTS,
        handleSectionChange,
      );
      controller = ttsController;
      ttsControllerRef.current = ttsController;
      ttsController.setBookHash?.(bookData.book.hash);
      setTtsController(ttsController);

      await ttsController.init();
      if (isStale()) {
        await abandon();
        return;
      }
      await ttsController.initViewTTS(
        getTTSHighlightOptions(viewSettings.ttsHighlightOptions, viewSettings.isEink),
      );
      if (isStale()) {
        await abandon();
        return;
      }
      const ssml = view.tts?.from(ttsFromRange);
      if (ssml) {
        const lang = parseSSMLLang(ssml, primaryLang) || 'en';
        setIsPlaying(true);
        setTtsLang(lang);

        ttsController.setLang(lang);
        ttsController.setRate(viewSettings.ttsRate);
        ttsController.speak(ssml, oneTime);
        ttsController.setTargetLang(getTTSTargetLang() || '');

        if (!oneTime) {
          const lyrics = ttsController.getLyrics?.();
          useTtsPlayerStore.getState().claimSession({
            book: {
              bookKey,
              bookHash: bookData.book.hash,
              title: bookData.book.title,
              author: bookData.book.author,
              coverUrl: bookData.book.coverImageUrl || '',
            },
            controller: ttsController,
            sentences: lyrics?.sentences ?? [],
            currentIndex: lyrics?.currentIndex ?? -1,
            sectionIndex: lyrics?.sectionIndex ?? 0,
            rate: viewSettings.ttsRate,
            voiceId: ttsController.getVoiceId?.() || '',
            voiceLang: ttsController.getSpeakingLang?.() || lang,
          });
          setSentenceMode(!!ttsController.sentenceBySentence);
          setAbLoopState(readABLoopState(ttsController));
        }
      }
      setTtsClientsInitialized(true);
      setTTSEnabled(bookKey, true);
    } catch (error) {
      if (isStale()) {
        // The stop or newer start that superseded this one owns all shared state.
        await abandon();
        return;
      }
      // Never leave the stats recorder (and the muted visual tracker) running.
      setIsPlaying(false);
      eventDispatcher.dispatch('toast', {
        message: _('TTS not supported for this document'),
        type: 'error',
      });
      console.error(error);
      // Release the controller and media session so the next toggle starts clean.
      await handleStop(bookKey);
    }
  };

  // Close, Back and the Speak toggle: stop even when no controller is left.
  const handleTTSStop = async (event: CustomEvent) => {
    const { bookKey: ttsBookKey } = event.detail;
    if (bookKey !== ttsBookKey) return;

    // ReaderContent closes the view before dispatching tts-stop when leaving
    // the book. view.tts is already null at that point, which distinguishes a
    // book close from an explicit stop and lets the audio continue in the
    // global mini player.
    const view = getView(bookKey);
    const controller = ttsControllerRef.current;
    const session = useTtsPlayerStore.getState().session;
    if (
      (!view || (!view.tts && view.isConnected === false)) &&
      controller &&
      session?.controller === controller &&
      controller.state !== 'stopped'
    ) {
      startGenRef.current++;
      if (view) setTTSEnabled(bookKey, false);
      useTtsPlayerStore.getState().detachToBackground(bookKey, {
        mediaSession: mediaSessionRef.current,
        keepAliveAudio: unblockerAudioRef.current,
        teardown: async () => {
          if (appService?.isIOSApp) {
            await invokeUseBackgroundAudio({ enabled: false });
          }
        },
      });
      // Ownership of these resources moved to the store; the unmount cleanup
      // must not release them.
      mediaSessionRef.current = null;
      mediaSessionActiveRef.current = false;
      unblockerAudioRef.current = null;
      ttsControllerRef.current = null;
      setTtsController(null);
      setIsPlaying(false);
      setIsPaused(true);
      setShowPanel(false);
      setShowIndicator(false);
      return;
    }

    await handleStop(bookKey);
  };

  const handleTogglePlay = useCallback(async () => {
    const ttsController = ttsControllerRef.current;
    if (!ttsController) return;

    if (isPlaying) {
      setIsPlaying(false);
      setIsPaused(true);
      await ttsController.pause();
    } else {
      // Covers paused, stop-paused, forward/backward/setvoice-paused and a
      // config-swap 'stopped' state alike: any non-playing state must resume.
      setIsPlaying(true);
      setIsPaused(false);
      if (ttsController.state === 'paused') {
        await ttsController.resume();
      } else {
        await ttsController.start();
      }
    }

    if (mediaSessionRef.current) {
      const mediaSession = mediaSessionRef.current;
      if (mediaSession instanceof TauriMediaSession) {
        await mediaSession.updatePlaybackState({ playing: !isPlaying });
      } else {
        mediaSession.playbackState = isPlaying ? 'paused' : 'playing';
      }
    }
  }, [isPlaying]);

  const handleBackward = useCallback(async (byMark = false) => {
    const ttsController = ttsControllerRef.current;
    if (ttsController) {
      await ttsController.backward(byMark);
    }
  }, []);

  const handleForward = useCallback(async (byMark = false) => {
    const ttsController = ttsControllerRef.current;
    if (ttsController) {
      await ttsController.forward(byMark);
    }
  }, []);

  const handleStop = useCallback(
    async (bookKey: string) => {
      // Synchronously first: Close dispatches tts-stop right before clearViewState.
      setTTSEnabled(bookKey, false);
      startGenRef.current++;
      const ttsController = ttsControllerRef.current;
      if (ttsController) {
        await ttsController.shutdown();
        ttsControllerRef.current = null;
        setTtsController(null);
        getView(bookKey)?.deselect();
        setIsPlaying(false);
        setShowPanel(false);
        setShowIndicator(false);
      }
      if (appService?.isIOSApp) {
        await invokeUseBackgroundAudio({ enabled: false });
      }
      if (appService?.isMobile) {
        releaseUnblockAudio();
      }
      await deinitMediaSession();
      await useTtsPlayerStore.getState().clearSession(bookKey, true);
      setSentenceMode(false);
      setAbLoopState(DEFAULT_AB_LOOP);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [appService],
  );

  // End of book: the controller stopped itself, so release everything like a stop.
  useEffect(() => {
    if (!ttsController) return;
    const handleEnd = () => {
      handleStop(bookKey);
    };
    ttsController.addEventListener('tts-end', handleEnd);
    return () => ttsController.removeEventListener('tts-end', handleEnd);
  }, [ttsController, bookKey, handleStop]);

  // rate range: 0.5 - 3, 1.0 is normal speed
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const handleSetRate = useCallback(
    throttle(async (rate: number) => {
      const ttsController = ttsControllerRef.current;
      if (ttsController) {
        if (ttsController.state === 'playing') {
          await ttsController.stop();
          await ttsController.setRate(rate);
          await ttsController.start();
        } else {
          await ttsController.setRate(rate);
        }
        useTtsPlayerStore.getState().setRateValue(rate);
      }
    }, 3000),
    [],
  );

  // eslint-disable-next-line react-hooks/exhaustive-deps
  const handleSetVoice = useCallback(
    throttle(async (voice: string, lang: string) => {
      const ttsController = ttsControllerRef.current;
      if (ttsController) {
        if (ttsController.state === 'playing') {
          await ttsController.stop();
          await ttsController.setVoice(voice, lang);
          await ttsController.start();
        } else {
          await ttsController.setVoice(voice, lang);
        }
        useTtsPlayerStore.getState().setVoiceValue(voice, lang);
      }
    }, 3000),
    [],
  );

  const handleGetVoices = async (lang: string) => {
    const ttsController = ttsControllerRef.current;
    if (ttsController) {
      return ttsController.getVoices(lang);
    }
    return [];
  };

  const handleGetVoiceId = () => {
    const ttsController = ttsControllerRef.current;
    if (ttsController) {
      return ttsController.getVoiceId();
    }
    return '';
  };

  const handleSelectTimeout = (bookKey: string, value: number) => {
    setTimeoutOption(value);
    if (timeoutFunc) {
      clearTimeout(timeoutFunc);
    }
    if (value > 0) {
      setTimeoutFunc(
        setTimeout(() => {
          handleStop(bookKey);
        }, value * 1000),
      );
      setTimeoutTimestamp(Date.now() + value * 1000);
    } else {
      setTimeoutTimestamp(0);
    }
  };

  const handleToggleTTSBar = () => {
    const viewSettings = getViewSettings(bookKey)!;
    viewSettings.showTTSBar = !viewSettings.showTTSBar;
    setShowTTSBar(viewSettings.showTTSBar);
    if (viewSettings.showTTSBar) {
      setShowPanel(false);
    }
    setViewSettings(bookKey, viewSettings);
  };

  const handleToggleSentenceMode = () => {
    const ttsController = ttsControllerRef.current;
    if (!ttsController) return;
    const next = !ttsController.sentenceBySentence;
    ttsController.setSentenceBySentence?.(next);
    setSentenceMode(next);
  };

  const handleSetLoopStart = () => {
    const ttsController = ttsControllerRef.current;
    if (!ttsController) return;
    if (!(ttsController.setABStart?.() ?? false)) {
      eventDispatcher.dispatch('toast', {
        message: _('Start reading aloud before setting the loop start'),
        type: 'warning',
      });
      return;
    }
    setAbLoopState(readABLoopState(ttsController));
  };

  const handleSetLoopEnd = () => {
    const ttsController = ttsControllerRef.current;
    if (!ttsController) return;
    if (!(ttsController.setABEnd?.() ?? false)) {
      eventDispatcher.dispatch('toast', {
        message: _('Set the loop end after the loop start'),
        type: 'warning',
      });
      return;
    }
    ttsController.startABLoop?.();
    setAbLoopState(readABLoopState(ttsController));
  };

  const handleClearABLoop = () => {
    const ttsController = ttsControllerRef.current;
    if (!ttsController) return;
    ttsController.clearABLoop?.();
    setAbLoopState(readABLoopState(ttsController));
  };

  const handleSetLoopCount = (maxLoops: number | null) => {
    const ttsController = ttsControllerRef.current;
    if (!ttsController) return;
    ttsController.setABLoopCount?.(maxLoops);
    setAbLoopState(readABLoopState(ttsController));
  };

  const updatePanelPosition = () => {
    if (iconRef.current) {
      const rect = iconRef.current.getBoundingClientRect();
      const parentRect =
        iconRef.current.parentElement?.getBoundingClientRect() ||
        document.documentElement.getBoundingClientRect();

      const trianglePos = {
        dir: 'up',
        point: { x: rect.left + rect.width / 2 - parentRect.left, y: rect.top - 12 },
      } as Position;

      const popupPos = getPopupPosition(
        trianglePos,
        parentRect,
        popupWidth,
        popupHeight,
        popupPadding,
      );

      setPanelPosition(popupPos);
      setTrianglePosition(trianglePos);
    }
  };

  const togglePopup = () => {
    updatePanelPosition();
    if (!showPanel && ttsControllerRef.current) {
      const speakingLang = ttsControllerRef.current.getSpeakingLang() || ttsLang;
      setTtsLang(speakingLang);
    }
    setShowPanel((prev) => !prev);
  };

  const handleDismissPopup = () => {
    setShowPanel(false);
  };

  useEffect(() => {
    const { current: mediaSession } = mediaSessionRef;
    if (mediaSession) {
      mediaSession.setActionHandler('play', () => {
        handleTogglePlay();
      });

      mediaSession.setActionHandler('pause', () => {
        handleTogglePlay();
      });

      mediaSession.setActionHandler('stop', () => {
        handleStop(bookKey);
      });

      mediaSession.setActionHandler('seekforward', () => {
        handleForward(true);
      });

      mediaSession.setActionHandler('seekbackward', () => {
        handleBackward(true);
      });

      mediaSession.setActionHandler('nexttrack', () => {
        handleForward();
      });

      mediaSession.setActionHandler('previoustrack', () => {
        handleBackward();
      });
    }
  }, [handleTogglePlay, handleStop, handleForward, handleBackward, bookKey]);

  useEffect(() => {
    if (!iconRef.current || !showPanel) return;
    const parentElement = iconRef.current.parentElement;
    if (!parentElement) return;

    const resizeObserver = new ResizeObserver(() => {
      updatePanelPosition();
    });
    resizeObserver.observe(parentElement);
    return () => {
      resizeObserver.disconnect();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showPanel]);

  useEffect(() => {
    if (hoveredBookKey) {
      if (hoverTimeoutRef.current) {
        clearTimeout(hoverTimeoutRef.current);
        hoverTimeoutRef.current = null;
      }
      const showTimeout = setTimeout(() => {
        setShowIndicatorWithinTimeout(true);
      }, 100);
      hoverTimeoutRef.current = showTimeout;
    } else {
      if (hoverTimeoutRef.current) {
        clearTimeout(hoverTimeoutRef.current);
        hoverTimeoutRef.current = null;
      }
      const hideTimeout = setTimeout(() => {
        setShowIndicatorWithinTimeout(false);
      }, 5000);
      hoverTimeoutRef.current = hideTimeout;
    }

    return () => {
      if (hoverTimeoutRef.current) {
        clearTimeout(hoverTimeoutRef.current);
      }
    };
  }, [hoveredBookKey]);

  return (
    <>
      {showPanel && <Overlay onDismiss={handleDismissPopup} />}
      {(showPanel || (showIndicator && showIndicatorWithinTimeout)) && (
        <div
          ref={iconRef}
          data-paused={isPaused}
          className={clsx(
            'absolute h-12 w-12',
            'transition-transform duration-300',
            viewSettings?.rtl ? 'left-8' : 'right-6',
            !appService?.hasSafeAreaInset && 'bottom-[70px] sm:bottom-14',
          )}
          style={{
            bottom: appService?.hasSafeAreaInset
              ? `calc(env(safe-area-inset-bottom, 0px) * ${appService?.isIOSApp ? 0.33 : 1} + ${hoveredBookKey ? 70 : 52}px)`
              : undefined,
          }}
        >
          <TTSIcon isPlaying={isPlaying} ttsInited={ttsClientsInited} onClick={togglePopup} />
        </div>
      )}
      {showPanel && panelPosition && trianglePosition && ttsClientsInited && (
        <Popup
          width={popupWidth}
          height={popupHeight}
          position={panelPosition}
          trianglePosition={trianglePosition}
          className='bg-base-200 flex shadow-lg'
          onDismiss={handleDismissPopup}
        >
          <TTSPanel
            bookKey={bookKey}
            ttsLang={ttsLang}
            isPlaying={isPlaying}
            timeoutOption={timeoutOption}
            timeoutTimestamp={timeoutTimestamp}
            onTogglePlay={handleTogglePlay}
            onBackward={handleBackward}
            onForward={handleForward}
            onSetRate={handleSetRate}
            onGetVoices={handleGetVoices}
            onSetVoice={handleSetVoice}
            onGetVoiceId={handleGetVoiceId}
            onSelectTimeout={handleSelectTimeout}
            onToogleTTSBar={handleToggleTTSBar}
            onShowLyrics={() => {
              setShowPanel(false);
              setShowLyrics(true);
            }}
            onOpenVoiceSettings={() => {
              setShowPanel(false);
              setShowByokSettings(true);
            }}
            voiceRefreshKey={voiceRefreshKey}
            abLoop={abLoopState}
            sentenceMode={sentenceMode}
            onToggleSentenceMode={handleToggleSentenceMode}
            onSetLoopStart={handleSetLoopStart}
            onSetLoopEnd={handleSetLoopEnd}
            onClearABLoop={handleClearABLoop}
            onSetLoopCount={handleSetLoopCount}
          />
        </Popup>
      )}
      {showIndicator && showTTSBar && ttsClientsInited && (
        <TTSBar
          bookKey={bookKey}
          isPlaying={isPlaying}
          onBackward={handleBackward}
          onTogglePlay={handleTogglePlay}
          onForward={handleForward}
          gridInsets={gridInsets}
        />
      )}
      {showLyrics && <TTSLyricsView bookKey={bookKey} onClose={() => setShowLyrics(false)} />}
      <TTSByokSettings
        open={showByokSettings}
        controller={ttsController}
        onClose={() => setShowByokSettings(false)}
        onSaved={() => setVoiceRefreshKey((key) => key + 1)}
      />
    </>
  );
};

export default TTSControl;
