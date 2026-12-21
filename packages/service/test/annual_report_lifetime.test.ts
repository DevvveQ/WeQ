import { expect, it, vi } from 'vitest';
import { QqDb } from '@weq/db';
import type { NtHelperBinding, SqlRow } from '@weq/native';
import type { AccountSession } from '@weq/account';
import { AnnualReportService } from '../src/account/annual_report/engine';

it('关闭账号取消报告排队读取，旧报告不在下一个账号继续触库', async () => {
  let finish!: (rows: SqlRow[]) => void;
  const executeSql = vi.fn(
    () =>
      new Promise<SqlRow[]>((done) => {
        finish = done;
      }),
  );
  const nt = { executeSql, closeDb() {} } as unknown as NtHelperBinding;
  const db = new QqDb(nt, { dbPath: '/synthetic/report-lifetime.db' });
  const holding = db.query('hold');
  const session = {
    context: { uin: '10001' },
    selfUid: 'u_self',
    msgDbPath: '/synthetic/report-lifetime.db',
    c2cMsgs: {
      yearsWithMessages: async () => (await db.query('years c2c')).map((row) => Number(row[0])),
    },
    groupMsgs: {
      yearsWithMessages: async () => (await db.query('years group')).map((row) => Number(row[0])),
    },
  } as unknown as AccountSession;
  const report = new AnnualReportService(session);
  const pending = report.getAvailableYears();
  const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  report.dispose();
  await rejected;
  finish([]);
  await holding;
  expect(executeSql).toHaveBeenCalledTimes(1);
  await expect(report.getAvailableYears()).rejects.toMatchObject({ name: 'AbortError' });
  await expect(report.getPageData(2026, 'overview')).rejects.toMatchObject({ name: 'AbortError' });
  expect(executeSql).toHaveBeenCalledTimes(1);
});

it('取消单页请求会立即拒绝且只取消该页，不关闭报告 lifetime 或缓存错误', async () => {
  const executeSql = vi.fn(() => new Promise<SqlRow[]>(() => {}));
  const nt = { executeSql, closeDb() {} } as unknown as NtHelperBinding;
  const db = new QqDb(nt, { dbPath: '/synthetic/report-page-cancel.db' });
  const session = {
    context: { uin: '10001' },
    selfUid: 'u_self',
    msgDbPath: '/synthetic/report-page-cancel.db',
    c2cMsgs: {
      countByDirection: async () => {
        const rows = await db.query('c2c');
        return { sent: Number(rows[0]?.[0] ?? 0), received: 2 };
      },
    },
    groupMsgs: {
      countByDirection: async () => {
        const rows = await db.query('group');
        return { sent: Number(rows[0]?.[0] ?? 0), received: 3 };
      },
    },
  } as unknown as AccountSession;
  const report = new AnnualReportService(session);
  const controller = new AbortController();
  const cancelled = report.getPageData(2025, 'overview', { signal: controller.signal });
  const rejected = expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
  controller.abort();
  await rejected;
  expect(executeSql).toHaveBeenCalledTimes(1);
  // 报告实例仍可用，另起一页既不会拿到被取消页的错误，也不会共享旧页请求。
  const nextController = new AbortController();
  const next = report.getPageData(2025, 'at', { signal: nextController.signal });
  nextController.abort();
  await expect(next).rejects.toMatchObject({ name: 'AbortError' });
  expect(executeSql).toHaveBeenCalledTimes(1);
  report.dispose();
});

