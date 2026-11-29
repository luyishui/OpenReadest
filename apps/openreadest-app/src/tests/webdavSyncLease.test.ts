import { describe, expect, it } from 'vitest';
import {
  acquireSyncLease,
  DEFAULT_SYNC_LEASE_TTL_MS,
  holdsSyncLease,
  releaseSyncLease,
  renewSyncLease,
  SYNC_LEASE_KEY,
  type SyncLeaseStorage,
} from '@/services/webdav/sync/lease';

const createStorage = (): SyncLeaseStorage & { map: Map<string, string> } => {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
};

describe('WebDAV sync lease', () => {
  it('lets only one owner hold the lease', () => {
    const storage = createStorage();
    expect(acquireSyncLease(storage, 'a', 1000)).toBe(true);
    expect(acquireSyncLease(storage, 'b', 1000)).toBe(false);
    expect(holdsSyncLease(storage, 'a', 1000)).toBe(true);
    expect(holdsSyncLease(storage, 'b', 1000)).toBe(false);
  });

  it('releases the lease for the next owner', () => {
    const storage = createStorage();
    acquireSyncLease(storage, 'a', 1000);
    releaseSyncLease(storage, 'a');
    expect(storage.map.has(SYNC_LEASE_KEY)).toBe(false);
    expect(acquireSyncLease(storage, 'b', 1001)).toBe(true);
  });

  it('ignores a foreign release', () => {
    const storage = createStorage();
    acquireSyncLease(storage, 'a', 1000);
    releaseSyncLease(storage, 'b');
    expect(holdsSyncLease(storage, 'a', 1001)).toBe(true);
  });

  it('lets the next window take over after the TTL expires', () => {
    const storage = createStorage();
    acquireSyncLease(storage, 'a', 1000, 5000);
    expect(acquireSyncLease(storage, 'b', 5999, 5000)).toBe(false);
    expect(acquireSyncLease(storage, 'b', 6001, 5000)).toBe(true);
    expect(holdsSyncLease(storage, 'b', 6001)).toBe(true);
    expect(holdsSyncLease(storage, 'a', 6001)).toBe(false);
  });

  it('refreshes only the current owner and keeps the lock alive', () => {
    const storage = createStorage();
    acquireSyncLease(storage, 'a', 1000, 5000);
    expect(renewSyncLease(storage, 'b', 2000, 5000)).toBe(false);
    expect(renewSyncLease(storage, 'a', 2000, 5000)).toBe(true);
    expect(holdsSyncLease(storage, 'a', 6900)).toBe(true);
    expect(holdsSyncLease(storage, 'a', 7001)).toBe(false);
  });

  it('treats a corrupt lease value as free', () => {
    const storage = createStorage();
    storage.setItem(SYNC_LEASE_KEY, '{not-json');
    expect(acquireSyncLease(storage, 'a', 1000)).toBe(true);
  });

  it('is a no-op when localStorage is unavailable', () => {
    expect(acquireSyncLease(null, 'a', 1000)).toBe(true);
    expect(holdsSyncLease(null, 'a', 1000)).toBe(true);
    expect(renewSyncLease(null, 'a', 1000)).toBe(true);
    expect(() => releaseSyncLease(null, 'a')).not.toThrow();
  });

  it('falls back safely when localStorage throws', () => {
    const throwing: SyncLeaseStorage = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
      removeItem: () => {
        throw new Error('blocked');
      },
    };
    expect(acquireSyncLease(throwing, 'a', 1000)).toBe(true);
    expect(holdsSyncLease(throwing, 'b', 1000)).toBe(true);
    expect(renewSyncLease(throwing, 'a', 1000)).toBe(true);
    expect(() => releaseSyncLease(throwing, 'a')).not.toThrow();
  });

  it('defaults to a two-minute TTL', () => {
    expect(DEFAULT_SYNC_LEASE_TTL_MS).toBe(120_000);
  });
});
