/**
 * AccountMonitorService — per-account background task that tracks whether a
 * logged-in QQ.exe instance for this account is running, and while it is,
 * attaches to it (reads its memory for the session material) and harvests
 * download rkeys / clientkey / home-dress snapshot — unless 完全离线模式
 * (自动 attach QQ) is on, in which case it only tracks online/pid state and
 * never touches the QQ process.
 *
 * Lifecycle (owned by the open/close of an account session):
 *   start() →  poll `resolveQqPid(uin)` until a QQ instance for this account
 *              appears (db-lock probe: who holds the account's nt_msg.db)
 *           →  record { qqOnline: true, qqPid } into the account config
 *           →  attach once (scan a2 / d2 / d2key) + fetch rkeys / clientKey
 *              → store them
 *           →  keep resolving the pid; when the QQ instance disappears, clear
 *              pid + mark offline and fall back to login-polling
 *   stop()  →  ends all polling.
 *
 * 探测失败在有限宽限期内保留上次确认状态；连续两次查无持有者才清理凭据。
 * Uses a single chained
 * `setTimeout` (guarded by `running`) so only one timer is ever live.
 */

import { createHash } from 'node:crypto';
import type { AccountSession } from '@weq/account';
import type { SessionMaterial } from '@weq/native';
import {
  QqMultiInstanceConflictError,
  QqRuntimeModulesMissingError,
  type Platform,
} from '@weq/platform';
import { getGroupJoinEffects } from '@weqbot/protocol';
import type { AccountConfig, AccountConfigService, ClientKey, DownloadRkey } from './user_config';
import { rkeyExpiryMs } from './user_config';
import { createDirectAttachHook, type AttachHook } from '../bootstrap/attach';
import { registerSsoSessionInTurn, resolveSsoClientSnapshot } from './sso_session';
import {
  bindPidSignPolicy,
  getSignPolicyRegistry,
  unbindPidSignPolicy,
  viewForPidSignPolicy,
} from '../bootstrap/sign_policy_runtime';
import { queueSsoWork, ssoWorkState, type SsoWorkState } from './sso_lifecycle';
import { fetchHomeDress, HOME_DRESS_TTL_MS, type HomeDressSnapshot } from './home_dress';
import { clearOptionalReadSession } from './optional_online_read';
import type { WebQueryService } from './web';
import type { WebCredentialProvider } from './web/credential';
import { fetchDownloadRkeys } from './online_ticket';
import { getLogger, logErrorContext } from '../common/logger';
import {
  AutoOnlineCircuitOpenError,
  runWithBypassedNativeBreaker,
  runWithOnlineRequestOrigin,
  type AutoOnlineCircuitBreaker,
} from '../common/auto_online_circuit_breaker';
import {
  StabilityWindowScheduler,
  type AutoOnlineCooldownStore,
} from '../common/auto_online_cooldown';
import {
  canReuseSessionMaterial,
  isCompleteSessionMaterial,
  secTokenExpiringSoon,
} from '../common/session_material';
import {
  CredentialRepairRequiredError,
  DebugReadUnavailableError,
  type OnlineCredentialIssue,
} from '../common/credential_repair';

/** How often to poll for the account becoming logged in. */
const LOGIN_POLL_MS = 5000;
/** How often to poll the attached pid for liveness. */
const PID_POLL_MS = 5000;
/** 探测不可用不等于退出，但也不能无限沿用旧凭据。 */
const PROBE_FAILURE_GRACE_MS = 30_000;
/** Refresh rkeys this long before they expire. */
const RKEY_REFRESH_SKEW_MS = 5 * 60 * 1000;
/** 同 QQ 进程重启续接发包序号的最小安全步进。 */
const PACKET_SEQUENCE_RESUME_STEP = 64;
/** 发包序号安全上界，避免越界/异常持久化值写入原生计数器。 */
const MAX_SAFE_SEQUENCE_START = 0x7000_0000;
const HARVEST_RETRY_MS = 30_000;
const HARVEST_MAX_RETRY_MS = 5 * 60 * 1000;
/** QQ 刚启动时 db 锁已出现、SessionForNt 实例还没建好：短时间内快速补采。 */
const HARVEST_STARTUP_RETRY_MS = 5_000;
const HARVEST_STARTUP_RETRY_ATTEMPTS = 2;
const SESSION_INSTANCE_NOT_READY_MESSAGE = '未在堆中找到目标会话实例';
const GROUP_JOIN_EFFECTS_TTL_MS = 24 * 60 * 60 * 1000;
const GROUP_JOIN_EFFECTS_RETRY_MS = 5 * 60 * 1000;
const HOME_DRESS_COOLDOWN_TASK = 'home-dress';
const GROUP_JOIN_EFFECTS_COOLDOWN_TASK = 'group-join-effects';
const RKEYS_COOLDOWN_TASK = 'rkeys';
/**
 * 身份暂缺时仅退避重查配置及离线设备身份，不读内存、不请求密码。
 * 与用户明确取消授权区分，避免身份稍晚就绪后永远无法自动恢复。
 */
const IDENTITY_INCOMPLETE_SENTINEL = 'SSO 会话身份不完整';

export interface AccountMonitorOptions {
  cooldownStore?: AutoOnlineCooldownStore;
  stabilityWindowMs?: number;
  circuitBreaker?: AutoOnlineCircuitBreaker;
  onOnlineChanged?: (online: boolean, pid: number | null) => void;
  /** 写入最新 `homeDress` 快照后触发（自动与手动均触发，用于推送界面刷新）。 */
  onHomeDressUpdated?: (dress: HomeDressSnapshot) => void;
  /**
   * 是否在启动采集阶段自动拉取首页装扮快照（手 Q Dalvik CGI `self-dress`）。
   * 默认 `false`：禁止开机齐射硬编码 Android 指纹，改为按需触发。
   */
  autoHomeDress?: boolean | (() => boolean);
  /** 可选复用账号级 `WebQueryService` 承载首页装扮读取。 */
  webQuery?: Pick<WebQueryService, 'readOwnDressWith'>;
}

export class AccountMonitorService {
  private running = false;
  private generation = 0;
  private stopped = false;
  private readAbort = new AbortController();
  // Native registration and cleanup must preserve their order across stop/start.
  private readonly ssoOwners = new Map<number, object>();

  private isCurrent(generation: number, pid?: number): boolean {
    return (
      !this.stopped &&
      generation === this.generation &&
      (pid === undefined || this.attachedPid === null || this.attachedPid === pid)
    );
  }

  private assertCurrent(generation: number, pid: number): void {
    if (!this.isCurrent(generation, pid)) throw new Error('账号会话已结束或已切换。');
    if (!this.shouldAutoAttach()) throw new Error('自动读取已关闭，未发布会话物料。');
  }

  private ssoState(pid: number): SsoWorkState {
    return ssoWorkState(this.nt, pid);
  }

