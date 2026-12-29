import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import {
  AutoOnlineCircuitOpenError,
  runWithOnlineRequestOrigin,
  type AutoOnlineCircuitBreaker,
  type OnlineRequestOrigin,
} from '../../common/auto_online_circuit_breaker';
import {
  StabilityWindowScheduler,
  type AutoOnlineCooldownStore,
} from '../../common/auto_online_cooldown';
import {
  MailAuth,
  type MailAuthOptions,
  type MailDeviceCookieStore,
  type MailNative,
} from './auth';
import { MailAttachmentRegistry } from './attachments';
import { uploadMailFile, downloadMailFile, loadMailInlineImage } from './files';
import { protectMailHtml } from './html';
import { decodeMailSocketFrame, MailNoticeCursor } from './notifications';
import {
  MailFailure,
  MAIL_VERIFICATION_REQUIRED,
  type MailAction,
  type MailAttachment,
  type MailAddress,
  type MailComposeInput,
  type MailDetail,
  type MailEvent,
  type MailFolder,
  type MailListInput,
  type MailPage,
  type MailStatus,
  type MailNotice,
  type MailSummary,
} from './types';
import {
  MAIL_PAGE_SIZE,
  DEFAULT_MAIL_POLL_INTERVAL_MINUTES,
  mailPollIntervalMinutes,
  composeMailForm,
  count,
  items,
  isMailThreadId,
  isMailUnreadFolder,
  mailAddress,
  mailFolders,
  mailSummary,
  mailUnreadCount,
  type MailObject,
  object,
  parseMailUnread,
  text,
} from './wire';

const NEW_MAIL_COUNT_GRACE_MS = 10_000;
/** WebSocket 实时通道活跃且无待确认已读邮件时的保底对账轮询最小间隔（10 分钟）。 */
const LIVE_SOCKET_RECONCILE_MIN_MINUTES = 10;
/** 后台提醒恢复失败时的最大指数退避间隔（30 分钟）。 */
const MAX_RECOVERY_BACKOFF_MS = 30 * 60_000;
const DEFAULT_MAIL_BACKGROUND_CONNECT_COOLDOWN_MS = 15 * 60 * 1000;
const MAIL_BACKGROUND_TASK = 'mail-background';
const MAIL_STABILITY_KEY = 'mail-background-connect';

export interface MailSocket {
  on(event: 'open', listener: () => void): this;
  on(event: 'message', listener: (bytes: { toString(): string }) => void): this;
  on(event: 'error', listener: () => void): this;
  on(event: 'close', listener: () => void): this;
  send(frame: string): void;
  close(): void;
  terminate(): void;
  removeAllListeners(): this;
}

export class QQMailService {
  readonly events = new EventEmitter<{ change: [MailEvent] }>();
  readonly attachments = new MailAttachmentRegistry();
  private auth: MailAuth;
  private readonly makeAuth: () => MailAuth;
  private state: MailStatus = {
    state: 'disconnected',
    unread: 0,
    notifications: false,
    lastSync: null,
    error: null,
  };
  private closed = false;
  private socket: MailSocket | null = null;
  private socketConnected = false;
  private readonly socketFactory: (options: WebSocket.ClientOptions) => MailSocket;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private recoveryTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private recoveryAttempt = 0;
  private cursor = new MailNoticeCursor();
  private noticeQueryPrimed = false;
  private noticeSyncVersion = 0;
  private stateVersion = 0;
  private readonly instanceEpoch = randomUUID();
  private cachedFolders: MailFolder[] | null = null;
  private readonly mailMeta = new Map<
    string,
    { folderId: number; unread: boolean; starred: boolean }
  >();
  private readonly confirmedMutations = new Map<
    string,
    { version: number; unread?: boolean; starred?: boolean; trashed?: boolean }
  >();
  private readonly pendingNoticeReads = new Set<string>();
  private readonly pendingUnread = new Map<string, number>();
  private checkingNoticeReads = false;
  private sending = false;
  private readonly totals = new Map<string, number>();
  private readonly transfers = new Set<AbortController>();
  private readonly onNotice?: (notice: MailNotice) => boolean | undefined;
  private readonly onRead?: (ids: string[]) => void;
  private readonly onAllRead?: (confirm: () => Promise<boolean>) => Promise<void>;
  private checkAllRead = false;
  private showUnread = false;
  private backgroundStopped = false;
  private backgroundConnect: Promise<void> | null = null;
  private pendingCredentials = false;
  private verificationBlocked = false;
  private readonly onlinePid: () => number | null;
  private readonly allowOnline: () => boolean;
  private readonly cooldownStore?: AutoOnlineCooldownStore;
  private readonly circuitBreaker?: AutoOnlineCircuitBreaker;
  private readonly stabilityWindowMs: number;
  private readonly backgroundConnectCooldownMs: number;
  private readonly stabilityScheduler = new StabilityWindowScheduler();
  private pollIntervalMinutes = DEFAULT_MAIL_POLL_INTERVAL_MINUTES;

  constructor(
    nt: MailNative,
    readonly uin: string,
    onlinePid: () => number | null,
    options: {
      authFactory?: () => MailAuth;
      notificationsEnabled?: boolean;
      /** 返回 true 表示有应用内横幅，需要跟踪这封邮件的已读。 */
      onNotice?: (notice: MailNotice) => boolean | undefined;
      onRead?: (ids: string[]) => void;
      onAllRead?: (confirm: () => Promise<boolean>) => Promise<void>;
      socketFactory?: (options: WebSocket.ClientOptions) => MailSocket;
      allowOnline?: () => boolean;
      cooldownStore?: AutoOnlineCooldownStore;
      circuitBreaker?: AutoOnlineCircuitBreaker;
      deviceCookieStore?: MailDeviceCookieStore;
      resolveIdentityProfile?: MailAuthOptions['resolveIdentityProfile'];
      stabilityWindowMs?: number;
      backgroundConnectCooldownMs?: number;
    } = {},
  ) {
    this.onlinePid = onlinePid;
    this.cooldownStore = options.cooldownStore;
    this.circuitBreaker = options.circuitBreaker;
    this.stabilityWindowMs =
      options.stabilityWindowMs !== undefined &&
      Number.isFinite(options.stabilityWindowMs) &&
      options.stabilityWindowMs > 0
        ? Math.floor(options.stabilityWindowMs)
        : 0;
    this.backgroundConnectCooldownMs =
      options.backgroundConnectCooldownMs !== undefined &&
      Number.isFinite(options.backgroundConnectCooldownMs) &&
      options.backgroundConnectCooldownMs >= 0
        ? Math.floor(options.backgroundConnectCooldownMs)
        : DEFAULT_MAIL_BACKGROUND_CONNECT_COOLDOWN_MS;
    this.makeAuth =
      options.authFactory ??
      (() =>
        new MailAuth(nt, uin, onlinePid, undefined, {
          circuitBreaker: this.circuitBreaker,
          deviceCookieStore: options.deviceCookieStore,
          resolveIdentityProfile: options.resolveIdentityProfile,
        }));
    this.allowOnline = options.allowOnline ?? (() => true);
    this.auth = this.makeAuth();
    this.state.notifications = options.notificationsEnabled ?? false;
    this.onNotice = options.onNotice;
    this.onRead = options.onRead;
    this.onAllRead = options.onAllRead;
    this.socketFactory =
      options.socketFactory ?? ((options) => new WebSocket('wss://wx.mail.qq.com/socket', options));
  }

