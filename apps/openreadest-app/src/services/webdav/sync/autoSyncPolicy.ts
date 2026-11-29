/** Coalesce bursts of focus/visibility/blur events into one sync. */
export const EVENT_DEBOUNCE_MS = 800;
/** Automatic event-triggered syncs must be at least this far apart. */
export const EVENT_COOLDOWN_MS = 20_000;
/** Leave/reader-ready syncs bypass the normal cooldown but keep this floor. */
export const LEAVE_SYNC_MIN_INTERVAL_MS = 5_000;
export const READER_READY_MIN_INTERVAL_MS = 5_000;

export type LightSyncOptions = {
  includeBookFiles: false;
  includeConfig: true;
  includeCovers: false;
  includeLibrary: false;
  includeStatistics: false;
  includeWordNotes: false;
  remoteProbeIntervalMs: 0;
  direction: 'both';
};

/**
 * A lightweight tick only touches the currently open books' config.json.
 * Binary files, covers, library.json, statistics and word notes stay out of
 * the focus/visibility path so a large library never turns into a full
 * PROPFIND storm just because the user switched windows.
 */
export const buildLightSyncOptions = (): LightSyncOptions => ({
  includeBookFiles: false,
  includeConfig: true,
  includeCovers: false,
  includeLibrary: false,
  includeStatistics: false,
  includeWordNotes: false,
  remoteProbeIntervalMs: 0,
  direction: 'both',
});

type ProgressConfig = {
  progressUpdatedAt?: number;
  updatedAt?: number;
};

const progressVersion = (config: ProgressConfig): number =>
  config.progressUpdatedAt ?? config.updatedAt ?? 0;

export const isLocalProgressNewer = (local: ProgressConfig, disk: ProgressConfig): boolean =>
  progressVersion(local) > progressVersion(disk);

export const hasUnsyncedProgress = (latestProgressAt: number, lastSyncedProgressAt: number): boolean =>
  latestProgressAt > lastSyncedProgressAt;

/** True when the last attempt/success is older than the event cooldown. */
export const shouldRunEventSync = (
  lastAttemptAt: number | null | undefined,
  lastSuccessAt: number | null | undefined,
  now: number,
): boolean => now - Math.max(lastAttemptAt ?? 0, lastSuccessAt ?? 0) >= EVENT_COOLDOWN_MS;

export const canRunAtInterval = (lastAt: number, now: number, minInterval: number): boolean =>
  now - lastAt >= minInterval;