  private queueSso<T>(pid: number, task: () => Promise<T>): Promise<T> {
    return queueSsoWork(this.nt, pid, task);
  }
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** The pid we currently believe hosts this account, or null. */
  private attachedPid: number | null = null;
  /** Last online state written to config — avoids rewriting it every tick. */
  private lastOnline: boolean | null = null;
  private lastPid: number | null | undefined = undefined;
  private unconfirmedSince: number | null = null;
  private missingPidPolls = 0;
  /** onHomeDress 已经调过了 —— 每个会话只同步一次装扮,见构造参数说明。 */
  private homeDressSynced = false;
  private groupJoinEffectsPending = false;
  private groupJoinEffectsRetry: { generation: number; at: number } | undefined;
  private harvestRetry: {
    pid: number;
    failures: number;
    nextAt: number;
    cancelled: boolean;
    pausedUntilRestart?: boolean;
    credentialsPending: boolean;
  } | null = null;
  /** 需要用户处理的凭据问题（目前是长期授权助手需要修复）；不阻塞在线状态轮询。 */
  private credentialIssueState: OnlineCredentialIssue | null = null;
  /** 最近一次凭据读取/登记失败时的用户可读原因（仅在退出 pending 后展示）。 */
  private credentialErrorState: string | null = null;
  private ptLoginCredentialAttempt: { pid: number; retryAt: number; complete: boolean } | null =
    null;
  /** 每个 QQ 进程只自动拉一次主页装扮快照，不随 rkey 续期反复请求。 */
  private homeDressHarvestedPid: number | null = null;
  /** 已针对哪个 QQ 进程完成本轮发包序号续接 / 重置。 */
  private packetSequenceResumedPid: number | null = null;
  /** 最近一次已落盘的发包序号（按 pid 记录，用于跳过无变化的磁盘写入）。 */
  private lastPersistedPacketSequence: { pid: number; last: number } | null = null;
  /** 后台 rkeys 遇熔断打开时的静默跳过截止时刻。 */
  private rkeyCircuitSkipUntil: { pid: number; until: number } | null = null;
  private readonly cooldownStore?: AutoOnlineCooldownStore;
  private readonly stabilityWindowMs: number;
  private readonly circuitBreaker?: AutoOnlineCircuitBreaker;
  private readonly onOnlineChanged?: (online: boolean, pid: number | null) => void;
  private readonly onHomeDressUpdated?: (dress: HomeDressSnapshot) => void;
  private readonly homeDressEnabled: () => boolean;
  private readonly webQuery?: Pick<WebQueryService, 'readOwnDressWith'>;
  private homeDressRevision = 0;
  private homeDressManualInflight: Promise<boolean> | null = null;
  private get autoHomeDress(): boolean {
    return this.homeDressEnabled();
  }

  private resolveHomeDressPid(): number | null {
    const readyPid = this.credentialsReadyPid;
    if (readyPid) return readyPid;
    const record = this.accountConfig.getRecord();
    if (
      this.shouldTryPtLoginCredentials() &&
      this.attachedPid !== null &&
      record?.qqOnline &&
      record.qqPid === this.attachedPid
    ) {
      return this.attachedPid;
    }
    return null;
  }

  /** 用户关闭自动装扮时，取消仍在排队的任务并丢弃在途结果。 */
  cancelHomeDressRefresh(): void {
    this.autoHomeDressChanged(false);
  }

  /** 响应「自动更新装扮和会员徽章」开关切换；已在线开启时立即按 7 天缓存与冷却补排。 */
  autoHomeDressChanged(enabled: boolean): void {
    if (this.stopped) return;
    this.homeDressRevision++;
    if (this.stabilityScheduler.has(HOME_DRESS_COOLDOWN_TASK)) {
      this.stabilityScheduler.cancel(HOME_DRESS_COOLDOWN_TASK);
      this.homeDressHarvestedPid = null;
    }
    if (!enabled || !this.autoHomeDress) return;
    const pid = this.resolveHomeDressPid();
    if (!pid || this.homeDressHarvestedPid === pid) return;
    this.scheduleHomeDress(pid, this.generation, this.accountConfig.getRecord());
  }

  /** 按需手动刷新一次本人装扮快照（走 `'user'` 来源，不受自动更新开关与 7 天缓存限制）。 */
  async refreshHomeDressNow(): Promise<boolean> {
    if (this.stopped || !(this.shouldAutoAttach() || this.shouldTryPtLoginCredentials())) {
      return false;
    }
    if (this.homeDressManualInflight) return this.homeDressManualInflight;
    const pid = this.resolveHomeDressPid() ?? 0;
    const seed = this.accountConfig.getRecord()?.loginPskey?.['vip.qq.com'];
    if (!pid && !seed) return false;
    const generation = this.generation;
    const onlineGeneration = this.accountConfig.onlineGeneration;
    const current = () =>
      !this.stopped &&
      (this.shouldAutoAttach() || this.shouldTryPtLoginCredentials()) &&
      generation === this.generation &&
      onlineGeneration === this.accountConfig.onlineGeneration &&
      (pid === 0 || this.resolveHomeDressPid() === pid);
    const task = (async (): Promise<boolean> => {
      try {
        const dress = await runWithOnlineRequestOrigin('user', () =>
          fetchHomeDress(
            this.nt,
            this.session,
            pid,
            this.accountConfig.getRecord()?.loginPskey,
            (domain) => {
              if (current()) this.accountConfig.clearLoginPskey(domain);
            },
            this.webCredentialProvider,
            { generation: onlineGeneration, current, webQuery: this.webQuery },
          ),
        );
        if (!current()) return false;
        this.stabilityScheduler.cancel(HOME_DRESS_COOLDOWN_TASK);
        this.accountConfig.setHomeDress(dress, Date.now(), pid > 0 ? pid : undefined);
        if (pid > 0) {
          this.cooldownStore?.record(pid, HOME_DRESS_COOLDOWN_TASK);
          this.homeDressHarvestedPid = pid;
        }
        this.onHomeDressUpdated?.(dress);
        this.homeDressSynced = true;
        await this.onHomeDress?.(dress);
        return true;
      } catch (error) {
        if (!current()) return false;
        this.logger.warn('manual home dress fetch failed (non-fatal)', {
          event: 'home-dress-manual-fetch-failed',
          pid,
          ...logErrorContext(error),
        });
        return false;
      } finally {
        if (pid > 0 && this.isCurrent(generation, pid)) this.persistPacketSequence(pid);
      }
    })();
    this.homeDressManualInflight = task;
    try {
      return await task;
    } finally {
      if (this.homeDressManualInflight === task) this.homeDressManualInflight = null;
    }
  }
  private readonly stabilityScheduler: StabilityWindowScheduler;
  private readonly ssoRegistrations = new Map<number, string>();
  private readonly ssoInflight = new Map<number, Promise<void>>();
  private readonly logger;

  /**
   * @param shouldAutoAttach Checked live before each attach — when it
   *   returns false (用户关掉了「自动 attach QQ」, 完全离线模式), online/pid
   *   tracking keeps running but memory reading AND all harvesting
   *   (rkey / 首页装扮快照) are skipped. Defaults to always-on.
   * @param attachHook Reads the session material out of a running QQ pid.
   *   Defaults to the in-process reader (win32). On linux/macOS the desktop app
   *   passes a sudo-elevated hook. A single shared instance across all monitors
   *   keeps its own per-pid idempotency, so switching accounts never re-reads
   *   the same QQ.
   * @param onHomeDress 抓到装扮快照后调一次。给装扮同步用(把手机 QQ 正在用的
   *   气泡/字体装上)——**只在本次会话第一次 harvest 时触发**,后续轮询不再调,
   *   否则会反复覆盖用户在装扮页里的选择。
   */
  constructor(
    private readonly session: AccountSession,
    private readonly platform: Platform,
    private readonly accountConfig: AccountConfigService,
    private readonly shouldAutoAttach: () => boolean = () => true,
    private readonly attachHook: AttachHook = createDirectAttachHook(platform.native.ntHelper),
    private readonly onHomeDress?: (dress: HomeDressSnapshot) => Promise<void>,
    private readonly onCredentialsReady?: () => void,
    private readonly onGroupJoinEffectsChanged?: () => void,
    _onWebSkeyReady?: (pid: number, clientKey?: ClientKey) => void | Promise<void>,
    private readonly shouldTryPtLoginCredentials: () => boolean = () => false,
    private readonly onPtLoginSkeyReady?: (pid: number) => void | Promise<void>,
    private readonly webCredentialProvider?: WebCredentialProvider,
    options?: AccountMonitorOptions,
  ) {
    this.cooldownStore = options?.cooldownStore;
    this.stabilityWindowMs =
      options?.stabilityWindowMs !== undefined &&
      Number.isFinite(options.stabilityWindowMs) &&
      options.stabilityWindowMs > 0
        ? Math.floor(options.stabilityWindowMs)
        : 0;
    this.circuitBreaker = options?.circuitBreaker;
    this.onOnlineChanged = options?.onOnlineChanged;
    this.onHomeDressUpdated = options?.onHomeDressUpdated;
    const autoHomeDress = options?.autoHomeDress;
    this.homeDressEnabled =
      typeof autoHomeDress === 'function' ? autoHomeDress : () => autoHomeDress === true;
    this.webQuery = options?.webQuery;
    this.logger = getLogger().child({
      scope: 'account-monitor',
      accountUin: this.session.context.uin,
    });
    this.stabilityScheduler = new StabilityWindowScheduler();
  }

