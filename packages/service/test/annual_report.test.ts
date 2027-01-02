import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { C2cMsgDb, GroupMsgDb, QqDb } from '@weq/db';
import { closeAllFixtureDbs, createSqliteStub, fixtureDb } from '@weq/testkit';
import type { AccountSession } from '@weq/account';
import { AnnualReportService } from '../src/account/annual_report/engine';
import { createReportQueries } from '../src/account/annual_report/queries';
import { reportYearUnixRange } from '../src/account/annual_report/time';
import type { NtHelperBinding, SqlRow } from '@weq/native';
import {
  normalizeNumericUin,
  resolveContactDisplayName,
  resolveGroupDisplayName,
} from '../src/account/annual_report/pages/contact-name';
import { devicesPage } from '../src/account/annual_report/pages/devices/compute';
import {
  dressPage,
  isNoisyDressSample,
  selectDressSamples,
} from '../src/account/annual_report/pages/dress/compute';
import { friendsPage } from '../src/account/annual_report/pages/friends/compute';
import { personWithName } from '../src/account/annual_report/pages/interaction-shared';
import { computeMateOverlap } from '../src/account/annual_report/pages/mate/aggregate';
import { monthsPage } from '../src/account/annual_report/pages/months/compute';
import { openersPage } from '../src/account/annual_report/pages/openers/compute';
import { summarizeSparkTallies } from '../src/account/annual_report/pages/spark/aggregate';
import { sparkPage } from '../src/account/annual_report/pages/spark/compute';
import { mateHeadline, mateRankLabel } from '../src/account/annual_report/report-mate';
import { DEFAULT_REPORT_SCOPE, type ReportQueries } from '../src/account/annual_report/types';

