import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import WebDavAutoSyncRunner from '@/app/library/components/WebDavAutoSyncRunner';
import { SYNC_LEASE_KEY } from '@/services/webdav/sync/lease';

const mock = vi.hoisted(() => ({
  config: { location: 'pc-1', progressUpdatedAt: 1, updatedAt: 3, booknotes: [] },
  disk: { location: 'pc-0', progressUpdatedAt: 0, updatedAt: 0, booknotes: [] },
  save: vi.fn(),
  saveBook: vi.fn(),
  sync: vi.fn(),
  goTo: vi.fn(),
  load: vi.fn(),
  syncing: false,
  libraryReady: true,
  readerInited: true,
  lastSuccessAt: null as number | null,
  attemptAt: 0,
  setLastSuccessAt: vi.fn(),
  setConflicts: vi.fn(),
  onLibraryReady: undefined as (() => void) | undefined,
  onReaderReady: undefined as (() => void) | undefined,
}));
vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({
    envConfig: {},
    appService: { loadBookConfig: mock.load, saveBookConfig: mock.saveBook },
  }),
}));
vi.mock('@/hooks/useTranslation', () => ({ useTranslation: () => (text: string) => text }));
vi.mock('@/store/libraryStore', () => ({
  useLibraryStore: {
    getState: () => ({
      library: mock.libraryReady ? [{ hash: 'book' }] : [],
      setLibrary: vi.fn(),
    }),
    subscribe: (
      listener: (state: { library: unknown[] }, previous: { library: unknown[] }) => void,
    ) => {
      mock.onLibraryReady = () => listener({ library: [{ hash: 'book' }] }, { library: [] });
      return vi.fn();
    },
  },
}));
vi.mock('@/store/settingsStore', () => ({
  useSettingsStore: { getState: () => ({ settings: {} }) },
}));
vi.mock('@/services/webdav/sync/engine', () => ({ syncWebDavSelection: mock.sync }));
vi.mock('@/services/webdav/sync/fingerprint', () => ({
  computeLocalFingerprint: async () => ({ md5: 'same' }),
}));
vi.mock('@/utils/event', () => ({ eventDispatcher: { dispatch: vi.fn() } }));
vi.mock('@/store/webdavStore', () => {
  const state = () => ({
    autoSyncEnabled: true,
    autoSyncIntervalMinutes: 5,
    hydrated: true,
    isSyncing: mock.syncing,
    profiles: [{ id: 'profile', serverUrl: 'https://test.invalid', username: 'test' }],
    activeProfileId: 'profile',
    lastSuccessAt: mock.lastSuccessAt,
    lastAutoSyncAttemptAt: mock.attemptAt,
    conflicts: [],
    setSyncing: (value: boolean) => {
      mock.syncing = value;
    },
    setLastAutoSyncAttemptAt: (value: number) => {
      mock.attemptAt = value;
    },
    setProgress: vi.fn(),
    addLog: vi.fn(),
    setLastSuccessAt: mock.setLastSuccessAt,
    setConflicts: mock.setConflicts,
  });
  return {
    useWebDavStore: Object.assign(
      (select: (s: ReturnType<typeof state>) => unknown) => select(state()),
      { getState: state },
    ),
  };
});
vi.mock('@/store/bookDataStore', () => ({
  useBookDataStore: {
    getState: () => ({
      getConfig: () => mock.config,
      saveConfig: mock.save,
      getBookData: () => ({ id: 'book', book: { hash: 'book' } }),
      setConfig: (_key: string, config: typeof mock.config) => {
        mock.config = config;
      },
    }),
  },
}));
vi.mock('@/store/readerStore', () => ({
  useReaderStore: {
    getState: () => ({
      viewStates: mock.readerInited
        ? { 'book-view': { key: 'book-view', isPrimary: true, inited: true } }
        : {},
      getViewState: () => ({ inited: mock.readerInited }),
      applySyncedProgress: (_id: string, location: string) => mock.goTo(location),
    }),
    subscribe: (
      listener: (
        state: { viewStates: Record<string, { isPrimary: boolean; inited: boolean }> },
        previous: { viewStates: Record<string, { inited: boolean }> },
      ) => void,
    ) => {
      mock.onReaderReady = () =>
        listener(
          { viewStates: { 'book-view': { isPrimary: true, inited: true } } },
          { viewStates: {} },
        );
      return vi.fn();
    },
  },
}));

