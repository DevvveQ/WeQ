import { AsyncLocalStorage } from 'node:async_hooks';
import { resolve } from 'node:path';
import type { DatabaseReadTiming, NtHelperBinding } from '@weq/native';
import { assertQqDatabaseWritesIdle, databaseUnderMaintenance } from './maintenance';
import {
  beginQueryTrace,
  safeQuerySource,
  databaseQueryDiagnostics,
  withDatabaseWorkPhase,
  type QuerySource,
  type QueryTrace,
} from './query_diagnostics';
import { measureDatabaseStartup, recordDatabaseStartupRows } from './startup_diagnostics';

export type DatabasePriority = 'interactive' | 'background';
export type DatabaseWorkload = 'latency' | 'bulk';
export type DatabaseFailureKind = 'busy' | 'schema' | 'corrupt' | 'other';
export const DEFAULT_DATABASE_READ_CONCURRENCY = 4;
export const MAX_DATABASE_READ_CONCURRENCY = 8;
let readConcurrency = DEFAULT_DATABASE_READ_CONCURRENCY;
let activeReadJobs = 0;
let activeBulkReads = 0;
let nextJobSequence = 0;
const configuredBindings = new Set<NtHelperBinding>();
const execution = new AsyncLocalStorage<{ job: Job; path: string }>();
export function normalizeDatabaseReadConcurrency(
  value: unknown,
  fallback = DEFAULT_DATABASE_READ_CONCURRENCY,
): number {
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= MAX_DATABASE_READ_CONCURRENCY
    ? value
    : fallback;
}
export function configureDatabaseReadConcurrency(value: number): void {
  if (normalizeDatabaseReadConcurrency(value, 0) === 0)
    throw new Error('数据库读取并发上限必须为 1–8 的整数');
  for (const binding of configuredBindings) binding.configureDatabaseReads?.(value);
  readConcurrency = value;
  for (const queue of queues.values()) queue.pump?.();
}
export function prepareDatabaseReadBinding(binding: NtHelperBinding): void {
  const root = (bindingAliases.get(binding)?.root ?? binding) as NtHelperBinding;
  if (configuredBindings.has(root)) return;
  root.configureDatabaseReads?.(readConcurrency);
  configuredBindings.add(root);
}
export function currentDatabaseRead() {
  const job = execution.getStore()?.job;
  return {
    bulk: (job?.workload ?? priority.getStore()?.workload) === 'bulk',
    signal: job?.signal ?? databaseRequestSignal(),
  };
}
export function recordNativeReadTiming(timing: DatabaseReadTiming): void {
  const scope = execution.getStore();
  if (!scope) return;
  scope.job.nativeTiming = timing;
  const data = metric(scope.path);
  record(data.nativeQueue, timing.nativeQueueMs);
  record(data.connectionWait, timing.connectionWaitMs);
  record(data.connectionOpen, timing.connectionOpenMs);
  record(data.execution, timing.executionMs);
}
export const SLOW_DATABASE_OPERATION_MS = 500;
export interface SlowDatabaseOperation {
  priority: DatabasePriority;
  jsQueueWaitMs: number;
  nativePromiseAwaitMs: number;
  nativeTiming?: DatabaseReadTiming;
  affectedQueryCount?: number;
  /** 仅本操作占用队列期间造成的阻塞，不含此前排队及取消后的时间。 */
  maxBlockedMs?: number;
  outcome: 'ok' | 'failed' | 'cancelled';
  fingerprint?: string;
  caller?: string;
}
const slowObservers = new Map<(sample: SlowDatabaseOperation) => void, number>();
let observationThreshold = Number.POSITIVE_INFINITY;
export function observeSlowDatabaseOperations(
  observer: (sample: SlowDatabaseOperation) => void,
  thresholdMs = SLOW_DATABASE_OPERATION_MS,
): () => void {
  if (!Number.isFinite(thresholdMs) || thresholdMs < 0) throw new Error('数据库采样阈值无效');
  slowObservers.set(observer, thresholdMs);
  observationThreshold = Math.min(...slowObservers.values());
  return () => {
    slowObservers.delete(observer);
    observationThreshold = Math.min(...slowObservers.values());
  };
}
const priority = new AsyncLocalStorage<{
  priority: DatabasePriority;
  workload?: DatabaseWorkload;
  signal?: AbortSignal;
}>();
export function withDatabaseWorkload<T>(workload: DatabaseWorkload, run: () => T): T {
  const inherited = priority.getStore();
  return priority.run(
    {
      get priority() {
        return inherited?.priority ?? 'interactive';
      },
      signal: inherited?.signal,
      workload,
    },
    run,
  );
}
const readBudget = new AsyncLocalStorage<{
  milliseconds: number;
  onRead?: (milliseconds: number) => void;
  onWait?: () => void;
  onState?: (state: 'idle' | 'queued' | 'reading' | undefined) => void;
}>();
export function withDatabaseReadBudget<T>(
  budgetMs: number,
  run: () => T,
  onRead?: (milliseconds: number) => void,
  onWait?: () => void,
  onState?: (state: 'idle' | 'queued' | 'reading' | undefined) => void,
): T {
  return readBudget.run({ milliseconds: budgetMs, onRead, onWait, onState }, run);
}
export function databaseReadBudget() {
  return readBudget.getStore();
}
const signalPriorityOverrides = new WeakMap<AbortSignal, DatabasePriority>();
export function databaseRequestSignal(): AbortSignal | undefined {
  return priority.getStore()?.signal;
}
export function databaseRequestPriority(): DatabasePriority {
  return priority.getStore()?.priority ?? 'interactive';
}
export function withDatabasePriority<T>(
  value: DatabasePriority,
  run: () => T,
  signal?: AbortSignal,
): T {
  const inheritedWorkload = priority.getStore()?.workload;
  return priority.run(
    {
      get workload() {
        const override = signal ? signalPriorityOverrides.get(signal) : undefined;
        if (override === 'interactive') return 'latency';
        if (override === 'background') return 'bulk';
        return inheritedWorkload ?? (value === 'background' ? 'bulk' : 'latency');
      },
      get priority() {
        return (signal ? signalPriorityOverrides.get(signal) : undefined) ?? value;
      },
      signal,
    },
    run,
  );
}

