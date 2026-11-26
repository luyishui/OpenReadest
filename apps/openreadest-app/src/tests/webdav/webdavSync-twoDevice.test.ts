import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppService } from '@/types/system';
import type { Book } from '@/types/book';
import type { WebDavProfile, WebDavSyncLogItem } from '@/services/webdav/models';
import { resolveWebDavConflicts, syncWebDavSelection } from '@/services/webdav/sync/engine';
import type { WebDavSyncStateEntry, WebDavSyncStateV1 } from '@/services/webdav/sync/state';
import { mergeWebDavSyncStates } from '@/services/webdav/sync/state';
import {
  getLocalBookPaths,
  getLocalLibraryPath,
  getLocalSyncStatePath,
  getRemoteBookPaths,
  getRemoteLibraryPath,
  getRemoteSyncStatePath,
} from '@/services/webdav/sync/paths';

// Shared in-memory world: per-device local file systems plus one fake WebDAV server.
// sizeOverride: remote path -> size PROPFIND reports instead of the real size.
// truncatePutBy: remote path -> drop that many trailing bytes when storing a PUT body
//   (a real truncated upload: PROPFIND then reports the short length).
// failPutPaths: remote paths whose PUT returns 500 (e.g. shared state write failure).
// failGetPaths: remote paths whose GET returns 500 (e.g. unreadable shared state).
// stateGetOverride: one-shot replacement body for the shared sync-state GET, used to
//   simulate a device that read an older snapshot before another device wrote.
// beforePut: hook invoked for every PUT before the body is stored, used to simulate a
//   concurrent writer landing between our read and our write (If-Match 412 retry).
// propfindFailFromCall/propfindCalls: fail PROPFIND for a path from its Nth call on,
//   to simulate a transient 5xx for only the post-upload verification probe.
const world = vi.hoisted(() => {
  const devices = new Map<string, Map<string, { bytes: Uint8Array; mtime: number }>>();
  const remote = new Map<string, { bytes: Uint8Array; etag: string; lastModified: string }>();
  const sizeOverride = new Map<string, number>();
  // Paths whose PROPFIND omits getcontentlength (strict-but-real WebDAV servers do this).
  const sizeOmitPaths = new Set<string>();
  const truncatePutBy = new Map<string, number>();
  const failPutPaths = new Set<string>();
  const failGetPaths = new Set<string>();
  const propfindCalls = new Map<string, number>();
  const propfindFailFromCall = new Map<string, number>();
  const normRemote = (p: string) => p.split('/').filter(Boolean).join('/');
  const isStatePath = (p: string) => p.endsWith('webdav-sync-state.json');
  // Absolute local paths look like /dev/<device>/<base>/<relative path>.
  const parseAbs = (abs: string) => {
    const parts = abs.split('/').filter(Boolean);
    if (parts[0] !== 'dev' || parts.length < 4) throw new Error('bad absolute path ' + abs);
    return { device: parts[1] as string, key: parts[2] + ':' + parts.slice(3).join('/') };
  };
  // Bodies may come from the node realm or the jsdom realm, so avoid instanceof checks.
  const toBytes = async (body: unknown): Promise<Uint8Array> => {
    if (body == null) return new Uint8Array();
    if (typeof body === 'string') return new TextEncoder().encode(body);
    if (ArrayBuffer.isView(body)) {
      return new Uint8Array(body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength));
    }
    if (Object.prototype.toString.call(body) === '[object ArrayBuffer]') {
      return new Uint8Array((body as ArrayBuffer).slice(0));
    }
    if (typeof body === 'object' && 'arrayBuffer' in body) {
      return new Uint8Array(await (body as Blob).arrayBuffer());
    }
    // Older jsdom Blob/File lacks arrayBuffer(); read it with the same realm FileReader.
    if (typeof body === 'object' && typeof FileReader !== 'undefined' && 'size' in body) {
      const buffer = await new Promise<ArrayBuffer>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as ArrayBuffer);
        reader.onerror = () => reject(reader.error);
        reader.readAsArrayBuffer(body as Blob);
      });
      return new Uint8Array(buffer);
    }
    throw new Error('unsupported body type');
  };
  return {
    tauri: true,
    omitPutEtag: false,
    putBodyTags: [] as string[],
    etagSeq: 0,
    devices,
    remote,
    sizeOverride,
    sizeOmitPaths,
    truncatePutBy,
    failPutPaths,
    failGetPaths,
    stateGetOverride: null as { bytes: Uint8Array; etag: string } | null,
    beforePut: null as ((path: string) => void) | null,
    statePuts: 0,
    propfindCalls,
    propfindFailFromCall,
    isStatePath,
    normRemote,
    parseAbs,
    toBytes,
  };
});

vi.mock('@/services/environment', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, isTauriAppPlatform: () => world.tauri };
});

vi.mock('@tauri-apps/plugin-fs', () => ({
  stat: async (abs: string) => {
    const { device, key } = world.parseAbs(abs);
    const entry = world.devices.get(device)?.get(key);
    if (!entry) throw new Error('ENOENT ' + abs);
    return { size: entry.bytes.byteLength, mtime: new Date(entry.mtime), isFile: true };
  },
}));

vi.mock('@/services/webdav/client/WebDavClient', () => {
  const ok = (status: number, data?: unknown, headers: Record<string, string> = {}) => ({
    ok: true,
    status,
    headers: new Headers(headers),
    data,
  });
  const notFound = () => ({ ok: false, status: 404, headers: new Headers(), error: 'Not Found' });
  const store = (path: string, bytes: Uint8Array): Record<string, string> => {
    world.etagSeq += 1;
    const etag = '"e' + world.etagSeq + '"';
    world.remote.set(world.normRemote(path), {
      bytes,
      etag,
      lastModified: new Date().toUTCString(),
    });
    return world.omitPutEtag ? {} : { etag };
  };
  // A truncated upload writes fewer bytes than the body; the next PUT is clean again
  // (the corruption is a one-off write, not a permanently broken server).
  const applyTruncation = (path: string, bytes: Uint8Array): Uint8Array => {
    const drop = world.truncatePutBy.get(path) ?? 0;
    if (drop <= 0) return bytes;
    world.truncatePutBy.delete(path);
    return bytes.slice(0, Math.max(0, bytes.byteLength - drop));
  };
  const resource = (path: string) => {
    const entry = world.remote.get(path);
    if (!entry) throw new Error('missing remote ' + path);
    return {
      href: '/' + path,
      isCollection: false,
      // The real PROPFIND parser (client/xml.ts) strips W/ and the quotes.
      etag: entry.etag.split('"').join(''),
      lastModified: entry.lastModified,
      contentLength: world.sizeOmitPaths.has(path)
        ? undefined
        : (world.sizeOverride.get(path) ?? entry.bytes.byteLength),
    };
  };
  return {
    WebDavClient: class {
      async mkcol() {
        return ok(201);
      }
      async propfind(path: string, options?: { depth?: string }) {
        const p = world.normRemote(path);
        const calls = (world.propfindCalls.get(p) ?? 0) + 1;
        world.propfindCalls.set(p, calls);
        if ((world.propfindFailFromCall.get(p) ?? Number.POSITIVE_INFINITY) <= calls) {
          return {
            ok: false,
            status: 500,
            headers: new Headers(),
            error: 'Internal Server Error',
          };
        }
        if (world.remote.has(p)) return ok(207, [resource(p)]);
        const children = [...world.remote.keys()].filter((k) => k.startsWith(p + '/'));
        if (children.length === 0) return notFound();
        const self = { href: '/' + p + '/', isCollection: true };
        if (options?.depth === '0') return ok(207, [self]);
        return ok(207, [self, ...children.map(resource)]);
      }
      async get(path: string) {
        const p = world.normRemote(path);
        if (world.failGetPaths.has(p)) {
          return {
            ok: false,
            status: 500,
            headers: new Headers(),
            error: 'Internal Server Error',
          };
        }
        if (world.isStatePath(p) && world.stateGetOverride) {
          const override = world.stateGetOverride;
          world.stateGetOverride = null;
          return ok(200, override.bytes.slice().buffer, { etag: override.etag });
        }
        const entry = world.remote.get(p);
        if (!entry) return notFound();
        return ok(200, entry.bytes.slice().buffer, { etag: entry.etag });
      }
      async getFileToPath(path: string, localFilePath: string) {
        const p = world.normRemote(path);
        if (world.failGetPaths.has(p)) {
          return {
            ok: false,
            status: 500,
            headers: new Headers(),
            error: 'Internal Server Error',
          };
        }
        const entry = world.remote.get(p);
        if (!entry) return notFound();
        const { device, key } = world.parseAbs(localFilePath);
        world.devices.get(device)?.set(key, { bytes: entry.bytes.slice(), mtime: Date.now() });
        return ok(200, undefined, { etag: entry.etag });
      }
      async put(path: string, body: unknown, options?: { ifMatch?: string }) {
        const p = world.normRemote(path);
        world.beforePut?.(p);
        if (world.failPutPaths.has(p)) {
          return { ok: false, status: 500, headers: new Headers(), error: 'Internal Server Error' };
        }
        // Conditional write: a concurrent writer between our read and write yields 412.
        const existing = world.remote.get(p);
        if (options?.ifMatch && existing && existing.etag !== options.ifMatch) {
          return { ok: false, status: 412, headers: new Headers(), error: 'Precondition Failed' };
        }
        world.putBodyTags.push(Object.prototype.toString.call(body));
        if (world.isStatePath(p)) world.statePuts += 1;
        const bytes = await world.toBytes(body);
        const headers = store(path, applyTruncation(p, bytes));
        return ok(201, undefined, headers);
      }
      async putFileFromPath(path: string, localFilePath: string) {
        const p = world.normRemote(path);
        if (world.failPutPaths.has(p)) {
          return { ok: false, status: 500, headers: new Headers(), error: 'Internal Server Error' };
        }
        const { device, key } = world.parseAbs(localFilePath);
        const entry = world.devices.get(device)?.get(key);
        if (!entry) return { ok: false, status: 0, headers: new Headers(), error: 'local missing' };
        return ok(201, undefined, store(path, applyTruncation(p, entry.bytes.slice())));
      }
      async delete(path: string) {
        const p = world.normRemote(path);
        let hit = false;
        for (const k of [...world.remote.keys()]) {
          if (k === p || k.startsWith(p + '/')) {
            world.remote.delete(k);
            hit = true;
          }
        }
        return hit ? ok(204) : notFound();
      }
      async move() {
        return ok(201);
      }
      async copy() {
        return ok(201);
      }
      async getQuota() {
        return ok(207, {});
      }
    },
  };
});

// Device helpers

type LocalEntry = { bytes: Uint8Array; mtime: number };
type Device = { id: string; fs: Map<string, LocalEntry>; app: AppService };
type BookPaths = { bookFile: string; coverFile: string; configFile: string };

const LIB_BASE = 'Books';
const fsKey = (base: string, path: string) => base + ':' + path;
const libKey = (path: string) => fsKey(LIB_BASE, path);

