import { EventEmitter } from 'node:events';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { ContactHistoryService } from './contact_history';
import { removeBatchCommonFriendCounts } from '../common/contact_directory_preferences';

export type ContactRefreshScope = 'profileDetails' | 'qqShow' | 'groupList';

export const CONTACT_REFRESH_SCOPES: readonly ContactRefreshScope[] = [
  'profileDetails',
  'qqShow',
  'groupList',
];

const REFRESH_SCOPE_SET = new Set<string>(CONTACT_REFRESH_SCOPES);

export type ContactMetric =
  | 'level'
  | 'likeCount'
  | 'addedAt'
  | 'direction'
  | 'commonFriends'
  | 'commonGroups'
  | 'friendCount'
  | 'activityScore'
  | 'energy'
  | 'intimacy'
  | 'intimacyScore'
  | 'source'
  | 'sourceGroup'
  | 'schools'
  | 'joinedAt'
  | 'grade'
  | 'freezeState'
  | ContactRefreshScope;

export interface ContactMetricMeta {
  readonly key: ContactMetric;
  readonly label: string;
  readonly target: 'friend' | 'group';
  /** `'refreshScope'` 仅记录新鲜度时间戳，不存指标值也不写入字段历史。 */
  readonly kind: 'value' | 'refreshScope';
  /** 仅面向普通个人好友有效，机器人/企点账号跳过。 */
  readonly personalOnly?: boolean;
  /** 随批量接口一起刷新。 */
  readonly batch?: boolean;
}

/** 单源联系人指标元数据定义（供 IPC schema、刷新策略与展示文案共用）。 */
export const CONTACT_METRIC_META: Readonly<Record<ContactMetric, ContactMetricMeta>> = {
  level: { key: 'level', label: 'QQ 等级', target: 'friend', kind: 'value' },
  likeCount: {
    key: 'likeCount',
    label: '获赞数',
    target: 'friend',
    kind: 'value',
    personalOnly: true,
  },
  addedAt: { key: 'addedAt', label: '添加时间', target: 'friend', kind: 'value' },
  direction: { key: 'direction', label: '添加方向', target: 'friend', kind: 'value' },
  commonFriends: {
    key: 'commonFriends',
    label: '共同好友数',
    target: 'friend',
    kind: 'value',
    personalOnly: true,
  },
  commonGroups: {
    key: 'commonGroups',
    label: '共同群聊',
    target: 'friend',
    kind: 'value',
    personalOnly: true,
  },
  friendCount: { key: 'friendCount', label: '群内好友数', target: 'group', kind: 'value' },
  activityScore: { key: 'activityScore', label: '群活跃度', target: 'group', kind: 'value' },
  energy: {
    key: 'energy',
    label: 'QQ 能量值',
    target: 'friend',
    kind: 'value',
    personalOnly: true,
  },
  intimacy: { key: 'intimacy', label: '密友值', target: 'friend', kind: 'value', batch: true },
  intimacyScore: {
    key: 'intimacyScore',
    label: '亲密度',
    target: 'friend',
    kind: 'value',
    batch: true,
  },
  source: { key: 'source', label: '添加来源', target: 'friend', kind: 'value' },
  sourceGroup: { key: 'sourceGroup', label: '来源群', target: 'friend', kind: 'value' },
  schools: { key: 'schools', label: '学校', target: 'friend', kind: 'value' },
  joinedAt: { key: 'joinedAt', label: '我的入群时间', target: 'group', kind: 'value' },
  grade: { key: 'grade', label: '群等级', target: 'group', kind: 'value' },
  freezeState: { key: 'freezeState', label: '冻结状态', target: 'group', kind: 'value' },
  profileDetails: {
    key: 'profileDetails',
    label: '详细资料',
    target: 'friend',
    kind: 'refreshScope',
  },
  qqShow: {
    key: 'qqShow',
    label: 'QQ 秀',
    target: 'friend',
    kind: 'refreshScope',
    personalOnly: true,
  },
  groupList: {
    key: 'groupList',
    label: '群云端资料',
    target: 'group',
    kind: 'refreshScope',
    batch: true,
  },
};

export const CONTACT_METRICS: readonly ContactMetric[] = Object.keys(
  CONTACT_METRIC_META,
) as ContactMetric[];

