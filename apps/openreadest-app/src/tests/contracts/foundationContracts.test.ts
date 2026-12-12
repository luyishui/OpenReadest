import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  analyticsClient,
  NoopAnalyticsClient,
  type AnalyticsClient,
} from '@/services/analytics/client';
import { SyncAdapterError } from '@/services/sync/adapter';
import {
  DEFAULT_BYOK_TTS_SETTINGS,
  DEFAULT_READING_UX_SETTINGS,
  DEFAULT_SYNC_SETTINGS,
  DEFAULT_SYSTEM_SETTINGS,
} from '@/services/constants';
import type { SystemSettings } from '@/types/settings';
import {
  getCurrentWindowSafe,
  impactFeedbackSafe,
  isSafeExternalUrl,
  isTauriRuntime,
  openExternalUrlSafe,
  statFileSafe,
} from '@/utils/tauriBridge';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('analytics contract', () => {
  it('defaults to opt-out and performs zero network I/O', () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const client = new NoopAnalyticsClient();
    expect(client.isOptedIn()).toBe(false);

    client.trackEvent('app_opened', { platform: 'web', firstOpen: true });
    client.identifyUser('user-1', { plan: 'free' });
    client.setAnalyticsOptIn(true);
    expect(client.getFeatureFlag('checkout-copy', 'control')).toBe('control');
    client.resetIdentity();

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps the shared facade safe before a real client is injected', () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const client: AnalyticsClient = analyticsClient;
    client.trackEvent('page_view', { page: 'library' });
    client.identifyUser('user-2');
    client.setAnalyticsOptIn(false);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(client.isOptedIn()).toBe(false);
  });
});

describe('settings backward compatibility', () => {
  it('fills new optional fields when loading a legacy settings.json', () => {
    // 模拟 appService.loadSettings 的缺省合并方式：旧设置覆盖默认值后仍能读出新增字段。
    const legacyJson = JSON.stringify({
      version: 0,
      telemetryEnabled: true,
      globalReadSettings: {},
      globalViewSettings: {},
    });
    const legacySettings = JSON.parse(legacyJson) as Partial<SystemSettings>;

    let merged!: SystemSettings;
    expect(() => {
      merged = { ...DEFAULT_SYSTEM_SETTINGS, ...legacySettings } as SystemSettings;
    }).not.toThrow();

    expect(merged.analyticsOptIn).toBe(false);
    expect(merged.sync).toEqual(DEFAULT_SYNC_SETTINGS);
    expect(merged.readingUx).toEqual(DEFAULT_READING_UX_SETTINGS);
    expect(merged.byokTts).toEqual(DEFAULT_BYOK_TTS_SETTINGS);
    expect(merged.sync?.profiles).toEqual([]);
    expect(merged.sync?.assetSync).toEqual({
      syncFonts: false,
      syncDictionaries: false,
      syncBookshelfGroups: false,
    });
  });
});

describe('sync adapter contract', () => {
  it('normalizes provider errors with retry semantics', () => {
    const conflict = new SyncAdapterError('webdav', 'conflict', 'stale etag', { status: 412 });
    expect(conflict.providerId).toBe('webdav');
    expect(conflict.code).toBe('conflict');
    expect(conflict.status).toBe(412);
    expect(conflict.retryable).toBe(false);

    const network = new SyncAdapterError('s3', 'network', 'socket closed');
    expect(network.retryable).toBe(true);

    const server = new SyncAdapterError('onedrive', 'unknown', 'server error', { status: 503 });
    expect(server.retryable).toBe(true);
  });
});

describe('tauriBridge in a non-Tauri environment', () => {
  it('detects the browser runtime and degrades safely without throwing', async () => {
    expect(isTauriRuntime()).toBe(false);

    await expect(getCurrentWindowSafe()).resolves.toBeNull();
    await expect(statFileSafe('/tmp/does-not-exist')).resolves.toBeNull();
    await expect(impactFeedbackSafe('medium')).resolves.toBe(false);

    const openMock = vi.spyOn(window, 'open').mockReturnValue(null);
    await expect(openExternalUrlSafe('https://example.com')).resolves.toBe(false);
    expect(openMock).toHaveBeenCalledWith('https://example.com', '_blank', 'noopener,noreferrer');
    openMock.mockRestore();
  });

  it('rejects unsafe external URL protocols before opening', async () => {
    expect(isSafeExternalUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeExternalUrl('file:///etc/passwd')).toBe(false);
    expect(isSafeExternalUrl('https://example.com')).toBe(true);

    const openMock = vi.spyOn(window, 'open').mockReturnValue(null);
    await expect(openExternalUrlSafe('javascript:alert(1)')).resolves.toBe(false);
    expect(openMock).not.toHaveBeenCalled();
    openMock.mockRestore();
  });
});
