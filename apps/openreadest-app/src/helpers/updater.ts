import semver from 'semver';
import { check, type Update } from '@tauri-apps/plugin-updater';
import { arch as osArch, type as osType } from '@tauri-apps/plugin-os';
import { fetch as tauriFetch } from '@tauri-apps/plugin-http';
import type { TranslationFunc } from '@/hooks/useTranslation';
import { CHECK_UPDATE_INTERVAL_SEC, READEST_UPDATER_FILE } from '@/services/constants';
import { isTauriAppPlatform } from '@/services/environment';
import { eventDispatcher } from '@/utils/event';
import { getAppVersion } from '@/utils/version';

const LAST_CHECK_KEY = 'openreadestLastAppUpdateCheck';
const ANDROID_PLATFORM_KEY = 'android-universal';

export interface AvailableUpdate {
  version: string;
  notes?: string;
  date?: string;
  desktopUpdate?: Update;
  downloadUrl?: string;
}

export const getAndroidPlatformKey = (arch: string): string => {
  if (arch === 'aarch64') return 'android-arm64';
  if (arch === 'arm') return 'android-armv7';
  return ANDROID_PLATFORM_KEY;
};

const notifyUpdateAvailable = (version: string, android: boolean, _: TranslationFunc) => {
  eventDispatcher.dispatch('toast', {
    message: android
      ? _('发现新版本 {{version}}，可在“检查更新”中下载。', { version })
      : _('发现新版本 {{version}}，可在“检查更新”中安装。', { version }),
    type: 'info',
    timeout: 8000,
  });
};

const fetchAndroidUpdate = async (): Promise<AvailableUpdate | null> => {
  const response = await tauriFetch(READEST_UPDATER_FILE);
  if (!response.ok) return null;
  const data = (await response.json()) as {
    version?: string;
    notes?: string;
    pub_date?: string;
    platforms?: Record<string, { url?: string }>;
  };
  if (!data.version || !semver.gt(data.version, getAppVersion())) return null;

  const platformKey = getAndroidPlatformKey(osArch());
  const entry = data.platforms?.[ANDROID_PLATFORM_KEY] ?? data.platforms?.[platformKey];
  return {
    version: data.version,
    notes: data.notes,
    date: data.pub_date,
    downloadUrl: entry?.url,
  };
};

export const checkForAppUpdates = async (
  _: TranslationFunc,
  isAutoCheck = true,
): Promise<AvailableUpdate | null> => {
  if (!isTauriAppPlatform()) return null;

  const lastCheck = localStorage.getItem(LAST_CHECK_KEY);
  const now = Date.now();
  if (isAutoCheck && lastCheck && now - Number(lastCheck) < CHECK_UPDATE_INTERVAL_SEC * 1000) {
    return null;
  }
  localStorage.setItem(LAST_CHECK_KEY, String(now));

  try {
    const platform = osType();
    if (platform === 'android') {
      const update = await fetchAndroidUpdate();
      if (update && isAutoCheck) notifyUpdateAvailable(update.version, true, _);
      return update;
    }

    if (platform === 'windows' || platform === 'macos' || platform === 'linux') {
      const update = await check();
      if (!update) return null;
      const result = {
        version: update.version,
        notes: update.body ?? undefined,
        date: update.date ?? undefined,
      };
      if (isAutoCheck) {
        notifyUpdateAvailable(update.version, false, _);
        await update.close();
        return result;
      }
      return { ...result, desktopUpdate: update };
    }

    return null;
  } catch (error) {
    // Update checks are best-effort. Auto-checks must never turn an offline
    // launch into an unhandled rejection; manual checks surface the error.
    console.warn('Update check failed', error);
    if (!isAutoCheck) throw error;
    return null;
  }
};
