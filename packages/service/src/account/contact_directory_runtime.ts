import { eventTimeFormatter } from '@weq/time';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import type { AccountSession } from '@weq/account';
import { classifyChatType } from '@weq/codec';
import {
  databaseRequestSignal,
  withDatabasePriority,
  withDatabaseSignal,
  type StorageOptimizationListener,
} from '@weq/db';
import {
  CONTACT_METRIC_META,
  isContactMetric,
  isNonPersonalContact,
  isPersonalContactMetric,
  type ContactMetric,
} from '../common/contact_metric_meta';
import { JsonStore } from '../common/json_store';
import type { AccountWriteService } from './account_write';
import { ContactHistoryService } from './contact_history';
import { installContactHistoryCapture } from './contact_history_capture';
import {
  ContactMetricsOfflineError,
  ContactMetricsService,
  type ContactMetricJob,
  type ContactMetricJobFailure,
  type ContactMetricRows,
  type ContactMetricsProgress,
} from './contact_metrics';
import { installContentSearchCapture } from './content_search_capture';
import type { ContentSearchStore } from './content_search';
import type { DbWatchService } from './db_watch';
import type { DeletedSessionService } from './deleted_session';
import { DirectoryTimeReader } from './directory_times';
import { GroupDirectoryTimeCache } from './group_directory_times';
import type { GroupInfoService } from './group_info';
import type { PeerStatsService } from './peer_stats';
import type { ProfileService } from './profile';
import type { ProfileExtrasService } from './profile_extras';
import type { RecentContactService } from './recent_contact';

export interface ContactDirectoryTaskAction {
  id: string;
  label: string;
  run: () => unknown;
}

export interface ContactDirectoryTaskSnapshot {
  id: string;
  foreground?: boolean;
  actions: { id: string; label: string }[];
  statusLabel?: string;
  updatedAt: number;
}

export interface ContactDirectoryTaskBridge {
  snapshot(): readonly ContactDirectoryTaskSnapshot[];
  start(input: {
    name: string;
    kind: 'contacts';
    scope?: { uin: string; configId?: string };
    destination?: 'group-intersection';
    display?: { action: string; context?: string };
    foreground?: boolean;
    statusLabel?: string;
    progress?: number;
  }): string;
  project(
    task: {
      id: string;
      kind: 'contacts';
      name: string;
      scope?: { uin: string; configId?: string };
      destination?: 'group-intersection';
      display?: { action: string; context?: string };
      foreground?: boolean;
      startedAt: number;
      updatedAt: number;
      status: 'running' | 'paused' | 'completed' | 'failed' | 'cancelled';
      statusLabel?: string;
      progress?: number;
      note?: string;
      contactFailures?: ContactMetricJobFailure[];
      subtasks?: Array<{ label: string; done: number; total: number; failed: number }>;
      actions: { id: string; label: string }[];
    },
    actions: ContactDirectoryTaskAction[],
  ): void;
  update(
    id: string,
    patch: {
      progress?: number;
      statusLabel?: string;
      note?: string;
      details?: string[];
      logs?: Array<{
        ts: number;
        seq: number;
        stage: string;
        level: 'info' | 'warn' | 'error';
        text: string;
      }>;
      contactFailures?: ContactMetricJobFailure[];
      subtasks?: Array<{ label: string; done: number; total: number; failed: number }>;
    },
  ): void;
  setForeground(id: string, foreground: boolean): void;
  resume(id: string): void;
  finish(
    id: string,
    status: 'paused' | 'completed' | 'failed' | 'cancelled',
    patch?: {
      progress?: number;
      statusLabel?: string;
      note?: string;
      details?: string[];
      logs?: Array<{
        ts: number;
        seq: number;
        stage: string;
        level: 'info' | 'warn' | 'error';
        text: string;
      }>;
      contactFailures?: ContactMetricJobFailure[];
      subtasks?: Array<{ label: string; done: number; total: number; failed: number }>;
    },
  ): void;
  setActions(id: string, actions: ContactDirectoryTaskAction[]): void;
  act(id: string, actionId: string): Promise<unknown>;
}

export interface ContactDirectoryHost {
  tasks: ContactDirectoryTaskBridge;
  holdTaskOnPage(pageId: string | undefined, key: string, onRelease: () => void): boolean;
  archiveCompletedTask(archiveRoot: string | undefined, taskId: string): void;
  createStorageOptimizationObserver?(options: {
    label: string;
    scope: { uin: string; configId: string };
    archiveRoot?: string;
    forceSeparateWhenIdle?: boolean;
  }): StorageOptimizationListener;
}

export interface ContactDirectoryIntentSense {
  cachedProfileSummaries(): Array<{ uid: string; affinity: number; computedAt: number }>;
  onCachedProfilesChanged?(listener: () => void): () => void;
}

export interface ContactDirectoryServices {
  accountWrite: AccountWriteService;
  deletedSessions: DeletedSessionService;
  groupInfo: GroupInfoService;
  peerStats: PeerStatsService;
  profile: ProfileService;
  profileExtras: ProfileExtrasService;
  recentContacts: RecentContactService;
  contentSearch: ContentSearchStore;
  intentSense: ContactDirectoryIntentSense;
}

const validContactUid = (uid: string) => /^u_[A-Za-z0-9_-]+$/.test(uid);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type RefreshContact = { uid: string; uin: bigint };

/** 单次后台增量校准允许自动在线补查共同关系的好友数上限；超出则仅标过期、按需或手动刷新。 */
const MAX_AUTO_COMMON_REFRESH = 5;
type RefreshJob = ContactMetricJob & { units?: string[] };

interface RefreshOptions {
  missingOnly: boolean;
  fields?: ContactMetric[];
  range: 'all' | 'older24h';
  target: 'metrics' | 'groupMembers';
}

interface RefreshCheckpoint {
  id: string;
  options: RefreshOptions;
  startedAt: number;
  updatedAt: number;
  status: 'running' | 'paused' | 'completed' | 'failed' | 'cancelled';
  foreground?: boolean;
  plan?: Record<string, string[]>;
  done: string[];
  graphDone: boolean;
  failures: Array<{ lane: 'friends' | 'groups'; label: string; error: string }>;
}

function parseRefreshStore(value: unknown): { task?: RefreshCheckpoint } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid contact refresh checkpoint store');
  }
  const rawTask = (value as Record<string, unknown>).task;
  if (rawTask === undefined) return {};
  if (!rawTask || typeof rawTask !== 'object' || Array.isArray(rawTask)) {
    throw new Error('Invalid contact refresh checkpoint');
  }
  const row = rawTask as Record<string, unknown>;
  if (
    typeof row.id !== 'string' ||
    !UUID_RE.test(row.id) ||
    typeof row.startedAt !== 'number' ||
    !Number.isFinite(row.startedAt) ||
    typeof row.updatedAt !== 'number' ||
    !Number.isFinite(row.updatedAt) ||
    !['running', 'paused', 'completed', 'failed', 'cancelled'].includes(String(row.status)) ||
    (row.foreground !== undefined && typeof row.foreground !== 'boolean') ||
    !Array.isArray(row.done) ||
    !row.done.every((item) => typeof item === 'string') ||
    typeof row.graphDone !== 'boolean' ||
    !Array.isArray(row.failures)
  ) {
    throw new Error('Invalid contact refresh checkpoint');
  }
  const rawOpts = row.options as Record<string, unknown> | undefined;
  if (
    !rawOpts ||
    typeof rawOpts !== 'object' ||
    Array.isArray(rawOpts) ||
    typeof rawOpts.missingOnly !== 'boolean' ||
    (rawOpts.range !== 'all' && rawOpts.range !== 'older24h') ||
    (rawOpts.target !== 'metrics' && rawOpts.target !== 'groupMembers') ||
    (rawOpts.fields !== undefined &&
      (!Array.isArray(rawOpts.fields) || !rawOpts.fields.every((field) => isContactMetric(field))))
  ) {
    throw new Error('Invalid contact refresh options');
  }
  let plan: Record<string, string[]> | undefined;
  if (row.plan !== undefined) {
    if (!row.plan || typeof row.plan !== 'object' || Array.isArray(row.plan)) {
      throw new Error('Invalid contact refresh plan');
    }
    plan = {};
    for (const [k, v] of Object.entries(row.plan as Record<string, unknown>)) {
      if (!Array.isArray(v) || !v.every((item) => typeof item === 'string')) {
        throw new Error('Invalid contact refresh plan entry');
      }
      plan[k] = [...v];
    }
  }
  const failures: RefreshCheckpoint['failures'] = [];
  for (const item of row.failures) {
    if (
      !item ||
      typeof item !== 'object' ||
      Array.isArray(item) ||
      ((item as Record<string, unknown>).lane !== 'friends' &&
        (item as Record<string, unknown>).lane !== 'groups') ||
      typeof (item as Record<string, unknown>).label !== 'string' ||
      typeof (item as Record<string, unknown>).error !== 'string'
    ) {
      throw new Error('Invalid contact refresh failure');
    }
    failures.push({
      lane: (item as Record<string, unknown>).lane as 'friends' | 'groups',
      label: (item as Record<string, unknown>).label as string,
      error: (item as Record<string, unknown>).error as string,
    });
  }
  return {
    task: {
      id: row.id,
      options: {
        missingOnly: rawOpts.missingOnly,
        ...(rawOpts.fields ? { fields: [...(rawOpts.fields as ContactMetric[])] } : {}),
        range: rawOpts.range,
        target: rawOpts.target,
      },
      startedAt: row.startedAt,
      updatedAt: row.updatedAt,
      status: row.status as RefreshCheckpoint['status'],
      ...(row.foreground !== undefined ? { foreground: row.foreground } : {}),
      ...(plan ? { plan } : {}),
      done: [...(row.done as string[])],
      graphDone: row.graphDone,
      failures,
    },
  };
}
const GROUP_MEMBERSHIP_RECONCILE_MS = 30_000;
const MAX_SEQ_RECHECK_INTERVAL_MS = 9_000;
const PROFILE_RECONCILE_BATCH_SIZE = 300;
const GROUP_PROFILE_METRICS = ['grade', 'freezeState', 'joinedAt'] as const;
const GROUP_LOCAL_METRICS = ['friendCount', 'activityScore'] as const;
const BATCH_GROUP_METRICS = new Set<ContactMetric>(['groupList']);
const GROUP_METRICS = new Set<ContactMetric>([
  ...GROUP_PROFILE_METRICS,
  ...GROUP_LOCAL_METRICS,
  ...BATCH_GROUP_METRICS,
]);
const BATCH_FRIEND_METRICS = new Set<ContactMetric>(['intimacy', 'intimacyScore']);
const FRIEND_CLUE_METRICS = new Set<ContactMetric>([
  'addedAt',
  'direction',
  'source',
  'sourceGroup',
]);
const validJoinTime = (time: unknown): time is number =>
  typeof time === 'number' && Number.isInteger(time) && time > 1 && time <= 0xffffffff;
