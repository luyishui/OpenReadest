import { beforeEach, describe, expect, it, vi } from 'vitest';
import { syncWebDavSelection } from '@/services/webdav/sync/engine';
import { REMOTE_WORD_NOTES_PATH, WORD_NOTES_SYNC_KEY } from '@/services/webdav/sync/wordNotesSync';
import { useWordNotesStore, WORD_NOTES_FILENAME } from '@/store/wordNotesStore';
import type { AppService } from '@/types/system';
import type { WebDavProfile, WebDavSyncProgress } from '@/services/webdav/models';

vi.mock('@/i18n/i18n', () => ({ default: { changeLanguage: vi.fn() } }));

const server = vi.hoisted(() => ({
  files: new Map<string, string>(),
  calls: [] as string[],
}));
vi.mock('@/services/webdav/client/WebDavClient', () => ({
  WebDavClient: class {
    async mkcol() {
      return { ok: true, status: 201 };
    }
    async get(path: string) {
      server.calls.push('GET ' + path);
      const text = server.files.get(path);
      return {
        ok: text !== undefined,
        status: text === undefined ? 404 : 200,
        headers: new Headers({ etag: '"v1"' }),
        data: text === undefined ? undefined : new TextEncoder().encode(text).buffer,
      };
    }
    async put(path: string, data: Uint8Array) {
      server.calls.push('PUT ' + path);
      server.files.set(path, new TextDecoder().decode(data));
      return { ok: true, status: 201, headers: new Headers() };
    }
  },
}));

const localFiles = new Map<string, string>();
let failWordNotesWrite = false;

const appService = {
  exists: async (path: string, base: string) => localFiles.has(`${base}/${path}`),
  readFile: async (path: string, base: string) => {
    const key = `${base}/${path}`;
    if (!localFiles.has(key)) throw new Error('not found');
    return localFiles.get(key)!;
  },
  writeFile: async (path: string, base: string, content: string) => {
    if (base === 'Settings' && path === WORD_NOTES_FILENAME && failWordNotesWrite) {
      throw new Error('Disk full');
    }
    if (typeof content === 'string') localFiles.set(`${base}/${path}`, content);
  },
  createDir: async () => {},
} as unknown as AppService;

const profile = { id: 'test', serverUrl: 'https://test.invalid' } as WebDavProfile;
const options = { books: [], includeLibrary: false, includeStatistics: false };
const autoSyncOptions = { ...options, includeWordNotes: true };
const note = { id: 'a', word: 'read', note: 'meaning', createdAt: 1, updatedAt: 2 };

const resetWordNotes = () =>
  useWordNotesStore.setState({
    wordNotes: [],
    wordNoteTombstones: [],
    hydrated: false,
    corrupt: false,
  });

beforeEach(async () => {
  server.files.clear();
  server.calls = [];
  localFiles.clear();
  failWordNotesWrite = false;
  await useWordNotesStore.getState().reload(appService).catch(() => {});
  resetWordNotes();
});

describe('word notes in the WebDAV engine', () => {
  it('syncs when requested without selecting a source book, and reports progress', async () => {
    useWordNotesStore.setState({ wordNotes: [note], wordNoteTombstones: [], hydrated: true });
    const progress: WebDavSyncProgress[] = [];
    expect(
      await syncWebDavSelection(appService, profile, autoSyncOptions, {
        onProgress: (value) => progress.push({ ...value }),
      }),
    ).toEqual({ conflicts: [], failures: [] });
    const snapshot = JSON.parse(server.files.get(REMOTE_WORD_NOTES_PATH)!);
    expect(snapshot.wordNotes).toEqual([note]);
    expect(server.files.get(REMOTE_WORD_NOTES_PATH)).not.toContain('localBooksDir');
    expect(progress.at(-1)).toMatchObject({
      totalItems: 1,
      completedItems: 1,
      failedItems: 0,
      currentPath: WORD_NOTES_SYNC_KEY,
    });

    resetWordNotes();
    expect(await syncWebDavSelection(appService, profile, autoSyncOptions)).toEqual({
      conflicts: [],
      failures: [],
    });
    expect(useWordNotesStore.getState().wordNotes).toEqual([note]);
  });

  it.each([options, { ...autoSyncOptions, dryRun: true }])(
    'skips word notes for book-only runs and dry runs: %o',
    async (syncOptions) => {
      await syncWebDavSelection(appService, profile, syncOptions);
      expect(server.calls.some((call) => call.endsWith(REMOTE_WORD_NOTES_PATH))).toBe(false);
      expect(localFiles.has(`Settings/${WORD_NOTES_FILENAME}`)).toBe(false);
    },
  );

  it('does not touch word notes after cancellation', async () => {
    await syncWebDavSelection(appService, profile, autoSyncOptions, undefined, {
      shouldCancel: () => true,
    });
    expect(server.calls.some((call) => call.endsWith(REMOTE_WORD_NOTES_PATH))).toBe(false);
  });

  it('reports a local write failure and retains memory and remote content for retry', async () => {
    useWordNotesStore.setState({ wordNotes: [note], wordNoteTombstones: [], hydrated: true });
    await syncWebDavSelection(appService, profile, autoSyncOptions);
    const text = server.files.get(REMOTE_WORD_NOTES_PATH);
    resetWordNotes();
    failWordNotesWrite = true;
    const result = await syncWebDavSelection(appService, profile, autoSyncOptions);
    expect(result.failures).toEqual([
      expect.objectContaining({ path: WORD_NOTES_SYNC_KEY, message: 'Disk full' }),
    ]);
    expect(useWordNotesStore.getState().wordNotes).toEqual([]);
    expect(server.files.get(REMOTE_WORD_NOTES_PATH)).toBe(text);
  });

  it('does not upload an empty word-notes file for a fresh install', async () => {
    await syncWebDavSelection(appService, profile, autoSyncOptions);
    expect(
      server.calls.some((call) => call.startsWith('PUT ') && call.endsWith(REMOTE_WORD_NOTES_PATH)),
    ).toBe(false);
    expect(localFiles.has(`Settings/${WORD_NOTES_FILENAME}`)).toBe(false);
  });
});
