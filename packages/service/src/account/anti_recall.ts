/**
 * 防撤回配置与运行状态。三种保护方式共用会话名单，原有配置迁移为数据库触发器方式。
 * WeQ 原文副本按账号来源持久保存，数据库监听与代理推送汇入同一撤回记录。
 * 保存配置不改数据库；只在用户明确安装或移除时应用触发器。
 */

import { createHash } from 'node:crypto';
import {
  QqDb,
  AntiRecallDb,
  compareAntiRecallRules,
  expectedAntiRecallTriggers,
  withDatabaseSignal,
  withDatabasePriority,
  withDatabaseWorkload,
  withDatabaseReadBudget,
  waitForDatabaseQuiet,
  waitForDatabaseWritable,
  assertDatabaseWritable,
  databaseUnderMaintenance,
  qqDatabaseReadOnly,
  withQqDatabaseWrite,
  type AntiRecallTarget,
  type AntiRecallInstalledTrigger,
  type AntiRecallRuleStatus,
  type AntiRecallTriggerInfo,
  type RecallBaseline,
  type RecallConvSummary,
  type RecallCursor,
  type RecallLogRow,
  type StorageOptimizationListener,
} from '@weq/db';
import { isDatalineUid } from '@weq/codec';
import { type AccountSession, algoFor } from '@weq/account';
import type { Platform } from '@weq/platform';
import { JsonStore } from '../common/json_store';
import type { PreferencePersistence } from '../common/shared_preferences';
import { DbWatchService, type DbWatchHandle, type DbWatchTask } from './db_watch';
import { RecallArchive } from './recall_archive';
import { createNtMsgDbHook, type NtMsgHookOptions } from './nt_msg_hook';
import type { GapFetchedMessage } from './gap_history';
import { getLogger, logErrorContext } from '../common/logger';
import { DEFAULT_NOTIFICATION_EVENTS } from '../common/notification_settings';

const logger = getLogger().child({ scope: 'anti-recall' });
const SNAPSHOT_SCAN_INTERVAL_MS = 5_000;
const RECALL_DRAIN_BACKOFF_MS = 5_000;
/** Multiple windows and the settings page share the same per-source schema read. */
const TRIGGER_CHECK_INTERVAL_MS = 60_000;
const TRIGGER_READ_COALESCE_MS = 2_000;
const INDEX_RETRY_MS = 5 * 60_000;
let lastTriggerRevision = Date.now();

/** Persisted anti-recall config for one account. */
export type AntiRecallMethod = 'weq' | 'proxy' | 'database';

export interface AntiRecallConfig {
  method?: AntiRecallMethod;
  /** 期望的保护开关；关闭时停止 WeQ 收集和代理过滤。 */
  enabled: boolean;
  /**
   * `'selected'` — only `targets` are protected.
   * `'all'` (default) — every conversation is protected (永久全选，不做会话筛选);
   * `targets` is ignored while this mode is active, but kept in the config so
   * switching back to `'selected'` restores the prior selection.
   */
  mode: 'selected' | 'all';
  /** 拦截后在本机 QQ 补插提示。 */
  recallTip?: boolean;
  /** 本人撤回自己的消息时不拦截：QQ 保留官方「重新编辑」，WeQ 用撤回日志的原稿继续显示原文。 */
  exemptSelfRecall?: boolean;
  /** Conversations the user chose to protect (used when `mode === 'selected'`). */
  targets: AntiRecallTarget[];
  /** 旧版通知总开关；宿主接入统一渠道后由当前渠道决定。 */
  notifyEnabled: boolean;
  /**
   * Conversations whose recalls raise a notification, keyed `${kind}:${id}`
   * (e.g. `group:12345`, `c2c:u_xxxx`). Independent of the protection set: a
   * conversation must be protected for recalls to be recorded at all, but which
   * of them *notify* is a separate, per-conversation choice.
   */
  notifyTargets: string[];
}

/** What the renderer needs to render the settings panel. */
export interface AntiRecallStatus extends AntiRecallConfig {
  settingsRevision?: number;
  /** Triggers from the last successful schema read. */
  installed: AntiRecallTriggerInfo[];
  databaseRules?: AntiRecallRuleStatus;
  triggerRevision?: number;
  triggerNotice?: ReturnType<typeof antiRecallTriggerNotice>;
  offlineSnapshot?: boolean;
  qqRunning: boolean;
  proxyConnected?: boolean;
  error?: string;
  applying?: boolean;
  restartSuggested?: boolean;
  databaseReadOnly?: boolean;
}

export type AntiRecallTriggerAction = 'install' | 'remove';

function antiRecallTriggerNotice(rules?: AntiRecallRuleStatus) {
  switch (rules?.state) {
    case 'residual':
      return { state: rules.state, action: 'remove' as const };
    case 'missing':
    case 'partial':
    case 'mismatch':
      return { state: rules.state, action: 'install' as const };
    default:
      return null;
  }
}

/** One intercepted recall handed to the injected notifier. */
export interface RecallNotifyEvent {
  kind: 'c2c' | 'group' | 'dataline';
  /** Conversation key: peer uid (c2c/dataline) or group code (group). */
  conv: string;
  msgId: string;
  senderUid: string;
  revokeUid: string;
  origSeq: string;
  recallTs: number;
  retained?: true;
}

export interface AntiRecallOptions {
  readOnly?: boolean;
  /** 离线备份即使同号，本机 QQ 也不会打开该数据库。 */
  offline?: boolean;
  archivePath?: string;
  messageWatch?: Pick<DbWatchService, 'mount'>;
  hookOptions?: NtMsgHookOptions;
  onArchiveChanged?: (message: GapFetchedMessage) => void;
  onStorageOptimization?: StorageOptimizationListener;
  preferences?: PreferencePersistence<AntiRecallConfig>;
  notificationsEnabled?: () => boolean;
  /** 可选自定义撤回通知范围判断；省略时回退至旧 `config.notifyTargets` 白名单。 */
  shouldNotify?: (event: RecallNotifyEvent, config: AntiRecallConfig) => boolean | Promise<boolean>;
  /** 可选判断当前是否存在可能触发撤回通知的目标；省略时检查 `config.notifyTargets.length > 0`。 */
  hasNotificationTargets?: (config: AntiRecallConfig) => boolean;
  onObservedRecall?: (event: RecallNotifyEvent) => void;
  /**
   * Raised for every newly-recorded recall in a conversation whose notification
   * switch is on. Implemented in the Electron main process (native notification
   * + click-to-jump); the service layer stays platform-free.
   */
  onRecall?: (event: RecallNotifyEvent) => void;
}

