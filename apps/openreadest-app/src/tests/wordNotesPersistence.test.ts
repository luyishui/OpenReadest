import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BookNote } from '@/types/book';
import type { EnvConfigType } from '@/services/environment';
import type { AppService } from '@/types/system';
import { useWordNotesStore, WORD_NOTES_FILENAME } from '@/store/wordNotesStore';
import {
  createWordNotesSyncStore,
  saveNoteScope,
  saveWordNote,
  removeWordNote,
} from '@/helpers/wordNotes';
import { resolveWordNote } from '@/utils/wordNotes';

vi.mock('@/i18n/i18n', () => ({ default: { changeLanguage: vi.fn() } }));

const files = new Map<string, string>();

const readFile = async (path: string, base: string) => {
  const key = `${base}/${path}`;
  if (!files.has(key)) throw new Error('not found');
  return files.get(key)!;
};
const writeFile = async (path: string, base: string, content: string) => {
  files.set(`${base}/${path}`, content);
};

const appService = {
  exists: async (path: string, base: string) => files.has(`${base}/${path}`),
  readFile,
  writeFile,
} as unknown as AppService;
const env = { getAppService: async () => appService } as unknown as EnvConfigType;
const local: BookNote = {
  id: 'local',
  cfi: 'epubcfi(/6/2)',
  type: 'annotation',
  text: 'Read',
  note: '/riːd/',
  createdAt: 1,
  updatedAt: 1,
};

const storedSnapshot = () => JSON.parse(files.get(`Settings/${WORD_NOTES_FILENAME}`)!);
const setEmptyStore = () =>
  useWordNotesStore.setState({
    wordNotes: [],
    wordNoteTombstones: [],
    hydrated: false,
    corrupt: false,
  });
const words = () => useWordNotesStore.getState().wordNotes.map((note) => note.word).sort();

beforeEach(async () => {
  files.clear();
  // Drain any queued write from a previous test before resetting memory.
  await useWordNotesStore.getState().reload(appService).catch(() => {});
  setEmptyStore();
});