  /** 包含等待授权、登记和自动重试；取票等网络请求不延长启用 QQ 在线能力的状态。 */
  get credentialsPending(): boolean {
    return (
      !this.stopped &&
      this.shouldAutoAttach() &&
      this.credentialIssueState === null &&
      ((this.running && this.lastOnline === null) ||
        this.ssoInflight.size > 0 ||
        Boolean(this.harvestRetry?.credentialsPending && !this.harvestRetry.cancelled))
    );
  }

  /** 凭据因需要用户处理而暂停的原因；有值时界面不应继续显示“正在启用”。 */
  get credentialIssue(): OnlineCredentialIssue | null {
    return this.stopped ? null : this.credentialIssueState;
  }

  /** 用户已明确取消授权，后台已暂停自动重试（需手动重试或重启 QQ 恢复）。 */
  get credentialsCancelled(): boolean {
    return !this.stopped && Boolean(this.harvestRetry?.cancelled);
  }

  /** 最近一次凭据获取失败的原因（仅在不再处于准备中时供受限详情展示）。 */
  get credentialsError(): string | null {
    return this.stopped ? null : this.credentialErrorState;
  }

  private isSsoReady(pid: number): boolean {
    const owner = this.ssoOwners.get(pid);
    return owner !== undefined && this.ssoState(pid).owner === owner;
  }

  /** 仅返回已由当前监视器登记原生 SSO 会话的在线进程。 */
  get credentialsReadyPid(): number | null {
    if (this.ssoOwners.size === 0) return null;
    const record = this.accountConfig.getRecord();
    const pid = record?.qqOnline ? record.qqPid : null;
    if (!pid) return null;
    return this.isSsoReady(pid) ? pid : null;
  }

  /** 业务查询只等待会话登记，与后台采集合并，不附带 rkey / clientKey 网络请求。 */
  async ensureCredentialsReady(pid: number): Promise<void> {
    const generation = this.generation;
    this.assertCurrent(generation, pid);
    if (this.harvestRetry?.pid === pid && this.harvestRetry.cancelled)
      throw new Error('已取消授权，未读取 QQ 进程内存。');
    try {
      await this.ensureAttached(pid, generation);
      this.credentialIssueState = null;
      this.credentialErrorState = null;
    } catch (error) {
      if (this.isCurrent(generation, pid) && this.shouldAutoAttach()) this.deferHarvest(pid, error);
      throw error;
    }
    this.assertCurrent(generation, pid);
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.stopped = false;
    this.credentialIssueState = null;
    this.ptLoginCredentialAttempt = null;
    this.packetSequenceResumedPid = null;
    this.lastPersistedPacketSequence = null;
    this.rkeyCircuitSkipUntil = null;
    if (this.readAbort.signal.aborted) this.readAbort = new AbortController();
    this.generation += 1;
    this.logger.info('started account monitor', { event: 'monitor-start' });
    // 发包序号（sequence）的起点：同 QQ 进程重启 WeQ 时优先单调续接上次水位；
    // 否则重新取「now + 扰动」。
    const rec = this.accountConfig.getRecord();
    const knownPid = rec?.qqOnline && rec.qqPid ? rec.qqPid : null;
    const resumed = this.resetPacketSequenceForPid(knownPid);
    if (resumed && knownPid !== null) this.packetSequenceResumedPid = knownPid;
    // 设备 guid 从数据根路径离线读，不需权限；启动刷新，暂缺时在恢复流程里补读。
    this.refreshDeviceGuid();
    // 老版本存下的会话物料没有 pid，补一个（见方法说明）。
    this.backfillStoredSessionPid();
    this.scheduleLoginPoll(0);
  }

  /**
   * 初始化/续接发包序号起点。返回 true 表示命中同 pid 持久化水位并按单调步进续接。
   */
  private resetPacketSequenceForPid(pid?: number | null): boolean {
    try {
      const stored = this.accountConfig.getRecord()?.packetSequence;
      if (
        pid != null &&
        pid > 0 &&
        stored &&
        stored.pid === pid &&
        Number.isFinite(stored.last) &&
        stored.last > 0
      ) {
        const minStart = Math.floor(stored.last) + PACKET_SEQUENCE_RESUME_STEP;
        if (Number.isFinite(minStart) && minStart > 0 && minStart <= MAX_SAFE_SEQUENCE_START) {
          let start = this.nt.resetPacketSequence(minStart);
          if (start < minStart && typeof this.nt.setPacketSequence === 'function') {
            start = this.nt.setPacketSequence(minStart);
          }
          this.logger.debug('resumed packet sequence monotonically', {
            event: 'reset-packet-sequence',
            pid,
            previousLast: stored.last,
            minStart,
            start,
          });
          return true;
        }
      }
      const start = this.nt.resetPacketSequence();
      this.logger.debug('reset packet sequence start point', {
        event: 'reset-packet-sequence',
        start,
      });
      return false;
    } catch (error) {
      this.logger.warn('failed to reset packet sequence (non-fatal)', {
        event: 'reset-packet-sequence-failed',
        ...logErrorContext(error),
      });
      return false;
    }
  }

  private ensurePacketSequenceForOnlinePid(pid: number): void {
    if (this.packetSequenceResumedPid === pid) return;
    const stored = this.accountConfig.getRecord()?.packetSequence;
    if (stored && stored.pid === pid && Number.isFinite(stored.last) && stored.last > 0) {
      this.resetPacketSequenceForPid(pid);
      this.packetSequenceResumedPid = pid;
      return;
    }
    if (stored && stored.pid !== pid) {
      this.accountConfig.setPacketSequence?.(undefined);
    }
    if (this.packetSequenceResumedPid !== null) {
      this.resetPacketSequenceForPid(pid);
    }
    this.packetSequenceResumedPid = pid;
  }

  private persistPacketSequence(pid: number | null): void {
    if (
      pid == null ||
      pid <= 0 ||
      typeof this.nt.currentPacketSequence !== 'function' ||
      typeof this.accountConfig.setPacketSequence !== 'function'
    ) {
      return;
    }
    try {
      const raw = this.nt.currentPacketSequence();
      if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return;
      const last = Math.floor(raw);
      if (
        this.lastPersistedPacketSequence?.pid === pid &&
        last <= this.lastPersistedPacketSequence.last
      ) {
        return;
      }
      this.accountConfig.setPacketSequence({
        pid,
        last,
        updatedAt: Date.now(),
      });
      this.lastPersistedPacketSequence = { pid, last };
    } catch (error) {
      this.logger.debug('failed to persist packet sequence (non-fatal)', {
        event: 'persist-packet-sequence-failed',
        pid,
        ...logErrorContext(error),
      });
    }
  }

  /** 同步落盘当前在线 QQ 进程的发包序号水位（供应用退出清理路径调用）。 */
  flushPacketSequence(): void {
    if (this.stopped) return;
    this.persistPacketSequence(this.attachedPid);
  }

  /**
   * 从 QQ 数据根路径离线算/读设备 guid，更新账号身份层（失败静默降级）。
   *
   * 这一步和「有没有在线 QQ」无关：数据文件在磁盘上就能读，所以完全离线模式
   * （自动 attach 关闭）也照做。
   */
  private refreshDeviceGuid(): void {
    try {
      const root = this.platform.qqDataRoot();
      if (!root) return;
      const guid = this.nt.readDeviceGuid(root);
      if (guid) this.accountConfig.setGuid(guid);
    } catch (error) {
      this.logger.warn('failed to read device guid (non-fatal)', {
        event: 'read-device-guid-failed',
        ...logErrorContext(error),
      });
    }
  }

