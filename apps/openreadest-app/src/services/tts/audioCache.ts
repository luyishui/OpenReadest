import { md5 } from 'js-md5';

export interface CachedAudioEntry {
  key: string;
  bookHash: string;
  sectionIndex: number;
  voiceId: string;
  rate: number;
  textHash: string;
  blob: Blob;
  size: number;
  createdAt: number;
}

export interface CacheChapterParams {
  bookHash: string;
  sectionIndex: number;
  voiceId: string;
  rate: number;
  texts: string[];
  synthesize: (text: string, signal?: AbortSignal) => Promise<Blob>;
  onProgress?: (completed: number, total: number) => void;
  signal?: AbortSignal;
}

export interface CacheChapterResult {
  cached: number;
  synthesized: number;
  total: number;
  bytes: number;
}

export interface AudioCacheStats {
  count: number;
  bytes: number;
}

export interface TTSAudioCacheStorage {
  get(key: string): Promise<CachedAudioEntry | null>;
  put(entry: CachedAudioEntry): Promise<void>;
  delete(key: string): Promise<void>;
  clear(): Promise<void>;
  values(): Promise<CachedAudioEntry[]>;
}

const abortError = () => {
  const error = new Error('Aborted');
  error.name = 'AbortError';
  return error;
};

export class MemoryAudioCacheStorage implements TTSAudioCacheStorage {
  #entries = new Map<string, CachedAudioEntry>();

  async get(key: string) {
    return this.#entries.get(key) ?? null;
  }

  async put(entry: CachedAudioEntry) {
    this.#entries.set(entry.key, entry);
  }

  async delete(key: string) {
    this.#entries.delete(key);
  }

  async clear() {
    this.#entries.clear();
  }

  async values() {
    return [...this.#entries.values()];
  }
}

const DB_NAME = 'openreadest-tts-audio';
const DB_VERSION = 1;
const STORE_NAME = 'audio';

export class IndexedDbAudioCacheStorage implements TTSAudioCacheStorage {
  #dbPromise: Promise<IDBDatabase> | null = null;

  #getDb(): Promise<IDBDatabase> {
    if (this.#dbPromise) return this.#dbPromise;
    const promise = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onerror = () => reject(request.error ?? new Error('IndexedDB open failed'));
      request.onblocked = () => reject(new Error('IndexedDB open blocked'));
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'key' });
        }
      };
      request.onsuccess = () => resolve(request.result);
    });
    this.#dbPromise = promise;
    // A failed open must be retried on the next operation, not cached forever.
    promise.catch(() => {
      if (this.#dbPromise === promise) this.#dbPromise = null;
    });
    return promise;
  }

  async #transaction<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>) {
    const db = await this.#getDb();
    return new Promise<T>((resolve, reject) => {
      let transaction: IDBTransaction;
      let request: IDBRequest<T>;
      try {
        transaction = db.transaction(STORE_NAME, mode);
        request = run(transaction.objectStore(STORE_NAME));
      } catch (error) {
        reject(error);
        return;
      }

      let result: T;
      request.onsuccess = () => {
        result = request.result;
      };
      request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
      // Read-write commits asynchronously; resolving on request success would
      // report a write that a later quota abort can still roll back.
      transaction.oncomplete = () => resolve(result);
      transaction.onerror = () =>
        reject(transaction.error ?? new Error('IndexedDB transaction failed'));
      transaction.onabort = () =>
        reject(transaction.error ?? new Error('IndexedDB transaction aborted'));
    });
  }

  async get(key: string) {
    const entry = await this.#transaction<CachedAudioEntry | undefined>('readonly', (store) =>
      store.get(key),
    );
    return entry ?? null;
  }

  async put(entry: CachedAudioEntry) {
    await this.#transaction('readwrite', (store) => store.put(entry));
  }

  async delete(key: string) {
    await this.#transaction('readwrite', (store) => store.delete(key));
  }

  async clear() {
    await this.#transaction('readwrite', (store) => store.clear());
  }

  async values() {
    return (
      (await this.#transaction<CachedAudioEntry[]>('readonly', (store) => store.getAll())) ?? []
    );
  }
}

