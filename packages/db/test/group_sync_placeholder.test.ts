import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { closeAllFixtureDbs, createSqliteStub, fixtureDb } from '@weq/testkit';
import { CalendarMetadataDb, GroupMsgDb } from '../src';

describe('群聊 total_seq 同步水位占位与 40027=0 脏分区过滤', () => {
  let root = '';

  afterEach(() => {
    closeAllFixtureDbs();
    if (root) {
      rmSync(root, { recursive: true, force: true });
      root = '';
    }
  });

  function createFixture() {
    root = mkdtempSync(join(tmpdir(), 'weq-sync-placeholder-'));
    const dbPath = join(root, 'nt_msg.db');
    const sql = fixtureDb(dbPath);
    sql.exec(`CREATE TABLE group_msg_table (
      "40001" INTEGER PRIMARY KEY,
      "40002" INTEGER,
      "40003" INTEGER,
      "40008" INTEGER,
      "40009" INTEGER,
      "40011" INTEGER,
      "40012" INTEGER,
      "40020" TEXT,
      "40021" TEXT,
      "40027" TEXT,
      "40033" INTEGER,
      "40040" INTEGER,
      "40041" INTEGER,
      "40050" INTEGER,
      "40062" BLOB,
      "40800" BLOB,
      "40801" BLOB,
      "40900" BLOB
    );
    CREATE INDEX group_seq_idx ON group_msg_table("40027", "40003");
    CREATE INDEX group_time_idx ON group_msg_table("40050", "40040");`);

    const realBody = Buffer.from([0x0a, 0x02, 0x08, 0x01]);
    const insert = sql.prepare(
      `INSERT INTO group_msg_table (
        "40001","40002","40003","40008","40009","40011","40012","40020","40021",
        "40027","40033","40040","40041","40050","40800","40900"
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    );
    // 1. 正常群聊天消息
    insert.run(
      101,
      1001,
      10,
      100,
      1,
      2,
      1,
      'u_alice',
      '88888',
      '88888',
      10001,
      0,
      2,
      1700000100,
      realBody,
      null,
    );
    // 2. 真实已删除消息（保留 40800 正文）
    insert.run(
      102,
      1002,
      11,
      101,
      1,
      1,
      1,
      'u_bob',
      '88888',
      '88888',
      10002,
      0,
      2,
      1700000200,
      realBody,
      null,
    );
    // 3. total_seq 同步水位占位空壳（与真实消息共用 seq=10）
    insert.run(
      103,
      1700000250123456789n,
      10,
      102,
      1,
      1,
      1,
      '88888',
      '88888',
      '88888',
      0,
      0,
      2,
      1700000250,
      null,
      null,
    );
    // 4. 仅由同步空壳占据的 seq=12（不得掩盖缺口）
    insert.run(
      104,
      1700000260000000000n,
      12,
      103,
      1,
      1,
      1,
      '88888',
      '88888',
      '88888',
      0,
      0,
      2,
      1700000260,
      null,
      null,
    );
    // 5. QQ 缺陷写入的 40027='0' 脏分区记录
    insert.run(105, 999999, 1, 104, 1, 1, 1, '88888', '0', '0', 0, 0, 2, 1600000000, null, null);

    const nt = createSqliteStub();
    const db = new GroupMsgDb(nt, { dbPath });
    const cal = new CalendarMetadataDb(
      (db as unknown as { qq: ConstructorParameters<typeof CalendarMetadataDb>[0] }).qq,
      'group_msg_table',
    );
    return { db, cal };
  }

  it('已删除消息查询排除 total_seq 同步空壳，仅保留真实有正文记录', async () => {
    const { db } = createFixture();
    const deleted = await db.listDeletedByConv('88888');
    expect(deleted.map((m) => m.msgId)).toEqual([102n]);
    const refs = await db.listDeletedRefs('88888', 50);
    expect(refs.map((r) => r.msgId)).toEqual(['102']);
    db.close();
  });

  it('默认分页、缺口扫描、日历和统计过滤同步空壳；显式开启时可读取并标记 syncPlaceholder', async () => {
    const { db, cal } = createFixture();
    const defaultLatest = await db.listLatest('88888', 50);
    expect(defaultLatest.map((m) => m.msgId)).toEqual([102n, 101n]);

    const withPlaceholders = await db.listLatest('88888', 50, true);
    expect(
      withPlaceholders.map((m) => [m.msgId, Boolean(m.syncPlaceholder), m.offlineDeviceCluster]),
    ).toEqual([
      [104n, true, undefined],
      [102n, false, undefined],
      [103n, true, undefined],
      [101n, false, undefined],
    ]);

    const seqs = await db.listSeqDesc('88888');
    expect(seqs.seqs).toEqual([11n, 10n]);

    const days = await db.calendar('88888');
    expect(days.reduce((sum, d) => sum + d.count, 0)).toBe(2);

    const calCount = await cal.count(['88888'], 1699999000, 1700001000, []);
    expect(calCount).toBe(2);

    const calPage = await cal.page(1599999000, 1700001000, undefined, 50);
    expect(calPage.items.map((item) => item.conv)).toEqual(['88888', '88888']);
    db.close();
  });

  it('跨群查询与统计统一排除 40027=0 脏分区和同步空壳', async () => {
    const { db } = createFixture();
    expect(await db.oldestSendTime()).toBe(1700000100n);
    const recent = await db.listRecent(50);
    expect(recent.map((m) => m.msgId)).toEqual([102n, 101n]);
    const lastTimes = await db.lastSendTimes();
    expect([...lastTimes.keys()]).toEqual(['88888']);
    expect(lastTimes.get('88888')).toBe(1700000200);
    const dir = await db.countByDirection();
    expect(dir).toEqual({ sent: 0, received: 2 });
    const digest = await db.dailyDigestStats(1700000000, 1700001000);
    expect(digest.groups).toEqual([
      { groupCode: '88888', total: 2, myCount: 0, lastSec: 1700000200 },
    ]);
    db.close();
  });
});