/** 为后台生命周期补充取消信号，不覆盖调用方已有的优先级或取消条件。 */
export function withDatabaseSignal<T>(signal: AbortSignal, run: () => T): T {
  const inherited = priority.getStore();
  const parentSignal = inherited?.signal;
  return priority.run(
    {
      get workload() {
        const override = signalPriorityOverrides.get(signal);
        if (override === 'interactive') return 'latency';
        if (override === 'background') return 'bulk';
        return inherited?.workload;
      },
      get priority() {
        return signalPriorityOverrides.get(signal) ?? inherited?.priority ?? 'interactive';
      },
      signal:
        parentSignal && parentSignal !== signal ? AbortSignal.any([parentSignal, signal]) : signal,
    },
    run,
  );
}

interface Series {
  count: number;
  totalMs: number;
  maxMs: number;
  values: number[];
}
const series = (): Series => ({ count: 0, totalMs: 0, maxMs: 0, values: [] });
function record(data: Series, value: number) {
  data.count++;
  data.totalMs += value;
  data.maxMs = Math.max(data.maxMs, value);
  if (data.values.length === 256) data.values.shift();
  data.values.push(value);
}
function summary(data: Series) {
  const values = [...data.values].sort((a, b) => a - b);
  return {
    count: data.count,
    samples: values.length,
    totalMs: data.totalMs,
    maxMs: data.maxMs,
    p50Ms: values.length ? values[Math.ceil(values.length * 0.5) - 1]! : null,
    p95Ms: values.length ? values[Math.ceil(values.length * 0.95) - 1]! : null,
  };
}
interface Job {
  sequence: number;
  read: boolean;
  /** 独立连接建索引仍与其他写入互斥，执行期间允许后来到达的短读取。 */
  buildingIndex: boolean;
  /** 本次读取带短时间片预算，超时后由调用方拆批重试，与整句 120s 真实超时分开计数。 */
  budgeted: boolean;
  workload: DatabaseWorkload;
  nativeTiming?: DatabaseReadTiming;
  trace?: QueryTrace;
  source?: QuerySource;
  at: number;
  startedAtMs?: number;
  cancelledQueryCount?: number;
  maxCancelledBlockMs?: number;
  priority: DatabasePriority;
  signal?: AbortSignal;
  start(): Promise<void>;
  abort(): void;
}
interface Queue {
  binding: object;
  active: Set<Job>;
  writes: number;
  pump?: () => void;
  path: string;
  running: boolean;
  interactiveBurst: number;
  interactive: Job[];
  background: Job[];
  current?: Job;
}
const queues = new Map<string, Queue>();

