/**
 * 顶栏会员徽标的数据刷新。
 *
 * 会员身份（VIP / SVIP / 大会员 + 年费 + 等级）只能从 QQ 的 web cgi 拿，鉴权是
 * `vip.qq.com` 域的 p_skey —— 它可能在**任意时刻**才变得可用：
 *
 *   1. 登录流程顺手收下的 p_skey 落盘在 `AccountConfig.loginPskey`，QQ 现在没开
 *      也可能还没过期（WeQ 先启动、QQ 后启动的常见场景）；
 *   2. QQ 上线 / 重启后，AccountMonitor 登记 SSO 会话成功会发
 *      `onlineCredentialsReady`，这时活 hook 才换得出新票；
 *   3. 长期在线期间会员等级/年费可能变化，用一个低频定时器慢慢校正。
 *
 * 三条路都只做一件事：换票 → 查 club.vip → 写 `AccountConfig.vip` → 通知渲染层。
 * 换票与重试的细节在 `@weq/service` 的 `fetchAccountVipInfo` 里，这里只负责时机。
 * 无可用凭据时等待就绪事件；刷新失败保留已有徽标，不打断开账号流程。
 *
 * 不复用 `services.webQuery`：它的 `resolveOnlinePid` 在离线时会直接抛错，而这里
 * **必须允许 QQ 没开、只用 seed 票据**。
 */

import {
  AutoOnlineCircuitOpenError,
  type AutoOnlineCooldownStore,
  StabilityWindowScheduler,
  fetchAccountVipInfo,
  getLogger,
  logErrorContext,
  runWithOnlineRequestOrigin,
  WebAuthError,
  VIP_PSKEY_DOMAIN,
  type AccountConfigService,
  type WebCredentialProvider,
  type WebNative,
} from '@weq/service';

/** 会员信息变化后通知渲染层（由 ctx 接到 `accountEventBus`）。 */
export type VipChangedHandler = () => void;

export interface VipBadgeServiceOptions {
  cooldownStore?: AutoOnlineCooldownStore;
  stabilityWindowMs?: number;
  now?: () => number;
  /**
   * 是否在启动/凭据就绪时自动请求 `club.vip.qq.com/qqvip/api/medal/home/queryUserInfo`
   * （Android WebView 指纹 CGI）。默认 `false`：开机不再齐射，依赖本地 `profile_info_v6`
   * 特权兜底与既有缓存，需刷新时由 {@link VipBadgeService.refreshNow} 按需触发。
   */
  autoRefresh?: boolean;
}

/** 在线时的长周期校正间隔（7 天）。 */
const REFRESH_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
/** 两次刷新之间的最小间隔，防止「上线事件 + 定时器」叠在一起来回打接口。 */
const MIN_REFRESH_GAP_MS = 60 * 1000;
/** 失败后的重试间隔（网络抖动 / 票据刚失效）。 */
const RETRY_DELAY_MS = 5 * 60 * 1000;
const COOLDOWN_TASK_KEY = 'vip-badge';
const STABILITY_TASK_KEY = 'vip-badge-refresh';

type RefreshReason = 'start' | 'credentials-ready' | 'web-credentials-ready' | 'timer' | 'manual';
type AccountRecordWithVipPid = NonNullable<ReturnType<AccountConfigService['getRecord']>> & {
  vipCheckedPid?: number;
};

export class VipBadgeService {
  private readonly logger;
  private readonly cooldownStore?: AutoOnlineCooldownStore;
  private readonly stabilityWindowMs: number;
  private readonly autoRefresh: boolean;
  private readonly now: () => number;
  private readonly stabilityScheduler = new StabilityWindowScheduler();
  private stopped = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** 正在跑的那一轮（同一时刻只允许一个请求在飞）。 */
  private inflight: Promise<boolean> | null = null;
  private lastAttempt: { pid: number; at: number; succeeded: boolean } | null = null;
  /** 订阅 onlineCredentialsReady 的清理函数。 */
  private unsubscribe: (() => void) | null = null;

