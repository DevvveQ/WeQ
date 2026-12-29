/**
 * 压力测试度量与硬断言工具：
 *   1. 事件循环最大/分位阻塞检测（`monitorEventLoopDelay`）；
 *   2. 堆内存峰值增量与驻留增量采样（可选 `globalThis.gc()` 去噪）；
 *   3. `EXPLAIN QUERY PLAN` 索引覆盖检查与全表扫描拦截；
 *   4. 非侵入式 SQL 执行录制器，对 `@weq/db` 实际发出的生产语句做执行计划校验。
 */

import { monitorEventLoopDelay } from 'node:perf_hooks';
import type { NtHelperBinding, SqlValue } from '@weq/native';
import { fixtureDb } from './sqlite_stub';

const NS_PER_MS = 1_000_000;
const BYTES_PER_MB = 1024 * 1024;

export interface EventLoopLagStats {
  resolutionMs: number;
  minMs: number;
  meanMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
}

export interface HeapDeltaStats {
  beforeMb: number;
  afterMb: number;
  peakMb: number;
  peakDeltaMb: number;
  retainedDeltaMb: number;
  rssBeforeMb: number;
  rssPeakMb: number;
  rssPeakDeltaMb: number;
  gcExposed: boolean;
}

export interface StressWorkloadMeasurement<T> {
  name: string;
  result: T;
  durationMs: number;
  eventLoopLag: EventLoopLagStats;
  heap: HeapDeltaStats;
}

export interface StressBudgets {
  /** 单场景墙钟耗时上限（毫秒）。 */
  maxDurationMs?: number;
  /** 事件循环最大阻塞上限（毫秒）。 */
  maxEventLoopLagMs?: number;
  /** 事件循环 p99 阻塞上限（毫秒）。 */
  maxEventLoopP99Ms?: number;
  /** 堆内存峰值增量上限（MiB）。 */
  maxHeapPeakDeltaMb?: number;
  /** 结束后（GC 后）堆驻留增量上限（MiB）。 */
  maxRetainedHeapDeltaMb?: number;
}

function nsToMs(ns: number): number {
  if (!Number.isFinite(ns) || ns < 0) return 0;
  // Node's perf_hooks histogram returns huge sentinel values (~2^53) when 0 samples were recorded.
  if (ns > 1e15) return 0;
  return Math.round((ns / NS_PER_MS) * 100) / 100;
}

function bytesToMb(bytes: number): number {
  return Math.round((bytes / BYTES_PER_MB) * 100) / 100;
}

function maybeRunGc(enabled: boolean): boolean {
  const gc = (globalThis as { gc?: () => void }).gc;
  if (enabled && typeof gc === 'function') {
    gc();
    return true;
  }
  return false;
}

/**
 * 使用 `monitorEventLoopDelay` 度量异步工作负载期间的事件循环延迟分布。
 */
export async function measureEventLoopLag<T>(
  fn: () => Promise<T>,
  options: { resolutionMs?: number } = {},
): Promise<{ result: T; durationMs: number; eventLoopLag: EventLoopLagStats }> {
  const resolutionMs = Math.max(1, options.resolutionMs ?? 10);
  const histogram = monitorEventLoopDelay({ resolution: resolutionMs });
  histogram.enable();
  // 先走完一次完整 poll -> timer -> check 周期让 libuv 监测计时器就绪，再进入目标负载
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setTimeout(resolve, resolutionMs + 1));
  await new Promise<void>((resolve) => setImmediate(resolve));
  const started = performance.now();
  let result: T;
  let durationMs = 0;
  try {
    result = await fn();
    durationMs = Math.round((performance.now() - started) * 100) / 100;
    // 负载结束后让事件循环进入下一轮 timer 阶段，确保尾部同步/微任务阻塞被精确记入直方图
    await new Promise<void>((resolve) => setTimeout(resolve, resolutionMs + 2));
  } finally {
    histogram.disable();
  }
  const hasSamples = histogram.count > 0;

  const eventLoopLag: EventLoopLagStats = {
    resolutionMs,
    minMs: hasSamples ? nsToMs(histogram.min) : 0,
    meanMs: hasSamples ? nsToMs(histogram.mean) : 0,
    p50Ms: hasSamples ? nsToMs(histogram.percentile(50)) : 0,
    p95Ms: hasSamples ? nsToMs(histogram.percentile(95)) : 0,
    p99Ms: hasSamples ? nsToMs(histogram.percentile(99)) : 0,
    maxMs: hasSamples ? nsToMs(histogram.max) : 0,
  };
  return { result, durationMs, eventLoopLag };
}