it('同页取消后再计算不会等待旧请求返回；旧请求到期也不会污染新结果', async () => {
  let calls = 0;
  let release!: (rows: SqlRow[]) => void;
  const executeSql = vi.fn(() => {
    calls += 1;
    if (calls === 1)
      return new Promise<SqlRow[]>((resolve) => {
        release = resolve;
      });
    return Promise.resolve([[4, 9]] as SqlRow[]);
  });
  const nt = { executeSql, closeDb() {} } as unknown as NtHelperBinding;
  const db = new QqDb(nt, { dbPath: '/synthetic/report-page-cancel-2.db' });
  const counts = async (label: string) => {
    const rows = await db.query(label);
    return { sent: Number(rows[0]?.[0] ?? 0), received: Number(rows[0]?.[1] ?? 0) };
  };
  const session = {
    context: { uin: '10001' },
    selfUid: 'u_self',
    msgDbPath: '/synthetic/report-page-cancel-2.db',
    c2cMsgs: { countByDirection: () => counts('c2c') },
    groupMsgs: { countByDirection: () => counts('group') },
  } as unknown as AccountSession;
  const report = new AnnualReportService(session);
  const first = new AbortController();
  const old = report.getPageData(2025, 'overview', { signal: first.signal });
  const oldRejected = expect(old).rejects.toMatchObject({ name: 'AbortError' });
  first.abort();
  await oldRejected;
  const nextPromise = report.getPageData(2025, 'overview', {
    signal: new AbortController().signal,
  });
  // QqDb 单连接队列串行执行；释放已启动但无法在 JS 层强杀的旧 SQL 后，新请求继续完成且不被旧结果覆盖。
  release([[1, 2]]);
  const next = await nextPromise;
  expect(next.status).toBe('ok');
  const cached = await report.getPageData(2025, 'overview', {
    signal: new AbortController().signal,
  });
  expect(cached.status).toBe('ok');
  expect(cached).toEqual(next);
  // 旧请求只发出了第 1 条 SQL（第 2 条已取消未执行），新请求发出 2 条，再读命中缓存 0 条。
  expect(executeSql).toHaveBeenCalledTimes(3);
  report.dispose();
});

it('前台优先级与提权可绕过已占用的批量读槽位，不被旧后台扫描卡死', async () => {
  const { withDatabaseWorkload } = await import('@weq/db');
  let releaseBulk!: () => void;
  const started: string[] = [];
  const executeDatabaseRead = vi.fn((req: { sql: string; bulk: boolean }) => {
    started.push(req.sql);
    const timing = {
      nativeQueueMs: 0,
      connectionWaitMs: 0,
      connectionOpenMs: 0,
      executionMs: 0,
    };
    if (req.sql === 'bulk-hold') {
      return new Promise<{ rows: SqlRow[]; timing: typeof timing }>((resolve) => {
        releaseBulk = () => resolve({ rows: [[1, 2]], timing });
      });
    }
    return Promise.resolve({ rows: [[3, 4]], timing });
  });
  const nt = { executeDatabaseRead, closeDb() {} } as unknown as NtHelperBinding;
  const db = new QqDb(nt, { dbPath: '/synthetic/report-priority.db' });
  const counts = async (label: string) => {
    const rows = await db.query(label);
    return { sent: Number(rows[0]?.[0] ?? 0), received: Number(rows[0]?.[1] ?? 0) };
  };
  const session = {
    context: { uin: '10001' },
    selfUid: 'u_self',
    msgDbPath: '/synthetic/report-priority.db',
    c2cMsgs: {
      countByDirection: () => counts('overview-c2c'),
      tallyDress: async () => {
        await db.query('dress-c2c');
        return { bubbles: new Map(), fonts: new Map(), widgets: new Map(), matchedMessages: 1 };
      },
    },
    groupMsgs: {
      countByDirection: () => counts('overview-group'),
      tallyDress: async () => {
        await db.query('dress-group');
        return { bubbles: new Map(), fonts: new Map(), widgets: new Map(), matchedMessages: 1 };
      },
    },
  } as unknown as AccountSession;
  const report = new AnnualReportService(session);
  // 先占满唯一 bulk 读槽位（模拟无法抢占的旧原生扫描仍在跑）。
  const holding = withDatabaseWorkload('bulk', () => db.query('bulk-hold'));
  const bg = report.getPageData(2025, 'overview', {
    signal: new AbortController().signal,
    priority: 'background',
  });
  const fg = report.getPageData(2025, 'overview', {
    signal: new AbortController().signal,
    priority: 'foreground',
  });
  // fg 应立刻执行并完成，而无需等待 bulk-hold 释放。
  const fgResult = await fg;
  expect(fgResult.status).toBe('ok');
  expect(started).toContain('overview-c2c');
  expect(started).toContain('overview-group');

  // 提权仍在排队的后台未缓存请求同样会立刻越过 bulk-hold 完成。
  const promoteCtrl = new AbortController();
  const dressPending = report.getPageData(2025, 'dress', {
    signal: promoteCtrl.signal,
    priority: 'background',
  });
  expect(started).not.toContain('dress-c2c');
  expect(report.promotePageData(promoteCtrl.signal)).toBe(true);
  await dressPending;
  expect(started).toContain('dress-c2c');

  releaseBulk();
  await holding;
  await bg;
  report.dispose();
});