export function isContactMetric(value: unknown): value is ContactMetric {
  return typeof value === 'string' && Object.hasOwn(CONTACT_METRIC_META, value);
}

export function isContactRefreshScope(metric: ContactMetric): metric is ContactRefreshScope {
  return REFRESH_SCOPE_SET.has(metric);
}

export function isPersonalContactMetric(metric: string): boolean {
  return isContactMetric(metric) && CONTACT_METRIC_META[metric].personalOnly === true;
}
export type MetricValue = number | string | string[] | Array<{ groupCode: string; name: string }>;
export interface MetricCell {
  value?: MetricValue;
  updatedAt?: number;
  attemptedAt: number;
  state: 'ready' | 'failed' | 'stale';
  error?: string;
  source?: 'commonAttributes';
}
export type ContactMetricRows = Record<string, Partial<Record<ContactMetric, MetricCell>>>;
export interface ContactMetricsSnapshot {
  revision: number;
  rows: ContactMetricRows;
}
type EnqueueContactField = <T>(read: () => Promise<T>) => Promise<T>;
export interface ContactMetricJob {
  key: string;
  label?: string;
  online?: boolean;
  queueFields?: boolean;
  run: (enqueue?: EnqueueContactField) => Promise<unknown>;
}
export type ContactMetricsLaneKey = 'friends' | 'groups';
export interface ContactMetricJobFailure {
  lane: ContactMetricsLaneKey;
  label: string;
  error: string;
}
export class ContactMetricsOfflineError extends Error {}
export interface ContactMetricsLane {
  done: number;
  total: number;
  failed: number;
}
export interface ContactMetricsProgress {
  status: 'running' | 'completed' | 'failed' | 'cancelled' | 'paused';
  done: number;
  total: number;
  failed: number;
  phase: string;
  lanes?: { friends: ContactMetricsLane; groups: ContactMetricsLane };
}

/** 账号共享的指标缓存；在线工作统一排队，缓存写入与展示事件有界合并。 */
export class ContactMetricsService extends EventEmitter {
  private rows: ContactMetricRows = {};
  private revision = 0;
  private active = true;
  private loaded: Promise<void>;
  private writes = Promise.resolve();
  private dirty = false;
  private flushTimer?: ReturnType<typeof setTimeout>;
  private eventTimer?: ReturnType<typeof setTimeout>;
  private queue: Array<{ priority: number; run: () => void; cancel: () => void }> = [];
  private inflight = new Map<string, Promise<unknown>>();
  private running = 0;
  private lastStart = 0;
  private pumpTimer?: ReturnType<typeof setTimeout>;
  private sequences = new Map<string, number>();
  private jobs: ContactMetricJob[] = [];
  private failedJobs: Array<{ job: ContactMetricJob; failure: ContactMetricJobFailure }> = [];
  private jobRunning = false;
  private cancelled = false;
  private pauseRequested = false;
  private afterRun?: () => Promise<void>;
  progress: ContactMetricsProgress = {
    status: 'completed',
    done: 0,
    total: 0,
    failed: 0,
    phase: '',
  };

  constructor(
    private readonly path: string,
    private readonly isOnline: () => boolean,
    private readonly options = { interval: 500, concurrency: 2 },
    private readonly history?: ContactHistoryService,
  ) {
    super();
    this.loaded = this.load().then(() => {
      this.rows = removeBatchCommonFriendCounts(this.rows);
    });
  }

