import type {
  StorageOptimizationEvent,
  StorageOptimizationListener,
  StorageOptimizationStage,
} from '@weq/db';
import type {
  BackgroundTask,
  BackgroundTaskRegistry,
  BackgroundTaskScope,
} from '../shared/background_task';
import { archiveCompletedTask, backgroundTasks } from './background_tasks';

export type StorageOptimizationDbLabel =
  | '联系人资料历史'
  | '总览统计'
  | '漫游消息缓存'
  | '防撤回留存'
  | '性能监控历史'
  | '群称呼索引'
  | '表态事件'
  | '消息设备来源';

export const STORAGE_OPTIMIZATION_TASK_NAME = '优化本地存储空间';
export const STORAGE_OPTIMIZATION_RUNNING_NOTE =
  '正在后台无损压缩旧库，可正常使用；中途退出不会丢数据，下次启动会自动续做';
export const STORAGE_OPTIMIZATION_DEFERRED_NOTE = '已暂缓，不影响正常使用，稍后或下次启动自动重试';
export const STORAGE_OPTIMIZATION_RECLAIMING_LABEL = '正在回收死页…';
export const STORAGE_OPTIMIZATION_SWAPPING_LABEL = '正在校验并安全替换旧库…';

export interface StorageOptimizationObserverOptions {
  label: StorageOptimizationDbLabel;
  scope?: BackgroundTaskScope;
  archiveRoot?: string;
  /** 空闲态是否优先开启新任务（用于手动触发的空间整理，避免与早期已完成启动任务混淆）。 */
  forceSeparateWhenIdle?: boolean;
}

export interface StorageOptimizationCoordinatorOptions {
  registry?: BackgroundTaskRegistry;
  archiveTask?: (root: string | undefined, id: string) => void;
  /** 同 scope 顺序触发的旧库优化合并进同一任务的时间窗（毫秒）。 */
  sequentialMergeWindowMs?: number;
  now?: () => number;
}

interface DbTaskEntry {
  label: StorageOptimizationDbLabel;
  state: 'running' | 'completed' | 'deferred' | 'failed';
  doneUnits: number;
  totalUnits?: number;
  stage?: StorageOptimizationStage;
  stageLabel?: string;
  beforeBytes?: number;
  afterBytes?: number;
  reclaimedBytes?: number;
  reason?: string;
}

interface ScopeTaskRecord {
  scopeKey: string;
  scope?: BackgroundTaskScope;
  taskId: string;
  archiveRoot?: string;
  dbs: Map<StorageOptimizationDbLabel, DbTaskEntry>;
  finishedAt?: number;
}