const DEFAULT_CONFIG: AntiRecallConfig = {
  enabled: false,
  recallTip: true,
  exemptSelfRecall: true,
  mode: 'all',
  method: 'database',
  targets: [],
  notifyEnabled: DEFAULT_NOTIFICATION_EVENTS.recall.system,
  notifyTargets: [],
};

export { DEFAULT_CONFIG as DEFAULT_ANTI_RECALL_CONFIG };

/** Conversation key used by {@link AntiRecallConfig.notifyTargets}. */
export function notifyKey(kind: string, id: string): string {
  return `${kind}:${id}`;
}

/**
 * 归一化一个 target 的 kind，修复前端对临时会话的误判。
 *
 * 真群号是纯数字，uid 一定是 `u_` 开头。有些临时会话（群临时会话/频道等）chatType
 * 名字里带 'GROUP'，却把 uid 存进 targetUid —— 前端可能把它错标成 group，塞进 group
 * 触发器的 40027(数字) IN 列表，导致永不命中、完全不受保护（已在真实库用
 * diag_dirty_conv.ts 证实这类会话消息都在 c2c_msg_table）。
 *
 * 这里兜底：id 以 `u_` 开头却标了 group 的，一律改回 c2c（走 40021）。既清洗历史脏
 * 配置（load 时自愈），也防前端漏网（setTargets 时再校一遍）。dataline 保持不动。
 */
function normalizeTarget(t: AntiRecallTarget): AntiRecallTarget {
  if (t.kind === 'group' && t.id.startsWith('u_')) {
    return { kind: 'c2c', id: t.id };
  }
  return { kind: t.kind, id: t.id };
}

export class AntiRecallService {
  /** 配置的整文件存储（内存态即真源，save() 原子落盘）。 */
  private readonly configStore: JsonStore<AntiRecallConfig>;
  /** nt_msg.db 的变更监听（只为「有新撤回记录」这一件事而挂）。 */
  private monitor: Pick<DbWatchService, 'mount'> | null = null;
  private monitorHandle: DbWatchHandle | null = null;
  private monitorReads: AbortController | null = null;
  private requestRecallDrain?: () => Promise<void>;
  private monitorGeneration = 0;
  private lifetimeAbort = new AbortController();
  private recallBaseline: Promise<void> | null = null;
  /** 记录最后一秒已交付的撤回，下一次读取仍包含这一秒。 */
  private lastRecall: RecallBaseline | null = null;
  readonly archive?: RecallArchive;
  private proxyConnected = false;
  private error = '';
  private proxyError = '';
  private restartQqPid: number | null = null;
  private installed?: AntiRecallInstalledTrigger[];
  private triggerRead?: Promise<void>;
  private hasTimeIndex?: boolean;
  private indexLogState?: string;
  private lastMessageDbChange = -Infinity;
  private indexTask?: Promise<void>;
  private nextIndexAttempt = 0;
  private indexRetry?: ReturnType<typeof setTimeout>;
  private lastTriggerRead = -Infinity;
  private applying = false;
  private triggerWrite?: Promise<void>;
  private triggerRevision = ++lastTriggerRevision;
  private ruleSnapshot?: {
    installed: AntiRecallInstalledTrigger[];
    config: AntiRecallConfig;
    rules: AntiRecallRuleStatus;
  };
  private snapshotScanPending = false;
  private snapshotScanTimer?: ReturnType<typeof setTimeout>;
  private nextSnapshotScanAt = 0;
  private snapshotBaselining = true;
  private readonly startedAtSeconds = Math.floor(Date.now() / 1000);
  private snapshotScan: Promise<void> | null = null;
  private readonly deliveredRecalls = new Set<string>();

  constructor(
    private readonly session: AccountSession,
    private readonly platform: Platform,
    storePath: string,
    private readonly opts: AntiRecallOptions = {},
  ) {
    this.configStore = new JsonStore(storePath, () => ({ ...DEFAULT_CONFIG }), {
      persistence: opts.preferences,
      strict: Boolean(opts.preferences),
      normalize: (raw) => {
        const parsed = (raw ?? {}) as Partial<AntiRecallConfig>;
        return {
          recallTip:
            typeof parsed.recallTip === 'boolean' ? parsed.recallTip : DEFAULT_CONFIG.recallTip,
          exemptSelfRecall:
            typeof parsed.exemptSelfRecall === 'boolean'
              ? parsed.exemptSelfRecall
              : DEFAULT_CONFIG.exemptSelfRecall,
          enabled: parsed.enabled === true,
          mode:
            parsed.mode === 'selected' || parsed.mode === 'all' ? parsed.mode : DEFAULT_CONFIG.mode,
          method: parsed.method === 'weq' || parsed.method === 'proxy' ? parsed.method : 'database',
          targets: Array.isArray(parsed.targets)
            ? parsed.targets
                .filter(
                  (t): t is AntiRecallTarget =>
                    !!t &&
                    typeof t.id === 'string' &&
                    (t.kind === 'c2c' || t.kind === 'group' || t.kind === 'dataline'),
                )
                .map(normalizeTarget)
            : [],
          notifyEnabled:
            typeof parsed.notifyEnabled === 'boolean'
              ? parsed.notifyEnabled
              : DEFAULT_CONFIG.notifyEnabled,
          notifyTargets: Array.isArray(parsed.notifyTargets)
            ? parsed.notifyTargets.filter((k): k is string => typeof k === 'string' && k !== '')
            : [],
        };
      },
    });
    if (opts.archivePath && !opts.readOnly)
      this.archive = new RecallArchive(
        platform.native.ntHelper,
        opts.archivePath,
        (kind, conv) => this.protects(kind, conv),
        (message) => {
          this.publishRecall({
            kind: isDatalineUid(message.conv) ? 'dataline' : message.kind,
            conv: message.conv,
            msgId: message.msgId,
            senderUid: message.senderUid,
            revokeUid: message.recall!.revokeUid,
            origSeq: message.msgSeq,
            recallTs: message.recall!.recallTs,
            retained: true,
          });
          opts.onArchiveChanged?.(message);
        },
        opts.onStorageOptimization,
      );
  }