function needsMetricRefresh(
  cell: ContactMetricRows[string][ContactMetric],
  force: boolean,
  maxAgeMs?: number,
) {
  if (force || !cell) return true;
  return maxAgeMs === undefined
    ? cell.state === 'stale'
    : !cell.updatedAt || Date.now() - cell.updatedAt > maxAgeMs;
}
function formatMetrics(row: ContactMetricRows[string]) {
  return Object.fromEntries(
    Object.entries(row).map(([key, cell]) => [
      CONTACT_METRIC_META[key as ContactMetric].label,
      {
        值:
          key === 'addedAt' && typeof cell.value === 'number'
            ? eventTimeFormatter.format(cell.value * 1000)
            : key === 'direction'
              ? cell.value === 'incoming'
                ? '对方添加我'
                : cell.value === 'outgoing'
                  ? '我添加对方'
                  : '未知'
              : (cell.value ?? '未知'),
        状态:
          cell.state === 'ready'
            ? '获取成功'
            : cell.state === 'failed'
              ? '读取失败，保留已有值'
              : '待更新',
        错误: cell.error,
      },
    ]),
  );
}

/** 桌面与 Web 共用的账号级编排，任务记录不拥有缓存文件。 */
export class ContactDirectoryRuntime {
  readonly cache: ContactMetricsService;
  readonly history: ContactHistoryService;
  private readonly stopHistoryCapture: () => void;
  private readonly stopSearchCapture: () => void;
  taskId?: string;
  private target: 'metrics' | 'groupMembers' = 'metrics';
  private relationGraphRevision = 0;
  private preparing = false;
  private disposed = false;
  private readonly lifetime = new AbortController();
  private readonly memberObserver: NonNullable<
    ContactDirectoryServices['groupInfo']['contactMembersObserved']
  >;
  private watches: Array<{ unmount(): void }> = [];
  private timer?: ReturnType<typeof setTimeout>;
  private timerDueAt = 0;
  private nextGroupCheckAt = 0;
  private checking = false;
  private roster = new Map<string, string>();
  private nonPersonalFriendUids = new Set<string>();
  private rosterReady = false;
  private memberships = new Map<string, Set<string>>();
  private groupCodes = new Set<string>();
  private groupBaselineReady = false;
  private profileSignature = '';
  private pendingKinds = new Set<'profile' | 'group'>();
  private stopPreparing?: 'pause' | 'cancel';
  private readonly refreshStore: JsonStore<{ task?: RefreshCheckpoint }>;
  private refresh?: RefreshCheckpoint;
  private completed = new Set<string>();
  private needsRebuild = false;
  private checkpointTimer?: ReturnType<typeof setTimeout>;
  private checkpointWrite = Promise.resolve();
  private logs: Array<{
    ts: number;
    seq: number;
    stage: string;
    level: 'info' | 'error';
    text: string;
  }> = [];
  private logSequence = 0;
  private summaries = new Map<string, string>();
  private friendMeta = new Map<string, Record<string, unknown>>();
  private groupMeta = new Map<string, Record<string, unknown>>();
  private scope: { uin: string; configId: string };
  private readonly selfUid: string;
  private readonly friendTimes: DirectoryTimeReader;
  private readonly groupTimes: GroupDirectoryTimeCache;
  private readonly maxSeqCaches: Record<
    'friends' | 'groups',
    {
      dirty: boolean;
      value?: Record<string, string>;
      checkedAt: number;
      inflight?: Promise<Record<string, string>>;
    }
  > = {
    friends: { dirty: true, checkedAt: 0 },
    groups: { dirty: true, checkedAt: 0 },
  };
  private readonly stopProfileWatch?: () => void;

  constructor(
    private readonly services: ContactDirectoryServices,
    private readonly session: AccountSession,
    cacheDir: string,
    watcher: DbWatchService,
    private readonly online: () => boolean,
    private readonly current: () => boolean,
    configId: string,
    private readonly host: ContactDirectoryHost,
    private readonly watchDelay = 2000,
    private readonly groupReconcileInterval = GROUP_MEMBERSHIP_RECONCILE_MS,
    private readonly archiveRoot?: string,
  ) {
    this.scope = { uin: session.context.uin, configId };
    const source = createHash('sha256')
      .update(session.msgDbPath ?? session.profileInfo.dbPath)
      .digest('hex');
    this.refreshStore = new JsonStore<{ task?: RefreshCheckpoint }>(
      join(cacheDir, `refresh-task-${source}.json`),
      () => ({}),
      { normalize: parseRefreshStore },
    );
    this.selfUid = session.selfUid;
    this.friendTimes = new DirectoryTimeReader(
      (cursor) => session.c2cMsgs.directoryTimePage(cursor),
      this.selfUid,
      session.context.uin,
    );
    const groupSourcePath = session.groupMsgs.sourcePath;
    const groupSource = createHash('sha256')
      .update(JSON.stringify([this.scope.uin, this.selfUid, configId, groupSourcePath ?? source]))
      .digest('hex');
    const readGroupTimes = <T>(read: () => Promise<T>) =>
      withDatabasePriority(
        'background',
        async () => {
          this.assertCurrent();
          const result = await read();
          this.assertCurrent();
          return result;
        },
        this.lifetime.signal,
      );
    this.groupTimes = new GroupDirectoryTimeCache(
      join(cacheDir, `group-directory-times-${groupSource}.json`),
      groupSourcePath,
      (codes) =>
        readGroupTimes(() =>
          session.groupMsgs.recentDirectoryTimes(codes, this.selfUid, this.scope.uin),
        ),
      (code) =>
        readGroupTimes(() => session.groupMsgs.directoryTimes(code, this.selfUid, this.scope.uin)),
      this.lifetime.signal,
    );
    services.groupInfo.setMemberRosterCache(join(cacheDir, 'group-members'));
    services.groupInfo.setGroupProfileCache(join(cacheDir, 'group-profiles'));
    const autoHistoryOptimization = this.host.createStorageOptimizationObserver?.({
      label: '联系人资料历史',
      scope: this.scope,
      archiveRoot: this.archiveRoot,
    });
    const manualHistoryOptimization = this.host.createStorageOptimizationObserver?.({
      label: '联系人资料历史',
      scope: this.scope,
      archiveRoot: this.archiveRoot,
      forceSeparateWhenIdle: true,
    });
    this.history = new ContactHistoryService(cacheDir, {
      onStorageOptimization: ({ source, event }) => {
        if (source === 'reclaim') manualHistoryOptimization?.(event);
        else autoHistoryOptimization?.(event);
      },
    });
    services.groupInfo.setContactHistory?.(this.history);
    this.stopHistoryCapture = installContactHistoryCapture(
      services,
      this.history,
      session.context.uin,
      () => this.isCurrent(),
      () => this.online(),
    );
    this.stopSearchCapture = installContentSearchCapture(services, services.contentSearch, () =>
      this.isCurrent(),
    );
    this.cache = new ContactMetricsService(
      join(cacheDir, 'metrics.json'),
      () => this.online() && this.current(),
      { interval: 200, concurrency: 4 },
      this.history,
    );
    services.accountWrite.contactMetrics = this.cache;
    services.peerStats.contactMetrics = this.cache;
    if (services.profileExtras) services.profileExtras.contactMetrics = this.cache;
    services.groupInfo.contactMetrics = this.cache;
    this.memberObserver = (groupId, members) =>
      withDatabaseSignal(this.lifetime.signal, async () => {
        if (!this.isCurrent()) return;
        if (members.some((member) => !validContactUid(member.uid))) return;
        try {
          const buddies = new Set((await this.friends()).map((friend) => friend.uid));
          this.assertCurrent();
          const ids = new Set(
            members.map((member) => member.uid).filter((uid) => buddies.has(uid)),
          );
          await this.cache.record(`group:${groupId}`, { friendCount: ids.size });
          const self = members.find(
            (member) =>
              (Boolean(this.selfUid) && member.uid === this.selfUid) ||
              (!member.uid && String(member.uin) === this.scope.uin),
          );
          if (self?.joinTime && self.joinTime > 1)
            await this.cache.record(`group:${groupId}`, { joinedAt: self.joinTime });
          this.assertCurrent();
          this.memberships.set(String(groupId), ids);
        } catch (error) {
          if (this.isCurrent() && !databaseRequestSignal()?.aborted) throw error;
        }
      });
    services.groupInfo.contactMembersObserved = this.memberObserver;
    this.cache.on('progress', (progress: ContactMetricsProgress) => this.updateTask(progress));
    this.cache.on('log', (message: string, stage?: string) => this.appendLog(message, stage));
    this.restoreRefresh();
    this.stopProfileWatch = services.intentSense?.onCachedProfilesChanged?.(() => {
      if (this.isCurrent()) this.cache.emit('profilesChanged');
    });
    const friendSourcePath = session.c2cMsgs?.sourcePath;
    for (const dbPath of new Set([friendSourcePath, groupSourcePath])) {
      if (!dbPath) continue;
      this.watches.push(
        watcher.mount({
          dbPath,
          onDbFileChangeHook: () => {
            if (dbPath === friendSourcePath) {
              this.friendTimes.invalidate();
              this.maxSeqCaches.friends.dirty = true;
            }
            if (dbPath === groupSourcePath) {
              this.groupTimes.invalidate();
              this.maxSeqCaches.groups.dirty = true;
            }
          },
        }),
      );
    }
    for (const dbPath of new Set([session.profileInfo.dbPath, session.groupMembers.dbPath])) {
      this.watches.push(
        watcher.mount({
          dbPath,
          onDbFileChangeHook: () => {
            if (dbPath === session.profileInfo.dbPath) this.requestCheck('profile');
            if (dbPath === session.groupMembers.dbPath) this.requestCheck('group');
          },
        }),
      );
    }
    // 首轮统一建立基线，避免启动先读一次名册、随后校准再读一次。
    this.requestCheck('group');
    this.requestCheck('profile');
  }

