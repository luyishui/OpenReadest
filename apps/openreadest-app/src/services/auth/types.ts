/**
 * 可选账号与轻量云端元数据同步契约。
 *
 * 不变量：
 * - 账号永远可选；未登录时本地阅读与自有存储同步必须完全可用。
 * - 仅同步轻量结构化元数据（进度、批注、生词、统计摘要、设备列表），
 *   严禁把电子书原文件或大体积资产上传到 Supabase Storage。
 * - accessToken/refreshToken 只允许存在于内存或系统安全存储，不得写入同步元数据。
 */

/** 本轮仅规划邮箱 OTP 与 GitHub 两种登录方式。 */
export type AuthProvider = 'email' | 'github';

export interface UserProfile {
  id: string;
  email: string | null;
  displayName?: string;
  avatarUrl?: string;
  provider: AuthProvider;
  /** Unix epoch 毫秒。 */
  createdAt?: number;
}

export interface AuthSession {
  user: UserProfile;
  accessToken: string;
  refreshToken?: string;
  /** Unix epoch 毫秒；过期后需刷新或重新登录。 */
  expiresAt: number;
}

export interface CloudSyncDevice {
  deviceId: string;
  deviceName: string;
  /** 例如 'windows' | 'macos' | 'linux' | 'android' | 'ios' | 'web'。 */
  platform: string;
  /** Unix epoch 毫秒。 */
  lastSeenAt: number;
}

/**
 * 云端元数据同步状态。cursor 由服务端/增量查询返回；
 * offline 为 true 时上层只写本地队列，恢复在线后再补传。
 */
export interface CloudSyncMetadataState {
  cursor: string | null;
  /** Unix epoch 毫秒；null 表示尚未完成过同步。 */
  lastSyncedAt: number | null;
  devices: CloudSyncDevice[];
  offline: boolean;
}
