import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { C2cMsgDb, GroupMsgDb } from '@weq/db';
import { closeAllFixtureDbs, createSqliteStub, fixtureDb } from '@weq/testkit';
import type { AccountSession } from '@weq/account';
import { AnnualReportService } from '../src/account/annual_report/engine';
import { createReportQueries } from '../src/account/annual_report/queries';
import { reportYearUnixRange } from '../src/account/annual_report/time';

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
        listAll: async () => [{ groupCode: 10001n, name: '现存主群', remark: '', memberCount: 88 }],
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
