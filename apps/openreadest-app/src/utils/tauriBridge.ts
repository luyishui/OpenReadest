/**
 * Tauri 原生能力的动态异步桥接层（Web 解耦 Expand 阶段）。
 *
 * 不变量：
 * - 本文件严禁出现顶层静态 `import '@tauri-apps/*'`；所有原生模块必须在使用时动态导入。
 * - 非 Tauri/Web 环境下所有函数必须安全降级为 null/false，不抛异常、不阻塞渲染。
 * - 老文件中的顶层静态导入不在本 Part 迁移，留待 P3.1 Migrate 阶段统一收口。
 */

import { isTauriAppPlatform } from '@/services/environment';

type TauriWindow = import('@tauri-apps/api/window').Window;
type ImpactFeedbackStyle = import('@tauri-apps/plugin-haptics').ImpactFeedbackStyle;

/** 运行时判定：优先构建平台标记，其次探测 Tauri v2 注入的全局对象。 */
export function isTauriRuntime(): boolean {
  if (isTauriAppPlatform()) return true;
  if (typeof window === 'undefined') return false;
  return '__TAURI_INTERNALS__' in window || '__TAURI__' in window;
}

/** 获取当前原生窗口；Web 环境返回 null。 */
export async function getCurrentWindowSafe(): Promise<TauriWindow | null> {
  if (!isTauriRuntime()) return null;
  try {
    const { getCurrentWindow } = await import('@tauri-apps/api/window');
    return getCurrentWindow();
  } catch {
    return null;
  }
}

export interface SafeFileStat {
  isFile: boolean;
  isDirectory: boolean;
  size: number;
  /** Unix epoch 毫秒；不可用时为 null。 */
  mtime: number | null;
}

/** 读取本地文件元数据；Web 环境或读取失败返回 null。 */
export async function statFileSafe(path: string): Promise<SafeFileStat | null> {
  if (!isTauriRuntime()) return null;
  try {
    const { stat } = await import('@tauri-apps/plugin-fs');
    const info = await stat(path);
    return {
      isFile: info.isFile,
      isDirectory: info.isDirectory,
      size: info.size,
      mtime: info.mtime ? info.mtime.getTime() : null,
    };
  } catch {
    return null;
  }
}

const SAFE_EXTERNAL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);

/** 仅允许 http/https/mailto，阻断 javascript: 等危险协议。 */
export function isSafeExternalUrl(url: string): boolean {
  try {
    return SAFE_EXTERNAL_PROTOCOLS.has(new URL(url).protocol);
  } catch {
    return false;
  }
}

/**
 * 打开外部链接：Tauri 走系统浏览器，Web 走 window.open。
 * 被拦截、协议不安全或原生调用失败时返回 false。
 */
export async function openExternalUrlSafe(url: string): Promise<boolean> {
  if (!isSafeExternalUrl(url)) return false;
  if (isTauriRuntime()) {
    try {
      const { openUrl } = await import('@tauri-apps/plugin-opener');
      await openUrl(url);
      return true;
    } catch {
      return false;
    }
  }
  if (typeof window === 'undefined' || typeof window.open !== 'function') return false;
  try {
    const opened = window.open(url, '_blank', 'noopener,noreferrer');
    return opened !== null;
  } catch {
    return false;
  }
}

/** 触发原生触感反馈；Web 环境或原生不可用时返回 false（静默 no-op）。 */
export async function impactFeedbackSafe(style: ImpactFeedbackStyle = 'light'): Promise<boolean> {
  if (!isTauriRuntime()) return false;
  try {
    const haptics = await import('@tauri-apps/plugin-haptics');
    await haptics.impactFeedback(style);
    return true;
  } catch {
    return false;
  }
}