  status(): MailStatus {
    return {
      ...this.state,
      unreadPending: this.state.unread === 0 && this.pendingUnread.size > 0,
      showUnread: this.showUnread,
      version: this.stateVersion,
      epoch: this.instanceEpoch,
    };
  }

  /** 账号打开后恢复偏好；不依赖渲染进程是否进入邮箱页。 */
  startBackground(preferences: {
    notifications: boolean;
    showUnread: boolean;
    pollIntervalMinutes?: number;
  }): void {
    this.showUnread = preferences.showUnread;
    this.pollIntervalMinutes = mailPollIntervalMinutes(preferences.pollIntervalMinutes);
    this.backgroundStopped = false;
    this.recoveryAttempt = 0;
    this.update({ notifications: preferences.notifications });
    if (!preferences.notifications && !preferences.showUnread) {
      this.stopNotifications();
      return;
    }
    this.credentialsAvailable();
  }

  private get backgroundEnabled(): boolean {
    return (
      !this.closed &&
      this.allowOnline() &&
      !this.verificationBlocked &&
      !this.backgroundStopped &&
      (this.showUnread || this.state.notifications)
    );
  }

  private cancelPendingAutoConnect(): void {
    this.stabilityScheduler.cancel(MAIL_STABILITY_KEY);
  }

