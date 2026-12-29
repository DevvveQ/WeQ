/**
 * 独立大库压力测试套件（分诊 #37）。
 *
 * 通过 `@weq/testkit` 的确定性大库造数工厂生成大规模明文 SQLite 库，驱动真实 `@weq/db`
 * 查询与 `@weq/codec` 解码代码路径，并对每个核心热路径执行三项硬断言：
 *   1. 事件循环最大/p99 延迟（`monitorEventLoopDelay`）；
 *   2. 堆内存峰值增量与驻留增量（`--expose-gc` 精确采样）；
 *   3. `EXPLAIN QUERY PLAN` 索引覆盖（拦截意外全表扫描与丢失覆盖索引）。
 */

import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  BuddyDb,
  BuddyMsgFtsDb,
  C2cMsgDb,
  CategoryDb,
  GroupDetailDb,
  GroupMemberDb,
  GroupMsgDb,
  GroupMsgFtsDb,
  MsgSearchIndexDb,
  ProfileInfoDb,
  RecentContactDb,
  UidMappingDb,
} from '../packages/db/src/index.ts';
import {
  assertQueryPlanIndexed,
  assertStressBudgets,
  closeAllFixtureDbs,
  createQueryRecorder,
  createSeededLargeDb,
  createSqliteStub,
  explainQueryPlan,
  measureStressWorkload,
  type LargeDbScale,
  type QueryPlanAssertionOptions,
  type StressBudgets,
} from '../packages/testkit/src/index.ts';

interface CliConfig {
  scale: LargeDbScale;
  seed: string | number;
  jsonPath?: string;
  summaryPath?: string;
}

function parseCli(argv: readonly string[]): CliConfig {
  let scale: LargeDbScale = (process.env.WEQ_STRESS_SCALE as LargeDbScale | undefined) ?? 'large';
  let seed: string | number = process.env.WEQ_STRESS_SEED ?? 20261229;
  let jsonPath = process.env.WEQ_STRESS_REPORT || undefined;
  let summaryPath = process.env.WEQ_STRESS_STEP_SUMMARY || undefined;

  for (const arg of argv) {
    if (arg.startsWith('--scale=')) {
      const value = arg.slice('--scale='.length);
      if (value !== 'light' && value !== 'medium' && value !== 'large') {
        throw new Error(`无效 --scale 值：${value}（可选：light | medium | large）`);
      }
      scale = value;
    } else if (arg.startsWith('--seed=')) {
      const raw = arg.slice('--seed='.length);
      seed = /^\d+$/.test(raw) ? Number(raw) : raw;
    } else if (arg.startsWith('--json=')) {
      jsonPath = arg.slice('--json='.length);
    } else if (arg.startsWith('--summary=')) {
      summaryPath = arg.slice('--summary='.length);
    }
  }

  return { scale, seed, jsonPath, summaryPath };
}

interface ScenarioReport {
  name: string;
  durationMs: number;
  eventLoopLagP99Ms: number;
  eventLoopLagMaxMs: number;
  heapPeakDeltaMb: number;
  retainedHeapDeltaMb: number;
  sqlCount: number;
  verifiedPlans: number;
  detail: string;
}

function formatMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function renderMarkdownSummary(
  scale: LargeDbScale,
  seed: string | number,
  generationMs: number,
  totalMs: number,
  counts: Record<string, number>,
  fileSizesBytes: Record<string, number>,
  scenarios: readonly ScenarioReport[],
): string {
  const lines = [
    `## Large-DB Stress Test Summary (\`scale=${scale}\`, \`seed=${seed}\`)`,
    '',
    `- **Generation**: \`${generationMs.toFixed(1)} ms\` | **Total Suite**: \`${totalMs.toFixed(1)} ms\``,
    `- **Rows**: c2c=\`${counts.c2cMessages}\`, group=\`${counts.groupMessages}\`, profiles=\`${counts.profiles}\`, buddies=\`${counts.buddies}\`, groups=\`${counts.groups}\`, members=\`${counts.groupMembers}\`, fts=\`${(counts.buddyFtsRows ?? 0) + (counts.groupFtsRows ?? 0)}\``,
    `- **DB Sizes**: ${Object.entries(fileSizesBytes)
      .map(([name, bytes]) => `${name}=\`${formatMb(bytes)}\``)
      .join(', ')}`,
    '',
    '| Scenario | Duration (ms) | EL Lag p99 / max (ms) | Heap Peak Δ (MB) | Retained Δ (MB) | SQL / Plans | Detail |',
    '| --- | ---: | ---: | ---: | ---: | ---: | --- |',
    ...scenarios.map(
      (s) =>
        `| \`${s.name}\` | ${s.durationMs.toFixed(1)} | ${s.eventLoopLagP99Ms.toFixed(1)} / ${s.eventLoopLagMaxMs.toFixed(1)} | ${s.heapPeakDeltaMb.toFixed(2)} | ${s.retainedHeapDeltaMb.toFixed(2)} | ${s.sqlCount} / ${s.verifiedPlans} | ${s.detail} |`,
    ),
    '',
  ];
  return lines.join('\n');
}