  /** 当前配置（内存态）。 */
  private get config(): AntiRecallConfig {
    return this.configStore.data;
  }

  private set config(next: AntiRecallConfig) {
    this.configStore.replace(next);
  }

  /** 缓存消息与 QQ 原库使用同一份保护范围。 */
  protects(kind: 'c2c' | 'group', conv: string): boolean {
    return (
      this.config.enabled &&
      (this.config.mode === 'all' ||
        this.config.targets.some(
          (target) =>
            (target.kind === kind || (kind === 'c2c' && target.kind === 'dataline')) &&
            target.id === conv,
        ))
    );
  }

  protection() {
    return {
      enabled: this.config.enabled,
      method: this.config.method ?? 'database',
      mode: this.config.mode,
      targets: this.config.targets,
    };
  }
  setProxyState(connected: boolean, error = '') {
    this.proxyConnected = connected;
    this.proxyError = error;
  }
  private saveProtection(next: AntiRecallConfig): void {
    if (this.applying) throw new Error('正在修改防撤回触发器，请稍后再保存设置。');
    this.config = next;
    this.triggerRevision = ++lastTriggerRevision;
    this.error = '';
  }

  async setMethod(method: 'off' | AntiRecallMethod): Promise<AntiRecallStatus> {
    this.saveProtection({
      ...this.config,
      enabled: method !== 'off',
      method: method === 'off' ? this.config.method : method,
    });
    this.resetRecallBaseline();
    return this.statusSnapshot();
  }
  private publishRecall(event: RecallNotifyEvent) {
    if (this.archive && (this.snapshotBaselining || event.recallTs < this.startedAtSeconds)) return;
    const key = `${event.kind}:${event.conv}:${event.msgId}`;
    if (this.deliveredRecalls.has(key)) return;
    this.deliveredRecalls.add(key);
    if (this.deliveredRecalls.size > 10000)
      this.deliveredRecalls.delete(this.deliveredRecalls.values().next().value!);
    this.opts.onObservedRecall?.(event);
    if (!this.notificationsEnabled(this.config)) return;
    // 撤回提醒要求保护范围与通知范围分别允许（dataline 按 c2c 保护规则核对）。
    const protectedKind = event.kind === 'dataline' ? 'c2c' : event.kind;
    if (!this.protects(protectedKind, event.conv)) return;
    const matched = this.opts.shouldNotify
      ? this.opts.shouldNotify(event, this.config)
      : this.config.notifyTargets.includes(notifyKey(event.kind, event.conv));
    if (matched instanceof Promise) {
      void matched
        .then((ok) => {
          if (ok) this.opts.onRecall?.(event);
        })
        .catch((error: unknown) => {
          logger.debug('anti-recall notify filter failed', {
            event: 'anti-recall-notify-filter-failed',
            ...logErrorContext(error),
          });
        });
    } else if (matched) {
      this.opts.onRecall?.(event);
    }
  }

  /** Current config + live trigger state + whether QQ is running. */
  async getStatus(refreshDatabase = true): Promise<AntiRecallStatus> {
    if (refreshDatabase || !this.installed)
      await this.readTriggerStatus(
        refreshDatabase ? TRIGGER_READ_COALESCE_MS : TRIGGER_CHECK_INTERVAL_MS,
      );
    return this.statusSnapshot();
  }

  /** 最近一次结构核对的结果。性能采样不额外查库。 */
  get recallTimeIndexed() {
    return this.hasTimeIndex;
  }

  async getTriggerNotice() {
    try {
      await this.readTriggerStatus(TRIGGER_CHECK_INTERVAL_MS);
    } catch (error) {
      if (!this.installed) throw error;
    }
    // 应用期间配置已经先保存、触发器尚未全部写完，不能把这一瞬时的
    // 新配置与旧触发器比较结果当成需要用户处理的提醒。
    if (this.applying) return null;
    return antiRecallTriggerNotice(this.triggerRules());
  }

  private async readTriggerStatus(maxAge: number): Promise<void> {
    if (this.opts.readOnly || this.applying) return;
    if (this.triggerRead) return this.triggerRead;
    if (performance.now() - this.lastTriggerRead < maxAge) return;
    const started = performance.now();
    const signal = this.lifetimeAbort.signal;
    const db = this.openDb();
    // 只查结构，不能让在途批量任务挡住索引识别和后续短读。
    this.triggerRead = withDatabasePriority(
      'background',
      () => withDatabaseWorkload('latency', () => db.inspect()),
      signal,
    )
      .then(({ installed, missingTimeIndex, hasTimeIndex }) => {
        if (this.applying || signal.aborted) return;
        this.lastTriggerRead = started;
        this.installed = installed;
        this.hasTimeIndex = hasTimeIndex;
        clearTimeout(this.indexRetry);
        if (missingTimeIndex) {
          if (!this.monitorReads || this.opts.offline || this.opts.readOnly) {
            this.logIndexState('missing', '撤回记录时间索引缺失', 'debug', {
              event: 'anti-recall-index-status',
              status: 'missing',
            });
          }
          this.scheduleTimeIndex(db);
        } else if (hasTimeIndex === true) {
          if (this.indexLogState !== 'created') {
            this.logIndexState('ready', '撤回记录时间索引已就绪', 'debug', {
              event: 'anti-recall-index-status',
              status: 'ready',
            });
          }
        } else if (hasTimeIndex === undefined) {
          this.logIndexState('absent', '未检测到撤回记录表', 'debug', {
            event: 'anti-recall-index-status',
            status: 'absent',
          });
        } else {
          this.logIndexState('name-taken', '撤回记录时间索引名称已被其他定义占用', 'debug', {
            event: 'anti-recall-index-status',
            status: 'name-taken',
          });
        }
      })
      .finally(() => {
        if (this.lifetimeAbort.signal === signal) this.triggerRead = undefined;
      });
    return this.triggerRead;
  }