/** 复用已开始的预取；只提升未执行 SQL，不抢占 native 当前工作。 */
export function promoteDatabaseSignal(signal: AbortSignal): void {
  if (signal.aborted) return;
  signalPriorityOverrides.set(signal, 'interactive');
  for (const queue of queues.values()) {
    for (const job of queue.active) {
      if (job.signal !== signal) continue;
      job.priority = 'interactive';
      if (job.trace) job.trace.priority = 'interactive';
      metric(queue.path).lastInteractiveAt = performance.now();
    }
    const jobs = queue.background.filter((job) => job.signal === signal);
    queue.background = queue.background.filter((job) => job.signal !== signal);
    for (const job of jobs) {
      job.priority = 'interactive';
      job.workload = 'latency';
      if (job.trace) job.trace.priority = 'interactive';
      queue.interactive.push(job);
    }
    queue.pump?.();
  }
}

/** 将尚未执行的交互 SQL 降回后台批量队列，不中止已在 native 运行的工作。 */
export function demoteDatabaseSignal(signal: AbortSignal): void {
  if (signal.aborted) return;
  signalPriorityOverrides.set(signal, 'background');
  for (const queue of queues.values()) {
    for (const job of queue.active) {
      if (job.signal !== signal) continue;
      job.priority = 'background';
      if (job.trace) job.trace.priority = 'background';
    }
    const jobs = queue.interactive.filter((job) => job.signal === signal);
    queue.interactive = queue.interactive.filter((job) => job.signal !== signal);
    for (const job of jobs) {
      job.priority = 'background';
      job.workload = 'bulk';
      if (job.trace) job.trace.priority = 'background';
      queue.background.push(job);
    }
    queue.pump?.();
  }
}
type ReadGuard = <T>(path: string, run: () => Promise<T>) => Promise<T>;
const bindingAliases = new WeakMap<object, { root: object; guard?: ReadGuard }>();
const bindingIds = new WeakMap<object, number>();
const defaultBinding = {};
let nextBindingId = 1;
export function aliasDatabaseBinding<T extends object>(
  binding: T,
  underlying: object,
  guard?: ReadGuard,
): T {
  // 宽容读取和损坏诊断沿用当前账号的检查，不把它装到其他账号共用的原生对象上。
  const parent = bindingAliases.get(underlying);
  bindingAliases.set(binding, { root: parent?.root ?? underlying, guard: guard ?? parent?.guard });
  return binding;
}
function bindingId(binding: object) {
  const root = bindingAliases.get(binding)?.root ?? binding;
  let id = bindingIds.get(root);
  if (id === undefined) {
    id = nextBindingId++;
    bindingIds.set(root, id);
  }
  return id;
}
export type MessageWorkPhase =
  | 'watermarks'
  | 'messageWatchWatermarks'
  | 'contactMembership'
  | 'unreadSmallTables'
  | 'unreadSnapshotProjection'
  | 'unreadDeviceAndGrayTipLookup'
  | 'unreadRecallRevision'
  | 'unreadRecallLookup'
  | 'unreadRecallExtents'
  | 'unreadRecallPresence'
  | 'unreadSnapshotApply'
  | 'unreadPersistence'
  | 'replyCache'
  | 'messagePage'
  | 'roamingCache';
const metrics = new Map<
  string,
  {
    wait: Series;
    nativeAwait: Series;
    nativeQueue: Series;
    connectionWait: Series;
    connectionOpen: Series;
    execution: Series;
    phases: Partial<Record<MessageWorkPhase, Series>>;
    failed: number;
    cancelled: number;
    timedOut: number;
    budgetTimedOut: number;
    failureKinds: Record<DatabaseFailureKind, number>;
    rows: number;
    peakQueued: number;
    indexed: number;
    fallback: number;
    lastInteractiveAt: number;
  }
