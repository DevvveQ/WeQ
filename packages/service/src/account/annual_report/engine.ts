import type { AccountSession } from '@weq/account';
import {
  demoteDatabaseSignal,
  promoteDatabaseSignal,
  withDatabasePriority,
  withDatabaseSignal,
} from '@weq/db';
import {
  AnnualReportCache,
  ReportPageFiles,
  reportDatabaseIdentity,
  reportDatabaseRevision,
  scopeKey,
  type InFlightPageEntry,
  type ReportPageReadOptions,
} from './cache';
import { createReportQueries, type SharedSignalBinding } from './queries';
import { AnnualReportWorkerClient, getSharedAnalyticsWorkerForPath } from './worker_client';
import { ALL_TIME_YEAR, currentReportYear, normalizeReportYear, reportYearUnixRange } from './time';
import { findReportPage, reportPages, resolveReportPageManifest } from './pages';
import type { DevicesLiveSummary } from './pages/devices/types';
import {
  DEFAULT_REPORT_SCOPE,
  DEFAULT_ANNUAL_REPORT_PREFERENCES,
  type AnnualReportPreferences,
  type DressNameResolver,
  type PageAvailability,
  type ReportManifest,
  type ReportPageDefinition,
  type ReportPageError,
  type ReportPageResult,
  type ReportScope,
  type ReportQzoneCapability,
} from './types';

const DEFAULT_PREFERENCES = DEFAULT_ANNUAL_REPORT_PREFERENCES;
/** 当年与「历史以来」磁盘缓存的默认刷新粒度（10 分钟），避免 QQ 每收到 1 条消息就整会话零落盘。 */
const DEFAULT_ACTIVE_YEAR_CACHE_TTL_MS = 10 * 60 * 1000;

/** 让无进度的底层 Promise 也能响应页面请求取消，不阻塞调用方。 */
function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const finish = (run: () => void) => {
      signal.removeEventListener('abort', abort);
      run();
    };
    const abort = () => finish(() => reject(signal.reason));
    signal.addEventListener('abort', abort, { once: true });
    promise.then(
      (value) => finish(() => resolve(value)),
      (error: unknown) => finish(() => reject(error)),
    );
  });
}

export type AnnualReportServiceOptions = {
  scope?: ReportScope;
  dataRevision?: string;
  pageCacheDirectory?: string;
  preferences?: Partial<AnnualReportPreferences>;
  /**
   * 装扮款名解析器（可选）。名字的两个来源（账号已装清单 / 仓库静态商城榜单）都在
   * service 之外，所以由宿主注入；不注入时装扮页照常出，只是显示 `#itemId`。
   */
  resolveDressNames?: DressNameResolver;
  /**
   * 系统表情 faceId → 干净中文名的解析器（宿主从账号 emoji.db 读）。不注入时
   * 「我的话」页照常出，表情名退到消息自带 faceText / 「表情 N」。
   */
  resolveEmojiNames?: (faceIds: number[]) => Promise<Record<number, string>>;
  /**
   * QQ 空间回忆的在线读能力。离线 / 静态账号不注入 —— 该页 availability 恒不
   * 通过，deck 里自然没有这一页。
   */
  qzone?: ReportQzoneCapability;
  /** 可选：读取完整模式实时消息来源索引并按本机共享标注汇总设备分布。 */
  summarizeLiveDevices?: (startTime: number, endTime: number) => Promise<DevicesLiveSummary | null>;
  /** 可选独立 Worker 脚本路径，用于把重正文解码与分词从主线程移出。 */
  workerPath?: string | URL;
  /** 活跃年份（当年 / 历史以来）磁盘缓存有效期（毫秒），默认 10 分钟。 */
  activeYearCacheTtlMs?: number;
  /** 可选时钟注入（供单测控制时间与跨年封存边界）。 */
  now?: () => number;
  /** 可选快照截止秒（unix 秒，半开上界），供单测冻结跨页时间窗。 */
  snapshotEndSec?: number;
};

