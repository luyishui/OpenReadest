import { FoliateView, getPrimaryContent } from '@/types/view';
import { AppService } from '@/types/system';
import { filterSSMLWithLang, parseSSMLMarks } from '@/utils/ssml';
import { getSentences } from 'foliate-js/tts.js';
import { textWalker } from 'foliate-js/text-walker.js';
import { Overlayer } from 'foliate-js/overlayer.js';
import { TTSGranularity, TTSHighlightOptions, TTSLyrics, TTSMark, TTSVoice } from './types';
import { createRejectFilter } from '@/utils/node';
import { WebSpeechClient } from './WebSpeechClient';
import { NativeTTSClient } from './NativeTTSClient';
import { EdgeTTSClient } from './EdgeTTSClient';
import { TTSUtils } from './TTSUtils';
import { TTSClient } from './TTSClient';
import { ABLoopController, ABLoopSnapshot } from './abLoop';
import { computeWordOffsets, getTextSubRange, TTSWordOffset } from './wordHighlight';
import { TTSAudioCache, CacheChapterParams, CacheChapterResult } from './audioCache';
import { OpenAICompatibleConfig, OpenAICompatibleTTSClient } from './OpenAICompatibleTTSClient';

type TTSState =
  | 'stopped'
  | 'playing'
  | 'paused'
  | 'stop-paused'
  | 'backward-paused'
  | 'forward-paused'
  | 'setrate-paused'
  | 'setvoice-paused';

const HIGHLIGHT_KEY = 'tts-highlight';

type TTSLyricEntry = {
  text: string;
  markName: string;
  range: Range;
};

export class TTSController extends EventTarget {
  appService: AppService | null = null;
  view: FoliateView;
  isAuthenticated: boolean = false;
  preprocessCallback?: (ssml: string) => Promise<string>;
  onSectionChange?: (sectionIndex: number) => Promise<void>;
  #nossmlCnt: number = 0;
  #currentSpeakAbortController: AbortController | null = null;
  #currentSpeakPromise: Promise<void> | null = null;
  // Controller-owned TTS text instance. view.close() nulls view.tts, so the
  // controller keeps its own handle to keep reading after the reader closes.
  #tts: FoliateView['tts'] = null;
  #ttsSectionIndex: number = -1;
  #attached: boolean = true;
  #lyricsCache: { doc: Document; sectionIndex: number; entries: TTSLyricEntry[] } | null = null;
  #lastMarkRange: Range | null = null;
  #currentSentenceIndex: number = -1;
  #state: TTSState = 'stopped';

  readonly abLoop = new ABLoopController();
  sentenceBySentence = false;
  #sentencePausedIndex = -1;
  // True when the current speak was started as a one-sentence chunk (sentence
  // mode or an active A-B loop). Used to continue sentence-wise afterwards.
  #speakOneSentence = false;

  // Word-level highlight state for the currently spoken sentence.
  #speakWordsArmed = false;
  #speakWordBaseRange: Range | null = null;
  #speakWordOffsets: (TTSWordOffset | null)[] = [];
  #speakWordRanges: (Range | null | undefined)[] = [];
  #suppressMarkHighlight = false;

  get state(): TTSState {
    return this.#state;
  }

