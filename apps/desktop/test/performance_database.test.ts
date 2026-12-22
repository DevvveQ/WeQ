// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { QqDb, withDatabasePriority, databasePerformance } from '@weq/db';
import type { NtHelperBinding } from '@weq/native';
import { DEFAULT_MONITOR_SETTINGS, PerformanceMonitor } from '@weq/service/performance';
import { createNodeCollector } from '@weq/service/performance-node';
import { performanceDatabaseDetails } from '../src/main/performance_database';

const path = '/synthetic/performance.db';
vi.mock('../src/main/context/app_context', () => ({
  getAppContext: () => ({ account: { msgDbPath: path } }),
}));

it('完整 JSONL 在批量任务尚未结束时记录最长在途和排队，短读仍通过，隐藏路径、参数和 SQL', async () => {
  vi.stubEnv('WEQ_DATABASE_DIAGNOSTICS', '');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  let now = 0;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
  const root = mkdtempSync(join(tmpdir(), 'weq-performance-queue-'));
  const source = createNodeCollector(performanceDatabaseDetails);
  const service = new PerformanceMonitor(root, source);
  const gate = Promise.withResolvers<string>();
  const db = new QqDb(
    {
      annualReportSummarizeVoice: () => gate.promise,
      executeDatabaseRead: async () => ({
        rows: [],
        timing: { nativeQueueMs: 0, connectionWaitMs: 0, connectionOpenMs: 0, executionMs: 0 },
      }),
    } as unknown as NtHelperBinding,
    { dbPath: path },
  );
  class Reader {
    report() {
      return db.annualReportSummarizeVoice('private-options');
    }
    background() {
      return db.query('SELECT ?', ['private-param']);
    }
  }
  const reader = new Reader();
  const report = reader.report();
  now = 100;
  const waiting = Array.from({ length: 4 }, () =>
    withDatabasePriority('background', () => reader.background()),
  );
  try {
    expect(performanceDatabaseDetails().database).not.toHaveProperty('oldestQueued');
    now = 26_383;
    expect(performanceDatabaseDetails().database).toMatchObject({
      oldestWaitMs: 26_283,
      queued: 4,
      inFlight: 1,
    });
    for (let i = 0; i < 398; i++) await db.query('SELECT 1');
    await new Promise<void>((resolve) => setImmediate(resolve));
    now = 56_399;
    await service.ready;
    await service.configure({ ...DEFAULT_MONITOR_SETTINGS, mode: 'full' });
    await vi.advanceTimersByTimeAsync(1);
    const file = join(root, 'snapshot.jsonl');
    await service.exportFile(file, { from: 0, to: Date.now(), buckets: 10 }, 'jsonl');
    const raw = readFileSync(file, 'utf8');
    const record = raw
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .find((record) => record.processes?.[0]?.details?.database);
    expect(record?.processes[0].details.database).toMatchObject({
      queued: 4,
      inFlight: 1,
      oldestWaitMs: 56_299,
      nativePromiseAwait: { count: 398 },
      oldestRunning: {
        caller: 'Reader.report',
        workload: 'bulk',
        priority: 'interactive',
        nativePromiseAwaitMs: 56_399,
      },
      oldestQueued: {
        caller: 'Reader.background',
        fingerprint: expect.stringMatching(/^[0-9a-f]{16}$/),
        workload: 'bulk',
        priority: 'background',
        jsQueueWaitMs: 56_299,
      },
    });
    expect(databasePerformance(path).diagnostics.enabled).toBe(false);
    expect(raw).not.toMatch(/synthetic|private-options|private-param|SELECT/);
  } finally {
    gate.resolve('');
    await Promise.all([report, ...waiting]);
    await service.dispose();
    rmSync(root, { recursive: true, force: true });
    clock.mockRestore();
    vi.useRealTimers();
    vi.unstubAllEnvs();
  }
});

it('完整采样从原有失败总数中区分执行中取消和超时，不记录错误原文', async () => {
  const before = databasePerformance(path).failed;
  const db = new QqDb(
    {
      executeDatabaseRead: async ({ sql }: { sql: string }) => ({
        error: sql,
        timing: { nativeQueueMs: 1, connectionWaitMs: 2, connectionOpenMs: 3, executionMs: 4 },
      }),
    } as unknown as NtHelperBinding,
    { dbPath: path },
  );
  for (const error of [
    'database_query_cancelled',
    'database_query_execution_timeout',
    'database_query_wait_timeout',
    'private-db-error',
  ])
    await expect(db.query(error)).rejects.toThrow();
  const snapshot = performanceDatabaseDetails().database;
  expect(snapshot).toMatchObject({
    failed: before + 4,
    cancelled: 1,
    timedOut: 2,
    nativeQueueMs: { totalMs: 4 },
    connectionWait: { totalMs: 8 },
    connectionOpen: { totalMs: 12 },
    nativeExecutionMs: { totalMs: 16 },
  });
  expect(JSON.stringify(snapshot)).not.toContain('private-db-error');
});