  private isCurrent(): boolean {
    return !this.disposed && !this.lifetime.signal.aborted && this.current();
  }

  private assertLifetime(): void {
    this.lifetime.signal.throwIfAborted();
    if (!this.isCurrent()) throw new DOMException('账号已切换', 'AbortError');
  }

  private assertCurrent(): void {
    this.assertLifetime();
    databaseRequestSignal()?.throwIfAborted();
  }

  async snapshot() {
    return {
      ...(await this.cache.snapshot()),
      ...this.status(),
    };
  }

  async localTimes() {
    this.assertCurrent();
    const result = await withDatabasePriority(
      'background',
      () => this.friendTimes.read(),
      this.lifetime.signal,
    );
    this.assertCurrent();
    return result;
  }
  async localGroupTimes(groupCodes: readonly string[]) {
    this.assertCurrent();
    const result = await this.groupTimes.read([...new Set(groupCodes)]);
    this.assertCurrent();
    return result;
  }
  prioritizeGroupTimes(groupCodes: readonly string[]) {
    if (this.isCurrent()) this.groupTimes.prioritize(groupCodes);
  }
  async localMaxSeqs(kind: 'friends' | 'groups') {
    this.assertCurrent();
    const cache = this.maxSeqCaches[kind];
    if (cache.inflight) {
      const result = await cache.inflight;
      this.assertCurrent();
      return result;
    }
    const messages = kind === 'friends' ? this.session.c2cMsgs : this.session.groupMsgs;
    const stale = cache.dirty || !messages.sourcePath;
    const shouldRefresh =
      !cache.value || (stale && Date.now() - cache.checkedAt >= MAX_SEQ_RECHECK_INTERVAL_MS);
    if (!shouldRefresh) return cache.value!;
    cache.dirty = false;
    const task = withDatabasePriority(
      'background',
      async () => {
        this.assertLifetime();
        const result = await messages.directoryMaxSeqs();
        this.assertLifetime();
        return result;
      },
      this.lifetime.signal,
    ).then(
      (result) => {
        cache.value = result;
        cache.checkedAt = Date.now();
        return result;
      },
      (error: unknown) => {
        cache.dirty = true;
        throw error;
      },
    );
    cache.inflight = task;
    const clear = () => {
      if (cache.inflight === task) cache.inflight = undefined;
    };
    task.then(clear, clear);
    const result = await task;
    this.assertCurrent();
    return result;
  }
  cachedProfiles() {
    this.assertCurrent();
    return this.services.intentSense.cachedProfileSummaries();
  }
  async localJoins() {
    return withDatabasePriority(
      'background',
      async () => {
        this.assertCurrent();
        const times = await this.session.groupMembers.selfJoinTimes(this.selfUid, this.scope.uin);
        this.assertCurrent();
        return Object.fromEntries(
          Object.entries(times).filter(([, value]) => validJoinTime(value)),
        );
      },
      this.lifetime.signal,
    );
  }
  async localGroupCharms() {
    return withDatabasePriority(
      'background',
      async () => {
        this.assertCurrent();
        const buddies = await this.services.profile.listBuddies();
        this.assertCurrent();
        const uids = buddies.map((row) => row.uid).filter(Boolean);
        const uins = buddies.map((row) => row.uin).filter((uin) => uin > 0n);
        if (this.selfUid) uids.push(this.selfUid);
        if (/^[1-9]\d*$/.test(this.scope.uin)) uins.push(BigInt(this.scope.uin));
        const charms = await this.session.groupMembers.listGlobalGroupCharmsByPeers(uids, uins);
        this.assertCurrent();
        return charms;
      },
      this.lifetime.signal,
    );
  }

  /** 进度校准不复制整份联系人指标缓存。 */
  status() {
    const task = this.host.tasks.snapshot().find((item) => item.id === this.taskId);
    const groupGraph = this.target === 'groupMembers' && this.cache.progress.phase === '整理结果';
    return {
      taskId: this.taskId,
      target: this.target,
      foreground: task?.foreground,
      actions: task?.actions ?? [],
      statusLabel: task?.statusLabel,
      relationGraphRevision: this.relationGraphRevision,
      progress: this.preparing
        ? { ...this.cache.progress, status: 'running' as const, phase: '本地资料' }
        : {
            ...this.cache.progress,
            phase: groupGraph ? '重新计算群交集' : this.cache.progress.phase,
          },
    };
  }

  private refreshPresentation({ missingOnly, target }: RefreshOptions) {
    return {
      destination: target === 'groupMembers' ? ('group-intersection' as const) : undefined,
      name:
        target === 'groupMembers'
          ? '更新全部群成员并重算群交集'
          : missingOnly
            ? '补齐好友/群信息缓存'
            : '更新好友/群信息缓存',
      display: {
        action:
          target === 'groupMembers'
            ? '更新群成员名单'
            : missingOnly
              ? '补齐联系人信息'
              : '更新联系人信息',
        context: target === 'groupMembers' ? '全部群聊' : '好友资料、群资料',
      },
    };
  }

  private restoreRefresh() {
    const saved = this.refreshStore.data.task;
    if (!saved) return;
    const status = saved.status === 'running' ? 'paused' : saved.status;
    const foreground = saved.foreground && saved.status !== 'running' && saved.status !== 'paused';
    this.refresh = { ...saved, status, foreground };
    this.completed = new Set(saved.done);
    this.taskId = saved.id;
    this.target = saved.options.target;
    this.needsRebuild = status !== 'completed';
    const lanes = {
      friends: { done: 0, total: 0, failed: 0 },
      groups: { done: 0, total: 0, failed: 0 },
    };
    for (const key of Object.keys(saved.plan ?? {})) {
      const lane = lanes[key.startsWith('group:') ? 'groups' : 'friends'];
      lane.total++;
      if (this.completed.has(key)) lane.done++;
    }
    for (const failure of saved.failures) lanes[failure.lane].failed++;
    const done = lanes.friends.done + lanes.groups.done;
    const total = lanes.friends.total + lanes.groups.total;
    this.cache.progress = { status, done, total, failed: saved.failures.length, phase: '', lanes };
    this.host.tasks.project(
      {
        ...this.refreshPresentation(saved.options),
        id: saved.id,
        kind: 'contacts',
        scope: this.scope,
        foreground,
        startedAt: saved.startedAt,
        updatedAt: saved.updatedAt,
        status,
        statusLabel: status === 'paused' ? '等待继续' : undefined,
        progress: status === 'completed' ? 100 : total ? (100 * done) / total : 0,
        note: `已完成 ${done}/${total} 项，${saved.failures.length} 项失败`,
        contactFailures: saved.failures,
        subtasks: this.contactSubtasks(lanes),
        actions: [],
      },
      this.refreshActions(saved.id, status),
    );
    this.archiveCompletedRefresh(saved);
  }

  /** 先保存已取得的资料，再发布引用这些结果的断点。 */
  private persistRefresh() {
    clearTimeout(this.checkpointTimer);
    this.checkpointTimer = undefined;
    const refresh = this.refresh;
    if (!refresh) return this.checkpointWrite;
    const snapshot = { ...refresh, done: [...this.completed] };
    const write = this.checkpointWrite
      .catch(() => {})
      .then(async () => {
        await this.cache.flush();
        this.refreshStore.replace({ task: snapshot }, true);
      });
    this.checkpointWrite = write;
    return write;
  }

  async backgroundRefresh(id: string) {
    const refresh = this.refresh;
    this.assertCurrent();
    if (refresh?.id !== id || refresh.options.target !== 'groupMembers')
      throw new Error('群成员更新批次已改变，请刷新');
    await this.handOffRefresh(id);
  }

  async controlGroupMemberRefresh(id: string, action: string, pageId?: string) {
    this.assertCurrent();
    const refresh = this.refresh;
    if (refresh?.id !== id || refresh.options.target !== 'groupMembers')
      throw new Error('群成员更新批次已改变，请刷新');
    await this.host.tasks.act(id, action);
    if (
      this.refresh === refresh &&
      refresh.foreground &&
      (action === 'resume' || action === 'retry')
    ) {
      if (!this.holdRefreshOnPage(pageId, () => this.handOffRefresh(id)))
        await this.handOffRefresh(id);
    }
  }

  private holdRefreshOnPage(pageId: string | undefined, handOff: () => Promise<void>) {
    return this.host.holdTaskOnPage(
      pageId,
      `group-refresh:${this.scope.configId ?? this.scope.uin}`,
      () => {
        void handOff();
      },
    );
  }

  private async handOffRefresh(id: string) {
    const refresh = this.refresh;
    if (
      refresh?.id !== id ||
      !refresh.foreground ||
      (refresh.status !== 'running' && refresh.status !== 'paused')
    )
      return;
    refresh.foreground = false;
    this.host.tasks.setForeground(id, false);
    this.cache.emit('changed');
    try {
      await this.persistRefresh();
    } catch (error) {
      this.refreshStorageError(error);
    }
  }

  private saveRefreshSoon() {
    this.checkpointTimer ??= setTimeout(() => {
      void this.persistRefresh().catch((error: unknown) => this.refreshStorageError(error));
    }, 500);
  }