const createDefaultStorage = (): TTSAudioCacheStorage => {
  if (typeof indexedDB !== 'undefined') {
    return new IndexedDbAudioCacheStorage();
  }
  return new MemoryAudioCacheStorage();
};

const DEFAULT_MAX_BYTES = 200 * 1024 * 1024;

/**
 * Cache keys must not depend on incidental SSML whitespace: lyrics entries are
 * trimmed while Edge/OpenAI playback marks keep a trailing space. Normalize
 * both sides before hashing so pre-cached chapter audio is actually reused.
 */
export const normalizeCacheText = (text: string): string => text.replace(/\s+/g, ' ').trim();

export class TTSAudioCache {
  #storage: TTSAudioCacheStorage;
  #maxBytes: number;

  constructor(options: { storage?: TTSAudioCacheStorage; maxBytes?: number } = {}) {
    this.#storage = options.storage ?? createDefaultStorage();
    this.#maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  }

  static buildKey({
    bookHash,
    sectionIndex,
    voiceId,
    rate,
    text,
  }: {
    bookHash: string;
    sectionIndex: number;
    voiceId: string;
    rate: number;
    text: string;
  }): string {
    const textHash = md5(normalizeCacheText(text));
    return [bookHash, sectionIndex, voiceId || 'default', rate.toFixed(2), textHash].join('|');
  }

  async getAudio(key: string): Promise<Blob | null> {
    const entry = await this.#storage.get(key);
    return entry?.blob ?? null;
  }

  async putAudio(
    key: string,
    blob: Blob,
    meta: Omit<CachedAudioEntry, 'key' | 'blob' | 'size' | 'createdAt'>,
  ): Promise<void> {
    const entry: CachedAudioEntry = {
      key,
      ...meta,
      blob,
      size: blob.size,
      createdAt: Date.now(),
    };
    await this.#storage.put(entry);
    await this.#prune();
  }

  async hasAudio(key: string): Promise<boolean> {
    return (await this.#storage.get(key)) !== null;
  }

  async getStats(): Promise<AudioCacheStats> {
    const entries = await this.#storage.values();
    return {
      count: entries.length,
      bytes: entries.reduce((sum, entry) => sum + entry.size, 0),
    };
  }

  async clear(): Promise<void> {
    await this.#storage.clear();
  }

  async deleteBook(bookHash: string): Promise<void> {
    const entries = await this.#storage.values();
    for (const entry of entries) {
      if (entry.bookHash === bookHash) {
        await this.#storage.delete(entry.key);
      }
    }
  }

  async cacheChapter(params: CacheChapterParams): Promise<CacheChapterResult> {
    const { bookHash, sectionIndex, voiceId, rate, texts, synthesize, onProgress, signal } = params;
    let cached = 0;
    let synthesized = 0;
    let bytes = 0;

    for (let index = 0; index < texts.length; index++) {
      if (signal?.aborted) throw abortError();
      const text = texts[index]!;
      const key = TTSAudioCache.buildKey({ bookHash, sectionIndex, voiceId, rate, text });
      const existing = await this.#storage.get(key);
      if (existing) {
        cached += 1;
        bytes += existing.size;
      } else {
        const blob = await synthesize(text, signal);
        if (signal?.aborted) throw abortError();
        if (!blob || blob.size === 0) {
          throw new Error('TTS cache synthesis returned empty audio');
        }
        await this.putAudio(key, blob, {
          bookHash,
          sectionIndex,
          voiceId,
          rate,
          textHash: md5(normalizeCacheText(text)),
        });
        synthesized += 1;
        bytes += blob.size;
      }
      onProgress?.(index + 1, texts.length);
    }

    return { cached, synthesized, total: texts.length, bytes };
  }

  async #prune(): Promise<void> {
    const entries = await this.#storage.values();
    let bytes = entries.reduce((sum, entry) => sum + entry.size, 0);
    if (bytes <= this.#maxBytes) return;

    entries.sort((a, b) => a.createdAt - b.createdAt);
    for (const entry of entries) {
      if (bytes <= this.#maxBytes) break;
      await this.#storage.delete(entry.key);
      bytes -= entry.size;
    }
  }
}
