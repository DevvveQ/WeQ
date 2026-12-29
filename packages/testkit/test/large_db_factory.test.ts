import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { afterEach, describe, it } from 'node:test';
import {
  assertQueryPlanIndexed,
  assertStressBudgets,
  closeAllFixtureDbs,
  createQueryRecorder,
  createSeededLargeDb,
  createSqliteStub,
  explainQueryPlan,
  fixtureDb,
  measureEventLoopLag,
  measureHeapDelta,
  measureStressWorkload,
  type SeededLargeDbFixture,
} from '../src/index.ts';

const fixtures: SeededLargeDbFixture[] = [];

afterEach(() => {
  while (fixtures.length > 0) {
    fixtures.pop()?.cleanup();
  }
  closeAllFixtureDbs();
});

function createLight(seed: number | string = 20261229): SeededLargeDbFixture {
  const fx = createSeededLargeDb({ scale: 'light', seed });
  fixtures.push(fx);
  return fx;
}

describe('createSeededLargeDb 确定性造数工厂', () => {
  it('相同种子生成完全一致的库结构、行内容与元数据，不同种子产生差异', () => {
    const a = createLight(424242);
    const b = createLight(424242);
    const c = createLight(999999);

    assert.equal(a.meta.selfUid, b.meta.selfUid);
    assert.equal(a.meta.hotGroupCode, b.meta.hotGroupCode);
    assert.equal(a.meta.hotPeerUid, b.meta.hotPeerUid);
    assert.deepEqual(a.meta.counts, b.meta.counts);
    assert.notEqual(a.meta.selfUid, c.meta.selfUid);
    assert.notEqual(a.meta.hotPeerUid, c.meta.hotPeerUid);

    // 抽样校验消息表前 50 行完全一致（含 40800 / 40801 BLOB）
    const stmtA = fixtureDb(a.paths.msgDb).prepare(
      'SELECT "40001","40003","40020","40027","40050","40800","40801" FROM group_msg_table ORDER BY "40001" LIMIT 50',
    );
    stmtA.setReadBigInts(true);
    const stmtB = fixtureDb(b.paths.msgDb).prepare(
      'SELECT "40001","40003","40020","40027","40050","40800","40801" FROM group_msg_table ORDER BY "40001" LIMIT 50',
    );
    stmtB.setReadBigInts(true);
    assert.deepEqual(stmtA.all(), stmtB.all());
  });

  it('light 预设生成全部 5 个库、真实索引、WAL 边车并通过 SQLite 完整性校验', () => {
    const fx = createLight('light-smoke');
    for (const dbPath of Object.values(fx.paths)) {
      assert.equal(existsSync(dbPath), true, `缺少生成文件 ${dbPath}`);
      const check = fixtureDb(dbPath).prepare('PRAGMA integrity_check').get() as {
        integrity_check: string;
      };
      assert.equal(check.integrity_check, 'ok');
    }

    assert.equal(fx.meta.counts.c2cMessages, 1_500);
    assert.equal(fx.meta.counts.groupMessages, 3_000);
    assert.equal(fx.meta.counts.buddies, 24);
    assert.equal(fx.meta.counts.groups, 8);
    assert.ok(fx.meta.counts.groupFtsRows > 0);
    assert.ok(fx.meta.counts.buddyFtsRows > 0);
    assert.ok(fx.meta.generationMs < 5_000);
  });

  it('支持自定义规模覆盖与关闭可选 FTS/年度索引', () => {
    const fx = createSeededLargeDb({
      scale: 'light',
      seed: 1001,
      includeFts: false,
      includeAnnualReportIndexes: false,
      walMode: false,
      counts: { c2cMessages: 120, groupMessages: 240, buddies: 5, profiles: 15, groups: 3 },
    });
    fixtures.push(fx);

    assert.equal(existsSync(fx.paths.msgDb), true);
    assert.equal(existsSync(fx.paths.buddyFtsDb), false);
    assert.equal(existsSync(fx.paths.groupFtsDb), false);

    const indexes = fixtureDb(fx.paths.msgDb)
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'weq_annual_%'")
      .all();
    assert.equal(indexes.length, 0);
  });
});