  private refreshStorageError(error: unknown) {
    console.warn('[contacts] 任务断点保存失败', error);
    this.appendLog('保存失败：联系人任务断点未写入，请检查缓存目录');
  }

  async removeRefreshTask(id: string) {
    if (this.refresh?.id !== id) return;
    // 移除排在已有写入之后，不能被旧快照写回。
    clearTimeout(this.checkpointTimer);
    this.checkpointTimer = undefined;
    const refresh = this.refresh;
    this.refresh = undefined;
    const write = this.checkpointWrite
      .catch(() => {})
      .then(() => {
        this.refreshStore.replace({}, true);
      });
    this.checkpointWrite = write;
    try {
      await write;
      if (this.taskId === id) this.taskId = undefined;
      if (!this.refresh)
        this.cache.progress = { status: 'completed', done: 0, total: 0, failed: 0, phase: '' };
      this.cache.emit('changed');
    } catch (error) {
      this.refresh ??= refresh;
      throw error;
    }
  }

  private appendLog(message: string, stage = 'task') {
    this.logs = [
      ...this.logs,
      {
        ts: Date.now(),
        seq: ++this.logSequence,
        stage,
        level: message.includes('失败：') ? ('error' as const) : ('info' as const),
        text: message,
      },
    ].slice(-200);
    if (this.taskId)
      this.host.tasks.update(this.taskId, { details: this.taskDetails(), logs: this.logs });
  }
  private taskDetails() {
    return [...this.summaries.values()];
  }

  private async summarizeFriend(uin: string, uid: string) {
    this.assertCurrent();
    const byUin = await this.cache.row(`friend:${uin}`);
    this.assertCurrent();
    const byUid = await this.cache.row(`friend:${uid}`);
    this.assertCurrent();
    const values = {
      ...byUin,
      ...byUid,
    };
    this.summaries.set(
      `friend:${uin}`,
      `好友获取结果：${JSON.stringify({ QQ号: uin === uid ? null : uin, UID: uid, ...this.friendMeta.get(uin), 指标: formatMetrics(values) })}`,
    );
    this.appendLog(this.summaries.get(`friend:${uin}`)!, 'friends');
    if (this.taskId) this.host.tasks.update(this.taskId, { details: this.taskDetails() });
  }
  private async summarizeGroup(code: string) {
    this.assertCurrent();
    const values = await this.cache.row(`group:${code}`);
    this.assertCurrent();
    this.summaries.set(
      `group:${code}`,
      `群聊获取结果：${JSON.stringify({ 群号: code, ...this.groupMeta.get(code), 指标: formatMetrics(values) })}`,
    );
    this.appendLog(this.summaries.get(`group:${code}`)!, 'groups');
    if (this.taskId) this.host.tasks.update(this.taskId, { details: this.taskDetails() });
  }

  private async friends(options?: { allowOnlineFallback?: boolean }) {
    this.assertCurrent();
    const fallbackFromOnline = async (): Promise<RefreshContact[] | null> => {
      if (!this.online() || typeof this.services.accountWrite.friendRoster !== 'function')
        return null;
      const roster = await this.services.accountWrite.friendRoster(false, false, true);
      this.assertCurrent();
      return roster.friends
        .map((row) => ({
          uid: row.uid,
          uin: /^[1-9]\d*$/.test(row.uin) ? BigInt(row.uin) : 0n,
        }))
        .filter(
          (row) => validContactUid(row.uid) && row.uin > 0n && String(row.uin) !== this.scope.uin,
        );
    };
    let rows: Awaited<ReturnType<ContactDirectoryServices['profile']['listBuddies']>>;
    try {
      rows = await this.services.profile.listBuddies();
      this.assertCurrent();
    } catch (error) {
      this.assertCurrent();
      if (this.rosterReady) {
        return [...this.roster.entries()].map(([uid, uin]) => ({ uid, uin: BigInt(uin) }));
      }
      const online = await fallbackFromOnline().catch(() => null);
      if (online) return online;
      throw error;
    }
    const missingUinUids = rows
      .filter((row) => validContactUid(row.uid) && row.uin <= 0n)
      .map((row) => row.uid);
    let uinByUid: Map<string, bigint> | undefined;
    if (missingUinUids.length > 0) {
      const profiles = await this.services.profile
        .profilesByUids(missingUinUids)
        .catch(
          () => [] as Awaited<ReturnType<ContactDirectoryServices['profile']['profilesByUids']>>,
        );
      this.assertCurrent();
      uinByUid = new Map(profiles.filter((p) => p.uin > 0n).map((p) => [p.uid, p.uin]));
    }
    const normalized: RefreshContact[] = [];
    for (const row of rows) {
      if (!validContactUid(row.uid)) continue;
      const uin = row.uin > 0n ? row.uin : (uinByUid?.get(row.uid) ?? 0n);
      if (uin > 0n && String(uin) !== this.scope.uin) {
        normalized.push({ uid: row.uid, uin });
      }
    }
    if (normalized.length === 0 && options?.allowOnlineFallback) {
      const online = await fallbackFromOnline().catch(() => null);
      if (online && online.length > 0) return online;
    }
    return normalized;
  }

  private async conversationTargets() {
    this.assertCurrent();
    // 隐藏会话仍在 recent_contact 中；已删除会话需从独立列表补入。
    const [recent, deleted] = await Promise.all([
      this.services.recentContacts.getRecentContact(-1, 0, { summaryOnly: true }),
      this.services.deletedSessions.listDeletedSessions(),
    ]);
    this.assertCurrent();
    const users = new Map<string, RefreshContact>();
    for (const row of [...recent, ...deleted.filter((row) => row.resolvable)]) {
      const kind = classifyChatType(row.chatType);
      if (
        kind !== 'group' &&
        kind !== 'dataline' &&
        row.targetUid !== this.selfUid &&
        validContactUid(row.targetUid)
      ) {
        const rawUin = 'targetUin' in row ? String(row.targetUin) : '';
        const uin = /^[1-9]\d*$/.test(rawUin) ? BigInt(rawUin) : 0n;
        if (!users.has(row.targetUid) || uin > 0n)
          users.set(row.targetUid, { uid: row.targetUid, uin });
      }
    }
    return { users: [...users.values()] };
  }

  private async excludeLikeMetrics(
    profiles: Awaited<ReturnType<ContactDirectoryServices['profile']['profilesByUids']>>,
  ) {
    this.assertCurrent();
    const excluded = profiles.filter(isNonPersonalContact);
    await this.cache.removeMetrics(
      excluded.flatMap((profile) => [`friend:${profile.uid}`, `friend:${profile.uin}`]),
      ['likeCount', 'qqShow'],
    );
    this.assertCurrent();
    return new Set(excluded.map((profile) => profile.uid));
  }

