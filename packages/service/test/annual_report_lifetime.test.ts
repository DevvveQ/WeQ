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