describe('压力测试硬断言工具（EXPLAIN QUERY PLAN / 事件循环延迟 / 堆峰值）', () => {
  it('explainQueryPlan 识别索引命中、覆盖索引并拦截意外全表扫描', () => {
    const fx = createLight(7777);

    // 1. 群消息分页查询必须命中 (40027, 40003) 复合索引
    const pagePlan = explainQueryPlan(
      fx.paths.msgDb,
      'SELECT "40001","40003","40800" FROM group_msg_table WHERE "40027" = ? ORDER BY "40003" DESC LIMIT 50',
      [fx.meta.hotGroupCode],
    );
    assertQueryPlanIndexed(pagePlan, {
      expectedIndex: 'group_msg_table_idx40027_40003',
      label: 'group-pagination',
    });

    // 2. 年度报告方向计数必须命中覆盖索引 weq_annual_sendtime_src_group
    const annualPlan = explainQueryPlan(
      fx.paths.msgDb,
      'SELECT COUNT(*), SUM(CASE WHEN "40013" IN (1,2,4,5) THEN 1 ELSE 0 END) FROM group_msg_table WHERE "40050" >= ? AND "40050" < ?',
      [BigInt(fx.meta.yearWindow.startTime), BigInt(fx.meta.yearWindow.endTime)],
    );
    assertQueryPlanIndexed(annualPlan, {
      expectedIndex: 'weq_annual_sendtime_src_group',
      requireCoveringIndex: true,
      label: 'annual-covering',
    });

    // 3. 无索引列过滤触发全表扫描，assertQueryPlanIndexed 必须抛出明确错误
    const badPlan = explainQueryPlan(
      fx.paths.msgDb,
      'SELECT "40001" FROM group_msg_table WHERE "40020" = ?',
      [fx.meta.selfUid],
    );
    assert.ok(badPlan.fullTableScans.includes('group_msg_table'));
    assert.throws(
      () => assertQueryPlanIndexed(badPlan, { label: 'intentional-full-scan' }),
      /accidental full table scan on: group_msg_table/,
    );
  });

  it('createQueryRecorder 非侵入式录制业务 SQL 并跳过 sqlite_master/pragma', async () => {
    const fx = createLight(8888);
    const recorder = createQueryRecorder(createSqliteStub());
    await recorder.nt.executeSql(fx.paths.msgDb, 'SELECT name FROM pragma_table_info(?)', [
      'group_msg_table',
    ]);
    await recorder.nt.executeSql(
      fx.paths.msgDb,
      'SELECT "40001" FROM group_msg_table WHERE "40027" = ? ORDER BY "40003" DESC LIMIT 10',
      [fx.meta.hotGroupCode],
    );
    assert.equal(recorder.records.length, 2);
    assert.equal(recorder.dataQueries().length, 1);
    assert.match(recorder.dataQueries()[0]!.sql, /FROM group_msg_table/);
  });

  it('measureEventLoopLag 捕获同步主线程阻塞并可触发预算失败断言', async () => {
    const blocked = await measureEventLoopLag(
      async () => {
        const until = performance.now() + 45;
        while (performance.now() < until) {
          // intentional sync spin
        }
        await new Promise((r) => setTimeout(r, 15));
      },
      { resolutionMs: 5 },
    );
    assert.ok(
      blocked.eventLoopLag.maxMs >= 20,
      `预期捕获 >= 20ms 阻塞，实际 ${blocked.eventLoopLag.maxMs}ms`,
    );

    const smooth = await measureStressWorkload('smooth-async', async () => {
      for (let i = 0; i < 4; i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      return 42;
    });
    assert.equal(smooth.result, 42);
    assertStressBudgets(smooth, {
      maxDurationMs: 2_000,
      maxEventLoopLagMs: 150,
      maxHeapPeakDeltaMb: 64,
    });
    assert.throws(() => assertStressBudgets(smooth, { maxDurationMs: 1 }), /exceeded limits/);
  });

  it('measureHeapDelta 捕获内存峰值增量', async () => {
    const { result, heap } = await measureHeapDelta(
      async () => {
        // 分配约 12 MiB JS 堆对象并在采样周期内保持引用，验证峰值增量捕获
        const retained: Array<{ id: number; payload: string }> = [];
        for (let i = 0; i < 60_000; i++) {
          retained.push({ id: i, payload: `row-${i}-${i * 17}` });
        }
        await new Promise((r) => setTimeout(r, 15));
        return retained;
      },
      { gc: false, sampleIntervalMs: 3 },
    );
    assert.equal(result.length, 60_000);
    assert.ok(heap.peakDeltaMb >= 1, `预期堆增量 >= 1MB，实际 ${heap.peakDeltaMb}MB`);
  });
});