  private async friendJobs(
    only?: string[],
    force = true,
    fields?: ContactMetric[],
    batch = false,
    maxAgeMs?: number,
    candidates: RefreshContact[] = [],
    plan?: RefreshCheckpoint['plan'],
  ): Promise<RefreshJob[]> {
    this.assertCurrent();
    if (
      fields &&
      !fields.some((field) => !GROUP_METRICS.has(field) && !BATCH_FRIEND_METRICS.has(field))
    )
      return [];
    const byUid = new Map(candidates.map((row) => [row.uid, row]));
    const buddies = await this.friends();
    this.assertCurrent();
    const buddyUids = new Set(buddies.map((friend) => friend.uid));
    for (const friend of buddies) byUid.set(friend.uid, friend);
    let friends = [...byUid.values()];
    const profiles =
      batch || candidates.length || !fields || fields.some(isPersonalContactMetric)
        ? await this.services.profile.profilesByUids(friends.map((friend) => friend.uid))
        : [];
    this.assertCurrent();
    const profilesByUid = new Map(profiles.map((profile) => [profile.uid, profile]));
    friends = friends
      .map((friend) => ({
        ...friend,
        uin: profilesByUid.get(friend.uid)?.uin || friend.uin,
      }))
      .filter((friend) => String(friend.uin) !== this.scope.uin);
    const nonPersonalUids = await this.excludeLikeMetrics(profiles);
    this.assertCurrent();
    if (batch)
      for (const profile of profiles) {
        this.friendMeta.set(profile.uin > 0n ? String(profile.uin) : profile.uid, {
          昵称: profile.nick,
          备注: profile.remark,
          年龄: profile.age,
          出生年份: profile.birthYear,
          生日: `${profile.birthMonth}-${profile.birthDay}`,
          性别: profile.gender,
          密友值: profile.intimacy,
          国家: profile.extInfo?.country,
          省份: profile.extInfo?.province,
          亲密关系: profile.extRelation?.displayId,
        });
      }
    const snapshot = force ? undefined : await this.cache.snapshot();
    this.assertCurrent();
    const jobs: ContactMetricJob[] = [];
    for (const friend of friends) {
      if (only && !only.includes(friend.uid)) continue;
      const uin = friend.uin > 0n ? String(friend.uin) : friend.uid,
        key = `friend:${uin}`;
      const row = snapshot?.rows[key];
      const personal = !nonPersonalUids.has(friend.uid);
      const needs = (metric: ContactMetric) =>
        (!fields || fields.includes(metric)) && needsMetricRefresh(row?.[metric], force, maxAgeMs);
      if (friend.uin > 0n && needs('level'))
        jobs.push({
          key: `${key}:level`,
          run: () =>
            typeof this.services.peerStats.getCloudProfile === 'function'
              ? this.services.peerStats.getCloudProfile(uin, 1)
              : this.services.peerStats.getQqLevel(uin, 1),
        });
      if (personal && friend.uin > 0n && needs('energy'))
        jobs.push({ key: `${key}:energy`, run: () => this.services.profileExtras.energy(uin, 1) });
      if (friend.uin > 0n && needs('schools'))
        jobs.push({
          key: `${key}:schools`,
          run: () => this.services.profileExtras.educationHistory(uin, 1),
        });
      if (
        friend.uin > 0n &&
        needs('profileDetails') &&
        typeof this.services.profileExtras?.details === 'function'
      )
        jobs.push({
          key: `${key}:details`,
          run: () => this.services.profileExtras.details(uin, 1),
        });
      if (
        personal &&
        friend.uin > 0n &&
        needs('qqShow') &&
        typeof this.services.peerStats.getQqShow === 'function'
      )
        jobs.push({
          key: `${key}:qqShow`,
          run: () => this.services.peerStats.getQqShow(uin, 1),
        });
      const missingIdentity = (
        [
          'level',
          'commonFriends',
          'commonGroups',
          'energy',
          'schools',
          'profileDetails',
          'qqShow',
        ] as const
      ).filter(
        (metric) =>
          friend.uin <= 0n &&
          (metric !== 'profileDetails' ||
            typeof this.services.profileExtras?.details === 'function') &&
          (metric !== 'qqShow' || typeof this.services.peerStats.getQqShow === 'function') &&
          (personal || !isPersonalContactMetric(metric)) &&
          needs(metric),
      );
      const planned = plan?.[key];
      if (plan && planned && !personal && !this.completed.has(key)) {
        const remaining = planned.filter((unit) => {
          const field = unit.slice(key.length + 1);
          if (field === 'common' || field === 'energy' || field === 'likes' || field === 'qqShow')
            return false;
          return field !== 'identity' || missingIdentity.length > 0;
        });
        if (remaining.length) plan[key] = remaining;
        else delete plan[key];
      }
      if (missingIdentity.length)
        jobs.push({
          key: `${key}:identity`,
          run: async () => {
            const error = new Error('本地资料及会话未提供 QQ 号，无法查询该项指标');
            for (const metric of missingIdentity) await this.cache.failed(key, metric, error);
            throw error;
          },
        });
      if (
        personal &&
        (!fields || fields.includes('likeCount')) &&
        needsMetricRefresh(snapshot?.rows[`friend:${friend.uid}`]?.likeCount, force, maxAgeMs)
      )
        jobs.push({
          key: `${key}:likes`,
          run: () => this.services.peerStats.getLikeCount(friend.uid, 1),
        });
      if (
        buddyUids.has(friend.uid) &&
        (needs('addedAt') || needs('direction') || needs('source') || needs('sourceGroup'))
      )
        jobs.push({
          key: `${key}:clue`,
          run: () => this.services.accountWrite.friendClue(friend.uid, 1),
        });
      if (personal && friend.uin > 0n && (needs('commonFriends') || needs('commonGroups')))
        jobs.push({
          key: `${key}:common`,
          run: async () => {
            const result = await this.services.accountWrite.commonRelationships(
              uin,
              1,
              'attributes',
            );
            const friendMissing = result.attributeFriendCount === null;
            const groupMissing = !!result.groupError || result.groups === null;
            if (
              (needs('commonFriends') && friendMissing) ||
              (needs('commonGroups') && groupMissing)
            )
              this.appendLog(
                `${key} 部分字段未取得：${[
                  needs('commonFriends') && friendMissing ? '共同好友数' : '',
                  needs('commonGroups') && groupMissing ? '共同群聊' : '',
                ]
                  .filter(Boolean)
                  .join('、')}`,
                'friends',
              );
            if (
              (!needs('commonFriends') || friendMissing) &&
              (!needs('commonGroups') || groupMissing)
            )
              throw new Error('共同关系部分字段读取失败');
          },
        });
    }
    const grouped = new Map<string, ContactMetricJob[]>();
    for (const job of jobs) {
      const key = job.key.split(':').slice(0, 2).join(':');
      const list = grouped.get(key) ?? [];
      list.push(job);
      grouped.set(key, list);
    }
    return [...grouped].flatMap<RefreshJob>(([key, candidates]) => {
      const allowed = plan?.[key];
      const work = plan ? candidates.filter((field) => allowed?.includes(field.key)) : candidates;
      if (!work.length) return [];
      const uin = key.slice('friend:'.length),
        uid = friends.find(
          (friend) => (friend.uin > 0n ? String(friend.uin) : friend.uid) === uin,
        )!.uid;
      const completed = batch ? this.completed : new Set<string>();
      return [
        {
          key,
          units: work.map((field) => field.key),
          label: `好友 ${this.friendMeta.get(uin)?.昵称 ?? ''}（${uin}）`,
          queueFields: batch,
          run: async (enqueue) => {
            this.assertCurrent();
            const failures: string[] = [];
            let attempted = false;
            const runField = async (job: ContactMetricJob) => {
              this.assertCurrent();
              if (completed.has(job.key)) return;
              if (!this.online()) throw new ContactMetricsOfflineError('QQ 暂不可在线查询');
              attempted = true;
              try {
                try {
                  await job.run();
                } catch (error) {
                  this.assertCurrent();
                  if (
                    !batch ||
                    this.cache.stopping ||
                    !this.online() ||
                    !(
                      error instanceof Error &&
                      error.message.startsWith('sso_request_outcome_unknown_timeout:')
                    )
                  )
                    throw error;
                  // 本批次全为只读操作；原生层已回收超时连接，重读一次使用新连接。
                  await job.run();
                }
                this.assertCurrent();
                completed.add(job.key);
                if (batch) this.saveRefreshSoon();
              } catch (error) {
                this.assertCurrent();
                if (error instanceof ContactMetricsOfflineError) throw error;
                if (!this.online()) throw new ContactMetricsOfflineError('QQ 暂不可在线查询');
                return `${job.key.split(':').at(-1)}：${error instanceof Error ? error.message : String(error)}`;
              }
            };
            try {
              if (enqueue) {
                const remaining = work.filter((field) => !completed.has(field.key));
                const reads = remaining.map((field) =>
                  enqueue(() => withDatabaseSignal(this.lifetime.signal, () => runField(field))),
                );
                for (const result of await Promise.allSettled(reads)) {
                  if (result.status === 'rejected') throw result.reason;
                  if (result.value) failures.push(result.value);
                }
              } else {
                for (const job of work) {
                  const failure = await runField(job);
                  if (failure) failures.push(failure);
                }
              }
            } finally {
              if (batch && attempted && this.isCurrent()) await this.summarizeFriend(uin, uid);
            }
            if (failures.length) {
              if (!work.some((field) => completed.has(field.key)))
                throw new Error(failures.join('；'));
              this.appendLog(`${key} 部分字段未取得：${failures.join('；')}`, 'friends');
            }
          },
        },
      ];
    });
  }

  async groupFriendSources(code: string) {
    this.assertCurrent();
    const [buddies, groups, members] = await Promise.all([
      this.friends({ allowOnlineFallback: true }),
      this.services.groupInfo.listGroupDirectory(),
      this.services.groupInfo.listExportMembers(BigInt(code)),
    ]);
    this.assertCurrent();
    const memberByUid = new Map<string, { uid: string; uin?: string }>();
    for (const row of members) {
      if (
        validContactUid(row.uid) &&
        (row.uin === undefined || row.uin !== '0') &&
        !memberByUid.has(row.uid)
      ) {
        memberByUid.set(row.uid, row);
      }
    }
    const memberUids = new Set(memberByUid.keys());
    const memberUins = new Set(
      [...memberByUid.values()].map((row) => row.uin).filter((uin): uin is string => Boolean(uin)),
    );
    const buddyUids = new Set(buddies.map((row) => row.uid));
    const buddyUins = new Set(buddies.map((row) => String(row.uin)));
    const expected = groups.find((group) => group.groupCode === code)?.memberCount;
    const rosterComplete = Boolean(expected && expected === memberUids.size);
    const friends = [
      ...new Map(
        buddies
          .filter(({ uid, uin }) => memberUids.has(uid) || memberUins.has(String(uin)))
          .map((row) => [row.uid, row]),
      ).values(),
    ];
    let nonFriendCount = 0;
    for (const member of memberByUid.values()) {
      const isSelf =
        (this.selfUid && member.uid === this.selfUid) ||
        Boolean(member.uin && member.uin === this.scope.uin);
      const isFriend =
        buddyUids.has(member.uid) || Boolean(member.uin && buddyUins.has(member.uin));
      if (!isSelf && !isFriend) nonFriendCount++;
    }
    const addedUids: string[] = [];
    const pendingUids: string[] = [];
    let unknown = 0;
    const oldest = Date.now() - 30 * 24 * 60 * 60 * 1000;
    const clues = await Promise.all(friends.map(({ uin }) => this.cache.row(`friend:${uin}`)));
    this.assertCurrent();
    for (const [index, { uid }] of friends.entries()) {
      const { addedAt, source, sourceGroup } = clues[index]!;
      if (
        typeof source?.value !== 'string' ||
        typeof sourceGroup?.value !== 'string' ||
        source.state === 'failed' ||
        sourceGroup.state === 'failed' ||
        (source.updatedAt ?? 0) < oldest ||
        (sourceGroup.updatedAt ?? 0) < (source.updatedAt ?? 0) ||
        (addedAt?.updatedAt ?? 0) > (source.updatedAt ?? 0)
      ) {
        pendingUids.push(uid);
      } else if (sourceGroup.value === code) {
        addedUids.push(uid);
      } else if (
        !sourceGroup.value &&
        (!source.value.trim() || /未知|群聊|群名片|群成员/.test(source.value))
      ) {
        unknown++;
      }
    }
    return {
      friendUids: friends.map(({ uid }) => uid),
      nonFriendCount,
      rosterComplete,
      addedUids,
      pendingUids,
      unknown,
    };
  }

  private async groupFriends(code: string, expected: number) {
    this.assertCurrent();
    const buddies = new Set((await this.friends()).map((friend) => friend.uid));
    this.assertCurrent();
    const local = await this.services.groupInfo.listExportMembers(BigInt(code));
    this.assertCurrent();
    let ids = new Set(local.map((row) => row.uid));
    let joinedAt: number | undefined;
    if (
      expected <= 0 ||
      local.length !== expected ||
      local.some((row) => !validContactUid(row.uid))
    ) {
      if (!this.online()) throw new ContactMetricsOfflineError('群成员需要在线补齐');
      const onlineMembers = await this.services.groupInfo.fetchOnlineMembers(Number(code), {
        force: true,
        priority: 1,
        observe: false,
      });
      this.assertCurrent();
      if (onlineMembers.some((row) => !validContactUid(row.uid)))
        throw new Error('群成员身份未完整返回');
      ids = new Set(onlineMembers.map((row) => row.uid));
      const self = onlineMembers.find(
        (member) =>
          this.selfUid && member.uid === this.selfUid && String(member.uin) === this.scope.uin,
      );
      if (validJoinTime(self?.joinTime)) joinedAt = self.joinTime;
    }
    const friends = new Set([...ids].filter((uid) => buddies.has(uid)));
    await this.cache.record(`group:${code}`, { friendCount: friends.size, joinedAt });
    this.assertCurrent();
    this.memberships.set(code, friends);
  }

