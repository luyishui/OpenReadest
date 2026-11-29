import { describe, expect, it } from 'vitest';
import {
  EVENT_COOLDOWN_MS,
  LEAVE_SYNC_MIN_INTERVAL_MS,
  READER_READY_MIN_INTERVAL_MS,
  buildLightSyncOptions,
  canRunAtInterval,
  hasUnsyncedProgress,
  isLocalProgressNewer,
  shouldRunEventSync,
} from '@/services/webdav/sync/autoSyncPolicy';

describe('WebDAV auto-sync policy', () => {
  it('builds a config-only light sync', () => {
    expect(buildLightSyncOptions()).toEqual({
      includeBookFiles: false,
      includeConfig: true,
      includeCovers: false,
      includeLibrary: false,
      includeStatistics: false,
      includeWordNotes: false,
      remoteProbeIntervalMs: 0,
      direction: 'both',
    });
  });

  it('compares progress by progressUpdatedAt with updatedAt as fallback', () => {
    expect(isLocalProgressNewer({ progressUpdatedAt: 20 }, { progressUpdatedAt: 10 })).toBe(true);
    expect(isLocalProgressNewer({ progressUpdatedAt: 10 }, { progressUpdatedAt: 20 })).toBe(false);
    expect(isLocalProgressNewer({ updatedAt: 30 }, { updatedAt: 10 })).toBe(true);
    expect(isLocalProgressNewer({ progressUpdatedAt: 15, updatedAt: 5 }, { updatedAt: 10 })).toBe(
      true,
    );
    expect(isLocalProgressNewer({ progressUpdatedAt: 5, updatedAt: 30 }, { updatedAt: 10 })).toBe(
      false,
    );
  });

  it('only requests a leave sync when progress advanced past the last sync', () => {
    expect(hasUnsyncedProgress(30, 20)).toBe(true);
    expect(hasUnsyncedProgress(20, 20)).toBe(false);
    expect(hasUnsyncedProgress(0, 0)).toBe(false);
  });

  it('applies the 20s event cooldown to attempts and successes', () => {
    const now = 100_000;
    expect(shouldRunEventSync(now - EVENT_COOLDOWN_MS, 0, now)).toBe(true);
    expect(shouldRunEventSync(now - 1, 0, now)).toBe(false);
    expect(shouldRunEventSync(0, now - 1, now)).toBe(false);
    expect(shouldRunEventSync(undefined, undefined, now)).toBe(true);
    expect(shouldRunEventSync(null, null, now)).toBe(true);
  });

  it('enforces the leave and reader-ready minimum intervals', () => {
    expect(canRunAtInterval(0, LEAVE_SYNC_MIN_INTERVAL_MS, LEAVE_SYNC_MIN_INTERVAL_MS)).toBe(true);
    expect(canRunAtInterval(0, READER_READY_MIN_INTERVAL_MS - 1, READER_READY_MIN_INTERVAL_MS)).toBe(
      false,
    );
  });
});
