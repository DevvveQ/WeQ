import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GroupMsgDb } from '../src/msg/group';
import { closeAllFixtureDbs, createSqliteStub, fixtureDb } from '@weq/testkit';

let dir: string;
let db: GroupMsgDb;
afterEach(() => {
  db?.close();
  closeAllFixtureDbs();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

/** 本地时间 → unix 秒（走真实 Date，避免测试自己实现时区偏移）。 */
function at(year: number, month: number, day: number): number {
  return Math.floor(new Date(year, month - 1, day, 12, 0, 0).getTime() / 1000);
}

describe('countWeeklyByGroups', () => {
  it('按群 + 周聚合，周序号以窗口起始日为 0', async () => {
    dir = mkdtempSync(join(tmpdir(), 'weq-group-weekly-'));
    const dbPath = join(dir, 'nt_msg.db');
    const sql = fixtureDb(dbPath);
    sql.exec(`CREATE TABLE group_msg_table ("40027" TEXT, "40050" INTEGER, "40020" TEXT);`);
    const insert = sql.prepare(`INSERT INTO group_msg_table VALUES (?, ?, ?)`);
    // 2026-01-01 是周四，所在周的周一是 2025-12-29。周序号按周一起点算，
    // 所以 Jan 4 仍是第 0 周、Jan 5 已进入第 1 周。窗口末端仍是半开区间。
    insert.run('10001', at(2026, 1, 1), 'u1');
    insert.run('10001', at(2026, 1, 4), 'u2');
    insert.run('10001', at(2026, 1, 5), 'u2');
    insert.run('10001', at(2026, 1, 8), 'u1');
    insert.run('10001', at(2026, 1, 14), 'u1');
    const end = at(2026, 12, 31);
    insert.run('10001', end - 1, 'u1');
    insert.run('10002', at(2026, 1, 8), 'u3');
    // 窗口外的行不应计入。
    insert.run('10001', at(2025, 12, 31), 'u1');
    insert.run('10001', end, 'u1');

    db = new GroupMsgDb(createSqliteStub(), { dbPath });
    const rows = await db.countWeeklyByGroups(['10001', '10002'], {
      startTime: at(2026, 1, 1),
      endTime: end,
    });
    expect(rows).toEqual(
      expect.arrayContaining([
        { groupCode: '10001', week: 0, count: 2 },
        { groupCode: '10001', week: 1, count: 2 },
        { groupCode: '10001', week: 2, count: 1 },
        { groupCode: '10001', week: 52, count: 1 },
        { groupCode: '10002', week: 1, count: 1 },
      ]),
    );
    expect(rows).toHaveLength(5);
  });

  it('没有群时直接返回空数组，不拼 SQL', async () => {
    dir = mkdtempSync(join(tmpdir(), 'weq-group-weekly-empty-'));
    db = new GroupMsgDb(createSqliteStub(), { dbPath: join(dir, 'nt_msg.db') });
    expect(await db.countWeeklyByGroups([], { startTime: 0, endTime: 0 })).toEqual([]);
  });

  it('全历史窗口没有下界时也能按真实消息周返回', async () => {
    dir = mkdtempSync(join(tmpdir(), 'weq-group-weekly-all-'));
    const dbPath = join(dir, 'nt_msg.db');
    const sql = fixtureDb(dbPath);
    sql.exec(`CREATE TABLE group_msg_table ("40027" TEXT, "40050" INTEGER, "40020" TEXT);`);
    sql.prepare(`INSERT INTO group_msg_table VALUES (?, ?, ?)`).run('10001', at(2026, 1, 5), 'u1');
    db = new GroupMsgDb(createSqliteStub(), { dbPath });
    const rows = await db.countWeeklyByGroups(['10001'], { startTime: 0, endTime: 0 });
    expect(rows).toEqual([{ groupCode: '10001', week: 0, count: 1 }]);
  });

  it('countWeeklyByGroups 与 countByGroupAndDirection 两段式扣除同步空壳且不回表读 40800', async () => {
    dir = mkdtempSync(join(tmpdir(), 'weq-group-weekly-sync-'));
    const dbPath = join(dir, 'nt_msg.db');
    const sql = fixtureDb(dbPath);
    sql.exec(`
      CREATE TABLE group_msg_table (
        "40011" INTEGER,
        "40012" INTEGER,
        "40013" INTEGER,
        "40020" TEXT,
        "40027" TEXT,
        "40033" INTEGER,
        "40050" INTEGER,
        "40800" BLOB
      );
      CREATE INDEX weq_annual_sendtime_src_group ON group_msg_table("40050", "40013");
    `);
    const body = Buffer.from([0x08, 0x01]);
    const insert = sql.prepare(
      `INSERT INTO group_msg_table ("40011","40012","40013","40020","40027","40033","40050","40800")
       VALUES (?,?,?,?,?,?,?,?)`,
    );
    const w0 = Date.parse('2026-01-01T12:00:00+08:00') / 1000;
    const w1 = Date.parse('2026-01-05T00:00:00+08:00') / 1000;
    const end = Date.parse('2027-01-01T00:00:00+08:00') / 1000;
    // 真实消息：10001 在第 0 周我发 1、收到 1；第 1 周收到 1
    insert.run(2, 1, 1, 'u_me', '10001', 10001, w0, body);
    insert.run(2, 1, 0, 'u_peer', '10001', 20002, w0 + 10, body);
    insert.run(2, 1, 0, 'u_peer', '10001', 20002, w1, body);
    // 同步占位空壳（1,1,NULL）：在两段式统计中均须被扣除
    insert.run(1, 1, 0, '10001', '10001', 0, w0 + 20, null);
    insert.run(1, 1, 0, '10001', '10001', 0, w1 + 20, null);
    // 10002 仅有一条同步空壳，扣除后不应残留在周序列中
    insert.run(1, 1, 0, '10002', '10002', 0, w0 + 30, null);

    const nt = createSqliteStub();
    const executed: string[] = [];
    const orig = nt.executeSql.bind(nt);
    nt.executeSql = async (p, q, params) => {
      executed.push(q);
      return orig(p, q, params);
    };
    db = new GroupMsgDb(nt, { dbPath });

    const dirRows = await db.countByGroupAndDirection(['10001', '10002'], {
      startTime: Date.parse('2026-01-01T00:00:00+08:00') / 1000,
      endTime: end,
      senderUid: 'u_me',
    });
    expect(dirRows).toEqual([
      { groupCode: '10001', sent: 1, total: 3 },
      { groupCode: '10002', sent: 0, total: 0 },
    ]);
    const dirMainSql = executed.find(
      (q) => q.includes('GROUP BY "40027"') && !q.includes('"40800"'),
    );
    expect(dirMainSql).toBeDefined();

    executed.length = 0;
    const weekly = await db.countWeeklyByGroups(['10001', '10002'], {
      startTime: Date.parse('2026-01-01T00:00:00+08:00') / 1000,
      endTime: end,
    });
    expect(weekly).toEqual([
      { groupCode: '10001', week: 0, count: 2 },
      { groupCode: '10001', week: 1, count: 1 },
    ]);
    const weeklyMainSqls = executed.filter(
      (q) => q.includes('GROUP BY week') && !q.includes('"40800"'),
    );
    expect(weeklyMainSqls).toHaveLength(2);
    for (const q of weeklyMainSqls) {
      expect(q).toContain('"40027" = ?');
      expect(q).not.toContain('julianday');
      expect(q).not.toContain('"40800"');
    }
  });
});