  private checkMonitorIndex(): void {
    const reads = this.monitorReads;
    if (!reads || this.opts.offline || this.opts.readOnly) return;
    void this.readTriggerStatus(TRIGGER_READ_COALESCE_MS).catch((error) => {
      if (!this.monitorCurrent(reads)) return;
      logger.debug('防撤回索引核对失败', {
        event: 'anti-recall-index-check-failed',
        ...logErrorContext(error),
      });
      this.retryIndexCheck();
    });
  }

  /** 只在核对失败、数据库忙或近期仍有写入时重试。成功后没有常驻轮询。 */
  private retryIndexCheck(): void {
    clearTimeout(this.indexRetry);
    const delay = Math.max(TRIGGER_CHECK_INTERVAL_MS, this.nextIndexAttempt - performance.now());
    this.indexRetry = setTimeout(() => this.checkMonitorIndex(), delay).unref();
  }

  private logIndexState(
    state: string,
    message: string,
    level: 'debug' | 'info',
    context: Record<string, unknown>,
  ): void {
    if (this.indexLogState === state) return;
    this.indexLogState = state;
    logger[level](message, context);
  }

  /** 只补时间索引，不触碰触发器和历史记录。 */
  private scheduleTimeIndex(db: AntiRecallDb): void {
    const signal = this.monitorReads?.signal;
    if (!signal || this.opts.readOnly || this.opts.offline || this.indexTask) return;
    if (!this.platform.native.ntHelper.tryCreateIndex) {
      this.logIndexState('unsupported', '原生组件不支持后台补建撤回时间索引', 'debug', {
        event: 'anti-recall-index-skipped',
        reason: 'native-unsupported',
      });
      return;
    }
    const path = this.session.msgDbPath;
    const active = () =>
      !signal.aborted && this.config.enabled && !this.applying && !qqDatabaseReadOnly();
    const current = () => active() && !databaseUnderMaintenance(path);
    if (!active()) return;
    const recentlyChanged = () => performance.now() - this.lastMessageDbChange < 5_000;
    if (performance.now() < this.nextIndexAttempt) {
      this.logIndexState('deferred:cooldown', '撤回记录时间索引冷却中，暂缓补建', 'debug', {
        event: 'anti-recall-index-deferred',
        reason: 'cooldown',
      });
      this.retryIndexCheck();
      return;
    }
    if (recentlyChanged()) {
      this.logIndexState(
        'deferred:recent-write',
        '近期消息库仍在写入，暂缓补建撤回时间索引',
        'debug',
        {
          event: 'anti-recall-index-deferred',
          reason: 'recent-write',
        },
      );
      this.retryIndexCheck();
      return;
    }
    // 缺时间列时不会进入 beforeCreate，只有手动安装可以补列。
    let canBuild = false;
    const beforeCreate = async () => {
      canBuild = true;
      const started = performance.now();
      // 水位查询也算交互读取。长期只有读取时允许等队列空档，持续写入时仍须避让。
      const quiet = await waitForDatabaseQuiet(
        path,
        () => current() && performance.now() - started < 30_000,
      );
      if (
        !quiet &&
        !(await waitForDatabaseQuiet(
          path,
          () => current() && performance.now() - started < TRIGGER_CHECK_INTERVAL_MS,
          0,
        ))
      )
        return false;
      // 零等锁只能避开已有写入。拿到写锁后，后来的 QQ 写入仍会等到建完索引。
      if (!current() || recentlyChanged()) return false;
      this.nextIndexAttempt = performance.now() + INDEX_RETRY_MS;
      return true;
    };
    this.indexTask = withDatabasePriority(
      'background',
      async () => {
        await waitForDatabaseWritable(path, signal);
        if (!active()) return;
        const indexed = await db.tryCreateTimeIndex(beforeCreate);
        if (!active()) return;
        if (indexed) {
          this.hasTimeIndex = true;
          if (canBuild) {
            this.logIndexState('created', '已补建撤回记录时间索引', 'info', {
              event: 'anti-recall-index-ready',
              created: true,
            });
          } else {
            this.logIndexState('ready', '撤回记录时间索引已就绪', 'debug', {
              event: 'anti-recall-index-status',
              status: 'ready',
            });
          }
        } else if (canBuild) {
          this.logIndexState('deferred:busy', '撤回记录时间索引暂缓补建', 'debug', {
            event: 'anti-recall-index-deferred',
            reason: 'busy-or-recent-write',
          });
          this.retryIndexCheck();
        } else {
          this.logIndexState('missing-column', '撤回记录表缺少时间列，跳过自动补建索引', 'debug', {
            event: 'anti-recall-index-skipped',
            reason: 'missing-column',
          });
        }
      },
      signal,
    )
      .catch((error) => {
        if (!active()) return;
        this.nextIndexAttempt = performance.now() + INDEX_RETRY_MS;
        this.retryIndexCheck();
        logger.warn('补建撤回记录时间索引失败', {
          event: 'anti-recall-index-failed',
          ...logErrorContext(error),
        });
      })
      .finally(() => {
        if (this.monitorReads?.signal === signal) this.indexTask = undefined;
      });
  }

  /**
   * The recorded recalls for one conversation, newest-first — read straight from
   * the `weq_recall_log` table the trigger writes to. Empty when the feature was
   * never enabled (the table doesn't exist yet — {@link AntiRecallDb.listRecalls}
   * handles that). Drives the 「撤回记录」面板.
   */
  async listRecalls(kind: 'c2c' | 'group', conv: string): Promise<RecallLogRow[]> {
    const db = this.openDb();
    const rows = await db.listRecalls(kind, conv);
    if (kind !== 'c2c') return rows;
    // 数据线（我的手机 / 我的电脑）在消息库里是**独立一张表**、触发器也单独一张，
    // 但会话 key 与私聊同为 40021 的 uid。面板 / 消息标记只知道 'c2c' 这一档，
    // 所以这里把 dataline 的记录一起取回 —— 同一个 conv 不会同时出现在两张表里，
    // 合并无副作用，却让数据线的撤回记录也能看见。
    const dataline = await db.listRecalls('dataline', conv);
    if (dataline.length === 0) return rows;
    return [...rows, ...dataline].sort((a, b) => b.recallTs - a.recallTs);
  }