  /**
   * Force a one-shot rkey harvest right now, ignoring the background gate — the
   * explicit "立即重新获取 rkey" before a media-completing export. Resolves the
   * QQ pid fresh if we aren't currently attached. Returns true when fresh rkeys
   * were stored. Best-effort: any failure resolves false rather than throwing.
   */
  async harvestRkeysNow(): Promise<boolean> {
    const generation = this.generation;
    if (!this.isCurrent(generation) || !this.shouldAutoAttach()) return false;
    const pid = this.attachedPid ?? (await this.resolvePid());
    if (pid == null || !this.isCurrent(generation)) return false;
    // An explicit refresh is the user's request to retry, including after cancellation.
    this.harvestRetry = null;
    this.rkeyCircuitSkipUntil = null;
    this.credentialIssueState = null;
    this.credentialErrorState = null;
    let credentialsReady = false;
    try {
      await this.ensureAttached(pid, generation);
      this.assertCurrent(generation, pid);
      credentialsReady = true;
      const rkeys = imageRkeys(await fetchDownloadRkeys(this.nt, pid, undefined, this.uin));
      this.assertCurrent(generation, pid);
      this.persistPacketSequence(pid);
      if (rkeys.length === 0) return false;
      this.accountConfig.setRkeys(rkeys, pid);
      this.harvestRetry = null;
      this.logger.debug('harvested rkeys on demand', {
        event: 'harvest-rkeys-now',
        pid,
        count: rkeys.length,
      });
      return true;
    } catch (error) {
      if (!this.isCurrent(generation, pid)) return false;
      this.deferHarvest(pid, error, !credentialsReady, true);
      this.logger.warn('failed to harvest rkeys on demand', {
        event: 'harvest-rkeys-now-failed',
        pid,
        ...logErrorContext(error),
      });
      return false;
    }
  }

  stop(): void {
    this.persistPacketSequence(this.attachedPid);
    this.stabilityScheduler.cancelAll();
    this.running = false;
    this.stopped = true;
    this.readAbort.abort(new Error('账号会话已结束，读取已取消。'));
    this.generation += 1;
    const pids = new Set([...this.ssoInflight.keys(), ...this.ssoRegistrations.keys()]);
    if (this.attachedPid !== null) pids.add(this.attachedPid);
    this.ssoInflight.clear();
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    // 会话结束：物料与可能存在的原生连接都不该留着。
    for (const pid of pids) this.forgetSsoSession(pid);
    this.attachedPid = null;
    this.lastOnline = null;
    this.lastPid = undefined;
    this.unconfirmedSince = null;
    this.missingPidPolls = 0;
    this.homeDressSynced = false;
    this.harvestRetry = null;
    this.credentialIssueState = null;
    this.credentialErrorState = null;
    this.ptLoginCredentialAttempt = null;
    this.homeDressHarvestedPid = null;
    this.homeDressManualInflight = null;
    this.packetSequenceResumedPid = null;
    this.lastPersistedPacketSequence = null;
    this.rkeyCircuitSkipUntil = null;
    this.ssoRegistrations.clear();
    clearOptionalReadSession(this.uin);
    this.logger.info('stopped account monitor', { event: 'monitor-stop' });
  }

  private get uin(): string {
    return this.session.context.uin;
  }

  private get nt(): Platform['native']['ntHelper'] {
    return this.platform.native.ntHelper;
  }

  private schedule(fn: () => void | Promise<void>, ms: number): void {
    if (!this.running) return;
    const generation = this.generation;
    this.timer = setTimeout(() => {
      if (this.running && this.isCurrent(generation)) void fn();
    }, ms);
  }

  private scheduleLoginPoll(ms: number): void {
    this.schedule(() => this.loginPoll(), ms);
  }

  private schedulePidPoll(ms: number): void {
    this.schedule(() => this.pidPoll(), ms);
  }

  // ---- login phase: wait for the account to come online -------------------

  private async loginPoll(): Promise<void> {
    const generation = this.generation;
    const pid = await this.resolvePid();
    if (!this.isCurrent(generation)) return;
    if (pid == null) {
      // 启动探测超时不证明 QQ 已退出；保留物料，确认同一 pid 后才复用。
      this.markOffline(pid === null);
      return this.scheduleLoginPoll(LOGIN_POLL_MS);
    }

    this.attachedPid = pid;
    clearOptionalReadSession(this.uin);
    this.harvestRetry = null;
    this.rkeyCircuitSkipUntil = null;
    this.credentialIssueState = null;
    this.credentialErrorState = null;
    this.markOnline(pid);
    this.ensurePacketSequenceForOnlinePid(pid);
    this.logger.info('account detected online', { event: 'account-online', pid });
    void this.tryPtLoginCredentials(pid, generation);
    const rec = this.accountConfig.getRecord();
    await this.harvest(pid, generation, {
      rkeys: isRkeysStale(rec, pid, Date.now()),
      startup: true,
    });
    if (this.isCurrent(generation)) this.schedulePidPoll(PID_POLL_MS);
  }

  /**
   * Attribute one running QQ instance to this account via its `nt_msg.db`
   * file lock (win32 Restart Manager / linux fcntl, QQ-name filtered by the
   * platform) — the one probe that both proves the account is signed in and
   * yields the exact pid. A successful probe with no QQ holder means the
   * account is offline. Null means "no QQ instance for this account right now";
   * undefined means the probe failed and cannot confirm either state.
   */
  private async resolvePid(): Promise<number | null | undefined> {
    try {
      const pid = this.platform.resolveQqPidAsync
        ? await this.platform.resolveQqPidAsync(this.uin)
        : this.platform.resolveQqPid(this.uin);
      if (this.credentialIssueState?.kind === 'qq-multi-instance-conflict') {
        this.credentialIssueState = null;
      }
      return pid;
    } catch (error) {
      if (
        error instanceof QqMultiInstanceConflictError ||
        (error instanceof Error &&
          (error as { code?: string }).code === 'QQ_MULTI_INSTANCE_CONFLICT')
      ) {
        this.credentialIssueState = {
          kind: 'qq-multi-instance-conflict',
          title: '检测到多个 QQ 同时登录当前账号',
          message: error.message,
        };
      }
      this.logger.warn('QQ online probe unavailable; not a confirmed process exit', {
        event: 'online-probe-failed',
        ...logErrorContext(error),
      });
      return undefined;
    }
  }

  // ---- attached phase: watch the pid, keep rkeys fresh --------------------