  constructor(
    private readonly uin: string,
    private readonly nt: WebNative,
    private readonly accountConfig: AccountConfigService,
    private readonly getReadyPid: () => number | null,
    /**
     * 账号级事件总线上的「凭据就绪」订阅；由 ctx 注入，避免本文件 import
     * app_context（那个模块会反向 import 到这里）。
     */
    onCredentialsReady: (handler: () => void) => () => void,
    private readonly onChanged: VipChangedHandler,
    private readonly allowOnline: () => boolean = () => true,
    private readonly credentialProvider?: WebCredentialProvider,
    options?: VipBadgeServiceOptions,
  ) {
    this.logger = getLogger().child({ scope: 'vip-badge', accountUin: uin });
    this.cooldownStore = options?.cooldownStore;
    this.stabilityWindowMs =
      options?.stabilityWindowMs !== undefined &&
      Number.isFinite(options.stabilityWindowMs) &&
      options.stabilityWindowMs > 0
        ? Math.floor(options.stabilityWindowMs)
        : 0;
    this.autoRefresh = options?.autoRefresh === true;
    this.now = options?.now ?? (() => Date.now());
    this.unsubscribe = onCredentialsReady(() => {
      if (!this.autoRefresh) return;
      void this.refresh('credentials-ready');
    });
  }

  start(): void {
    // 默认关闭启动期自动拉取，避免开机齐射 Android WebView `club.vip` CGI；
    // 已有本地 `profile_info_v6` 特权兜底与既有缓存，需刷新时显式调用 `refreshNow()`。
    if (!this.autoRefresh) return;
    void this.refresh('start');
  }

  webCredentialsReady(): void {
    if (!this.autoRefresh) return;
    void this.refresh('web-credentials-ready');
  }

  /** 按需手动刷新一次会员信息（走 `'user'` 来源，不受启动自动刷新开关限制）。 */
  async refreshNow(): Promise<boolean> {
    if (this.stopped || !this.allowOnline()) return false;
    if (this.inflight) return this.inflight;
    const pid = this.getReadyPid() ?? 0;
    const seed = this.accountConfig.getRecord()?.loginPskey?.[VIP_PSKEY_DOMAIN];
    if (!seed && !pid) return false;
    const attempt = { pid, at: this.now(), succeeded: false };
    this.lastAttempt = attempt;
    this.inflight = this.doRefresh('manual', pid, seed);
    try {
      attempt.succeeded = await this.inflight;
      return attempt.succeeded;
    } finally {
      this.inflight = null;
    }
  }