export function formatStorageBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  let value = bytes / 1024;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx++;
  }
  const decimals = value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(decimals)} ${units[idx]}`;
}

function scopeKeyOf(scope?: BackgroundTaskScope): string {
  return scope ? `${scope.uin}:${scope.configId ?? ''}` : 'global';
}

function toSubtasks(
  dbs: Map<StorageOptimizationDbLabel, DbTaskEntry>,
): NonNullable<BackgroundTask['subtasks']> {
  return [...dbs.values()].map((entry) => {
    if (entry.state === 'completed') {
      const total = Math.max(1, entry.totalUnits ?? entry.doneUnits ?? 1);
      return { label: entry.label, done: total, total, failed: 0 };
    }
    if (entry.state === 'failed') {
      const total = Math.max(1, entry.totalUnits ?? 1);
      return { label: entry.label, done: Math.min(entry.doneUnits, total), total, failed: 1 };
    }
    if (entry.state === 'deferred') {
      const total = Math.max(1, entry.totalUnits ?? 1);
      const done = Math.min(entry.doneUnits, Math.max(0, total - 1));
      return { label: entry.label, done, total, failed: 0 };
    }
    if (entry.totalUnits !== undefined && entry.totalUnits > 0) {
      return {
        label: entry.label,
        done: Math.min(entry.doneUnits, entry.totalUnits),
        total: entry.totalUnits,
        failed: 0,
      };
    }
    return { label: entry.label, done: 0, total: 1, failed: 0 };
  });
}

function computeByteTotals(dbs: Map<StorageOptimizationDbLabel, DbTaskEntry>) {
  let hasBytes = false;
  let totalBefore = 0;
  let totalAfter = 0;
  let totalReclaimed = 0;
  for (const entry of dbs.values()) {
    if (entry.state !== 'completed') continue;
    if (entry.beforeBytes !== undefined && entry.afterBytes !== undefined) {
      hasBytes = true;
      totalBefore += entry.beforeBytes;
      totalAfter += entry.afterBytes;
      totalReclaimed += entry.reclaimedBytes ?? Math.max(0, entry.beforeBytes - entry.afterBytes);
    }
  }
  return { hasBytes, totalBefore, totalAfter, totalReclaimed };
}

function buildTaskDetails(dbs: Map<StorageOptimizationDbLabel, DbTaskEntry>): string[] {
  const lines: string[] = [];
  const entries = [...dbs.values()];
  const { hasBytes, totalBefore, totalAfter, totalReclaimed } = computeByteTotals(dbs);
  if (hasBytes) {
    lines.push(
      `总计：${formatStorageBytes(totalBefore)} → ${formatStorageBytes(totalAfter)}，共释放 ${formatStorageBytes(totalReclaimed)}`,
    );
  }
  for (const entry of entries) {
    if (entry.state === 'completed') {
      if (entry.beforeBytes !== undefined && entry.afterBytes !== undefined) {
        const reclaimed = entry.reclaimedBytes ?? Math.max(0, entry.beforeBytes - entry.afterBytes);
        lines.push(
          `${entry.label}：${formatStorageBytes(entry.beforeBytes)} → ${formatStorageBytes(entry.afterBytes)}（释放 ${formatStorageBytes(reclaimed)}）`,
        );
      } else {
        lines.push(`${entry.label}：已完成`);
      }
    } else if (entry.state === 'deferred') {
      lines.push(`${entry.label}：已暂缓${entry.reason ? `（${entry.reason}）` : ''}`);
    } else if (entry.state === 'failed') {
      lines.push(`${entry.label}：失败${entry.reason ? `（${entry.reason}）` : ''}`);
    } else {
      const stageText =
        entry.stageLabel ??
        (entry.stage === 'reclaiming'
          ? STORAGE_OPTIMIZATION_RECLAIMING_LABEL
          : entry.stage === 'swapping'
            ? STORAGE_OPTIMIZATION_SWAPPING_LABEL
            : '正在无损压缩…');
      lines.push(`${entry.label}：${stageText}`);
    }
  }
  return lines;
}

function buildCompletedNote(dbs: Map<StorageOptimizationDbLabel, DbTaskEntry>): string {
  const completedCount = [...dbs.values()].filter((entry) => entry.state === 'completed').length;
  const { hasBytes, totalBefore, totalAfter, totalReclaimed } = computeByteTotals(dbs);
  if (hasBytes) {
    return `已完成 ${completedCount} 个本地库优化，${formatStorageBytes(totalBefore)} → ${formatStorageBytes(totalAfter)}，释放 ${formatStorageBytes(totalReclaimed)}`;
  }
  return `已完成 ${completedCount} 个本地库优化`;
}

function buildDisplay(dbs: Map<StorageOptimizationDbLabel, DbTaskEntry>) {
  const labels = [...dbs.keys()];
  return {
    action: STORAGE_OPTIMIZATION_TASK_NAME,
    subject: labels.length === 1 ? labels[0] : `${labels.length} 个本地库`,
    numericSubject: labels.length > 1,
  };
}

/**
 * 统一协调本地 SQLite 存量库无损压缩任务的生命周期：
 * - 零启动噪声：仅在旧库确有迁移或空间整理工作时才创建任务；
 * - 同作用域合并：同一账号（或全局性能/统计库）并发/顺序触发的多个旧库合并为单条 `database` 任务并用 `subtasks` 展示；
 * - 真实进度与温和文案：仅在有可靠批次/库计数时更新百分比，VACUUM 等不确定阶段仅展示阶段文本；
 * - 退出保护：追踪活跃迁移/原子替换操作，为 `before-quit` 提供有界优雅等待。
 */
export class StorageOptimizationTaskCoordinator {
  private readonly registry: BackgroundTaskRegistry;
  private readonly archiveTask: (root: string | undefined, id: string) => void;
  private readonly sequentialMergeWindowMs: number;
  private readonly now: () => number;
  private readonly scopeTasks = new Map<string, ScopeTaskRecord>();
  private readonly activeOps = new Set<string>();
  private readonly idleWaiters = new Set<() => void>();

  constructor(options: StorageOptimizationCoordinatorOptions = {}) {
    this.registry = options.registry ?? backgroundTasks;
    this.archiveTask = options.archiveTask ?? archiveCompletedTask;
    this.sequentialMergeWindowMs = options.sequentialMergeWindowMs ?? 15_000;
    this.now = options.now ?? Date.now;
  }

  observer(options: StorageOptimizationObserverOptions): StorageOptimizationListener {
    return (event) => {
      this.handleEvent(options, event);
    };
  }

  hasActiveOperations(): boolean {
    return this.activeOps.size > 0;
  }

  activeOperationCount(): number {
    return this.activeOps.size;
  }

  waitForSafeQuit(timeoutMs = 5000): Promise<{ drained: boolean; remaining: number }> {
    if (this.activeOps.size === 0) {
      return Promise.resolve({ drained: true, remaining: 0 });
    }
    const boundedMs = Math.max(0, timeoutMs);
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.idleWaiters.delete(onIdle);
        resolve({ drained: this.activeOps.size === 0, remaining: this.activeOps.size });
      };
      const onIdle = () => {
        if (this.activeOps.size === 0) finish();
      };
      const timer = setTimeout(finish, boundedMs);
      timer.unref?.();
      this.idleWaiters.add(onIdle);
    });
  }

  private notifyIfIdle(): void {
    if (this.activeOps.size > 0) return;
    for (const wake of [...this.idleWaiters]) wake();
  }

  private ensureScopeTask(options: StorageOptimizationObserverOptions): ScopeTaskRecord {
    const scopeKey = scopeKeyOf(options.scope);
    const existing = this.scopeTasks.get(scopeKey);
    const liveTask = existing
      ? this.registry.snapshot().find((task) => task.id === existing.taskId)
      : undefined;

    if (existing && liveTask) {
      const canMergeCompleted =
        liveTask.status === 'completed' &&
        !options.forceSeparateWhenIdle &&
        existing.finishedAt !== undefined &&
        this.now() - existing.finishedAt <= this.sequentialMergeWindowMs;
      if (liveTask.status === 'running' || liveTask.status === 'paused' || canMergeCompleted) {
        if (liveTask.status !== 'running') {
          this.registry.resume(existing.taskId);
          existing.finishedAt = undefined;
        }
        if (!existing.archiveRoot && options.archiveRoot) {
          existing.archiveRoot = options.archiveRoot;
        }
        return existing;
      }
    }

    const dbs = new Map<StorageOptimizationDbLabel, DbTaskEntry>();
    const taskId = this.registry.start({
      kind: 'database',
      name: STORAGE_OPTIMIZATION_TASK_NAME,
      scope: options.scope,
      display: { action: STORAGE_OPTIMIZATION_TASK_NAME, subject: options.label },
      note: STORAGE_OPTIMIZATION_RUNNING_NOTE,
      subtasks: [{ label: options.label, done: 0, total: 1, failed: 0 }],
    });
    const record: ScopeTaskRecord = {
      scopeKey,
      scope: options.scope,
      taskId,
      archiveRoot: options.archiveRoot,
      dbs,
    };
    this.scopeTasks.set(scopeKey, record);
    return record;
  }

  private handleEvent(
    options: StorageOptimizationObserverOptions,
    event: StorageOptimizationEvent,
  ): void {
    const scopeKey = scopeKeyOf(options.scope);
    const opKey = `${scopeKey}:${options.label}`;

    if (event.type === 'start') {
      const record = this.ensureScopeTask(options);
      const entry: DbTaskEntry = {
        label: options.label,
        state: 'running',
        doneUnits: 0,
        totalUnits:
          event.totalUnits !== undefined && event.totalUnits > 0 ? event.totalUnits : undefined,
        stage: event.stage ?? 'migrating',
        stageLabel: event.stageLabel,
        beforeBytes: event.beforeBytes,
      };
      record.dbs.set(options.label, entry);
      this.activeOps.add(opKey);
      this.syncTask(record);
      return;
    }

    if (event.type === 'progress') {
      const record = this.scopeTasks.get(scopeKey);
      const entry = record?.dbs.get(options.label);
      if (!record || !entry || entry.state !== 'running') return;
      if (event.totalUnits !== undefined && event.totalUnits > 0) {
        entry.totalUnits = event.totalUnits;
      }
      if (event.doneUnits !== undefined && event.doneUnits >= 0) {
        entry.doneUnits = event.doneUnits;
      }
      if (event.stage !== undefined) {
        entry.stage = event.stage;
      }
      if (event.stageLabel !== undefined) {
        entry.stageLabel = event.stageLabel;
      } else if (event.stage === 'reclaiming') {
        entry.stageLabel = STORAGE_OPTIMIZATION_RECLAIMING_LABEL;
      } else if (event.stage === 'swapping') {
        entry.stageLabel = STORAGE_OPTIMIZATION_SWAPPING_LABEL;
      }
      this.syncTask(record);
      return;
    }

    if (event.type === 'complete') {
      const record = this.scopeTasks.get(scopeKey);
      if (!record) return;
      const entry = record.dbs.get(options.label);
      if (!entry) return;
      entry.state = 'completed';
      entry.stage = undefined;
      entry.stageLabel = undefined;
      entry.reason = undefined;
      if (entry.totalUnits !== undefined && entry.totalUnits > 0) {
        entry.doneUnits = entry.totalUnits;
      } else {
        entry.doneUnits = 1;
        entry.totalUnits = 1;
      }
      if (event.beforeBytes !== undefined) entry.beforeBytes = event.beforeBytes;
      if (event.afterBytes !== undefined) entry.afterBytes = event.afterBytes;
      if (event.reclaimedBytes !== undefined) {
        entry.reclaimedBytes = event.reclaimedBytes;
      } else if (entry.beforeBytes !== undefined && entry.afterBytes !== undefined) {
        entry.reclaimedBytes = Math.max(0, entry.beforeBytes - entry.afterBytes);
      }
      this.activeOps.delete(opKey);
      this.syncTask(record);
      this.notifyIfIdle();
      return;
    }

    if (event.type === 'deferred') {
      const record = this.ensureScopeTask(options);
      const prev = record.dbs.get(options.label);
      record.dbs.set(options.label, {
        label: options.label,
        state: 'deferred',
        doneUnits: prev?.doneUnits ?? 0,
        totalUnits: prev?.totalUnits,
        beforeBytes: event.beforeBytes ?? prev?.beforeBytes,
        reason: event.reason,
      });
      this.activeOps.delete(opKey);
      this.syncTask(record);
      this.notifyIfIdle();
      return;
    }

    if (event.type === 'failed') {
      const record = this.scopeTasks.get(scopeKey) ?? this.ensureScopeTask(options);
      const prev = record.dbs.get(options.label);
      record.dbs.set(options.label, {
        label: options.label,
        state: 'failed',
        doneUnits: prev?.doneUnits ?? 0,
        totalUnits: prev?.totalUnits,
        beforeBytes: prev?.beforeBytes,
        reason: event.reason,
      });
      this.activeOps.delete(opKey);
      this.syncTask(record);
      this.notifyIfIdle();
    }
  }

  private syncTask(record: ScopeTaskRecord): void {
    const entries = [...record.dbs.values()];
    const subtasks = toSubtasks(record.dbs);
    const details = buildTaskDetails(record.dbs);
    const display = buildDisplay(record.dbs);
    const running = entries.filter((entry) => entry.state === 'running');

    if (running.length > 0) {
      const indeterminate = running.find(
        (entry) => entry.stage === 'reclaiming' || entry.stage === 'swapping',
      );
      if (indeterminate) {
        const statusLabel =
          indeterminate.stageLabel ??
          (indeterminate.stage === 'swapping'
            ? STORAGE_OPTIMIZATION_SWAPPING_LABEL
            : STORAGE_OPTIMIZATION_RECLAIMING_LABEL);
        this.registry.update(record.taskId, {
          display,
          subtasks,
          progress: undefined,
          statusLabel,
          note: STORAGE_OPTIMIZATION_RUNNING_NOTE,
          details,
        });
        return;
      }

      const completedCount = entries.filter((entry) => entry.state === 'completed').length;
      const hasReliableCounts =
        completedCount > 0 ||
        running.some((entry) => entry.totalUnits !== undefined && entry.totalUnits > 0);
      let progress: number | undefined;
      if (hasReliableCounts && entries.length > 0) {
        let sumFraction = 0;
        for (const entry of entries) {
          if (entry.state === 'completed') {
            sumFraction += 1;
          } else if (
            entry.state === 'running' &&
            entry.totalUnits !== undefined &&
            entry.totalUnits > 0
          ) {
            sumFraction += Math.min(entry.doneUnits, entry.totalUnits) / entry.totalUnits;
          }
        }
        progress = Math.min(99, Math.round((sumFraction / entries.length) * 100));
      }
      const statusLabel = running.find((entry) => entry.stageLabel)?.stageLabel;
      this.registry.update(record.taskId, {
        display,
        subtasks,
        progress,
        statusLabel,
        note: STORAGE_OPTIMIZATION_RUNNING_NOTE,
        details,
      });
      return;
    }

    const hasFailed = entries.some((entry) => entry.state === 'failed');
    const hasDeferred = entries.some((entry) => entry.state === 'deferred');
    record.finishedAt = this.now();

    if (hasFailed) {
      this.registry.finish(record.taskId, 'failed', {
        display,
        subtasks,
        statusLabel: '部分失败',
        note: '部分本地库优化未完成，不影响正常使用，下次启动会自动重试',
        details,
      });
      return;
    }

    if (hasDeferred) {
      this.registry.finish(record.taskId, 'paused', {
        display,
        subtasks,
        statusLabel: '已暂缓',
        note: STORAGE_OPTIMIZATION_DEFERRED_NOTE,
        details,
      });
      return;
    }

    this.registry.finish(record.taskId, 'completed', {
      display,
      subtasks,
      progress: 100,
      statusLabel: undefined,
      note: buildCompletedNote(record.dbs),
      details,
    });
    this.archiveTask(record.archiveRoot, record.taskId);
  }
}

export const storageOptimizationTasks = new StorageOptimizationTaskCoordinator();

/**
 * 退出前为在途存储优化（如 `atomicSwap` 或迁移批次）提供有界等待，
 * 避免强杀中断关键替换步骤，同时保证超时后必放行退出、永不卡死。
 */
export function guardStorageOptimizationQuit(
  app: {
    on(
      event: 'before-quit',
      listener: (event: { readonly defaultPrevented?: boolean; preventDefault(): void }) => void,
    ): unknown;
    quit(): void;
  },
  coordinator: Pick<
    StorageOptimizationTaskCoordinator,
    'hasActiveOperations' | 'waitForSafeQuit'
  > = storageOptimizationTasks,
  timeoutMs = 5000,
): () => void {
  let waited = false;
  let waiting = false;
  app.on('before-quit', (event) => {
    if (event.defaultPrevented || waited || !coordinator.hasActiveOperations()) return;
    event.preventDefault();
    if (waiting) return;
    waiting = true;
    void coordinator
      .waitForSafeQuit(timeoutMs)
      .catch(() => undefined)
      .finally(() => {
        waiting = false;
        waited = true;
        setImmediate(() => app.quit());
      });
  });
  return () => {
    waited = false;
  };
}
