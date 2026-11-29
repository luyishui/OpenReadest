'use client';

import { useEffect, useRef } from 'react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { useEnv } from '@/context/EnvContext';
import { useTranslation } from '@/hooks/useTranslation';
import { useLibraryStore } from '@/store/libraryStore';
import { useWebDavStore } from '@/store/webdavStore';
import { syncWebDavSelection } from '@/services/webdav/sync/engine';
import { computeLocalFingerprint } from '@/services/webdav/sync/fingerprint';
import { mergeWebDavConflictLists } from '@/services/webdav/sync/conflicts';
import { getLocalLibraryPath } from '@/services/webdav/sync/paths';
import { useSettingsStore } from '@/store/settingsStore';
import { isReadingStatsEnabled } from '@/services/statistics/remainingTime';
import { eventDispatcher } from '@/utils/event';
import { useBookDataStore } from '@/store/bookDataStore';
import { useReaderStore } from '@/store/readerStore';
import { mergeWebDavJsonContent, stableStringify } from '@/services/webdav/sync/contentMerge';
import type { BookConfig } from '@/types/book';
import { isTauriAppPlatform } from '@/services/environment';
import {
  acquireSyncLease,
  holdsSyncLease,
  releaseSyncLease,
  renewSyncLease,
  SYNC_LEASE_KEY,
  type SyncLeaseStorage,
} from '@/services/webdav/sync/lease';
import {
  EVENT_DEBOUNCE_MS,
  LEAVE_SYNC_MIN_INTERVAL_MS,
  READER_READY_MIN_INTERVAL_MS,
  buildLightSyncOptions,
  canRunAtInterval,
  hasUnsyncedProgress,
  isLocalProgressNewer,
  shouldRunEventSync,
} from '@/services/webdav/sync/autoSyncPolicy';

const LEASE_HEARTBEAT_MS = 30_000;

type TickOptions = {
  light?: boolean;
};

const shouldRun = () => {
  if (typeof navigator === 'undefined') return false;
  return navigator.onLine;
};

const createOwner = () => {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `sync-${Date.now()}-${Math.random().toString(36).slice(2)}`;
};

const isReaderWindow = () => {
  try {
    if (isTauriAppPlatform()) return getCurrentWindow().label.startsWith('reader');
  } catch {
    // Fall through to the web check when the Tauri API is unavailable.
  }
  return typeof location !== 'undefined' && location.pathname.startsWith('/reader');
};

/**
 * Merge two queued ticks without silently downgrading a full sync to a light
 * one: any full request wins.
 */
const mergeTickOptions = (a: TickOptions | null, b: TickOptions = {}): TickOptions => ({
  light: a ? Boolean(a.light && b.light) : Boolean(b.light),
});

