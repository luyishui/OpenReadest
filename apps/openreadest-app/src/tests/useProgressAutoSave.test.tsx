import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import { useProgressAutoSave } from '@/app/reader/hooks/useProgressAutoSave';

const mock = vi.hoisted(() => ({
  config: { location: 'a', progressUpdatedAt: 1, updatedAt: 1 },
  progress: { location: 'a' },
  syncing: false,
  save: vi.fn(),
  unsubscribe: vi.fn(),
  listener: undefined as
    | ((state: { isSyncing: boolean }, previous: { isSyncing: boolean }) => void)
    | undefined,
}));

vi.mock('@/context/EnvContext', () => ({ useEnv: () => ({ envConfig: {} }) }));
vi.mock('@/store/bookDataStore', () => ({
  useBookDataStore: () => ({
    getConfig: () => mock.config,
    saveConfig: mock.save,
  }),
}));
vi.mock('@/store/readerStore', () => ({
  useReaderStore: () => ({ getProgress: () => mock.progress }),
}));
vi.mock('@/store/settingsStore', () => ({
  useSettingsStore: { getState: () => ({ settings: {} }) },
}));
vi.mock('@/store/webdavStore', () => ({
  useWebDavStore: {
    getState: () => ({ isSyncing: mock.syncing }),
    subscribe: (
      listener: (state: { isSyncing: boolean }, previous: { isSyncing: boolean }) => void,
    ) => {
      mock.listener = listener;
      return mock.unsubscribe;
    },
  },
}));

beforeEach(() => {
  vi.useFakeTimers();
  mock.config = { location: 'a', progressUpdatedAt: 1, updatedAt: 1 };
  mock.progress = { location: 'a' };
  mock.syncing = false;
  mock.save.mockReset().mockResolvedValue(undefined);
  mock.unsubscribe.mockReset();
  mock.listener = undefined;
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('reader progress auto save', () => {
  it('does not rewrite an unchanged config just because the book was opened', async () => {
    renderHook(() => useProgressAutoSave('book-view'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(mock.save).not.toHaveBeenCalled();
  });

  it('saves a changed progress after the debounce', async () => {
    const { rerender } = renderHook(() => useProgressAutoSave('book-view'));
    mock.config = { location: 'b', progressUpdatedAt: 2, updatedAt: 2 };
    mock.progress = { location: 'b' };
    rerender();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(mock.save).toHaveBeenCalledTimes(1);
  });

  it('defers a save while syncing and runs it when the sync ends', async () => {
    const { rerender } = renderHook(() => useProgressAutoSave('book-view'));
    mock.syncing = true;
    mock.config = { location: 'b', progressUpdatedAt: 2, updatedAt: 2 };
    mock.progress = { location: 'b' };
    rerender();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(mock.save).not.toHaveBeenCalled();
    await act(async () => {
      mock.syncing = false;
      mock.listener?.({ isSyncing: false }, { isSyncing: true });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mock.save).toHaveBeenCalledTimes(1);
  });

  it('does not save again when the progress signature is unchanged', async () => {
    const { rerender } = renderHook(() => useProgressAutoSave('book-view'));
    mock.config = { location: 'b', progressUpdatedAt: 2, updatedAt: 2 };
    mock.progress = { location: 'b' };
    rerender();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(mock.save).toHaveBeenCalledTimes(1);
    mock.progress = { ...mock.progress };
    rerender();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(mock.save).toHaveBeenCalledTimes(1);
  });

  it('does not mark pages turned during a save as saved', async () => {
    const { rerender } = renderHook(() => useProgressAutoSave('book-view'));
    mock.config = { location: 'b', progressUpdatedAt: 2, updatedAt: 2 };
    mock.progress = { location: 'b' };
    mock.save.mockImplementationOnce(async () => {
      // Simulate a page turn while the write is in flight: the store swaps in
      // a new config object with newer progress.
      mock.config = { location: 'c', progressUpdatedAt: 3, updatedAt: 3 };
    });
    rerender();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(mock.save).toHaveBeenCalledTimes(1);
    mock.progress = { location: 'c' };
    rerender();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(mock.save).toHaveBeenCalledTimes(2);
  });

  it('unsubscribes on unmount', () => {
    const { unmount } = renderHook(() => useProgressAutoSave('book-view'));
    unmount();
    expect(mock.unsubscribe).toHaveBeenCalled();
  });
});