  private async pidPoll(): Promise<void> {
    let generation = this.generation;
    const attached = this.attachedPid;
    if (attached === null) {
      return this.scheduleLoginPoll(LOGIN_POLL_MS);
    }

    const pid = await this.resolvePid();
    if (!this.isCurrent(generation)) return;
    if (pid == null) this.unconfirmedSince ??= Date.now();
    else this.unconfirmedSince = null;
    if (pid === undefined) {
      this.missingPidPolls = 0;
      if (Date.now() - this.unconfirmedSince! < PROBE_FAILURE_GRACE_MS)
        return this.schedulePidPoll(PID_POLL_MS);
    } else {
      if (pid === null) {
        // 单次文件枚举空结果可能只是瞬态；下一轮再次确认后才清凭据。
        if (
          ++this.missingPidPolls < 2 &&
          Date.now() - this.unconfirmedSince! < PROBE_FAILURE_GRACE_MS
        )
          return this.schedulePidPoll(PID_POLL_MS);
      } else this.missingPidPolls = 0;
    }
    if (pid == null) {
      this.stabilityScheduler.cancelAll();
      this.generation += 1;
      this.ssoInflight.clear();
      this.readAbort.abort();
      this.readAbort = new AbortController();
      this.attachHook.reset(attached);
      this.platform.forgetQqRuntimeWrapper?.(attached);
      this.forgetSsoSession(attached);
      clearOptionalReadSession(this.uin);
      this.logger.info('account online probe no longer confirms QQ; marking offline', {
        event: 'account-offline',
        pid: attached,
        reason: pid === undefined ? 'probe-unavailable' : 'no-db-holder',
      });
      this.attachedPid = null;
      this.harvestRetry = null;
      this.rkeyCircuitSkipUntil = null;
      this.packetSequenceResumedPid = null;
      this.lastPersistedPacketSequence = null;
      if (this.credentialIssueState?.kind !== 'qq-multi-instance-conflict') {
        this.credentialIssueState = null;
      }
      this.credentialErrorState = null;
      this.unconfirmedSince = null;
      this.missingPidPolls = 0;
      this.markOffline();
      this.ptLoginCredentialAttempt = null;
      this.homeDressHarvestedPid = null;
      this.homeDressManualInflight = null;
      return this.scheduleLoginPoll(LOGIN_POLL_MS);
    }

    if (pid !== attached) {
      this.stabilityScheduler.cancelAll();
      generation = ++this.generation;
      this.readAbort.abort();
      this.readAbort = new AbortController();
      this.ssoInflight.clear();
      // The account's QQ instance restarted under a new pid — re-attach, and
      // move the session material onto the new pid (the old pid's credentials
      // died with the old QQ process).
      this.attachHook.reset(attached);
      this.platform.forgetQqRuntimeWrapper?.(attached);
      this.forgetSsoSession(attached);
      clearOptionalReadSession(this.uin);
      this.attachedPid = pid;
      this.harvestRetry = null;
      this.rkeyCircuitSkipUntil = null;
      this.credentialIssueState = null;
      this.credentialErrorState = null;
      this.ptLoginCredentialAttempt = null;
      this.homeDressHarvestedPid = null;
      this.homeDressManualInflight = null;
      this.lastPersistedPacketSequence = null;
      this.accountConfig.setPacketSequence?.(undefined);
      this.resetPacketSequenceForPid(pid);
      this.packetSequenceResumedPid = pid;
      // 同步 config 里的 pid：发包那侧（`resolveOnlinePid`）就是读它拿 pid 的。
      // 不刷新的话它会一直用旧 pid 发包 → 原生 SSO 表里那个 pid 早被
      // `forgetSsoSession` 清掉了 → 报「pid X 还没有登记 SSO 会话」。
      this.markOnline(pid);
      if (this.shouldAutoAttach()) {
        try {
          await this.ensureAttached(pid, generation);
        } catch (error) {
          if (!this.isCurrent(generation, pid)) return;
          this.deferHarvest(pid, error);
          if (!(error instanceof QqRuntimeModulesMissingError)) {
            this.logger.warn('re-attach after pid change failed (non-fatal)', {
              event: 'reattach-failed',
              pid,
              ...logErrorContext(error),
            });
          }
        }
      }
    }

    if (!this.isCurrent(generation, pid)) return;
    if (this.harvestRetry?.pid === pid && this.harvestRetry.pausedUntilRestart) {
      this.persistPacketSequence(pid);
      this.schedulePidPoll(PID_POLL_MS);
      return;
    }
    void this.tryPtLoginCredentials(pid, generation);
    await this.harvestIfStale(pid, generation);
    if (this.isCurrent(generation)) {
      this.persistPacketSequence(pid);
      this.schedulePidPoll(PID_POLL_MS);
    }
  }

  private async tryPtLoginCredentials(pid: number, generation: number): Promise<void> {
    if (!this.isCurrent(generation, pid)) return;
    let enabled = false;
    try {
      enabled = this.shouldTryPtLoginCredentials();
    } catch (error) {
      this.logger.warn('failed to read pt_login credential setting', {
        event: 'pt-login-setting-read-failed',
        pid,
        ...logErrorContext(error),
      });
      return;
    }
    if (!enabled) {
      this.ptLoginCredentialAttempt = null;
      return;
    }
    const previous = this.ptLoginCredentialAttempt;
    if (previous?.pid === pid && (previous.complete || Date.now() < previous.retryAt)) return;
    if (!this.onPtLoginSkeyReady) return;

    this.ptLoginCredentialAttempt = { pid, retryAt: Date.now() + 60_000, complete: false };
    try {
      await this.onPtLoginSkeyReady(pid);
      if (!this.isCurrent(generation, pid)) return;
      this.ptLoginCredentialAttempt = { pid, retryAt: Number.POSITIVE_INFINITY, complete: true };
      if (this.autoHomeDress && this.homeDressHarvestedPid !== pid) {
        this.scheduleHomeDress(pid, generation, this.accountConfig.getRecord());
      }
    } catch (error) {
      if (!this.isCurrent(generation, pid)) return;
      this.logger.warn('pt_login credential attempt failed', {
        event: 'pt-login-credential-attempt-failed',
        pid,
        ...logErrorContext(error),
      });
    }
  }

  // ---- config writes ------------------------------------------------------

  private markOnline(pid: number): void {
    this.writeOnline(true, pid);
  }

  private markOffline(clearSession = true): void {
    this.stabilityScheduler.cancelAll();
    if (!clearSession) this.persistPacketSequence(this.attachedPid);
    else {
      this.packetSequenceResumedPid = null;
      this.lastPersistedPacketSequence = null;
    }
    this.writeOnline(false, null, clearSession);
  }

  /** Persist online state only when it actually changed since last write. */
  private writeOnline(online: boolean, pid: number | null, clearSession = true): void {
    let changed = false;
    try {
      if (this.lastOnline !== online || this.lastPid !== pid) {
        this.lastOnline = online;
        this.lastPid = pid;
        this.accountConfig.setOnline(online, pid);
        changed = true;
      }
      // 账号下线，上一轮的会话密钥与发包序号水位就作废了（pid 复用 / 换账号都会让它们失效）。
      // 设备 guid 不在这里清 —— 它是设备标识，和登录无关。
      if (!online && clearSession) {
        const rec = this.accountConfig.getRecord();
        if (rec?.session) this.accountConfig.setSessionMaterial(null);
        if (rec?.packetSequence) this.accountConfig.setPacketSequence?.(undefined);
      }
    } catch {
      /* config write failed — non-fatal */
    }
    if (changed && this.onOnlineChanged) {
      try {
        this.onOnlineChanged(online, pid);
      } catch (error) {
        this.logger.debug('online state change callback failed', {
          event: 'online-changed-callback-failed',
          ...logErrorContext(error),
        });
      }
    }
  }

  // ---- rkey / clientkey harvesting ----------------------------------------

  /**
   * Attach 到 `pid` 并把读到的会话物料（a2 / d2 / d2key）写进账号配置的
   * 「在线会话」那一块，然后交给原生侧（见 {@link storeSsoSession}）。
   * 设备 guid 不在这里 —— 它从数据根路径离线读（见 {@link refreshDeviceGuid}），
   * 与登录无关。
   */
  private async ensureAttached(pid: number, generation = this.generation): Promise<void> {
    this.assertCurrent(generation, pid);
    const existing = this.ssoInflight.get(pid);
    if (existing) return existing;
    const task = this.ensureSsoSession(pid, generation);
    this.ssoInflight.set(pid, task);
    try {
      await task;
    } finally {
      if (this.ssoInflight.get(pid) === task) this.ssoInflight.delete(pid);
    }
  }

  private async ensureSsoSession(pid: number, generation: number): Promise<void> {
    let record = this.accountConfig.getRecord();
    if (!record?.guid) {
      this.refreshDeviceGuid();
      record = this.accountConfig.getRecord();
    }
    // 身份仍缺失时不请求密码，等下一轮退避检查。
    if (!record?.uid || !record.guid) {
      throw new Error('SSO 会话身份不完整（缺少账号 uid 或设备 guid）。');
    }
    const stored = record.session;
    // 复用判据要求 secToken 也在：老物料缺它时下面会重扫一次，否则升级后
    // 需要签名的命令会一直带着空 token 发出去。能读到过期时间时，快过期的
    // token 同样不复用 —— 重扫一次比等 QQ 自己刷新更可控。
    if (stored?.pid === pid && canReuseSessionMaterial(stored) && !secTokenExpiringSoon(stored)) {
      const registered = await this.storeSsoSession(pid, stored, generation);
      if (registered) {
        this.logger.info('registered the native sso session from stored material', {
          event: 'sso-session-reused',
          pid,
        });
      }
      return;
    }
    // 物料缺失 / pid 对不上（QQ 重启过）→ 回退到读内存（可能触发提权）。
    const material = await this.attachHook.ensure(
      pid,
      { uin: this.uin, uid: record.uid ?? null },
      this.readAbort.signal,
    );
    this.assertCurrent(generation, pid);
    this.accountConfig.setSessionMaterial({
      a2: material.a2,
      d2: material.d2,
      d2Key: material.d2Key,
      secToken: material.secToken,
      secTokenExpire: material.secTokenExpire,
      pid,
    });
    if (!isCompleteSessionMaterial(material))
      throw new Error('SSO 会话凭据不完整（缺少有效的 a2 / d2 / d2key），稍后将自动重试。');
    if (material.wrapperPath) this.platform.rememberQqRuntimeWrapper?.(pid, material.wrapperPath);
    await this.storeSsoSession(pid, material, generation);
  }

