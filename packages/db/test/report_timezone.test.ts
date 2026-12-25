import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { C2cMsgDb, GroupMsgDb } from '@weq/db';
import { closeAllFixtureDbs, createSqliteStub, fixtureDb } from '@weq/testkit';

let dir = '';
afterEach(() => {
  closeAllFixtureDbs();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

it('年度候选、私聊日桶和两类作息按北京时间读取真实发送时间', async () => {
  dir = mkdtempSync(join(tmpdir(), 'weq-report-time-'));
  const path = join(dir, 'nt_msg.db');
  const sql = fixtureDb(path);
  const boundary = Date.parse('2026-01-01T00:00:00+08:00') / 1000;
  for (const table of ['c2c_msg_table', 'group_msg_table']) {
    sql.exec(
      `CREATE TABLE ${table} ("40020" TEXT,"40021" TEXT,"40033" INTEGER,"40040" INTEGER,"40050" INTEGER,"40058" INTEGER)`,
    );
    const add = sql.prepare(`INSERT INTO ${table} VALUES ('u_self','u_peer',10001,1,?,?)`);
    // 日字段缺失或滞后也不能让真实消息年份从工具中消失。
    add.run(boundary - 1, 0);
    add.run(boundary, boundary - 86400);
    add.run(boundary + 86400, null);
    add.run(0, boundary);
  }
  const c2c = new C2cMsgDb(createSqliteStub(), { dbPath: path });
  const group = new GroupMsgDb(createSqliteStub(), { dbPath: path });
  expect((await c2c.yearsWithMessages()).sort()).toEqual([2025, 2026]);
  expect((await group.yearsWithMessages()).sort()).toEqual([2025, 2026]);
  expect((await c2c.peerDayTallies()).sort((a, b) => a.date.localeCompare(b.date))).toEqual([
    { peerUid: 'u_peer', date: '2025-12-31', total: 1, mine: 1 },
    { peerUid: 'u_peer', date: '2026-01-01', total: 1, mine: 1 },
    { peerUid: 'u_peer', date: '2026-01-02', total: 1, mine: 1 },
  ]);
  const expected = Array.from({ length: 7 }, () => Array<number>(24).fill(0));
  expected[3]![23] = 1;
  expected[4]![0] = 1;
  expected[5]![0] = 1;
  expect(await c2c.sentWeekdayHourlyTallies()).toEqual(expected);
  expect(await group.sentWeekdayHourlyTallies({ senderUid: 'u_self' })).toEqual(expected);
  expect(await c2c.countByDirection({ startTime: boundary, endTime: boundary + 86400 })).toEqual({
    sent: 1,
    received: 0,
  });
  const filtered = await group.sentWeekdayHourlyTallies({
    selfUin: 10001n,
    startTime: boundary,
    endTime: boundary + 86400,
  });
  expect(filtered.flat().reduce((a, b) => a + b, 0)).toBe(1);
  expect(filtered[4]![0]).toBe(1);
});

it('私聊方向统计优先按 40013 归类，避免漏计 40040=0 的他端补拉行或误计收到通话', async () => {
  dir = mkdtempSync(join(tmpdir(), 'weq-report-sendtype-'));
  const path = join(dir, 'nt_msg.db');
  const sql = fixtureDb(path);
  const ts = Date.parse('2026-06-01T12:00:00+08:00') / 1000;
  sql.exec(
    `CREATE TABLE c2c_msg_table (
      "40001" INTEGER,"40003" INTEGER,"40010" INTEGER,"40013" INTEGER,
      "40020" TEXT,"40021" TEXT,"40027" INTEGER,"40040" INTEGER,"40050" INTEGER,"40800" BLOB
    )`,
  );
  const add = sql.prepare(`INSERT INTO c2c_msg_table VALUES (?,?,?,?,?,?,?,?,?,?)`);
  const body = Buffer.from([0x08, 0x01]);
  // 收到通话：40013=0 但 40040=1，不应计为发出。
  add.run(1, 1, 1, 0, 'u_peer', 'u_peer', 1, 1, ts, body);
  // 收到但发送者与对端不同（旧 40020!=40021 判据会误算成我发）。
  add.run(2, 2, 1, 0, 'u_other', 'u_peer', 1, 0, ts + 10, body);
  // 本机发出。
  add.run(3, 3, 1, 1, 'u_self', 'u_peer', 1, 1, ts + 20, body);
  // 他端漫游补拉：40013=2 且 40040=0，必须计为我发。
  add.run(4, 4, 1, 2, 'u_self', 'u_peer', 1, 0, ts + 30, body);
  // 本地灰条。
  add.run(5, 5, 1, 3, '', 'u_peer', 1, 0, ts + 40, body);
  // 本人转发与合并转发。
  add.run(6, 6, 1, 4, 'u_self', 'u_peer', 1, 1, ts + 50, body);
  add.run(7, 7, 1, 5, 'u_self', 'u_peer', 1, 1, ts + 60, body);

  const c2c = new C2cMsgDb(createSqliteStub(), { dbPath: path });
  expect(await c2c.countByDirection({ startTime: ts, endTime: ts + 3600 })).toEqual({
    sent: 4,
    received: 3,
  });
  expect(await c2c.peerDayTallies({ startTime: ts, endTime: ts + 3600 })).toEqual([
    { peerUid: 'u_peer', date: '2026-06-01', total: 7, mine: 4 },
  ]);
  expect(
    (await c2c.sentWeekdayHourlyTallies({ startTime: ts, endTime: ts + 3600 }))
      .flat()
      .reduce((a, b) => a + b, 0),
  ).toBe(4);
  expect(await c2c.initiationTallies({ startTime: ts, endTime: ts + 3600 })).toEqual([
    { peerUid: 'u_peer', mine: 0, theirs: 1, total: 1, myMessages: 4, theirMessages: 3 },
  ]);
  const speeches: unknown[] = [];
  for await (const batch of c2c.rawSentSpeechBatches({ startTime: ts, endTime: ts + 3600 })) {
    speeches.push(...batch);
  }
  expect(speeches).toHaveLength(4);

  // 5 小时静默边界（LAG 窗口函数）：恰好等于 18000s 不切分，超过 18000s 才算新开场。
  add.run(8, 8, 1, 1, 'u_self', 'u_peer', 1, 1, ts + 60 + 18000, body);
  add.run(9, 9, 1, 1, 'u_self', 'u_peer', 1, 1, ts + 60 + 18000 + 18001, body);
  add.run(10, 1, 1, 2, 'u_self', 'u_peer2', 2, 0, ts + 10, body);
  const gapTallies = (await c2c.initiationTallies({ startTime: ts, endTime: ts + 86400 })).sort(
    (a, b) => a.peerUid.localeCompare(b.peerUid),
  );
  expect(gapTallies).toEqual([
    { peerUid: 'u_peer', mine: 1, theirs: 1, total: 2, myMessages: 6, theirMessages: 3 },
    { peerUid: 'u_peer2', mine: 1, theirs: 0, total: 1, myMessages: 1, theirMessages: 0 },
  ]);
});

it('群聊方向与时段统计优先按 40013 归类，并单独扣除同步占位空壳', async () => {
  dir = mkdtempSync(join(tmpdir(), 'weq-report-group-sendtype-'));
  const path = join(dir, 'nt_msg.db');
  const sql = fixtureDb(path);
  const ts = Date.parse('2026-06-01T12:00:00+08:00') / 1000;
  sql.exec(
    `CREATE TABLE group_msg_table (
      "40001" INTEGER,"40003" INTEGER,"40011" INTEGER,"40012" INTEGER,"40013" INTEGER,
      "40020" TEXT,"40027" TEXT,"40033" INTEGER,"40040" INTEGER,"40050" INTEGER,"40800" BLOB
    )`,
  );
  const add = sql.prepare(`INSERT INTO group_msg_table VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
  const body = Buffer.from([0x08, 0x01]);
  // 收到通话：40013=0, 40040=1
  add.run(1, 1, 19, 0, 0, 'u_peer', '88888', 20002, 1, ts, body);
  // 本机发出
  add.run(2, 2, 2, 1, 1, 'u_self', '88888', 10001, 1, ts + 10, body);
  // 他端漫游补拉：40013=2, 40040=0
  add.run(3, 3, 2, 1, 2, 'u_self', '88888', 10001, 0, ts + 20, body);
  // 同步水位占位空壳（须扣除）
  add.run(4, 4, 1, 1, 0, '88888', '88888', 0, 0, ts + 30, null);
  // 本人合并转发
  add.run(5, 5, 8, 0, 5, 'u_self', '88888', 10001, 1, ts + 40, body);
  // 普通收到
  add.run(6, 6, 2, 1, 0, 'u_peer', '88888', 20002, 0, ts + 50, body);

  const group = new GroupMsgDb(createSqliteStub(), { dbPath: path });
  expect(await group.countByDirection({ startTime: ts, endTime: ts + 3600 })).toEqual({
    sent: 3,
    received: 2,
  });
  expect(
    (
      await group.sentWeekdayHourlyTallies({
        senderUid: 'u_self',
        startTime: ts,
        endTime: ts + 3600,
      })
    )
      .flat()
      .reduce((a, b) => a + b, 0),
  ).toBe(3);
});