export class AnnualReportService {
  private readonly lifetime = new AbortController();
  private readonly cache = new AnnualReportCache();
  private readonly worker?: AnnualReportWorkerClient;
  private readonly ownsWorker: boolean = false;
  /** One shared query surface: availability / compute / MIN share memoized scans. */
  private readonly queries: ReturnType<typeof createReportQueries>;
  private clearQueriesCache?: () => void;
  private readonly scope: ReportScope;
  private readonly dataRevision: string;
  private readonly disk?: ReportPageFiles;
  private readonly activeYearCacheTtlMs: number;
  private readonly now: () => number;
  private preferences: AnnualReportPreferences;
  /** Memoized selectable periods; keyed by dataRevision. */
  private availableYearsCache: { key: string; years: number[] } | null = null;
  /** Map caller AbortSignal to waiter promote/demote handles and linked shared-query bindings. */
  private readonly pageWaiters = new Map<
    AbortSignal,
    { promote: () => boolean; demote: () => boolean }
  >();
  private readonly subSignals = new Map<AbortSignal, Set<SharedSignalBinding>>();

  constructor(
    private readonly session: AccountSession,
    options: AnnualReportServiceOptions = {},
  ) {
    this.scope = options.scope ?? DEFAULT_REPORT_SCOPE;
    this.dataRevision = options.dataRevision ?? session.msgDbPath;
    this.activeYearCacheTtlMs = options.activeYearCacheTtlMs ?? DEFAULT_ACTIVE_YEAR_CACHE_TTL_MS;
    this.now = options.now ?? Date.now;
    if (options.pageCacheDirectory) {
      this.disk = new ReportPageFiles(options.pageCacheDirectory);
    }
    if (options.workerPath) {
      const shared = getSharedAnalyticsWorkerForPath(options.workerPath);
      if (shared) {
        this.worker = shared;
        this.ownsWorker = false;
      } else {
        this.worker = new AnnualReportWorkerClient(options.workerPath);
        this.ownsWorker = true;
      }
    }
    this.queries = createReportQueries(this.session, {
      resolveDressNames: options.resolveDressNames,
      resolveEmojiNames: options.resolveEmojiNames,
      qzone: options.qzone,
      summarizeLiveDevices: options.summarizeLiveDevices,
      worker: this.worker,
      signal: this.lifetime.signal,
      now: this.now,
      snapshotEndSec: options.snapshotEndSec,
      onRegisterClear: (clear) => {
        this.clearQueriesCache = clear;
      },
      onLinkSignal: (parent, binding) => {
        let children = this.subSignals.get(parent);
        if (!children) {
          children = new Set();
          this.subSignals.set(parent, children);
        }
        children.add(binding);
        return () => {
          children.delete(binding);
          if (children.size === 0 && this.subSignals.get(parent) === children) {
            this.subSignals.delete(parent);
          }
        };
      },
    });
    this.preferences = { ...DEFAULT_PREFERENCES, ...options.preferences };
  }

  /**
   * The selectable report periods: every year the account has any c2c or group
   * message row in, ascending, then `ALL_TIME_YEAR` at the far right.
   *
   * Deliberately not `[earliest..currentYear]` — that span invented years the
   * account was silent in. Years are derived from the indexed day column
   * 40058 (any message at all, no self-sent judgement), so the entry page
   * never pays for a sender-aware full-table scan. Whether a chosen year has
   * pages worth showing is decided lazily per page by `getPageData`; an
   * account with no message rows at all gets `[]` and the entry page says so.
   */
  async getAvailableYears(): Promise<number[]> {
    this.lifetime.signal.throwIfAborted();
    if (this.availableYearsCache?.key === this.dataRevision) {
      return this.availableYearsCache.years;
    }
    const yearsWithMessages = await withDatabasePriority(
      'background',
      () => this.queries.meta.yearsWithMessages(),
      this.lifetime.signal,
    );
    this.lifetime.signal.throwIfAborted();
    const nowYear = currentReportYear(new Date(this.now()));
    const years =
      yearsWithMessages.length === 0
        ? []
        : [...yearsWithMessages.filter((year) => year <= nowYear + 1), ALL_TIME_YEAR];
    this.availableYearsCache = { key: this.dataRevision, years };
    return years;
  }

  /**
   * The period to open on when the caller didn't name one: the most recent year
   * with data, or 「历史以来」 for an account with none. `getAvailableYears` is
   * ascending with `ALL_TIME_YEAR` pinned last, so the default is the largest
   * real year — not the list tail.
   */
  async getDefaultYear(): Promise<number> {
    const years = await this.getAvailableYears();
    const latest = years.filter((year) => year !== ALL_TIME_YEAR).pop();
    return latest ?? ALL_TIME_YEAR;
  }