  /**
   * 老版本存下的会话物料没有 `pid`，无法判断它属于哪个 QQ 进程，于是每次开会话
   * 都会重新读一遍内存（撞提权门）。这里按「记录里标记为在线的 pid」补一个 ——
   * 旧代码在登记物料前就写了 `qqPid`，两者本就是同一个进程。只在缺失时补，
   * 纯迁移用，失败静默（补不上就退回读内存，不是错误）。
   */
  private backfillStoredSessionPid(): void {
    try {
      const record = this.accountConfig.getRecord();
      const session = record?.session;
      if (!session || session.pid !== undefined) return;
      if (!record?.qqOnline || !record.qqPid) return;
      this.accountConfig.setSessionMaterial({
        a2: session.a2,
        d2: session.d2,
        d2Key: session.d2Key,
        secToken: session.secToken,
        secTokenExpire: session.secTokenExpire,
        pid: record.qqPid,
      });
    } catch {
      /* config write failed — non-fatal, fall back to reading memory */
    }
  }

  /**
   * 把会话物料交给原生侧（`setSsoSession`）：之后 `@weqbot/protocol` 的每个 `sendOidb` /
   * `sendPacket` 都能用同一个 pid 借这些凭据直接发包。
   *
   * **只存物料、不建连、也不上线**：TCP 等到真要发包时才连，在线状态与心跳全交给同机
   * 跑着的 QQ 本体（再注册一次会让服务端看到同设备同 d2 的第二个客户端）。
   *
   * 这是采集到的 a2/d2/d2key 与离线读到的 guid/uid 的**消费方**。物料不齐时不存
   * （缺 guid 时服务端不认这台设备）；QQ 数据根还没解析出来时下一轮 poll 会再试。
   * 失败按「本轮不存」处理（缓存物料还在，重试会再走一次）。
   */
  private storeSsoSession(
    pid: number,
    material: SessionMaterial,
    generation: number,
  ): Promise<boolean> {
    return this.queueSso(pid, () => this.registerCurrentSession(pid, material, generation));
  }

  private async registerCurrentSession(
    pid: number,
    material: SessionMaterial,
    generation: number,
  ): Promise<boolean> {
    this.assertCurrent(generation, pid);
    const record = this.accountConfig.getRecord();
    const identity = {
      uin: this.uin,
      uid: record?.uid ?? '',
      guid: record?.guid ?? '',
    };
    const client = await resolveSsoClientSnapshot(this.nt, this.platform, pid, identity);
    this.assertCurrent(generation, pid);
    const signingMode = this.platform.qqSigningMode?.() ?? 'vm';
    // Only a registration confirmed by this monitor can establish the fingerprint.
    // hasSsoSession alone says nothing about whether new material has been installed.
    const fingerprint = createHash('sha256')
      .update(
        JSON.stringify([
          client.identity,
          client.qqVersion ?? null,
          material.a2,
          material.d2,
          material.d2Key,
          client.wrapperPath,
          client.majorPath,
          signingMode,
        ]),
      )
      .digest('hex');
    if (
      this.ssoRegistrations.get(pid) === fingerprint &&
      this.ssoState(pid).owner === this.ssoOwners.get(pid) &&
      (await this.nt.hasSsoSession(pid))
    ) {
      if (getSignPolicyRegistry() && !viewForPidSignPolicy(pid)) {
        bindPidSignPolicy(pid, client.wrapperPath);
      }
      return false;
    }
    this.assertCurrent(generation, pid);
    const registered = await registerSsoSessionInTurn(
      this.nt,
      this.platform,
      pid,
      identity,
      material,
      () => this.isCurrent(generation, pid),
      client,
      signingMode,
    );
    this.assertCurrent(generation, pid);
    if (!registered) throw new Error('SSO 会话登记失败；未建立可用的原生发包会话。');
    const owner = {};
    this.ssoOwners.set(pid, owner);
    this.ssoState(pid).owner = owner;
    this.ssoRegistrations.set(pid, fingerprint);
    this.onCredentialsReady?.();
    return true;
  }

  /** 丢掉 `pid` 的会话物料（QQ 重启 / 账号下线），顺带关掉可能存在的连接。 */
  private forgetSsoSession(pid: number): void {
    this.ssoRegistrations.delete(pid);
    const owner = this.ssoOwners.get(pid);
    this.ssoOwners.delete(pid);
    void this.queueSso(pid, async () => {
      const state = this.ssoState(pid);
      // A closing monitor must not clear a replacement monitor's registration.
      if (state.owner !== undefined && state.owner !== owner) return;
      try {
        await this.nt.clearSsoSession(pid);
      } finally {
        // 释放绑定：PID 复用/重新登记时会重新同步绑到内置策略再补齐摘要。
        unbindPidSignPolicy(pid);
        state.signingMode = undefined;
        if (state.owner === owner) state.owner = undefined;
      }
    }).catch((error) => {
      this.logger.warn('failed to clear the native sso session (non-fatal)', {
        event: 'clear-sso-session-failed',
        pid,
        ...logErrorContext(error),
      });
    });
  }

  /**
   * Attach + harvest rkey / 首页装扮快照. 完全离线模式（自动
   * attach QQ 关闭）下整体跳过 —— 不读内存、不采集任何凭证。
   * `clientKey` 与 Web `skey` 改为由 `WebCredentialProvider` 按需懒取，不再在启动时主动预热。
   */
  private async harvest(
    pid: number,
    generation = this.generation,
    options: { rkeys?: boolean; startup?: boolean } = { rkeys: true, startup: true },
  ): Promise<void> {
    if (!this.isCurrent(generation, pid) || !this.shouldAutoAttach()) return;
    const retry = this.harvestRetry;
    if (
      retry?.pid === pid &&
      (retry.cancelled || retry.pausedUntilRestart || Date.now() < retry.nextAt)
    )
      return;
    let credentialsReady = false;
    try {
      await this.ensureAttached(pid, generation);
      this.assertCurrent(generation, pid);
      credentialsReady = true;
      this.credentialIssueState = null;
      this.credentialErrorState = null;
      const rec = this.accountConfig.getRecord();
      this.scheduleGroupJoinEffects(pid, generation, rec);
      if (
        options.rkeys !== false &&
        !(this.rkeyCircuitSkipUntil?.pid === pid && Date.now() < this.rkeyCircuitSkipUntil.until)
      ) {
        try {
          const rkeys = await runWithOnlineRequestOrigin('auto', async () => {
            this.circuitBreaker?.assertAllowed(pid, RKEYS_COOLDOWN_TASK);
            const raw = await (this.circuitBreaker
              ? runWithBypassedNativeBreaker(this.circuitBreaker, () =>
                  fetchDownloadRkeys(this.nt, pid, undefined, this.uin),
                )
              : fetchDownloadRkeys(this.nt, pid, undefined, this.uin));
            return imageRkeys(raw);
          });
          this.assertCurrent(generation, pid);
          if (rkeys.length > 0) {
            this.accountConfig.setRkeys(rkeys, pid);
            this.cooldownStore?.record(pid, RKEYS_COOLDOWN_TASK);
            this.rkeyCircuitSkipUntil = null;
            this.logger.debug('harvested download rkeys', {
              event: 'harvest-rkeys',
              pid,
              count: rkeys.length,
            });
          }
        } catch (error) {
          if (error instanceof AutoOnlineCircuitOpenError) {
            this.rkeyCircuitSkipUntil = { pid, until: Date.now() + error.retryAfterMs };
          } else {
            throw error;
          }
        }
      }
      this.harvestRetry = null;
      // 首页装扮快照：默认关闭启动自动拉取（避免开机齐射 Android Dalvik `self-dress` CGI）；
      // 仅在显式开启 `autoHomeDress` 时走长周期缓存与稳定窗延迟。
      if (this.autoHomeDress && options.startup !== false && this.homeDressHarvestedPid !== pid) {
        this.scheduleHomeDress(pid, generation, this.accountConfig.getRecord());
      }
    } catch (error) {
      if (!this.isCurrent(generation, pid)) return;
      this.deferHarvest(pid, error, !credentialsReady);
      if (error instanceof QqRuntimeModulesMissingError) return;
      if (error instanceof Error && error.message.startsWith(IDENTITY_INCOMPLETE_SENTINEL)) {
        this.logger.warn('background harvest skipped: session identity incomplete', {
          event: 'harvest-identity-incomplete',
          pid,
          ...logErrorContext(error),
        });
      } else {
        this.logger.warn('background harvest failed', {
          event: 'harvest-failed',
          pid,
          ...logErrorContext(error),
        });
        /* Preserve existing credentials; retry after the bounded backoff. */
      }
    } finally {
      if (credentialsReady && this.isCurrent(generation, pid)) {
        this.persistPacketSequence(pid);
      }
    }
  }