  private async load() {
    let stored: ContactMetricRows = {};
    if (this.history) {
      try {
        stored = await this.history.projections(false);
        this.rows = stored;
      } catch (error) {
        console.warn('[contacts] 历史指标读取失败，尝试保留的旧缓存', error);
      }
    }
    try {
      const data: unknown = JSON.parse(await readFile(this.path, 'utf8'));
      if (
        !data ||
        typeof data !== 'object' ||
        !('version' in data) ||
        data.version !== 1 ||
        !('rows' in data) ||
        !data.rows ||
        typeof data.rows !== 'object' ||
        Array.isArray(data.rows)
      )
        return;
      const parsed: ContactMetricRows = {};
      for (const [key, row] of Object.entries(data.rows)) {
        if (!/^(friend|group):[\w-]+$/.test(key) || !row || typeof row !== 'object') continue;
        const cells: Partial<Record<ContactMetric, MetricCell>> = {};
        for (const metric of CONTACT_METRICS) {
          const cell: unknown = Reflect.get(row, metric);
          if (
            !cell ||
            typeof cell !== 'object' ||
            !('attemptedAt' in cell) ||
            typeof cell.attemptedAt !== 'number'
          )
            continue;
          const value =
            !isContactRefreshScope(metric) &&
            'value' in cell &&
            validMetricValue(metric, cell.value)
              ? cell.value
              : undefined;
          const failed = 'state' in cell && cell.state === 'failed';
          if (
            value !== undefined ||
            failed ||
            ('updatedAt' in cell && typeof cell.updatedAt === 'number')
          ) {
            cells[metric] = {
              value,
              attemptedAt: cell.attemptedAt,
              updatedAt:
                'updatedAt' in cell && typeof cell.updatedAt === 'number'
                  ? cell.updatedAt
                  : undefined,
              state: failed ? 'failed' : 'stale',
              ...('source' in cell && cell.source === 'commonAttributes'
                ? { source: cell.source }
                : {}),
              error:
                failed && 'error' in cell && typeof cell.error === 'string'
                  ? cell.error
                  : undefined,
            };
          }
        }
        parsed[key] = cells;
      }
      this.rows = { ...parsed, ...stored };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        console.warn('[contacts] 缓存读取失败', error);
      if (this.history) {
        try {
          this.rows = await this.history.projections(false);
        } catch {
          this.rows = stored;
        }
      }
    }
  }

  async snapshot(): Promise<ContactMetricsSnapshot> {
    await this.loaded;
    return { revision: this.revision, rows: structuredClone(this.rows) };
  }
  async row(key: string) {
    await this.loaded;
    return structuredClone(this.rows[key] ?? {});
  }
  async rowsFor(keys: readonly string[]): Promise<ContactMetricRows> {
    await this.loaded;
    const rows: ContactMetricRows = {};
    for (const key of keys) {
      if (Object.hasOwn(this.rows, key)) rows[key] = structuredClone(this.rows[key]!);
    }
    return rows;
  }
  async keysForMetric(metric: ContactMetric) {
    await this.loaded;
    return Object.keys(this.rows).filter((key) => this.rows[key]?.[metric]);
  }

  private changed() {
    this.revision++;
    this.dirty = true;
    if (!this.eventTimer)
      this.eventTimer = setTimeout(() => {
        this.eventTimer = undefined;
        if (this.active) this.emit('changed', this.revision);
      }, 250);
    if (!this.flushTimer)
      this.flushTimer = setTimeout(() => {
        this.flushTimer = undefined;
        void this.flush().catch((error) => console.error('[contacts] 缓存保存失败', error));
      }, 2000);
  }

  async flush() {
    await this.loaded;
    if (!this.dirty) return this.writes;
    this.dirty = false;
    if (this.history) {
      const rows = structuredClone(this.rows);
      this.writes = this.writes
        .catch(() => {})
        .then(async () => {
          await this.history!.saveProjections(rows);
        })
        .catch((error: unknown) => {
          this.dirty = true;
          throw error;
        });
      return this.writes;
    }
    const text = JSON.stringify({ version: 1, rows: this.rows });
    this.writes = this.writes
      .catch(() => {})
      .then(async () => {
        await mkdir(dirname(this.path), { recursive: true });
        const tmp = `${this.path}.tmp`;
        await writeFile(tmp, text, 'utf8');
        await rename(tmp, this.path);
      })
      .catch((error) => {
        this.dirty = true;
        throw error;
      });
    return this.writes;
  }

  async record(key: string, values: Partial<Record<ContactMetric, MetricValue | null>>) {
    await this.loaded;
    if (!this.active) return;
    this.rows[key] ??= {};
    const row = this.rows[key];
    for (const metric of CONTACT_METRICS) {
      const value = values[metric];
      if (value === undefined || value === null || !validMetricValue(metric, value)) continue;
      const sequenceKey = `${key}:${metric}`;
      this.sequences.set(sequenceKey, (this.sequences.get(sequenceKey) ?? 0) + 1);
      row[metric] = readyMetricCell(metric, value, Date.now());
      await this.remember(key, metric, value);
    }
    this.changed();
  }