  /**
   * Lightweight directory: 只返回“候选页”和年份，不逐页探测数据资格。
   *
   * 资格探测（`availability`）曾经在这里提前跑，等于刚选完年份就把每一页的
   * 全表统计都预热了一遍，页面越多越慢。现在把它挪到 `getPageData`：只有某页
   * 真正要算的时候才检查资格并计算，未命中的页以 `unavailable` 返回，渲染层
   * 再把它从 deck 摘掉 —— 这才是“小页在前、大页在后”能成立的懒加载。
   */
  async getManifest(year?: number): Promise<ReportManifest> {
    // 没指定年份时不再默认「今年」—— 今年可能一条都没发过。落到最近一个真的
    // 有数据的年份，账号完全没有数据时落到「历史以来」（页面集会是空的）。
    const availableYears = await this.getAvailableYears();
    const normalizedYear =
      year === undefined
        ? await this.getDefaultYear()
        : normalizeReportYear(year, new Date(this.now()));
    const candidates = this.resolveCandidates();
    return {
      year: normalizedYear,
      availableYears,
      scope: this.scope,
      pages: candidates.map((page) => resolveReportPageManifest(page, normalizedYear)),
      availablePages: reportPages
        .slice()
        .sort((a, b) => a.manifest.order - b.manifest.order)
        .map((page) => resolveReportPageManifest(page, normalizedYear)),
      preferences: this.preferences,
    };
  }

  setPreferences(preferences: AnnualReportPreferences): void {
    this.preferences = {
      mode: preferences.mode,
      enabledPageIds: [...preferences.enabledPageIds],
      order: [...preferences.order],
      exportPageIds: [...preferences.exportPageIds],
    };
  }

  clearCache(): void {
    this.cache.clear();
    this.availableYearsCache = null;
    this.clearQueriesCache?.();
  }

  dispose(): void {
    this.lifetime.abort();
    if (this.ownsWorker) this.worker?.dispose();
    this.cache.clear();
    this.clearQueriesCache?.();
  }

  private promoteEntry(entry: InFlightPageEntry): void {
    promoteDatabaseSignal(entry.signal);
    const children = this.subSignals.get(entry.signal);
    if (children) {
      for (const child of children) child.promote();
    }
  }

  private demoteEntry(entry: InFlightPageEntry): void {
    demoteDatabaseSignal(entry.signal);
    const children = this.subSignals.get(entry.signal);
    if (children) {
      for (const child of children) child.demote();
    }
  }

  /** 把正在进行的后台预取页提权到前台（仅影响尚未执行的 SQL，不抢占 native）。 */
  promotePageData(signal: AbortSignal): boolean {
    if (signal.aborted) return false;
    return this.pageWaiters.get(signal)?.promote() ?? false;
  }

  /** 把用户已滑离的前台加载页降回后台（仅影响尚未执行的 SQL，不中止正在运行的计算）。 */
  demotePageData(signal: AbortSignal): boolean {
    if (signal.aborted) return false;
    return this.pageWaiters.get(signal)?.demote() ?? false;
  }

