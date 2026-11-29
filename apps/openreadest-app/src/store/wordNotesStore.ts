import { create } from 'zustand';
import type { WordNote, WordNoteTombstone } from '@/types/book';
import type { AppService } from '@/types/system';
import { mergeWordNotesData, type WordNotesData } from '@/utils/wordNotes';
import {
  parseWordNotesSnapshot,
  type WordNotesSnapshot,
} from '@/services/webdav/sync/wordNotesSync';

export const WORD_NOTES_FILENAME = 'word-notes.json';
export const WORD_NOTES_FORMAT = 'openreadest-word-notes';

const WORD_NOTES_LOCK_KEY = 'readest.word-notes.write-lease';
const LOCK_TTL_MS = 15_000;
const LOCK_RETRIES = 20;
const LOCK_RETRY_MS = 50;

const EMPTY: Required<WordNotesData> = { wordNotes: [], wordNoteTombstones: [] };

interface WordNotesState {
  wordNotes: WordNote[];
  wordNoteTombstones: WordNoteTombstone[];
  hydrated: boolean;
  corrupt: boolean;
  hydrate: (appService: AppService) => Promise<void>;
  reload: (appService: AppService) => Promise<void>;
  update: (
    appService: AppService,
    updater: (data: Required<WordNotesData>) => WordNotesData,
  ) => Promise<Required<WordNotesData>>;
  setData: (data: WordNotesData) => void;
}

interface LockRecord {
  owner: string;
  expiresAt: number;
}

const parseLock = (raw: string | null): LockRecord | null => {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as unknown;
    if (typeof value !== 'object' || value === null) return null;
    const { owner, expiresAt } = value as Record<string, unknown>;
    if (typeof owner !== 'string' || typeof expiresAt !== 'number') return null;
    return { owner, expiresAt };
  } catch {
    return null;
  }
};