  private async remember(entity: string, metric: ContactMetric, value: unknown, at?: number) {
    if (!this.history || isContactRefreshScope(metric)) return;
    try {
      await this.history.capture(
        [{ entity, category: `metric.${metric}`, source: 'local', value, at: at ?? Date.now() }],
        [],
        { nonBlocking: true },
      );
    } catch (error) {
      console.error('[contacts] 指标历史保存失败', error);
    }
  }

  /**
   * 批量更新刷新作用域的新鲜度时间戳：
   * 只写 `{ state: 'ready', attemptedAt, updatedAt }`，不写入假哨兵值、不走 `history.capture`，
   * 整批只触发一次 `changed()`。
   */
  async markRefreshed(
    keys: readonly string[],
    scope: ContactRefreshScope | readonly ContactRefreshScope[],
    at = Date.now(),
  ): Promise<void> {
    await this.loaded;
    if (!this.active || !keys.length) return;
    const scopes: readonly ContactRefreshScope[] = Array.isArray(scope) ? scope : [scope];
    if (!scopes.length) return;
    let updated = false;
    for (const key of keys) {
      this.rows[key] ??= {};
      const row = this.rows[key];
      for (const metric of scopes) {
        if ((row[metric]?.updatedAt ?? 0) > at) continue;
        const token = `${key}:${metric}`;
        this.sequences.set(token, (this.sequences.get(token) ?? 0) + 1);
        row[metric] = readyMetricCell(metric, undefined, at);
        updated = true;
      }
    }
    if (updated) this.changed();
  }

  async failed(key: string, metric: ContactMetric, error: unknown) {
    await this.loaded;
    if (!this.active) return;
    this.rows[key] ??= {};
    const row = this.rows[key];
    row[metric] = {
      ...row[metric],
      attemptedAt: Date.now(),
      state: 'failed',
      error: error instanceof Error ? error.message : String(error),
    };
    this.changed();
  }
  /** 不适用的指标不保留缓存，并阻止在途旧查询重新写回。 */
  async removeMetrics(keys: string[], metrics: ContactMetric[]) {
    await this.loaded;
    if (!this.active) return;
    let changed = false;
    for (const key of keys)
      for (const metric of metrics) {
        const sequenceKey = `${key}:${metric}`;
        this.sequences.set(sequenceKey, (this.sequences.get(sequenceKey) ?? 0) + 1);
        const row = this.rows[key];
        if (row?.[metric]) {
          delete row[metric];
          changed = true;
          if (!Object.keys(row).length) delete this.rows[key];
        }
      }
    if (changed) this.changed();
  }
  async recordIfChanged(key: string, values: Partial<Record<ContactMetric, MetricValue | null>>) {
    await this.loaded;
    const changed: Partial<Record<ContactMetric, MetricValue | null>> = {};
    for (const metric of CONTACT_METRICS)
      if (
        values[metric] != null &&
        JSON.stringify(this.rows[key]?.[metric]?.value) !== JSON.stringify(values[metric])
      )
        changed[metric] = values[metric];
    if (Object.keys(changed).length) await this.record(key, changed);
  }

  /** 成功的完整投影允许显式清空缺省字段；失败更新继续保留旧值。 */
  async project(
    key: string,
    values: Partial<Record<ContactMetric, MetricValue | null>>,
    updatedAt = Date.now(),
  ) {
    await this.loaded;
    if (!this.active) return;
    this.rows[key] ??= {};
    let changed = false;
    for (const metric of CONTACT_METRICS) {
      if (!Object.hasOwn(values, metric)) continue;
      const value = values[metric];
      if (value !== null && !validMetricValue(metric, value)) continue;
      if ((this.rows[key][metric]?.updatedAt ?? 0) > updatedAt) continue;
      const token = `${key}:${metric}`;
      this.sequences.set(token, (this.sequences.get(token) ?? 0) + 1);
      this.rows[key][metric] = readyMetricCell(metric, value ?? undefined, updatedAt);
      changed = true;
      await this.remember(key, metric, value, updatedAt);
    }
    if (changed) this.changed();
  }