describe('annual_report_engine_cache_queries', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    closeAllFixtureDbs();
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  describe('年度报告磁盘缓存与内存失效 (#5)', () => {
    it('已封存历史年份在 nt_msg.db-wal 持续变化期间仍稳定落盘并跨实例命中', async () => {
      const dir = makeTempDir('weq-report-disk-sealed-');
      const dbPath = join(dir, 'nt_msg.db');
      const walPath = `${dbPath}-wal`;
      const cacheDir = join(dir, 'cache');
      writeFileSync(dbPath, 'main-db');
      writeFileSync(walPath, 'wal-v1');

      let nowMs = Date.parse('2026-12-29T14:00:00+08:00');
      const c2cCount = vi.fn(async () => {
        // 模拟计算期间 QQ 收到新消息，实时改写 -wal。
        writeFileSync(walPath, `wal-during-compute-${Date.now()}-${Math.random()}`);
        return { sent: 120, received: 300 };
      });
      const groupCount = vi.fn(async () => ({ sent: 40, received: 500 }));
      const session = {
        context: { uin: '10001' },
        selfUid: 'u_self',
        msgDbPath: dbPath,
        c2cMsgs: { countByDirection: c2cCount },
        groupMsgs: { countByDirection: groupCount },
      } as unknown as AccountSession;

      const first = new AnnualReportService(session, {
        pageCacheDirectory: cacheDir,
        now: () => nowMs,
      });
      const r1 = await first.getPageData(2024, 'overview');
      expect(r1.status).toBe('ok');
      expect(c2cCount).toHaveBeenCalledTimes(1);
      expect(readdirSync(cacheDir).filter((f) => f.endsWith('.json'))).toHaveLength(1);
      first.dispose();

      // QQ 再次写入大量新消息改变 -wal 大小与时间，且过去 3 天后新建报告实例仍直接命中磁盘缓存。
      writeFileSync(walPath, 'wal-v3-lots-of-new-2026-messages'.repeat(100));
      nowMs += 3 * 24 * 60 * 60 * 1000;
      const second = new AnnualReportService(session, {
        pageCacheDirectory: cacheDir,
        now: () => nowMs,
      });
      const r2 = await second.getPageData(2024, 'overview');
      expect(r2).toEqual(r1);
      expect(c2cCount).toHaveBeenCalledTimes(1);
      second.dispose();
    });

    it('跨年前缓存的年份在新年零点封存后会刷新一次，随后永久命中磁盘缓存', async () => {
      const dir = makeTempDir('weq-report-disk-rollover-');
      const dbPath = join(dir, 'nt_msg.db');
      const walPath = `${dbPath}-wal`;
      const cacheDir = join(dir, 'cache');
      writeFileSync(dbPath, 'main-db');
      writeFileSync(walPath, 'wal-dec31');

      let nowMs = Date.parse('2025-12-31T23:55:00+08:00');
      let sent = 10;
      const c2cCount = vi.fn(async () => ({ sent, received: 20 }));
      const groupCount = vi.fn(async () => ({ sent: 5, received: 10 }));
      const session = {
        context: { uin: '10001' },
        selfUid: 'u_self',
        msgDbPath: dbPath,
        c2cMsgs: { countByDirection: c2cCount },
        groupMsgs: { countByDirection: groupCount },
      } as unknown as AccountSession;

      const pre = new AnnualReportService(session, {
        pageCacheDirectory: cacheDir,
        now: () => nowMs,
      });
      const rPre = await pre.getPageData(2025, 'overview');
      expect((rPre.data as { totalSent: number }).totalSent).toBe(15);
      pre.dispose();

      // 跨过 2026-01-01 零点后 2025 变为历史年份，必须刷新一次拿到跨年前最后 5 分钟的消息。
      nowMs = Date.parse('2026-01-01T00:05:00+08:00');
      sent = 12;
      writeFileSync(walPath, 'wal-jan01');
      const post = new AnnualReportService(session, {
        pageCacheDirectory: cacheDir,
        now: () => nowMs,
      });
      const rPost = await post.getPageData(2025, 'overview');
      expect((rPost.data as { totalSent: number }).totalSent).toBe(17);
      expect(c2cCount).toHaveBeenCalledTimes(2);
      post.dispose();

      // 之后即便 -wal 再次变化，已封存的 2025 也不再重算。
      writeFileSync(walPath, 'wal-jan02-updated');
      nowMs = Date.parse('2026-01-02T12:00:00+08:00');
      const third = new AnnualReportService(session, {
        pageCacheDirectory: cacheDir,
        now: () => nowMs,
      });
      const rThird = await third.getPageData(2025, 'overview');
      expect((rThird.data as { totalSent: number }).totalSent).toBe(17);
      expect(c2cCount).toHaveBeenCalledTimes(2);
      third.dispose();
    });

    it('当前年允许在 WAL 变动下正常落盘并在 TTL 内命中、过期后覆盖刷新不堆文件', async () => {
      const dir = makeTempDir('weq-report-disk-active-');
      const dbPath = join(dir, 'nt_msg.db');
      const walPath = `${dbPath}-wal`;
      const cacheDir = join(dir, 'cache');
      writeFileSync(dbPath, 'main-db');
      writeFileSync(walPath, 'wal-1');

      let nowMs = Date.parse('2026-12-29T14:00:00+08:00');
      let sent = 100;
      const c2cCount = vi.fn(async () => {
        writeFileSync(walPath, `wal-mutated-${sent}`);
        return { sent, received: 50 };
      });
      const groupCount = vi.fn(async () => ({ sent: 20, received: 80 }));
      const session = {
        context: { uin: '10001' },
        selfUid: 'u_self',
        msgDbPath: dbPath,
        c2cMsgs: { countByDirection: c2cCount },
        groupMsgs: { countByDirection: groupCount },
      } as unknown as AccountSession;

      const s1 = new AnnualReportService(session, {
        pageCacheDirectory: cacheDir,
        activeYearCacheTtlMs: 60_000,
        now: () => nowMs,
      });
      await s1.getPageData(2026, 'overview');
      expect(c2cCount).toHaveBeenCalledTimes(1);
      s1.dispose();

      // 30 秒内即使 WAL 变了仍命中磁盘缓存。
      nowMs += 30_000;
      writeFileSync(walPath, 'wal-new-msg-within-ttl');
      const s2 = new AnnualReportService(session, {
        pageCacheDirectory: cacheDir,
        activeYearCacheTtlMs: 60_000,
        now: () => nowMs,
      });
      await s2.getPageData(2026, 'overview');
      expect(c2cCount).toHaveBeenCalledTimes(1);
      s2.dispose();

      // 超过 TTL 且 WAL 变了：刷新并原地覆盖同一文件，不堆积历史副本。
      nowMs += 60_001;
      sent = 105;
      writeFileSync(walPath, 'wal-after-ttl-more-bytes');
      const s3 = new AnnualReportService(session, {
        pageCacheDirectory: cacheDir,
        activeYearCacheTtlMs: 60_000,
        now: () => nowMs,
      });
      const r3 = await s3.getPageData(2026, 'overview');
      expect((r3.data as { totalSent: number }).totalSent).toBe(125);
      expect(c2cCount).toHaveBeenCalledTimes(2);
      expect(readdirSync(cacheDir).filter((f) => f.endsWith('.json'))).toHaveLength(1);
      s3.dispose();
    });

    it('clearCache 同步清掉 liveDeviceCache，设备标注更新后立即可见', async () => {
      let label = '未识别版本';
      const summarizeLiveDevices = vi.fn(async () => ({
        total: 5,
        botCount: 0,
        officialCount: 0,
        platforms: [{ kind: 'windows' as const, label: 'Windows QQ', count: 5, share: 1 }],
        topBuilds: [
          {
            subAppId: '537999999',
            label,
            platformLabel: 'Windows QQ',
            count: 5,
            origin: 'override' as const,
          },
        ],
      }));
      const emptyCluster = { totals: { android: 0, ios: 0, desktop: 0, bot: 0 }, peers: [] };
      const session = {
        context: { uin: '10001' },
        selfUid: 'u_self',
        msgDbPath: '/synthetic/live-device-cache.db',
        c2cMsgs: { tallyClientClusters: async () => emptyCluster },
        groupMsgs: { tallyClientClusters: async () => emptyCluster },
      } as unknown as AccountSession;

      const report = new AnnualReportService(session, { summarizeLiveDevices });
      const before = await report.getPageData(2026, 'devices');
      expect(
        (before.data as { live: { topBuilds: Array<{ label: string }> } }).live.topBuilds[0]?.label,
      ).toBe('未识别版本');
      expect(summarizeLiveDevices).toHaveBeenCalledTimes(1);

      // 未 clearCache 时走 liveDeviceCache 记忆化；调用 clearCache 后必须重读最新标注。
      label = 'Windows QQ 自定义标注';
      report.clearCache();
      const after = await report.getPageData(2026, 'devices');
      expect(
        (after.data as { live: { topBuilds: Array<{ label: string }> } }).live.topBuilds[0]?.label,
      ).toBe('Windows QQ 自定义标注');
      expect(summarizeLiveDevices).toHaveBeenCalledTimes(2);
      report.dispose();
    });
  });

  describe('跨页总数口径对齐与快照边界一致性 (#8 & #1)', () => {
    it('group.countRows 保留已退/解散群消息并与 overview 的 40013 群发言总数一致', async () => {
      const dir = makeTempDir('weq-report-left-groups-');
      const dbPath = join(dir, 'nt_msg.db');
      const sql = fixtureDb(dbPath);
      sql.exec(`
      CREATE TABLE c2c_msg_table ("40013" INTEGER, "40050" INTEGER);
      CREATE TABLE group_msg_table (
        "40011" INTEGER,
        "40012" INTEGER,
        "40013" INTEGER,
        "40020" TEXT,
        "40027" TEXT,
        "40050" INTEGER,
        "40800" BLOB
      );
      CREATE INDEX weq_annual_sendtime_src_group ON group_msg_table("40050", "40013");
    `);
      const body = Buffer.from([0x08, 0x01]);
      const t2024 = Date.parse('2024-06-15T12:00:00+08:00') / 1000;
      const ins = sql.prepare(
        'INSERT INTO group_msg_table ("40011","40012","40013","40020","40027","40050","40800") VALUES (?,?,?,?,?,?,?)',
      );
      // 在群 10001：我发 2、收到 1
      ins.run(2, 1, 1, 'u_self', '10001', t2024, body);
      ins.run(2, 1, 2, 'u_self', '10001', t2024 + 10, body);
      ins.run(2, 1, 0, 'u_other', '10001', t2024 + 20, body);
      // 已退群 20002（不在 groupDetail 名册中）：我发 4、收到 3
      for (let i = 0; i < 4; i++) ins.run(2, 1, 1, 'u_self', '20002', t2024 + 30 + i, body);
      for (let i = 0; i < 3; i++) ins.run(2, 1, 0, 'u_other', '20002', t2024 + 40 + i, body);

      const nt = createSqliteStub();
      const c2cMsgs = new C2cMsgDb(nt, { dbPath });
      const groupMsgs = new GroupMsgDb(nt, { dbPath });
      const session = {
        context: { uin: '10001' },
        selfUid: 'u_self',
        msgDbPath: dbPath,
        c2cMsgs,
        groupMsgs,
        groupDetail: {
          // 仅含当前在群 10001，已退群 20002 缺失。
          detailsByGroupCodes: async (codes: bigint[]) =>
            codes.includes(10001n)
              ? [{ groupCode: 10001n, name: '现存主群', remark: '', memberCount: 88 }]
              : [],
          listAll: async () => [
            { groupCode: 10001n, name: '现存主群', remark: '', memberCount: 88 },
          ],
        },
      } as unknown as AccountSession;

      const q = createReportQueries(session);
      const { startSec, endSec } = reportYearUnixRange(2024);
      const [overview, rows] = await Promise.all([
        q.overview.countByDirection(startSec, endSec),
        q.group.countRows(startSec, endSec),
      ]);

      expect(overview.groupSent).toBe(6);
      expect(rows.reduce((sum, row) => sum + row.sentCount, 0)).toBe(overview.groupSent);
      expect(rows).toEqual([
        { groupCode: '20002', groupName: '20002', memberCount: 0, sentCount: 4, totalCount: 7 },
        { groupCode: '10001', groupName: '现存主群', memberCount: 88, sentCount: 2, totalCount: 3 },
      ]);
      c2cMsgs.close();
      groupMsgs.close();
    });

    it('同一报告会话冻结快照上界，期间新增消息不会造成跨页 +1 漂移', async () => {
      const dir = makeTempDir('weq-report-snapshot-');
      const dbPath = join(dir, 'nt_msg.db');
      const sql = fixtureDb(dbPath);
      sql.exec(`
      CREATE TABLE c2c_msg_table ("40013" INTEGER, "40050" INTEGER);
      CREATE TABLE group_msg_table (
        "40011" INTEGER,
        "40012" INTEGER,
        "40013" INTEGER,
        "40020" TEXT,
        "40027" TEXT,
        "40050" INTEGER,
        "40800" BLOB
      );
      CREATE INDEX weq_annual_sendtime_src_group ON group_msg_table("40050", "40013");
    `);
      const body = Buffer.from([0x08, 0x01]);
      const nowSec = Math.floor(Date.parse('2026-12-29T14:00:00+08:00') / 1000);
      const insGroup = sql.prepare(
        'INSERT INTO group_msg_table ("40011","40012","40013","40020","40027","40050","40800") VALUES (?,?,?,?,?,?,?)',
      );
      insGroup.run(2, 1, 1, 'u_self', '10001', nowSec - 10, body);
      insGroup.run(2, 1, 1, 'u_self', '10001', nowSec - 5, body);

      const nt = createSqliteStub();
      const c2cMsgs = new C2cMsgDb(nt, { dbPath });
      const groupMsgs = new GroupMsgDb(nt, { dbPath });
      const session = {
        context: { uin: '10001' },
        selfUid: 'u_self',
        msgDbPath: dbPath,
        c2cMsgs,
        groupMsgs,
        groupDetail: { detailsByGroupCodes: async () => [] },
      } as unknown as AccountSession;

      let clockMs = nowSec * 1000;
      const report = new AnnualReportService(session, { now: () => clockMs });
      const p1 = await report.getPageData(2026, 'overview');
      expect((p1.data as { totalSent: number }).totalSent).toBe(2);

      // 报告打开期间用户又发了 1 条新消息（nowSec + 3）。
      clockMs = (nowSec + 3) * 1000;
      insGroup.run(2, 1, 1, 'u_self', '10001', nowSec + 3, body);

      const p2 = await report.getPageData(2026, 'rhythm');
      expect((p2.data as { sentTotal: number }).sentTotal).toBe(2);

      // clearCache 后重置快照上界，刷新即可看到最新消息。
      report.clearCache();
      const p1Fresh = await report.getPageData(2026, 'overview');
      expect((p1Fresh.data as { totalSent: number }).totalSent).toBe(3);

      report.dispose();
      c2cMsgs.close();
      groupMsgs.close();
    });

    it('devices.clusterTally 在群聊线索超时时静默降级，不拖垮私聊端簇统计', async () => {
      const session = {
        context: { uin: '10001' },
        selfUid: 'u_self',
        c2cMsgs: {
          tallyClientClusters: async () => ({
            totals: { android: 10, ios: 5, desktop: 2, bot: 0 },
            peers: [{ peerUid: 'u_a', android: 10, ios: 0, desktop: 0, bot: 0 }],
          }),
        },
        groupMsgs: {
          tallyClientClusters: async () => {
            throw new Error('database_query_execution_timeout');
          },
        },
      } as unknown as AccountSession;

      const q = createReportQueries(session);
      const res = await q.devices.clusterTally(1000, 2000);
      expect(res.c2c.totals).toEqual({ android: 10, ios: 5, desktop: 2, bot: 0 });
      expect(res.group.totals).toEqual({ android: 0, ios: 0, desktop: 0, bot: 0 });
    });
  });
});