  /** QQ 凭据刚就绪时安排后台连接：受同 pid 冷却、稳定窗与 'auto' 熔断约束。 */
  credentialsAvailable(): void {
    if (!this.backgroundEnabled) return;
    if (this.auth.ready && this.state.state === 'ready') return;
    if (this.backgroundConnect) {
      this.pendingCredentials = true;
      return;
    }
    const pid = this.onlinePid();
    if (pid && this.cooldownStore) {
      const remaining = this.cooldownStore.remainingCooldownMs(
        pid,
        MAIL_BACKGROUND_TASK,
        this.backgroundConnectCooldownMs,
      );
      if (remaining > 0) {
        this.cancelPendingAutoConnect();
        this.scheduleNoticeRecovery(remaining);
        return;
      }
    }
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.recoveryTimer) {
      clearTimeout(this.recoveryTimer);
      this.recoveryTimer = null;
    }
    if (this.stabilityWindowMs > 0) {
      if (this.stabilityScheduler.has(MAIL_STABILITY_KEY)) return;
      this.stabilityScheduler.schedule(MAIL_STABILITY_KEY, this.stabilityWindowMs, () => {
        if (!this.backgroundEnabled || (this.auth.ready && this.state.state === 'ready')) return;
        this.runBackgroundConnect();
      });
      return;
    }
    this.runBackgroundConnect();
  }

  private runBackgroundConnect(): void {
    if (!this.backgroundEnabled) return;
    if (this.backgroundConnect) {
      this.pendingCredentials = true;
      return;
    }
    if (this.pollTimer) clearTimeout(this.pollTimer);
    if (this.recoveryTimer) clearTimeout(this.recoveryTimer);
    this.pollTimer = this.recoveryTimer = null;
    const alreadyReady = this.auth.ready && this.state.state === 'ready';
    const pid = this.onlinePid();
    if (!alreadyReady && pid && this.cooldownStore) {
      const remaining = this.cooldownStore.remainingCooldownMs(
        pid,
        MAIL_BACKGROUND_TASK,
        this.backgroundConnectCooldownMs,
      );
      if (remaining > 0) {
        this.scheduleNoticeRecovery(remaining, true);
        return;
      }
    }
    this.backgroundConnect = runWithOnlineRequestOrigin('auto', async () => {
      if (!alreadyReady) {
        await this.connectInternal(undefined, 'auto');
        const activePid = this.onlinePid() ?? pid;
        if (activePid) this.cooldownStore?.record(activePid, MAIL_BACKGROUND_TASK);
      }
      await this.syncBackground();
    })
      .catch((error) => {
        if (error instanceof AutoOnlineCircuitOpenError) {
          this.scheduleNoticeRecovery(
            Math.max(this.pollIntervalMinutes * 60_000, error.retryAfterMs),
            true,
          );
          return;
        }
        this.scheduleNoticeRecovery();
      })
      .finally(() => {
        this.backgroundConnect = null;
        const retry = this.pendingCredentials;
        this.pendingCredentials = false;
        if (retry && this.backgroundEnabled && this.state.state !== 'ready')
          this.credentialsAvailable();
      });
  }

  setShowUnread(enabled: boolean): void {
    this.showUnread = enabled;
    this.backgroundStopped = false;
    this.update({});
    if (this.backgroundEnabled) this.credentialsAvailable();
    else this.stopNotifications();
  }

  setPollIntervalMinutes(minutes: number): void {
    this.pollIntervalMinutes = mailPollIntervalMinutes(minutes);
    this.recoveryAttempt = 0;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    if (this.recoveryTimer) clearTimeout(this.recoveryTimer);
    this.pollTimer = this.recoveryTimer = null;
    if (this.stabilityScheduler.has(MAIL_STABILITY_KEY)) return;
    // 仅在会话与实时通道均已就绪（或正在重连）时直接排普通轮询；否则走恢复链路补建 WS。
    if (this.auth.ready && this.state.state === 'ready' && (this.socket || this.reconnectTimer)) {
      this.scheduleNextPoll();
    } else {
      this.scheduleNoticeRecovery();
    }
  }

  private async syncBackground(): Promise<void> {
    if (!this.backgroundEnabled) return;
    if (!this.pollTimer) await this.syncNotice(false);
    await this.openSocket();
  }

  private update(patch: Partial<MailStatus>, version?: number): void {
    if (this.closed) return;
    if (version !== undefined && version > this.stateVersion) this.stateVersion = version;
    this.state = { ...this.state, ...patch };
    this.events.emit('change', { type: 'status', status: this.status() });
  }

  private cloneFolders(folders: readonly MailFolder[]): MailFolder[] {
    return folders.map((folder) => ({ ...folder }));
  }

  private sameFolders(a: readonly MailFolder[] | null, b: readonly MailFolder[] | null): boolean {
    if (!a || !b || a.length !== b.length) return false;
    return a.every((folder, index) => {
      const other = b[index];
      return (
        other !== undefined &&
        folder.id === other.id &&
        folder.name === other.name &&
        folder.unread === other.unread &&
        folder.total === other.total &&
        folder.locked === other.locked
      );
    });
  }

  private rememberMeta(
    id: string,
    meta: { folderId: number; unread: boolean; starred: boolean },
  ): void {
    if (!id || isMailThreadId(id)) return;
    this.mailMeta.delete(id);
    this.mailMeta.set(id, { ...meta });
    if (this.mailMeta.size > 2000) {
      const first = this.mailMeta.keys().next().value;
      if (first) this.mailMeta.delete(first);
    }
  }

  private recordConfirmedMutation(
    id: string,
    version: number,
    patch: { unread?: boolean; starred?: boolean; trashed?: boolean },
  ): void {
    if (!id || isMailThreadId(id)) return;
    const prev = this.confirmedMutations.get(id);
    this.confirmedMutations.delete(id);
    this.confirmedMutations.set(id, { ...prev, ...patch, version });
    if (this.confirmedMutations.size > 1000) {
      const first = this.confirmedMutations.keys().next().value;
      if (first) this.confirmedMutations.delete(first);
    }
  }

  private checkAllReadIfNeeded(auth: MailAuth, mailboxUnread: number): void {
    if (this.onAllRead && this.checkAllRead) {
      this.checkAllRead = false;
      if (mailboxUnread === 0) {
        // 取得公众号水位后再核一次，避免把期间新到的提醒标为已读。
        void this.onAllRead(
          async () =>
            this.auth === auth && (await this.scoped((current) => current.mailboxUnread())) === 0,
        ).catch(() => undefined);
      }
    }
  }

  private applyConfirmedMutation(rawIds: readonly string[], action: MailAction): void {
    const ids = [...new Set(rawIds)].filter(Boolean);
    if (!ids.length || this.closed) return;
    let unreadDelta = 0;
    const folderUnreadDeltas = new Map<number, number>();
    const folderTotalDeltas = new Map<number, number>();
    const addDelta = (map: Map<number, number>, folderId: number, delta: number) => {
      if (!folderId || !delta) return;
      map.set(folderId, (map.get(folderId) ?? 0) + delta);
    };
    let unknownCountImpact = false;
    const version = ++this.stateVersion;
    // 推进同步版本，阻断早于本次写入启动的在途 syncNotice/folders 回灌旧计数。
    this.noticeSyncVersion++;

    for (const id of ids) {
      if (isMailThreadId(id)) {
        if (action === 'read' || action === 'unread' || action === 'trash') {
          unknownCountImpact = true;
        }
        continue;
      }
      if (action === 'read') this.recordConfirmedMutation(id, version, { unread: false });
      else if (action === 'unread') this.recordConfirmedMutation(id, version, { unread: true });
      else if (action === 'star') this.recordConfirmedMutation(id, version, { starred: true });
      else if (action === 'unstar') this.recordConfirmedMutation(id, version, { starred: false });
      else if (action === 'trash')
        this.recordConfirmedMutation(id, version, { trashed: true, starred: false });

      const meta = this.mailMeta.get(id);
      if (!meta?.folderId) {
        if (action === 'read' || action === 'unread' || action === 'trash') {
          unknownCountImpact = true;
        }
        continue;
      }
      if (action === 'read') {
        if (meta.unread) {
          meta.unread = false;
          if (isMailUnreadFolder(meta.folderId)) unreadDelta -= 1;
          addDelta(folderUnreadDeltas, meta.folderId, -1);
          if (meta.starred) addDelta(folderUnreadDeltas, 2, -1);
        }
      } else if (action === 'unread') {
        if (!meta.unread) {
          meta.unread = true;
          if (isMailUnreadFolder(meta.folderId)) unreadDelta += 1;
          addDelta(folderUnreadDeltas, meta.folderId, 1);
          if (meta.starred) addDelta(folderUnreadDeltas, 2, 1);
        }
      } else if (action === 'star') {
        if (!meta.starred) {
          meta.starred = true;
          addDelta(folderTotalDeltas, 2, 1);
          if (meta.unread) addDelta(folderUnreadDeltas, 2, 1);
        }
      } else if (action === 'unstar') {
        if (meta.starred) {
          meta.starred = false;
          addDelta(folderTotalDeltas, 2, -1);
          if (meta.unread) addDelta(folderUnreadDeltas, 2, -1);
        }
      } else if (action === 'trash') {
        if (meta.folderId !== 5) {
          addDelta(folderTotalDeltas, meta.folderId, -1);
          addDelta(folderTotalDeltas, 5, 1);
          if (meta.unread) {
            if (isMailUnreadFolder(meta.folderId)) unreadDelta -= 1;
            addDelta(folderUnreadDeltas, meta.folderId, -1);
            addDelta(folderUnreadDeltas, 5, 1);
          }
          if (meta.starred) {
            addDelta(folderTotalDeltas, 2, -1);
            if (meta.unread) addDelta(folderUnreadDeltas, 2, -1);
            meta.starred = false;
          }
          meta.folderId = 5;
        }
      }
    }

    if (this.cachedFolders && (folderUnreadDeltas.size > 0 || folderTotalDeltas.size > 0)) {
      this.cachedFolders = this.cachedFolders.map((folder) => {
        const nextUnread = Math.max(0, folder.unread + (folderUnreadDeltas.get(folder.id) ?? 0));
        const nextTotal = Math.max(0, folder.total + (folderTotalDeltas.get(folder.id) ?? 0));
        return nextUnread === folder.unread && nextTotal === folder.total
          ? folder
          : { ...folder, unread: nextUnread, total: nextTotal };
      });
    }

    const previousPending = this.status().unreadPending;
    const nextUnread = Math.max(0, this.state.unread + unreadDelta);
    if (nextUnread > 0) this.pendingUnread.clear();
    const unreadChanged = nextUnread !== this.state.unread;
    const pendingChanged = previousPending !== (nextUnread === 0 && this.pendingUnread.size > 0);
    if (unreadChanged || pendingChanged) {
      this.update({ unread: nextUnread }, version);
    }

    this.events.emit('change', {
      type: 'mutation',
      mutation: {
        action,
        ids,
        ...(this.cachedFolders ? { folders: this.cloneFolders(this.cachedFolders) } : {}),
      },
      version,
      epoch: this.instanceEpoch,
    });
    // 缺乏可靠前态（例如未加载列表就从外部入口读信）时仍发出 changed 供列表/文件夹对账。
    if (unknownCountImpact) this.events.emit('change', { type: 'changed' });
  }

  private async scoped<T>(run: (auth: MailAuth) => Promise<T>, writeResult = false): Promise<T> {
    if (!this.allowOnline()) throw new MailFailure('auth', '本次运行尚未启用 QQ 在线能力。');
    if (this.closed) throw new MailFailure('auth', '邮箱会话已关闭。');
    const auth = this.auth;
    let result: T;
    try {
      result = await run(auth);
    } catch (error) {
      if (
        auth === this.auth &&
        error instanceof MailFailure &&
        error.businessCode === MAIL_VERIFICATION_REQUIRED
      ) {
        this.verificationBlocked = true;
        this.pendingCredentials = false;
        this.stopNotifications();
        this.update({ state: 'error', error: error.message });
      }
      throw error;
    }
    if (this.closed || !this.allowOnline() || this.auth !== auth)
      throw new MailFailure(
        writeResult ? 'unknown-send' : 'auth',
        writeResult
          ? '提交期间账号状态已变化，请先核对邮箱结果，不要直接重试。'
          : '邮箱账号状态已变化，请重新打开。',
      );
    return result;
  }

  private runAsUser<T>(fn: () => Promise<T>): Promise<T> {
    this.cancelPendingAutoConnect();
    return runWithOnlineRequestOrigin('user', fn);
  }

  async connect(signal?: AbortSignal): Promise<MailStatus> {
    return this.runAsUser(() => this.connectInternal(signal, 'user'));
  }

  private async connectInternal(
    signal: AbortSignal | undefined,
    origin: OnlineRequestOrigin,
  ): Promise<MailStatus> {
    if (!this.allowOnline()) throw new MailFailure('auth', '本次运行尚未启用 QQ 在线能力。');
    // 明确验证提示后只由手动连接恢复；后台入口已由 backgroundEnabled 拦住。
    this.verificationBlocked = false;
    if (this.auth.ready && this.state.state === 'ready') return this.status();
    const previousState = this.state.state;
    const previousError = this.state.error;
    this.update({ state: 'connecting', error: null });
    const auth = this.auth;
    try {
      await this.scoped((current) => current.connect(signal));
      this.update({ state: 'ready', error: null });
      try {
        await this.syncNotice(true, signal);
      } catch {
        if (this.auth === auth) this.update({ error: '邮箱已连接，提醒同步暂不可用。' });
      }
      if (this.backgroundEnabled)
        await this.openSocket().catch(() => this.scheduleNoticeRecovery());
      return this.status();
    } catch (error) {
      if (origin === 'auto' && error instanceof AutoOnlineCircuitOpenError) {
        if (this.auth === auth && this.state.state === 'connecting') {
          this.update({ state: previousState, error: previousError });
        }
        throw error;
      }
      if (this.auth === auth)
        this.update({
          state: 'error',
          error: error instanceof MailFailure ? error.message : '邮箱连接失败，请重试。',
        });
      this.scheduleNoticeRecovery();
      throw error instanceof MailFailure
        ? error
        : new MailFailure('auth', '邮箱连接失败，请重试。');
    }
  }

  async folders(signal?: AbortSignal): Promise<MailFolder[]> {
    return this.runAsUser(async () => {
      const auth = this.auth;
      const startedVersion = this.stateVersion;
      const startedAt = Date.now();
      const { folders, mailboxUnread } = await this.scoped(async (current) => {
        const body = await current.cgi('/list/folderlist', {}, { signal });
        return {
          folders: mailFolders(body.list),
          mailboxUnread: mailUnreadCount(body.list),
        };
      });
      if (mailboxUnread !== null) {
        // 直接复用本次文件夹权威响应更新未读和侧栏计数，不再额外等待 refreshUnread() 发起重复请求。
        if (startedVersion === this.stateVersion && this.auth === auth) {
          const syncVersion = ++this.noticeSyncVersion;
          const version = ++this.stateVersion;
          const zeroCountAt = mailboxUnread === 0 ? startedAt : null;
          if (mailboxUnread > 0) this.pendingUnread.clear();
          else if (zeroCountAt !== null) {
            for (const [id, expires] of this.pendingUnread)
              if (expires <= zeroCountAt && isMailThreadId(id)) this.pendingUnread.delete(id);
          }
          const foldersChanged = !this.sameFolders(this.cachedFolders, folders);
          this.cachedFolders = this.cloneFolders(folders);
          const statusChanged =
            mailboxUnread !== this.state.unread ||
            this.state.state !== 'ready' ||
            this.state.error !== null;
          this.state = {
            ...this.state,
            state: 'ready',
            error: null,
            unread: mailboxUnread,
            lastSync: Date.now(),
          };
          if (statusChanged || foldersChanged) {
            this.events.emit('change', { type: 'status', status: this.status() });
          }
          if (foldersChanged) {
            this.events.emit('change', {
              type: 'folders',
              folders: this.cloneFolders(folders),
              version,
              epoch: this.instanceEpoch,
            });
          }
          this.checkAllReadIfNeeded(auth, mailboxUnread);
          void this.syncNoticeReads(syncVersion, zeroCountAt, signal);
          return this.cloneFolders(folders);
        }
        // 请求期间已有更新的写操作或同步落地：拒绝用旧响应覆盖新状态。
        return this.cachedFolders ? this.cloneFolders(this.cachedFolders) : folders;
      }
      // 响应缺失收件箱或未读字段时不能伪装成零未读，回退到补查。
      return this.scoped(async () => {
        await this.refreshUnread(signal);
        return folders;
      });
    });
  }

  async list(input: MailListInput, signal?: AbortSignal): Promise<MailPage> {
    return this.runAsUser(async () => {
      const startedVersion = this.stateVersion;
      const size = Math.min(100, Math.max(1, input.pageSize ?? MAIL_PAGE_SIZE));
      const func =
        input.folderId === 2
          ? 2
          : input.folderId === 4000
            ? 7
            : input.folderId > 4000 && input.folderId <= 4064
              ? 3
              : input.folderId === 2000
                ? 6
                : 1;
      const keyword = input.keyword?.trim();
      const body = await this.scoped((auth) =>
        auth.cgi(
          keyword ? '/list/search' : '/list/maillist',
          {
            func: keyword ? undefined : func,
            dir: keyword ? undefined : input.folderId,
            dirid: keyword ? undefined : input.folderId,
            keyword,
            page_now: input.page,
            page_size: size,
            sort_type: 1,
            sort_direction: 1,
            only_unread: keyword ? undefined : input.unreadOnly || undefined,
            unread_flag: keyword && input.unreadOnly ? 1 : undefined,
            enable_topmail: true,
          },
          { signal },
        ),
      );
      const rawRows = items(body.list)
        .map(mailSummary)
        .filter((entry) => entry.id);
      const rows: MailSummary[] = [];
      for (const entry of rawRows) {
        const newer = this.confirmedMutations.get(entry.id);
        if (newer && newer.version > startedVersion) {
          if (newer.trashed && input.folderId !== 5) continue;
          const patched: MailSummary = {
            ...entry,
            ...(newer.unread !== undefined ? { unread: newer.unread } : {}),
            ...(newer.starred !== undefined ? { starred: newer.starred } : {}),
          };
          if (input.unreadOnly && !patched.unread) continue;
          if (input.folderId === 2 && !patched.starred) continue;
          rows.push(patched);
        } else {
          rows.push(entry);
          const folderId =
            entry.folderId ||
            (input.folderId !== 2 && !(input.folderId >= 4000 && input.folderId <= 4064)
              ? input.folderId
              : 0);
          if (folderId) {
            this.rememberMeta(entry.id, {
              folderId,
              unread: entry.unread,
              starred: entry.starred,
            });
          }
        }
      }
      const key = `${keyword ?? input.folderId}:${Boolean(input.unreadOnly)}`;
      const reportedTotal = input.unreadOnly && !keyword ? body.unread_num : body.total_num;
      if (reportedTotal !== undefined) this.totals.set(key, count(reportedTotal));
      if (this.totals.size > 100) {
        const first = this.totals.keys().next().value;
        if (first) this.totals.delete(first);
      }
      const total = this.totals.get(key) ?? rows.length;
      this.update({ state: 'ready', error: null, lastSync: Date.now() });
      return {
        items: rows,
        page: input.page,
        total,
        unread: count(body.unread_num),
        hasMore:
          reportedTotal === undefined && !this.totals.has(key)
            ? rows.length >= size
            : (input.page + 1) * size < total,
      };
    });
  }

  async unreadIds(signal?: AbortSignal): Promise<string[]> {
    return this.runAsUser(() =>
      this.scoped(async () => {
        const unread = new Set<string>();
        const threads = new Set<string>();
        const collect = (item: MailSummary) => {
          if (isMailThreadId(item.id)) threads.add(item.id);
          else if (item.unread) unread.add(item.id);
        };
        for (const folder of await this.folders(signal)) {
          // 星标和标签是聚合入口，实际邮件从所属文件夹取得。
          if (folder.id === 2 || (folder.id >= 4000 && folder.id <= 4064)) continue;
          if (folder.locked) {
            if (folder.unread > 0)
              throw new MailFailure('business', '有未读邮件位于加锁文件夹，请解锁后重试。');
            continue;
          }
          const listed = new Set<string>();
          for (let page = 0; ; page++) {
            signal?.throwIfAborted();
            const result = await this.list(
              { folderId: folder.id, page, pageSize: 100, unreadOnly: true },
              signal,
            );
            const before = listed.size;
            for (const item of result.items) {
              if (listed.has(item.id)) continue;
              listed.add(item.id);
              collect(item);
            }
            if (!result.hasMore || !result.items.length) break;
            if (listed.size === before)
              throw new MailFailure('business', '未读邮件分页未能继续，请重新统计。');
          }
        }
        for (const id of threads) {
          signal?.throwIfAborted();
          const detail = await this.read(id, signal, false);
          for (const item of detail.thread ?? []) collect(item);
        }
        return [...unread];
      }),
    );
  }

  private async fetchMailItem(id: string, mode: 'body' | 'metadata', signal?: AbortSignal) {
    const groupBody = mode === 'body' && id.startsWith('@');
    // 官方简要详情使用 func=6；正文接口可能推进已读状态。
    const func = mode === 'metadata' ? 6 : groupBody ? 0 : 1;
    const body = await this.scoped((auth) =>
      auth.cgi(
        groupBody ? '/groupmail/readmail' : '/read/readmail',
        { mailid: id, func },
        { signal },
      ),
    );
    const entry = object(body.item);
    if (text(entry.ret) !== '0')
      throw new MailFailure('business', '邮件已删除、不可访问或需要额外验证。', text(entry.ret));
    return entry;
  }

  /** 正文接口可能在 QQ 邮箱服务端推进已读，预览只使用简要详情接口。 */
  async preview(
    id: string,
    signal?: AbortSignal,
  ): Promise<MailDetail & { bodyAvailable: boolean }> {
    return this.runAsUser(async () => {
      if (isMailThreadId(id))
        return { ...(await this.read(id, signal, false)), bodyAvailable: false };
      const entry = await this.fetchMailItem(id, 'metadata', signal);
      return {
        ...(await this.mailDetail(entry, id)),
        bodyAvailable: typeof entry.content === 'string',
      };
    });
  }

  private async mailDetail(entry: MailObject, id: string): Promise<MailDetail> {
    const html = await this.scoped((auth) =>
      auth.redact(protectMailHtml(text(entry.content), this.attachments)),
    );
    return {
      ...mailSummary(entry),
      html,
      replyTo: entry.replyto ? mailAddress(entry.replyto) : null,
      attachments: this.attachments.fromMessage(entry, id),
    };
  }

  async read(id: string, signal?: AbortSignal, markRead = true): Promise<MailDetail> {
    return this.runAsUser(async () => {
      if (isMailThreadId(id)) {
        const match = /^C(\d+)T(.+)$/.exec(id);
        if (!match) throw new MailFailure('business', '会话邮件标识无效。');
        const body = await this.scoped((auth) =>
          auth.cgi('/list/collo_maillist', { dirid: Number(match[1]), tid: match[2] }, { signal }),
        );
        if (!body.colloinfo) throw new MailFailure('business', '会话邮件已删除或不可访问。');
        return {
          ...mailSummary(body.colloinfo),
          id,
          html: '',
          replyTo: null,
          attachments: [],
          thread: items(body.sublist)
            .map(mailSummary)
            .filter((item) => item.id),
        };
      }
      const knownBefore = this.mailMeta.get(id);
      const entry = await this.fetchMailItem(id, 'body', signal);
      const detail = await this.mailDetail(entry, id);
      const folderId = detail.folderId || knownBefore?.folderId || 0;
      if (folderId) {
        // 正文接口可能已在服务端先翻转为已读，优先保留打开前已知的未读前态供确认扣数。
        this.rememberMeta(id, {
          folderId,
          unread: knownBefore ? knownBefore.unread : detail.unread,
          starred: knownBefore ? knownBefore.starred || detail.starred : detail.starred,
        });
      }
      if (markRead) {
        await this.action([id], 'read', signal);
        detail.unread = false;
      }
      return detail;
    });
  }

  async action(ids: string[], action: MailAction, signal?: AbortSignal): Promise<void> {
    return this.runAsUser(async () => {
      if (action === 'read') return this.markRead(ids, signal);
      await this.manage(ids, action, signal);
      if (action === 'trash') this.clearPendingUnread(ids);
      this.applyConfirmedMutation(ids, action);
      if (action === 'unread' || action === 'trash') void this.refreshUnread(signal);
    });
  }

  private async manage(ids: string[], action: MailAction, signal?: AbortSignal): Promise<void> {
    const funcs: Record<MailAction, number> = { read: 4, unread: 5, star: 6, unstar: 7, trash: 1 };
    await this.scoped(async (auth) => {
      await auth.cgi('/mgr/mailmgr', { mailid: ids, func: funcs[action] }, { signal, write: true });
    });
  }

  private async markRead(ids: string[], signal?: AbortSignal): Promise<void> {
    const auth = this.auth;
    const confirmedIds: string[] = [];
    try {
      while (confirmedIds.length < ids.length) {
        signal?.throwIfAborted();
        if (this.auth !== auth) throw new MailFailure('auth', '邮箱账号状态已变化，请重新打开。');
        const batch = ids.slice(confirmedIds.length, confirmedIds.length + 100);
        await this.manage(batch, 'read', signal);
        confirmedIds.push(...batch);
        // 防止排队中的推送或提醒查询再次提示刚读过的邮件。
        this.confirmNoticeReads(batch);
      }
    } catch (error) {
      if (!confirmedIds.length) throw error;
      throw new MailFailure(
        'business',
        `已确认 ${confirmedIds.length} 封邮件标为已读，另有 ${ids.length - confirmedIds.length} 封尚未确认。请重新统计后重试。`,
      );
    } finally {
      if (confirmedIds.length && this.auth === auth) {
        this.checkAllRead = Boolean(this.onAllRead);
        this.applyConfirmedMutation(confirmedIds, 'read');
        void this.refreshUnread();
      }
    }
  }

  private async refreshUnread(signal?: AbortSignal): Promise<void> {
    try {
      await this.syncNotice(false, signal);
    } catch {
      // 补刷失败不改变已成功的读信或标记结果，保留上次计数等待后续同步。
      this.scheduleNoticeRecovery();
    }
  }

  async send(
    input: MailComposeInput,
    draft = false,
    signal?: AbortSignal,
  ): Promise<{ id: string; messageId: string }> {
    return this.runAsUser(async () => {
      if (this.sending) throw new MailFailure('business', '当前邮件正在提交，请等待结果。');
      const sender: MailAddress = { email: `${this.uin}@qq.com`, name: '' };
      const params = composeMailForm(input, sender, draft);
      const attachments = this.attachments.sendParams(input.attachments);
      params.attachment = attachments.normal;
      params.big_attachment = attachments.big;
      this.sending = true;
      try {
        const body = await this.scoped(
          (auth) => auth.cgi('/send/sendmail', params, { signal, write: true }),
          true,
        );
        const id = text(body.mailid),
          messageId = text(body.messageid);
        if (!id && !messageId)
          throw new MailFailure(
            'unknown-send',
            '邮箱未返回提交结果，请先检查草稿箱或已发送，不要直接重试。',
          );
        this.events.emit('change', { type: 'changed' });
        return { id, messageId };
      } catch (error) {
        if (!(error instanceof MailFailure) || error.kind === 'network')
          throw new MailFailure(
            'unknown-send',
            draft
              ? '草稿保存结果未知，请先刷新草稿箱确认。'
              : '发送结果未知，请先检查已发送邮件，不要直接重发。',
          );
        throw error;
      } finally {
        this.sending = false;
      }
    });
  }

  private async transfer<T>(
    run: (auth: MailAuth, signal: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    return this.runAsUser(async () => {
      if (this.transfers.size >= 4) throw new MailFailure('business', '请等待当前附件传输完成。');
      const controller = new AbortController();
      this.transfers.add(controller);
      try {
        return await this.scoped((auth) =>
          run(auth, signal ? AbortSignal.any([signal, controller.signal]) : controller.signal),
        );
      } finally {
        this.transfers.delete(controller);
      }
    });
  }

  async upload(path: string, signal?: AbortSignal): Promise<MailAttachment> {
    return this.transfer(
      (auth, active) => uploadMailFile(auth, this.attachments, path, active),
      signal,
    );
  }

  async download(
    id: string,
    path: string,
    signal?: AbortSignal,
    maxBytes?: number,
    onProgress?: (received: number, total?: number) => void,
  ): Promise<void> {
    await this.transfer(
      (auth, active) =>
        downloadMailFile(auth, this.attachments, id, path, active, undefined, maxBytes, onProgress),
      signal,
    );
  }

  async image(id: string, signal?: AbortSignal): Promise<{ mime: string; base64: string }> {
    return this.transfer(
      (auth, active) => loadMailInlineImage(auth, this.attachments, id, active),
      signal,
    );
  }

  async setNotifications(enabled: boolean): Promise<MailStatus> {
    return this.runAsUser(async () => {
      this.backgroundStopped = false;
      this.update({ notifications: enabled });
      if (!this.backgroundEnabled) this.stopNotifications();
      else {
        await this.connect();
        try {
          await this.syncNotice(true);
        } catch {
          this.update({ error: '提醒查询暂不可用，正在使用实时连接。' });
          this.scheduleNoticeRecovery();
        }
        await this.openSocket().catch(() => this.scheduleNoticeRecovery());
      }
      return this.status();
    });
  }

  private announce(notice: MailNotice): void {
    if (this.closed || !this.state.notifications) return;
    this.events.emit('change', { type: 'new-mail', notice });
    try {
      if (this.onNotice?.(notice) === true && this.onRead && !isMailThreadId(notice.id)) {
        this.pendingNoticeReads.add(notice.id);
        if (this.pendingNoticeReads.size > 2000)
          this.pendingNoticeReads.delete(this.pendingNoticeReads.values().next().value!);
      }
    } catch {
      /* 系统通知失败不影响同步。 */
    }
  }

  private rememberPendingUnread(notice: MailNotice): void {
    if (!this.showUnread || !isMailUnreadFolder(notice.folderId)) return;
    this.pendingUnread.set(notice.id, Date.now() + NEW_MAIL_COUNT_GRACE_MS);
    if (this.pendingUnread.size > 2000)
      this.pendingUnread.delete(this.pendingUnread.keys().next().value!);
  }

  private clearPendingUnread(ids: string[]): void {
    const previous = this.status().unreadPending;
    for (const id of ids) this.pendingUnread.delete(id);
    if (previous !== this.status().unreadPending) this.update({});
  }

  private confirmNoticeReads(ids: string[]): void {
    this.clearPendingUnread(ids);
    for (const id of ids) {
      this.pendingNoticeReads.delete(id);
      this.cursor.remember(id);
    }
    try {
      this.onRead?.(ids);
    } catch {
      /* 横幅更新失败不影响已确认的已读状态。 */
    }
  }

  private async syncNoticeReads(
    version: number,
    zeroCountAt: number | null,
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.checkingNoticeReads) return;
    const pendingUnread = this.status().unreadPending ? this.pendingUnread.keys() : [];
    const ids = [...new Set([...pendingUnread, ...this.pendingNoticeReads])]
      .filter((id) => !isMailThreadId(id))
      .slice(0, 4);
    if (!ids.length) return;
    this.checkingNoticeReads = true;
    const auth = this.auth;
    try {
      // 轮转少量待核对邮件，复用只读查询。缺少已读字段时继续等待确认。
      for (const id of ids) {
        if (this.pendingNoticeReads.delete(id)) this.pendingNoticeReads.add(id);
        const expires = this.pendingUnread.get(id);
        if (expires !== undefined) {
          this.pendingUnread.delete(id);
          this.pendingUnread.set(id, expires);
        }
      }
      const results = await Promise.allSettled(
        ids.map(async (id) => {
          const entry = await this.fetchMailItem(id, 'metadata', signal);
          const info = object(entry.info);
          return text(info.emailid ?? entry.emailid) === id
            ? parseMailUnread(info.unread ?? entry.unread)
            : null;
        }),
      );
      if (
        this.closed ||
        signal?.aborted ||
        this.auth !== auth ||
        this.noticeSyncVersion !== version
      )
        return;
      const read: string[] = [];
      const expired: string[] = [];
      for (const [index, id] of ids.entries()) {
        const result = results[index];
        const unread = result?.status === 'fulfilled' ? result.value : null;
        if (unread === 0) {
          if (this.pendingNoticeReads.has(id) || this.pendingUnread.has(id)) read.push(id);
        } else if (unread === null && zeroCountAt !== null) {
          const expires = this.pendingUnread.get(id);
          if (expires !== undefined && expires <= zeroCountAt) expired.push(id);
        }
      }
      this.clearPendingUnread(expired);
      if (read.length) {
        this.confirmNoticeReads(read);
        this.events.emit('change', { type: 'changed' });
      }
    } finally {
      this.checkingNoticeReads = false;
    }
  }

  private async syncNotice(prime: boolean, signal?: AbortSignal): Promise<void> {
    const auth = this.auth;
    const version = ++this.noticeSyncVersion;
    const startedAt = Date.now();
    const body = await this.scoped((current) => current.notificationQuery(signal));
    // 页面刷新、推送、本地确认写操作和后台轮询可能重叠，旧响应不能覆盖较新的状态。
    if (version !== this.noticeSyncVersion || this.auth !== auth) return;
    const notices = items(body.newmaillist).map((value) => {
      const entry = object(value);
      const sender = object(entry.senderinfo ?? entry.sender_info);
      return {
        id: text(entry.mailid),
        subject: text(entry.subject),
        sender: text(sender.sendername ?? sender.sender_name ?? entry.sendername),
        folderId: count(entry.mailboxid ?? entry.mailbox_id) || 1,
      };
    });
    const unread = parseMailUnread(body.unread) ?? this.state.unread;
    const changed = unread !== this.state.unread;
    const newNotices: MailNotice[] = [];
    // 未取得提醒列表时保留游标，恢复后再建立基线或继续去重。
    if (body.notificationUnavailable !== true) {
      if (prime || !this.noticeQueryPrimed) {
        this.cursor.prime(notices.map((entry) => entry.id));
        this.noticeQueryPrimed = true;
      } else
        for (const notice of notices) if (this.cursor.accept(notice.id)) newNotices.push(notice);
    }
    const zeroCountAt = body.mailboxUnread === 0 ? startedAt : null;
    if (unread > 0) this.pendingUnread.clear();
    else {
      for (const notice of newNotices) this.rememberPendingUnread(notice);
      // 会话邮件没有单封已读状态，等待稍后的邮箱总数确认。
      if (zeroCountAt !== null)
        for (const [id, expires] of this.pendingUnread)
          if (expires <= zeroCountAt && isMailThreadId(id)) this.pendingUnread.delete(id);
    }
    const eventVersion = ++this.stateVersion;
    const incomingFolders = Array.isArray(body.folders) ? (body.folders as MailFolder[]) : null;
    const foldersChanged = Boolean(
      incomingFolders && !this.sameFolders(this.cachedFolders, incomingFolders),
    );
    if (incomingFolders) this.cachedFolders = this.cloneFolders(incomingFolders);
    this.update(
      {
        state: 'ready',
        error: body.notificationUnavailable === true ? '邮箱已连接，提醒同步暂不可用。' : null,
        unread,
        lastSync: Date.now(),
      },
      eventVersion,
    );
    if (incomingFolders && foldersChanged) {
      this.events.emit('change', {
        type: 'folders',
        folders: this.cloneFolders(incomingFolders),
        version: eventVersion,
        epoch: this.instanceEpoch,
      });
    }
    for (const notice of newNotices) this.announce(notice);
    if (typeof body.mailboxUnread === 'number') {
      this.checkAllReadIfNeeded(auth, body.mailboxUnread);
    }
    // 列表失效与横幅提醒独立；相同结果不再触发文件夹补查，避免刷新循环。
    if (!prime && (changed || newNotices.length)) this.events.emit('change', { type: 'changed' });
    if (this.recoveryTimer) {
      clearTimeout(this.recoveryTimer);
      this.recoveryTimer = null;
    }
    this.recoveryAttempt = 0;
    this.scheduleNextPoll();
    void this.syncNoticeReads(version, zeroCountAt, signal);
  }

  private effectivePollIntervalMs(): number {
    const hasPendingReadCheck = this.pendingUnread.size > 0 || this.pendingNoticeReads.size > 0;
    const minutes =
      this.socketConnected && !hasPendingReadCheck
        ? Math.max(this.pollIntervalMinutes, LIVE_SOCKET_RECONCILE_MIN_MINUTES)
        : this.pollIntervalMinutes;
    return minutes * 60_000;
  }

  private scheduleNextPoll(): void {
    if (!this.backgroundEnabled || this.recoveryTimer) return;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      this.runAutoNoticeSync();
    }, this.effectivePollIntervalMs());
    this.pollTimer.unref();
  }

  private runAutoNoticeSync(): void {
    void runWithOnlineRequestOrigin('auto', () => this.syncNotice(false)).catch((error) => {
      if (error instanceof AutoOnlineCircuitOpenError) {
        this.scheduleNoticeRecovery(
          Math.max(this.pollIntervalMinutes * 60_000, error.retryAfterMs),
          true,
        );
        return;
      }
      this.scheduleNoticeRecovery();
    });
  }

  private scheduleNoticeRecovery(delayMs?: number, replace = false): void {
    if (!this.backgroundEnabled) return;
    if (this.recoveryTimer) {
      if (!replace) return;
      clearTimeout(this.recoveryTimer);
      this.recoveryTimer = null;
    }
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    const baseMs = this.pollIntervalMinutes * 60_000;
    const waitMs =
      delayMs !== undefined && Number.isFinite(delayMs) && delayMs >= 0
        ? Math.floor(delayMs)
        : Math.min(MAX_RECOVERY_BACKOFF_MS, baseMs * 2 ** Math.min(5, this.recoveryAttempt++));
    this.recoveryTimer = setTimeout(() => {
      this.recoveryTimer = null;
      this.runBackgroundConnect();
    }, waitMs);
    this.recoveryTimer.unref();
  }

  private async openSocket(): Promise<void> {
    if (!this.backgroundEnabled || this.socket) return;
    const auth = this.auth;
    const credentials = await this.scoped((current) =>
      current.socketCredentials(this.cursor.sequence),
    );
    if (auth !== this.auth || !this.backgroundEnabled || this.socket) return;
    const wsHeaders = auth.identityProfile().headers('websocket', {
      origin: 'https://wx.mail.qq.com',
    });
    const socket = this.socketFactory({
      headers: {
        ...wsHeaders,
        ...(credentials.cookie ? { Cookie: credentials.cookie } : {}),
      },
      handshakeTimeout: 10_000,
      maxPayload: 512 * 1024,
      perMessageDeflate: true,
    });
    this.socket = socket;
    socket.on('open', () => {
      // 不在 open 时重置 reconnectAttempt 或标记实时通道活跃，防止服务端接受握手后拒帧导致 5s 死循环与轮询饿死。
      if (this.socket === socket && this.backgroundEnabled) socket.send(credentials.frame);
      else socket.close();
    });
    socket.on('message', (bytes) => {
      if (this.socket !== socket || this.closed) return;
      try {
        const event = decodeMailSocketFrame(bytes.toString());
        const wasConnected = this.socketConnected;
        this.socketConnected = true;
        this.reconnectAttempt = 0;
        if (event.kind === 'baseline') {
          const sequenceChanged =
            this.cursor.sequence > 0 && event.sequence !== this.cursor.sequence;
          this.cursor.sequence = event.sequence;
          if (!this.cursor.primed) this.cursor.prime([]);
          if (sequenceChanged) {
            this.noticeSyncVersion++;
            this.events.emit('change', { type: 'changed' });
            this.runAutoNoticeSync();
          } else if (!wasConnected && this.pollTimer) {
            // 收到首个有效协议帧后确认实时通道活跃，再将已有短周期保底轮询拉长（不覆盖恢复定时器）。
            this.scheduleNextPoll();
          }
        } else if (
          event.kind === 'changed' ||
          event.sequence === 0 ||
          event.sequence > this.cursor.sequence
        ) {
          this.cursor.sequence = Math.max(this.cursor.sequence, event.sequence);
          this.noticeSyncVersion++;
          if (event.kind === 'mail' && this.cursor.accept(event.notice.id)) {
            const previous = this.status().unreadPending;
            this.rememberPendingUnread(event.notice);
            if (previous !== this.status().unreadPending) this.update({}, ++this.stateVersion);
            this.announce(event.notice);
          }
          this.events.emit('change', { type: 'changed' });
          this.runAutoNoticeSync();
        } else if (!wasConnected && this.pollTimer) {
          this.scheduleNextPoll();
        }
      } catch {
        socket.close();
      }
    });
    socket.on('error', () => {
      /* 底层错误可能含请求信息，由 close 分支统一恢复。 */
    });
    socket.on('close', () => {
      if (this.socket !== socket) return;
      const wasConnected = this.socketConnected;
      this.socket = null;
      this.socketConnected = false;
      if (!this.backgroundEnabled) return;
      // 实时通道断开时仅在当前处于普通轮询态时恢复降级轮询间隔，不覆盖恢复退避定时器。
      if (wasConnected && this.pollTimer) this.scheduleNextPoll();
      const delay = Math.min(300_000, 5000 * 2 ** Math.min(6, this.reconnectAttempt++));
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        void runWithOnlineRequestOrigin('auto', () => this.openSocket()).catch((error) => {
          if (error instanceof AutoOnlineCircuitOpenError) {
            this.scheduleNoticeRecovery(
              Math.max(delay, this.pollIntervalMinutes * 60_000, error.retryAfterMs),
              true,
            );
            return;
          }
          this.scheduleNoticeRecovery();
        });
      }, delay);
      this.reconnectTimer.unref();
    });
  }

  private stopNotifications(): void {
    this.stabilityScheduler.cancelAll();
    if (this.pollTimer) clearTimeout(this.pollTimer);
    if (this.recoveryTimer) clearTimeout(this.recoveryTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.pollTimer = this.recoveryTimer = this.reconnectTimer = null;
    this.socketConnected = false;
    this.recoveryAttempt = 0;
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      socket.removeAllListeners();
      socket.on('error', () => {});
      socket.terminate();
    }
  }

  /** 运行态失活只释放网络会话，不改变用户的提醒/后台偏好。 */
  suspendOnline(): void {
    if (this.closed) return;
    this.noticeSyncVersion++;
    this.stateVersion++;
    this.checkAllRead = false;
    this.pendingCredentials = false;
    this.cachedFolders = null;
    this.mailMeta.clear();
    this.confirmedMutations.clear();
    this.stopNotifications();
    for (const transfer of this.transfers) transfer.abort();
    this.auth.dispose();
    this.auth = this.makeAuth();
    this.update({ state: 'disconnected', error: null }, this.stateVersion);
  }

  disconnect(): void {
    if (this.closed) return;
    this.noticeSyncVersion++;
    this.stateVersion++;
    this.checkAllRead = false;
    this.backgroundStopped = true;
    this.pendingCredentials = false;
    this.stopNotifications();
    for (const transfer of this.transfers) transfer.abort();
    this.auth.dispose();
    this.auth = this.makeAuth();
    this.attachments.clear();
    this.totals.clear();
    this.cachedFolders = null;
    this.mailMeta.clear();
    this.confirmedMutations.clear();
    this.pendingNoticeReads.clear();
    this.pendingUnread.clear();
    this.cursor = new MailNoticeCursor();
    this.noticeQueryPrimed = false;
    this.update(
      {
        state: 'disconnected',
        unread: 0,
        notifications: false,
        error: null,
        lastSync: null,
      },
      this.stateVersion,
    );
  }

  dispose(): void {
    this.closed = true;
    this.noticeSyncVersion++;
    this.stateVersion++;
    this.stopNotifications();
    for (const transfer of this.transfers) transfer.abort();
    this.auth.dispose();
    this.attachments.clear();
    this.totals.clear();
    this.cachedFolders = null;
    this.mailMeta.clear();
    this.confirmedMutations.clear();
    this.events.removeAllListeners();
  }
}