/**
 * 采样工作负载期间的堆峰值增量与结束后驻留增量。
 */
export async function measureHeapDelta<T>(
  fn: () => Promise<T>,
  options: { gc?: boolean; sampleIntervalMs?: number } = {},
): Promise<{ result: T; durationMs: number; heap: HeapDeltaStats }> {
  const useGc = options.gc ?? true;
  const gcExposed = maybeRunGc(useGc);
  const before = process.memoryUsage();
  let peakHeap = before.heapUsed;
  let peakRss = before.rss;

  const sample = () => {
    const cur = process.memoryUsage();
    if (cur.heapUsed > peakHeap) peakHeap = cur.heapUsed;
    if (cur.rss > peakRss) peakRss = cur.rss;
  };

  const timer = setInterval(sample, Math.max(2, options.sampleIntervalMs ?? 5));
  timer.unref();
  const started = performance.now();
  let result: T;
  try {
    result = await fn();
    sample();
  } finally {
    clearInterval(timer);
  }
  const durationMs = Math.round((performance.now() - started) * 100) / 100;

  maybeRunGc(useGc);
  const after = process.memoryUsage();
  if (after.heapUsed > peakHeap) peakHeap = after.heapUsed;
  if (after.rss > peakRss) peakRss = after.rss;

  return {
    result,
    durationMs,
    heap: {
      beforeMb: bytesToMb(before.heapUsed),
      afterMb: bytesToMb(after.heapUsed),
      peakMb: bytesToMb(peakHeap),
      peakDeltaMb: Math.max(0, bytesToMb(peakHeap - before.heapUsed)),
      retainedDeltaMb: bytesToMb(after.heapUsed - before.heapUsed),
      rssBeforeMb: bytesToMb(before.rss),
      rssPeakMb: bytesToMb(peakRss),
      rssPeakDeltaMb: Math.max(0, bytesToMb(peakRss - before.rss)),
      gcExposed,
    },
  };
}

/**
 * 同时度量事件循环阻塞、堆峰值增量与墙钟耗时。
 */
export async function measureStressWorkload<T>(
  name: string,
  fn: () => Promise<T>,
  options: { resolutionMs?: number; gc?: boolean; sampleIntervalMs?: number } = {},
): Promise<StressWorkloadMeasurement<T>> {
  const { result: inner, heap } = await measureHeapDelta(
    () => measureEventLoopLag(fn, { resolutionMs: options.resolutionMs }),
    { gc: options.gc, sampleIntervalMs: options.sampleIntervalMs },
  );
  return {
    name,
    result: inner.result,
    durationMs: inner.durationMs,
    eventLoopLag: inner.eventLoopLag,
    heap,
  };
}

/**
 * 对事件循环延迟、堆峰值增量、驻留增量及耗时执行硬断言。
 */
export function assertStressBudgets(
  measurement: Pick<
    StressWorkloadMeasurement<unknown>,
    'name' | 'durationMs' | 'eventLoopLag' | 'heap'
  >,
  budgets: StressBudgets,
): void {
  const failures: string[] = [];
  if (budgets.maxDurationMs !== undefined && measurement.durationMs > budgets.maxDurationMs) {
    failures.push(`duration ${measurement.durationMs}ms > budget ${budgets.maxDurationMs}ms`);
  }
  if (
    budgets.maxEventLoopLagMs !== undefined &&
    measurement.eventLoopLag.maxMs > budgets.maxEventLoopLagMs
  ) {
    failures.push(
      `eventLoopLag.max ${measurement.eventLoopLag.maxMs}ms > budget ${budgets.maxEventLoopLagMs}ms`,
    );
  }
  if (
    budgets.maxEventLoopP99Ms !== undefined &&
    measurement.eventLoopLag.p99Ms > budgets.maxEventLoopP99Ms
  ) {
    failures.push(
      `eventLoopLag.p99 ${measurement.eventLoopLag.p99Ms}ms > budget ${budgets.maxEventLoopP99Ms}ms`,
    );
  }
  if (
    budgets.maxHeapPeakDeltaMb !== undefined &&
    measurement.heap.peakDeltaMb > budgets.maxHeapPeakDeltaMb
  ) {
    failures.push(
      `heap.peakDelta ${measurement.heap.peakDeltaMb}MB > budget ${budgets.maxHeapPeakDeltaMb}MB`,
    );
  }
  if (
    budgets.maxRetainedHeapDeltaMb !== undefined &&
    measurement.heap.retainedDeltaMb > budgets.maxRetainedHeapDeltaMb
  ) {
    failures.push(
      `heap.retainedDelta ${measurement.heap.retainedDeltaMb}MB > budget ${budgets.maxRetainedHeapDeltaMb}MB`,
    );
  }
  if (failures.length > 0) {
    throw new Error(
      `[stress-budget] "${measurement.name}" exceeded limits:\n  - ${failures.join('\n  - ')}`,
    );
  }
}