const makeDevice = (id: string): Device => {
  const fs = new Map<string, LocalEntry>();
  world.devices.set(id, fs);
  // The app keeps a library.json (possibly empty) before any sync runs.
  fs.set(libKey(getLocalLibraryPath()), {
    bytes: new TextEncoder().encode('[]'),
    mtime: Date.now(),
  });
  const impl: Record<string, unknown> = {
    exists: async (path: string, base: string) => {
      const key = fsKey(base, path);
      if (fs.has(key)) return true;
      return [...fs.keys()].some((x) => x.startsWith(key + '/'));
    },
    readFile: async (path: string, base: string, mode: 'text' | 'binary') => {
      const entry = fs.get(fsKey(base, path));
      if (!entry) throw new Error('ENOENT ' + fsKey(base, path));
      return mode === 'text' ? new TextDecoder().decode(entry.bytes) : entry.bytes.slice().buffer;
    },
    writeFile: async (path: string, base: string, content: unknown) => {
      fs.set(fsKey(base, path), { bytes: await world.toBytes(content), mtime: Date.now() });
    },
    deleteFile: async (path: string, base: string) => {
      fs.delete(fsKey(base, path));
    },
    removeFile: async (path: string, base: string) => {
      fs.delete(fsKey(base, path));
    },
    deleteDir: async (path: string, base: string) => {
      const key = fsKey(base, path);
      for (const x of [...fs.keys()]) if (x === key || x.startsWith(key + '/')) fs.delete(x);
    },
    createDir: async () => {},
    openFile: async (path: string, base: string) => {
      const entry = fs.get(fsKey(base, path));
      if (!entry) throw new Error('ENOENT ' + fsKey(base, path));
      return new File([entry.bytes.slice()], path.split('/').pop() || 'file');
    },
    resolveFilePath: async (path: string, base: string) => '/dev/' + id + '/' + base + '/' + path,
  };
  const app = new Proxy(impl, {
    get: (target, prop) => {
      if (prop === 'then') return undefined;
      if (typeof prop === 'string' && prop in target) return target[prop];
      return async () => undefined;
    },
  }) as unknown as AppService;
  return { id, fs, app };
};

const sleep = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

const readShelf = (d: Device): Book[] => {
  const entry = d.fs.get(libKey(getLocalLibraryPath()));
  if (!entry) return [];
  return JSON.parse(new TextDecoder().decode(entry.bytes)) as Book[];
};
const writeShelf = (d: Device, books: Book[]) => {
  d.fs.set(libKey(getLocalLibraryPath()), {
    bytes: new TextEncoder().encode(JSON.stringify(books)),
    mtime: Date.now(),
  });
};
const shelfEntry = (d: Device, hash: string) => readShelf(d).find((b) => b.hash === hash);
const localHas = (d: Device, path: string) => d.fs.has(libKey(path));
const remoteHas = (path: string) => world.remote.has(world.normRemote(path));

// Local / shared sync-state readers. The shared file only publishes cross-device
// fields (remote fingerprint, tombstones, the three localAuthoritative* marker fields),
// not live `local`.
type StateFileEntry = {
  local?: { size?: number; md5?: string };
  localAuthoritativeAt?: number;
  localAuthoritativeLocal?: { size?: number; md5?: string };
  localAuthoritativeRemote?: { etag?: string; size?: number; lastModified?: string };
  deletedAt?: number;
  observed?: boolean;
  updatedAt?: number;
  remote?: { etag?: string; size?: number; lastModified?: string };
};
type StateFileShape = { entries: Record<string, StateFileEntry> };

const readLocalSyncState = (d: Device): StateFileShape | null => {
  const entry = d.fs.get(fsKey('Settings', getLocalSyncStatePath()));
  return entry ? (JSON.parse(new TextDecoder().decode(entry.bytes)) as StateFileShape) : null;
};

const readSharedSyncState = (): StateFileShape => {
  const entry = world.remote.get(world.normRemote(getRemoteSyncStatePath()));
  return entry
    ? (JSON.parse(new TextDecoder().decode(entry.bytes)) as StateFileShape)
    : { entries: {} };
};

// Snapshot / restore the shared state file, to simulate a stale snapshot being read
// (or written back) by another device.
const snapshotSharedState = (): { bytes: Uint8Array; etag: string } => {
  const entry = world.remote.get(world.normRemote(getRemoteSyncStatePath()))!;
  return { bytes: entry.bytes.slice(), etag: entry.etag };
};
const restoreSharedState = (snapshot: { bytes: Uint8Array; etag: string }) => {
  const key = world.normRemote(getRemoteSyncStatePath());
  world.remote.set(key, {
    bytes: snapshot.bytes.slice(),
    etag: snapshot.etag,
    lastModified: new Date().toUTCString(),
  });
};

// Simulate a local-state residue written by an older build: add marker fields to an
// existing entry without touching its own local/remote baseline.
const injectLocalMarker = (d: Device, key: string, marker: Partial<StateFileEntry>) => {
  const stateKey = fsKey('Settings', getLocalSyncStatePath());
  const entry = d.fs.get(stateKey);
  const state: StateFileShape = entry
    ? (JSON.parse(new TextDecoder().decode(entry.bytes)) as StateFileShape)
    : { entries: {} };
  state.entries[key] = { ...(state.entries[key] ?? {}), ...marker };
  d.fs.set(stateKey, {
    bytes: new TextEncoder().encode(JSON.stringify(state)),
    mtime: Date.now(),
  });
};

// Move every localAuthoritativeAt marker back in time (local + shared state), to
// exercise the end of the 24h owner-only upload window without fake timers. The
// marker itself never expires: downloads stay banned regardless of this age.
const ageLocalAuthoritativeMarkers = (d: Device, ageMs: number) => {
  const now = Date.now();
  const localKey = fsKey('Settings', getLocalSyncStatePath());
  const localEntry = d.fs.get(localKey);
  if (localEntry) {
    const localState = JSON.parse(new TextDecoder().decode(localEntry.bytes)) as StateFileShape;
    for (const entry of Object.values(localState.entries)) {
      if (typeof entry.localAuthoritativeAt === 'number') entry.localAuthoritativeAt = now - ageMs;
    }
    d.fs.set(localKey, {
      bytes: new TextEncoder().encode(JSON.stringify(localState)),
      mtime: now,
    });
  }
  const remoteKey = world.normRemote(getRemoteSyncStatePath());
  const remoteEntry = world.remote.get(remoteKey);
  if (remoteEntry) {
    const shared = JSON.parse(new TextDecoder().decode(remoteEntry.bytes)) as StateFileShape;
    for (const entry of Object.values(shared.entries)) {
      if (typeof entry.localAuthoritativeAt === 'number') entry.localAuthoritativeAt = now - ageMs;
    }
    world.remote.set(remoteKey, {
      ...remoteEntry,
      bytes: new TextEncoder().encode(JSON.stringify(shared)),
    });
  }
};

const makeBook = (hash: string, title: string): Book =>
  ({
    hash,
    format: 'EPUB',
    title,
    author: 'Author',
    createdAt: 1,
    updatedAt: 1,
  }) as unknown as Book;

// Import a book on a device: live shelf entry plus book file, cover and config.
// The same content on two devices yields identical files, as importing the same EPUB would.
const importBook = (d: Device, book: Book, content = 'epub-bytes-v1') => {
  const paths: BookPaths = getLocalBookPaths(book);
  const now = Date.now();
  d.fs.set(libKey(paths.bookFile), {
    bytes: new TextEncoder().encode(content.repeat(64)),
    mtime: now,
  });
  d.fs.set(libKey(paths.coverFile), {
    bytes: new Uint8Array([137, 80, 78, 71, 1, 2, 3]),
    mtime: now,
  });
  d.fs.set(libKey(paths.configFile), {
    bytes: new TextEncoder().encode(JSON.stringify({ progress: [1, 10] })),
    mtime: now,
  });
  const shelf = readShelf(d).filter((b) => b.hash !== book.hash);
  writeShelf(d, [...shelf, { ...book, deletedAt: null, updatedAt: now } as Book]);
};

// Delete a book the way the library UI does: tombstone on the shelf plus local files removed.
const deleteBook = (d: Device, book: Book) => {
  const paths: BookPaths = getLocalBookPaths(book);
  for (const p of [paths.bookFile, paths.coverFile, paths.configFile]) d.fs.delete(libKey(p));
  const now = Date.now();
  writeShelf(
    d,
    readShelf(d).map((b) =>
      b.hash === book.hash ? ({ ...b, deletedAt: now, updatedAt: now } as Book) : b,
    ),
  );
};

const profile = {
  id: 'p1',
  name: 'test',
  serverUrl: 'dav-test-server',
  remotePath: '/',
  username: 'u',
  password: 'p',
  conflictStrategy: 'local',
} as unknown as WebDavProfile;

// Same server, but auto-resolve conflicts in favour of the remote copy.
const remoteProfile = { ...profile, conflictStrategy: 'remote' } as unknown as WebDavProfile;

const sharedStatePath = () => world.normRemote(getRemoteSyncStatePath());

const baseOpts = { includeStatistics: false, remoteProbeIntervalMs: 0 };
const harnessLogs: WebDavSyncLogItem[] = [];
const callbacks = { onLog: (l: WebDavSyncLogItem) => harnessLogs.push(l) };

// One WebDavAutoSyncRunner tick: whole shelf (tombstoned books included), library included,
// and no run at all while the shelf is empty.
const autoSync = async (d: Device) => {
  const books = readShelf(d);
  if (books.length === 0) return null;
  return syncWebDavSelection(
    d.app,
    profile,
    { ...baseOpts, books, includeLibrary: true },
    callbacks,
  );
};

// Manual upload/download exactly as WebDavCenterWindow.startSync calls it.
const manualSync = (d: Device, books: Book[], direction: 'upload' | 'download') =>
  syncWebDavSelection(
    d.app,
    profile,
    { ...baseOpts, books, includeLibrary: false, direction },
    callbacks,
  );