  async getPageData(
    year: number,
    pageId: string,
    options: { signal?: AbortSignal; priority?: 'foreground' | 'background' } = {},
  ): Promise<ReportPageResult> {
    this.lifetime.signal.throwIfAborted();
    options.signal?.throwIfAborted();
    const normalizedYear = normalizeReportYear(year, new Date(this.now()));
    const page = findReportPage(pageId);
    if (!page) {
      return {
        pageId,
        version: 'unknown',
        status: 'error',
        data: null,
        error: this.error('UNKNOWN_PAGE', `找不到年度报告页面：${pageId}`, false),
      };
    }

    const key = [
      normalizedYear,
      page.manifest.id,
      page.manifest.version,
      scopeKey(this.scope),
      this.dataRevision,
    ].join('|');
    const cached = this.cache.getPage(key);
    if (cached) return cached;

    const initialForeground = options.priority === 'foreground';
    let entry = this.cache.getInFlight(key);
    const existed = entry !== undefined && !entry.settled;
    if (!existed) {
      const controller = new AbortController();
      const entrySignal = AbortSignal.any([this.lifetime.signal, controller.signal]);
      const dbPriority = initialForeground ? 'interactive' : 'background';
      if (initialForeground) promoteDatabaseSignal(entrySignal);
      const created: InFlightPageEntry = {
        key,
        controller,
        signal: entrySignal,
        promise: Promise.resolve() as unknown as Promise<ReportPageResult>,
        waiters: 0,
        foregroundWaiters: 0,
        settled: false,
      };
      const request = withDatabaseSignal(entrySignal, () =>
        withDatabasePriority(
          dbPriority,
          async () => {
            const dbIdentity =
              this.disk && page.cacheable !== false
                ? reportDatabaseIdentity(this.session.msgDbPath)
                : undefined;
            const disk = dbIdentity ? this.disk : undefined;
            const diskKey = dbIdentity ? JSON.stringify([key, dbIdentity]) : '';
            const nowMs = this.now();
            const nowYear = currentReportYear(new Date(nowMs));
            const isSealedPastYear = normalizedYear > 0 && normalizedYear < nowYear;
            const readOptions: ReportPageReadOptions = isSealedPastYear
              ? {
                  // 已封存历史年份不再绑死 `-wal` 实时 mtime/size，只需确认缓存落盘于该年结束之后。
                  minSavedAtMs: reportYearUnixRange(normalizedYear).endSec * 1000,
                  now: this.now,
                }
              : {
                  // 当年与历史以来按合理 TTL 刷新；若源库未改动（静态/离线库）则持久复用。
                  maxAgeMs: this.activeYearCacheTtlMs,
                  currentRevision: reportDatabaseRevision(this.session.msgDbPath),
                  now: this.now,
                };
            const saved = disk
              ? await raceWithSignal(
                  disk.read(diskKey, pageId, page.manifest.version, readOptions),
                  entrySignal,
                )
              : undefined;
            entrySignal.throwIfAborted();
            if (saved) {
              if (!entrySignal.aborted) this.cache.setPage(key, saved);
              return saved;
            }
            const result = await this.computePage(
              normalizedYear,
              pageId,
              page.manifest.version,
              key,
              page.cacheable !== false,
              entrySignal,
            );
            if (disk && result.status !== 'error' && !entrySignal.aborted) {
              await raceWithSignal(
                disk
                  .save(diskKey, result, {
                    savedAt: this.now(),
                    dbRevision: reportDatabaseRevision(this.session.msgDbPath),
                  })
                  .catch(() => undefined),
                entrySignal,
              ).catch(() => undefined);
            }
            return result;
          },
          entrySignal,
        ),
      );
      const finalizeEntry = () => {
        created.settled = true;
        if (this.cache.getInFlight(key) === created) this.cache.deleteInFlight(key);
        this.subSignals.delete(entrySignal);
      };
      created.promise = request.then(
        (value) => {
          finalizeEntry();
          return value;
        },
        (error: unknown) => {
          finalizeEntry();
          throw error;
        },
      );
      void created.promise.catch(() => undefined);
      this.cache.setInFlight(key, created);
      entry = created;
    }

    const activeEntry = entry!;
    const callerSignal = options.signal;
    let waiterForeground = initialForeground;
    let detached = false;
    activeEntry.waiters += 1;
    if (waiterForeground) {
      activeEntry.foregroundWaiters += 1;
      if (existed && !activeEntry.settled) this.promoteEntry(activeEntry);
    }

    const handle = {
      promote: () => {
        if (detached || activeEntry.settled || activeEntry.signal.aborted) return false;
        if (!waiterForeground) {
          waiterForeground = true;
          activeEntry.foregroundWaiters += 1;
        }
        this.promoteEntry(activeEntry);
        return true;
      },
      demote: () => {
        if (detached || activeEntry.settled || activeEntry.signal.aborted) return false;
        if (!waiterForeground) return true;
        waiterForeground = false;
        activeEntry.foregroundWaiters = Math.max(0, activeEntry.foregroundWaiters - 1);
        if (activeEntry.foregroundWaiters === 0) {
          this.demoteEntry(activeEntry);
        }
        return true;
      },
    };
    if (callerSignal) this.pageWaiters.set(callerSignal, handle);

    const detach = (fromAbort: boolean) => {
      if (detached) return;
      detached = true;
      if (callerSignal) {
        callerSignal.removeEventListener('abort', onAbort);
        if (this.pageWaiters.get(callerSignal) === handle) {
          this.pageWaiters.delete(callerSignal);
        }
      }
      activeEntry.waiters = Math.max(0, activeEntry.waiters - 1);
      if (waiterForeground) {
        waiterForeground = false;
        activeEntry.foregroundWaiters = Math.max(0, activeEntry.foregroundWaiters - 1);
        if (
          !activeEntry.settled &&
          activeEntry.waiters > 0 &&
          activeEntry.foregroundWaiters === 0
        ) {
          this.demoteEntry(activeEntry);
        }
      }
      if (fromAbort && !activeEntry.settled && activeEntry.waiters === 0) {
        if (this.cache.getInFlight(key) === activeEntry) this.cache.deleteInFlight(key);
        activeEntry.controller.abort(callerSignal?.reason);
      }
    };
    const onAbort = () => detach(true);
    if (callerSignal) callerSignal.addEventListener('abort', onAbort, { once: true });

    try {
      return callerSignal
        ? await raceWithSignal(activeEntry.promise, callerSignal)
        : await activeEntry.promise;
    } finally {
      if (!detached) detach(false);
    }
  }