  stop(): void {
    this.stopped = true;
    this.stabilityScheduler.cancelAll();
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private remainingRefreshCooldownMs(pid: number, now: number): number {
    let remaining = 0;
    const record = this.accountConfig.getRecord() as AccountRecordWithVipPid | null;
    const checkedAt = record?.vipCheckedAt ?? record?.vip?.fetchedAt;
    if (typeof checkedAt === 'number' && Number.isFinite(checkedAt) && checkedAt > 0) {
      const elapsed = now - checkedAt;
      if (elapsed >= 0 && elapsed < REFRESH_INTERVAL_MS) {
        remaining = Math.max(remaining, REFRESH_INTERVAL_MS - elapsed);
      }
    }
    if (pid > 0 && this.cooldownStore?.isCoolingDown(pid, COOLDOWN_TASK_KEY, REFRESH_INTERVAL_MS)) {
      remaining = Math.max(
        remaining,
        this.cooldownStore.remainingCooldownMs(pid, COOLDOWN_TASK_KEY, REFRESH_INTERVAL_MS),
      );
    }
    return remaining;
  }

  /** 刷新一次；最小间隔挡住短时间内重复触发，同一时刻只跑一个。 */
  private async refresh(reason: RefreshReason, fromStabilityWindow = false): Promise<void> {
    // 就绪事件可能在离线票据请求期间到达，等它结束再决定是否补刷。
    if (
      !fromStabilityWindow &&
      (reason === 'credentials-ready' || reason === 'web-credentials-ready') &&
      this.inflight
    )
      await this.inflight;
    if (this.stopped || !this.allowOnline() || this.inflight) return;
    const pid = this.getReadyPid() ?? 0;
    if (!pid && reason !== 'start') return;
    const seed = this.accountConfig.getRecord()?.loginPskey?.[VIP_PSKEY_DOMAIN];
    if (!seed && !pid) return;

    const previous = this.lastAttempt;
    const now = this.now();
    if (
      previous &&
      (previous.pid === pid || (previous.pid === 0 && previous.succeeded)) &&
      now - previous.at < MIN_REFRESH_GAP_MS &&
      reason !== 'web-credentials-ready'
    ) {
      return;
    }

    const isStartupTrigger =
      reason === 'start' || reason === 'credentials-ready' || reason === 'web-credentials-ready';
    if (isStartupTrigger) {
      const remainingMs = this.remainingRefreshCooldownMs(pid, now);
      if (remainingMs > 0) {
        this.stabilityScheduler.cancel(STABILITY_TASK_KEY);
        this.scheduleNext(remainingMs);
        return;
      }
      if (!fromStabilityWindow && this.stabilityWindowMs > 0) {
        this.stabilityScheduler.schedule(STABILITY_TASK_KEY, this.stabilityWindowMs, () =>
          this.refresh(reason, true),
        );
        return;
      }
    }

    const attempt = { pid, at: now, succeeded: false };
    this.lastAttempt = attempt;
    this.inflight = this.doRefresh(reason, pid, seed);
    try {
      attempt.succeeded = await this.inflight;
    } finally {
      this.inflight = null;
    }
  }

  private async doRefresh(reason: RefreshReason, pid: number, seed?: string): Promise<boolean> {
    const isCurrent = () =>
      !this.stopped && this.allowOnline() && (pid === 0 || this.getReadyPid() === pid);
    let vip: Awaited<ReturnType<typeof fetchAccountVipInfo>>;
    const origin = reason === 'manual' ? 'user' : 'auto';
    try {
      vip = await runWithOnlineRequestOrigin(origin, () =>
        fetchAccountVipInfo({
          nt: this.nt,
          uin: this.uin,
          pid,
          seedPskey: seed ? { [VIP_PSKEY_DOMAIN]: seed } : undefined,
          credentialProvider: this.credentialProvider,
          beforeRequest: () => {
            if (!isCurrent()) throw new Error('QQ 会话已切换或当前来源未启用 QQ 在线能力');
          },
          onSeedInvalidated: (domain) => this.accountConfig.clearLoginPskey(domain),
        }),
      );
    } catch (error) {
      if (!isCurrent()) return false;
      if (error instanceof AutoOnlineCircuitOpenError) {
        this.logger.info('vip info fetch skipped by auto-online circuit breaker', {
          event: 'vip-fetch-circuit-open',
          reason,
          pid,
          retryAfterMs: error.retryAfterMs,
        });
        if (pid) this.scheduleNext(Math.max(RETRY_DELAY_MS, error.retryAfterMs));
        return false;
      }
      // 票据被服务端判失效时，落盘那份一并作废：否则下次开账号还会先白失败一轮。
      // `fetchAccountVipInfo` 在离线分支不会触发失效回调（换不出新票），这里补一刀；
      // 在线分支它自己会调，重复删是同值幂等操作。
      if (error instanceof WebAuthError && seed) {
        this.logger.info('dropping stale vip pskey', {
          event: 'vip-seed-invalidated',
          code: error.code ?? null,
        });
        this.accountConfig.clearLoginPskey(VIP_PSKEY_DOMAIN);
        if (!pid) return false;
      }
      this.logger.warn('vip info fetch failed (non-fatal)', {
        event: 'vip-fetch-failed',
        reason,
        pid,
        hasSeed: Boolean(seed),
        ...logErrorContext(error),
      });
      if (pid) this.scheduleNext(RETRY_DELAY_MS);
      return false;
    }

    if (!isCurrent()) return false;
    const checkedAt = this.now();
    const setVipInfo = this.accountConfig.setVipInfo as (
      vip: Awaited<ReturnType<typeof fetchAccountVipInfo>>,
      checkedAt?: number,
      checkedPid?: number,
    ) => void;
    setVipInfo.call(this.accountConfig, vip, checkedAt, pid);
    if (pid > 0) this.cooldownStore?.record(pid, COOLDOWN_TASK_KEY);
    this.logger.info('refreshed account vip info', {
      event: 'vip-fetched',
      reason,
      pid,
      usedSeedOnly: Boolean(seed) && pid <= 0,
      tier: vip?.tier ?? null,
      year: vip?.year ?? null,
      level: vip?.level ?? null,
    });
    this.onChanged();
    if (this.autoRefresh) this.scheduleNext(REFRESH_INTERVAL_MS);
    return true;
  }

  private scheduleNext(ms: number): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.refresh('timer');
    }, ms);
  }
}