  /**
   * Per-conversation summary of the recorded recalls (count + last time),
   * most recently active first — the directory behind the 「撤回记录」集成页.
   * Rows without a usable conversation key are dropped.
   */
  async listRecallConversations(): Promise<RecallConvSummary[]> {
    const summaries = await this.openDb().recallSummaries();
    return summaries.filter((s) => s.conv !== '');
  }

  /**
   * A `msgId → recall info` map for one conversation, so a message page can be
   * tagged in a single DB read instead of one lookup per message. Consumed by
   * {@link MsgService} to attach `recall` to each rendered message.
   */
  async getRecallMap(
    kind: 'c2c' | 'group',
    conv: string,
    msgIds?: readonly bigint[],
  ): Promise<
    Map<string, { revokeUid: string; senderUid: string; recallTs: number; origBody?: Uint8Array }>
  > {
    // 页面读取复用账号的同库连接；不在每页结束时关闭整个 native 连接缓存。
    const db = this.openDb();
    const rows = await db.listRecalls(
      kind === 'c2c' ? ['c2c', 'dataline'] : kind,
      conv,
      msgIds,
      true,
    );
    const map = new Map<
      string,
      { revokeUid: string; senderUid: string; recallTs: number; origBody?: Uint8Array }
    >();
    for (const r of rows) {
      map.set(r.msgid, {
        revokeUid: r.revokeUid,
        senderUid: r.senderUid,
        recallTs: r.recallTs,
        ...(r.origBody ? { origBody: r.origBody } : {}),
      });
    }
    return map;
  }

  listRecallRefs(...args: Parameters<AntiRecallDb['listRecallRefs']>) {
    return this.openDb().listRecallRefs(...args);
  }

  /** Flip the configured master switch without writing triggers. */
  async setEnabled(enabled: boolean): Promise<AntiRecallStatus> {
    this.saveProtection({ ...this.config, enabled });
    // (重新)开启保护时重建通知基线：历史记录不该在新一轮里弹出来。
    this.resetRecallBaseline();
    return this.statusSnapshot();
  }

  /**
   * 设置「启用范围」——关闭 / 仅按会话勾选 / 永久全选。
   *
   * 只保存期望的保护范围；触发器由独立操作安装或移除。
   */
  async setScope(scope: 'off' | 'selected' | 'all'): Promise<AntiRecallStatus> {
    const enabled = scope !== 'off';
    const wasEnabled = this.config.enabled;
    this.saveProtection({ ...this.config, enabled, ...(scope === 'off' ? {} : { mode: scope }) });
    if (enabled !== wasEnabled) this.resetRecallBaseline();
    return this.statusSnapshot();
  }

  /**
   * Switch between protecting only `targets` (`'selected'`) and protecting
   * every conversation with no session filter (`'all'`, 永久全选). Persists.
   */
  async setMode(mode: 'selected' | 'all'): Promise<AntiRecallStatus> {
    this.saveProtection({ ...this.config, mode });
    return this.statusSnapshot();
  }