  private async groupMetricJobs(
    groups: Awaited<ReturnType<ContactDirectoryServices['groupInfo']['listGroupDirectory']>>,
    fields: ContactMetric[] | undefined,
    force: boolean,
    maxAgeMs: number | undefined,
    plan: RefreshCheckpoint['plan'],
  ): Promise<RefreshJob[]> {
    if (!groups.length) return [];
    const snapshot = await this.cache.snapshot();
    this.assertCurrent();
    const requested = (key: string, metrics: readonly ContactMetric[], rowKey = key) => {
      if (plan && (!Object.hasOwn(plan, key) || this.completed.has(key))) return [];
      const units = plan?.[key];
      return metrics.filter((field) =>
        units?.length
          ? units.includes(`${key}:${field}`)
          : (!fields || fields.includes(field)) &&
            needsMetricRefresh(snapshot.rows[rowKey]?.[field], force, maxAgeMs),
      );
    };
    const work = groups
      .map((group) => {
        const key = `group:${group.groupCode}`;
        return {
          group,
          key,
          profile: requested(`${key}:profile`, GROUP_PROFILE_METRICS, key),
          local: requested(key, GROUP_LOCAL_METRICS),
        };
      })
      .filter(({ profile, local }) => profile.length || local.length);
    if (!work.length) return [];

    for (let offset = 0; !this.stopPreparing && offset < work.length; offset += 500) {
      const codes = work.slice(offset, offset + 500).map(({ group }) => BigInt(group.groupCode));
      const details = await this.services.groupInfo.listAllGroups(codes.length, 0, codes);
      this.assertCurrent();
      for (const group of details)
        this.groupMeta.set(String(group.groupCode), {
          群名: group.groupName,
          备注: group.remark,
          人数: group.memberCount,
          群容量: group.maxMemberCount,
          创建时间: group.createTime,
        });
    }

    let joins: Record<string, number> = {};
    if (!this.stopPreparing && work.some(({ profile }) => profile.includes('joinedAt'))) {
      joins = await this.localJoins().catch(() => ({}));
      this.assertCurrent();
    }
    const scores = new Map<string, number>();
    const activityCodes = work
      .filter(({ local }) => local.includes('activityScore'))
      .map(({ group }) => group.groupCode);
    for (let offset = 0; !this.stopPreparing && offset < activityCodes.length; offset += 500) {
      const codes = activityCodes.slice(offset, offset + 500);
      const ext = await this.services.groupInfo.listAllGroupsExt(codes.length, 0, codes);
      this.assertCurrent();
      const byCode = new Map(ext.map((row) => [String(row.groupCode), row.activityScore]));
      for (const code of codes) {
        const score = byCode.get(code);
        await this.cache.project(`group:${code}`, { activityScore: score ?? null });
        this.assertCurrent();
        if (score !== undefined) scores.set(code, score);
      }
    }

    const jobs: RefreshJob[] = [];
    for (const { group, key, profile, local } of work) {
      const code = group.groupCode;
      const meta = this.groupMeta.get(code);
      const label = meta?.群名 ? `${meta.群名}（${code}）` : `群 ${code}`;
      const score = scores.get(code);
      this.groupMeta.set(code, {
        ...meta,
        人数: group.memberCount,
        我的身份: group.role,
        消息提醒方式: group.notifyLevel,
        ...(score === undefined ? {} : { 群活跃度: score }),
      });
      if (profile.length) {
        const profileKey = `${key}:profile`;
        const joinedAt = joins[code];
        const readOnline = profile.some((field) => field !== 'joinedAt' || joinedAt === undefined);
        jobs.push({
          key: profileKey,
          units: profile.map((field) => `${profileKey}:${field}`),
          label: `${label}：群扩展资料`,
          online: readOnline,
          run: async () => {
            if (joinedAt !== undefined) {
              const known = (await this.cache.row(key)).joinedAt?.value;
              if (!validJoinTime(known) || known === joinedAt)
                await this.cache.record(key, { joinedAt });
            }
            if (readOnline) {
              const result = await this.services.groupInfo.getExtendedProfile(
                Number(code),
                true,
                true,
                1,
                { readLocalJoinTime: false },
              );
              this.assertCurrent();
              if (result.error) throw new Error(result.error);
            }
          },
        });
      }
      if (local.length)
        jobs.push({
          key,
          units: local.map((field) => `${key}:${field}`),
          label: `${label}：群聊指标`,
          online: false,
          run: async () => {
            try {
              if (local.includes('friendCount')) await this.groupFriends(code, group.memberCount);
            } catch (error) {
              this.assertCurrent();
              if (error instanceof ContactMetricsOfflineError) throw error;
              await this.cache.failed(key, 'friendCount', error);
              if (score === undefined) throw error;
              this.appendLog(
                `${key} 部分字段未取得：群内好友数；${error instanceof Error ? error.message : String(error)}`,
                'groups',
              );
            } finally {
              if (this.isCurrent()) await this.summarizeGroup(code);
            }
          },
        });
    }
    return jobs;
  }

  async rebuild(
    missingOnly = false,
    fields?: ContactMetric[],
    range: 'all' | 'older24h' = 'all',
    target: 'metrics' | 'groupMembers' = 'metrics',
    foreground = false,
    pageId?: string,
  ) {
    if (this.disposed || !this.current()) throw new Error('账号已切换');
    if (
      this.preparing ||
      this.cache.progress.status === 'running' ||
      this.cache.progress.status === 'paused'
    ) {
      if (this.target !== target)
        throw new Error('另一范围的联系人刷新任务正在进行，请先完成或取消该任务');
      return this.taskId;
    }
    const options = { missingOnly, fields, range, target };
    const showInPage =
      target === 'groupMembers' &&
      (this.holdRefreshOnPage(pageId, () => this.handOffRefresh(id)) || foreground);
    this.target = target;
    this.needsRebuild = true;
    this.completed = new Set();
    this.logs = [];
    this.summaries.clear();
    this.friendMeta.clear();
    this.groupMeta.clear();
    this.logSequence = 0;
    if (this.taskId) this.host.tasks.setActions(this.taskId, []);
    this.taskId = this.host.tasks.start({
      ...this.refreshPresentation(options),
      kind: 'contacts',
      scope: this.scope,
      foreground: showInPage,
      statusLabel: '本地资料',
      progress: 0,
    });
    const id = this.taskId;
    const now = Date.now();
    this.refresh = {
      id,
      options,
      startedAt: now,
      updatedAt: now,
      status: 'running',
      foreground: showInPage,
      done: [],
      graphDone: false,
      failures: [],
    };
    this.prepareRefresh(this.refresh);
    return id;
  }