>();
function metric(key: string) {
  let value = metrics.get(key);
  if (!value) {
    value = {
      wait: series(),
      nativeAwait: series(),
      nativeQueue: series(),
      connectionWait: series(),
      connectionOpen: series(),
      execution: series(),
      phases: {},
      failed: 0,
      cancelled: 0,
      timedOut: 0,
      budgetTimedOut: 0,
      failureKinds: { busy: 0, schema: 0, corrupt: 0, other: 0 },
      rows: 0,
      peakQueued: 0,
      indexed: 0,
      fallback: 0,
      lastInteractiveAt: performance.now(),
    };
    metrics.set(key, value);
    while (metrics.size > 64) metrics.delete(metrics.keys().next().value!);
  }
  return value;
}

export async function measureMessageWork<T>(
  dbPath: string | undefined,
  phase: MessageWorkPhase,
  run: () => Promise<T>,
): Promise<T> {
  const began = performance.now();
  try {
    return await measureDatabaseStartup(phase, () => withDatabaseWorkPhase(phase, run));
  } finally {
    recordMessageWork(dbPath, phase, performance.now() - began);
  }
}

function classifyDatabaseFailure(error: unknown): DatabaseFailureKind {
  const message = error instanceof Error ? error.message : String(error ?? '');
  if (/database is (locked|busy)|sqlite_busy|sqlite_locked/i.test(message)) return 'busy';
  if (/no such (table|column|index|function)|has no column/i.test(message)) return 'schema';
  if (/malformed|corrupt|not a database|hmac|decrypt/i.test(message)) return 'corrupt';
  return 'other';
}

type ScheduleOptions = {
  read?: boolean;
  bulk?: boolean;
  buildingIndex?: boolean;
  budgeted?: boolean;
};

/** JS 侧非抢占调度；不把 native Promise 总耗时冒称原生执行耗时。 */
export function scheduleDatabase<T>(
  dbPath: string,
  run: () => Promise<T>,
  binding: object = defaultBinding,
  source?: QuerySource,
  options: ScheduleOptions = {},
): Promise<T> {
  const path = resolve(dbPath);
  // 刷新可能需要同库独占。先检查再排队，否则在途读会等自己退出才能换连接。
  const guard = options.read && bindingAliases.get(binding)?.guard;
  if (guard && !databaseRequestSignal()?.aborted) {
    return guard(path, () => enqueueDatabase(path, run, binding, source, options));
  }
  return enqueueDatabase(path, run, binding, source, options);
}