  /** Save the desired conversation set without writing triggers. */
  async setTargets(targets: AntiRecallTarget[]): Promise<AntiRecallStatus> {
    // Normalize (u_ ids can't be group codes), drop empty ids, de-dup by (kind,id)
    // so the trigger's IN-list is clean and every id lands in the right column.
    const seen = new Set<string>();
    const clean: AntiRecallTarget[] = [];
    for (const raw of targets) {
      if (!raw.id) continue;
      const t = normalizeTarget(raw);
      const key = `${t.kind}:${t.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      clean.push(t);
    }
    this.saveProtection({ ...this.config, targets: clean });
    return this.statusSnapshot();
  }

  /**
   * Update the notification settings: master switch and/or per-conversation set
   * (keys `${kind}:${id}`). Persists; no trigger reconcile needed.
   */
  async setNotify(input: { enabled?: boolean; targets?: string[] }): Promise<AntiRecallStatus> {
    const next: AntiRecallConfig = { ...this.config };
    if (typeof input.enabled === 'boolean') next.notifyEnabled = input.enabled;
    if (Array.isArray(input.targets)) {
      next.notifyTargets = [...new Set(input.targets.filter((k) => typeof k === 'string' && k))];
    }
    this.config = next;
    return this.statusSnapshot();
  }

  /** 修改当前名单中的单个会话，不覆盖其他客户端刚保存的选择。 */
  async setConversationNotify(
    target: AntiRecallTarget,
    enabled: boolean,
  ): Promise<AntiRecallStatus> {
    const { kind, id } = normalizeTarget(target);
    const key = notifyKey(kind, id);
    const targets = this.config.notifyTargets;
    if (targets.includes(key) === enabled) return this.statusSnapshot();
    return this.setNotify({
      targets: enabled ? [...targets, key] : targets.filter((k) => k !== key),
    });
  }

  /**
   * Mount the recall monitor (nt_msg.db change watch → drain `weq_recall_log`).
   * Idempotent. Independent of whether protection is currently enabled; the drain
   * itself is the thing that gates on config.
   */
  startMonitor(): void {
    if (this.lifetimeAbort.signal.aborted) {
      this.lifetimeAbort = new AbortController();
      this.triggerRead = undefined;
    }
    if (this.monitorHandle) return;
    const generation = ++this.monitorGeneration;
    this.monitor = this.opts.messageWatch ?? new DbWatchService();
    const snapshotHook = this.archive
      ? createNtMsgDbHook(
          this.session,
          {
            onDbChanged: () => this.requestSnapshotScan(),
            onNewMessages: async (change) => {
              await this.archive!.observeNative([
                ...change.c2c,
                ...change.group,
                ...(change.dataline ?? []),
              ]);
              if (generation === this.monitorGeneration) this.requestSnapshotScan();
            },
          },
          this.opts.hookOptions,
        )
      : undefined;
    const task: DbWatchTask = {
      dbPath: this.session.msgDbPath,
      dispose: () => snapshotHook?.dispose?.(),
      onDbFileChangeHook: (file) => {
        if (generation !== this.monitorGeneration || !this.config.enabled) return;
        this.lastMessageDbChange = performance.now();
        snapshotHook?.onDbFileChangeHook(file);
        // 文件监听会串行等待回调。两条路径自行合并变化，慢查撤回不能延迟下一次原文采集。
        void this.requestRecallDrain?.();
      },
    };
    this.monitorHandle = this.monitor.mount(task);
    this.resetRecallBaseline();
    snapshotHook?.onDbFileChangeHook({
      dbPath: this.session.msgDbPath,
      prevTotal: 0,
      total: 0,
      delta: 0,
      files: [],
      at: Date.now(),
    });
  }

  private requestSnapshotScan(): void {
    const signal = this.lifetimeAbort.signal;
    const archive = this.archive;
    if (!archive || !this.monitorHandle || signal.aborted || !this.config.enabled) return;
    if (this.snapshotScan) {
      this.snapshotScanPending = true;
      return;
    }
    if (this.snapshotScanTimer) return;
    const now = performance.now();
    const delay = this.nextSnapshotScanAt - now;
    if (delay > 0) {
      // 合并 QQ 的连续落库事件，最后一次变化即使后续没有新消息也会补查。
      this.snapshotScanTimer = setTimeout(() => {
        this.snapshotScanTimer = undefined;
        this.requestSnapshotScan();
      }, Math.ceil(delay)).unref();
      return;
    }
    this.nextSnapshotScanAt = now + SNAPSHOT_SCAN_INTERVAL_MS;
    this.snapshotScan = withDatabasePriority(
      'background',
      () => this.scanSnapshots(archive, signal),
      signal,
    )
      .catch((error) => {
        if (!signal.aborted) this.error = (error as Error).message;
      })
      .finally(() => {
        if (!signal.aborted) this.snapshotBaselining = false;
        this.snapshotScan = null;
        if (this.snapshotScanPending) {
          this.snapshotScanPending = false;
          this.requestSnapshotScan();
        }
      });
  }

  private async scanSnapshots(archive: RecallArchive, signal: AbortSignal): Promise<void> {
    const db = new QqDb(this.platform.native.ntHelper, {
      dbPath: this.session.msgDbPath,
      key: this.session.context.dbKey,
      algo: algoFor(this.session.context, this.session.msgDbPath),
    });
    for await (const ids of archive.pendingNativeIdPages(signal)) {
      if (signal.aborted || !this.config.enabled) return;
      const selected = { c2c: [] as string[], group: [] as string[], dataline: [] as string[] };
      for (const row of ids) {
        const kind = row.kind === 'c2c' && isDatalineUid(row.conv) ? 'dataline' : row.kind;
        selected[kind].push(row.id);
      }
      for (const kind of ['c2c', 'group', 'dataline'] as const) {
        const candidates = await this.recalledSnapshotIds(db, kind, selected[kind], signal);
        if (signal.aborted || !this.config.enabled) return;
        if (!candidates.length) continue;
        const source =
          kind === 'group'
            ? this.session.groupMsgs
            : kind === 'dataline'
              ? this.session.datalineMsgs
              : this.session.c2cMsgs;
        const rows = await source.listByMsgIds(candidates);
        if (signal.aborted || !this.config.enabled) return;
        await archive.observeNative(rows);
      }
      await new Promise<void>((done) => setImmediate(done));
    }
  }

  private async recalledSnapshotIds(
    db: QqDb,
    kind: 'c2c' | 'group' | 'dataline',
    ids: string[],
    signal: AbortSignal,
  ): Promise<bigint[]> {
    const matches: bigint[] = [];
    let size = ids.length;
    for (let offset = 0; offset < ids.length && !signal.aborted && this.config.enabled; ) {
      const chunk = ids.slice(offset, offset + size);
      const read = () =>
        db.query(
          `SELECT "40001" FROM ${kind}_msg_table
           WHERE "40001" IN (SELECT CAST(value AS INTEGER) FROM json_each(?))
             AND instr("40800",X'd0fc1508')>0`,
          [JSON.stringify(chunk)],
        );
      try {
        const rows =
          db.supportsReadBudget && chunk.length > 1
            ? await withDatabaseReadBudget(15, read)
            : await read();
        for (const [id] of rows) matches.push(BigInt(String(id)));
        offset += chunk.length;
      } catch (error) {
        if (
          chunk.length <= 1 ||
          !(error instanceof Error) ||
          !/database_query_(execution|wait)_timeout/.test(error.message)
        )
          throw error;
        size = Math.max(1, Math.floor(chunk.length / 2));
      }
    }
    return matches;
  }

  async dispose() {
    this.stopMonitor();
    await this.snapshotScan;
    await this.triggerRead?.catch(() => undefined);
    await this.indexTask;
    await this.triggerWrite?.catch(() => undefined);
    await this.archive?.close();
  }

  /** Stop the recall monitor. Idempotent. */
  stopMonitor(): void {
    this.lifetimeAbort.abort();
    this.monitorGeneration++;
    clearTimeout(this.snapshotScanTimer);
    this.snapshotScanTimer = undefined;
    this.snapshotScanPending = false;
    this.nextSnapshotScanAt = 0;
    clearTimeout(this.indexRetry);
    this.monitorReads?.abort();
    this.monitorReads = null;
    this.requestRecallDrain = undefined;
    this.recallBaseline = null;
    this.lastRecall = null;
    this.monitorHandle?.unmount();
    this.monitorHandle = null;
    this.monitor = null;
  }

  private tipSelfUid() {
    return this.config.recallTip ? (this.session.selfUid ?? '') : undefined;
  }

  private exemptSelfUid() {
    return this.config.exemptSelfRecall && this.session.selfUid ? this.session.selfUid : undefined;
  }

  private desiredTriggers() {
    const config = this.config;
    const enabled = config.enabled && (config.method ?? 'database') === 'database';
    return { all: enabled && config.mode === 'all', targets: enabled ? config.targets : [] };
  }

  private triggerRules(): AntiRecallRuleStatus | undefined {
    const installed = this.installed;
    if (!installed) return undefined;
    if (this.ruleSnapshot?.installed === installed && this.ruleSnapshot.config === this.config)
      return this.ruleSnapshot.rules;
    const { targets, all } = this.desiredTriggers();
    const rules = compareAntiRecallRules(
      installed,
      targets,
      all,
      this.tipSelfUid(),
      this.exemptSelfUid(),
    );
    this.ruleSnapshot = { installed, config: this.config, rules };
    return rules;
  }

  private removalFingerprint(installed: readonly AntiRecallInstalledTrigger[]): string {
    return createHash('sha256')
      .update(
        JSON.stringify([
          this.session.msgDbPath,
          installed.toSorted((a, b) => a.name.localeCompare(b.name)),
        ]),
      )
      .digest('hex');
  }

  async previewResetTriggerRemoval() {
    await this.readTriggerStatus(TRIGGER_READ_COALESCE_MS);
    if (!this.installed?.length) return null;
    return {
      confirmation:
        this.applying || qqDatabaseReadOnly() || databaseUnderMaintenance(this.session.msgDbPath)
          ? null
          : this.removalFingerprint(this.installed),
    };
  }

  /** 独立于账号服务生命周期：全局恢复先关闭账号，成功后再执行已确认的移除。 */
  prepareResetTriggerRemoval(confirmation: string): () => Promise<boolean> {
    return async () => {
      if (this.opts.readOnly || this.applying) throw new Error('暂不能移除当前来源的触发器。');
      assertDatabaseWritable(this.session.msgDbPath);
      this.applying = true;
      let needsRestart = false;
      this.triggerWrite = withQqDatabaseWrite(async () => {
        await this.triggerRead?.catch(() => undefined);
        const db = this.openDb();
        try {
          let qqPid: number | null = null;
          const result = await db.reconcile(
            [],
            false,
            () => {
              qqPid = this.qqPid();
            },
            (installed) => {
              if (installed.length && this.removalFingerprint(installed) !== confirmation)
                throw new Error('数据库触发器已变化，请重新确认。');
            },
          );
          this.installed = result.installed;
          needsRestart = result.changed && qqPid !== null && this.qqPid() === qqPid;
          if (needsRestart) this.restartQqPid = qqPid;
        } catch (error) {
          this.installed = await db.status().catch(() => undefined);
          throw error;
        } finally {
          this.lastTriggerRead = performance.now();
          db.close();
        }
      });
      try {
        await this.triggerWrite;
      } finally {
        this.applying = false;
        this.triggerWrite = undefined;
      }
      return needsRestart;
    };
  }

  /** Applies a user-requested action against the source/settings shown on the warning card. */
  async applyTriggers(
    action: AntiRecallTriggerAction,
    expectedRevision = this.triggerRevision,
    recallTip?: boolean,
    exemptSelfRecall?: boolean,
  ): Promise<AntiRecallStatus> {
    if (this.opts.readOnly) throw new Error('离线快照不能修改防撤回触发器。');
    if (this.applying) throw new Error('正在修改防撤回触发器。');
    if (expectedRevision !== this.triggerRevision)
      throw new Error('防撤回设置已变化，请重新核对后操作。');
    const { targets, all } = this.desiredTriggers();
    const wantsTriggers = expectedAntiRecallTriggers(all, targets).length > 0;
    if ((action === 'install') !== wantsTriggers || (action === 'remove' && targets.length > 0))
      throw new Error('当前保护范围与此操作不符，请检查防撤回设置。');
    const signal = this.lifetimeAbort.signal;
    signal.throwIfAborted();
    assertDatabaseWritable(this.session.msgDbPath);
    if (action === 'install' && (recallTip !== undefined || exemptSelfRecall !== undefined))
      this.saveProtection({
        ...this.config,
        ...(recallTip !== undefined ? { recallTip } : {}),
        ...(exemptSelfRecall !== undefined ? { exemptSelfRecall } : {}),
      });
    this.applying = true;
    this.error = '';
    this.triggerWrite = withDatabasePriority(
      'background',
      () =>
        withQqDatabaseWrite(async () => {
          const db = this.openDb();
          try {
            await this.triggerRead?.catch(() => undefined);
            signal.throwIfAborted();
            assertDatabaseWritable(this.session.msgDbPath);
            let qqPid: number | null = null;
            const result = await db.reconcile(
              targets,
              all,
              () => {
                qqPid = this.qqPid();
              },
              undefined,
              this.tipSelfUid(),
              this.exemptSelfUid(),
            );
            this.installed = result.installed;
            this.hasTimeIndex = result.hasTimeIndex;
            if (this.hasTimeIndex) clearTimeout(this.indexRetry);
            if (result.changed && qqPid !== null && this.qqPid() === qqPid)
              this.restartQqPid = qqPid;
          } catch (error) {
            // 部分 DDL 可能已提交，不能继续用写入前的快照。
            this.installed = await db.status().catch(() => undefined);
            throw error;
          } finally {
            this.lastTriggerRead = performance.now();
            db.close();
          }
        }),
      signal,
    );
    try {
      await this.triggerWrite;
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      this.applying = false;
      this.triggerWrite = undefined;
    }
    return this.statusSnapshot();
  }

  /** 当前配置与最近一次实际读回的触发器状态，无需重新查询数据库。 */
  statusSnapshot(): AntiRecallStatus {
    const config = this.config;
    const databaseRules = this.triggerRules();
    const qqPid = this.qqPid();
    if (qqPid !== this.restartQqPid) this.restartQqPid = null;
    return {
      ...config,
      notifyEnabled: this.notificationsEnabled(config),
      settingsRevision: this.opts.preferences?.revision?.(),
      installed: this.installed?.map(({ name, table }) => ({ name, table })) ?? [],
      offlineSnapshot: this.opts.readOnly,
      databaseRules,
      triggerNotice: this.applying ? null : antiRecallTriggerNotice(databaseRules),
      triggerRevision: this.triggerRevision,
      databaseReadOnly: qqDatabaseReadOnly(),
      proxyConnected: this.proxyConnected,
      error:
        this.error ||
        (config.enabled && config.method === 'proxy' && this.proxyConnected ? this.proxyError : ''),
      applying: this.applying,
      restartSuggested: this.restartQqPid !== null,
      qqRunning: qqPid !== null,
    };
  }

  private notificationsEnabled(config: AntiRecallConfig): boolean {
    return this.opts.notificationsEnabled?.() ?? config.notifyEnabled;
  }

  /**
   * Capture existing recalls on start and whenever protection is (re)enabled.
   */
  private resetRecallBaseline(): void {
    this.lastRecall = null;
    clearTimeout(this.indexRetry);
    this.monitorReads?.abort();
    this.monitorReads = null;
    this.requestRecallDrain = undefined;
    this.recallBaseline = null;
    if (!this.monitorHandle || !this.config.enabled) return;
    const reads = new AbortController();
    this.monitorReads = reads;
    this.indexTask = undefined;
    this.lastTriggerRead = -Infinity;
    this.hasTimeIndex = undefined;
    this.requestRecallDrain = this.createRecallDrain(reads);
    // 首次水位不能排在长批量任务后，否则刚到的撤回也会被当成历史记录。
    const baseline = withDatabaseSignal(reads.signal, () => this.initRecallBaseline(reads));
    this.recallBaseline = baseline;
    void baseline.finally(() => {
      if (this.recallBaseline !== baseline) return;
      this.recallBaseline = null;
      // 先取得水位，核对不延迟新撤回交付。同期窗口请求复用同一份结构读取。
      this.checkMonitorIndex();
    });
  }

  // 旧库缺时间索引时，每次普通消息写入都可能触发全表扫描。慢读后合并变化，
  // 最后一次仍补查；等待期间不占用文件监听，保留新消息原文的采集时机。
  private createRecallDrain(reads: AbortController) {
    let running = false;
    let pending = false;
    let nextReadAt = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    reads.signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
    const request = async () => {
      if (!this.monitorCurrent(reads) || timer) return;
      if (running) {
        pending = true;
        return;
      }
      const delay = nextReadAt - performance.now();
      if (delay > 0) {
        timer = setTimeout(() => {
          timer = undefined;
          void request();
        }, Math.ceil(delay)).unref();
        return;
      }
      running = true;
      const started = performance.now();
      try {
        // 已确认有索引的增量读取不排在整库扫描之后，未知结构和基线重试保留批量上限。
        const workload = this.hasTimeIndex && this.lastRecall ? 'latency' : 'bulk';
        await withDatabasePriority(
          'background',
          () => withDatabaseWorkload(workload, () => this.drainRecalls(reads)),
          reads.signal,
        );
      } finally {
        running = false;
        const now = performance.now();
        // 超过文件事件合并窗口后，按读取耗时退避，避免持续落库占满一个读连接。
        const elapsed = now - started;
        if (elapsed >= 100) nextReadAt = now + Math.min(RECALL_DRAIN_BACKOFF_MS, elapsed * 10);
        if (pending) {
          pending = false;
          void request();
        }
      }
    };
    return request;
  }

  private monitorCurrent(reads: AbortController): boolean {
    return this.monitorReads === reads && !reads.signal.aborted && this.monitorHandle !== null;
  }

  private async initRecallBaseline(reads: AbortController): Promise<void> {
    try {
      const db = this.openDb();
      const baseline = await db.latestRecallBaseline();
      if (this.monitorCurrent(reads)) this.lastRecall = baseline;
    } catch (error) {
      if (!this.monitorCurrent(reads)) return;
      // Leave the cursor null — the next drain will baseline instead.
      logger.debug('anti-recall baseline failed', {
        event: 'anti-recall-baseline-failed',
        ...logErrorContext(error),
      });
    }
  }

  /** 即使未订阅提醒也推进游标，避免稍后开启时推送历史撤回。 */
  private async drainRecalls(reads: AbortController): Promise<void> {
    if (!this.monitorCurrent(reads)) return;
    const config = this.config;
    if (!config.enabled) return;
    if (this.recallBaseline) await this.recallBaseline;
    if (!this.monitorCurrent(reads)) return;
    // 只读包装复用账号连接；close 会关闭同库其他读者的 native 缓存。
    try {
      const db = this.openDb();
      const last = this.lastRecall;
      if (last === null) {
        await this.initRecallBaseline(reads);
        return;
      }
      let cursor: RecallCursor = { recallTs: last.recallTs };
      for (;;) {
        const rows = await db.listRecallsSince(cursor);
        if (!this.monitorCurrent(reads)) return;
        for (const row of rows) {
          if (!this.monitorCurrent(reads)) return;
          cursor = { recallTs: row.recallTs, msgId: BigInt(row.msgid) };
          if (row.recallTs > last.recallTs) {
            last.recallTs = row.recallTs;
            last.seen.clear();
          }
          if (last.seen.has(row.msgid)) continue;
          last.seen.add(row.msgid);
          try {
            const event = {
              kind: row.kind,
              conv: row.conv,
              msgId: row.msgid,
              senderUid: row.senderUid,
              revokeUid: row.revokeUid,
              origSeq: row.origSeq,
              recallTs: row.recallTs,
            };
            if (this.archive && row.kind !== 'dataline' && this.protects(row.kind, row.conv)) {
              const source = row.kind === 'group' ? this.session.groupMsgs : this.session.c2cMsgs;
              await this.archive.observeNative(await source.listByMsgIds([BigInt(row.msgid)]));
              await this.archive.observe(
                [],
                [
                  {
                    kind: row.kind,
                    conv: row.conv,
                    localId: row.msgid,
                    senderUid: row.senderUid,
                    revokeUid: row.revokeUid,
                    at: row.recallTs,
                  },
                ],
              );
            } else this.publishRecall(event);
          } catch (error) {
            logger.warn('anti-recall notify hook failed', {
              event: 'anti-recall-notify-failed',
              ...logErrorContext(error),
            });
          }
        }
        if (rows.length < 200) break;
      }
    } catch (error) {
      if (!this.monitorCurrent(reads)) return;
      logger.debug('anti-recall drain failed', {
        event: 'anti-recall-drain-failed',
        ...logErrorContext(error),
      });
    }
  }

  /**
   * True when this account's QQ is currently online — its `nt_msg.db` is held
   * by a QQ process (the only login probe left).
   */
  private qqPid(): number | null {
    if (this.opts.readOnly || this.opts.offline) return null;
    try {
      return this.platform.resolveQqPid(this.session.context.uin);
    } catch {
      return null;
    }
  }

  /** 读取只借用账号连接；触发器写入路径仍负责 close 以释放写锁。 */
  private openDb(): AntiRecallDb {
    return new AntiRecallDb(this.platform.native.ntHelper, {
      dbPath: this.session.msgDbPath,
      key: this.session.context.dbKey,
      algo: algoFor(this.session.context, this.session.msgDbPath),
    });
  }
}