const getStorage = (): Storage | null => {
  try {
    return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
};

const ownerId = () => `word-notes-${Date.now()}-${Math.random().toString(36).slice(2)}`;

const acquireWriteLock = async (): Promise<{ storage: Storage | null; owner: string }> => {
  const storage = getStorage();
  const owner = ownerId();
  if (!storage) return { storage, owner };
  try {
    for (let attempt = 0; attempt < LOCK_RETRIES; attempt++) {
      const now = Date.now();
      const current = parseLock(storage.getItem(WORD_NOTES_LOCK_KEY));
      if (!current || current.expiresAt <= now || current.owner === owner) {
        storage.setItem(
          WORD_NOTES_LOCK_KEY,
          JSON.stringify({ owner, expiresAt: now + LOCK_TTL_MS }),
        );
        if (parseLock(storage.getItem(WORD_NOTES_LOCK_KEY))?.owner === owner) {
          return { storage, owner };
        }
      }
      await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
    }
  } catch {
    // Privacy mode / quota errors must not block local saves; fall back to
    // single-window behavior without the cross-window lock.
    return { storage: null, owner };
  }
  throw new Error('跨书词条写入繁忙，请稍后重试');
};

const releaseWriteLock = (storage: Storage | null, owner: string) => {
  if (!storage) return;
  try {
    if (parseLock(storage.getItem(WORD_NOTES_LOCK_KEY))?.owner === owner) {
      storage.removeItem(WORD_NOTES_LOCK_KEY);
    }
  } catch {
    // Best-effort release; the TTL expires the stale lock anyway.
  }
};

const readWordNotesFile = async (
  appService: AppService,
): Promise<{ data: Required<WordNotesData>; corrupt: boolean }> => {
  let exists = true;
  try {
    exists = await appService.exists(WORD_NOTES_FILENAME, 'Settings');
  } catch {
    // If we cannot even stat the path, assume the file may exist and let the
    // read decide; a read failure is treated as corruption below.
    exists = true;
  }
  if (!exists) return { data: { ...EMPTY }, corrupt: false };
  let text: string;
  try {
    text = (await appService.readFile(WORD_NOTES_FILENAME, 'Settings', 'text')) as string;
  } catch {
    // The file exists but cannot be read. Never treat this as "empty" and
    // overwrite the user's history.
    return { data: { ...EMPTY }, corrupt: true };
  }
  if (!text || !text.trim()) return { data: { ...EMPTY }, corrupt: false };
  const parsed = parseWordNotesSnapshot(text);
  if (!parsed.ok) return { data: { ...EMPTY }, corrupt: true };
  return {
    data: {
      wordNotes: parsed.snapshot.wordNotes,
      wordNoteTombstones: parsed.snapshot.wordNoteTombstones,
    },
    corrupt: false,
  };
};

const writeWordNotesFile = async (appService: AppService, data: Required<WordNotesData>) => {
  const snapshot: WordNotesSnapshot = {
    format: WORD_NOTES_FORMAT,
    version: 1,
    wordNotes: data.wordNotes,
    wordNoteTombstones: data.wordNoteTombstones,
  };
  await appService.writeFile(WORD_NOTES_FILENAME, 'Settings', JSON.stringify(snapshot));
};

// Local edits and sync imports share one queue. Each write re-reads the file
// and merges it with the latest memory state, so another window's edits made
// during an await are not clobbered.
let pendingWrite: Promise<unknown> = Promise.resolve();

export const useWordNotesStore = create<WordNotesState>((set, get) => ({
  wordNotes: [],
  wordNoteTombstones: [],
  hydrated: false,
  corrupt: false,

  hydrate: async (appService) => {
    if (get().hydrated) return;
    await get().reload(appService);
  },

  reload: async (appService) => {
    // Serialize with writes: awaiting a bare pendingWrite still leaves a
    // window where a new update starts between the await and the read, and
    // the stale read could then overwrite the just-written memory state.
    const operation = pendingWrite.then(async () => {
      const disk = await readWordNotesFile(appService);
      if (disk.corrupt) {
        set({ hydrated: true, corrupt: true });
        return;
      }
      const current = get();
      const merged = mergeWordNotesData(disk.data, {
        wordNotes: current.wordNotes,
        wordNoteTombstones: current.wordNoteTombstones,
      });
      set({
        wordNotes: merged.wordNotes,
        wordNoteTombstones: merged.wordNoteTombstones,
        hydrated: true,
        corrupt: false,
      });
    });
    pendingWrite = operation.catch(() => {});
    return operation;
  },

  update: (appService, updater) => {
    const operation = pendingWrite.then(async () => {
      const before = get();
      const { storage, owner } = await acquireWriteLock();
      try {
        const disk = await readWordNotesFile(appService);
        if (disk.corrupt) {
          set({ hydrated: true, corrupt: true });
          throw new Error('跨书词条文件损坏，未覆盖原文件');
        }
        const base = mergeWordNotesData(disk.data, {
          wordNotes: before.wordNotes,
          wordNoteTombstones: before.wordNoteTombstones,
        });
        const partial = updater(base);
        // base is always a merge source. saveWordNote only returns
        // { wordNotes }, so merging solely with `partial` would erase every
        // tombstone and resurrect deleted words on the next device.
        const next = mergeWordNotesData(base, partial);
        await writeWordNotesFile(appService, next);
        set({
          wordNotes: next.wordNotes,
          wordNoteTombstones: next.wordNoteTombstones,
          hydrated: true,
          corrupt: false,
        });
        return next;
      } finally {
        releaseWriteLock(storage, owner);
      }
    });
    pendingWrite = operation.catch(() => {});
    return operation;
  },

  setData: (data) => {
    const current = get();
    const merged = mergeWordNotesData(current, data);
    set({
      wordNotes: merged.wordNotes,
      wordNoteTombstones: merged.wordNoteTombstones,
      hydrated: true,
      corrupt: false,
    });
  },
}));