async function main(): Promise<void> {
  const config = parseCli(process.argv.slice(2));
  const suiteStarted = performance.now();
  const isCi = Boolean(process.env.CI);
  // CI 共享虚拟机噪声较大，对耗时/事件循环预算适度放宽 1.5x，但索引覆盖与内存上限保持同样严格。
  const timeFactor = isCi ? 1.5 : 1.0;

  console.log(
    `[test:stress] 生成确定性测试库（scale=${config.scale}, seed=${config.seed}, gc=${typeof (globalThis as { gc?: unknown }).gc === 'function' ? 'on' : 'off'}）...`,
  );
  const fixture = createSeededLargeDb({
    scale: config.scale,
    seed: config.seed,
    includeFts: true,
    includeAnnualReportIndexes: true,
    walMode: true,
  });

  const scenarios: ScenarioReport[] = [];
  let searchIdx: MsgSearchIndexDb | undefined;

  try {
    const { paths, meta } = fixture;
    console.log(
      `[test:stress] 造数完成（${meta.generationMs} ms）：c2c=${meta.counts.c2cMessages}，group=${meta.counts.groupMessages}，profiles=${meta.counts.profiles}，members=${meta.counts.groupMembers}，sizes=${Object.entries(
        meta.fileSizesBytes,
      )
        .map(([k, v]) => `${k}:${formatMb(v)}`)
        .join(' ')}`,
    );

    const recorder = createQueryRecorder(createSqliteStub());
    const nt = recorder.nt;

    const groupMsgDb = new GroupMsgDb(nt, { dbPath: paths.msgDb });
    const c2cMsgDb = new C2cMsgDb(nt, { dbPath: paths.msgDb });
    const recentDb = new RecentContactDb(nt, { dbPath: paths.msgDb });
    const uidMapDb = new UidMappingDb(nt, { dbPath: paths.msgDb });
    const profileDb = new ProfileInfoDb(nt, { dbPath: paths.profileDb });
    const buddyDb = new BuddyDb(nt, { dbPath: paths.profileDb });
    const categoryDb = new CategoryDb(nt, { dbPath: paths.profileDb });
    const groupDetailDb = new GroupDetailDb(nt, { dbPath: paths.groupInfoDb });
    const groupMemberDb = new GroupMemberDb(nt, { dbPath: paths.groupInfoDb });
    const groupFtsDb = new GroupMsgFtsDb(nt, { dbPath: paths.groupFtsDb });
    const buddyFtsDb = new BuddyMsgFtsDb(nt, { dbPath: paths.buddyFtsDb });

    // 预热 schema pragma 探测缓存，确保后续场景精确测量真实业务查询性能与计划
    await groupMsgDb.listLatest(meta.hotGroupCode, 1);
    await c2cMsgDb.listLatest({ sortNo: meta.hotPeerSortNo }, 1);
    await profileDb.getProfile(meta.selfUid);
    await groupMemberDb.listMembersInGroup(BigInt(meta.hotGroupCode), 1, 0);
    await groupDetailDb.getDetail(BigInt(meta.hotGroupCode));

    async function runScenario<T>(
      name: string,
      budgets: StressBudgets,
      fn: () => Promise<T>,
      verify: (
        result: T,
        queries: ReturnType<typeof recorder.dataQueries>,
      ) => { verifiedPlans: number; detail: string },
    ): Promise<T> {
      recorder.clear();
      const scaledBudgets: StressBudgets = {
        ...budgets,
        ...(budgets.maxDurationMs !== undefined
          ? { maxDurationMs: Math.round(budgets.maxDurationMs * timeFactor) }
          : {}),
        ...(budgets.maxEventLoopLagMs !== undefined
          ? { maxEventLoopLagMs: Math.round(budgets.maxEventLoopLagMs * timeFactor) }
          : {}),
        ...(budgets.maxEventLoopP99Ms !== undefined
          ? { maxEventLoopP99Ms: Math.round(budgets.maxEventLoopP99Ms * timeFactor) }
          : {}),
      };
      const measured = await measureStressWorkload(name, fn, { resolutionMs: 10, gc: true });
      const queries = recorder.dataQueries();
      assertStressBudgets(measured, scaledBudgets);
      const { verifiedPlans, detail } = verify(measured.result, queries);
      const report: ScenarioReport = {
        name,
        durationMs: measured.durationMs,
        eventLoopLagP99Ms: measured.eventLoopLag.p99Ms,
        eventLoopLagMaxMs: measured.eventLoopLag.maxMs,
        heapPeakDeltaMb: measured.heap.peakDeltaMb,
        retainedHeapDeltaMb: measured.heap.retainedDeltaMb,
        sqlCount: queries.length,
        verifiedPlans,
        detail,
      };
      scenarios.push(report);
      console.log(
        `  ✓ ${name.padEnd(32)} ${String(report.durationMs.toFixed(1)).padStart(7)}ms | lag p99/max ${report.eventLoopLagP99Ms.toFixed(1)}/${report.eventLoopLagMaxMs.toFixed(1)}ms | heap +${report.heapPeakDeltaMb.toFixed(2)}MB (ret ${report.retainedHeapDeltaMb >= 0 ? '+' : ''}${report.retainedHeapDeltaMb.toFixed(2)}MB) | plans ${verifiedPlans} | ${detail}`,
      );
      return measured.result;
    }

    function verifyAllPlans(
      queries: ReturnType<typeof recorder.dataQueries>,
      matcher: (sql: string) => QueryPlanAssertionOptions | null,
    ): number {
      let verified = 0;
      for (const q of queries) {
        const opts = matcher(q.sql);
        if (!opts) continue;
        const plan = explainQueryPlan(q.dbPath, q.sql, q.params);
        assertQueryPlanIndexed(plan, opts);
        verified += 1;
      }
      return verified;
    }

    // -----------------------------------------------------------------------
    // 1. 群聊快速向上翻页滚动（20 页 × 50 条 = 1,000 条含 Protobuf 解码）
    // -----------------------------------------------------------------------
    await runScenario(
      'scroll-group-20-pages',
      {
        maxDurationMs: 1_500,
        maxEventLoopLagMs: 150,
        maxHeapPeakDeltaMb: 48,
        maxRetainedHeapDeltaMb: 20,
      },
      async () => {
        let totalDecoded = 0;
        let page = await groupMsgDb.listNewestHistory(meta.hotGroupCode, 50);
        totalDecoded += page.length;
        for (let p = 1; p < 10 && page.length > 0; p++) {
          await new Promise<void>((resolve) => setImmediate(resolve));
          const oldest = page.at(-1)!;
          page = await groupMsgDb.listNewestHistory(meta.hotGroupCode, 50, {
            msgSeq: oldest.msgSeq,
            sendTime: oldest.sendTime,
            msgId: oldest.msgId,
          });
          totalDecoded += page.length;
        }
        for (let p = 0; p < 10 && page.length > 0; p++) {
          await new Promise<void>((resolve) => setImmediate(resolve));
          const oldest = page.at(-1)!;
          page = await groupMsgDb.listBefore(meta.hotGroupCode, oldest.msgSeq, 50);
          totalDecoded += page.length;
        }
        return totalDecoded;
      },
      (totalDecoded, queries) => {
        assert.ok(totalDecoded >= 50, `预期至少解码 50 条群消息，实际 ${totalDecoded}`);
        assert.ok(queries.length >= 2);
        const verifiedPlans = verifyAllPlans(queries, (sql) =>
          sql.includes('FROM group_msg_table')
            ? {
                expectedIndex: 'group_msg_table_idx40027_40003',
                label: 'scroll-group',
              }
            : null,
        );
        assert.ok(verifiedPlans >= 2);
        return { verifiedPlans, detail: `decoded=${totalDecoded}` };
      },
    );

    // -----------------------------------------------------------------------
    // 2. 私聊快速向上翻页滚动 + 同序号键集游标（20 页 × 50 条）
    // -----------------------------------------------------------------------
    await runScenario(
      'scroll-c2c-20-pages',
      {
        maxDurationMs: 1_500,
        maxEventLoopLagMs: 150,
        maxHeapPeakDeltaMb: 48,
        maxRetainedHeapDeltaMb: 20,
      },
      async () => {
        const part = { sortNo: meta.hotPeerSortNo };
        let totalDecoded = 0;
        let page = await c2cMsgDb.listNewestHistory(part, 50);
        totalDecoded += page.length;
        const firstMsg = page[0];
        for (let p = 1; p < 10 && page.length > 0; p++) {
          await new Promise<void>((resolve) => setImmediate(resolve));
          const oldest = page.at(-1)!;
          page = await c2cMsgDb.listNewestHistory(part, 50, {
            msgSeq: oldest.msgSeq,
            sendTime: oldest.sendTime,
            msgId: oldest.msgId,
          });
          totalDecoded += page.length;
        }
        for (let p = 0; p < 10 && page.length > 0; p++) {
          await new Promise<void>((resolve) => setImmediate(resolve));
          const oldest = page.at(-1)!;
          page = await c2cMsgDb.listBefore(part, oldest.msgSeq, 50);
          totalDecoded += page.length;
        }
        // 验证三字段键集游标 `listHistory` 同样命中复合索引
        const maxSeq = firstMsg?.msgSeq ?? 1n;
        const historyPage = await c2cMsgDb.listHistory(part, {
          min: 1n,
          max: maxSeq,
          descending: true,
          limit: 50,
          cursor: firstMsg,
        });
        return { totalDecoded, historyCount: historyPage.length };
      },
      (res, queries) => {
        assert.ok(res.totalDecoded >= 50);
        assert.ok(res.historyCount > 0);
        const verifiedPlans = verifyAllPlans(queries, (sql) =>
          sql.includes('FROM c2c_msg_table')
            ? {
                expectedIndex: 'c2c_msg_table_idx40027_40003',
                label: 'scroll-c2c',
              }
            : null,
        );
        assert.ok(verifiedPlans >= 3);
        return { verifiedPlans, detail: `decoded=${res.totalDecoded}, hist=${res.historyCount}` };
      },
    );

    // -----------------------------------------------------------------------
    // 3. 会话列表加载 + 全库目录跳扫最大序号（group + c2c directoryMaxSeqs）
    // -----------------------------------------------------------------------
    await runScenario(
      'directory-recent-and-seqs',
      {
        maxDurationMs: 1_500,
        maxEventLoopLagMs: 150,
        maxHeapPeakDeltaMb: 40,
        maxRetainedHeapDeltaMb: 16,
      },
      async () => {
        const recent = await recentDb.getRecentContact(100, 0);
        const watermarks = await recentDb.listSeqWatermarks();
        const groupSeqs = await groupMsgDb.directoryMaxSeqs();
        const c2cSeqs = await c2cMsgDb.directoryMaxSeqs();
        return {
          recentCount: recent.length,
          watermarkCount: watermarks.length,
          groupCount: Object.keys(groupSeqs).length,
          c2cCount: Object.keys(c2cSeqs).length,
        };
      },
      (res, queries) => {
        assert.ok(res.recentCount > 0);
        assert.equal(res.groupCount, meta.counts.groups);
        assert.ok(res.c2cCount > 0);
        const verifiedPlans = verifyAllPlans(queries, (sql) => {
          if (
            sql.includes('FROM recent_contact_v3_table') &&
            sql.includes('ORDER BY "40050" DESC')
          ) {
            return {
              expectedIndex: 'recent_contact_v3_table_idx40050',
              forbidTempBTree: true,
              label: 'recent-contact-order',
            };
          }
          if (sql.includes('WITH RECURSIVE groups')) {
            return {
              expectedIndex: 'group_msg_table_idx40027_40003',
              allowScanTables: ['groups'],
              label: 'group-directory-skip-scan',
            };
          }
          if (sql.includes('WITH RECURSIVE peers')) {
            return {
              expectedIndex: 'c2c_msg_table_idx40027_40003',
              allowScanTables: ['peers'],
              label: 'c2c-directory-skip-scan',
            };
          }
          return null;
        });
        assert.ok(verifiedPlans >= 3);
        return {
          verifiedPlans,
          detail: `recent=${res.recentCount}, grpSeq=${res.groupCount}, c2cSeq=${res.c2cCount}`,
        };
      },
    );

    // -----------------------------------------------------------------------
    // 4. 年度报告：总览方向计数 + 星期×小时作息矩阵（全覆盖索引零回表）
    // -----------------------------------------------------------------------
    const { startTime, endTime } = meta.yearWindow;
    await runScenario(
      'annual-overview-and-schedule',
      {
        maxDurationMs: 2_000,
        maxEventLoopLagMs: 350,
        maxHeapPeakDeltaMb: 32,
        maxRetainedHeapDeltaMb: 12,
      },
      async () => {
        const [groupDir, c2cDir, groupGrid, c2cGrid] = await Promise.all([
          groupMsgDb.countByDirection({ startTime, endTime }),
          c2cMsgDb.countByDirection({ startTime, endTime }),
          groupMsgDb.sentWeekdayHourlyTallies({ startTime, endTime, senderUid: meta.selfUid }),
          c2cMsgDb.sentWeekdayHourlyTallies({ startTime, endTime }),
        ]);
        return { groupDir, c2cDir, groupGrid, c2cGrid };
      },
      (res, queries) => {
        assert.ok(res.groupDir.sent + res.groupDir.received > 0);
        assert.ok(res.c2cDir.sent + res.c2cDir.received > 0);
        const verifiedPlans = verifyAllPlans(queries, (sql) => {
          if (sql.includes('FROM group_msg_table') && sql.includes('"40011" = 1')) {
            return {
              expectedIndex: 'group_msg_table_idx40011_40012_40027',
              label: 'annual-group-sync-deduct',
            };
          }
          if (sql.includes('FROM group_msg_table')) {
            return {
              expectedIndex: 'weq_annual_sendtime_src_group',
              requireCoveringIndex: true,
              label: 'annual-group-covering',
            };
          }
          if (sql.includes('FROM c2c_msg_table')) {
            return {
              expectedIndex: 'weq_annual_sendtime_src_c2c',
              requireCoveringIndex: true,
              label: 'annual-c2c-covering',
            };
          }
          return null;
        });
        assert.ok(verifiedPlans >= 5);
        return {
          verifiedPlans,
          detail: `grp=${res.groupDir.sent}/${res.groupDir.received}, c2c=${res.c2cDir.sent}/${res.c2cDir.received}`,
        };
      },
    );

    // -----------------------------------------------------------------------
    // 5. 年度报告：主场全群排行 + 前 8 热群周度活跃曲线（去回表 + 缩窗索引）
    // -----------------------------------------------------------------------
    await runScenario(
      'annual-groups-rank-and-weekly',
      {
        maxDurationMs: 3_000,
        maxEventLoopLagMs: 500,
        maxHeapPeakDeltaMb: 48,
        maxRetainedHeapDeltaMb: 16,
      },
      async () => {
        const ranking = await groupMsgDb.countAllGroupsByDirection({
          startTime,
          endTime,
          senderUid: meta.selfUid,
          totalForTop: 8,
        });
        const topCodes = ranking
          .sort((a, b) => b.sent - a.sent)
          .slice(0, 8)
          .map((item) => item.groupCode);
        const weekly = await groupMsgDb.countWeeklyByGroups(topCodes, { startTime, endTime });
        return {
          rankingCount: ranking.length,
          topCount: topCodes.length,
          weeklyBuckets: weekly.length,
        };
      },
      (res, queries) => {
        assert.ok(res.rankingCount > 0);
        assert.ok(res.weeklyBuckets > 0);
        const verifiedPlans = verifyAllPlans(queries, (sql) => {
          if (!sql.includes('FROM group_msg_table')) return null;
          if (sql.includes('weq_annual_sendtime_src_group')) {
            return {
              expectedIndex: 'weq_annual_sendtime_src_group',
              label: 'annual-all-groups-covering',
            };
          }
          if (sql.includes('"40011" = 1')) {
            return {
              expectedIndex: /group_msg_table_idx40011_40012_40027|group_msg_table_idx40027_40003/,
              label: 'annual-weekly-sync-deduct',
            };
          }
          return {
            expectedIndex:
              /group_msg_table_idx40027_40003|group_msg_table_idx40027_40050|weq_annual_sendtime_src_group/,
            label: 'annual-group-indexed',
          };
        });
        assert.ok(verifiedPlans >= 4);
        return {
          verifiedPlans,
          detail: `groups=${res.rankingCount}, weeklyBuckets=${res.weeklyBuckets}`,
        };
      },
    );

    // -----------------------------------------------------------------------
    // 6. 年度报告：私聊开场统计（LAG 窗口函数下推）+ 好友逐日聚合 + 两阶段装扮统计
    // -----------------------------------------------------------------------
    await runScenario(
      'annual-openers-days-and-dress',
      {
        maxDurationMs: 3_500,
        maxEventLoopLagMs: 400,
        maxHeapPeakDeltaMb: 64,
        maxRetainedHeapDeltaMb: 24,
      },
      async () => {
        const openers = await c2cMsgDb.initiationTallies({ startTime, endTime });
        const peerDays = await c2cMsgDb.peerDayTallies({ startTime, endTime });
        const c2cDress = await c2cMsgDb.tallyDress({ startTime, endTime });
        const groupDress = await groupMsgDb.tallyDress({
          startTime,
          endTime,
          senderUid: meta.selfUid,
        });
        return {
          openerPeers: openers.length,
          peerDayBuckets: peerDays.length,
          c2cOutfits: Object.keys(c2cDress.outfits).length,
          groupOutfits: Object.keys(groupDress.outfits).length,
          c2cDecorated: c2cDress.decorated,
          groupDecorated: groupDress.decorated,
        };
      },
      (res, queries) => {
        assert.ok(res.openerPeers > 0);
        assert.ok(res.peerDayBuckets > 0);
        assert.ok(res.c2cOutfits > 0 && res.c2cDecorated > 0);
        assert.ok(res.groupOutfits > 0 && res.groupDecorated > 0);
        // 两阶段装扮统计 + openers + peerDays 合计 SQL 次数必须严格有界（防止退化回 N+1 扫表）
        assert.ok(queries.length <= 8, `SQL 次数过多（${queries.length}），疑似 N+1 回归`);
        const verifiedPlans = verifyAllPlans(queries, (sql) => {
          if (sql.includes('FROM group_msg_table')) {
            return {
              expectedIndex: 'weq_annual_sendtime_src_group',
              allowScanTables: ['r'],
              label: 'annual-group-dress',
            };
          }
          if (sql.includes('FROM c2c_msg_table') && sql.includes('LAG("40050")')) {
            return {
              expectedIndex: 'weq_annual_sendtime_src_c2c',
              label: 'annual-c2c-openers-lag',
            };
          }
          if (sql.includes('FROM c2c_msg_table') && sql.includes('ROW_NUMBER()')) {
            return {
              expectedIndex: 'weq_annual_sendtime_src_c2c',
              allowScanTables: ['r'],
              label: 'annual-c2c-dress-sample',
            };
          }
          return null;
        });
        assert.ok(verifiedPlans >= 4);
        return {
          verifiedPlans,
          detail: `openers=${res.openerPeers}, days=${res.peerDayBuckets}, outfits=${res.c2cOutfits}/${res.groupOutfits}`,
        };
      },
    );

    // -----------------------------------------------------------------------
    // 7. 搜索热路径：会话内分区索引检索（group_msg_fts / buddy_msg_fts）
    // -----------------------------------------------------------------------
    await runScenario(
      'search-fts-partition-indexed',
      {
        maxDurationMs: 1_500,
        maxEventLoopLagMs: 150,
        maxHeapPeakDeltaMb: 40,
        maxRetainedHeapDeltaMb: 16,
      },
      async () => {
        const groupHits = await groupFtsDb.searchInGroup(
          meta.hotGroupCode,
          meta.keywords.common,
          20,
        );
        const buddyHits = await buddyFtsDb.searchInConversation(
          { sortNo: meta.hotPeerSortNo },
          meta.keywords.common,
          20,
        );
        return { groupHits: groupHits.length, buddyHits: buddyHits.length };
      },
      (res, queries) => {
        assert.ok(res.groupHits > 0, '热群常见词检索应命中结果');
        assert.ok(res.buddyHits > 0, '热私聊常见词检索应命中结果');
        let groupPartitionIndexed = false;
        let buddyPartitionIndexed = false;
        const verifiedPlans = verifyAllPlans(queries, (sql) => {
          if (sql.includes('FROM group_msg_fts')) {
            const isFirstPage = sql.includes('page AS MATERIALIZED') && !sql.includes('rowid <');
            if (isFirstPage) groupPartitionIndexed = true;
            return {
              ...(isFirstPage ? { expectedIndex: /^group_msg_fts_idx40027_/ } : {}),
              label: 'group-fts-partition',
            };
          }
          if (sql.includes('FROM buddy_msg_fts')) {
            const isFirstPage = sql.includes('page AS MATERIALIZED') && !sql.includes('rowid <');
            if (isFirstPage) buddyPartitionIndexed = true;
            return {
              ...(isFirstPage ? { expectedIndex: /^buddy_msg_fts_idx40027_/ } : {}),
              label: 'buddy-fts-partition',
            };
          }
          return null;
        });
        assert.equal(groupPartitionIndexed, true, '群聊 FTS 检索应命中 40027 分区索引');
        assert.equal(buddyPartitionIndexed, true, '私聊 FTS 检索应命中 40027 分区索引');
        assert.ok(verifiedPlans >= 2);
        return { verifiedPlans, detail: `groupHits=${res.groupHits}, buddyHits=${res.buddyHits}` };
      },
    );

    // -----------------------------------------------------------------------
    // 8. 搜索加速索引：MsgSearchIndexDb trigram FTS5 全量构建 + 毫秒级检索
    // -----------------------------------------------------------------------
    const indexDbPath = path.join(fixture.rootDir, 'buddy_search_index.db');
    searchIdx = new MsgSearchIndexDb({
      nt,
      sourcePath: paths.buddyFtsDb,
      indexDbPath,
      key: 'stress-fixture-key',
      algo: { pageHmacAlgorithm: 'SHA1', kdfHmacAlgorithm: 'SHA512' },
      tableName: 'buddy_msg_fts',
    });

    await runScenario(
      'search-trigram-index-build',
      {
        maxDurationMs: 8_000,
        maxHeapPeakDeltaMb: 128,
        maxRetainedHeapDeltaMb: 40,
      },
      async () => {
        await searchIdx!.sync();
        assert.equal(searchIdx!.ready, true, `trigram 索引构建失败：${searchIdx!.lastError}`);
        return true;
      },
      () => ({ verifiedPlans: 0, detail: `indexed=${meta.counts.buddyFtsRows} rows` }),
    );

    await runScenario(
      'search-trigram-hot-queries',
      {
        maxDurationMs: 1_000,
        maxEventLoopLagMs: 120,
        maxHeapPeakDeltaMb: 32,
        maxRetainedHeapDeltaMb: 12,
      },
      async () => {
        const top = await searchIdx!.topPartitions(meta.keywords.common, 10);
        const commonPage = await searchIdx!.searchPartition(
          meta.hotPeerSortNo,
          meta.keywords.common,
          20,
        );
        const rarePage = await searchIdx!.searchPartition(
          meta.hotPeerSortNo,
          meta.keywords.rare,
          20,
        );
        const filePage = await searchIdx!.searchFiles(meta.keywords.file, 20);
        return {
          topPartitions: top.length,
          commonTotal: commonPage.total,
          rareTotal: rarePage.total,
          fileTotal: filePage.total,
        };
      },
      (res, queries) => {
        assert.ok(res.topPartitions > 0);
        assert.ok(res.commonTotal > 0);
        assert.equal(res.rareTotal, 1);
        assert.ok(res.fileTotal > 0);
        const verifiedPlans = verifyAllPlans(queries, (sql) =>
          sql.includes('weq_fts_idx')
            ? {
                // FTS5 虚表走 VIRTUAL TABLE INDEX，parseQueryPlanDetails 会将其识别为索引扫描而非全表扫描
                label: 'trigram-fts5-match',
              }
            : null,
        );
        assert.ok(verifiedPlans >= 4);
        return {
          verifiedPlans,
          detail: `top=${res.topPartitions}, common=${res.commonTotal}, rare=${res.rareTotal}, files=${res.fileTotal}`,
        };
      },
    );

    // -----------------------------------------------------------------------
    // 9. 资料、好友名册与大群成员热路径（零全表扫描）
    // -----------------------------------------------------------------------
    await runScenario(
      'profile-buddy-and-members',
      {
        maxDurationMs: 1_500,
        maxEventLoopLagMs: 150,
        maxHeapPeakDeltaMb: 48,
        maxRetainedHeapDeltaMb: 16,
      },
      async () => {
        const batchProfiles = await profileDb.profilesByUids(meta.sampleProfileUids);
        const byUin = await profileDb.getProfileByUin(meta.sampleProfileUin);
        const intimacy = await profileDb.listFriendsByIntimacy(100);
        const buddies = await buddyDb.listBuddies();
        const categories = await categoryDb.listCategories();
        const uidMappings = await uidMapDb.listAll();
        const hotMembers = await groupMemberDb.listMembersInGroup(
          BigInt(meta.hotGroupCode),
          200,
          0,
        );
        const hotDetail = await groupDetailDb.getDetail(BigInt(meta.hotGroupCode));
        return {
          batchProfiles: batchProfiles.length,
          hasByUin: Boolean(byUin),
          intimacyCount: intimacy.length,
          buddyCount: buddies.length,
          categoryCount: categories.length,
          mappingCount: uidMappings.length,
          memberCount: hotMembers.length,
          hasDetail: Boolean(hotDetail),
        };
      },
      (res, queries) => {
        assert.equal(res.batchProfiles, meta.sampleProfileUids.length);
        assert.equal(res.hasByUin, true);
        assert.ok(res.intimacyCount > 0);
        assert.equal(res.buddyCount, meta.counts.buddies);
        assert.equal(res.categoryCount, 5);
        assert.ok(res.mappingCount >= meta.counts.buddies);
        assert.ok(res.memberCount > 0);
        assert.equal(res.hasDetail, true);
        const verifiedPlans = verifyAllPlans(queries, (sql) => {
          if (sql.includes('FROM profile_info_v6') && sql.includes('"1002" = ?')) {
            return {
              expectedIndex: 'profile_info_v6_idx1002',
              label: 'profile-by-uin',
            };
          }
          if (sql.includes('FROM profile_info_v6') && sql.includes('"1000" IN')) {
            return {
              // PRIMARY KEY 自动索引
              label: 'profile-batch-by-uid',
            };
          }
          if (sql.includes('FROM group_member3')) {
            return {
              expectedIndex: 'idx_group_member3_group_uid',
              label: 'group-members-indexed',
            };
          }
          if (sql.includes('FROM group_detail_info_ver1')) {
            return {
              label: 'group-detail-pk',
            };
          }
          return null;
        });
        assert.ok(verifiedPlans >= 4);
        return {
          verifiedPlans,
          detail: `profiles=${res.batchProfiles}, buddies=${res.buddyCount}, members=${res.memberCount}`,
        };
      },
    );

    const totalMs = Math.round((performance.now() - suiteStarted) * 100) / 100;
    const summaryMd = renderMarkdownSummary(
      config.scale,
      config.seed,
      meta.generationMs,
      totalMs,
      meta.counts,
      meta.fileSizesBytes,
      scenarios,
    );

    console.log(
      `\n[test:stress] 全部 ${scenarios.length} 项压测场景与硬断言通过（总耗时 ${(totalMs / 1000).toFixed(2)}s）`,
    );

    if (config.jsonPath) {
      mkdirSync(path.dirname(config.jsonPath), { recursive: true });
      writeFileSync(
        config.jsonPath,
        JSON.stringify(
          {
            scale: config.scale,
            seed: config.seed,
            totalMs,
            generationMs: meta.generationMs,
            counts: meta.counts,
            fileSizesBytes: meta.fileSizesBytes,
            scenarios,
          },
          null,
          2,
        ),
        'utf8',
      );
    }
    if (config.summaryPath) {
      appendFileSync(config.summaryPath, `${summaryMd}\n`, 'utf8');
    }
  } finally {
    searchIdx?.dispose();
    fixture.cleanup();
    closeAllFixtureDbs();
  }
}

await main();