beforeEach(() => {
  vi.useFakeTimers();
  window.localStorage.clear();
  mock.config = { location: 'pc-1', progressUpdatedAt: 1, updatedAt: 3, booknotes: [] };
  mock.disk = { location: 'pc-0', progressUpdatedAt: 0, updatedAt: 0, booknotes: [] };
  mock.syncing = false;
  mock.libraryReady = true;
  mock.readerInited = true;
  mock.lastSuccessAt = null;
  mock.attemptAt = 0;
  mock.save.mockReset().mockResolvedValue(undefined);
  mock.saveBook.mockReset().mockResolvedValue(undefined);
  mock.load.mockReset().mockImplementation(async () => mock.disk);
  mock.goTo.mockReset().mockResolvedValue(undefined);
  mock.setLastSuccessAt.mockReset();
  mock.setConflicts.mockReset();
  mock.sync.mockReset().mockImplementation(async () => {
    mock.disk = { location: 'phone-3', progressUpdatedAt: 2, updatedAt: 2, booknotes: [] };
    return { conflicts: [], failures: [] };
  });
});
afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('WebDAV while reading', () => {
  it('retries a device switch requested while the previous network sync is in flight', async () => {
    let finishSync!: () => void;
    mock.sync.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishSync = () => resolve({ conflicts: [], failures: [] });
        }),
    );
    render(<WebDavAutoSyncRunner />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mock.syncing).toBe(true);
    mock.config = { ...mock.config, location: 'pc-new', progressUpdatedAt: 4, updatedAt: 4 };
    await act(async () => {
      window.dispatchEvent(new Event('blur'));
      await vi.advanceTimersByTimeAsync(300);
    });
    await act(async () => {
      finishSync();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mock.sync).toHaveBeenCalledTimes(2);
    expect(mock.config.location).toBe('pc-new');
  });

  it('flushes progress and pushes a light sync when leaving after a new page turn', async () => {
    render(<WebDavAutoSyncRunner />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mock.sync).toHaveBeenCalledTimes(1);
    mock.config = { ...mock.config, location: 'pc-2', progressUpdatedAt: 3, updatedAt: 3 };
    await act(async () => {
      window.dispatchEvent(new Event('blur'));
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(mock.save).toHaveBeenCalled();
    expect(mock.sync).toHaveBeenCalledTimes(2);
  });

  it('skips the startup full sync inside the event cooldown', async () => {
    mock.lastSuccessAt = Date.now();
    render(<WebDavAutoSyncRunner />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mock.sync).not.toHaveBeenCalled();
  });

  it('checks the other device on startup after the cooldown', async () => {
    mock.lastSuccessAt = Date.now() - 21_000;
    render(<WebDavAutoSyncRunner />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mock.sync).toHaveBeenCalledTimes(1);
  });

  it('starts syncing when the library finishes loading after the first tick', async () => {
    mock.libraryReady = false;
    render(<WebDavAutoSyncRunner />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mock.sync).not.toHaveBeenCalled();
    mock.libraryReady = true;
    await act(async () => {
      mock.onLibraryReady?.();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mock.sync).toHaveBeenCalledTimes(1);
  });

  it('pulls progress when a reader opens without waiting for the periodic timer', async () => {
    render(<WebDavAutoSyncRunner />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mock.sync).toHaveBeenCalledTimes(1);
    await act(async () => {
      mock.onReaderReady?.();
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(mock.sync).toHaveBeenCalledTimes(2);
  });

  it('flushes progress, adopts the newer phone position and syncs again on focus', async () => {
    render(<WebDavAutoSyncRunner />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mock.save.mock.invocationCallOrder[0]).toBeLessThan(
      mock.sync.mock.invocationCallOrder[0]!,
    );
    expect(mock.config.location).toBe('phone-3');
    expect(mock.goTo).toHaveBeenCalledWith('phone-3');
    // Let the startup sync's cooldown expire before the focus event.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(21_000);
      window.dispatchEvent(new Event('focus'));
      await vi.advanceTimersByTimeAsync(800);
    });
    expect(mock.sync).toHaveBeenCalledTimes(2);
  });

  it('keeps a position changed locally while the network sync was running', async () => {
    mock.sync.mockImplementation(async () => {
      mock.config = { ...mock.config, location: 'pc-new', progressUpdatedAt: 4, updatedAt: 4 };
      return { conflicts: [], failures: [] };
    });
    render(<WebDavAutoSyncRunner />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mock.config.location).toBe('pc-new');
    expect(mock.goTo).not.toHaveBeenCalled();
    expect(mock.saveBook).toHaveBeenCalledWith(
      expect.objectContaining({ hash: 'book' }),
      expect.objectContaining({ location: 'pc-new' }),
      expect.anything(),
    );
  });

  it('does not rewrite a book config when its progress and contents are unchanged', async () => {
    mock.disk = { ...mock.config };
    mock.sync.mockResolvedValue({ conflicts: [], failures: [] });
    render(<WebDavAutoSyncRunner />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mock.sync).toHaveBeenCalledOnce();
    expect(mock.save).not.toHaveBeenCalled();
    expect(mock.saveBook).not.toHaveBeenCalled();
  });

  it('does not sync when another window holds the lease', async () => {
    window.localStorage.setItem(
      SYNC_LEASE_KEY,
      JSON.stringify({ owner: 'other-window', expiresAt: Date.now() + 60_000 }),
    );
    render(<WebDavAutoSyncRunner />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mock.sync).not.toHaveBeenCalled();
  });

  it('does not record success or clear conflicts when the lease is lost mid-sync', async () => {
    mock.sync.mockImplementation(async () => {
      window.localStorage.removeItem(SYNC_LEASE_KEY);
      return { conflicts: [], failures: [] };
    });
    render(<WebDavAutoSyncRunner />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mock.sync).toHaveBeenCalledOnce();
    expect(mock.setLastSuccessAt).not.toHaveBeenCalled();
    expect(mock.setConflicts).not.toHaveBeenCalled();
  });

  it('does not turn a reader-window library load into a full sync', async () => {
    vi.stubGlobal('location', { pathname: '/reader/book' });
    mock.readerInited = false;
    mock.libraryReady = false;
    render(<WebDavAutoSyncRunner />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mock.sync).not.toHaveBeenCalled();
    mock.libraryReady = true;
    await act(async () => {
      mock.onLibraryReady?.();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mock.sync).not.toHaveBeenCalled();
  });

  it('still records success when applying a synced position throws', async () => {
    mock.goTo.mockRejectedValue(new Error('bad cfi'));
    render(<WebDavAutoSyncRunner />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mock.sync).toHaveBeenCalledOnce();
    expect(mock.setLastSuccessAt).toHaveBeenCalled();
  });

  it('does not write the config when only the remote progress is newer', async () => {
    mock.config = { location: 'pc-1', progressUpdatedAt: 1, updatedAt: 2, booknotes: [] };
    mock.disk = { location: 'phone-3', progressUpdatedAt: 2, updatedAt: 2, booknotes: [] };
    mock.sync.mockResolvedValue({ conflicts: [], failures: [] });
    render(<WebDavAutoSyncRunner />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mock.config.location).toBe('phone-3');
    expect(mock.save).not.toHaveBeenCalled();
    expect(mock.saveBook).not.toHaveBeenCalled();
  });

  it('pushes a page turn made during sync on the next leave', async () => {
    mock.sync.mockImplementation(async () => {
      mock.config = { location: 'pc-2', progressUpdatedAt: 3, updatedAt: 3, booknotes: [] };
      mock.disk = { location: 'phone-3', progressUpdatedAt: 2, updatedAt: 2, booknotes: [] };
      return { conflicts: [], failures: [] };
    });
    render(<WebDavAutoSyncRunner />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mock.sync).toHaveBeenCalledTimes(1);
    expect(mock.saveBook).toHaveBeenCalledWith(
      expect.objectContaining({ hash: 'book' }),
      expect.objectContaining({ location: 'pc-2' }),
      expect.anything(),
    );
    await act(async () => {
      window.dispatchEvent(new Event('blur'));
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(mock.sync).toHaveBeenCalledTimes(2);
  });
});