  async stale(keys: string[], metrics: ContactMetric[]) {
    await this.loaded;
    if (!this.active) return;
    for (const key of keys)
      for (const metric of metrics) {
        const sequenceKey = `${key}:${metric}`;
        this.sequences.set(sequenceKey, (this.sequences.get(sequenceKey) ?? 0) + 1);
        const cell = this.rows[key]?.[metric];
        if (cell) cell.state = 'stale';
      }
    this.changed();
  }

  /** 同目标查询去重；普通读取默认优先于重建。 */
  schedule<T>(key: string, work: () => Promise<T>, priority = 0): Promise<T> {
    if (!this.active) return Promise.reject(new Error('账号已关闭'));
    const existing = this.inflight.get(key);
    if (existing) return existing as Promise<T>;
    const promise = new Promise<T>((resolve, reject) => {
      this.queue.push({
        priority,
        cancel: () => reject(new Error('账号已关闭')),
        run: () => {
          this.running++;
          Promise.resolve()
            .then(() => {
              if (!this.active) throw new Error('账号已关闭');
              return work();
            })
            .then((value) => {
              if (!this.active) throw new Error('账号已关闭');
              resolve(value);
            })
            .catch(reject)
            .finally(() => {
              this.running--;
              this.pump();
            });
        },
      });
      this.queue.sort((a, b) => a.priority - b.priority);
    }).finally(() => this.inflight.delete(key));
    this.inflight.set(key, promise);
    this.pump();
    return promise;
  }

  private pump() {
    if (this.pumpTimer || this.running >= this.options.concurrency || !this.queue.length) return;
    const wait = Math.max(0, this.lastStart + this.options.interval - Date.now());
    this.pumpTimer = setTimeout(() => {
      this.pumpTimer = undefined;
      const next = this.queue.shift();
      if (next) {
        this.lastStart = Date.now();
        next.run();
      }
      this.pump();
    }, wait);
  }

  async query<T>(
    key: string,
    metrics: ContactMetric[],
    work: () => Promise<T>,
    values: (value: T) => Partial<Record<ContactMetric, MetricValue | null>>,
    priority = 0,
    emptyFields: readonly ContactMetric[] = [],
  ): Promise<T> {
    return this.schedule(
      `${key}:${metrics.join(',')}`,
      async () => {
        await this.loaded;
        if (!this.active) throw new Error('账号已关闭');
        const tokens = new Map(
          metrics.map((metric) => {
            const id = `${key}:${metric}`,
              token = (this.sequences.get(id) ?? 0) + 1;
            this.sequences.set(id, token);
            return [metric, token];
          }),
        );
        try {
          const result = await work();
          if (!this.active) throw new Error('账号已关闭');
          this.rows[key] ??= {};
          const data = values(result),
            row = this.rows[key];
          for (const metric of metrics) {
            if (this.sequences.get(`${key}:${metric}`) !== tokens.get(metric)) continue;
            const value = data[metric],
              now = Date.now();
            if (
              (value === null && emptyFields.includes(metric)) ||
              validMetricValue(metric, value)
            ) {
              row[metric] = readyMetricCell(metric, value ?? undefined, now);
              await this.remember(key, metric, value, now);
            } else {
              row[metric] = {
                ...row[metric],
                state: 'failed',
                attemptedAt: now,
                error: '未返回有效数据',
              };
            }
          }
          this.changed();
          return result;
        } catch (error) {
          if (this.active) {
            this.rows[key] ??= {};
            const row = this.rows[key];
            for (const metric of metrics)
              if (this.sequences.get(`${key}:${metric}`) === tokens.get(metric))
                row[metric] = {
                  ...row[metric],
                  state: 'failed',
                  attemptedAt: Date.now(),
                  error: error instanceof Error ? error.message : String(error),
                };
            this.changed();
          }
          throw error;
        }
      },
      priority,
    );
  }

  start(
    jobs: ContactMetricJob[],
    phase = '好友在线指标',
    afterRun?: () => Promise<void>,
    completed: string[] = [],
  ) {
    if (this.jobRunning || !this.active || this.progress.status === 'paused') return false;
    this.jobs = [...jobs];
    this.failedJobs = [];
    this.cancelled = false;
    this.pauseRequested = false;
    this.afterRun = afterRun;
    this.progress = { status: 'running', done: 0, total: jobs.length, failed: 0, phase };
    this.emit('log', `已准备 ${jobs.length} 项查询`);
    this.resetLanes();
    for (const key of completed) {
      const lane = this.progress.lanes![key.startsWith('group:') ? 'groups' : 'friends'];
      lane.done++;
      lane.total++;
      this.progress.done++;
      this.progress.total++;
    }
    this.launch();
    return true;
  }