  private async computePage(
    year: number,
    pageId: string,
    version: string,
    key: string,
    cacheable: boolean,
    signal: AbortSignal,
  ): Promise<ReportPageResult> {
    try {
      signal.throwIfAborted();
      const page = findReportPage(pageId);
      if (!page) throw new Error(`找不到年度报告页面：${pageId}`);
      // 资格与数据一起惰性计算：不在 manifest 阶段预扫，翻/预取到这一页才算。
      if (page.availability) {
        const availability = await this.checkAvailability(year, page, signal);
        signal.throwIfAborted();
        if (!availability.available) {
          const unavailable: ReportPageResult = {
            pageId,
            version,
            status: 'unavailable',
            data: null,
            reason: availability.reason,
          };
          if (cacheable && !signal.aborted) this.cache.setPage(key, unavailable);
          return unavailable;
        }
      }
      const data = await raceWithSignal(
        page.compute({
          year,
          scope: this.scope,
          q: this.queries,
          signal,
          dataRevision: this.dataRevision,
        }),
        signal,
      );
      signal.throwIfAborted();
      assertJsonSafe(data);
      const result: ReportPageResult = { pageId, version, status: 'ok', data };
      if (cacheable && !signal.aborted) this.cache.setPage(key, result);
      return result;
    } catch (error) {
      // 主动取消不是页面计算失败：既不缓存错误页，也不向调用方伪造错误结果。
      if (signal.aborted) throw error;
      return {
        pageId,
        version,
        status: 'error',
        data: null,
        error: this.error(
          'COMPUTE_FAILED',
          error instanceof Error ? error.message : String(error),
          true,
        ),
      };
    }
  }

  /**
   * Cheap per-page eligibility probe. Underlying queries are memoized and ref-counted
   * in `queries.ts`, so callers never share another request's abort signal or priority here.
   */
  private async checkAvailability(
    year: number,
    page: ReportPageDefinition,
    signal: AbortSignal,
  ): Promise<PageAvailability> {
    if (!page.availability) return { available: true };
    signal.throwIfAborted();
    const result = await raceWithSignal(
      withDatabaseSignal(signal, async () =>
        page.availability!({
          year,
          scope: this.scope,
          q: this.queries,
          dataRevision: this.dataRevision,
        }),
      ),
      signal,
    );
    signal.throwIfAborted();
    return result;
  }

  /** Preference-merged candidate page definitions, in display order. */
  private resolveCandidates(): ReportPageDefinition[] {
    const defaults = reportPages
      .filter((page) => page.manifest.enabledByDefault)
      .sort((a, b) => a.manifest.order - b.manifest.order);
    const visible =
      this.preferences.mode === 'custom'
        ? reportPages.filter((page) => this.preferences.enabledPageIds.includes(page.manifest.id))
        : defaults;
    const order = new Map(this.preferences.order.map((id, index) => [id, index]));
    return visible
      .slice()
      .sort(
        (a, b) =>
          (order.get(a.manifest.id) ?? Number.MAX_SAFE_INTEGER) -
            (order.get(b.manifest.id) ?? Number.MAX_SAFE_INTEGER) ||
          a.manifest.order - b.manifest.order,
      );
  }

  private error(code: string, message: string, retryable: boolean): ReportPageError {
    return { code, message, retryable };
  }
}

export function defaultReportPreferences(): AnnualReportPreferences {
  return {
    ...DEFAULT_PREFERENCES,
    enabledPageIds: [],
    order: [],
    exportPageIds: [],
  };
}

function assertJsonSafe(value: unknown, path = 'data'): void {
  if (
    value === undefined ||
    typeof value === 'bigint' ||
    typeof value === 'function' ||
    typeof value === 'symbol'
  ) {
    throw new Error(`页面数据不是纯 JSON：${path}`);
  }
  if (value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      assertJsonSafe(item, `${path}[${index}]`);
    });
    return;
  }
  for (const [key, item] of Object.entries(value)) assertJsonSafe(item, `${path}.${key}`);
}

export function reportServiceCurrentYear(): number {
  return currentReportYear();
}