function enqueueDatabase<T>(
  path: string,
  run: () => Promise<T>,
  binding: object,
  source: QuerySource | undefined,
  options: ScheduleOptions,
): Promise<T> {
  const key = `${bindingId(binding)}:${path}`,
    context = priority.getStore();
  const signal = context?.signal;
  const signalOverride = signal ? signalPriorityOverrides.get(signal) : undefined;
  const kind = signalOverride ?? context?.priority ?? 'interactive';
  if (signal?.aborted) return Promise.reject(new DOMException('数据库读取已取消', 'AbortError'));
  let queue = queues.get(key);
  if (!queue) {
    queue = {
      path,
      binding,
      active: new Set(),
      writes: 0,
      running: false,
      interactiveBurst: 0,
      interactive: [],
      background: [],
    };
    queues.set(key, queue);
  }
  const state = queue,
    data = metric(path);
  if (state.interactive.length + state.background.length >= 4096)
    return Promise.reject(new Error('数据库查询队列已满，请稍后重试'));
  // 排空队列的循环可能属于另一请求；诊断回调仍使用本次入队时的异步上下文。
  const notifySlow = slowObservers.size
    ? AsyncLocalStorage.bind((sample: SlowDatabaseOperation) => {
        for (const [observer, threshold] of slowObservers) {
          if (sample.jsQueueWaitMs <= threshold && sample.nativePromiseAwaitMs <= threshold)
            continue;
          try {
            observer(sample);
          } catch {
            /* 诊断不能干扰队列。 */
          }
        }
      })
    : undefined;
  return new Promise<T>((resolve, reject) => {
    const abort = () => {
      const pending = state[job.priority].indexOf(job);
      if (pending < 0) return;
      state[job.priority].splice(pending, 1);
      if (!job.read) state.writes--;
      for (const running of state.active) {
        if (running.startedAtMs !== undefined) {
          const blockedMs = performance.now() - Math.max(job.at, running.startedAtMs);
          if (blockedMs > 0) {
            running.cancelledQueryCount = (running.cancelledQueryCount ?? 0) + 1;
            running.maxCancelledBlockMs = Math.max(running.maxCancelledBlockMs ?? 0, blockedMs);
          }
        }
      }
      if (job.trace) {
        job.trace.endedAtMs = performance.now();
        job.trace.outcome = 'cancelled';
      }
      signal?.removeEventListener('abort', abort);
      reject(new DOMException('数据库读取已取消', 'AbortError'));
      state.pump?.();
      if (
        !state.active.size &&
        !state.interactive.length &&
        !state.background.length &&
        queues.get(key) === state
      )
        queues.delete(key);
    };
    const job: Job = {
      sequence: ++nextJobSequence,
      read: options.read === true,
      buildingIndex: options.buildingIndex === true,
      budgeted: options.budgeted === true,
      workload:
        signalOverride === 'interactive'
          ? 'latency'
          : signalOverride === 'background'
            ? 'bulk'
            : options.bulk === true
              ? 'bulk'
              : (context?.workload ?? 'latency'),
      source,
      trace: beginQueryTrace(path, kind, source, state.current?.trace),
      at: performance.now(),
      priority: kind,
      signal,
      abort,
      async start() {
        signal?.removeEventListener('abort', abort);
        const jsQueueWaitMs = performance.now() - job.at;
        record(data.wait, jsQueueWaitMs);
        const began = performance.now();
        job.startedAtMs = began;
        let outcome: SlowDatabaseOperation['outcome'] = 'ok';
        if (job.trace) {
          job.trace.priority = job.priority;
          job.trace.startedAtMs = began;
          job.trace.outcome = 'running';
        }
        try {
          const result = await execution.run({ job, path }, run);
          if (job.read) signal?.throwIfAborted();
          if (job.trace) {
            job.trace.outcome = 'ok';
            if (Array.isArray(result)) job.trace.rows = result.length;
          }
          if (Array.isArray(result)) {
            data.rows += result.length;
            recordDatabaseStartupRows(result);
          }
          resolve(result);
        } catch (error) {
          outcome = error instanceof Error && error.name === 'AbortError' ? 'cancelled' : 'failed';
          if (job.trace) job.trace.outcome = outcome;
          // 保留历史总数的口径，另列已开始后取消、超时、短预算分片超时及其他脱敏失败分类。
          data.failed++;
          if (outcome === 'cancelled') data.cancelled++;
          else if (
            error instanceof Error &&
            /database_query_(execution|wait)_timeout/.test(error.message)
          ) {
            data.timedOut++;
            if (job.budgeted) data.budgetTimedOut++;
          } else {
            data.failureKinds[classifyDatabaseFailure(error)]++;
          }
          reject(error);
        } finally {
          const ended = performance.now();
          if (job.trace) job.trace.endedAtMs = ended;
          job.startedAtMs = undefined;
          const nativePromiseAwaitMs = ended - began;
          record(data.nativeAwait, nativePromiseAwaitMs);
          if (jsQueueWaitMs > observationThreshold || nativePromiseAwaitMs > observationThreshold) {
            let affectedQueryCount = job.cancelledQueryCount ?? 0;
            let maxBlockedMs = job.maxCancelledBlockMs ?? 0;
            // 只在慢操作结束时扫描其真实队列；快查询不增加逐请求关联或遍历。
            if (nativePromiseAwaitMs > observationThreshold) {
              for (const pending of [state.interactive, state.background]) {
                for (const waiting of pending) {
                  const blockedMs = ended - Math.max(waiting.at, began);
                  if (blockedMs <= 0) continue;
                  affectedQueryCount++;
                  maxBlockedMs = Math.max(maxBlockedMs, blockedMs);
                }
              }
            }
            notifySlow?.({
              priority: job.priority,
              jsQueueWaitMs,
              nativePromiseAwaitMs,
              ...(job.nativeTiming ? { nativeTiming: job.nativeTiming } : {}),
              outcome,
              ...(job.trace?.source ?? source ?? {}),
              ...(nativePromiseAwaitMs > observationThreshold && affectedQueryCount
                ? { affectedQueryCount, maxBlockedMs }
                : {}),
            });
          }
          if (job.priority === 'interactive') data.lastInteractiveAt = performance.now();
        }
      },
    };
    state[kind].push(job);
    if (!job.read) state.writes++;
    signal?.addEventListener('abort', abort, { once: true });
    data.peakQueued = Math.max(data.peakQueued, state.interactive.length + state.background.length);
    const boundStart = AsyncLocalStorage.bind(job.start);
    job.start = boundStart;
    state.pump ??= () => {
      const capable =
        typeof (state.binding as Partial<NtHelperBinding>).executeDatabaseRead === 'function';
      // 写任务只在队列排空后开始，完成之前始终排在 active 首位。
      const writer = state.current;
      if (writer && !writer.read && !writer.buildingIndex) return;
      const limit = (capable ? readConcurrency : 1) + (writer?.buildingIndex ? 1 : 0);
      if (state.active.size >= limit) return;
      let bulkActive = [...state.active].some((item) => item.workload === 'bulk');
      const writeAt = state.writes
        ? Math.min(
            ...[...state.interactive, ...state.background]
              .filter((item) => !item.read)
              .map((item) => item.sequence),
          )
        : Infinity;
      while (state.interactive.length || state.background.length) {
        const foreground =
          state.interactive.length > 0 && (state.interactiveBurst < 8 || !state.background.length);
        const pending = foreground ? state.interactive : state.background;
        const eligible = (item: Job) => {
          if (!item.read) return state.active.size === 0;
          if (activeReadJobs >= 32) return false;
          if (state.writes && item.sequence > writeAt) return false;
          return (
            item.workload !== 'bulk' ||
            // 不同库共用宿主。批量查询即使分散到多个库，也不能占满工作位。
            (activeBulkReads < Math.max(1, readConcurrency - 1) && !bulkActive)
          );
        };
        let index = pending.findIndex(eligible);
        let selected = pending;
        if (index < 0) {
          selected = foreground ? state.background : state.interactive;
          index = selected.findIndex(eligible);
        }
        if (index < 0) return;
        const next = selected.splice(index, 1)[0]!;
        if (!next.read) state.writes--;
        state.interactiveBurst = selected === state.interactive ? state.interactiveBurst + 1 : 0;
        state.active.add(next);
        if (next.read) activeReadJobs++;
        const bulkRead = next.read && next.workload === 'bulk';
        if (bulkRead) {
          activeBulkReads++;
          bulkActive = true;
        }
        state.running = true;
        state.current = state.active.values().next().value;
        void next.start().finally(() => {
          state.active.delete(next);
          if (next.read) activeReadJobs--;
          if (bulkRead) activeBulkReads--;
          state.current = state.active.values().next().value;
          state.running = state.active.size > 0;
          if (!state.running && !state.interactive.length && !state.background.length) {
            if (queues.get(key) === state) queues.delete(key);
          }
          setImmediate(() => {
            for (const waiting of queues.values()) waiting.pump?.();
          });
        });
        if (!next.read || state.active.size >= limit) return;
      }
    };
    state.pump();
  });
}