  cancel() {
    this.emit('log', '收到取消请求，等待在途查询结束后停止');
    this.cancelled = true;
    this.pauseRequested = false;
    if (!this.jobRunning) this.updateProgress('cancelled');
  }
  get pausing() {
    return this.pauseRequested;
  }
  get stopping() {
    return this.pauseRequested || this.cancelled;
  }
  pause() {
    if (!this.jobRunning || this.cancelled || this.pauseRequested) return;
    this.pauseRequested = true;
    this.emit('log', '收到暂停请求，等待在途查询结束');
    this.updateProgress('running');
  }
  failedItems(): ContactMetricJobFailure[] {
    return this.failedJobs.map(({ failure }) => failure);
  }
  resume() {
    if (this.jobRunning || !this.active) return;
    this.cancelled = false;
    this.pauseRequested = false;
    this.emit('log', this.jobs.length ? '继续剩余查询' : '仅重试上次失败的查询');
    if (!this.jobs.length) {
      this.jobs = this.failedJobs.splice(0).map(({ job }) => job);
      this.progress.failed = 0;
      this.progress.done = 0;
      this.progress.total = this.jobs.length;
      this.resetLanes();
    }
    this.launch();
  }
  private launch() {
    void this.runJobs().catch((error) => {
      this.emit('log', `缓存任务失败：${error instanceof Error ? error.message : String(error)}`);
      this.progress.phase = '任务收尾失败';
      this.updateProgress('failed');
    });
  }
  private resetLanes() {
    const groups = this.jobs.filter((job) => job.key.startsWith('group:')).length;
    this.progress.lanes = {
      friends: { done: 0, total: this.jobs.length - groups, failed: 0 },
      groups: { done: 0, total: groups, failed: 0 },
    };
  }
  private updateProgress(status: ContactMetricsProgress['status']) {
    this.progress = { ...this.progress, status };
    this.emit('progress', structuredClone(this.progress));
    if (this.active) this.emit('changed', this.revision);
  }
  private async runJobs() {
    this.jobRunning = true;
    this.updateProgress('running');
    try {
      const blocked = new Set<ContactMetricJob>();
      const runJob = async (
        job: ContactMetricJob,
        laneKey: ContactMetricsLaneKey,
        enqueue?: EnqueueContactField,
      ) => {
        const lane = this.progress.lanes?.[laneKey];
        const label = job.label ?? job.key;
        let started = false;
        const begin = () => {
          if (started) return;
          started = true;
          this.emit('log', `开始：${label}`, laneKey);
        };
        try {
          if (enqueue) {
            await job.run((read) =>
              enqueue(() => {
                begin();
                return read();
              }),
            );
          } else {
            begin();
            await job.run();
          }
          this.emit('log', `完成：${label}`, laneKey);
        } catch (error) {
          if (error instanceof ContactMetricsOfflineError) {
            blocked.add(job);
            this.jobs.push(job);
            return;
          }
          const reason = error instanceof Error ? error.message : String(error);
          this.emit('log', `失败：${label}；${reason}`, laneKey);
          this.failedJobs.push({ job, failure: { lane: laneKey, label, error: reason } });
          this.progress.failed++;
          if (lane) lane.failed++;
        }
        this.progress.done++;
        if (lane) lane.done++;
        this.progress.phase = this.progress.lanes?.friends.total
          ? this.progress.lanes.groups.total
            ? '好友与群聊并行读取'
            : '好友在线指标'
          : '群聊读取';
        this.updateProgress('running');
      };
      const worker = async (group: boolean) => {
        const laneKey = group ? 'groups' : 'friends';
        while (this.active && !this.cancelled && !this.pauseRequested) {
          const index = this.jobs.findIndex(
            (job) =>
              !job.queueFields && job.key.startsWith('group:') === group && !blocked.has(job),
          );
          if (index < 0) return;
          const job = this.jobs.splice(index, 1)[0]!;
          if (job.online !== false && !this.isOnline()) {
            blocked.add(job);
            this.jobs.push(job);
            continue;
          }
          await runJob(job, laneKey);
        }
      };
      const queuedFriends = async () => {
        if (!this.active || this.cancelled || this.pauseRequested || !this.isOnline()) return;
        const fields: Array<(() => Promise<void>) | undefined> = [];
        let cursor = 0;
        let feeding = 0;
        // 字段按提交顺序接入现有在线队列；不等某位好友的所有字段收尾。
        const feed = () => {
          while (feeding < this.options.concurrency && cursor < fields.length) {
            const read = fields[cursor]!;
            fields[cursor++] = undefined;
            feeding++;
            void read().finally(() => {
              feeding--;
              feed();
            });
          }
        };
        const enqueue: EnqueueContactField = (read) =>
          new Promise((resolve, reject) => {
            fields.push(async () => {
              try {
                if (!this.active || this.cancelled || this.pauseRequested || !this.isOnline())
                  throw new ContactMetricsOfflineError('好友资料读取已停止');
                resolve(await read());
              } catch (error) {
                reject(error);
              }
            });
            feed();
          });
        const jobs = this.jobs.filter((job) => job.queueFields);
        this.jobs = this.jobs.filter((job) => !job.queueFields);
        await Promise.all(jobs.map((job) => runJob(job, 'friends', enqueue)));
      };
      await Promise.all([queuedFriends(), worker(false), worker(true)]);
      let finalStepPending = Boolean(this.afterRun);
      if (
        !this.jobs.length &&
        !this.cancelled &&
        !this.pauseRequested &&
        this.active &&
        this.afterRun
      ) {
        this.progress.phase = '整理结果';
        this.updateProgress('running');
        await this.afterRun();
        finalStepPending = false;
      }
      if (this.jobs.length && !this.cancelled && this.active)
        this.emit(
          'log',
          this.pauseRequested
            ? '已暂停，未完成部分可在任务列表继续'
            : 'QQ 当前不可在线查询，未完成部分已暂停，可在任务列表继续',
        );
      await this.flush();
      this.jobRunning = false;
      const status =
        this.cancelled || !this.active
          ? 'cancelled'
          : this.jobs.length || (this.pauseRequested && finalStepPending)
            ? 'paused'
            : this.progress.failed
              ? 'failed'
              : 'completed';
      this.emit(
        'log',
        `${status === 'cancelled' ? '已取消' : '本轮结束'}：处理 ${this.progress.done}/${this.progress.total} 项，${this.progress.failed} 项未完成`,
      );
      this.updateProgress(status);
    } finally {
      this.jobRunning = false;
    }
  }