  private scheduleLowPriorityTask(
    key: string,
    pid: number,
    generation: number,
    run: () => Promise<void>,
    allowed: () => boolean = () => this.shouldAutoAttach(),
  ): void {
    const execute = async () => {
      if (!this.isCurrent(generation, pid) || !allowed()) return;
      await run();
    };
    if (this.stabilityWindowMs > 0) {
      this.stabilityScheduler.schedule(key, this.stabilityWindowMs, execute);
    } else {
      void execute();
    }
  }

  private scheduleHomeDress(pid: number, generation: number, rec: AccountConfig | null): void {
    const now = Date.now();
    const homeDressFresh =
      Boolean(rec?.homeDress) &&
      typeof rec?.homeDressCheckedAt === 'number' &&
      rec.homeDressCheckedAt <= now &&
      now - rec.homeDressCheckedAt < HOME_DRESS_TTL_MS;
    if (
      homeDressFresh ||
      this.cooldownStore?.isCoolingDown(pid, HOME_DRESS_COOLDOWN_TASK, HOME_DRESS_TTL_MS)
    ) {
      this.homeDressHarvestedPid = pid;
      return;
    }
    this.homeDressHarvestedPid = pid;
    const revision = this.homeDressRevision;
    const canRun = () =>
      (this.shouldAutoAttach() || this.shouldTryPtLoginCredentials()) && this.autoHomeDress;
    const current = () =>
      revision === this.homeDressRevision && this.isCurrent(generation, pid) && canRun();
    this.scheduleLowPriorityTask(
      HOME_DRESS_COOLDOWN_TASK,
      pid,
      generation,
      async () => {
        if (!current()) {
          if (this.homeDressHarvestedPid === pid) this.homeDressHarvestedPid = null;
          return;
        }
        if (this.cooldownStore?.isCoolingDown(pid, HOME_DRESS_COOLDOWN_TASK, HOME_DRESS_TTL_MS)) {
          return;
        }
        try {
          const dress = await runWithOnlineRequestOrigin('auto', async () => {
            this.circuitBreaker?.assertAllowed(pid, HOME_DRESS_COOLDOWN_TASK);
            const task = () =>
              fetchHomeDress(
                this.nt,
                this.session,
                pid,
                this.accountConfig.getRecord()?.loginPskey,
                // 落盘那份 seed 被 cgi 判失效时删掉：否则每次开账号都会先白失败一轮。
                (domain) => {
                  if (current()) this.accountConfig.clearLoginPskey(domain);
                },
                this.webCredentialProvider,
                {
                  generation: this.accountConfig.onlineGeneration,
                  current,
                  webQuery: this.webQuery,
                },
              );
            return this.circuitBreaker
              ? runWithBypassedNativeBreaker(this.circuitBreaker, task)
              : task();
          });
          if (!current()) return;
          this.accountConfig.setHomeDress(dress, Date.now(), pid);
          this.cooldownStore?.record(pid, HOME_DRESS_COOLDOWN_TASK);
          this.onHomeDressUpdated?.(dress);
          // 只在本次会话第一次成功抓到时回调 —— 装扮同步会写清单，轮询触发的话
          // 会反复覆盖用户在装扮页里的选择。
          if (!this.homeDressSynced) {
            this.homeDressSynced = true;
            await this.onHomeDress?.(dress);
          }
        } catch (error) {
          if (!current() || error instanceof AutoOnlineCircuitOpenError) return;
          this.logger.warn('home dress fetch failed (non-fatal)', {
            event: 'home-dress-fetch-failed',
            pid,
            ...logErrorContext(error),
          });
        } finally {
          if (this.isCurrent(generation, pid)) this.persistPacketSequence(pid);
        }
      },
      () => true,
    );
  }

  private scheduleGroupJoinEffects(
    pid: number,
    generation: number,
    record: AccountConfig | null,
  ): void {
    const now = Date.now();
    const fetchedAt = record?.groupJoinEffects?.fetchedAt ?? 0;
    const retry = this.groupJoinEffectsRetry;
    if (
      !record ||
      this.groupJoinEffectsPending ||
      this.stabilityScheduler.has(GROUP_JOIN_EFFECTS_COOLDOWN_TASK) ||
      (fetchedAt > 0 && fetchedAt <= now && now - fetchedAt < GROUP_JOIN_EFFECTS_TTL_MS) ||
      this.cooldownStore?.isCoolingDown(
        pid,
        GROUP_JOIN_EFFECTS_COOLDOWN_TASK,
        GROUP_JOIN_EFFECTS_TTL_MS,
      ) ||
      (retry?.generation === generation && retry.at > now)
    )
      return;
    const owner = this.ssoOwners.get(pid);
    if (!owner || this.ssoState(pid).owner !== owner) return;
    this.scheduleLowPriorityTask(GROUP_JOIN_EFFECTS_COOLDOWN_TASK, pid, generation, async () => {
      await this.refreshGroupJoinEffects(pid, generation, owner);
    });
  }

  private async refreshGroupJoinEffects(
    pid: number,
    generation: number,
    owner: object,
  ): Promise<void> {
    if (
      this.groupJoinEffectsPending ||
      !this.isCurrent(generation, pid) ||
      !this.shouldAutoAttach() ||
      this.ssoState(pid).owner !== owner ||
      this.cooldownStore?.isCoolingDown(
        pid,
        GROUP_JOIN_EFFECTS_COOLDOWN_TASK,
        GROUP_JOIN_EFFECTS_TTL_MS,
      )
    )
      return;
    this.groupJoinEffectsPending = true;
    try {
      const groups = await runWithOnlineRequestOrigin('auto', async () => {
        this.circuitBreaker?.assertAllowed(pid, GROUP_JOIN_EFFECTS_COOLDOWN_TASK);
        const task = () => getGroupJoinEffects(this.nt, { sessionId: pid, uin: this.uin });
        return this.circuitBreaker
          ? runWithBypassedNativeBreaker(this.circuitBreaker, task)
          : task();
      });
      if (
        !this.isCurrent(generation, pid) ||
        !this.shouldAutoAttach() ||
        this.ssoState(pid).owner !== owner
      )
        return;
      this.accountConfig.setGroupJoinEffects({ fetchedAt: Date.now(), groups });
      this.cooldownStore?.record(pid, GROUP_JOIN_EFFECTS_COOLDOWN_TASK);
      this.groupJoinEffectsRetry = undefined;
      this.onGroupJoinEffectsChanged?.();
    } catch (error) {
      if (error instanceof AutoOnlineCircuitOpenError) {
        this.groupJoinEffectsRetry = { generation, at: Date.now() + error.retryAfterMs };
        return;
      }
      this.groupJoinEffectsRetry = { generation, at: Date.now() + GROUP_JOIN_EFFECTS_RETRY_MS };
      this.logger.warn('group join effects fetch failed (non-fatal)', {
        event: 'group-join-effects-fetch-failed',
        ...logErrorContext(error),
      });
    } finally {
      this.groupJoinEffectsPending = false;
      if (this.isCurrent(generation, pid)) this.persistPacketSequence(pid);
    }
  }

