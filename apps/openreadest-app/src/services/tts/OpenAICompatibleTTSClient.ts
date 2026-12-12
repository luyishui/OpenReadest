import { TTSAudioCache } from './audioCache';
import { TTSClient, TTSMessageEvent, TTSPlayOptions } from './TTSClient';
import { parseSSMLMarks } from '@/utils/ssml';
import { TTSGranularity, TTSVoice, TTSVoicesGroup } from './types';
import { TTSController } from './TTSController';
import { AppService } from '@/types/system';

export type OpenAICompatibleAudioFormat = 'mp3' | 'opus' | 'wav';

export interface OpenAICompatibleConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  voice: string;
  format: OpenAICompatibleAudioFormat;
}

const STORAGE_KEY = 'openaiCompatibleTTSConfig';

export const DEFAULT_OPENAI_COMPATIBLE_CONFIG: OpenAICompatibleConfig = {
  baseUrl: 'https://api.openai.com/v1/audio/speech',
  apiKey: '',
  model: 'tts-1',
  voice: 'alloy',
  format: 'mp3',
};

export const OPENAI_COMPATIBLE_VOICES = [
  'alloy',
  'ash',
  'ballad',
  'coral',
  'echo',
  'fable',
  'nova',
  'onyx',
  'sage',
  'shimmer',
  'verse',
];

const isHttpUrl = (value: string): boolean => {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
};

export const normalizeOpenAICompatibleConfig = (
  config: Partial<OpenAICompatibleConfig>,
): OpenAICompatibleConfig => ({
  baseUrl: (config.baseUrl ?? DEFAULT_OPENAI_COMPATIBLE_CONFIG.baseUrl).trim(),
  apiKey: (config.apiKey ?? '').trim(),
  model: (config.model ?? DEFAULT_OPENAI_COMPATIBLE_CONFIG.model).trim(),
  voice: (config.voice ?? DEFAULT_OPENAI_COMPATIBLE_CONFIG.voice).trim(),
  format: config.format ?? DEFAULT_OPENAI_COMPATIBLE_CONFIG.format,
});

export const isOpenAICompatibleConfigValid = (config: OpenAICompatibleConfig): boolean =>
  isHttpUrl(config.baseUrl) &&
  !!config.model &&
  !!config.voice &&
  (config.format === 'mp3' || config.format === 'opus' || config.format === 'wav');

