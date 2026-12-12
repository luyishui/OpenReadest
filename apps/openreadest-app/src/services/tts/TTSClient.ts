import { TTSGranularity, TTSVoice, TTSVoicesGroup } from './types';

type TTSMessageCode = 'boundary' | 'error' | 'end';

export interface TTSMessageEvent {
  code: TTSMessageCode;
  message?: string;
  mark?: string;
}

export interface TTSPlayOptions {
  /** Stop after the first sentence mark (single-sentence practice / A-B loop). */
  stopAfterFirstMark?: boolean;
}

export interface TTSClient {
  name: string;
  initialized: boolean;
  init(): Promise<boolean>;
  shutdown(): Promise<void>;
  speak(
    ssml: string,
    signal: AbortSignal,
    preload?: boolean,
    options?: TTSPlayOptions,
  ): AsyncIterable<TTSMessageEvent>;
  pause(): Promise<boolean>;
  resume(): Promise<boolean>;
  stop(): Promise<void>;
  setPrimaryLang(lang: string): void;
  setRate(rate: number): Promise<void>;
  setPitch(pitch: number): Promise<void>;
  setVoice(voice: string): Promise<void>;
  getAllVoices(): Promise<TTSVoice[]>;
  getVoices(lang: string): Promise<TTSVoicesGroup[]>;
  getGranularities(): TTSGranularity[];
  /** Whether the client can drive word-level highlight updates while speaking. */
  supportsWordBoundaries(): boolean;
  getVoiceId(): string;
  getSpeakingLang(): string;
}