describe('WebDAV two-device sync', () => {
  let A: Device;
  let B: Device;
  const book = makeBook('hash-book-one', 'Book One');
  const otherBook = makeBook('hash-book-two', 'Book Two');
  const local: BookPaths = getLocalBookPaths(book);
  const remote: BookPaths = getRemoteBookPaths(book);

  beforeEach(() => {
    world.tauri = true;
    world.omitPutEtag = false;
    world.devices.clear();
    world.remote.clear();
    world.sizeOverride.clear();
    world.sizeOmitPaths.clear();
    world.truncatePutBy.clear();
    world.failPutPaths.clear();
    world.failGetPaths.clear();
    world.stateGetOverride = null;
    world.beforePut = null;
    world.statePuts = 0;
    world.propfindCalls.clear();
    world.propfindFailFromCall.clear();
    world.putBodyTags.length = 0;
    harnessLogs.length = 0;
    A = makeDevice('A');
    B = makeDevice('B');
  });

  // Both devices hold the same book and have each completed an auto sync.
  const bothHoldBook = async () => {
    importBook(A, book);
    importBook(B, book);
    await autoSync(A);
    await autoSync(B);
    await autoSync(A);
    await sleep();
  };

  describe('baseline', () => {
    it('auto sync carries a new book from A to B', async () => {
      importBook(B, otherBook, 'other-epub');
      importBook(A, book);
      await autoSync(A);
      await autoSync(B);
      await autoSync(A);
      await autoSync(B);
      expect(shelfEntry(B, book.hash)).toBeTruthy();
      expect(localHas(B, local.bookFile)).toBe(true);
      expect(localHas(B, local.coverFile)).toBe(true);
      expect(localHas(B, local.configFile)).toBe(true);
      expect(remoteHas(getRemoteLibraryPath())).toBe(true);
    });

    it('a deletion on B propagates to the remote and to A', async () => {
      await bothHoldBook();
      deleteBook(B, book);
      await autoSync(B);
      expect(remoteHas(remote.bookFile)).toBe(false);

      await autoSync(A);
      expect(shelfEntry(A, book.hash)?.deletedAt).toBeTruthy();
      expect(localHas(A, local.bookFile)).toBe(false);
      expect(remoteHas(remote.bookFile)).toBe(false);
    });

    it('#19 re-importing a deleted book revives it on the remote', async () => {
      await bothHoldBook();
      deleteBook(B, book);
      await autoSync(B);
      await autoSync(A);
      await sleep();

      importBook(A, book, 'epub-bytes-v2');
      await autoSync(A);
      expect(remoteHas(remote.bookFile)).toBe(true);
      expect(localHas(A, local.bookFile)).toBe(true);
    });
  });

  describe('issue regressions', () => {
    it('#20 manual download on B must not delete remote cover/config', async () => {
      importBook(A, book);
      await autoSync(A);
      // B picks the book from the remote library list, the way the download tab builds pickBooks.
      const picked = { ...book, author: '', createdAt: Date.now(), updatedAt: Date.now() } as Book;
      await manualSync(B, [picked], 'download');
      expect(localHas(B, local.bookFile)).toBe(true);
      expect(remoteHas(remote.coverFile)).toBe(true);
      expect(remoteHas(remote.configFile)).toBe(true);
    });

    it('#18 manual upload on A must not delete the live local book on A', async () => {
      await bothHoldBook();
      deleteBook(B, book);
      await autoSync(B);
      await sleep();

      const aEntry = shelfEntry(A, book.hash);
      expect(aEntry?.deletedAt ?? null).toBeNull();
      await manualSync(A, aEntry ? [aEntry] : [], 'upload');
      expect(localHas(A, local.bookFile)).toBe(true);
    });

    it('#8 upload whose remote size differs from local must fail', async () => {
      world.tauri = false;
      world.omitPutEtag = true;
      importBook(A, book);
      const localSize = A.fs.get(libKey(local.bookFile))?.bytes.byteLength ?? 0;
      world.sizeOverride.set(world.normRemote(remote.bookFile), localSize - 1);

      const aEntry = shelfEntry(A, book.hash);
      await manualSync(A, aEntry ? [aEntry] : [], 'upload');
      const bookLog = harnessLogs.filter((l) => l.path === 'Books/' + local.bookFile).pop();
      expect(bookLog?.status).toBe('failed');
    });

    it('#8 native streamed upload whose remote size differs from local must fail', async () => {
      importBook(A, book);
      const localSize = A.fs.get(libKey(local.bookFile))?.bytes.byteLength ?? 0;
      world.sizeOverride.set(world.normRemote(remote.bookFile), localSize - 1);
      const aEntry = shelfEntry(A, book.hash);
      await manualSync(A, aEntry ? [aEntry] : [], 'upload');
      const bookLog = harnessLogs.filter((l) => l.path === 'Books/' + local.bookFile).pop();
      expect(bookLog?.status).toBe('failed');
    });

    it('#8 web upload sends the original file, not a whole ArrayBuffer', async () => {
      world.tauri = false;
      importBook(A, book);
      const aEntry = shelfEntry(A, book.hash);
      await manualSync(A, aEntry ? [aEntry] : [], 'upload');
      expect(world.putBodyTags).toContain('[object File]');
      expect(world.putBodyTags).not.toContain('[object ArrayBuffer]');
      const bookLog = harnessLogs.filter((l) => l.path === 'Books/' + local.bookFile).pop();
      expect([bookLog?.status, bookLog?.message]).toEqual(['completed', undefined]);
      expect(remoteHas(remote.bookFile)).toBe(true);
    });

    it('#20 P1: a legacy unverified local fingerprint must not authorize remote deletion', async () => {
      importBook(A, book);
      await autoSync(A);

      // 把 A 的本地状态改回旧版本格式（缺 localFormat），并给书目条目混入一个
      // 与本机文件不符的"外设备" local 指纹。
      const stateKey = fsKey('Settings', getLocalSyncStatePath());
      const legacy = JSON.parse(new TextDecoder().decode(A.fs.get(stateKey)!.bytes));
      delete legacy.localFormat;
      const bookItemKey = 'Books/' + local.bookFile;
      expect(legacy.entries[bookItemKey]?.local).toBeTruthy();
      legacy.entries[bookItemKey] = {
        ...legacy.entries[bookItemKey],
        local: { size: 1, md5: 'other-device' },
      };
      A.fs.set(stateKey, {
        bytes: new TextEncoder().encode(JSON.stringify(legacy)),
        mtime: Date.now(),
      });

      // A 在书架上删除该书：本地实体文件已移除、书架条目带 deletedAt。
      deleteBook(A, book);
      await autoSync(A);

      // 旧代码会把这个外设备指纹当成本设备基准（synchronizedBefore=true）并触发
      // localDeletion，删掉远端书文件/封面/配置；修复后不可信基准被丢弃，不得据此
      // 删除对端，也不得把它标成 observed 墓碑发布。
      expect(remoteHas(remote.bookFile)).toBe(true);
      expect(remoteHas(remote.coverFile)).toBe(true);
      expect(remoteHas(remote.configFile)).toBe(true);
      const shared = JSON.parse(
        new TextDecoder().decode(
          world.remote.get(world.normRemote(getRemoteSyncStatePath()))!.bytes,
        ),
      );
      expect(shared.entries[bookItemKey]?.deletedAt).toBeUndefined();
      expect(shared.entries[bookItemKey]?.observed).toBeUndefined();
    });
  });

  // 远端校验失败后的收敛：不删除远端对象，而是在共享状态里标记「远端不可信」，
  // 各设备在标记有效期内拒绝下载、优先用本地副本重传并校验。
  describe('untrusted remote marker (localAuthoritativeAt)', () => {
    const bookItemKey = 'Books/' + local.bookFile;
    const remoteBookPath = () => world.normRemote(remote.bookFile);
    const lastBookLog = (from = 0) =>
      harnessLogs
        .slice(from)
        .filter((l) => l.path === bookItemKey)
        .pop();

    it('a truncated upload is flagged, never deleted, and repaired by upload', async () => {
      importBook(A, book);
      await autoSync(A);
      const bookKey = libKey(local.bookFile);
      const originalBytes = A.fs.get(bookKey)!.bytes.slice();
      const remotePath = remoteBookPath();

      // Force an upload (remote copy disappears) and make the PUT really land short.
      world.remote.delete(remotePath);
      world.truncatePutBy.set(remotePath, 7);
      await autoSync(A);

      expect(lastBookLog()?.status).toBe('failed');
      // Local bytes untouched; the truncated remote object is NOT deleted.
      expect(Array.from(A.fs.get(bookKey)!.bytes)).toEqual(Array.from(originalBytes));
      expect(remoteHas(remote.bookFile)).toBe(true);
      expect(world.remote.get(remotePath)!.bytes.byteLength).toBe(originalBytes.byteLength - 7);
      // Marker published cross-device and persisted locally, together with the
      // fingerprints that identify the marker party and the bad remote object.
      const sharedMarker = readSharedSyncState().entries[bookItemKey];
      expect(typeof sharedMarker?.localAuthoritativeAt).toBe('number');
      expect(sharedMarker?.localAuthoritativeLocal?.size).toBe(originalBytes.byteLength);
      expect(sharedMarker?.localAuthoritativeRemote?.size).toBe(originalBytes.byteLength - 7);
      expect(sharedMarker?.localAuthoritativeRemote?.etag).toBeTruthy();
      // The live entry's device-private baseline is still not published.
      expect(sharedMarker?.local).toBeUndefined();
      expect(readSharedSyncState().entries[bookItemKey]?.deletedAt).toBeUndefined();
      expect(typeof readLocalSyncState(A)?.entries[bookItemKey]?.localAuthoritativeAt).toBe(
        'number',
      );
      expect(readLocalSyncState(A)?.entries[bookItemKey]?.localAuthoritativeLocal).toBeTruthy();
      expect(readLocalSyncState(A)?.entries[bookItemKey]?.localAuthoritativeRemote).toBeTruthy();

      // Truncation was transient: next round must upload, not download.
      const from = harnessLogs.length;
      world.truncatePutBy.clear();
      await autoSync(A);

      expect(lastBookLog(from)?.direction).toBe('upload');
      expect(lastBookLog(from)?.status).toBe('completed');
      expect(Array.from(A.fs.get(bookKey)!.bytes)).toEqual(Array.from(originalBytes));
      expect(Array.from(world.remote.get(remotePath)!.bytes)).toEqual(Array.from(originalBytes));
      expect(readLocalSyncState(A)?.entries[bookItemKey]?.localAuthoritativeAt).toBeUndefined();
      expect(readSharedSyncState().entries[bookItemKey]?.localAuthoritativeAt).toBeUndefined();
    });

    it('a second device with an old baseline never downloads — and never re-uploads — the untrusted remote', async () => {
      await bothHoldBook();
      const bookKey = libKey(local.bookFile);
      const remotePath = remoteBookPath();
      const bBytes = B.fs.get(bookKey)!.bytes.slice();

      // A produces a new (different-sized) version and uploads it; the PUT is stored truncated.
      importBook(A, book, 'epub-bytes-v2-with-a-longer-payload');
      const aBytes = A.fs.get(bookKey)!.bytes.slice();
      world.truncatePutBy.set(remotePath, 9);
      await autoSync(A);
      expect(typeof readSharedSyncState().entries[bookItemKey]?.localAuthoritativeAt).toBe(
        'number',
      );
      const truncated = world.remote.get(remotePath)!.bytes.slice();
      expect(truncated.byteLength).toBe(aBytes.byteLength - 9);

      const from = harnessLogs.length;
      await autoSync(B);

      // B is NOT the marker party: it must keep its own copy, must not download the
      // truncated bytes, and must not clear the marker with its (older) copy.
      expect(Array.from(B.fs.get(bookKey)!.bytes)).toEqual(Array.from(bBytes));
      expect(lastBookLog(from)?.status).toBe('skipped');
      expect(lastBookLog(from)?.message).toContain('等待标记方修复');
      expect(
        harnessLogs.slice(from).filter((l) => l.path === bookItemKey && l.direction === 'upload'),
      ).toHaveLength(0);
      expect(Array.from(world.remote.get(remotePath)!.bytes)).toEqual(Array.from(truncated));
      // The shared marker survives; nothing of it leaks into B's local state.
      expect(typeof readSharedSyncState().entries[bookItemKey]?.localAuthoritativeAt).toBe(
        'number',
      );
      expect(readLocalSyncState(B)?.entries[bookItemKey]?.localAuthoritativeAt).toBeUndefined();
    });

    it('a device without a local copy does not download the untrusted remote either', async () => {
      importBook(A, book);
      await autoSync(A);

      // B only knows the book from the shelf (library.json), no book files yet.
      writeShelf(B, [{ ...book, deletedAt: null, updatedAt: 1 } as Book]);

      // A's upload gets truncated, marking the remote untrusted.
      importBook(A, book, 'epub-bytes-v3-with-a-longer-payload');
      world.truncatePutBy.set(world.normRemote(remote.bookFile), 9);
      await autoSync(A);
      expect(typeof readSharedSyncState().entries[bookItemKey]?.localAuthoritativeAt).toBe(
        'number',
      );

      const from = harnessLogs.length;
      await autoSync(B);

      // No local copy to repair with: the download is skipped (data safety first),
      // and a device without a local copy does not become the marker party.
      expect(localHas(B, local.bookFile)).toBe(false);
      expect(lastBookLog(from)?.status).toBe('skipped');
      expect(lastBookLog(from)?.message).toContain('本地无副本');
      expect(lastBookLog(from)?.message).toContain('等待标记方修复');
      // A marker created elsewhere is never persisted into this device's local state.
      expect(readLocalSyncState(B)?.entries[bookItemKey]?.localAuthoritativeAt).toBeUndefined();
      expect(typeof readSharedSyncState().entries[bookItemKey]?.localAuthoritativeAt).toBe(
        'number',
      );
    });

    // 探针 C：从未同步过该条目的设备（没有任何 local+remote 基准）即使内容恰好
    // 与标记方相同，也不是标记方——只跳过，不上传、不清标记。
    it('probe C: a never-synced device only skips, it never uploads or clears the marker', async () => {
      importBook(A, book);
      await autoSync(A);
      const remotePath = remoteBookPath();

      world.remote.delete(remotePath);
      world.truncatePutBy.set(remotePath, 7);
      await autoSync(A);
      expect(typeof readSharedSyncState().entries[bookItemKey]?.localAuthoritativeAt).toBe(
        'number',
      );
      const truncated = world.remote.get(remotePath)!.bytes.slice();

      // C holds the very same imported content but has never synced this entry.
      const C = makeDevice('C');
      importBook(C, book);
      const cBytes = C.fs.get(libKey(local.bookFile))!.bytes.slice();
      const markerUpdatedAt = readSharedSyncState().entries[bookItemKey]?.updatedAt;
      expect(typeof markerUpdatedAt).toBe('number');

      const from = harnessLogs.length;
      await autoSync(C);

      expect(lastBookLog(from)?.status).toBe('skipped');
      expect(lastBookLog(from)?.message).toContain('等待标记方修复');
      // 只继承标记的设备重新发布共享状态时，必须保留标记的 updatedAt——
      // 否则下一次按新鲜度合并就失去了排序依据。
      expect(readSharedSyncState().entries[bookItemKey]?.updatedAt).toBe(markerUpdatedAt);
      expect(
        harnessLogs.slice(from).filter((l) => l.path === bookItemKey && l.direction === 'upload'),
      ).toHaveLength(0);
      expect(Array.from(C.fs.get(libKey(local.bookFile))!.bytes)).toEqual(Array.from(cBytes));
      expect(Array.from(world.remote.get(remotePath)!.bytes)).toEqual(Array.from(truncated));
      expect(readLocalSyncState(C)?.entries[bookItemKey]?.localAuthoritativeAt).toBeUndefined();
      expect(typeof readSharedSyncState().entries[bookItemKey]?.localAuthoritativeAt).toBe(
        'number',
      );
    });

    it('a transient PROPFIND 500 after upload neither deletes the remote nor loses local data', async () => {
      importBook(A, book);
      await autoSync(A);
      const bookKey = libKey(local.bookFile);
      const originalBytes = A.fs.get(bookKey)!.bytes.slice();
      const remotePath = remoteBookPath();

      world.remote.delete(remotePath);
      // Fail only this round's post-upload verification probe (the pre-probe still works).
      world.propfindFailFromCall.set(remotePath, (world.propfindCalls.get(remotePath) ?? 0) + 2);
      await autoSync(A);

      expect(lastBookLog()?.status).toBe('failed');
      // The PUT was complete and the 5xx is transient: nothing may be deleted.
      expect(remoteHas(remote.bookFile)).toBe(true);
      expect(Array.from(world.remote.get(remotePath)!.bytes)).toEqual(Array.from(originalBytes));
      expect(Array.from(A.fs.get(bookKey)!.bytes)).toEqual(Array.from(originalBytes));
      expect(typeof readLocalSyncState(A)?.entries[bookItemKey]?.localAuthoritativeAt).toBe(
        'number',
      );

      // Probe works again: a verified upload clears the marker.
      world.propfindFailFromCall.clear();
      const from = harnessLogs.length;
      await autoSync(A);

      expect(lastBookLog(from)?.direction).toBe('upload');
      expect(lastBookLog(from)?.status).toBe('completed');
      expect(Array.from(A.fs.get(bookKey)!.bytes)).toEqual(Array.from(originalBytes));
      expect(readLocalSyncState(A)?.entries[bookItemKey]?.localAuthoritativeAt).toBeUndefined();
      expect(readSharedSyncState().entries[bookItemKey]?.localAuthoritativeAt).toBeUndefined();
    });

    // 新语义：标记永不过期，下载永久禁止。手动「仅下载」模式在标记存续期间
    // 必须整体跳过该 key——旧实现 24h 后清标记并写哨兵，第二轮会把截断的坏远端
    // 写回本地（832 → 825 字节）。
    it('probe L: after the owner-only window, download mode still never downloads the untrusted remote', async () => {
      importBook(A, book);
      await autoSync(A);
      const bookKey = libKey(local.bookFile);
      const originalBytes = A.fs.get(bookKey)!.bytes.slice();
      const remotePath = remoteBookPath();

      world.remote.delete(remotePath);
      world.truncatePutBy.set(remotePath, 7);
      await autoSync(A);
      expect(typeof readLocalSyncState(A)?.entries[bookItemKey]?.localAuthoritativeAt).toBe(
        'number',
      );
      expect(world.remote.get(remotePath)!.bytes.byteLength).toBe(originalBytes.byteLength - 7);

      // 25h later: the owner-only upload window is over, but the marker is still
      // active and the remote is still the known bad object.
      ageLocalAuthoritativeMarkers(A, 25 * 60 * 60 * 1000);
      const agedAt = readLocalSyncState(A)?.entries[bookItemKey]?.localAuthoritativeAt;
      expect(typeof agedAt).toBe('number');
      expect(agedAt!).toBeLessThan(Date.now() - 24 * 60 * 60 * 1000);

      const aEntry = shelfEntry(A, book.hash)!;
      const from = harnessLogs.length;
      await manualSync(A, [aEntry], 'download');

      const bookLogs = harnessLogs.slice(from).filter((l) => l.path === bookItemKey);
      expect(
        bookLogs.filter((l) => l.direction === 'download' && l.status === 'completed'),
      ).toHaveLength(0);
      expect(bookLogs.pop()?.status).toBe('skipped');
      expect(Array.from(A.fs.get(bookKey)!.bytes)).toEqual(Array.from(originalBytes));
      expect(world.remote.get(remotePath)!.bytes.byteLength).toBe(originalBytes.byteLength - 7);
      // The marker is preserved in both local and shared state.
      expect(typeof readSharedSyncState().entries[bookItemKey]?.localAuthoritativeAt).toBe(
        'number',
      );
      expect(readLocalSyncState(A)?.entries[bookItemKey]?.localAuthoritativeAt).toBe(agedAt);
    });

    // 新语义：标记期本地无副本 = 只跳过。永远不下载、不删除，绝不重建坏文件
    // （旧实现 24h 后会把这个截断的远端重新拉回本地）。
    it('after the owner-only window a device without a local copy still never rebuilds the bad file', async () => {
      importBook(A, book);
      await autoSync(A);
      const remotePath = remoteBookPath();

      // A's re-upload lands truncated → marker.
      world.remote.delete(remotePath);
      world.truncatePutBy.set(remotePath, 7);
      await autoSync(A);
      expect(typeof readSharedSyncState().entries[bookItemKey]?.localAuthoritativeAt).toBe(
        'number',
      );
      const truncated = world.remote.get(remotePath)!.bytes.slice();

      // B only knows the book from the shelf (library.json), no local copy.
      writeShelf(B, [{ ...book, deletedAt: null, updatedAt: 1 } as Book]);
      ageLocalAuthoritativeMarkers(A, 25 * 60 * 60 * 1000);

      const from = harnessLogs.length;
      await autoSync(B);

      expect(localHas(B, local.bookFile)).toBe(false);
      expect(lastBookLog(from)?.status).toBe('skipped');
      expect(lastBookLog(from)?.message).toContain('本地无副本');
      expect(lastBookLog(from)?.message).toContain('等待修复');
      expect(Array.from(world.remote.get(remotePath)!.bytes)).toEqual(Array.from(truncated));
      expect(typeof readSharedSyncState().entries[bookItemKey]?.localAuthoritativeAt).toBe(
        'number',
      );
      // Still nothing leaked into B's local state (it never became the owner).
      expect(readLocalSyncState(B)?.entries[bookItemKey]?.localAuthoritativeAt).toBeUndefined();
    });

    // 新语义：窗口过后，非标记方但有本地副本的设备也可以上传修复（标记方设备
    // 丢失/长期离线不会永久卡死）；仍绝不下载坏远端（即使冲突策略是 remote）。
    it('probe G4A: after the owner-only window a non-owner with a local copy repairs by upload', async () => {
      await bothHoldBook();
      const bookKey = libKey(local.bookFile);
      const remotePath = remoteBookPath();
      const bBytes = B.fs.get(bookKey)!.bytes.slice();

      // A produces v2 and its upload lands truncated → marker (A is the owner).
      importBook(A, book, 'epub-bytes-v2-a-longer-payload');
      world.truncatePutBy.set(remotePath, 9);
      await autoSync(A);
      expect(typeof readSharedSyncState().entries[bookItemKey]?.localAuthoritativeAt).toBe(
        'number',
      );
      const truncated = world.remote.get(remotePath)!.bytes.slice();
      expect(truncated.byteLength).not.toBe(bBytes.byteLength);

      // 25h later the owner-only window is over; B never becomes the owner, but it
      // does have a local copy, so it may repair by upload.
      ageLocalAuthoritativeMarkers(A, 25 * 60 * 60 * 1000);

      const from = harnessLogs.length;
      await syncWebDavSelection(
        B.app,
        remoteProfile,
        { ...baseOpts, books: readShelf(B), includeLibrary: true },
        callbacks,
      );

      // No silent download of the known-bad remote; B's copy is uploaded and verified.
      expect(
        harnessLogs
          .slice(from)
          .filter(
            (l) => l.path === bookItemKey && l.direction === 'download' && l.status === 'completed',
          ),
      ).toHaveLength(0);
      expect(Array.from(B.fs.get(bookKey)!.bytes)).toEqual(Array.from(bBytes));
      expect(lastBookLog(from)?.direction).toBe('upload');
      expect(lastBookLog(from)?.status).toBe('completed');
      expect(Array.from(world.remote.get(remotePath)!.bytes)).toEqual(Array.from(bBytes));
      // The verified upload clears the marker everywhere.
      expect(readSharedSyncState().entries[bookItemKey]?.localAuthoritativeAt).toBeUndefined();
      expect(readLocalSyncState(B)?.entries[bookItemKey]?.localAuthoritativeAt).toBeUndefined();
    });

    it('a marker published in the same millisecond as the baseline still wins the merge', async () => {
      // 标记与基准常常落在同一毫秒（尤其自动同步连跑两轮）：合并若用「并列取远端」，
      // 刚写下的标记会被静默丢掉，后续设备就会下载坏远端。冻结时钟让并列必然发生。
      const realNow = Date.now;
      Date.now = () => 1800000000000;
      try {
        importBook(A, book);
        await autoSync(A);
        const remotePath = remoteBookPath();
        world.remote.delete(remotePath);
        world.truncatePutBy.set(remotePath, 7);
        await autoSync(A);
        expect(typeof readSharedSyncState().entries[bookItemKey]?.localAuthoritativeAt).toBe(
          'number',
        );
        expect(readSharedSyncState().entries[bookItemKey]?.localAuthoritativeRemote?.size).toBe(
          A.fs.get(libKey(local.bookFile))!.bytes.byteLength - 7,
        );
      } finally {
        Date.now = realNow;
      }
    });

    // 探针 GS：共享状态写入失败时共享标记停留在更早的坏远端指纹（R1），本地标记
    // 已记录本次真正写坏的对象（R2）。旧实现让共享 R1 无条件覆盖本地 R2 → 下一轮
    // 探测看到远端 R2 ≠ R1 → 「放弃标记」→ 两端都「无变化」→ 无需同步，坏的
    // 825 字节远端永久留存。按 updatedAt 取新鲜者后，标记方仍认得自己的坏对象并修复。
    it('probe GS: a stale shared marker never overrides the fresher local marker', async () => {
      importBook(A, book);
      await autoSync(A);
      const bookKey = libKey(local.bookFile);
      const remotePath = remoteBookPath();
      const originalBytes = A.fs.get(bookKey)!.bytes.slice();

      // Round 1: the upload lands 7 bytes short → marker R1 is published.
      world.remote.delete(remotePath);
      world.truncatePutBy.set(remotePath, 7);
      await autoSync(A);
      expect(readSharedSyncState().entries[bookItemKey]?.localAuthoritativeRemote?.size).toBe(
        originalBytes.byteLength - 7,
      );

      // Round 2: the repair lands 12 bytes short AND the shared-state PUT fails, so the
      // shared marker stays at R1 while the local one now records R2.
      world.truncatePutBy.set(remotePath, 12);
      world.failPutPaths.add(sharedStatePath());
      await autoSync(A);
      world.failPutPaths.clear();
      expect(readLocalSyncState(A)?.entries[bookItemKey]?.localAuthoritativeRemote?.size).toBe(
        originalBytes.byteLength - 12,
      );
      expect(readSharedSyncState().entries[bookItemKey]?.localAuthoritativeRemote?.size).toBe(
        originalBytes.byteLength - 7,
      );

      // Round 3: the probe is healthy again. The fresher local marker must win: the
      // device still recognises the remote as its own bad object and repairs it.
      const from = harnessLogs.length;
      world.truncatePutBy.clear();
      await autoSync(A);

      expect(lastBookLog(from)?.message).not.toBe('无需同步');
      // The stale shared marker must not have been treated as authoritative: no
      // "remote rewritten by another device, abandoning the marker" path.
      expect(
        harnessLogs
          .slice(from)
          .filter(
            (l) => l.path === bookItemKey && (l.message ?? '').includes('放弃「远端不可信」标记'),
          ),
      ).toHaveLength(0);
      expect(lastBookLog(from)?.direction).toBe('upload');
      expect(lastBookLog(from)?.status).toBe('completed');
      expect(Array.from(A.fs.get(bookKey)!.bytes)).toEqual(Array.from(originalBytes));
      expect(Array.from(world.remote.get(remotePath)!.bytes)).toEqual(Array.from(originalBytes));
      expect(readLocalSyncState(A)?.entries[bookItemKey]?.localAuthoritativeAt).toBeUndefined();
      expect(readSharedSyncState().entries[bookItemKey]?.localAuthoritativeAt).toBeUndefined();
    });

    // 探针 I（新语义）：标记后 24h 窗口内，非标记方（内容与标记内容不同）不能用
    // 手动冲突解决绕过标记：keep:'remote' 永久拒绝，keep:'local' 也拒绝（窗口内
    // 只有标记方可以上传修复）。窗口过后才允许任何有本地副本的设备上传修复。
    it('probe I: a non-owner with different content is rejected during the owner-only window', async () => {
      await bothHoldBook();
      const bookKey = libKey(local.bookFile);
      const remotePath = remoteBookPath();
      const bBytes = B.fs.get(bookKey)!.bytes.slice();

      // A produces a newer (different-sized) version; its PUT lands truncated and
      // leaves the marker behind. B's baseline is still the old v1.
      importBook(A, book, 'epub-bytes-v2-a-longer-payload');
      world.truncatePutBy.set(remotePath, 7);
      await autoSync(A);
      expect(typeof readSharedSyncState().entries[bookItemKey]?.localAuthoritativeAt).toBe(
        'number',
      );
      const truncated = world.remote.get(remotePath)!.bytes.slice();

      // B (non-owner) tries both directions through the manual conflict API.
      const from = harnessLogs.length;
      const results = await resolveWebDavConflicts(B.app, profile, [
        { path: bookItemKey, keep: 'local' },
        { path: bookItemKey, keep: 'remote' },
      ]);
      expect(results).toHaveLength(2);
      expect(results.every((r) => !r.ok)).toBe(true);
      expect(results.every((r) => (r.message ?? '').includes('标记方'))).toBe(true);

      // Nothing was uploaded, downloaded or cleared.
      expect(Array.from(B.fs.get(bookKey)!.bytes)).toEqual(Array.from(bBytes));
      expect(Array.from(world.remote.get(remotePath)!.bytes)).toEqual(Array.from(truncated));
      expect(typeof readSharedSyncState().entries[bookItemKey]?.localAuthoritativeAt).toBe(
        'number',
      );
      expect(readLocalSyncState(B)?.entries[bookItemKey]?.localAuthoritativeAt).toBeUndefined();
      expect(
        harnessLogs
          .slice(from)
          .filter(
            (l) =>
              l.path === bookItemKey &&
              (l.status === 'completed' || l.direction === 'upload') &&
              l.status !== 'skipped',
          ),
      ).toHaveLength(0);
    });

    // 探针 G2（新语义）：标记存续期间手动解决只能「保持本地 → 重传」。
    // keep:'remote' 永久拒绝（不下载不可信对象）；keep:'local' 允许，但必须
    // 上传后校验，校验通过才清标记。
    it('probe G2: keep:remote is rejected while the marker is active, keep:local repairs', async () => {
      importBook(A, book);
      await autoSync(A);
      const bookKey = libKey(local.bookFile);
      const remotePath = remoteBookPath();
      const originalBytes = A.fs.get(bookKey)!.bytes.slice();

      world.remote.delete(remotePath);
      world.truncatePutBy.set(remotePath, 7);
      await autoSync(A);
      const truncated = world.remote.get(remotePath)!.bytes.slice();
      expect(typeof readLocalSyncState(A)?.entries[bookItemKey]?.localAuthoritativeAt).toBe(
        'number',
      );

      const remoteRejected = await resolveWebDavConflicts(A.app, profile, [
        { path: bookItemKey, keep: 'remote' },
      ]);
      expect(remoteRejected[0]?.ok).toBe(false);
      expect(remoteRejected[0]?.message).toContain('禁止下载');
      expect(Array.from(A.fs.get(bookKey)!.bytes)).toEqual(Array.from(originalBytes));
      expect(Array.from(world.remote.get(remotePath)!.bytes)).toEqual(Array.from(truncated));
      expect(typeof readSharedSyncState().entries[bookItemKey]?.localAuthoritativeAt).toBe(
        'number',
      );

      // The truncation was one-off: keep:'local' uploads, verifies and clears the marker.
      const repaired = await resolveWebDavConflicts(A.app, profile, [
        { path: bookItemKey, keep: 'local' },
      ]);
      expect(repaired[0]?.ok).toBe(true);
      expect(Array.from(world.remote.get(remotePath)!.bytes)).toEqual(Array.from(originalBytes));
      expect(readLocalSyncState(A)?.entries[bookItemKey]?.localAuthoritativeAt).toBeUndefined();
      expect(readSharedSyncState().entries[bookItemKey]?.localAuthoritativeAt).toBeUndefined();
    });

    // 普通冲突（无标记）的 keep:'local' 也必须做上传后大小校验：截断 PUT 同样
    // 返回 2xx。旧实现只在标记分支校验，截断上传被当成 ok:true，另一设备随后
    // 就会把截断文件下载回去。
    it('a plain keep:local resolution that lands truncated fails and marks the remote', async () => {
      await bothHoldBook();
      const bookKey = libKey(local.bookFile);
      const remotePath = remoteBookPath();

      // A publishes v2; B keeps a diverged v3 locally (a real two-sided conflict).
      importBook(A, book, 'epub-bytes-v2-a-longer-payload');
      await autoSync(A);
      const aBytes = A.fs.get(bookKey)!.bytes.slice();
      importBook(B, book, 'epub-bytes-v3-short');
      const b3 = B.fs.get(bookKey)!.bytes.slice();
      expect(Array.from(b3)).not.toEqual(Array.from(aBytes));

      // The user keeps B's local version, but the PUT lands 11 bytes short.
      world.truncatePutBy.set(remotePath, 11);
      const resolved = await resolveWebDavConflicts(B.app, profile, [
        { path: bookItemKey, keep: 'local' },
      ]);
      expect(resolved[0]?.ok).toBe(false);
      expect(resolved[0]?.message).toContain('大小不一致');
      const truncated = world.remote.get(remotePath)!.bytes.slice();
      expect(truncated.byteLength).toBe(b3.byteLength - 11);
      // The marker is written and published so other devices know the remote is bad.
      expect(typeof readSharedSyncState().entries[bookItemKey]?.localAuthoritativeAt).toBe(
        'number',
      );
      expect(typeof readLocalSyncState(B)?.entries[bookItemKey]?.localAuthoritativeAt).toBe(
        'number',
      );

      // The other device must not download the truncated object.
      const from = harnessLogs.length;
      await autoSync(A);
      expect(
        harnessLogs
          .slice(from)
          .filter(
            (l) => l.path === bookItemKey && l.direction === 'download' && l.status === 'completed',
          ),
      ).toHaveLength(0);
      expect(lastBookLog(from)?.status).toBe('skipped');
      expect(Array.from(A.fs.get(bookKey)!.bytes)).toEqual(Array.from(aBytes));
      expect(Array.from(world.remote.get(remotePath)!.bytes)).toEqual(Array.from(truncated));
    });

    // 探针 G3：旧共享快照回写不得抹掉刚发布的「远端不可信」标记。旧实现无条件 PUT
    // 整份 JSON（last-writer-wins）：拿着旧快照的设备一写回，其他设备就看到「没有
    // 标记」并把截断的远端当新版本下载。
    it('probe G3: a stale shared snapshot cannot erase a freshly published marker', async () => {
      const twoBooksOnBothDevices = async () => {
        importBook(A, book);
        await autoSync(A);
        importBook(B, book);
        importBook(B, otherBook, 'other-epub');
        await autoSync(B);
        await autoSync(A);
        await sleep();
      };
      await twoBooksOnBothDevices();
      const bookKey = libKey(local.bookFile);
      const remotePath = remoteBookPath();
      const bBytes = B.fs.get(bookKey)!.bytes.slice();
      // B's view of the shared state before the marker exists.
      const staleSnapshot = snapshotSharedState();

      // A produces v2 and the upload lands truncated → the marker is published.
      importBook(A, book, 'epub-bytes-v2-a-longer-payload');
      world.truncatePutBy.set(remotePath, 9);
      await autoSync(A);
      const truncated = world.remote.get(remotePath)!.bytes.slice();
      expect(typeof readSharedSyncState().entries[bookItemKey]?.localAuthoritativeAt).toBe(
        'number',
      );

      // B syncs only its other book, based on the stale snapshot it read earlier.
      // Its state write-back must not erase the marker A just published.
      importBook(B, otherBook, 'other-epub-v2');
      world.stateGetOverride = staleSnapshot;
      const otherEntry = shelfEntry(B, otherBook.hash)!;
      await manualSync(B, [otherEntry], 'upload');
      expect(typeof readSharedSyncState().entries[bookItemKey]?.localAuthoritativeAt).toBe(
        'number',
      );
      expect(Array.from(world.remote.get(remotePath)!.bytes)).toEqual(Array.from(truncated));

      // Other devices still see the marker: B must not download the truncated bytes.
      const from = harnessLogs.length;
      await autoSync(B);
      expect(lastBookLog(from)?.status).toBe('skipped');
      expect(lastBookLog(from)?.message).toContain('等待标记方修复');
      expect(Array.from(B.fs.get(bookKey)!.bytes)).toEqual(Array.from(bBytes));
      expect(Array.from(world.remote.get(remotePath)!.bytes)).toEqual(Array.from(truncated));
    });

    // 探针 G3b：读取共享状态之后、写入之前，另一个设备并发发布了标记。条件写
    // （If-Match）应拿到 412，重读合并后重试，而不是用旧内容覆盖标记。
    it('probe G3b: a concurrent shared-state write is merged on 412 instead of overwritten', async () => {
      importBook(A, book);
      await autoSync(A);
      importBook(B, book);
      importBook(B, otherBook, 'other-epub');
      await autoSync(B);
      await autoSync(A);
      await sleep();
      const bookKey = libKey(local.bookFile);
      const remotePath = remoteBookPath();
      const bBytes = B.fs.get(bookKey)!.bytes.slice();
      const beforeMarker = snapshotSharedState();

      // A publishes the marker (truncated upload of v2).
      importBook(A, book, 'epub-bytes-v2-a-longer-payload');
      world.truncatePutBy.set(remotePath, 9);
      await autoSync(A);
      const markerSnapshot = snapshotSharedState();
      const truncated = world.remote.get(remotePath)!.bytes.slice();

      // Rewind the shared state to the pre-marker snapshot, then let A's marker land
      // again exactly between B's merge-read and B's PUT.
      restoreSharedState(beforeMarker);
      let injected = false;
      world.beforePut = (path) => {
        if (injected || !world.isStatePath(path)) return;
        injected = true;
        restoreSharedState(markerSnapshot);
      };
      importBook(B, otherBook, 'other-epub-v3');
      const otherEntry = shelfEntry(B, otherBook.hash)!;
      await manualSync(B, [otherEntry], 'upload');
      world.beforePut = null;

      expect(injected).toBe(true);
      expect(typeof readSharedSyncState().entries[bookItemKey]?.localAuthoritativeAt).toBe(
        'number',
      );
      expect(Array.from(world.remote.get(remotePath)!.bytes)).toEqual(Array.from(truncated));

      // The marker is still effective for B.
      const from = harnessLogs.length;
      await autoSync(B);
      expect(lastBookLog(from)?.status).toBe('skipped');
      expect(Array.from(B.fs.get(bookKey)!.bytes)).toEqual(Array.from(bBytes));
    });

    // 探针 J：共享标记清除后，其他设备的本地状态不得残留标记，否则会长期跳过。
    // 用 v1/v2 区分两台设备：内容相同的设备在指纹上无法与标记方区分（见剩余风险），
    // 这里用不同内容确保 B 是明确的非标记方。
    it('probe J: a cleared shared marker leaves no local residue that blocks other devices', async () => {
      await bothHoldBook();
      const bookKey = libKey(local.bookFile);
      const remotePath = remoteBookPath();

      // A produces v2 and its upload lands truncated: A is the marker party, B
      // (baseline still v1) is not.
      importBook(A, book, 'epub-bytes-v2-a-longer-payload');
      const v2Bytes = A.fs.get(bookKey)!.bytes.slice();
      const v1Bytes = B.fs.get(bookKey)!.bytes.slice();
      expect(v2Bytes.byteLength).not.toBe(v1Bytes.byteLength);
      world.truncatePutBy.set(remotePath, 9);
      await autoSync(A);

      // B sees the marker but neither uploads its older v1 nor persists the marker.
      const fromB0 = harnessLogs.length;
      await autoSync(B);
      expect(lastBookLog(fromB0)?.status).toBe('skipped');
      expect(lastBookLog(fromB0)?.message).toContain('等待标记方修复');
      expect(readLocalSyncState(B)?.entries[bookItemKey]?.localAuthoritativeAt).toBeUndefined();

      // Simulate a local-state residue written by an older build: a marker whose
      // authoritative fingerprint is not B's own baseline.
      injectLocalMarker(B, bookItemKey, {
        localAuthoritativeAt: Date.now(),
        localAuthoritativeLocal: { size: 1, md5: 'not-this-device' },
        localAuthoritativeRemote: { etag: 'stale' },
      });

      // A repairs the remote with a verified upload; the shared marker is cleared.
      const fromA = harnessLogs.length;
      await autoSync(A);
      expect(lastBookLog(fromA)?.direction).toBe('upload');
      expect(lastBookLog(fromA)?.status).toBe('completed');
      expect(readSharedSyncState().entries[bookItemKey]?.localAuthoritativeAt).toBeUndefined();
      expect(Array.from(world.remote.get(remotePath)!.bytes)).toEqual(Array.from(v2Bytes));

      // B must not stay stuck on the residue: the foreign marker is dropped, normal
      // merging resumes and the repaired remote wins.
      const fromB = harnessLogs.length;
      await autoSync(B);
      expect(
        harnessLogs
          .slice(fromB)
          .filter((l) => l.path === bookItemKey)
          .some((l) => (l.message ?? '').includes('等待标记方修复')),
      ).toBe(false);
      expect(lastBookLog(fromB)?.direction).toBe('download');
      expect(lastBookLog(fromB)?.status).toBe('completed');
      expect(readLocalSyncState(B)?.entries[bookItemKey]?.localAuthoritativeAt).toBeUndefined();
      expect(Array.from(B.fs.get(bookKey)!.bytes)).toEqual(Array.from(v2Bytes));
    });

    it('persists the marker locally when the shared state write fails', async () => {
      importBook(A, book);
      await autoSync(A);
      const bookKey = libKey(local.bookFile);
      const originalBytes = A.fs.get(bookKey)!.bytes.slice();
      const remotePath = remoteBookPath();

      world.remote.delete(remotePath);
      world.truncatePutBy.set(remotePath, 7);
      world.failPutPaths.add(world.normRemote(getRemoteSyncStatePath()));
      await autoSync(A);

      // Remote state write failed, but the local state still remembers the marker.
      expect(typeof readLocalSyncState(A)?.entries[bookItemKey]?.localAuthoritativeAt).toBe(
        'number',
      );
      expect(readSharedSyncState().entries[bookItemKey]?.localAuthoritativeAt).toBeUndefined();
      expect(
        harnessLogs.some((l) => l.status === 'failed' && l.path === getRemoteSyncStatePath()),
      ).toBe(true);

      world.failPutPaths.clear();
      world.truncatePutBy.clear();
      const from = harnessLogs.length;
      await autoSync(A);

      expect(lastBookLog(from)?.direction).toBe('upload');
      expect(lastBookLog(from)?.status).toBe('completed');
      expect(Array.from(world.remote.get(remotePath)!.bytes)).toEqual(Array.from(originalBytes));
      expect(readLocalSyncState(A)?.entries[bookItemKey]?.localAuthoritativeAt).toBeUndefined();
      expect(readSharedSyncState().entries[bookItemKey]?.localAuthoritativeAt).toBeUndefined();
    });

    // P0：手动 keep:'local' 的截断上传 + 共享状态写失败：本地 marker 必须先落盘，
    // 不能因为共享写失败就丢掉保护状态（另一设备下一轮会把截断对象下载回去）。
    it('P0: keep:local landing truncated keeps the marker when the shared write fails', async () => {
      await bothHoldBook();
      const bookKey = libKey(local.bookFile);
      const remotePath = remoteBookPath();

      // B keeps its local (different) version; the PUT lands truncated and the
      // shared-state PUT is down at the same time.
      importBook(B, book, 'epub-bytes-v2-b-longer-payload');
      const bBytes = B.fs.get(bookKey)!.bytes.slice();
      world.truncatePutBy.set(remotePath, 11);
      world.failPutPaths.add(world.normRemote(getRemoteSyncStatePath()));
      const resolved = await resolveWebDavConflicts(B.app, profile, [
        { path: bookItemKey, keep: 'local' },
      ]);
      expect(resolved[0]?.ok).toBe(false);
      expect(resolved[0]?.message).toContain('大小不一致');
      const truncated = world.remote.get(remotePath)!.bytes.slice();
      expect(truncated.byteLength).toBe(bBytes.byteLength - 11);

      // The shared state never got the marker, but B's local state must still have
      // it (together with the fingerprint of the object it just wrote).
      expect(readSharedSyncState().entries[bookItemKey]?.localAuthoritativeAt).toBeUndefined();
      const localMarker = readLocalSyncState(B)?.entries[bookItemKey];
      expect(typeof localMarker?.localAuthoritativeAt).toBe('number');
      expect(localMarker?.localAuthoritativeRemote?.size).toBe(truncated.byteLength);

      // The shared state is writable again, but B's repair upload lands truncated
      // once more: B re-marks and publishes, so other devices are protected.
      world.failPutPaths.clear();
      world.truncatePutBy.set(remotePath, 13);
      await autoSync(B);
      expect(typeof readSharedSyncState().entries[bookItemKey]?.localAuthoritativeAt).toBe(
        'number',
      );

      // A sees the published marker and never downloads the truncated object.
      const aBytes = A.fs.get(bookKey)!.bytes.slice();
      const fromA = harnessLogs.length;
      await autoSync(A);
      expect(lastBookLog(fromA)?.status).toBe('skipped');
      expect(Array.from(A.fs.get(bookKey)!.bytes)).toEqual(Array.from(aBytes));
      expect(Array.from(A.fs.get(bookKey)!.bytes)).not.toEqual(
        Array.from(world.remote.get(remotePath)!.bytes),
      );

      // Repairs work again: B's local marker drives a verified upload, then A
      // converges on the repaired bytes.
      world.truncatePutBy.clear();
      const fromB = harnessLogs.length;
      await autoSync(B);
      expect(lastBookLog(fromB)?.direction).toBe('upload');
      expect(lastBookLog(fromB)?.status).toBe('completed');
      expect(Array.from(world.remote.get(remotePath)!.bytes)).toEqual(Array.from(bBytes));

      await autoSync(A);
      expect(Array.from(A.fs.get(bookKey)!.bytes)).toEqual(Array.from(bBytes));
    });

    // P1-1：修复前必须比对探测到的远端与 marker 记录的坏对象。别的设备已校验
    // 修复后，keep:'remote' 不再被拒；先收敛再重复 keep:'local' 不得回退覆盖。
    it('P1-1: a repaired remote is honoured instead of the stale marker', async () => {
      await bothHoldBook();
      const bookKey = libKey(local.bookFile);
      const remotePath = remoteBookPath();

      // A's upload lands truncated → A owns the marker.
      importBook(A, book, 'epub-bytes-v2-a-longer-payload');
      world.truncatePutBy.set(remotePath, 9);
      await autoSync(A);
      expect(typeof readSharedSyncState().entries[bookItemKey]?.localAuthoritativeAt).toBe(
        'number',
      );

      // After the owner-only window B repairs the remote with its own verified upload.
      ageLocalAuthoritativeMarkers(B, 25 * 60 * 60 * 1000);
      importBook(B, book, 'epub-bytes-v3-b-repair');
      const repaired = B.fs.get(bookKey)!.bytes.slice();
      await autoSync(B);
      expect(readSharedSyncState().entries[bookItemKey]?.localAuthoritativeAt).toBeUndefined();
      expect(Array.from(world.remote.get(remotePath)!.bytes)).toEqual(Array.from(repaired));

      // A's keep:'remote' is no longer rejected: the marker's premise is gone, so
      // A downloads the verified repair.
      const keepRemote = await resolveWebDavConflicts(A.app, profile, [
        { path: bookItemKey, keep: 'remote' },
      ]);
      expect(keepRemote[0]?.ok).toBe(true);
      expect(Array.from(A.fs.get(bookKey)!.bytes)).toEqual(Array.from(repaired));
      expect(readLocalSyncState(A)?.entries[bookItemKey]?.localAuthoritativeAt).toBeUndefined();
      expect(readSharedSyncState().entries[bookItemKey]?.localAuthoritativeAt).toBeUndefined();

      // A stale conflict entry clicking keep:'local' afterwards converges instead of
      // re-uploading A's old copy over the repair.
      const remoteEtagAfterRepair = world.remote.get(remotePath)!.etag;
      const keepLocal = await resolveWebDavConflicts(A.app, profile, [
        { path: bookItemKey, keep: 'local' },
      ]);
      expect(keepLocal[0]?.ok).toBe(true);
      expect(world.remote.get(remotePath)!.etag).toBe(remoteEtagAfterRepair);
      expect(Array.from(world.remote.get(remotePath)!.bytes)).toEqual(Array.from(repaired));
    });

    // P1-2：拿着旧快照的设备下载坏远端后，会写回一个更新时间更晚的普通条目。
    // 该条目的 remote 正是 marker 记录的坏对象，不能让它按 updatedAt 顶掉 marker。
    it('P1-2: a later plain entry describing the bad remote cannot erase the marker', async () => {
      await bothHoldBook();
      const bookKey = libKey(local.bookFile);
      const remotePath = remoteBookPath();
      const staleSnapshot = snapshotSharedState();

      importBook(A, book, 'epub-bytes-v2-a-longer-payload');
      world.truncatePutBy.set(remotePath, 9);
      await autoSync(A);
      expect(typeof readSharedSyncState().entries[bookItemKey]?.localAuthoritativeAt).toBe(
        'number',
      );
      const truncated = world.remote.get(remotePath)!.bytes.slice();
      const marker = readSharedSyncState().entries[bookItemKey];
      expect(marker?.localAuthoritativeRemote?.etag).toBe(
        world.remote.get(remotePath)!.etag.split('"').join(''),
      );

      // B reads the pre-marker snapshot, downloads the bad object and writes back a
      // plain entry with a later updatedAt whose remote is that same bad object.
      world.stateGetOverride = staleSnapshot;
      await autoSync(B);
      expect(Array.from(B.fs.get(bookKey)!.bytes)).toEqual(Array.from(truncated));

      // The marker survives B's write-back.
      expect(typeof readSharedSyncState().entries[bookItemKey]?.localAuthoritativeAt).toBe(
        'number',
      );

      // A third device still refuses to download the truncated object.
      const C = makeDevice('C');
      writeShelf(C, [{ ...book, deletedAt: null, updatedAt: 1 } as Book]);
      const from = harnessLogs.length;
      await autoSync(C);
      expect(localHas(C, local.bookFile)).toBe(false);
      expect(lastBookLog(from)?.status).toBe('skipped');
      expect(lastBookLog(from)?.message).toContain('等待标记方修复');
      expect(Array.from(world.remote.get(remotePath)!.bytes)).toEqual(Array.from(truncated));
    });

    // P1-3：连续两次无 ETag 的失败修复（R1→R2）。本次无法识别坏对象时不能把
    // 旧指纹 R1 当新证据，否则下一轮探测到 R2 ≠ R1 会误判「别人已改写」并放弃标记，
    // 各设备随后下载 R2。
    it('P1-3: a failed repair without ETag/probe does not reuse the stale bad fingerprint', async () => {
      importBook(A, book);
      await autoSync(A);
      const bookKey = libKey(local.bookFile);
      const originalBytes = A.fs.get(bookKey)!.bytes.slice();
      const remotePath = remoteBookPath();

      // Round 1: truncated upload with a normal PUT ETag → marker records R1.
      world.remote.delete(remotePath);
      world.truncatePutBy.set(remotePath, 7);
      await autoSync(A);
      const r1 = readLocalSyncState(A)?.entries[bookItemKey]?.localAuthoritativeRemote;
      expect(typeof r1?.etag).toBe('string');

      // Round 2: the repair PUT gets no ETag and the post-upload PROPFIND fails, so
      // R2 cannot be identified this round.
      const callsBefore = world.propfindCalls.get(remotePath) ?? 0;
      world.propfindFailFromCall.set(remotePath, callsBefore + 2);
      world.omitPutEtag = true;
      world.truncatePutBy.set(remotePath, 11);
      await autoSync(A);
      world.propfindFailFromCall.clear();
      world.omitPutEtag = false;

      const entryAfterR2 = readLocalSyncState(A)?.entries[bookItemKey];
      expect(typeof entryAfterR2?.localAuthoritativeAt).toBe('number');
      // Neither the stale R1 nor the pre-upload baseline is offered as evidence.
      expect(entryAfterR2?.localAuthoritativeRemote).toBeUndefined();
      expect(entryAfterR2?.remote).toBeUndefined();
      const r2 = world.remote.get(remotePath)!.bytes.slice();
      expect(r2.byteLength).toBe(originalBytes.byteLength - 11);

      // Round 3 (upload still broken): the marker must survive — without the fix
      // R2 ≠ R1 abandons it and A downloads the truncated object.
      world.truncatePutBy.set(remotePath, 5);
      const from = harnessLogs.length;
      await autoSync(A);
      expect(
        harnessLogs.slice(from).filter((l) => l.path === bookItemKey && l.direction === 'download'),
      ).toHaveLength(0);
      expect(Array.from(A.fs.get(bookKey)!.bytes)).toEqual(Array.from(originalBytes));
      expect(typeof readLocalSyncState(A)?.entries[bookItemKey]?.localAuthoritativeAt).toBe(
        'number',
      );

      // Repairs work again → the marker is cleared only by a verified upload.
      world.truncatePutBy.clear();
      await autoSync(A);
      expect(Array.from(world.remote.get(remotePath)!.bytes)).toEqual(Array.from(originalBytes));
      expect(readLocalSyncState(A)?.entries[bookItemKey]?.localAuthoritativeAt).toBeUndefined();
    });

    // P1-4：带 marker 的显式删书不能被永久拦截。非标记方（基线 remote 与坏远端
    // 不同）本来 localDeletion=false，必须由删除意图优先清掉 marker 并删远端。
    it('P1-4: an explicit shelf deletion wins over the marker', async () => {
      await bothHoldBook();
      const remotePath = remoteBookPath();

      // Marker from a truncated upload of A's unchanged content.
      world.remote.delete(remotePath);
      world.truncatePutBy.set(remotePath, 7);
      await autoSync(A);
      expect(typeof readSharedSyncState().entries[bookItemKey]?.localAuthoritativeAt).toBe(
        'number',
      );
      expect(remoteHas(remote.bookFile)).toBe(true);

      // The user deletes the book on B (not the marker owner; B's baseline remote
      // is the old good object, so the normal localDeletion rule does not apply).
      deleteBook(B, book);
      await autoSync(B);

      expect(remoteHas(remote.bookFile)).toBe(false);
      expect(readSharedSyncState().entries[bookItemKey]?.localAuthoritativeAt).toBeUndefined();
      expect(readLocalSyncState(B)?.entries[bookItemKey]?.localAuthoritativeAt).toBeUndefined();
      const sharedTombstone = readSharedSyncState().entries[bookItemKey];
      expect(sharedTombstone?.deletedAt).toBeTruthy();
      expect(sharedTombstone?.observed).toBe(true);

      // The tombstone cleans up A's copy too (same content, observed fingerprint).
      await autoSync(A);
      expect(localHas(A, local.bookFile)).toBe(false);
    });

    // P2：修复上传后 PROPFIND 拿不到 contentLength 时必须 fail-closed：保留 marker，
    // 不能当成校验通过（普通上传仍保持「文件存在即成功」的兼容语义）。
    it('P2: a repair upload without a remote content length is not treated as verified', async () => {
      importBook(A, book);
      await autoSync(A);
      const bookKey = libKey(local.bookFile);
      const originalBytes = A.fs.get(bookKey)!.bytes.slice();
      const remotePath = remoteBookPath();

      world.remote.delete(remotePath);
      world.truncatePutBy.set(remotePath, 7);
      await autoSync(A);
      expect(typeof readLocalSyncState(A)?.entries[bookItemKey]?.localAuthoritativeAt).toBe(
        'number',
      );

      // The server stops reporting getcontentlength: the repair cannot be verified.
      world.sizeOmitPaths.add(remotePath);
      const from = harnessLogs.length;
      await autoSync(A);
      expect(lastBookLog(from)?.status).toBe('failed');
      expect(lastBookLog(from)?.message).toContain('未返回大小');
      expect(typeof readLocalSyncState(A)?.entries[bookItemKey]?.localAuthoritativeAt).toBe(
        'number',
      );
      expect(Array.from(A.fs.get(bookKey)!.bytes)).toEqual(Array.from(originalBytes));

      // Sizes are reported again: the repair verifies and clears the marker.
      world.sizeOmitPaths.delete(remotePath);
      await autoSync(A);
      expect(Array.from(world.remote.get(remotePath)!.bytes)).toEqual(Array.from(originalBytes));
      expect(readLocalSyncState(A)?.entries[bookItemKey]?.localAuthoritativeAt).toBeUndefined();
    });

    // P2：放弃 marker 后只剩 {updatedAt} 的空条目直接删 key（本地 + 发布视图），
    // 不能留下一个时间更晚的空条目参与后续合并。
    it('P2: abandoning a marker-only entry removes the key everywhere', async () => {
      importBook(A, book);
      await autoSync(A);
      const remotePath = remoteBookPath();
      const originalBytes = world.remote.get(remotePath)!.bytes.slice();

      world.remote.delete(remotePath);
      world.truncatePutBy.set(remotePath, 7);
      await autoSync(A);
      expect(typeof readSharedSyncState().entries[bookItemKey]?.localAuthoritativeAt).toBe(
        'number',
      );

      // Someone repairs the remote (new ETag/content) while C only knows the book
      // from the shelf: C inherits the marker but has no baseline of its own.
      world.remote.set(remotePath, {
        bytes: originalBytes.slice(),
        etag: '"external-repair"',
        lastModified: new Date().toUTCString(),
      });
      const C = makeDevice('C');
      writeShelf(C, [{ ...book, deletedAt: null, updatedAt: 1 } as Book]);
      // Keep C's download failing so the round ends right after the abandonment.
      world.failGetPaths.add(remotePath);
      await autoSync(C);

      expect(readLocalSyncState(C)?.entries[bookItemKey]).toBeUndefined();
      expect(readSharedSyncState().entries[bookItemKey]?.localAuthoritativeAt).toBeUndefined();
      expect(localHas(C, local.bookFile)).toBe(false);
    });
  });

  // P1-5：发布视图必须保留其他设备的条目；P1-6：状态读不到时 fail-closed 禁止下载覆盖。
  describe('shared state publication and state-read failure', () => {
    // 探针 G6：本设备只同步一本书时，共享状态里其他设备的条目不得被删掉。
    it("probe G6: syncing one book keeps other devices' shared entries", async () => {
      // A owns book one; B owns book two and only ever published it.
      importBook(A, book);
      await autoSync(A);
      importBook(B, otherBook, 'other-epub');
      await autoSync(B);

      const otherRemote = getRemoteBookPaths(otherBook);
      const otherKeys = [
        'Books/' + getLocalBookPaths(otherBook).bookFile,
        'Books/' + getLocalBookPaths(otherBook).coverFile,
        'Books/' + getLocalBookPaths(otherBook).configFile,
      ];
      const beforeState = readSharedSyncState();
      for (const key of otherKeys) {
        expect(beforeState.entries[key]?.remote).toBeTruthy();
      }

      // A syncs only its own book (single-book manual sync), which never touches
      // B's entries: the published state must keep them.
      importBook(A, book, 'epub-bytes-v2-a-longer-payload');
      const aEntry = shelfEntry(A, book.hash)!;
      const from = harnessLogs.length;
      await manualSync(A, [aEntry], 'upload');
      expect(
        harnessLogs
          .slice(from)
          .filter(
            (l) =>
              l.path === 'Books/' + getLocalBookPaths(book).bookFile && l.direction === 'upload',
          )
          .pop()?.status,
      ).toBe('completed');

      const afterState = readSharedSyncState();
      for (const key of otherKeys) {
        expect(afterState.entries[key]?.remote).toBeTruthy();
      }
      expect(remoteHas(otherRemote.bookFile)).toBe(true);

      // 发布视图也消除了「每轮重写」：没有变化的一轮不写共享状态（旧实现把
      // buildDevice 的缩小视图写回，stateDirty 恒真、每轮都重写并删掉他人条目）。
      const settleOpts = {
        ...baseOpts,
        remoteProbeIntervalMs: 30 * 60 * 1000,
        books: [shelfEntry(A, book.hash)!],
        includeLibrary: false,
      };
      await syncWebDavSelection(A.app, profile, settleOpts, callbacks);
      const putsBefore = world.statePuts;
      await syncWebDavSelection(A.app, profile, settleOpts, callbacks);
      expect(world.statePuts).toBe(putsBefore);
      const settledState = readSharedSyncState();
      for (const key of otherKeys) {
        expect(settledState.entries[key]?.remote).toBeTruthy();
      }

      // B's next sync still converges on its own book (nothing was dropped).
      await autoSync(B);
      expect(localHas(B, getLocalBookPaths(otherBook).bookFile)).toBe(true);
    });

    // 探针 GU：远端共享状态读失败（5xx）时，本轮对标记/基准一无所知，
    // 禁止任何下载覆盖本地（上传仍可用）；状态恢复后自动继续。
    it('probe GU: an unreadable shared state forbids download overwrites', async () => {
      await bothHoldBook();
      const bookKey = libKey(local.bookFile);
      const bBytes = B.fs.get(bookKey)!.bytes.slice();

      // A publishes a new version to the remote.
      importBook(A, book, 'epub-bytes-v2-a-longer-payload');
      await autoSync(A);
      const v2Bytes = world.remote.get(world.normRemote(remote.bookFile))!.bytes.slice();
      expect(Array.from(v2Bytes)).not.toEqual(Array.from(bBytes));

      // B cannot read the shared state: the remote object could be anything (e.g.
      // the truncated object of a marker this device cannot see), so no download.
      world.failGetPaths.add(sharedStatePath());
      const from = harnessLogs.length;
      await autoSync(B);

      expect(
        harnessLogs
          .slice(from)
          .filter(
            (l) =>
              l.path === 'Books/' + local.bookFile &&
              l.direction === 'download' &&
              l.status === 'completed',
          ),
      ).toHaveLength(0);
      const bookLog = harnessLogs
        .slice(from)
        .filter((l) => l.path === 'Books/' + local.bookFile)
        .pop();
      expect(bookLog?.status).toBe('skipped');
      expect(bookLog?.message).toContain('读取远端同步状态失败');
      expect(Array.from(B.fs.get(bookKey)!.bytes)).toEqual(Array.from(bBytes));
      // The failure is reported for the state file itself.
      expect(
        harnessLogs.some((l) => l.status === 'failed' && l.path === getRemoteSyncStatePath()),
      ).toBe(true);

      // State readable again: the next round resumes normally and downloads v2.
      world.failGetPaths.clear();
      const resume = harnessLogs.length;
      await autoSync(B);
      expect(
        harnessLogs
          .slice(resume)
          .filter((l) => l.path === 'Books/' + local.bookFile && l.direction === 'download')
          .pop()?.status,
      ).toBe('completed');
      expect(Array.from(B.fs.get(bookKey)!.bytes)).toEqual(Array.from(v2Bytes));
    });

    // 新语义：stateUnknown 时手动冲突解决在入口整体 fail-closed——任何传输之前拒绝。
    it('resolve fails closed before any transfer when the shared state is unreadable', async () => {
      await bothHoldBook();
      const bookKey = libKey(local.bookFile);
      const bookItemKey = 'Books/' + local.bookFile;
      const remotePath = world.normRemote(remote.bookFile);
      const bBytes = B.fs.get(bookKey)!.bytes.slice();
      const remoteEtagBefore = world.remote.get(remotePath)!.etag;
      const probesBefore = world.propfindCalls.get(remotePath) ?? 0;

      world.failGetPaths.add(sharedStatePath());
      const results = await resolveWebDavConflicts(B.app, profile, [
        { path: bookItemKey, keep: 'local' },
        { path: bookItemKey, keep: 'remote' },
      ]);

      expect(results).toHaveLength(2);
      expect(results.every((r) => !r.ok)).toBe(true);
      expect(results.every((r) => (r.message ?? '').includes('读取远端同步状态失败'))).toBe(true);
      // Not even a PROPFIND: the rejection happens before any transfer step.
      expect(world.propfindCalls.get(remotePath) ?? 0).toBe(probesBefore);
      expect(world.remote.get(remotePath)!.etag).toBe(remoteEtagBefore);
      expect(Array.from(B.fs.get(bookKey)!.bytes)).toEqual(Array.from(bBytes));
    });

    // P2：removedKeys 在写侧重读合并（含 412 重试）后必须再次删除，否则远端残留的
    // 旧墓碑会把刚复活的条目又加回来。
    it('a revived entry removed this round is not resurrected by the write-side re-read merge', async () => {
      await bothHoldBook();
      const bookItemKey = 'Books/' + local.bookFile;
      const bookRemotePath = world.normRemote(remote.bookFile);
      const stateKey = world.normRemote(getRemoteSyncStatePath());

      deleteBook(B, book);
      await autoSync(B);
      expect(readSharedSyncState().entries[bookItemKey]?.deletedAt).toBeTruthy();
      const tombstoneSnapshot = snapshotSharedState();

      // Re-import on A (new content) → revival is detected, but this round's book
      // upload fails, so the state has no live entry for it: removedKeys is the only
      // thing keeping the old tombstone out of the published state.
      await sleep();
      importBook(A, book, 'epub-bytes-v2-revived');
      world.failPutPaths.add(bookRemotePath);

      // Force the write-side re-read merge and the 412 retry: change the shared
      // state's ETag, then put the tombstone snapshot back right before the state PUT.
      const currentState = world.remote.get(stateKey)!;
      world.remote.set(stateKey, { ...currentState, etag: '"forced-etag-before-revival"' });
      let injected = false;
      world.beforePut = (path) => {
        if (injected || !world.isStatePath(path)) return;
        injected = true;
        restoreSharedState(tombstoneSnapshot);
      };

      await autoSync(A);
      world.beforePut = null;
      world.failPutPaths.clear();

      expect(injected).toBe(true);
      // The revived book has no live entry yet (its upload failed), but the old
      // tombstone must not come back through the merge.
      expect(readSharedSyncState().entries[bookItemKey]?.deletedAt).toBeUndefined();
      expect(localHas(A, local.bookFile)).toBe(true);
      // The other files of the revived book were uploaded and stay live.
      expect(readSharedSyncState().entries['Books/' + local.coverFile]?.remote).toBeTruthy();
      expect(readSharedSyncState().entries['Books/' + local.configFile]?.remote).toBeTruthy();
    });

    // P2：共享状态写失败时，成功传输得到的本地基准也必须落盘（与保护信息解耦）。
    it('a failed shared-state write still persists the local baseline of a completed transfer', async () => {
      importBook(A, book);
      world.failPutPaths.add(sharedStatePath());
      await autoSync(A);

      const localSize = A.fs.get(libKey(local.bookFile))!.bytes.byteLength;
      const entry = readLocalSyncState(A)?.entries['Books/' + local.bookFile];
      expect(entry?.local?.size).toBe(localSize);
      expect(entry?.remote).toBeTruthy();
      expect(entry?.localAuthoritativeAt).toBeUndefined();
      // The shared state file was never written.
      expect(readSharedSyncState().entries['Books/' + local.bookFile]).toBeUndefined();
    });
  });

  // 状态合并的纯函数语义（不经过引擎）。
  describe('state merge', () => {
    const stateWith = (entry: WebDavSyncStateEntry): WebDavSyncStateV1 => ({
      version: 1,
      updatedAt: 0,
      entries: { k: entry },
    });

    // P2：同毫秒并列时优先保留带标记的条目，避免标记被无标记的旧条目覆盖。
    it('a same-millisecond merge keeps the untrusted-remote marker in either order', () => {
      const at = 1800000000000;
      const plain: WebDavSyncStateEntry = {
        local: { size: 832 },
        remote: { etag: 'good' },
        updatedAt: at,
      };
      const marked: WebDavSyncStateEntry = {
        local: { size: 832 },
        remote: { etag: 'truncated' },
        localAuthoritativeAt: at - 1000,
        localAuthoritativeLocal: { size: 832 },
        localAuthoritativeRemote: { etag: 'truncated' },
        updatedAt: at,
      };
      for (const [a, b] of [
        [plain, marked],
        [marked, plain],
      ] as const) {
        const merged = mergeWebDavSyncStates(stateWith(a), stateWith(b));
        expect(merged.entries['k']?.localAuthoritativeAt).toBe(at - 1000);
      }
    });

    // 同毫秒并列时墓碑必须优先于 marker：删除记录丢一次就再也不会传播
    // （cover/config 没有 bookDeletedAt 兜底），标记则可由上传方重新发布。
    it('a same-millisecond tombstone outranks the untrusted-remote marker', () => {
      const at = 1800000000000;
      const tombstone: WebDavSyncStateEntry = {
        local: { size: 832 },
        deletedAt: at,
        observed: true,
        updatedAt: at,
      };
      const marked: WebDavSyncStateEntry = {
        local: { size: 832 },
        remote: { etag: 'truncated' },
        localAuthoritativeAt: at - 1000,
        localAuthoritativeLocal: { size: 832 },
        localAuthoritativeRemote: { etag: 'truncated' },
        updatedAt: at,
      };
      for (const [a, b] of [
        [tombstone, marked],
        [marked, tombstone],
      ] as const) {
        const merged = mergeWebDavSyncStates(stateWith(a), stateWith(b));
        expect(merged.entries['k']?.deletedAt).toBe(at);
      }
    });

    // P1-2：普通条目的 remote 就是 marker 记录的坏对象时，即使 updatedAt 更晚也
    // 不能顶掉 marker；远端被修复（remote 变了）时仍按 updatedAt 正常合并。
    it('a later plain entry describing the marked bad remote keeps the marker', () => {
      const at = 1800000000000;
      const marked: WebDavSyncStateEntry = {
        local: { size: 832 },
        remote: { etag: 'truncated' },
        localAuthoritativeAt: at - 1000,
        localAuthoritativeLocal: { size: 832 },
        localAuthoritativeRemote: { etag: 'truncated' },
        updatedAt: at,
      };
      const laterPlain: WebDavSyncStateEntry = {
        local: { size: 832 },
        remote: { etag: 'truncated' },
        updatedAt: at + 5000,
      };
      for (const [a, b] of [
        [marked, laterPlain],
        [laterPlain, marked],
      ] as const) {
        const merged = mergeWebDavSyncStates(stateWith(a), stateWith(b));
        expect(merged.entries['k']?.localAuthoritativeAt).toBe(at - 1000);
        expect(merged.entries['k']?.localAuthoritativeRemote?.etag).toBe('truncated');
      }

      const repaired: WebDavSyncStateEntry = {
        ...laterPlain,
        remote: { etag: 'repaired' },
      };
      const merged = mergeWebDavSyncStates(stateWith(marked), stateWith(repaired));
      expect(merged.entries['k']?.localAuthoritativeAt).toBeUndefined();
      expect(merged.entries['k']?.remote?.etag).toBe('repaired');
    });
  });
});