  private prepareRefresh(refresh: RefreshCheckpoint) {
    this.preparing = true;
    this.stopPreparing = undefined;
    this.cache.progress = { ...this.cache.progress, status: 'running', phase: '本地资料' };
    const {
      id,
      options: { missingOnly, fields, range, target },
    } = refresh;
    const plan = refresh.plan;
    this.appendLog('开始读取本地资料，旧缓存保留到新数据获取成功');
    this.host.tasks.setActions(id, this.refreshActions(id, 'running'));
    void withDatabaseSignal(this.lifetime.signal, async () => {
      try {
        await this.persistRefresh();
        this.assertCurrent();
        const maxAgeMs = !plan && range === 'older24h' ? 24 * 60 * 60 * 1000 : undefined;
        const force = Boolean(plan) || (!missingOnly && range === 'all');
        const includeFriends =
          target === 'metrics' &&
          (!fields ||
            fields.some((field) => !GROUP_METRICS.has(field) && !BATCH_FRIEND_METRICS.has(field)));
        const includeBatchFriendMetrics =
          target === 'metrics' &&
          (!fields || fields.some((field) => BATCH_FRIEND_METRICS.has(field)));
        const includeConversationContacts =
          includeFriends &&
          (!fields ||
            fields.some(
              (field) =>
                !GROUP_METRICS.has(field) &&
                !FRIEND_CLUE_METRICS.has(field) &&
                !BATCH_FRIEND_METRICS.has(field),
            ));
        const targets = includeConversationContacts ? await this.conversationTargets() : undefined;
        this.assertCurrent();
        const jobs = includeFriends
          ? await this.friendJobs(undefined, force, fields, true, maxAgeMs, targets?.users, plan)
          : [];
        if (includeBatchFriendMetrics) {
          const selected = (fields ?? ['intimacy', 'intimacyScore']).filter(
            (field): field is 'intimacy' | 'intimacyScore' => BATCH_FRIEND_METRICS.has(field),
          );
          const batchKey = 'friend:fd4-metrics';
          let shouldRun = Boolean(
            plan ? Object.hasOwn(plan, batchKey) && !this.completed.has(batchKey) : force,
          );
          if (!shouldRun && !plan) {
            const [buddies, snapshot] = await Promise.all([this.friends(), this.cache.snapshot()]);
            this.assertCurrent();
            shouldRun = buddies.some((friend) => {
              const row = snapshot.rows[`friend:${friend.uin > 0n ? friend.uin : friend.uid}`];
              return selected.some((metric) => needsMetricRefresh(row?.[metric], false, maxAgeMs));
            });
          }
          if (shouldRun)
            jobs.push({
              key: batchKey,
              units: [batchKey],
              label: '好友名册、密友值与亲密度（批量）',
              run: async () => {
                this.assertCurrent();
                const summary = await this.services.accountWrite.friendMetrics(selected);
                this.assertCurrent();
                this.appendLog(
                  `好友名册、密友值与亲密度已刷新：共 ${summary.total} 位，更新密友值 ${summary.intimacyUpdated} 条、亲密度 ${summary.intimacyScoreUpdated} 条`,
                  'friends',
                );
              },
            });
        }
        this.assertCurrent();
        const includeGroups =
          target === 'groupMembers' || !fields || fields.some((field) => GROUP_METRICS.has(field));
        const groups = includeGroups ? await this.services.groupInfo.listGroupDirectory() : [];
        this.assertCurrent();
        if (target === 'groupMembers') {
          for (const group of groups)
            jobs.push({
              key: `group:${group.groupCode}`,
              label: `群成员名单（${group.groupCode}）`,
              run: async () => {
                this.assertCurrent();
                let count: number;
                try {
                  count = await this.services.groupInfo.refreshGroupMembers(group.groupCode);
                  this.assertCurrent();
                } catch (error) {
                  this.assertCurrent();
                  if (!this.online())
                    throw new ContactMetricsOfflineError('群成员更新等待 QQ 在线');
                  throw error;
                }
                this.summaries.set(
                  `group:${group.groupCode}`,
                  `群 ${group.groupCode}：已更新 ${count} 名成员`,
                );
                this.appendLog(this.summaries.get(`group:${group.groupCode}`)!, 'groups');
              },
            });
        } else {
          const includeBatchGroupMetrics =
            groups.length > 0 &&
            typeof this.services.groupInfo.fetchOnlineGroupList === 'function' &&
            (!fields || fields.some((field) => BATCH_GROUP_METRICS.has(field)));
          if (includeBatchGroupMetrics) {
            const batchGroupKey = 'group:fe5-list';
            let shouldRunGroupList = Boolean(
              plan
                ? Object.hasOwn(plan, batchGroupKey) && !this.completed.has(batchGroupKey)
                : force,
            );
            if (!shouldRunGroupList && !plan) {
              const snapshot = await this.cache.snapshot();
              this.assertCurrent();
              shouldRunGroupList = groups.some((group) =>
                needsMetricRefresh(
                  snapshot.rows[`group:${group.groupCode}`]?.groupList,
                  false,
                  maxAgeMs,
                ),
              );
            }
            if (shouldRunGroupList) {
              jobs.push({
                key: batchGroupKey,
                units: [batchGroupKey],
                label: '群云端基础资料与消息策略（批量）',
                run: async () => {
                  this.assertCurrent();
                  const list = await this.services.groupInfo.fetchOnlineGroupList(true);
                  this.assertCurrent();
                  this.appendLog(
                    `群云端基础资料与消息策略已刷新：共 ${list.length} 个群`,
                    'groups',
                  );
                },
              });
            }
          }
          jobs.push(...(await this.groupMetricJobs(groups, fields, force, maxAgeMs, plan)));
        }
        this.assertCurrent();
        if (this.stopPreparing) {
          this.finishPreparing(refresh, this.stopPreparing === 'pause' ? 'paused' : 'cancelled');
          return;
        }
        if (!plan) refresh.plan = Object.fromEntries(jobs.map((job) => [job.key, job.units ?? []]));
        const byKey = new Map(jobs.map((job) => [job.key, job]));
        const keys = Object.keys(refresh.plan!);
        const completed = keys.filter((key) => this.completed.has(key));
        const pending = keys
          .filter((key) => !this.completed.has(key))
          .map((key): RefreshJob => {
            const job = byKey.get(key);
            if (
              job &&
              (refresh.plan?.[key] ?? []).every(
                (unit) => this.completed.has(unit) || job.units?.includes(unit),
              )
            )
              return job;
            return {
              key,
              online: false,
              run: async () => {
                throw new Error('原任务的联系人或资料范围已变化');
              },
            };
          });
        await this.persistRefresh();
        this.assertCurrent();
        if (this.stopPreparing) {
          this.finishPreparing(refresh, this.stopPreparing === 'pause' ? 'paused' : 'cancelled');
          return;
        }
        this.appendLog(`本地资料读取完成，准备 ${pending.length} 项查询`);
        this.needsRebuild = false;
        this.cache.start(
          pending.map<ContactMetricJob>((job) => ({
            ...job,
            run: (enqueue) =>
              withDatabaseSignal(this.lifetime.signal, async () => {
                this.assertCurrent();
                const result = await job.run(enqueue);
                this.assertCurrent();
                this.completed.add(job.key);
                if (target === 'groupMembers') refresh.graphDone = false;
                return result;
              }),
          })),
          target === 'groupMembers' ? '群成员名单' : '好友在线指标',
          target === 'groupMembers'
            ? async () => {
                this.assertCurrent();
                if (refresh.graphDone) return;
                this.appendLog('群成员更新结束，开始重新计算群交集');
                await withDatabaseSignal(this.lifetime.signal, () =>
                  this.services.groupInfo.getRelationGraphSummary({ force: true }),
                );
                if (!this.current() || this.disposed) return;
                refresh.graphDone = true;
                this.relationGraphRevision++;
                this.appendLog('群交集已重新计算');
                this.cache.emit('relationGraphChanged');
              }
            : undefined,
          completed,
        );
      } catch (error) {
        if (!this.isCurrent()) return;
        this.appendLog(`准备失败：${error instanceof Error ? error.message : String(error)}`);
        this.finishPreparing(
          refresh,
          'failed',
          error instanceof Error ? error.message : String(error),
        );
      } finally {
        this.preparing = false;
        if (this.isCurrent()) this.cache.emit('changed');
      }
    });
  }

  private finishPreparing(
    refresh: RefreshCheckpoint,
    status: 'paused' | 'cancelled' | 'failed',
    note?: string,
  ) {
    refresh.status = status;
    this.cache.progress = { ...this.cache.progress, status };
    this.host.tasks.finish(refresh.id, status, { note, details: this.taskDetails() });
    this.host.tasks.setActions(refresh.id, this.refreshActions(refresh.id, status));
    refresh.updatedAt =
      this.host.tasks.snapshot().find((task) => task.id === refresh.id)?.updatedAt ?? Date.now();
    void this.persistRefresh().catch((error: unknown) => this.refreshStorageError(error));
  }

  private contactSubtasks(lanes: ContactMetricsProgress['lanes']) {
    return lanes
      ? Object.entries(lanes).map(([key, lane]) => ({
          label: key === 'friends' ? '好友' : '群聊',
          ...lane,
        }))
      : [];
  }

  private refreshActions(id: string, status: ContactMetricsProgress['status']) {
    const assertTask = () => {
      if (!this.isCurrent() || this.refresh?.id !== id) throw new Error('请回到原账号和数据源继续');
      return this.refresh;
    };
    const stop = (mode: 'pause' | 'cancel') => {
      const current = assertTask();
      if (this.preparing) {
        this.stopPreparing = mode;
        this.host.tasks.update(id, { statusLabel: mode === 'pause' ? '暂停收尾中' : '取消收尾中' });
        this.host.tasks.setActions(id, []);
      } else if (mode === 'pause') this.cache.pause();
      else if (this.needsRebuild) {
        this.host.tasks.resume(id);
        this.finishPreparing(current, 'cancelled');
      } else this.cache.cancel();
    };
    if (status === 'running')
      return [
        { id: 'pause', label: '暂停', run: () => stop('pause') },
        { id: 'stop', label: '取消', run: () => stop('cancel') },
      ];
    if (status === 'completed') return [];
    const retry = {
      id: status === 'paused' ? 'resume' : 'retry',
      label:
        status === 'paused'
          ? '继续'
          : this.needsRebuild && !this.refresh?.plan
            ? '重新准备'
            : status === 'failed'
              ? '仅重试失败项'
              : '继续',
      run: () => {
        const current = assertTask();
        current.status = 'running';
        this.host.tasks.resume(id);
        if (this.needsRebuild) this.prepareRefresh(current);
        else this.cache.resume();
      },
    };
    return status === 'paused'
      ? [retry, { id: 'stop', label: '取消', run: () => stop('cancel') }]
      : [retry];
  }

  private archiveCompletedRefresh(refresh: RefreshCheckpoint) {
    if (
      refresh.status === 'completed' &&
      !refresh.failures.length &&
      (refresh.options.target !== 'groupMembers' || refresh.graphDone)
    )
      this.host.archiveCompletedTask(this.archiveRoot, refresh.id);
  }

  private updateTask(progress: ContactMetricsProgress) {
    const refresh = this.refresh;
    if (!refresh || this.disposed) return;
    const id = refresh.id;
    refresh.status = progress.status;
    refresh.failures = this.cache.failedItems();
    const patch = {
      progress: progress.total ? (progress.done / progress.total) * 100 : 100,
      statusLabel: this.cache.pausing ? '暂停收尾中' : progress.phase,
      note: `已处理 ${progress.done}/${progress.total} 项，${progress.failed} 项失败`,
      details: this.taskDetails(),
      logs: this.logs,
      contactFailures: refresh.failures,
      subtasks: this.contactSubtasks(progress.lanes),
    };
    if (progress.status === 'running') this.host.tasks.update(id, patch);
    else
      this.host.tasks.finish(id, progress.status, {
        ...patch,
        statusLabel:
          progress.status === 'failed'
            ? '部分完成'
            : progress.status === 'paused'
              ? this.cache.pausing
                ? '已暂停'
                : '等待 QQ 在线'
              : undefined,
      });
    this.host.tasks.setActions(
      id,
      progress.status === 'running' && this.cache.pausing
        ? []
        : this.refreshActions(id, progress.status),
    );
    if (progress.status === 'running') this.saveRefreshSoon();
    else {
      refresh.updatedAt =
        this.host.tasks.snapshot().find((task) => task.id === id)?.updatedAt ?? Date.now();
      void this.persistRefresh()
        .then(() => {
          if (this.refresh === refresh) this.archiveCompletedRefresh(refresh);
        })
        .catch((error: unknown) => this.refreshStorageError(error));
    }
  }