describe('annual_report_lifetime', () => {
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
    await expect(report.getPageData(2026, 'overview')).rejects.toMatchObject({
      name: 'AbortError',
    });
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

  it('demotePageData 按共享等待者计数降回后台，并支持同页 inFlight 复用与独立取消', async () => {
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
    const db = new QqDb(nt, { dbPath: '/synthetic/report-demote.db' });
    const counts = async (label: string) => {
      const rows = await db.query(label);
      return { sent: Number(rows[0]?.[0] ?? 0), received: Number(rows[0]?.[1] ?? 0) };
    };
    const session = {
      context: { uin: '10001' },
      selfUid: 'u_self',
      msgDbPath: '/synthetic/report-demote.db',
      c2cMsgs: { countByDirection: () => counts('overview-c2c') },
      groupMsgs: { countByDirection: () => counts('overview-group') },
    } as unknown as AccountSession;
    const report = new AnnualReportService(session);

    // 占满 bulk 槽位。
    const holding = withDatabaseWorkload('bulk', () => db.query('bulk-hold'));

    // 两个请求共用同一页 overview：前者后台、后者前台，复用同一次 inFlight 且不重复执行 SQL。
    const ctrlBg = new AbortController();
    const ctrlFg = new AbortController();
    const reqBg = report.getPageData(2025, 'overview', {
      signal: ctrlBg.signal,
      priority: 'background',
    });
    expect(started).toEqual(['bulk-hold']);
    const reqFg = report.getPageData(2025, 'overview', {
      signal: ctrlFg.signal,
      priority: 'foreground',
    });
    const [resBg, resFg] = await Promise.all([reqBg, reqFg]);
    expect(resBg.status).toBe('ok');
    expect(resFg).toEqual(resBg);
    expect(started.filter((sql) => sql === 'overview-c2c')).toHaveLength(1);
    expect(started.filter((sql) => sql === 'overview-group')).toHaveLength(1);

    // 2024 年：两个不同页共享同一个 countByDirection 窗口；仅当最后一个前台页降权后才降回后台。
    const ctrlA = new AbortController();
    const ctrlB = new AbortController();
    const pageA = report.getPageData(2024, 'overview', {
      signal: ctrlA.signal,
      priority: 'background',
    });
    const pageB = report.getPageData(2024, 'rhythm', {
      signal: ctrlB.signal,
      priority: 'background',
    });
    expect(report.promotePageData(ctrlA.signal)).toBe(true);
    expect(report.demotePageData(ctrlA.signal)).toBe(true);
    expect(report.demotePageData(new AbortController().signal)).toBe(false);

    releaseBulk();
    await holding;
    await Promise.all([pageA, pageB]);
    report.dispose();
  });

  it('mate 聚合跳过单群陌生人且产出准确生态位得分，spark 聚合与词频函数在无 Worker 时准确回退', async () => {
    const { computeMateOverlap } = await import(
      '../src/account/annual_report/pages/mate/aggregate'
    );
    const { summarizeSparkTallies } = await import(
      '../src/account/annual_report/pages/spark/aggregate'
    );
    const mate = computeMateOverlap({
      year: 2025,
      groups: [
        { groupCode: 'g1', groupName: '一号群', memberCount: 3 },
        { groupCode: 'g2', groupName: '二号群', memberCount: 3 },
      ],
      memberRows: [
        { groupCode: 'g1', uid: 'u_self', uin: '100', nick: '我', card: '' },
        { groupCode: 'g1', uid: 'u_mate', uin: '200', nick: '同路人', card: '' },
        { groupCode: 'g1', uid: 'u_once', uin: '300', nick: '路人甲', card: '' },
        { groupCode: 'g1', uid: 'u_bot', uin: '400', nick: '机器人', card: '' },
        { groupCode: 'g2', uid: 'u_self', uin: '100', nick: '我', card: '' },
        { groupCode: 'g2', uid: 'u_mate', uin: '200', nick: '同路人', card: '' },
        { groupCode: 'g2', uid: 'u_bot', uin: '400', nick: '机器人', card: '' },
        { groupCode: 'g2', uid: 'u_friend', uin: '500', nick: '老友', card: '' },
      ],
      buddies: [{ uid: 'u_friend', uin: '500' }],
      self: { uid: 'u_self', uin: '100' },
      botUids: ['u_bot'],
    });
    expect(mate.groupCount).toBe(2);
    expect(mate.personCount).toBe(2); // u_mate + u_once（排除自己、好友、机器人）
    expect(mate.top?.uid).toBe('u_mate');
    expect(mate.top?.sharedCount).toBe(2);
    expect(mate.more).toEqual([]);

    const spark = summarizeSparkTallies({
      year: 2025,
      rolling: null,
      tallies: [
        { peerUid: 'u_a', date: '2025-05-01', total: 4, mine: 2 },
        { peerUid: 'u_a', date: '2025-05-02', total: 6, mine: 3 },
        { peerUid: 'u_a', date: '2025-05-03', total: 2, mine: 2 }, // 单向不断自连但断双向火花
      ],
    });
    expect(spark.sentTotal).toBe(7);
    expect(spark.activeDays).toBe(3);
    expect(spark.longestSelfRun).toBe(3);
    expect(spark.spark).toEqual({ days: 2, peerUid: 'u_a' });
    expect(spark.bestRow?.date).toBe('2025-05-02');
  });
});

