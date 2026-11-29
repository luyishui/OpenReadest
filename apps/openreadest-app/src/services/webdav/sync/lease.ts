// Cross-window mutex for the WebDAV auto-sync runner.
//
// Tauri reader windows and browser tabs each have their own JS runtime and
// Zustand store, so `useWebDavStore.isSyncing` cannot coordinate them. A short
// TTL lease in localStorage gives every window a shared, self-healing lock: a
// crashed window's lease expires and the next tick can take over.

export const SYNC_LEASE_KEY = 'readest.webdav.sync-lease.v1';
export const DEFAULT_SYNC_LEASE_TTL_MS = 120_000;

export interface SyncLeaseStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

interface LeaseRecord {
  owner: string;
  expiresAt: number;
}

const parseLease = (raw: string | null): LeaseRecord | null => {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as unknown;
    if (typeof value !== 'object' || value === null) return null;
    const { owner, expiresAt } = value as Record<string, unknown>;
    if (typeof owner !== 'string' || !owner) return null;
    if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) return null;
    return { owner, expiresAt };
  } catch {
    return null;
  }
};

type LeaseRead = { ok: true; value: LeaseRecord | null } | { ok: false };

const readLeaseResult = (storage: SyncLeaseStorage): LeaseRead => {
  try {
    return { ok: true, value: parseLease(storage.getItem(SYNC_LEASE_KEY)) };
  } catch {
    return { ok: false };
  }
};

const writeLease = (storage: SyncLeaseStorage, record: LeaseRecord): boolean => {
  try {
    storage.setItem(SYNC_LEASE_KEY, JSON.stringify(record));
    return true;
  } catch {
    // Privacy mode / quota errors: fall back to single-window behavior.
    return false;
  }
};

const removeLease = (storage: SyncLeaseStorage) => {
  try {
    storage.removeItem(SYNC_LEASE_KEY);
  } catch {
    // The TTL expires the stale lease anyway.
  }
};

/**
 * Try to take the lease. The write is followed by a read-back so two windows
 * that raced on a free lease cannot both believe they won. localStorage
 * get/set are synchronous within one window, which makes this sufficient for
 * the single-writer use case here.
 */
export const acquireSyncLease = (
  storage: SyncLeaseStorage | null,
  owner: string,
  now = Date.now(),
  ttl = DEFAULT_SYNC_LEASE_TTL_MS,
): boolean => {
  if (!storage) return true;
  const read = readLeaseResult(storage);
  // An unreadable storage cannot coordinate windows; allow the sync rather
  // than permanently disabling auto-sync in privacy modes.
  if (!read.ok) return true;
  const current = read.value;
  if (current && current.expiresAt > now && current.owner !== owner) return false;
  if (!writeLease(storage, { owner, expiresAt: now + ttl })) return true;
  const verified = readLeaseResult(storage);
  return verified.ok && verified.value?.owner === owner;
};

export const renewSyncLease = (
  storage: SyncLeaseStorage | null,
  owner: string,
  now = Date.now(),
  ttl = DEFAULT_SYNC_LEASE_TTL_MS,
): boolean => {
  if (!storage) return true;
  const read = readLeaseResult(storage);
  if (!read.ok) return true;
  const current = read.value;
  if (!current || current.owner !== owner) return false;
  if (!writeLease(storage, { owner, expiresAt: now + ttl })) return true;
  const verified = readLeaseResult(storage);
  return verified.ok && verified.value?.owner === owner;
};

export const holdsSyncLease = (
  storage: SyncLeaseStorage | null,
  owner: string,
  now = Date.now(),
): boolean => {
  if (!storage) return true;
  const read = readLeaseResult(storage);
  // An unreadable lock is treated as "still held" so a transient storage
  // failure does not abort an in-flight sync mid-write. A readable but
  // missing/foreign/expired lease is genuinely not held.
  if (!read.ok) return true;
  const current = read.value;
  return !!current && current.owner === owner && current.expiresAt > now;
};

export const releaseSyncLease = (storage: SyncLeaseStorage | null, owner: string): void => {
  if (!storage) return;
  const read = readLeaseResult(storage);
  if (read.ok && read.value?.owner === owner) removeLease(storage);
};
