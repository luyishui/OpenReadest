import { CustomTheme } from '@/styles/themes';
import { CustomFont } from '@/styles/fonts';
import { CustomTexture } from '@/styles/textures';
import { HighlightColor, HighlightStyle, ViewSettings } from './book';
import { OPDSCatalog } from './opds';
import type { ImportedDictionary } from '@/services/dictionaries/types';
import type { BookSourceRecord } from '@/services/bookSources/types';
import type { SyncProviderType } from '@/services/sync/adapter';

export type ThemeType = 'light' | 'dark' | 'auto';
export type LibraryViewModeType = 'grid' | 'list';
export type LibrarySortByType =
  | 'title'
  | 'author'
  | 'updated'
  | 'created'
  | 'size'
  | 'format'
  | 'published';
export type LibraryCoverFitType = 'crop' | 'fit';

export type KOSyncChecksumMethod = 'binary' | 'filename';
export type KOSyncStrategy = 'prompt' | 'silent' | 'send' | 'receive';

export interface ReadSettings {
  sideBarWidth: string;
  isSideBarPinned: boolean;
  notebookWidth: string;
  isNotebookPinned: boolean;
  autohideCursor: boolean;
  translationProvider: string;
  translateTargetLang: string;

  highlightStyle: HighlightStyle;
  highlightStyles: Record<HighlightStyle, HighlightColor>;
  customHighlightColors: Record<HighlightColor, string>;
  customTtsHighlightColors: string[];
  customThemes: CustomTheme[];
}

export interface KOSyncSettings {
  enabled: boolean;
  serverUrl: string;
  username: string;
  userkey: string;
  deviceId: string;
  deviceName: string;
  checksumMethod: KOSyncChecksumMethod;
  strategy: KOSyncStrategy;
}

/** 单路多云同步配置；敏感凭证由各 provider 的安全存储管理，不写入日志。 */
export interface SyncProfile {
  id: string;
  name: string;
  provider: SyncProviderType;
  enabled: boolean;
  /** 自动同步开关；关闭后仅允许用户手动触发。 */
  autoSync: boolean;
  /** 远端基础目录或桶内前缀，由各 provider 解释。 */
  basePath: string;
  /** 非敏感展示配置（endpoint/bucket/root 等）；密钥不得出现在此处。 */
  config: Record<string, unknown>;
  /** Unix epoch 毫秒；null/缺省表示从未同步。 */
  lastSyncedAt?: number | null;
}

/** 扩展资产同步开关：字体、词典、书架分组。 */
export interface SyncAssetSettings {
  syncFonts: boolean;
  syncDictionaries: boolean;
  syncBookshelfGroups: boolean;
}

export interface SyncSettings {
  profiles: SyncProfile[];
  activeProfileId: string | null;
  assetSync: SyncAssetSettings;
}

export type PageAnimationType = 'none' | 'slide' | 'curl';
export type AmbientSoundType = 'none' | 'rain' | 'fireplace' | 'cafe';

/** 专注阅读与排版体验配置；全部为可选预留，旧 settings.json 缺省不迁移。 */
export interface ReadingUxSettings {
  readingRulerEnabled: boolean;
  readingRulerHeightPx: number;
  autoScrollEnabled: boolean;
  /** 自动滚屏速度，单位 px/s。 */
  autoScrollSpeed: number;
  pageAnimation: PageAnimationType;
  webtoonMode: boolean;
  ambientSound: AmbientSoundType;
  /** 0–1。 */
  ambientSoundVolume: number;
}

export type ByokTtsResponseFormat = 'mp3' | 'wav' | 'opus';

/** BYOK OpenAI 兼容语音配置；apiKey 可留空，严禁写入日志。 */
export interface ByokTtsSettings {
  enabled: boolean;
  endpoint: string;
  apiKey: string;
  model: string;
  voice: string;
  responseFormat: ByokTtsResponseFormat;
  /** 是否按章节缓存音频以支持断网重听。 */
  cacheByChapter: boolean;
}

export interface SystemSettings {
  version: number;
  localBooksDir: string;
  customRootDir?: string;

  keepLogin: boolean;
  autoUpload: boolean;
  alwaysOnTop: boolean;
  openBookInNewWindow: boolean;
  autoCheckUpdates: boolean;
  screenWakeLock: boolean;
  screenBrightness: number;
  autoScreenBrightness: boolean;
  alwaysShowStatusBar: boolean;
  alwaysInForeground: boolean;
  openLastBooks: boolean;
  lastOpenBooks: string[];
  autoImportBooksOnOpen: boolean;
  savedBookCoverForLockScreen: string;
  savedBookCoverForLockScreenPath: string;
  telemetryEnabled: boolean;
  discordRichPresenceEnabled: boolean;
  readingStatsEnabled: boolean;
  libraryViewMode: LibraryViewModeType;
  librarySortBy: LibrarySortByType;
  librarySortAscending: boolean;
  libraryCoverFit: LibraryCoverFitType;
  libraryAutoColumns: boolean;
  libraryColumns: number;
  customFonts: CustomFont[];
  customTextures: CustomTexture[];
  customDictionaries: ImportedDictionary[];
  opdsCatalogs: OPDSCatalog[];
  /** 用户注册的通用 JSON 书源；缺省视为空数组（旧设置无需迁移）。 */
  bookSources?: BookSourceRecord[];

  /** 多云同步配置；缺省使用 DEFAULT_SYNC_SETTINGS，旧 settings.json 无需迁移。 */
  sync?: SyncSettings;
  /** 阅读尺/自动滚屏/翻页动画等体验配置；缺省使用 DEFAULT_READING_UX_SETTINGS。 */
  readingUx?: ReadingUxSettings;
  /** BYOK OpenAI 兼容语音配置；缺省关闭。 */
  byokTts?: ByokTtsSettings;
  /** 隐私埋点 Opt-In；默认 false，关闭后不得产生任何遥测网络请求。 */
  analyticsOptIn?: boolean;

  kosync: KOSyncSettings;

  lastSyncedAtBooks: number;
  lastSyncedAtConfigs: number;
  lastSyncedAtNotes: number;

  migrationVersion: number;

  globalReadSettings: ReadSettings;
  globalViewSettings: ViewSettings;
}