/**
 * 复用排他队列等待同库正在执行的读、写和建索引结束。closeDb 同时释放严格、宽容
 * 和空闲写连接，因此还要检查其他绑定和跨语句写操作。检查到释放之间不能有 await。
 */
export function retireIdleDatabaseConnections(
  dbPath: string,
  binding: Pick<NtHelperBinding, 'closeDb'>,
  current: () => boolean,
): Promise<boolean> {
  const path = resolve(dbPath);
  return withDatabasePriority('interactive', () =>
    scheduleDatabase(
      dbPath,
      async () => {
        const self = execution.getStore()?.job;
        if (!self || !current() || databaseUnderMaintenance(path)) return false;
        for (const queue of queues.values()) {
          if (queue.path !== path) continue;
          for (const active of queue.active) if (active !== self) return false;
        }
        try {
          assertQqDatabaseWritesIdle();
        } catch {
          return false;
        }
        binding.closeDb(dbPath);
        return true;
      },
      binding,
    ),
  );
}

export function recordMessagePartition(dbPath: string | undefined, indexed: boolean): void {
  if (!dbPath) return;
  const data = metric(resolve(dbPath));
  if (indexed) data.indexed++;
  else data.fallback++;
}

export function recordMessageWork(
  dbPath: string | undefined,
  phase: MessageWorkPhase,
  elapsedMs: number,
): void {
  if (!dbPath || !Number.isFinite(elapsedMs) || elapsedMs < 0) return;
  const phases = metric(resolve(dbPath)).phases;
  phases[phase] ??= series();
  record(phases[phase], elapsedMs);
}