  // The state value is a transit signal; listeners must not infer session
  // death from a transient 'stopped'. Dispatched asynchronously so listeners
  // never run re-entrantly inside stop()/error().
  set state(value: TTSState) {
    if (this.#state === value) return;
    this.#state = value;
    queueMicrotask(() => {
      this.dispatchEvent(new CustomEvent('tts-state-change', { detail: { state: value } }));
    });
  }

  get isViewAttached(): boolean {
    return this.#attached;
  }

  ttsLang: string = '';
  ttsRate: number = 1.0;
  ttsClient: TTSClient;
  ttsWebClient: TTSClient;
  ttsEdgeClient: TTSClient;
  ttsNativeClient: TTSClient | null = null;
  ttsWebVoices: TTSVoice[] = [];
  ttsEdgeVoices: TTSVoice[] = [];
  ttsNativeVoices: TTSVoice[] = [];
  ttsOpenAIVoices: TTSVoice[] = [];
  ttsOpenAIClient: OpenAICompatibleTTSClient | null = null;
  readonly audioCache = new TTSAudioCache();
  ttsTargetLang: string = '';
  #bookHash: string = '';

  options: TTSHighlightOptions = { style: 'highlight', color: 'gray' };

  constructor(
    appService: AppService | null,
    view: FoliateView,
    isAuthenticated: boolean = false,
    preprocessCallback?: (ssml: string) => Promise<string>,
    onSectionChange?: (sectionIndex: number) => Promise<void>,
  ) {
    super();
    this.ttsWebClient = new WebSpeechClient(this);
    this.ttsEdgeClient = new EdgeTTSClient(this, appService);
    // TODO: implement native TTS client for iOS and PC
    if (appService?.isAndroidApp) {
      this.ttsNativeClient = new NativeTTSClient(this);
    }
    this.ttsClient = this.ttsWebClient;
    this.appService = appService;
    this.view = view;
    this.isAuthenticated = isAuthenticated;
    this.preprocessCallback = preprocessCallback;
    this.onSectionChange = onSectionChange;
  }

  async init() {
    const availableClients = [];
    if (await this.ttsEdgeClient.init()) {
      availableClients.push(this.ttsEdgeClient);
    }
    if (this.ttsNativeClient && (await this.ttsNativeClient.init())) {
      availableClients.push(this.ttsNativeClient);
      this.ttsNativeVoices = await this.ttsNativeClient.getAllVoices();
    }
    this.ttsOpenAIClient = new OpenAICompatibleTTSClient(
      this,
      this.appService,
      undefined,
      this.audioCache,
    );
    if (await this.ttsOpenAIClient.init()) {
      availableClients.push(this.ttsOpenAIClient);
      this.ttsOpenAIVoices = await this.ttsOpenAIClient.getAllVoices();
      this.ttsOpenAIClient.setCacheContext(this.#bookHash, Math.max(this.#ttsSectionIndex, 0));
    } else {
      await this.ttsOpenAIClient.shutdown().catch(() => {});
      this.ttsOpenAIClient = null;
    }
    if (await this.ttsWebClient.init()) {
      availableClients.push(this.ttsWebClient);
    }
    this.ttsClient = availableClients[0] || this.ttsWebClient;
    const preferredClientName = TTSUtils.getPreferredClient();
    if (preferredClientName) {
      const preferredClient = availableClients.find(
        (client) => client.name === preferredClientName,
      );
      if (preferredClient) {
        this.ttsClient = preferredClient;
      }
    }
    this.ttsWebVoices = await this.ttsWebClient.getAllVoices();
    this.ttsEdgeVoices = await this.ttsEdgeClient.getAllVoices();
  }

  setBookHash(bookHash: string) {
    this.#bookHash = bookHash;
    this.ttsOpenAIClient?.setCacheContext(bookHash, Math.max(this.#ttsSectionIndex, 0));
  }

  getOpenAICompatibleClient(): OpenAICompatibleTTSClient | null {
    return this.ttsOpenAIClient;
  }

  async applyOpenAICompatibleConfig(config: OpenAICompatibleConfig | null): Promise<boolean> {
    // Never swap the active client under a live speak generator.
    await this.stop();

    try {
      if (!config) {
        this.ttsOpenAIClient?.clearConfig();
        if (this.ttsOpenAIClient) {
          await this.ttsOpenAIClient.shutdown().catch(() => {});
        }
        this.ttsOpenAIClient = null;
        this.ttsOpenAIVoices = [];
        const fallback = this.ttsWebClient.initialized ? this.ttsWebClient : this.ttsEdgeClient;
        if (this.ttsClient.name === 'openai-compatible') {
          this.ttsClient = fallback;
        }
        if (TTSUtils.getPreferredClient() === 'openai-compatible') {
          TTSUtils.setPreferredClient(fallback.name);
        }
        return false;
      }

      let client = this.ttsOpenAIClient;
      if (!client) {
        client = new OpenAICompatibleTTSClient(this, this.appService, config, this.audioCache);
        this.ttsOpenAIClient = client;
      } else {
        client.clearAudioUrls();
        client.setConfig(config);
      }
      const ok = await client.init();
      if (!ok) {
        this.ttsOpenAIVoices = [];
        return false;
      }
      this.ttsOpenAIVoices = await client.getAllVoices();
      client.setCacheContext(this.#bookHash, Math.max(this.#ttsSectionIndex, 0));
      await client.setRate(this.ttsRate);
      this.ttsClient = client;
      TTSUtils.setPreferredClient(client.name);
      return true;
    } finally {
      // Leave a resumable cursor instead of a terminal 'stopped' state so the
      // reader Play button can start playback with the newly selected client.
      this.state = 'setvoice-paused';
    }
  }

  async cacheCurrentChapter(
    onProgress?: (completed: number, total: number) => void,
    signal?: AbortSignal,
  ): Promise<CacheChapterResult> {
    const client = this.ttsOpenAIClient;
    if (!client || this.ttsClient !== client) {
      throw new Error('Custom OpenAI-compatible TTS is not selected');
    }
    // The controller's section follows playback; refresh it to the visible
    // section when the user navigated while paused before opening the panel.
    // While playing, keep the live TTS instance untouched.
    if (this.state !== 'playing') await this.initViewTTS();
    const lyrics = this.getLyrics();
    if (!lyrics || lyrics.sentences.length === 0) {
      throw new Error('No chapter text available to cache');
    }
    const sectionIndex = this.#ttsSectionIndex >= 0 ? this.#ttsSectionIndex : lyrics.sectionIndex;
    client.setCacheContext(this.#bookHash, sectionIndex);
    await client.setRate(this.ttsRate);
    const tts = this.#getTts();
    const entries = this.#lyricsCache?.entries;
    if (!tts?.doc || !entries || entries.length === 0) {
      throw new Error('No chapter text available to cache');
    }
    // Enumerate from an independent TTS instance over the same document so the
    // cache texts go through the exact from(range) → preprocess → mark path
    // used by sentence-scoped playback, without moving the playback cursor.
    const { TTS } = await import('foliate-js/tts.js');
    const cacheTts = new TTS(tts.doc, textWalker, this.#getNodeFilter(), () => {}, 'sentence');
    const texts: string[] = [];
    for (const entry of entries) {
      texts.push(await this.#prepareTextForCache(entry, cacheTts));
    }
    const params: CacheChapterParams = {
      bookHash: this.#bookHash || 'unknown',
      sectionIndex,
      voiceId: client.getVoiceId(),
      rate: client.getRate(),
      texts,
      synthesize: (text, childSignal) => client.synthesize(text, childSignal),
      onProgress,
      signal,
    };
    return this.audioCache.cacheChapter(params);
  }

  /**
   * Generate the exact first-mark text playback would synthesize for this
   * sentence, including em-dash/ellipsis rewrites, language filtering and
   * proofread/TTS preprocessing. The independent TTS instance keeps the live
   * playback cursor untouched.
   */
  async #prepareTextForCache(
    entry: TTSLyricEntry,
    tts: NonNullable<FoliateView['tts']>,
  ): Promise<string> {
    const ssml = tts.from(entry.range);
    if (!ssml) return entry.text;
    const processed = await this.#preprocessSSML(ssml);
    if (!processed) return entry.text;
    const { plainText, marks } = parseSSMLMarks(processed);
    const prepared = (marks[0]?.text ?? plainText).trim().replace(/\s+/g, ' ');
    return prepared || entry.text;
  }

  async getAudioCacheStats() {
    return this.audioCache.getStats();
  }

  async clearAudioCache() {
    await this.audioCache.clear();
  }

  #getTts(): FoliateView['tts'] {
    return this.view?.tts ?? this.#tts;
  }

  #getPrimaryContent() {
    if (!this.#attached || !this.view?.renderer) return undefined;
    return getPrimaryContent(this.view.renderer) as
      | { doc: Document; index?: number; overlayer?: Overlayer }
      | undefined;
  }

  #getNodeFilter() {
    return createRejectFilter({
      tags: ['rt'],
      contents: [{ tag: 'a', content: /^[\[\(]?[\*\d]+[\)\]]?$/ }],
    });
  }

  #getVisibleRange(range: Range): Range | null {
    const content = this.#getPrimaryContent();
    if (!content?.doc || content.index !== this.#ttsSectionIndex) return null;
    try {
      // The active TTS document may have been created headlessly for a section
      // transition; CFI round-trip anchors the range in the document the
      // renderer is actually showing.
      const cfi = this.view.getCFI(content.index ?? this.#ttsSectionIndex, range);
      return this.view.resolveCFI(cfi).anchor(content.doc) ?? null;
    } catch {
      return null;
    }
  }

  #getHighlighter() {
    return (range: Range) => {
      if (this.#suppressMarkHighlight) return;
      const content = this.#getPrimaryContent();
      if (!content?.doc || content.index !== this.#ttsSectionIndex) return;
      const visibleRange = this.#getVisibleRange(range);
      if (!visibleRange) return;
      const { style, color } = this.options;
      try {
        content.overlayer?.remove(HIGHLIGHT_KEY);
        content.overlayer?.add(HIGHLIGHT_KEY, visibleRange, Overlayer[style], { color });
      } catch (error) {
        console.warn('Failed to highlight TTS range:', error);
      }
    };
  }

  #clearHighlighter() {
    try {
      const { overlayer } = (this.#getPrimaryContent() || {}) as { overlayer?: Overlayer };
      overlayer?.remove(HIGHLIGHT_KEY);
    } catch {
      // The renderer may already be destroyed when the book closes.
    }
  }

  /**
   * Enter headless mode: audio, the abort signal and the in-flight speak
   * generator stay untouched while layout-dependent callbacks are severed.
   * view.close() keeps view.book (and its section documents) alive, so
   * navigation can continue without a renderer.
   */
  detachView() {
    if (!this.#attached) return;
    this.#tts = this.#getTts();
    this.#clearHighlighter();
    this.#attached = false;
    this.preprocessCallback = undefined;
    this.onSectionChange = undefined;
    this.view.tts = null;
  }

  setSentenceBySentence(enabled: boolean) {
    this.sentenceBySentence = enabled;
    if (!enabled) this.#sentencePausedIndex = -1;
  }

  setABStart(): boolean {
    const ok = this.abLoop.setStart(this.#currentSentenceIndex);
    if (ok) this.#dispatchABLoopChange();
    return ok;
  }

  setABEnd(): boolean {
    const ok = this.abLoop.setEnd(this.#currentSentenceIndex);
    if (ok) this.#dispatchABLoopChange();
    return ok;
  }

  startABLoop(): boolean {
    const ok = this.abLoop.startLooping();
    if (!ok) return false;
    this.#dispatchABLoopChange();
    // Rebase immediately, even while playing: the in-flight block was not
    // created with sentence scoping, so letting it finish would read past B
    // before the first loop and consume a repeat from the counter.
    if (this.abLoop.aIndex !== null) {
      void this.#speakSentenceIndex(this.abLoop.aIndex);
    }
    return true;
  }

  setABLoopCount(maxLoops: number | null) {
    this.abLoop.setMaxLoops(maxLoops);
    this.#dispatchABLoopChange();
  }

  clearABLoop() {
    this.abLoop.clear();
    this.#dispatchABLoopChange();
  }

  getABLoopState(): ABLoopSnapshot {
    return this.abLoop.snapshot();
  }

  #dispatchABLoopChange() {
    this.dispatchEvent(new CustomEvent('tts-ab-loop-change', { detail: this.abLoop.snapshot() }));
  }

  /**
   * Called by a TTS client when the spoken sentence starts. `words` are the
   * words in playback order; an empty list falls back to sentence highlight.
   */
  prepareSpeakWords(words: string[]) {
    if (!this.#speakWordsArmed) return;
    const range = this.#getTts()?.getLastRange();
    if (!range) return;

    this.#speakWordBaseRange = range;
    const offsets = computeWordOffsets(range.toString(), words);
    this.#speakWordOffsets = offsets;
    this.#speakWordRanges = [];
    const firstMatched = offsets.findIndex((offset) => offset !== null);
    if (words.length === 0 || firstMatched === -1) {
      // The spoken text was rewritten by proofreading/preprocessing or does not
      // map onto the rendered sentence: keep the sentence highlight instead of
      // leaving a stale highlight from the previous sentence.
      this.#getHighlighter()(range.cloneRange());
      return;
    }

    this.dispatchSpeakWord(firstMatched);
  }

  dispatchSpeakWord(index: number) {
    const base = this.#speakWordBaseRange;
    if (!base) return;
    let range = this.#speakWordRanges[index];
    if (range === undefined) {
      const offset = this.#speakWordOffsets[index];
      range = offset ? getTextSubRange(base, offset.start, offset.end) : null;
      this.#speakWordRanges[index] = range;
    }
    if (!range) return;

    this.#getHighlighter()(range.cloneRange());
    if (this.#attached) {
      const visibleRange = this.#getVisibleRange(range);
      if (visibleRange) {
        this.dispatchEvent(new CustomEvent('tts-highlight-word', { detail: visibleRange }));
      }
    }
  }

  /** Restore the sentence highlight when a client cannot report word timing. */
  cancelWordHighlight() {
    const base = this.#speakWordBaseRange;
    if (base) this.#getHighlighter()(base.cloneRange());
  }

  #resetSpeakWords() {
    this.#speakWordsArmed = false;
    this.#speakWordBaseRange = null;
    this.#speakWordOffsets = [];
    this.#speakWordRanges = [];
    this.#suppressMarkHighlight = false;
  }

  async #initTTSForSection(sectionIndex: number, doc?: Document): Promise<boolean> {
    const sections = this.view.book.sections;
    if (!sections || sectionIndex < 0 || sectionIndex >= sections.length) return false;

    const previousLoopState = this.abLoop.state;
    this.abLoop.onSectionChange(sectionIndex);
    if (previousLoopState !== 'idle' && this.abLoop.state === 'idle') {
      this.#dispatchABLoopChange();
    }
    this.ttsOpenAIClient?.setCacheContext(this.#bookHash, sectionIndex);

    if (!doc) {
      const content = this.#getPrimaryContent();
      if (content?.doc && (content.index ?? 0) === sectionIndex) {
        doc = content.doc;
      } else {
        doc = await sections[sectionIndex]?.createDocument?.();
      }
    }
    if (!doc) return false;

    if (this.#tts && this.#tts.doc === doc) {
      this.#ttsSectionIndex = sectionIndex;
      if (this.#attached) this.view.tts = this.#tts;
      return true;
    }

    let granularity: TTSGranularity = this.view.language?.isCJK ? 'sentence' : 'word';
    const supportedGranularities = this.ttsClient.getGranularities();
    if (!supportedGranularities.includes(granularity)) {
      granularity = supportedGranularities[0]!;
    }

    const { TTS } = await import('foliate-js/tts.js');
    this.#tts = new TTS(
      doc,
      textWalker,
      this.#getNodeFilter(),
      this.#getHighlighter(),
      granularity,
    );
    this.#ttsSectionIndex = sectionIndex;
    this.#lyricsCache = null;
    this.#currentSentenceIndex = -1;
    this.#lastMarkRange = null;
    if (this.#attached) this.view.tts = this.#tts;
    return true;
  }

  async initViewTTS(options?: TTSHighlightOptions) {
    if (options) {
      this.options.style = options.style;
      this.options.color = options.color;
    }
    if (!this.#attached) return;
    const content = this.#getPrimaryContent();
    const sectionIndex = content?.index ?? this.view.renderer?.primaryIndex ?? 0;
    await this.#initTTSForSection(sectionIndex, content?.doc);
  }

  // Navigate the view to the next section so TTS follows its own location
  // instead of paging forward from wherever the user has scrolled the view.
  // Headless playback reads the next section document directly because the
  // renderer no longer exists once the book is closed.
  async #gotoNextSection(): Promise<boolean> {
    const sections = this.view.book.sections;
    const nextIndex = this.#ttsSectionIndex + 1;
    if (!sections || nextIndex >= sections.length) return false;
    if (this.#attached) {
      if (this.onSectionChange) {
        await this.onSectionChange(nextIndex);
      } else {
        await this.view.renderer.goTo?.({ index: nextIndex });
      }
    }
    return this.#initTTSForSection(nextIndex);
  }

  /**
   * Enumerate the current section's sentences for the lyrics-style view.
   * The ranges double as jump targets for "tap a line to read it".
   */
  getLyrics(): TTSLyrics | null {
    const tts = this.#getTts();
    if (!tts || !tts.doc) return null;

    if (!this.#lyricsCache || this.#lyricsCache.doc !== tts.doc) {
      const entries: TTSLyricEntry[] = [];
      for (const entry of getSentences(tts.doc, textWalker, this.#getNodeFilter(), 'sentence')) {
        const text = entry.range.toString().trim();
        if (!text) continue;
        entries.push({ text, markName: entry.markName, range: entry.range });
      }
      this.#lyricsCache = { doc: tts.doc, sectionIndex: this.#ttsSectionIndex, entries };
    }

    this.#currentSentenceIndex = this.#indexOfLyricRange(this.#lastMarkRange);
    return {
      sectionIndex: this.#lyricsCache.sectionIndex,
      sentences: this.#lyricsCache.entries.map((entry) => entry.text),
      currentIndex: this.#currentSentenceIndex,
    };
  }

  #indexOfLyricRange(range: Range | null): number {
    if (!range || !this.#lyricsCache) return -1;
    const entries = this.#lyricsCache.entries;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      try {
        if (
          entry.range.compareBoundaryPoints(Range.START_TO_START, range) <= 0 &&
          entry.range.compareBoundaryPoints(Range.END_TO_END, range) >= 0
        ) {
          return i;
        }
      } catch {
        return -1;
      }
    }
    return -1;
  }

  /** Jump to and speak a sentence from the current section's lyric list. */
  async speakSentenceAt(index: number): Promise<boolean> {
    await this.initViewTTS();
    return this.#speakSentenceIndex(index);
  }

  async #speakSentenceIndex(index: number): Promise<boolean> {
    this.getLyrics();
    const entry = this.#lyricsCache?.entries[index];
    const tts = this.#getTts();
    if (!entry || !tts) return false;

    await this.stop();
    const ssml = tts.from(entry.range);
    if (!ssml) return false;
    this.#speak(ssml);
    this.preloadNextSSML();
    return true;
  }

  async preloadSSML(ssml: string | undefined, signal: AbortSignal) {
    if (!ssml) return;
    const iter = await this.ttsClient.speak(ssml, signal, true);
    for await (const _ of iter);
  }

  async preloadNextSSML(count: number = 4) {
    const tts = this.#getTts();
    if (!tts) return;
    let preloaded = 0;
    for (let i = 0; i < count; i++) {
      const ssml = await this.#preprocessSSML(tts.next());
      this.preloadSSML(ssml, new AbortController().signal);
      if (ssml) preloaded++;
    }
    for (let i = 0; i < preloaded; i++) {
      tts.prev();
    }
  }

  async #preprocessSSML(ssml?: string) {
    if (!ssml) return;
    ssml = ssml
      .replace(/<emphasis[^>]*>([^<]+)<\/emphasis>/g, '$1')
      .replace(/[–—]/g, ',')
      .replace('<break/>', ' ')
      .replace(/\.{3,}/g, '   ')
      .replace(/……/g, '  ')
      .replace(/\*/g, ' ')
      .replace(/·/g, ' ');

    if (this.ttsTargetLang) {
      ssml = filterSSMLWithLang(ssml, this.ttsTargetLang);
    }

    if (this.preprocessCallback) {
      ssml = await this.preprocessCallback(ssml);
    }

    return ssml;
  }

  async #speak(ssml: string | undefined | Promise<string>, oneTime = false) {
    await this.stop();
    this.#sentencePausedIndex = -1;
    const speakAbort = new AbortController();
    this.#currentSpeakAbortController = speakAbort;
    const { signal } = speakAbort;

    this.#currentSpeakPromise = new Promise(async (resolve, reject) => {
      try {
        console.log('TTS speak');
        this.state = 'playing';

        signal.addEventListener('abort', () => {
          resolve();
        });

        ssml = await this.#preprocessSSML(await ssml);
        if (!ssml) {
          this.#nossmlCnt++;
          // FIXME: in case we are at the end of the book, need a better way to handle this
          if (this.#nossmlCnt < 10 && this.state === 'playing' && !oneTime) {
            resolve();
            if (await this.#gotoNextSection()) {
              await this.forward();
            } else {
              await this.stop();
              // End of book: let the UI release the controller and media session.
              this.dispatchEvent(new CustomEvent('tts-end'));
            }
          }
          console.log('no SSML, skipping for', this.#nossmlCnt);
          return;
        } else {
          this.#nossmlCnt = 0;
        }

        const { plainText, marks } = parseSSMLMarks(ssml);
        if ((!plainText || marks.length === 0) && !oneTime) {
          resolve();
          return await this.forward();
        } else {
          this.dispatchSpeakMark(marks[0]);
        }
        await this.preloadSSML(ssml, signal);
        const oneSentence =
          !oneTime && (this.sentenceBySentence || this.abLoop.state === 'looping');
        this.#speakOneSentence = oneSentence;
        const iter = await this.ttsClient.speak(ssml, signal, false, {
          stopAfterFirstMark: oneSentence,
        });
        let lastCode: string | undefined;
        let lastError = '';
        for await (const { code, message } of iter) {
          if (signal.aborted) {
            resolve();
            return;
          }
          lastCode = code;
          if (code === 'error' && message) lastError = message;
        }

        if (lastCode === 'error' && !signal.aborted) {
          resolve();
          this.error(new Error(lastError || 'TTS playback failed'));
          return;
        }

        if (lastCode === 'end' && this.state === 'playing' && !oneTime) {
          resolve();
          await this.#handleSentenceEnd();
        }
        resolve();
      } catch (e) {
        if (signal.aborted) {
          resolve();
        } else {
          reject(e);
        }
      } finally {
        // A newer speak may already own the slot (A-B loop / sentence mode
        // restarts from inside this promise); never abort that one.
        if (this.#currentSpeakAbortController === speakAbort) {
          speakAbort.abort();
          this.#currentSpeakAbortController = null;
        }
      }
    });

    await this.#currentSpeakPromise.catch((e) => this.error(e));
  }

  async #handleSentenceEnd() {
    const index = this.#currentSentenceIndex;
    if (index < 0) {
      await this.forward();
      return;
    }

    const tick = this.abLoop.onSentenceCompleted(index);
    if (tick === 'loop' && this.abLoop.aIndex !== null) {
      if (await this.#speakSentenceIndex(this.abLoop.aIndex)) return;
    }
    if (tick === 'finished') {
      this.#dispatchABLoopChange();
    } else if (
      this.abLoop.state === 'looping' &&
      this.abLoop.bIndex !== null &&
      index < this.abLoop.bIndex
    ) {
      if (await this.#speakSentenceIndex(index + 1)) return;
    }

    if (this.sentenceBySentence) {
      this.#sentencePausedIndex = index;
      this.state = 'stop-paused';
      this.dispatchEvent(
        new CustomEvent('tts-sentence-paused', { detail: { sentenceIndex: index } }),
      );
      return;
    }
    // The current chunk was sentence-scoped (A-B loop finished or was cleared
    // mid-interval): continue at the next sentence, not the next paragraph.
    if (this.#speakOneSentence) {
      await this.#continueFromSentence(index);
      return;
    }
    await this.forward();
  }

  /**
   * Continue playback from `index + 1`, crossing into the next section when
   * the current one is exhausted. Returns false after dispatching `tts-end`.
   */
  async #continueFromSentence(index: number): Promise<boolean> {
    const lyrics = this.getLyrics();
    if (lyrics && index + 1 < lyrics.sentences.length) {
      return this.#speakSentenceIndex(index + 1);
    }
    if (await this.#gotoNextSection()) {
      this.getLyrics();
      if (await this.#speakSentenceIndex(0)) return true;
    }
    this.state = 'stopped';
    this.dispatchEvent(new CustomEvent('tts-end'));
    return false;
  }

  async speak(ssml: string | Promise<string>, oneTime = false) {
    await this.initViewTTS();
    this.#speak(ssml, oneTime).catch((e) => this.error(e));
    this.preloadNextSSML();
    this.dispatchSpeakMark();
  }

  play() {
    if (this.state !== 'playing') {
      this.start();
    } else {
      this.pause();
    }
  }

  async start() {
    await this.initViewTTS();
    if (this.#sentencePausedIndex >= 0) {
      const index = this.#sentencePausedIndex;
      this.#sentencePausedIndex = -1;
      await this.#speakSentenceIndex(index);
      return;
    }
    const tts = this.#getTts();
    const wasPaused = this.state.includes('paused');
    const ssml = wasPaused ? tts?.resume() : tts?.start();
    // `#speak()` stops the active client before speaking the new SSML, so
    // resuming an audio client here only races that stop: on real browsers
    // play() on an empty <audio> src rejects with NotSupportedError, or a
    // pending play() is interrupted by the stop with AbortError. Both used to
    // surface through error() and tear the reading session down.
    // Speech synthesis is the exception: its paused flag survives cancel(),
    // so clear just that flag without going through the audio clients.
    if (wasPaused && this.ttsClient.name === 'web-speech') {
      const synth = typeof window !== 'undefined' ? window.speechSynthesis : undefined;
      if (synth?.paused) synth.resume();
    }
    this.#speak(ssml);
    this.preloadNextSSML();
  }

  async pause() {
    this.state = 'paused';
    if (!(await this.ttsClient.pause().catch((e) => this.error(e)))) {
      await this.stop();
      this.state = 'stop-paused';
    }
  }

  async resume() {
    this.state = 'playing';
    await this.ttsClient.resume().catch((e) => this.error(e));
  }

  async stop() {
    if (this.#currentSpeakAbortController) {
      this.#currentSpeakAbortController.abort();
    }
    await this.ttsClient.stop().catch((e) => this.error(e));

    if (this.#currentSpeakPromise) {
      const timeout = new Promise((_, reject) =>
        setTimeout(() => reject(new Error('Stop operation timed out')), 3000),
      );
      await Promise.race([this.#currentSpeakPromise.catch((e) => this.error(e)), timeout]).catch(
        (e) => this.error(e),
      );
      this.#currentSpeakPromise = null;
    }
    this.state = 'stopped';
  }

  // goto previous mark/paragraph
  async backward(byMark = false) {
    await this.initViewTTS();
    if (this.sentenceBySentence && this.state !== 'playing' && byMark) {
      const lyrics = this.getLyrics();
      const target = (lyrics?.currentIndex ?? 0) - 1;
      if (lyrics && target >= 0 && target < lyrics.sentences.length) {
        this.#sentencePausedIndex = -1;
        if (await this.#speakSentenceIndex(target)) return;
      }
    }
    const tts = this.#getTts();
    if (this.state === 'playing') {
      await this.stop();
      if (byMark) this.#speak(tts?.prevMark());
      else this.#speak(tts?.prev());
    } else {
      await this.stop();
      this.state = 'backward-paused';
      this.#sentencePausedIndex = -1;
      const ssml = byMark ? tts?.prevMark(true) : tts?.prev(true);
      this.#dispatchPausedNavigationMark(ssml);
    }
  }

  // goto next mark/paragraph
  async forward(byMark = false) {
    await this.initViewTTS();
    if (this.sentenceBySentence && this.state !== 'playing' && byMark) {
      const lyrics = this.getLyrics();
      const current = lyrics?.currentIndex ?? -1;
      const target = current + 1;
      if (lyrics && target >= 0 && target < lyrics.sentences.length) {
        this.#sentencePausedIndex = -1;
        if (await this.#speakSentenceIndex(target)) return;
      } else if (lyrics && current >= 0) {
        // Last sentence of the section: sentence mode must advance into the
        // next chapter instead of dead-ending on nextMark().
        this.#sentencePausedIndex = -1;
        await this.#continueFromSentence(current);
        return;
      }
    }
    const tts = this.#getTts();
    if (this.state === 'playing') {
      await this.stop();
      if (byMark) this.#speak(tts?.nextMark());
      else {
        this.#speak(tts?.next());
        this.preloadNextSSML();
      }
    } else {
      await this.stop();
      this.state = 'forward-paused';
      this.#sentencePausedIndex = -1;
      const ssml = byMark ? tts?.nextMark(true) : tts?.next(true);
      this.#dispatchPausedNavigationMark(ssml);
    }
  }

  // Paused prev/next moves the TTS cursor without speaking; surface the new
  // first mark so lyrics/cursor followers stay in sync.
  #dispatchPausedNavigationMark(ssml: string | undefined) {
    if (!ssml) return;
    const { marks } = parseSSMLMarks(ssml);
    if (marks[0]) this.dispatchSpeakMark(marks[0]);
  }

  async setLang(lang: string) {
    this.ttsLang = lang;
    this.setPrimaryLang(lang);
  }

  async setPrimaryLang(lang: string) {
    if (this.ttsEdgeClient.initialized) this.ttsEdgeClient.setPrimaryLang(lang);
    if (this.ttsWebClient.initialized) this.ttsWebClient.setPrimaryLang(lang);
    if (this.ttsNativeClient?.initialized) this.ttsNativeClient?.setPrimaryLang(lang);
    if (this.ttsOpenAIClient?.initialized) this.ttsOpenAIClient.setPrimaryLang(lang);
  }

  async setRate(rate: number) {
    this.state = 'setrate-paused';
    this.ttsRate = rate;
    await this.ttsClient.setRate(this.ttsRate);
  }

  async getVoices(lang: string) {
    const ttsWebVoices = await this.ttsWebClient.getVoices(lang);
    const ttsEdgeVoices = await this.ttsEdgeClient.getVoices(lang);
    const ttsNativeVoices = (await this.ttsNativeClient?.getVoices(lang)) ?? [];
    const ttsOpenAIVoices = (await this.ttsOpenAIClient?.getVoices(lang)) ?? [];

    const voicesGroups = [
      ...ttsOpenAIVoices,
      ...ttsNativeVoices,
      ...ttsEdgeVoices,
      ...ttsWebVoices,
    ];
    return voicesGroups;
  }

  async setVoice(voiceId: string, lang: string) {
    this.state = 'setvoice-paused';
    const useEdgeTTS = !!this.ttsEdgeVoices.find(
      (voice) => (voiceId === '' || voice.id === voiceId) && !voice.disabled,
    );
    const useNativeTTS = !!this.ttsNativeVoices.find(
      (voice) => (voiceId === '' || voice.id === voiceId) && !voice.disabled,
    );
    const useOpenAITTS = !!this.ttsOpenAIVoices.find(
      (voice) => (voiceId === '' || voice.id === voiceId) && !voice.disabled,
    );
    if (useEdgeTTS) {
      this.ttsClient = this.ttsEdgeClient;
      await this.ttsClient.setRate(this.ttsRate);
    } else if (useNativeTTS) {
      if (!this.ttsNativeClient) {
        throw new Error('Native TTS client is not available');
      }
      this.ttsClient = this.ttsNativeClient;
      await this.ttsClient.setRate(this.ttsRate);
    } else if (useOpenAITTS) {
      if (!this.ttsOpenAIClient) {
        throw new Error('OpenAI-compatible TTS client is not available');
      }
      this.ttsClient = this.ttsOpenAIClient;
      await this.ttsClient.setRate(this.ttsRate);
    } else {
      this.ttsClient = this.ttsWebClient;
      await this.ttsClient.setRate(this.ttsRate);
    }
    TTSUtils.setPreferredClient(this.ttsClient.name);
    TTSUtils.setPreferredVoice(this.ttsClient.name, lang, voiceId);
    await this.ttsClient.setVoice(voiceId);
  }

  getVoiceId() {
    return this.ttsClient.getVoiceId();
  }

  getSpeakingLang() {
    return this.ttsClient.getSpeakingLang();
  }

  setTargetLang(lang: string) {
    this.ttsTargetLang = lang;
  }

  dispatchSpeakMark(mark?: TTSMark) {
    if (!mark) {
      this.dispatchEvent(new CustomEvent('tts-speak-mark', { detail: { text: '' } }));
      return;
    }

    this.#resetSpeakWords();
    const supportsWords = this.ttsClient.supportsWordBoundaries?.() ?? false;
    // Suppress the sentence flash when word-level updates are coming; the
    // client draws the first word via prepareSpeakWords once audio starts.
    this.#suppressMarkHighlight = supportsWords;
    const range = this.#getTts()?.setMark(mark.name);
    this.#suppressMarkHighlight = false;
    this.#speakWordsArmed = !!range;
    this.#lastMarkRange = range ?? null;
    let sentenceIndex = this.#currentSentenceIndex;
    if (this.#lyricsCache) {
      sentenceIndex = this.#indexOfLyricRange(this.#lastMarkRange);
      this.#currentSentenceIndex = sentenceIndex;
    }

    // Consumers read the controller's lyrics position in this event, so the
    // mark bookkeeping above must happen first.
    this.dispatchEvent(new CustomEvent('tts-speak-mark', { detail: mark }));
    if (this.#lyricsCache) {
      this.dispatchEvent(
        new CustomEvent('tts-sentence-change', {
          detail: { sectionIndex: this.#ttsSectionIndex, sentenceIndex },
        }),
      );
    }
    // Ranges from a closed (headless) document cannot drive the new view's
    // overlay; the reader adopts the session without re-attaching it.
    if (this.#attached) {
      let visibleRange = range;
      const content = this.#getPrimaryContent();
      if (visibleRange && content?.doc && content.index === this.#ttsSectionIndex) {
        try {
          const cfi = this.view.getCFI(this.#ttsSectionIndex, visibleRange);
          visibleRange = this.view.resolveCFI(cfi).anchor(content.doc) ?? visibleRange;
        } catch {
          // Keep the original range if the section document is mid-render.
        }
      }
      this.dispatchEvent(new CustomEvent('tts-highlight-mark', { detail: visibleRange }));
    }
  }

  error(e: unknown) {
    console.error(e);
    this.state = 'stopped';
    const message = e instanceof Error ? e.message : String(e);
    this.dispatchEvent(new CustomEvent('tts-error', { detail: { message } }));
  }

  async shutdown() {
    await this.stop();
    if (this.#attached) {
      this.#clearHighlighter();
    }
    if (this.view?.tts === this.#tts) {
      this.view.tts = null;
    }
    this.#attached = false;
    this.#tts = null;
    this.#lyricsCache = null;
    this.#resetSpeakWords();
    this.abLoop.clear();
    this.#sentencePausedIndex = -1;
    this.#speakOneSentence = false;
    if (this.ttsWebClient.initialized) {
      await this.ttsWebClient.shutdown();
    }
    if (this.ttsEdgeClient.initialized) {
      await this.ttsEdgeClient.shutdown();
    }
    if (this.ttsNativeClient?.initialized) {
      await this.ttsNativeClient.shutdown();
    }
    if (this.ttsOpenAIClient?.initialized) {
      await this.ttsOpenAIClient.shutdown();
    }
  }
}