describe('word note persistence', () => {
  it('keeps ordinary annotations local by default', async () => {
    const saved = await saveNoteScope(env, local, false);
    expect(saved.wordNoteId).toBeUndefined();
    expect(files.has(`Settings/${WORD_NOTES_FILENAME}`)).toBe(false);
  });

  it('persists shared notes to word-notes.json and restores them without the source book', async () => {
    const saved = await saveNoteScope(env, local, true);
    const snapshot = storedSnapshot();
    expect(snapshot).toMatchObject({ format: 'openreadest-word-notes', version: 1 });
    expect(snapshot.wordNotes[0]).toMatchObject({
      id: saved.wordNoteId,
      word: 'read',
      note: '/riːd/',
    });
    expect(resolveWordNote(saved, snapshot.wordNotes).note).toBe('/riːd/');
    // The old settings.json channel must not be used.
    expect(JSON.stringify(snapshot)).not.toContain('localBooksDir');
  });

  it('updates the same shared note and resolves linked annotations to the new content', async () => {
    const saved = await saveNoteScope(env, local, true);
    await saveWordNote(env, 'READ', '/red/ in the past tense');
    const notes = useWordNotesStore.getState().wordNotes;
    expect(notes).toHaveLength(1);
    expect(notes[0]!.id).toBe(saved.wordNoteId);
    expect(resolveWordNote(saved, notes).note).toBe('/red/ in the past tense');
  });

  it('stops sharing while preserving the source annotation', async () => {
    const shared = await saveNoteScope(env, local, true);
    const detached = await saveNoteScope(env, shared, false);
    expect(detached).toMatchObject({ id: local.id, cfi: local.cfi, note: local.note });
    expect(detached.wordNoteId).toBeUndefined();
    expect(useWordNotesStore.getState().wordNotes).toEqual([]);
    expect(useWordNotesStore.getState().wordNoteTombstones).toEqual([
      { word: 'read', deletedAt: expect.any(Number) },
    ]);
  });

  it('does not remove a global word note when saving an unrelated local annotation', async () => {
    const shared = await saveNoteScope(env, local, true);
    await saveNoteScope(env, { ...local, id: 'another' }, false);
    expect(useWordNotesStore.getState().wordNotes[0]!.id).toBe(shared.wordNoteId);
  });

  it('keeps state unchanged when saving or deleting fails', async () => {
    const shared = await saveNoteScope(env, local, true);
    const before = useWordNotesStore.getState().wordNotes;
    const failingWrite = vi.fn().mockRejectedValue(new Error('Disk full'));
    (appService as unknown as { writeFile: typeof writeFile }).writeFile = failingWrite;
    try {
      await expect(saveWordNote(env, 'read', 'new note')).rejects.toThrow('Disk full');
      expect(useWordNotesStore.getState().wordNotes).toBe(before);
      await expect(removeWordNote(env, shared.wordNoteId!)).rejects.toThrow('Disk full');
      expect(useWordNotesStore.getState().wordNotes).toBe(before);
    } finally {
      (appService as unknown as { writeFile: typeof writeFile }).writeFile = writeFile;
    }
  });

  it('preserves both entries when two saves happen concurrently', async () => {
    await Promise.all([saveWordNote(env, 'read', 'A'), saveWordNote(env, 'book', 'B')]);
    expect(words()).toEqual(['book', 'read']);
    expect(storedSnapshot().wordNotes).toHaveLength(2);
  });

  it('merges a sync import with a local save that is still in progress', async () => {
    let finish!: () => void;
    let first = true;
    const hangingWrite = vi.fn(async (path: string, base: string, content: string) => {
      if (first) {
        first = false;
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
      }
      return writeFile(path, base, content);
    });
    (appService as unknown as { writeFile: typeof writeFile }).writeFile = hangingWrite;
    try {
      const localSave = saveWordNote(env, 'read', 'local');
      await vi.waitFor(() => expect(finish).toBeDefined());
      const store = createWordNotesSyncStore(appService);
      const importing = store.merge({
        wordNotes: [{ id: 'remote', word: 'book', note: 'remote', createdAt: 1, updatedAt: 2 }],
      });
      finish();
      await Promise.all([localSave, importing]);
      expect(words()).toEqual(['book', 'read']);
      expect(storedSnapshot().wordNotes).toHaveLength(2);
    } finally {
      (appService as unknown as { writeFile: typeof writeFile }).writeFile = writeFile;
    }
  });

  it('keeps merged source IDs through editing and accepts an alias when removing', async () => {
    files.set(
      `Settings/${WORD_NOTES_FILENAME}`,
      JSON.stringify({
        format: 'openreadest-word-notes',
        version: 1,
        wordNotes: [
          { id: 'a', aliases: ['b'], word: 'read', note: 'old', createdAt: 1, updatedAt: 2 },
        ],
        wordNoteTombstones: [],
      }),
    );
    setEmptyStore();
    await useWordNotesStore.getState().reload(appService);
    const note = await saveWordNote(env, 'read', 'new');
    expect(note.aliases).toEqual(['b']);
    await removeWordNote(env, 'b');
    expect(useWordNotesStore.getState().wordNotes).toEqual([]);
    expect(useWordNotesStore.getState().wordNoteTombstones).toEqual([
      { word: 'read', deletedAt: expect.any(Number) },
    ]);
  });

  it('preserves existing tombstones when a different word is saved', async () => {
    files.set(
      `Settings/${WORD_NOTES_FILENAME}`,
      JSON.stringify({
        format: 'openreadest-word-notes',
        version: 1,
        wordNotes: [],
        wordNoteTombstones: [{ word: 'book', deletedAt: 10 }],
      }),
    );
    setEmptyStore();
    await useWordNotesStore.getState().reload(appService);
    await saveWordNote(env, 'read', 'A');
    expect(useWordNotesStore.getState().wordNoteTombstones).toEqual([
      { word: 'book', deletedAt: 10 },
    ]);
    expect(storedSnapshot().wordNoteTombstones).toEqual([{ word: 'book', deletedAt: 10 }]);
  });

  it('refuses to overwrite a corrupt word-notes.json', async () => {
    files.set(`Settings/${WORD_NOTES_FILENAME}`, '{not-json');
    setEmptyStore();
    await useWordNotesStore.getState().reload(appService);
    expect(useWordNotesStore.getState().corrupt).toBe(true);
    await expect(saveWordNote(env, 'read', 'A')).rejects.toThrow('损坏');
    expect(files.get(`Settings/${WORD_NOTES_FILENAME}`)).toBe('{not-json');
  });

  it('recovers after a transient corrupt read is fixed on disk', async () => {
    files.set(`Settings/${WORD_NOTES_FILENAME}`, '{not-json');
    setEmptyStore();
    await useWordNotesStore.getState().reload(appService);
    expect(useWordNotesStore.getState().corrupt).toBe(true);
    files.set(
      `Settings/${WORD_NOTES_FILENAME}`,
      JSON.stringify({
        format: 'openreadest-word-notes',
        version: 1,
        wordNotes: [],
        wordNoteTombstones: [],
      }),
    );
    await saveWordNote(env, 'read', 'A');
    expect(useWordNotesStore.getState().corrupt).toBe(false);
    expect(words()).toEqual(['read']);
  });
});