export async function waitForDatabaseQuiet(
  dbPath: string,
  current: () => boolean,
  quietMs = 5000,
  onWait?: () => void,
): Promise<boolean> {
  const key = resolve(dbPath);
  let notified = false;
  while (current()) {
    const active = [...queues.values()].some(
      (queue) =>
        queue.path === key &&
        (queue.running || queue.interactive.length || queue.background.length),
    );
    const data = metric(key);
    if (
      !databaseUnderMaintenance(dbPath) &&
      !active &&
      performance.now() - data.lastInteractiveAt >= quietMs
    )
      return true;
    if (!notified) {
      onWait?.();
      notified = true;
    }
    await new Promise<void>((done) => setTimeout(done, 100));
  }
  return false;
}

// 仅在完整采样时展开两个长任务的来源。未结束的工作尚未计入历史耗时。
function slowJob(job: Job | undefined, now: number) {
  if (!job || now - (job.startedAtMs ?? job.at) <= SLOW_DATABASE_OPERATION_MS) return;
  return {
    ...safeQuerySource(job.source),
    sequence: job.sequence,
    priority: job.priority,
    workload: job.read ? job.workload : 'write',
    jsQueueWaitMs: (job.startedAtMs ?? now) - job.at,
    nativePromiseAwaitMs: job.startedAtMs === undefined ? null : now - job.startedAtMs,
  };
}

/** 固定字段、无 SQL／参数／路径；仅供脱敏诊断，不暴露账号标识。 */
export function databasePerformance(dbPath: string, options?: { sampleSlowJobs: boolean }) {
  const key = resolve(dbPath),
    data = metric(key),
    active = [...queues.values()].filter((queue) => queue.path === key);
  const waiting = active.flatMap((queue) => [...queue.interactive, ...queue.background]);
  const now = performance.now();
  let oldestQueued: Job | undefined;
  for (const job of waiting) if (!oldestQueued || job.at < oldestQueued.at) oldestQueued = job;
  let oldestRunning: Job | undefined;
  if (options?.sampleSlowJobs) {
    for (const queue of active) {
      for (const job of queue.active) {
        if (
          job.startedAtMs !== undefined &&
          job.startedAtMs < (oldestRunning?.startedAtMs ?? Infinity)
        )
          oldestRunning = job;
      }
    }
  }
  return {
    schemaVersion: 1,
    jsQueueWait: summary(data.wait),
    nativePromiseAwait: summary(data.nativeAwait),
    nativeExecutionMs: data.execution.count ? summary(data.execution) : null,
    nativeQueueMs: data.nativeQueue.count ? summary(data.nativeQueue) : null,
    connectionWait: summary(data.connectionWait),
    connectionOpen: summary(data.connectionOpen),
    configuredReadConcurrency: readConcurrency,
    queued: waiting.length,
    inFlight: active.reduce((sum, queue) => sum + queue.active.size, 0),
    oldestWaitMs: oldestQueued ? Math.max(0, now - oldestQueued.at) : 0,
    ...(options?.sampleSlowJobs
      ? {
          cancelled: data.cancelled,
          timedOut: data.timedOut,
          budgetTimedOut: data.budgetTimedOut,
          failureKinds: { ...data.failureKinds },
          oldestQueued: slowJob(oldestQueued, now),
          oldestRunning: slowJob(oldestRunning, now),
        }
      : {}),
    peakQueued: data.peakQueued,
    failed: data.failed,
    returnedRows: data.rows,
    phases: Object.fromEntries(
      Object.entries(data.phases).map(([name, values]) => [name, summary(values)]),
    ),
    partition: { indexed: data.indexed, uidFallback: data.fallback },
    diagnostics: databaseQueryDiagnostics(
      key,
      active.flatMap((queue) =>
        [...queue.active, ...queue.interactive, ...queue.background].flatMap((job) =>
          job?.trace ? [job.trace] : [],
        ),
      ),
    ),
  };
}
