/**
 * 隐私合规埋点客户端契约。
 *
 * 不变量：
 * - 默认 Opt-In 关闭；未显式 setAnalyticsOptIn(true) 前，本模块不得发起任何网络请求。
 * - 属性只允许原始标量；严禁传入书名、正文、本地路径、个人笔记内容。
 * - 业务代码只依赖本契约；Wave 1-D 注入真实 PostHog 实现前，默认空桩保证零发包。
 */

/** 允许上报的属性值；刻意排除对象/数组，避免误传正文或笔记结构。 */
export type AnalyticsProperties = Record<string, string | number | boolean | null | undefined>;

export interface AnalyticsClient {
  /** 记录匿名/登录态事件；空桩不得发送网络请求。 */
  trackEvent(name: string, props?: AnalyticsProperties): void;

  /** 登录成功后合并匿名身份；不得携带邮箱以外的敏感个人数据。 */
  identifyUser(userId: string, traits?: AnalyticsProperties): void;

  /** 退出登录或清除本地身份时调用。 */
  resetIdentity(): void;

  /** 读取 A/B 实验变量；未初始化或无结果时返回 fallback。 */
  getFeatureFlag<T>(key: string, fallback: T): T;

  /** 设置 Opt-In；默认 false。关闭后真实实现必须做到零发包。 */
  setAnalyticsOptIn(enabled: boolean): void;

  /** 当前 Opt-In 状态；仅用于设置页展示与测试断言。 */
  isOptedIn(): boolean;
}

/** 默认安全空桩：不持有网络客户端，不读取/写入任何远端状态。 */
export class NoopAnalyticsClient implements AnalyticsClient {
  private optedIn = false;

  trackEvent(_name: string, _props?: AnalyticsProperties): void {
    // no-op：未注入真实客户端前保持零发包。
  }

  identifyUser(_userId: string, _traits?: AnalyticsProperties): void {
    // no-op：身份合并在 Wave 1-D 的真实实现中完成。
  }

  resetIdentity(): void {
    // no-op。
  }

  getFeatureFlag<T>(_key: string, fallback: T): T {
    return fallback;
  }

  setAnalyticsOptIn(enabled: boolean): void {
    this.optedIn = enabled;
  }

  isOptedIn(): boolean {
    return this.optedIn;
  }
}

let activeClient: AnalyticsClient = new NoopAnalyticsClient();

/**
 * 稳定门面：Wave 1-2 业务代码统一从这里调用，Wave 1-D 通过 setAnalyticsClient
 * 注入真实实现，无需改动调用点。
 */
export const analyticsClient: AnalyticsClient = {
  trackEvent: (name, props) => activeClient.trackEvent(name, props),
  identifyUser: (userId, traits) => activeClient.identifyUser(userId, traits),
  resetIdentity: () => activeClient.resetIdentity(),
  getFeatureFlag: (key, fallback) => activeClient.getFeatureFlag(key, fallback),
  setAnalyticsOptIn: (enabled) => activeClient.setAnalyticsOptIn(enabled),
  isOptedIn: () => activeClient.isOptedIn(),
};

/** 注入真实客户端；传 null 恢复默认空桩（例如关闭埋点或测试清理）。 */
export const setAnalyticsClient = (client: AnalyticsClient | null): void => {
  activeClient = client ?? new NoopAnalyticsClient();
};