it('interactionTally Worker 回退按等待者引用计数取消，共享页面不受连带中止', async () => {
  const { createReportQueries } = await import('../src/account/annual_report/queries');
  const { withDatabasePriority, withDatabaseSignal } = await import('@weq/db');
  const empty = {
    poke: { total: 0, top: null },
    pokeMe: { total: 0, top: null },
    at: { total: 0, distinct: 0, top: null },
    atMe: { total: 0, distinct: 0, topGroup: null },
    echo: { runs: 0, messages: 0, participatedRuns: 0, mineLongest: null, longest: null },
  };
  let workerSignals: AbortSignal[] = [];
  let finishWorker!: (value: typeof empty) => void;
  const runInteractions = vi.fn((_groups: unknown, _opts: unknown, signal?: AbortSignal) => {
    if (signal) workerSignals.push(signal);
    return new Promise<typeof empty>((resolve, reject) => {
      finishWorker = resolve;
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  });
  const session = {
    context: { uin: '10001' },
    selfUid: 'u_self',
    groupMsgs: {
      tallyInteractionsNative: vi.fn(async () => null),
      rawInteractionGroupBatches: vi.fn(async function* () {}),
      tallyInteractions: vi.fn(async () => empty),
    },
  } as unknown as AccountSession;
  const lifetime = new AbortController();
  const q = createReportQueries(session, {
    worker: { runInteractions } as never,
    signal: lifetime.signal,
  });

  // 单个等待者取消时立即中止 Worker。
  const solo = new AbortController();
  const soloTask = withDatabasePriority(
    'background',
    () => withDatabaseSignal(solo.signal, () => q.group.interactionTally(1, 2)),
    solo.signal,
  );
  await Promise.resolve();
  expect(workerSignals).toHaveLength(1);
  expect(workerSignals[0]!.aborted).toBe(false);
  solo.abort();
  await expect(soloTask).rejects.toMatchObject({ name: 'AbortError' });
  expect(workerSignals[0]!.aborted).toBe(true);

  // 两个等待者共享同一笔互动扫描时，取消其一不中止 Worker，另一页照常拿到结果。
  workerSignals = [];
  const first = new AbortController();
  const second = new AbortController();
  const taskA = withDatabasePriority(
    'background',
    () => withDatabaseSignal(first.signal, () => q.group.interactionTally(10, 20)),
    first.signal,
  );
  const taskB = withDatabasePriority(
    'interactive',
    () => withDatabaseSignal(second.signal, () => q.group.interactionTally(10, 20)),
    second.signal,
  );
  await Promise.resolve();
  expect(workerSignals).toHaveLength(1);
  first.abort();
  expect(workerSignals[0]!.aborted).toBe(false);
  finishWorker(empty);
  await expect(taskA).resolves.toEqual(empty);
  await expect(taskB).resolves.toEqual(empty);
  lifetime.abort();
});