  private deferHarvest(
    pid: number,
    error: unknown,
    credentialsPending = true,
    explicit = false,
  ): void {
    const failures = (this.harvestRetry?.pid === pid ? this.harvestRetry.failures : 0) + 1;
    const credentialsFailed = credentialsPending;
    const repair = error instanceof CredentialRepairRequiredError;
    const restartRequired = error instanceof QqRuntimeModulesMissingError;
    const debugUnavailable = error instanceof DebugReadUnavailableError;
    if (debugUnavailable) credentialsPending = false;
    if (repair) {
      // 助手存在但需要修复：保留后台重试（修复后能自动恢复），但不再把界面
      // 挂在“正在启用 QQ 在线能力”上，直接把可操作原因交给「在线能力受限」详情。
      this.credentialIssueState = {
        kind: 'authorization-repair',
        title: '长期授权需要修复',
        message: error.message,
      };
      this.credentialErrorState = null;
      credentialsPending = false;
    } else if (restartRequired) {
      // 旧版本模块已被热更新清理：同一 PID 继续重试不可能恢复，等 QQ 重启换新 PID。
      this.credentialIssueState = {
        kind: 'qq-restart-required',
        title:
          error.issue.kind === 'hot-update-restart-required'
            ? 'QQ 需要重启以完成更新'
            : 'QQ 运行模块已失效',
        message: error.message,
      };
      this.credentialErrorState = null;
      credentialsPending = false;
    }
    const cancelled =
      error instanceof Error && error.message === '已取消授权，未读取 QQ 进程内存。';
    // 启动初期 db 锁先于 SessionForNt 实例出现：仅对这种瞬时未就绪做少量快速重试，
    // 之后仍按原指数退避，避免持续失败时高频扫描进程内存。
    const instanceNotReady =
      error instanceof Error && error.message.includes(SESSION_INSTANCE_NOT_READY_MESSAGE);
    const incompleteMaterial =
      error instanceof Error && error.message.includes('SSO 会话凭据不完整');
    const fastRetry = instanceNotReady && failures <= HARVEST_STARTUP_RETRY_ATTEMPTS;
    // 仅在启动期瞬时未就绪（堆实例尚未就绪或首次扫描不完整）且非手动重试时保留「正在启用」旋转态；
    // 密码输错、非 root 无图形界面、缺 uid/guid、取消或连续失败直接退出 pending 并暴露原因与重试入口。
    const keepPending =
      credentialsPending &&
      !explicit &&
      !cancelled &&
      (fastRetry || (failures === 1 && incompleteMaterial));
    credentialsPending = keepPending;
    if (cancelled || debugUnavailable) {
      this.credentialErrorState = null;
    } else if (credentialsFailed && !keepPending && !repair && !restartRequired) {
      this.credentialErrorState = error instanceof Error ? error.message : String(error);
    }
    const normalFailures = instanceNotReady
      ? Math.max(1, failures - HARVEST_STARTUP_RETRY_ATTEMPTS)
      : failures;
    const delayMs = fastRetry
      ? HARVEST_STARTUP_RETRY_MS
      : Math.min(HARVEST_RETRY_MS * 2 ** Math.min(normalFailures - 1, 4), HARVEST_MAX_RETRY_MS);
    this.harvestRetry = {
      pid,
      failures,
      nextAt: restartRequired ? Number.POSITIVE_INFINITY : Date.now() + delayMs,
      cancelled,
      pausedUntilRestart: restartRequired,
      credentialsPending,
    };
    if (repair) {
      this.logger.warn('background harvest paused: long-term authorization needs repair', {
        event: 'harvest-authorization-repair-required',
        pid,
        failures,
        retryAt: this.harvestRetry.nextAt,
        errorMessage: error.message,
      });
      return;
    }
    if (restartRequired) {
      this.logger.warn('background harvest paused: QQ restart required after module removal', {
        event: 'harvest-qq-restart-required',
        pid,
        kind: error.issue.kind,
        runningVersion: error.issue.runningVersion,
        installedVersion: error.issue.installedVersion,
        errorMessage: error.message,
      });
      return;
    }
    this.logger.warn('background harvest deferred', {
      event: cancelled ? 'harvest-cancelled-until-explicit-retry' : 'harvest-retry-deferred',
      pid,
      failures,
      retryAt: cancelled ? null : this.harvestRetry.nextAt,
    });
  }

  /** Refresh rkeys when they're stale. 完全离线模式下不采集。 */
  private async harvestIfStale(pid: number, generation = this.generation): Promise<void> {
    if (!this.isCurrent(generation, pid) || !this.shouldAutoAttach()) return;
    const rec = this.accountConfig.getRecord();
    const retry = this.harvestRetry;
    if (
      retry?.pid === pid &&
      (retry.cancelled || retry.pausedUntilRestart || Date.now() < retry.nextAt)
    )
      return;
    const stored = rec?.session;
    // 在线票据尚未过期，也不代表当前 QQ 进程的 SSO 凭据与身份已经可用。
    if (!rec?.uid || !rec.guid || stored?.pid !== pid || !isCompleteSessionMaterial(stored)) {
      await this.harvest(pid, generation, {
        rkeys: isRkeysStale(rec, pid, Date.now()),
        startup: true,
      });
      return;
    }
    // Check the owning monitor's metadata even while HTTP tickets remain fresh.
    // Repair a lost native registration using saved material without another attach.
    try {
      const owner = this.ssoOwners.get(pid);
      const state = this.ssoState(pid);
      const signingMode = this.platform.qqSigningMode?.() ?? 'vm';
      if (
        (owner && state.owner === owner) ||
        (state.signingMode !== undefined && state.signingMode !== signingMode) ||
        !(await this.nt.hasSsoSession(pid))
      )
        await this.storeSsoSession(pid, stored, generation);
      this.assertCurrent(generation, pid);
      this.credentialIssueState = null;
      this.credentialErrorState = null;
    } catch (error) {
      if (this.isCurrent(generation, pid)) this.deferHarvest(pid, error);
      return;
    }
    this.scheduleGroupJoinEffects(pid, generation, rec);
    const now = Date.now();
    const rkeyStale =
      isRkeysStale(rec, pid, now) &&
      !(this.rkeyCircuitSkipUntil?.pid === pid && now < this.rkeyCircuitSkipUntil.until);
    const startupPending = this.autoHomeDress && this.homeDressHarvestedPid !== pid;
    // 主页装扮仅在当前 QQ 进程首次就绪时按 TTL/冷却判一次，后续只按 rkey 自身有效期单独续期。
    if (rkeyStale || startupPending)
      await this.harvest(pid, generation, { rkeys: rkeyStale, startup: startupPending });
  }
}

function isRkeysStale(rec: AccountConfig | null, pid: number, now: number): boolean {
  const rkeys = rec?.rkeys ?? [];
  if (rkeys.length === 0) return true;
  if (rec?.rkeyPid !== undefined && rec.rkeyPid !== pid) return true;
  return rkeys.some((r) => rkeyExpiryMs(r) - now < RKEY_REFRESH_SKEW_MS);
}

/** Keep only image rkeys (10/20); drop anything else the server may return. */
function imageRkeys(rkeys: DownloadRkey[]): DownloadRkey[] {
  return rkeys.filter((r) => r.type === 10 || r.type === 20);
}