  async dispose() {
    this.active = false;
    this.cancelled = true;
    if (this.pumpTimer) clearTimeout(this.pumpTimer);
    for (const queued of this.queue.splice(0)) queued.cancel();
    if (this.flushTimer) clearTimeout(this.flushTimer);
    if (this.eventTimer) clearTimeout(this.eventTimer);
    this.removeAllListeners();
    await this.flush();
  }
}

function readyMetricCell(
  metric: ContactMetric,
  value: MetricValue | undefined,
  at: number,
): MetricCell {
  return {
    ...(isContactRefreshScope(metric) ? {} : { value }),
    state: 'ready',
    attemptedAt: at,
    updatedAt: at,
    ...(metric === 'commonFriends' ? { source: 'commonAttributes' } : {}),
  };
}

function validMetricValue(metric: ContactMetric, value: unknown): value is MetricValue {
  if (isContactRefreshScope(metric)) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
  }
  if (metric === 'schools')
    return Array.isArray(value) && value.every((item) => typeof item === 'string');
  if (metric === 'source' || metric === 'sourceGroup') return typeof value === 'string';
  if (metric === 'direction') return value === 'incoming' || value === 'outgoing';
  if (metric === 'commonGroups')
    return (
      Array.isArray(value) &&
      value.every(
        (row) =>
          row &&
          typeof row === 'object' &&
          typeof row.groupCode === 'string' &&
          /^\d+$/.test(row.groupCode) &&
          typeof row.name === 'string',
      )
    );
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    (metric === 'addedAt' ? value > 0 : value >= 0)
  );
}