describe('annual_report_pages_accuracy', () => {
  const ctxBase = {
    scope: DEFAULT_REPORT_SCOPE,
    dataRevision: 'test',
  };

  describe('#1 devicesPage 群聊线索故障隔离', () => {
    it.each([
      [5, 0],
      [0, 3],
      [5, 3],
      [0, 0],
    ])(
      '实时设备为零时保留候选 %i 条和公众号 %i 条，均不进入设备分母或单独使页面可用',
      async (botCount, officialCount) => {
        let android = 4;
        const live = { total: 0, botCount, officialCount, platforms: [], topBuilds: [] };
        const q = {
          devices: {
            clusterTally: async () => ({
              c2c: { totals: { android, ios: 0, desktop: 0, bot: 0 }, peers: [] },
            }),
            liveSummary: async () => live,
          },
        } as unknown as ReportQueries;
        const ctx = { ...ctxBase, year: 2026, q };
        expect((await devicesPage.availability!(ctx)).available).toBe(true);
        const data = await devicesPage.compute({ ...ctx, signal: new AbortController().signal });
        expect(data.live).toEqual(botCount || officialCount ? live : null);
        expect(data.clusterTotal).toBe(4);
        expect(data.clusters[0]?.share).toBe(1);
        expect(data.botTotal).toBe(0);
        android = 0;
        expect((await devicesPage.availability!(ctx)).available).toBe(false);
      },
    );
    it('clusterTally 缺少 group 字段时私聊特征与实时设备照常产出', async () => {
      const q = {
        devices: {
          clusterTally: async () => ({
            c2c: {
              totals: { android: 12, ios: 8, desktop: 4, bot: 1 },
              peers: [{ peerUid: 'u_a', android: 12, ios: 0, desktop: 4, bot: 0 }],
            },
            group: undefined as never,
          }),
          liveSummary: async () => ({
            total: 5,
            botCount: 0,
            officialCount: 0,
            platforms: [{ kind: 'windows', label: 'Windows QQ', count: 5, share: 1 }],
            topBuilds: [],
          }),
        },
      } as unknown as ReportQueries;

      const avail = await devicesPage.availability!({ ...ctxBase, year: 2026, q });
      expect(avail.available).toBe(true);

      const data = await devicesPage.compute({
        ...ctxBase,
        year: 2026,
        q,
        signal: new AbortController().signal,
      });
      expect(data.c2cTotal).toBe(24);
      expect(data.clusterTotal).toBe(24);
      expect(data.groupTotal).toBe(0);
      expect(data.botTotal).toBe(1);
      expect(data.topKind).toBe('android');
      expect(data.live?.total).toBe(5);
    });

    it('拆分查询中群聊线索超时/失败时静默降级，不拖垮私聊与实时记录', async () => {
      const q = {
        devices: {
          c2cClusterTally: async () => ({
            totals: { android: 6, ios: 10, desktop: 2, bot: 0 },
            peers: [{ peerUid: 'u_a', android: 0, ios: 10, desktop: 0, bot: 0 }],
          }),
          groupClusterTally: async () => {
            throw new Error('database_query_execution_timeout');
          },
          clusterTally: async () => {
            throw new Error('should not be called when split queries exist');
          },
          liveSummary: async () => null,
        },
      } as unknown as ReportQueries;

      const avail = await devicesPage.availability!({ ...ctxBase, year: 2023, q });
      expect(avail.available).toBe(true);

      const data = await devicesPage.compute({
        ...ctxBase,
        year: 2023,
        q,
        signal: new AbortController().signal,
      });
      expect(data.topKind).toBe('ios');
      expect(data.c2cTotal).toBe(18);
      expect(data.groupTotal).toBe(0);
    });

    it('离线聚合超时但实时设备记录有数据时，优雅降级仅展示实时记录', async () => {
      const q = {
        devices: {
          clusterTally: async () => {
            throw new Error('database_query_execution_timeout');
          },
          liveSummary: async () => ({
            total: 9,
            botCount: 1,
            officialCount: 0,
            platforms: [{ kind: 'macos', label: 'macOS QQ', count: 9, share: 1 }],
            topBuilds: [],
          }),
        },
      } as unknown as ReportQueries;

      const avail = await devicesPage.availability!({ ...ctxBase, year: 2026, q });
      expect(avail.available).toBe(true);

      const data = await devicesPage.compute({
        ...ctxBase,
        year: 2026,
        q,
        signal: new AbortController().signal,
      });
      expect(data.clusterTotal).toBe(0);
      expect(data.topKind).toBeNull();
      expect(data.live?.total).toBe(9);
    });

    it('离线聚合超时且无实时设备数据时照常抛出错误，且不吞掉 AbortError', async () => {
      const q = {
        devices: {
          clusterTally: async () => {
            throw new Error('database_query_execution_timeout');
          },
          liveSummary: async () => null,
        },
      } as unknown as ReportQueries;

      await expect(
        devicesPage.compute({
          ...ctxBase,
          year: 2026,
          q,
          signal: new AbortController().signal,
        }),
      ).rejects.toThrow('database_query_execution_timeout');

      const abortController = new AbortController();
      abortController.abort(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      const qAbort = {
        devices: {
          clusterTally: async () => {
            throw Object.assign(new Error('aborted'), { name: 'AbortError' });
          },
          liveSummary: async () => ({
            total: 3,
            botCount: 0,
            officialCount: 0,
            platforms: [],
            topBuilds: [],
          }),
        },
      } as unknown as ReportQueries;

      await expect(
        devicesPage.compute({
          ...ctxBase,
          year: 2026,
          q: qAbort,
          signal: abortController.signal,
        }),
      ).rejects.toMatchObject({ name: 'AbortError' });
    });
  });

  describe('#6 spark/aggregate.ts 开口天数与连击口径', () => {
    it('mine === 0 的纯接收日不计入开口天数、不桥接最长连续发言且不写入绿墙', () => {
      const summary = summarizeSparkTallies({
        year: 2026,
        rolling: null,
        tallies: [
          { peerUid: 'u_a', date: '2026-05-01', total: 5, mine: 2 },
          { peerUid: 'u_a', date: '2026-05-02', total: 4, mine: 1 },
          // 连续 3 天只收不发（mine === 0）
          { peerUid: 'u_a', date: '2026-05-03', total: 8, mine: 0 },
          { peerUid: 'u_b', date: '2026-05-04', total: 3, mine: 0 },
          { peerUid: 'u_a', date: '2026-05-05', total: 6, mine: 0 },
          // 恢复发言 3 天
          { peerUid: 'u_a', date: '2026-05-06', total: 2, mine: 2 },
          { peerUid: 'u_b', date: '2026-05-07', total: 5, mine: 3 },
          { peerUid: 'u_a', date: '2026-05-08', total: 1, mine: 1 },
        ],
      });

      expect(summary.sentTotal).toBe(9);
      expect(summary.activeDays).toBe(5);
      expect(summary.longestSelfRun).toBe(3);
      expect(summary.wallDays.every((d) => d.count > 0)).toBe(true);
      expect(summary.wallDays.map((d) => d.day)).toEqual([1, 2, 6, 7, 8]);
    });

    it('rolling 窗口开启时去年补足段仅服务绿墙，不串入当年开口天数与连击', () => {
      const rolling = { fromYear: 2025, fromMonth: 6, toYear: 2026, toMonth: 5 };
      const summary = summarizeSparkTallies({
        year: 2026,
        rolling,
        tallies: [
          // 去年补足段连续 4 天发言，紧接今年 1 月 1 日
          { peerUid: 'u_a', date: '2025-12-28', total: 4, mine: 2 },
          { peerUid: 'u_a', date: '2025-12-29', total: 4, mine: 2 },
          { peerUid: 'u_a', date: '2025-12-30', total: 4, mine: 2 },
          { peerUid: 'u_a', date: '2025-12-31', total: 4, mine: 2 },
          // 去年纯接收日不应进绿墙
          { peerUid: 'u_b', date: '2025-12-20', total: 10, mine: 0 },
          // 今年仅 1/1、1/2 发过言，1/3 纯接收
          { peerUid: 'u_a', date: '2026-01-01', total: 5, mine: 3 },
          { peerUid: 'u_a', date: '2026-01-02', total: 5, mine: 1 },
          { peerUid: 'u_a', date: '2026-01-03', total: 5, mine: 0 },
        ],
      });

      expect(summary.sentTotal).toBe(4);
      expect(summary.activeDays).toBe(2);
      expect(summary.longestSelfRun).toBe(2);
      expect(summary.wallWindow).toEqual(rolling);
      expect(summary.wallYears).toEqual([2025, 2026]);
      expect(summary.wallYear).toBe(2026);
      expect(summary.wallDays.map((d) => `${d.year}-${d.month}-${d.day}`)).toEqual([
        '2025-12-28',
        '2025-12-29',
        '2025-12-30',
        '2025-12-31',
        '2026-1-1',
        '2026-1-2',
      ]);
    });

    it('历史以来（year = 0）同样不在 mine === 0 的白格处虚假续连', () => {
      const summary = summarizeSparkTallies({
        year: 0,
        rolling: null,
        tallies: [
          { peerUid: 'u_a', date: '2024-12-31', total: 3, mine: 1 },
          { peerUid: 'u_a', date: '2025-01-01', total: 9, mine: 0 },
          { peerUid: 'u_a', date: '2025-01-02', total: 4, mine: 2 },
        ],
      });
      expect(summary.activeDays).toBe(2);
      expect(summary.longestSelfRun).toBe(1);
    });
  });

  describe('#8 monthsPage 与 friendsPage 全年双向口径一致', () => {
    it('按全年判定双向好友后再按月汇总，总数、好友数与各月之和完全对齐', async () => {
      const tallies = [
        // 好友 A：1 月双向 20 条，2 月仅收到 5 条（单月单向、全年双向）
        { peerUid: 'u_a', date: '2025-01-10', total: 20, mine: 10 },
        { peerUid: 'u_a', date: '2025-02-15', total: 5, mine: 0 },
        // 好友 B：3 月我单向发 3 条，4 月对方单向回 4 条（每月皆单向、全年双向）
        { peerUid: 'u_b', date: '2025-03-31', total: 3, mine: 3 },
        { peerUid: 'u_b', date: '2025-04-01', total: 4, mine: 0 },
        // 推送/陌生人 C：全年只收不发（全年单向，不应入榜）
        { peerUid: 'u_c', date: '2025-01-12', total: 50, mine: 0 },
        { peerUid: 'u_c', date: '2025-02-12', total: 30, mine: 0 },
      ];

      const q = {
        c2c: {
          peerDayTallies: async () => tallies,
          peerProfiles: async () => [
            { uid: 'u_a', uin: '10001', nick: '小甲', remark: '' },
            { uid: 'u_b', uin: '10002', nick: '小乙', remark: '' },
          ],
        },
        meta: {
          botUids: async () => new Set<string>(),
          selfIdentity: async () => ({ uid: 'u_self', uin: '99999' }),
        },
      } as unknown as ReportQueries;

      const signal = new AbortController().signal;
      const [friends, months] = await Promise.all([
        friendsPage.compute({ ...ctxBase, year: 2025, q, signal }),
        monthsPage.compute({ ...ctxBase, year: 2025, q, signal }),
      ]);

      expect(friends.friendCount).toBe(2);
      expect(friends.totalMessages).toBe(32);
      expect(months.friendCount).toBe(friends.friendCount);
      expect(months.totalMessages).toBe(friends.totalMessages);

      const monthSum = months.months.reduce((sum, cell) => sum + cell.monthMessages, 0);
      expect(monthSum).toBe(friends.totalMessages);

      expect(months.months[0]?.monthMessages).toBe(20);
      expect(months.months[1]?.monthMessages).toBe(5);
      expect(months.months[1]?.top?.peerUid).toBe('u_a');
      expect(months.months[2]?.monthMessages).toBe(3);
      expect(months.months[2]?.top?.peerUid).toBe('u_b');
      expect(months.months[3]?.monthMessages).toBe(4);
      expect(months.months[3]?.top?.peerUid).toBe('u_b');
    });
  });

  describe('#9 统一联系人名称兜底（彻底消灭 QQ czIw）', () => {
    it('基础工具：仅对真实纯数字 QQ 取尾号，绝不截取 NT Base64 UID', () => {
      expect(normalizeNumericUin('123456789')).toBe('123456789');
      expect(normalizeNumericUin('0')).toBe('');
      expect(normalizeNumericUin('u_AbCdEfGhczIw')).toBe('');

      expect(
        resolveContactDisplayName({
          names: ['   ', ''],
          uin: 'u_AbCdEfGhczIw',
          role: 'friend',
        }),
      ).toBe('某位好友');
      expect(
        resolveContactDisplayName({
          names: [undefined],
          uin: '',
          role: 'group-member',
        }),
      ).toBe('某位群友');
      expect(
        resolveContactDisplayName({
          names: [''],
          uin: '123456789',
          role: 'friend',
        }),
      ).toBe('QQ 6789');
      expect(
        resolveContactDisplayName({
          names: ['  备注名  ', '昵称'],
          uin: '123456789',
          role: 'friend',
        }),
      ).toBe('备注名');

      expect(resolveGroupDisplayName('', '10086')).toBe('群 10086');
      expect(resolveGroupDisplayName('10086', '10086')).toBe('群 10086');
      expect(resolveGroupDisplayName('周末约饭群', '10086')).toBe('周末约饭群');
    });

    it('spark / friends / months / openers / mate / interaction-shared 均不产出 QQ czIw', async () => {
      const ntUid = 'u_AbCdEfGhczIw';
      const numericUinUid = 'u_RealUinPeer';
      const signal = new AbortController().signal;

      const q = {
        c2c: {
          peerDayTallies: async () => [
            { peerUid: ntUid, date: '2025-05-01', total: 20, mine: 10 },
            { peerUid: numericUinUid, date: '2025-05-02', total: 8, mine: 4 },
          ],
          initiationTallies: async () => [
            { peerUid: ntUid, total: 12, mine: 10, theirs: 2, myMessages: 20, theirMessages: 10 },
            {
              peerUid: numericUinUid,
              total: 12,
              mine: 2,
              theirs: 10,
              myMessages: 8,
              theirMessages: 20,
            },
          ],
          peerMessagesInWindow: async () => [],
          peerProfiles: async () => [
            // ntUid 缺失资料；numericUinUid 无昵称但有真实数字 QQ 号
            { uid: numericUinUid, uin: '987654321', nick: '', remark: '' },
          ],
        },
        group: {
          memberBriefs: async () => [],
        },
        meta: {
          botUids: async () => new Set<string>(),
          selfIdentity: async () => ({ uid: 'u_self', uin: '10000' }),
        },
      } as unknown as ReportQueries;

      const [spark, friends, months, openers] = await Promise.all([
        sparkPage.compute({ ...ctxBase, year: 2025, q, signal }),
        friendsPage.compute({ ...ctxBase, year: 2025, q, signal }),
        monthsPage.compute({ ...ctxBase, year: 2025, q, signal }),
        openersPage.compute({ ...ctxBase, year: 2025, q, signal }),
      ]);

      expect(spark.topDay?.peerName).toBe('某位好友');
      expect(spark.spark?.peerName).toBe('某位好友');
      expect(friends.messageTop[0]?.peerName).toBe('某位好友');
      expect(friends.messageTop[1]?.peerName).toBe('QQ 4321');
      expect(months.champion?.peerName).toBe('某位好友');
      expect(openers.mostMine?.peerName).toBe('某位好友');
      expect(openers.mostPeer?.peerName).toBe('QQ 4321');

      const mate = computeMateOverlap({
        year: 2025,
        groups: [
          { groupCode: '1001', groupName: '', memberCount: 3 },
          { groupCode: '1002', groupName: '测试二群', memberCount: 3 },
        ],
        memberRows: [
          { groupCode: '1001', uid: 'u_self', uin: '10000', nick: '我', card: '' },
          { groupCode: '1001', uid: ntUid, uin: '', nick: '', card: '' },
          { groupCode: '1002', uid: 'u_self', uin: '10000', nick: '我', card: '' },
          { groupCode: '1002', uid: ntUid, uin: '', nick: '', card: '' },
        ],
        buddies: [],
        self: { uid: 'u_self', uin: '10000' },
        botUids: [],
      });
      expect(mate.top?.name).toBe('某位群友');
      expect(mate.top?.groups.some((g) => g.groupName === '群 1001')).toBe(true);

      const interactionNoUin = await personWithName(
        q,
        { targetUid: ntUid, targetUin: '', groupCode: '1001', count: 5, displayName: '' },
        new Map([['1001', '测试群']]),
      );
      expect(interactionNoUin?.name).toBe('某位群友');

      const interactionWithUin = await personWithName(
        q,
        {
          targetUid: numericUinUid,
          targetUin: '987654321',
          groupCode: '1001',
          count: 5,
          displayName: '',
        },
        new Map([['1001', '测试群']]),
      );
      expect(interactionWithUin?.name).toBe('QQ 4321');
    });
  });

  describe('#10 openersPage 最低样本门槛与阶梯放宽', () => {
    it('默认应用 10 场样本门槛，防止 4/4 = 100% 低频联系人霸榜', async () => {
      const q = {
        c2c: {
          initiationTallies: async () => [
            // 低频 100%：4/4，不应占「你发起占比最高」
            {
              peerUid: 'u_low_mine',
              total: 4,
              mine: 4,
              theirs: 0,
              myMessages: 10,
              theirMessages: 2,
            },
            // 低频 100%：2/2，不应占「TA 发起占比最高」
            {
              peerUid: 'u_low_peer',
              total: 2,
              mine: 0,
              theirs: 2,
              myMessages: 2,
              theirMessages: 8,
            },
            // 低频 50%：2/4，不应胜过 49 场的均衡好友
            {
              peerUid: 'u_low_bal',
              total: 4,
              mine: 2,
              theirs: 2,
              myMessages: 10,
              theirMessages: 10,
            },
            // 高频候选（≥10 场）
            {
              peerUid: 'u_real_mine',
              total: 20,
              mine: 18,
              theirs: 2,
              myMessages: 60,
              theirMessages: 20,
            },
            {
              peerUid: 'u_real_peer',
              total: 15,
              mine: 2,
              theirs: 13,
              myMessages: 20,
              theirMessages: 55,
            },
            {
              peerUid: 'u_real_bal',
              total: 49,
              mine: 24,
              theirs: 25,
              myMessages: 120,
              theirMessages: 125,
            },
          ],
          peerProfiles: async () => [
            { uid: 'u_real_mine', uin: '1001', nick: '常找的人', remark: '' },
            { uid: 'u_real_peer', uin: '1002', nick: '常找我的人', remark: '' },
            { uid: 'u_real_bal', uin: '1003', nick: '势均力敌', remark: '' },
          ],
        },
        meta: {
          botUids: async () => new Set<string>(),
          selfIdentity: async () => ({ uid: 'u_self', uin: '9999' }),
        },
      } as unknown as ReportQueries;

      const data = await openersPage.compute({
        ...ctxBase,
        year: 2026,
        q,
        signal: new AbortController().signal,
      });

      expect(data.mostMine?.peerUid).toBe('u_real_mine');
      expect(data.mostPeer?.peerUid).toBe('u_real_peer');
      expect(data.balanced?.peerUid).toBe('u_real_bal');
    });

    it('所有联系人均不足 10 场时自动阶梯放宽，避免出现空卡', async () => {
      const q = {
        c2c: {
          initiationTallies: async () => [
            { peerUid: 'u_tiny', total: 2, mine: 2, theirs: 0, myMessages: 4, theirMessages: 1 },
            {
              peerUid: 'u_mid_mine',
              total: 6,
              mine: 5,
              theirs: 1,
              myMessages: 15,
              theirMessages: 5,
            },
            {
              peerUid: 'u_mid_peer',
              total: 5,
              mine: 1,
              theirs: 4,
              myMessages: 5,
              theirMessages: 14,
            },
            { peerUid: 'u_mid_bal', total: 4, mine: 2, theirs: 2, myMessages: 8, theirMessages: 8 },
          ],
          peerProfiles: async () => [
            { uid: 'u_mid_mine', uin: '2001', nick: '阶梯甲', remark: '' },
            { uid: 'u_mid_peer', uin: '2002', nick: '阶梯乙', remark: '' },
            { uid: 'u_mid_bal', uin: '2003', nick: '阶梯丙', remark: '' },
          ],
        },
        meta: {
          botUids: async () => new Set<string>(),
          selfIdentity: async () => ({ uid: 'u_self', uin: '9999' }),
        },
      } as unknown as ReportQueries;

      const data = await openersPage.compute({
        ...ctxBase,
        year: 2023,
        q,
        signal: new AbortController().signal,
      });

      // 阶梯落到 5 场，仍优先选 5/6 而非 2/2
      expect(data.mostMine?.peerUid).toBe('u_mid_mine');
      expect(data.mostPeer?.peerUid).toBe('u_mid_peer');
      expect(data.balanced?.peerUid).toBe('u_mid_bal');
    });
  });

  describe('#11 dressPage 示例气泡过滤噪声文本', () => {
    it('准确识别纯数字、长数字 ID、URL、路径、代码与纯符号噪声', () => {
      expect(isNoisyDressSample('7516482138209213223')).toBe(true);
      expect(isNoisyDressSample('订单号 7516482138209213223')).toBe(true);
      expect(isNoisyDressSample('123456')).toBe(true);
      expect(isNoisyDressSample('https://github.com/DevvveQ/WeQ')).toBe(true);
      expect(isNoisyDressSample('www.example.com/path')).toBe(true);
      expect(isNoisyDressSample('/Users/foo/bar/test.ts')).toBe(true);
      expect(isNoisyDressSample('{"code":0,"msg":"ok"}')).toBe(true);
      expect(isNoisyDressSample('const fn = (a) => a === 1')).toBe(true);
      expect(isNoisyDressSample('550e8400-e29b-41d4-a716-446655440000')).toBe(true);
      expect(isNoisyDressSample('---===+++')).toBe(true);
      expect(isNoisyDressSample('@小明')).toBe(true);

      expect(isNoisyDressSample('今天晚饭去吃火锅吗')).toBe(false);
      expect(isNoisyDressSample('好吧...')).toBe(false);
      expect(isNoisyDressSample('Happy New Year 2026!')).toBe(false);
    });

    it('过滤噪声并优先保留长度适中的自然聊天句子；全噪声时温和回退并控长', () => {
      expect(
        selectDressSamples([
          '7516482138209213223',
          'https://example.com/very/long/url',
          '今天晚饭去吃火锅吗',
          '这是一句非常非常非常长长长长长长长长长长长长长长长长长长的话…',
        ]),
      ).toEqual(['今天晚饭去吃火锅吗']);

      // 全部都是较长自然句时，在标点处优雅裁短
      const trimmed = selectDressSamples([
        '今天下午去公园散步了，顺便买了一杯很好喝的冰美式，晚风也很舒服',
      ]);
      expect(trimmed).toHaveLength(1);
      expect(trimmed[0]!.length).toBeLessThanOrEqual(24);
      expect(trimmed[0]).toContain('今天下午去公园散步了');

      // 全部都是噪声时温和回退一条，优先避开长 URL 且限制长度
      const fallback = selectDressSamples([
        'https://example.com/very/long/url/with/query?foo=bar&baz=123',
        '7516482138209213223',
      ]);
      expect(fallback).toHaveLength(1);
      expect(fallback[0]).toBe('7516482138209213223');
      expect(fallback[0]!.length).toBeLessThanOrEqual(20);
    });

    it('dressPage.compute 端到端产出干净气泡示例', async () => {
      const q = {
        dress: {
          tally: async () => ({
            bubble: { 101: 50 },
            font: { 202: 50 },
            widget: { 303: 50 },
            decorated: 50,
            outfits: {
              '101:202:303': {
                bubbleId: 101,
                fontId: 202,
                widgetId: 303,
                count: 50,
                samples: [
                  '7516482138209213223',
                  'https://example.com/foo/bar',
                  '周末一起去看电影吧！',
                ],
                firstTime: 1700000000,
                lastTime: 1700003600,
              },
            },
          }),
          names: () => ({}),
        },
        overview: {
          countByDirection: async () => ({
            c2cSent: 40,
            c2cReceived: 30,
            groupSent: 20,
            groupReceived: 100,
          }),
        },
      } as unknown as ReportQueries;

      const data = await dressPage.compute({
        ...ctxBase,
        year: 2026,
        q,
        signal: new AbortController().signal,
      });
      expect(data.outfits[0]?.samples).toEqual(['周末一起去看电影吧！']);
    });
  });

  describe('#17 report-mate.ts 中文序数格式', () => {
    it('中文序数不夹杂多余空格', () => {
      expect(mateRankLabel(0)).toBe('榜首');
      expect(mateRankLabel(1)).toBe('第二位');
      expect(mateRankLabel(2)).toBe('第三位');
      expect(mateRankLabel(4)).toBe('第五位');
      expect(mateRankLabel(8)).toBe('第九位');
      expect(mateHeadline({ name: '阿明' }, 1)).toBe('阿明，第二位的同路人');
      expect(mateHeadline({ name: '阿明' }, 0)).toBe('阿明，和你圈子重叠最深的人');
    });
  });
});