export const loadOpenAICompatibleConfig = (): OpenAICompatibleConfig | null => {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (!stored) return null;
    const parsed = normalizeOpenAICompatibleConfig(
      JSON.parse(stored) as Partial<OpenAICompatibleConfig>,
    );
    return isOpenAICompatibleConfigValid(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

export const saveOpenAICompatibleConfig = (config: OpenAICompatibleConfig): void => {
  const normalized = normalizeOpenAICompatibleConfig(config);
  localStorage.setItem(STORAGE_KEY, JSON.stringify(normalized));
};

export const clearOpenAICompatibleConfig = (): void => {
  localStorage.removeItem(STORAGE_KEY);
};

/** Replace the API key with a stable marker before a message reaches logs. */
export const redactSecret = (message: string, secret: string): string => {
  if (!secret) return message;
  return message.split(secret).join('[redacted]');
};

export class OpenAICompatibleTTSError extends Error {
  status?: number;

  constructor(message: string, status?: number) {
    super(message);
    this.name = 'OpenAICompatibleTTSError';
    this.status = status;
  }
}

const PRELOAD_CONCURRENCY = 2;
const MAX_AUDIO_URLS = 32;

export class OpenAICompatibleTTSClient implements TTSClient {
  name = 'openai-compatible';
  initialized = false;
  controller?: TTSController;
  appService?: AppService | null;

  #config: OpenAICompatibleConfig | null;
  #audioCache: TTSAudioCache;
  #timeoutMs: number;

  #primaryLang = 'en';
  #speakingLang = '';
  #currentVoiceId = '';
  #rate = 1.0;
  #bookHash = '';
  #sectionIndex = 0;

  #audioElement: HTMLAudioElement | null = null;
  #audioUrls = new Map<string, string>();
  #preloadActive = 0;
  #preloadWaiters: (() => void)[] = [];

  constructor(
    controller?: TTSController,
    appService?: AppService | null,
    config: OpenAICompatibleConfig | null = loadOpenAICompatibleConfig(),
    audioCache: TTSAudioCache = new TTSAudioCache(),
    timeoutMs: number = 30000,
  ) {
    this.controller = controller;
    this.appService = appService;
    this.#config = config ? normalizeOpenAICompatibleConfig(config) : null;
    this.#audioCache = audioCache;
    this.#timeoutMs = timeoutMs;
    this.#currentVoiceId = this.#config?.voice ?? DEFAULT_OPENAI_COMPATIBLE_CONFIG.voice;
  }

  async init(): Promise<boolean> {
    if (!this.#config) {
      this.#config = loadOpenAICompatibleConfig();
    }
    this.initialized = !!this.#config && isOpenAICompatibleConfigValid(this.#config);
    return this.initialized;
  }

  getConfig(): OpenAICompatibleConfig | null {
    return this.#config ? { ...this.#config } : null;
  }

  setConfig(config: OpenAICompatibleConfig): void {
    this.#config = normalizeOpenAICompatibleConfig(config);
    this.#currentVoiceId = this.#config.voice;
    saveOpenAICompatibleConfig(this.#config);
    this.initialized = isOpenAICompatibleConfigValid(this.#config);
  }

  clearConfig(): void {
    clearOpenAICompatibleConfig();
    this.#config = null;
    this.initialized = false;
  }

  setCacheContext(bookHash: string, sectionIndex: number): void {
    this.#bookHash = bookHash;
    this.#sectionIndex = sectionIndex;
  }

  getAudioCache(): TTSAudioCache {
    return this.#audioCache;
  }

  clearAudioUrls(): void {
    for (const url of this.#audioUrls.values()) {
      URL.revokeObjectURL(url);
    }
    this.#audioUrls.clear();
  }

  #cacheKey(text: string): string {
    return TTSAudioCache.buildKey({
      bookHash: this.#bookHash,
      sectionIndex: this.#sectionIndex,
      voiceId: this.#currentVoiceId,
      rate: this.#rate,
      text,
    });
  }

  #requireConfig(): OpenAICompatibleConfig {
    if (!this.#config || !isOpenAICompatibleConfigValid(this.#config)) {
      throw new OpenAICompatibleTTSError('OpenAI-compatible TTS is not configured');
    }
    return this.#config;
  }

  #sanitize(error: unknown): Error {
    const message = error instanceof Error ? error.message : String(error);
    const redacted = redactSecret(message, this.#config?.apiKey ?? '');
    const sanitized = new OpenAICompatibleTTSError(
      redacted,
      error instanceof OpenAICompatibleTTSError ? error.status : undefined,
    );
    sanitized.name = error instanceof Error ? error.name : 'Error';
    return sanitized;
  }

  async #fetchAudio(text: string, externalSignal?: AbortSignal): Promise<Blob> {
    const config = this.#requireConfig();
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort();
      else externalSignal.addEventListener('abort', onAbort, { once: true });
    }
    const timer = setTimeout(() => controller.abort(), this.#timeoutMs);

    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'audio/*',
      };
      if (config.apiKey) {
        headers['Authorization'] = `Bearer ${config.apiKey}`;
      }
      const response = await fetch(config.baseUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: config.model,
          input: text,
          voice: this.#currentVoiceId || config.voice,
          response_format: config.format,
          speed: Math.min(4, Math.max(0.25, this.#rate)),
        }),
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new OpenAICompatibleTTSError(
          `OpenAI-compatible TTS request failed: ${response.status} ${response.statusText}`,
          response.status,
        );
      }
      const blob = await response.blob();
      if (!blob.size) {
        throw new OpenAICompatibleTTSError('OpenAI-compatible TTS returned empty audio');
      }
      return blob;
    } catch (error) {
      if (externalSignal?.aborted) throw this.#sanitize(new Error('Aborted'));
      if (controller.signal.aborted) {
        throw this.#sanitize(new Error('OpenAI-compatible TTS request timed out'));
      }
      throw this.#sanitize(error);
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onAbort);
    }
  }

  /**
   * Cache-first synthesis used by playback and chapter pre-caching. A cache
   * hit performs no network request.
   */
  async synthesize(text: string, signal?: AbortSignal): Promise<Blob> {
    const key = this.#cacheKey(text);
    let cached: Blob | null = null;
    try {
      cached = await this.#audioCache.getAudio(key);
    } catch {
      // Storage unavailable: treat as a miss and keep playback working.
    }
    if (cached) return cached;

    const blob = await this.#fetchAudio(text, signal);
    const config = this.#requireConfig();
    try {
      await this.#audioCache.putAudio(key, blob, {
        bookHash: this.#bookHash,
        sectionIndex: this.#sectionIndex,
        voiceId: this.#currentVoiceId || config.voice,
        rate: this.#rate,
        textHash: key.split('|').at(-1) ?? '',
      });
    } catch (error) {
      console.warn('Failed to persist TTS audio cache:', this.#sanitize(error).message);
    }
    return blob;
  }

  async #withPreloadSlot<T>(task: () => Promise<T>): Promise<T> {
    while (this.#preloadActive >= PRELOAD_CONCURRENCY) {
      await new Promise<void>((resolve) => this.#preloadWaiters.push(resolve));
    }
    this.#preloadActive += 1;
    try {
      return await task();
    } finally {
      this.#preloadActive -= 1;
      this.#preloadWaiters.shift()?.();
    }
  }

  #getAudioUrl(blob: Blob, text: string): string {
    const key = this.#cacheKey(text);
    const existing = this.#audioUrls.get(key);
    if (existing) return existing;

    const url = URL.createObjectURL(blob);
    this.#audioUrls.set(key, url);
    if (this.#audioUrls.size > MAX_AUDIO_URLS) {
      const oldestKey = this.#audioUrls.keys().next().value;
      if (oldestKey) {
        const oldestUrl = this.#audioUrls.get(oldestKey);
        if (oldestUrl) URL.revokeObjectURL(oldestUrl);
        this.#audioUrls.delete(oldestKey);
      }
    }
    return url;
  }

  async *speak(
    ssml: string,
    signal: AbortSignal,
    preload = false,
    options?: TTSPlayOptions,
  ): AsyncGenerator<TTSMessageEvent> {
    this.#requireConfig();
    const { marks } = parseSSMLMarks(ssml, this.#primaryLang);
    const stopAfterFirstMark = options?.stopAfterFirstMark ?? false;

    if (preload) {
      for (const mark of marks) {
        if (signal.aborted) return;
        await this.#withPreloadSlot(() => this.synthesize(mark.text, signal)).catch((error) => {
          console.warn('OpenAI-compatible TTS preload failed:', this.#sanitize(error).message);
        });
      }
      yield { code: 'end', message: 'Preload finished' };
      return;
    }

    await this.stop();
    if (!this.#audioElement) {
      this.#audioElement = new Audio();
    }
    const audio = this.#audioElement;
    audio.preload = 'auto';

    for (const mark of marks) {
      this.controller?.dispatchSpeakMark(mark);
      let blob: Blob;
      try {
        blob = await this.synthesize(mark.text, signal);
      } catch (error) {
        yield { code: 'error', message: this.#sanitize(error).message };
        break;
      }
      if (signal.aborted) {
        yield { code: 'error', message: 'Aborted' };
        break;
      }

      const audioUrl = this.#getAudioUrl(blob, mark.text);
      this.#speakingLang = mark.language || this.#primaryLang;
      this.#currentVoiceId ||= this.#config?.voice ?? '';

      yield { code: 'boundary', message: `Start chunk: ${mark.name}`, mark: mark.name };

      const result = await new Promise<TTSMessageEvent>((resolve) => {
        let settled = false;
        const cleanUp = () => {
          audio.onended = null;
          audio.onerror = null;
          audio.src = '';
        };
        const abortHandler = () => {
          if (settled) return;
          settled = true;
          cleanUp();
          resolve({ code: 'error', message: 'Aborted' });
        };
        signal.addEventListener('abort', abortHandler, { once: true });
        audio.onended = () => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', abortHandler);
          cleanUp();
          resolve({ code: 'end', message: `Chunk finished: ${mark.name}` });
        };
        audio.onerror = () => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', abortHandler);
          cleanUp();
          resolve({ code: 'error', message: 'Audio playback error' });
        };
        audio.src = audioUrl;
        audio.playbackRate = 1;
        audio.play().catch((error) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', abortHandler);
          cleanUp();
          resolve({ code: 'error', message: this.#sanitize(error).message });
        });
      });

      yield result;
      if (result.code === 'error' || stopAfterFirstMark) break;
    }
    await this.stop();
  }

  async pause(): Promise<boolean> {
    if (!this.#audioElement) return true;
    this.#audioElement.pause();
    return true;
  }

  async resume(): Promise<boolean> {
    if (!this.#audioElement) return true;
    await this.#audioElement.play().catch(() => {});
    return true;
  }

  async stop(): Promise<void> {
    if (!this.#audioElement) return;
    this.#audioElement.pause();
    this.#audioElement.currentTime = 0;
    this.#audioElement.removeAttribute('src');
    this.#audioElement.src = '';
  }

  setPrimaryLang(lang: string): void {
    this.#primaryLang = lang;
  }

  async setRate(rate: number): Promise<void> {
    // OpenAI's speech endpoint accepts speed in [0.25, 4.0].
    this.#rate = Math.min(4, Math.max(0.25, rate));
  }

  getRate(): number {
    return this.#rate;
  }

  async setPitch(_pitch: number): Promise<void> {
    // OpenAI-compatible speech endpoints do not expose pitch.
  }

  async setVoice(voice: string): Promise<void> {
    if (!voice) return;
    this.#currentVoiceId = voice;
    if (this.#config) {
      this.#config = { ...this.#config, voice };
      saveOpenAICompatibleConfig(this.#config);
    }
  }

  async getAllVoices(): Promise<TTSVoice[]> {
    const voices = new Set(OPENAI_COMPATIBLE_VOICES);
    if (this.#currentVoiceId) voices.add(this.#currentVoiceId);
    return [...voices].map((id) => ({
      id,
      name: id,
      lang: this.#primaryLang,
      disabled: !this.initialized,
    }));
  }

  async getVoices(lang: string): Promise<TTSVoicesGroup[]> {
    const voices = (await this.getAllVoices()).map((voice) => ({
      ...voice,
      lang: lang || this.#primaryLang,
    }));
    return [
      {
        id: 'openai-compatible',
        name: 'Custom TTS',
        voices,
        disabled: !this.initialized || voices.length === 0,
      },
    ];
  }

  getGranularities(): TTSGranularity[] {
    return ['sentence'];
  }

  supportsWordBoundaries(): boolean {
    return false;
  }

  getVoiceId(): string {
    return this.#currentVoiceId;
  }

  getSpeakingLang(): string {
    return this.#speakingLang || this.#primaryLang;
  }

  async shutdown(): Promise<void> {
    this.initialized = false;
    await this.stop();
    this.clearAudioUrls();
    this.#audioElement = null;
  }
}