export interface QueryPlanAnalysis {
  sql: string;
  details: string[];
  /** 触发无索引全表扫描的真实表名列表（排除 CTE/子查询/虚表/json_each）。 */
  fullTableScans: string[];
  /** 执行计划命中的所有索引名列表。 */
  usedIndexes: string[];
  /** 是否命中至少一个覆盖索引（`USING COVERING INDEX`）。 */
  usesCoveringIndex: boolean;
  /** 是否存在临时 B-tree 排序/分组（`USE TEMP B-TREE`）。 */
  usesTempBTree: boolean;
}

const IGNORED_SCAN_TARGETS = new Set([
  'SUBQUERY',
  'MATERIALIZED',
  'CONSTANT',
  'CO-ROUTINE',
  'JSON_EACH',
  'PRAGMA_TABLE_INFO',
  'PRAGMA_INDEX_LIST',
  'PRAGMA_INDEX_INFO',
]);

/**
 * 解析 SQLite `EXPLAIN QUERY PLAN` 文本行，提取全表扫描与索引命中情况。
 */
export function parseQueryPlanDetails(sql: string, details: readonly string[]): QueryPlanAnalysis {
  const fullTableScans: string[] = [];
  const usedIndexes: string[] = [];
  const cteNames = new Set<string>();
  let usesCoveringIndex = false;
  let usesTempBTree = false;

  for (const rawLine of details) {
    const line = rawLine.trim();
    const cteMatch = /^(?:MATERIALIZE|CO-ROUTINE)\s+([^\s(]+)/i.exec(line);
    if (cteMatch?.[1]) {
      cteNames.add(cteMatch[1].replace(/^["'`]|["'`]$/g, '').toUpperCase());
    }
  }

  for (const rawLine of details) {
    const line = rawLine.trim();
    if (/USE TEMP B-TREE/i.test(line)) usesTempBTree = true;
    if (/USING COVERING INDEX\b/i.test(line)) usesCoveringIndex = true;

    const idxMatch = /USING (?:COVERING )?INDEX\s+([^\s(]+)/i.exec(line);
    if (idxMatch?.[1]) {
      const idxName = idxMatch[1].replace(/^["'`]|["'`]$/g, '');
      if (!usedIndexes.includes(idxName)) usedIndexes.push(idxName);
    }

    // `SCAN <tableName>` 且没有 `USING INDEX` / `USING COVERING INDEX` / `USING INTEGER PRIMARY KEY` / `VIRTUAL TABLE`
    const scanMatch = /^SCAN\s+([^\s(]+)/i.exec(line);
    if (scanMatch?.[1]) {
      const target = scanMatch[1].replace(/^["'`]|["'`]$/g, '');
      const upper = target.toUpperCase();
      const hasIndexOrVirtual =
        /\bUSING\s+(?:COVERING\s+)?INDEX\b/i.test(line) ||
        /\bUSING\s+(?:INTEGER\s+)?PRIMARY\s+KEY\b/i.test(line) ||
        /\bVIRTUAL\s+TABLE\s+INDEX\b/i.test(line) ||
        /\bSUBQUERY\b/i.test(line);
      if (
        !hasIndexOrVirtual &&
        !IGNORED_SCAN_TARGETS.has(upper) &&
        !cteNames.has(upper) &&
        !fullTableScans.includes(target)
      ) {
        fullTableScans.push(target);
      }
    }
  }

  return {
    sql,
    details: [...details],
    fullTableScans,
    usedIndexes,
    usesCoveringIndex,
    usesTempBTree,
  };
}

/**
 * 在明文 SQLite 夹具库上执行 `EXPLAIN QUERY PLAN` 并返回结构化分析结果。
 */
export function explainQueryPlan(
  dbPath: string,
  sql: string,
  params?: SqlValue[] | null,
): QueryPlanAnalysis {
  const db = fixtureDb(dbPath);
  const stmt = db.prepare(`EXPLAIN QUERY PLAN ${sql}`);
  stmt.setReadBigInts(true);
  const rows = stmt.all(...(params ?? [])) as Array<{ detail?: unknown }>;
  const details = rows.map((row) => String(row.detail ?? ''));
  return parseQueryPlanDetails(sql, details);
}

export interface QueryPlanAssertionOptions {
  /** 允许跳过全表扫描告警的表名（例如极小的 CTE 辅助表或 `sqlite_master`）。 */
  allowScanTables?: readonly string[];
  /** 期望命中的索引名或正则。 */
  expectedIndex?: string | RegExp;
  /** 是否强制要求覆盖索引（`USING COVERING INDEX`）。 */
  requireCoveringIndex?: boolean;
  /** 是否禁止临时 B-tree 排序/分组。 */
  forbidTempBTree?: boolean;
  /** 诊断标签，便于报错快速定位。 */
  label?: string;
}

/**
 * 对 `EXPLAIN QUERY PLAN` 执行硬断言：拦截意外全表扫描、缺失索引或丢失覆盖索引。
 */
export function assertQueryPlanIndexed(
  plan: QueryPlanAnalysis,
  options: QueryPlanAssertionOptions = {},
): void {
  const allowed = new Set((options.allowScanTables ?? []).map((t) => t.toLowerCase()));
  // 元数据表/递归 CTE 别名不是业务数据大表，默认允许
  allowed.add('sqlite_master');
  allowed.add('sqlite_schema');

  const disallowedScans = plan.fullTableScans.filter((table) => !allowed.has(table.toLowerCase()));
  const reasons: string[] = [];

  if (disallowedScans.length > 0) {
    reasons.push(`accidental full table scan on: ${disallowedScans.join(', ')}`);
  }
  if (options.expectedIndex !== undefined) {
    const matcher =
      typeof options.expectedIndex === 'string'
        ? (name: string) => name === options.expectedIndex
        : (name: string) =>
            options.expectedIndex instanceof RegExp && options.expectedIndex.test(name);
    if (!plan.usedIndexes.some(matcher)) {
      reasons.push(
        `expected index ${String(options.expectedIndex)} not used (used: ${plan.usedIndexes.join(', ') || 'none'})`,
      );
    }
  }
  if (options.requireCoveringIndex && !plan.usesCoveringIndex) {
    reasons.push('expected USING COVERING INDEX, but query touched table rows');
  }
  if (options.forbidTempBTree && plan.usesTempBTree) {
    reasons.push('unexpected USE TEMP B-TREE');
  }

  if (reasons.length > 0) {
    const prefix = options.label ? `[query-plan] ${options.label}` : '[query-plan]';
    throw new Error(
      `${prefix} assertion failed:\n` +
        `  Reasons: ${reasons.join('; ')}\n` +
        `  SQL: ${plan.sql.replace(/\s+/g, ' ').trim()}\n` +
        `  Plan:\n    ${plan.details.join('\n    ')}`,
    );
  }
}

export interface RecordedQuery {
  dbPath: string;
  sql: string;
  params: SqlValue[];
  durationMs: number;
}

export interface QueryRecorder {
  /** 包装后的 `NtHelperBinding`，直接传给 `@weq/db` 类实例。 */
  readonly nt: NtHelperBinding;
  readonly records: RecordedQuery[];
  clear(): void;
  /** 返回所有业务 SELECT（自动跳过 `sqlite_master` / `pragma_*` 探测 SQL）。 */
  dataQueries(): RecordedQuery[];
}

const METADATA_SQL_RE =
  /\b(?:sqlite_master|sqlite_schema|pragma_table_info|pragma_index_list|pragma_index_info)\b/i;

/**
 * 包装 `NtHelperBinding` 录制真实发出的每一条 SQL 与参数，供 `EXPLAIN QUERY PLAN` 断言使用。
 */
export function createQueryRecorder(base: NtHelperBinding): QueryRecorder {
  const records: RecordedQuery[] = [];
  const record = (
    dbPath: string,
    sql: string,
    params: SqlValue[] | null | undefined,
    start: number,
  ) => {
    records.push({
      dbPath,
      sql,
      params: params ? [...params] : [],
      durationMs: Math.round((performance.now() - start) * 100) / 100,
    });
  };

  const nt: NtHelperBinding = {
    ...base,
    executeSql: async (dbPath, sql, params) => {
      const start = performance.now();
      const rows = await base.executeSql(dbPath, sql, params);
      record(dbPath, sql, params, start);
      return rows;
    },
    executeSqlWithKey: async (dbPath, sql, key, algo, params) => {
      const start = performance.now();
      const rows = await base.executeSqlWithKey(dbPath, sql, key, algo, params);
      record(dbPath, sql, params, start);
      return rows;
    },
  };

  return {
    nt,
    records,
    clear() {
      records.length = 0;
    },
    dataQueries() {
      return records.filter((entry) => !METADATA_SQL_RE.test(entry.sql));
    },
  };
}