const WebDavAutoSyncRunner = () => {
  const { appService, envConfig } = useEnv();
  const _ = useTranslation();
  const autoSyncEnabled = useWebDavStore((s) => s.autoSyncEnabled);
  const autoSyncIntervalMinutes = useWebDavStore((s) => s.autoSyncIntervalMinutes);
  const ownerRef = useRef<string>('');

  useEffect(() => {
    // hydrate persisted profiles/settings so auto sync works without
    // opening the WebDAV window first
    if (!useWebDavStore.getState().hydrated) {
      useWebDavStore.getState().restore({});
    }
  }, []);

  useEffect(() => {
    if (!autoSyncEnabled) return;
    if (!appService) return;

    const owner = ownerRef.current || (ownerRef.current = createOwner());
    const storage: SyncLeaseStorage | null =
      typeof window !== 'undefined' ? window.localStorage : null;
    // Drop only a clearly unparsable leftover lease. A valid foreign lease is
    // left alone; a live owner renews it, an expired one is taken over by
    // acquireSyncLease.
    if (storage) {
      try {
        const raw = storage.getItem(SYNC_LEASE_KEY);
        if (raw && !raw.includes('"owner"')) storage.removeItem(SYNC_LEASE_KEY);
      } catch {
        // localStorage can throw in privacy modes; the runner still works
        // single-window without the lease.
      }
    }

    let disposed = false;
    let pendingTick: TickOptions | null = null;
    let intervalHandle: ReturnType<typeof setInterval> | null = null;
    let leaveTimer: ReturnType<typeof setTimeout> | null = null;
    let resumeTimer: ReturnType<typeof setTimeout> | null = null;
    let readerReadyTimer: ReturnType<typeof setTimeout> | null = null;
    let lastSyncedProgressAt = 0;
    let lastLeaveSyncAt = 0;
    let lastReaderReadySyncAt = 0;
    let lastEventAttemptAt = 0;

    // Event cooldown must account for startup/periodic full syncs too; those
    // only update the shared store timestamp, not this component's local one.
    const eventCooldownAllows = (now: number) => {
      const store = useWebDavStore.getState();
      return shouldRunEventSync(
        Math.max(lastEventAttemptAt, store.lastAutoSyncAttemptAt ?? 0),
        store.lastSuccessAt,
        now,
      );
    };

    const openPrimaryViews = () =>
      Object.values(useReaderStore.getState().viewStates).filter(
        (state) => state.isPrimary && state.inited,
      );

    const openBooks = () => {
      const seen = new Set<string>();
      const books = [];
      for (const state of openPrimaryViews()) {
        const data = useBookDataStore.getState().getBookData(state.key);
        if (!data?.book || seen.has(data.book.hash)) continue;
        seen.add(data.book.hash);
        books.push(data.book);
      }
      return books;
    };

    const maxOpenProgressAt = () =>
      openPrimaryViews().reduce((max, state) => {
        const config = useBookDataStore.getState().getConfig(state.key);
        return Math.max(max, config?.progressUpdatedAt ?? config?.updatedAt ?? 0);
      }, 0);

    const flushOpenBooks = async (): Promise<number> => {
      let flushed = 0;
      const settings = useSettingsStore.getState().settings;
      for (const state of openPrimaryViews()) {
        if (disposed) break;
        const data = useBookDataStore.getState().getBookData(state.key);
        const config = useBookDataStore.getState().getConfig(state.key);
        if (!data?.book || !config?.location) continue;
        try {
          const disk = await appService.loadBookConfig(data.book, settings);
          if (!isLocalProgressNewer(config, disk)) continue;
          await useBookDataStore.getState().saveConfig(envConfig, state.key, config, settings);
          flushed += 1;
        } catch {
          // A single unreadable book must not stop the remaining flush.
        }
      }
      return flushed;
    };

    const adoptSyncedConfigs = async (): Promise<number> => {
      const settings = useSettingsStore.getState().settings;
      let syncedProgressAt = 0;
      for (const state of openPrimaryViews()) {
        if (disposed) return syncedProgressAt;
        const data = useBookDataStore.getState().getBookData(state.key);
        if (!data?.book) continue;
        try {
          // Read disk first, then snapshot memory: a page turn during the
          // await must not be overwritten by an older in-memory clone.
          const disk = await appService.loadBookConfig(data.book, settings);
          const rawLatest = useBookDataStore.getState().getConfig(state.key);
          if (!rawLatest || !useReaderStore.getState().getViewState(state.key)?.inited) continue;
          const latest = JSON.parse(JSON.stringify(rawLatest)) as BookConfig;

          const result = mergeWebDavJsonContent(
            'book/config.json',
            JSON.stringify(latest),
            JSON.stringify(disk),
          );
          const merged =
            (result?.value as BookConfig | undefined) ??
            (isLocalProgressNewer(disk, latest) ? disk : latest);

          const latestV = latest.progressUpdatedAt ?? latest.updatedAt ?? 0;
          const diskV = disk.progressUpdatedAt ?? disk.updatedAt ?? 0;
          syncedProgressAt = Math.max(syncedProgressAt, diskV);
          const mergedDiffersFromDisk = result
            ? result.text !== stableStringify(disk)
            : stableStringify(merged) !== stableStringify(disk);

          const current = useBookDataStore.getState().getConfig(state.key);
          if (!current) continue;
          // setConfig uses Object.assign and cannot delete keys. Remove the
          // synced progress fields first so a dropped xpointer does not linger.
          for (const field of ['location', 'progress', 'xpointer', 'progressUpdatedAt'] as const) {
            delete (current as unknown as Record<string, unknown>)[field];
          }
          useBookDataStore.getState().setConfig(state.key, merged);

          if (merged.location && merged.location !== latest.location) {
            try {
              await useReaderStore.getState().applySyncedProgress(data.id, merged.location);
            } catch {
              // A closed view or a bad CFI must not abort the whole round.
            }
          }

          if (latestV > diskV || mergedDiffersFromDisk) {
            await appService.saveBookConfig(data.book, merged, settings);
          }
        } catch {
          // Per-book isolation: one broken config must not skip the rest,
          // including lastSuccessAt bookkeeping.
        }
      }
      return syncedProgressAt;
    };

    const runSync = async (opts: TickOptions) => {
      const light = Boolean(opts.light);
      const store = useWebDavStore.getState();
      const profile =
        store.profiles.find((p) => p.id === store.activeProfileId) ?? store.profiles[0];
      if (!profile?.serverUrl || !profile?.username) return;

      const books = light ? openBooks() : useLibraryStore.getState().library;
      if (books.length === 0) return;

      let libraryFingerprintBefore: string | undefined;
      if (!light) {
        try {
          libraryFingerprintBefore = (
            await computeLocalFingerprint(appService, getLocalLibraryPath(), 'Books')
          )?.md5;
        } catch {
          libraryFingerprintBefore = undefined;
        }
      }

      store.setLastAutoSyncAttemptAt(Date.now());
      // Re-check after the await above and set the flag with no intervening
      // await, otherwise a manual sync can start in the gap.
      if (useWebDavStore.getState().isSyncing) {
        pendingTick = mergeTickOptions(pendingTick, opts);
        return;
      }
      useWebDavStore.getState().setSyncing(true);
      let cancelled = false;
      try {
        await flushOpenBooks();

        const { failures, conflicts } = await syncWebDavSelection(
          appService,
          profile,
          light
            ? { books, ...buildLightSyncOptions() }
            : {
                books,
                includeLibrary: true,
                includeStatistics: isReadingStatsEnabled(useSettingsStore.getState().settings),
                includeWordNotes: true,
              },
          {
            onProgress: (p) => useWebDavStore.getState().setProgress(p),
            onLog: (l) => useWebDavStore.getState().addLog(l),
          },
          {
            shouldCancel: () => {
              if (disposed || !holdsSyncLease(storage, owner)) {
                cancelled = true;
                return true;
              }
              return false;
            },
          },
        );
        // a cancelled run (unmount, effect re-run, or lost lease) is partial,
        // not a success
        if (disposed || cancelled || !holdsSyncLease(storage, owner)) return;

        const syncedThrough = await adoptSyncedConfigs();

        if (conflicts.length > 0) {
          // manual 冲突策略下冲突项不会自动解决：不记成功（下次仍会尝试），
          // 冲突列表并入 store 供同步窗口处理（Part 4.4），不再静默跳过。
          useWebDavStore
            .getState()
            .setConflicts(mergeWebDavConflictLists(useWebDavStore.getState().conflicts, conflicts));
          eventDispatcher.dispatch('toast', {
            message: _('WebDAV 同步检测到 {{count}} 个冲突，请在同步窗口中处理', {
              count: conflicts.length,
            }),
            type: 'warning',
          });
        }
        if (failures.length > 0) {
          eventDispatcher.dispatch('toast', { message: _('WebDAV 自动同步失败'), type: 'warning' });
        }
        if (conflicts.length === 0 && failures.length === 0) {
          // Only a fully successful round marks the current progress as
          // synced; otherwise a leave/focus event retries the upload.
          lastSyncedProgressAt = syncedThrough;
          // Only a full round scans every profile item, so only it may clear
          // resolved conflicts; a light round must not erase other books'
          // conflicts it never looked at.
          if (!light) {
            useWebDavStore.getState().setLastSuccessAt(Date.now());
            useWebDavStore
              .getState()
              .setConflicts(
                useWebDavStore.getState().conflicts.filter((c) => c.profileId !== profile.id),
              );
          }
        }

        if (!light) {
          // 同步可能改写本地 library.json（合并或下载远端墓碑）：即使本轮存在
          // 失败/冲突，只要本地索引实际变化，也要重载书架，否则墓碑已落盘而
          // 书架仍是旧数据（review 跟进项：陈旧书架）。
          let libraryFingerprintAfter: string | undefined;
          try {
            libraryFingerprintAfter = (
              await computeLocalFingerprint(appService, getLocalLibraryPath(), 'Books')
            )?.md5;
          } catch {
            libraryFingerprintAfter = undefined;
          }
          if (libraryFingerprintBefore !== libraryFingerprintAfter) {
            const refreshed = await appService.loadLibraryBooks();
            useLibraryStore.getState().setLibrary(refreshed);
          }
        }
      } catch {
        if (!disposed) {
          eventDispatcher.dispatch('toast', {
            message: _('WebDAV 自动同步失败'),
            type: 'warning',
          });
        }
      } finally {
        // Must happen before the outer finally releases the lease and replays
        // a pending tick, otherwise the replay sees isSyncing === true and is
        // swallowed.
        useWebDavStore.getState().setSyncing(false);
      }
    };

    const tick = async (opts: TickOptions = {}) => {
      if (disposed || !shouldRun()) return;
      if (useWebDavStore.getState().isSyncing) {
        pendingTick = mergeTickOptions(pendingTick, opts);
        return;
      }
      if (!acquireSyncLease(storage, owner)) return;
      const heartbeat = setInterval(() => renewSyncLease(storage, owner), LEASE_HEARTBEAT_MS);
      try {
        await runSync(opts);
      } finally {
        clearInterval(heartbeat);
        releaseSyncLease(storage, owner);
        const next = pendingTick;
        pendingTick = null;
        if (next && !disposed) void tick(next);
      }
    };

    const handleLeave = async () => {
      if (disposed) return;
      const flushed = await flushOpenBooks();
      const latest = maxOpenProgressAt();
      if (flushed === 0 && !hasUnsyncedProgress(latest, lastSyncedProgressAt)) return;
      const now = Date.now();
      if (!canRunAtInterval(lastLeaveSyncAt, now, LEAVE_SYNC_MIN_INTERVAL_MS)) return;
      lastLeaveSyncAt = now;
      lastEventAttemptAt = now;
      void tick({ light: true });
    };

    const onLeave = () => {
      if (leaveTimer) clearTimeout(leaveTimer);
      leaveTimer = setTimeout(() => {
        leaveTimer = null;
        void handleLeave();
      }, 300);
    };

    const onResume = () => {
      if (resumeTimer) clearTimeout(resumeTimer);
      resumeTimer = setTimeout(() => {
        resumeTimer = null;
        if (disposed) return;
        const now = Date.now();
        if (!eventCooldownAllows(now)) return;
        lastEventAttemptAt = now;
        void tick({ light: true });
      }, EVENT_DEBOUNCE_MS);
    };

    const onReaderReady = () => {
      if (readerReadyTimer) clearTimeout(readerReadyTimer);
      readerReadyTimer = setTimeout(() => {
        readerReadyTimer = null;
        if (disposed) return;
        const now = Date.now();
        if (!canRunAtInterval(lastReaderReadySyncAt, now, READER_READY_MIN_INTERVAL_MS)) return;
        lastReaderReadySyncAt = now;
        lastEventAttemptAt = now;
        void tick({ light: true });
      }, 300);
    };

    const onOnline = () => {
      if (disposed) return;
      const now = Date.now();
      if (!eventCooldownAllows(now)) return;
      lastEventAttemptAt = now;
      void tick();
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') onLeave();
      else onResume();
    };

    const ms = Math.max(5, autoSyncIntervalMinutes) * 60 * 1000;
    if (isReaderWindow()) {
      // Reader windows only need the currently open book; wait for the reader
      // ready signal instead of firing a full-library sync on every window.
      intervalHandle = setInterval(() => void tick(), ms);
      // If the view was already inited before this effect subscribed, the
      // transition event is gone; pull the open book once on mount.
      if (openBooks().length > 0) onReaderReady();
    } else {
      const now = Date.now();
      if (eventCooldownAllows(now)) {
        void tick();
      }
      intervalHandle = setInterval(() => void tick(), ms);
    }

    const unsubscribeLibrary = useLibraryStore.subscribe((state, previous) => {
      if (!(state.library.length > 0 && previous.library.length === 0)) return;
      if (isReaderWindow()) {
        // Reader.tsx loads the full library on mount; a reader window must
        // never turn that into a full-library sync.
        if (openBooks().length > 0) onReaderReady();
        return;
      }
      const now = Date.now();
      if (!eventCooldownAllows(now)) return;
      lastEventAttemptAt = now;
      void tick();
    });
    const unsubscribeReader = useReaderStore.subscribe((state, previous) => {
      const opened = Object.entries(state.viewStates).some(
        ([key, view]) => view.isPrimary && view.inited && !previous.viewStates[key]?.inited,
      );
      if (opened) onReaderReady();
    });
    window.addEventListener('focus', onResume);
    window.addEventListener('blur', onLeave);
    window.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      disposed = true;
      if (intervalHandle) clearInterval(intervalHandle);
      if (leaveTimer) clearTimeout(leaveTimer);
      if (resumeTimer) clearTimeout(resumeTimer);
      if (readerReadyTimer) clearTimeout(readerReadyTimer);
      unsubscribeLibrary();
      unsubscribeReader();
      window.removeEventListener('focus', onResume);
      window.removeEventListener('blur', onLeave);
      window.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      releaseSyncLease(storage, owner);
    };
  }, [autoSyncEnabled, autoSyncIntervalMinutes, appService, envConfig, _]);

  return null;
};

export default WebDavAutoSyncRunner;