  private requestCheck(kind?: 'profile' | 'group') {
    if (!this.isCurrent()) return;
    if (kind) this.pendingKinds.add(kind);
    if (this.checking || !this.pendingKinds.size) return;
    const now = performance.now();
    const earliest = now + this.watchDelay;
    const due = this.pendingKinds.has('profile')
      ? earliest
      : Math.max(earliest, this.nextGroupCheckAt);
    if (this.timer && this.timerDueAt <= due) return;
    clearTimeout(this.timer);
    this.timerDueAt = due;
    this.timer = setTimeout(
      () => {
        this.timer = undefined;
        void withDatabasePriority('background', () => this.checkChanges(), this.lifetime.signal);
      },
      Math.ceil(due - now),
    );
    this.timer.unref?.();
  }

  private async checkChanges() {
    if (!this.isCurrent()) return;
    const kinds = new Set(this.pendingKinds);
    if (performance.now() < this.nextGroupCheckAt) kinds.delete('group');
    if (!kinds.size) {
      this.requestCheck();
      return;
    }
    this.checking = true;
    for (const kind of kinds) this.pendingKinds.delete(kind);
    try {
      this.assertCurrent();
      const next =
        kinds.has('profile') || !this.rosterReady
          ? new Map((await this.friends()).map((row) => [row.uid, String(row.uin)]))
          : this.roster;
      const rosterChanged =
        this.rosterReady && next !== this.roster
          ? [...new Set([...this.roster.keys(), ...next.keys()])].filter(
              (uid) => this.roster.get(uid) !== next.get(uid),
            )
          : [];
      const addedFriends = rosterChanged.filter((uid) => next.has(uid) && !this.roster.has(uid));
      const changedFriendKeys = rosterChanged.flatMap((uid) =>
        [this.roster.get(uid), next.get(uid)].flatMap((uin) => (uin ? [`friend:${uin}`] : [])),
      );
      this.roster = next;
      this.rosterReady = true;
      if (changedFriendKeys.length) {
        await this.cache.removeMetrics(
          [...new Set(changedFriendKeys)],
          ['addedAt', 'direction', 'source', 'sourceGroup'],
        );
        this.assertCurrent();
      }
      if (kinds.has('profile')) {
        const cachedLikeUids = (await this.cache.keysForMetric('likeCount'))
          .filter((key) => key.startsWith('friend:u_'))
          .map((key) => key.slice('friend:'.length));
        const cachedQqShowUids = (await this.cache.keysForMetric('qqShow'))
          .filter((key) => key.startsWith('friend:u_'))
          .map((key) => key.slice('friend:'.length));
        this.assertCurrent();
        const uids = [...new Set([...next.keys(), ...cachedLikeUids, ...cachedQqShowUids])];
        const profiles: Awaited<ReturnType<ContactDirectoryServices['profile']['profilesByUids']>> =
          [];
        // 每批完成后才投递下一批，避免后台资料读取长期占用同库连接。
        for (let offset = 0; offset < uids.length; offset += PROFILE_RECONCILE_BATCH_SIZE) {
          profiles.push(
            ...(await this.services.profile.profilesByUids(
              uids.slice(offset, offset + PROFILE_RECONCILE_BATCH_SIZE),
            )),
          );
          this.assertCurrent();
        }
        this.nonPersonalFriendUids = await this.excludeLikeMetrics(profiles);
        this.assertCurrent();
        const signature = JSON.stringify(
          profiles.map((profile) => [
            profile.uid,
            profile.nick,
            profile.remark,
            profile.age,
            profile.birthYear,
            profile.birthMonth,
            profile.birthDay,
            profile.intimacy,
            profile.gender,
            profile.isBot,
            profile.extInfo?.isEnterprise,
            profile.extRelation,
            profile.extInfo?.country,
            profile.extInfo?.province,
          ]),
        );
        if (signature !== this.profileSignature || rosterChanged.length)
          this.cache.emit('baseChanged');
        this.profileSignature = signature;
      }
      if (!kinds.has('group') && !rosterChanged.length) return;
      // 好友名册发生变化时及时重算交集，并合并已经等待的群资料校准。
      if (this.pendingKinds.delete('group')) kinds.add('group');
      this.nextGroupCheckAt = performance.now() + this.groupReconcileInterval;
      const groups = await this.services.groupInfo.listGroupDirectory();
      this.assertCurrent();
      const codes = new Set(groups.map((group) => group.groupCode));
      const directAffected = new Set(rosterChanged.filter((uid) => next.has(uid)));
      const hadGroupBaseline = this.groupBaselineReady;
      const removedCodes = hadGroupBaseline
        ? [...this.groupCodes].filter((code) => !codes.has(code))
        : [];
      const groupSetChanged =
        hadGroupBaseline &&
        (removedCodes.length > 0 || [...codes].some((code) => !this.groupCodes.has(code)));
      const previousGroupCodes = new Set(this.groupCodes);
      this.groupCodes = codes;
      this.groupBaselineReady = true;
      if (kinds.has('group'))
        for (let offset = 0; ; offset += 500) {
          this.assertCurrent();
          const ext = await this.services.groupInfo.listAllGroupsExt(500, offset);
          this.assertCurrent();
          if (ext.length < 500) break;
        }
      const memberSnapshot = await this.services.groupInfo.contactMembershipSnapshot(
        [...next.keys()],
        [...codes],
      );
      this.assertCurrent();
      for (const removedCode of removedCodes) {
        const previous = this.memberships.get(removedCode);
        if (previous) for (const uid of previous) if (next.has(uid)) directAffected.add(uid);
        this.memberships.delete(removedCode);
      }
      for (const group of groups) {
        if (!this.current() || this.disposed) return;
        const summary = memberSnapshot.get(group.groupCode);
        const ids = summary?.friends ?? new Set<string>();
        const previous = this.memberships.get(group.groupCode);
        const isNewGroup = hadGroupBaseline && !previousGroupCodes.has(group.groupCode);
        const delta =
          previous !== undefined
            ? [...new Set([...ids, ...previous])].filter(
                (uid) => ids.has(uid) !== previous.has(uid),
              )
            : isNewGroup
              ? [...ids]
              : [];
        for (const uid of delta) if (next.has(uid)) directAffected.add(uid);
        this.memberships.set(group.groupCode, ids);
        if (summary?.total === group.memberCount && group.memberCount > 0) {
          await this.cache.recordIfChanged(`group:${group.groupCode}`, {
            friendCount: [...ids].filter((uid) => next.has(uid)).length,
          });
          this.assertCurrent();
        }
      }
      this.assertCurrent();
      this.cache.emit('baseChanged');
      for (const uid of directAffected)
        if (this.nonPersonalFriendUids.has(uid)) directAffected.delete(uid);
      if (directAffected.size > 0) {
        await this.cache.stale(
          [...directAffected].flatMap((uid) => (next.has(uid) ? [`friend:${next.get(uid)}`] : [])),
          ['commonGroups', 'commonFriends'],
        );
      }
      if (groupSetChanged) {
        const restUins = [...next.entries()]
          .filter(([uid]) => !directAffected.has(uid) && !this.nonPersonalFriendUids.has(uid))
          .map(([, uin]) => `friend:${uin}`);
        if (restUins.length > 0) await this.cache.stale(restUins, ['commonGroups']);
      }
      this.assertCurrent();
      // 群增删或大范围成员变动只在本地标 stale，避免无人值守下批量发 0x42d_4 / 0xcf4。
      if (
        this.online() &&
        directAffected.size > 0 &&
        directAffected.size <= MAX_AUTO_COMMON_REFRESH
      )
        for (const uid of directAffected) {
          if (!this.current() || this.disposed) return;
          const uin = next.get(uid);
          if (uin) {
            await this.services.accountWrite.commonRelationships(uin, 1, 'attributes');
            this.assertCurrent();
          }
        }
      if (this.online() && addedFriends.length) {
        for (const job of await this.friendJobs(addedFriends, false, [
          'level',
          'likeCount',
          'addedAt',
          'direction',
        ])) {
          if (!this.current() || this.disposed || !this.online()) return;
          try {
            await job.run();
          } catch {
            /* 单个好友缺少在线字段不阻断其余更新。 */
          }
        }
      }
    } catch (error) {
      if (this.isCurrent() && !databaseRequestSignal()?.aborted)
        console.warn('[contacts] 增量校准失败', error);
    } finally {
      this.checking = false;
      this.requestCheck();
    }
  }

  async dispose() {
    if (this.disposed) return;
    this.stopSearchCapture();
    this.stopHistoryCapture();
    this.stopProfileWatch?.();
    this.services.groupInfo.disposeGroupProfiles();
    this.disposed = true;
    this.lifetime.abort();
    this.groupTimes.flush();
    this.stopPreparing = 'cancel';
    this.pendingKinds.clear();
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    for (const watch of this.watches.splice(0)) watch.unmount();
    if (this.services.groupInfo.contactMembersObserved === this.memberObserver)
      this.services.groupInfo.contactMembersObserved = undefined;
    if (this.services.groupInfo.contactMetrics === this.cache)
      this.services.groupInfo.contactMetrics = undefined;
    if (this.services.accountWrite.contactMetrics === this.cache)
      this.services.accountWrite.contactMetrics = undefined;
    if (this.services.peerStats.contactMetrics === this.cache)
      this.services.peerStats.contactMetrics = undefined;
    if (this.services.profileExtras?.contactMetrics === this.cache)
      this.services.profileExtras.contactMetrics = undefined;
    if (this.taskId) {
      this.host.tasks.finish(this.taskId, 'cancelled');
      this.host.tasks.setActions(this.taskId, []);
    }
    if (this.refresh?.status === 'running') this.refresh.status = 'paused';
    await this.cache
      .dispose()
      .catch((error: unknown) => console.warn('[contacts] 关闭时缓存保存失败', error));
    try {
      await this.persistRefresh();
    } catch (error) {
      console.warn('[contacts] 关闭时任务断点保存失败', error);
    }
    await this.history.dispose();
  }
}
