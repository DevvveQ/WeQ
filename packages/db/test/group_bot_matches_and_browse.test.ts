import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ProtoMsg } from '@weq/codec';
import { MsgDressBody } from '@weq/codec/proto/msg/40801';
import {
  GroupNotifyActorColumn,
  GroupNotifyGroupInfoColumn,
  GroupNotifyOperatedColumn,
} from '@weq/codec/proto/group_info/notify';
import { GroupMsgDb, GroupNotifyDb, GroupNotifyStatus, GroupNotifyVerifyStatus } from '../src';
import { closeAllFixtureDbs, createSqliteStub, fixtureDb } from '@weq/testkit';

const dressCodec = new ProtoMsg(MsgDressBody);
const groupCodec = new ProtoMsg(GroupNotifyGroupInfoColumn);
const operatedCodec = new ProtoMsg(GroupNotifyOperatedColumn);
const actorCodec = new ProtoMsg(GroupNotifyActorColumn);

const dirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  closeAllFixtureDbs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('GroupMsgDb.listBotAnalysisMatches 与旧库 browseRows 缺列投影', () => {
  it('listBotAnalysisMatches 支持仅 seqs、仅 ids 或双分支 UNION，并兼容 INTEGER/TEXT 40027 列', async () => {
    for (const colType of ['INTEGER', 'TEXT'] as const) {
      const dir = tempDir('weq-bot-matches-');
      const dbPath = join(dir, 'nt_msg.db');
      const sql = fixtureDb(dbPath);
      sql.exec(`
        CREATE TABLE group_msg_table (
          "40001" INTEGER PRIMARY KEY,
          "40002" INTEGER,
          "40003" INTEGER,
          "40011" INTEGER,
          "40012" INTEGER,
          "40020" TEXT,
          "40027" ${colType},
          "40033" INTEGER,
          "40050" INTEGER,
          "40800" BLOB,
          "40801" BLOB
        )
      `);
      const botDress = dressCodec.encode({ dress: { botInfo: { botType: 2 } } });
      const ins = sql.prepare(
        `INSERT INTO group_msg_table ("40001","40002","40003","40011","40012","40020","40027","40033","40050","40800","40801")
         VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      );
      const groupVal = colType === 'INTEGER' ? 70001 : '70001';
      ins.run(
        1001,
        501,
        10,
        2,
        1,
        'u_bot',
        groupVal,
        66600000,
        1700000100,
        Buffer.from([1]),
        botDress,
      );
      ins.run(1002, 502, 11, 2, 1, 'u_human', groupVal, 10002, 1700000200, Buffer.from([1]), null);
      // 同步占位行：按 seq 分支查询时应被排除。
      ins.run(1003, 503, 12, 1, 1, '', groupVal, 0, 1700000300, null, null);
      // 其他群行：不得混入。
      ins.run(
        1004,
        504,
        10,
        2,
        1,
        'u_other',
        colType === 'INTEGER' ? 70002 : '70002',
        10003,
        1700000400,
        Buffer.from([1]),
        botDress,
      );

      const db = new GroupMsgDb(createSqliteStub(), { dbPath });
      try {
        expect(await db.listBotAnalysisMatches('70001', [], [])).toEqual([]);

        const seqOnly = await db.listBotAnalysisMatches('70001', [10n, 12n], []);
        expect(seqOnly).toHaveLength(1);
        expect(seqOnly[0]).toMatchObject({
          msgId: 1001n,
          msgSeq: 10n,
          msgRandom: 501n,
          senderUid: 'u_bot',
          messageBotType: 2,
        });

        const idOnly = await db.listBotAnalysisMatches('70001', [], [1002n, 1004n]);
        expect(idOnly).toHaveLength(1);
        expect(idOnly[0]).toMatchObject({
          msgId: 1002n,
          msgSeq: 11n,
          senderUid: 'u_human',
          messageBotType: undefined,
        });

        const both = await db.listBotAnalysisMatches('70001', [10n, 11n], [1001n]);
        expect(both.map((r) => r.msgId).sort((a, b) => Number(a - b))).toEqual([1001n, 1002n]);
      } finally {
        db.close();
      }
    }
  });

  it('旧库缺失 40801 列时，browseRows(botEvidence) 在 SQL 侧直接投影 NULL 且不错位 msgRandom', async () => {
    const dir = tempDir('weq-browse-no-40801-');
    const dbPath = join(dir, 'nt_msg.db');
    const sql = fixtureDb(dbPath);
    sql.exec(`
      CREATE TABLE group_msg_table (
        "40001" INTEGER PRIMARY KEY,
        "40002" INTEGER,
        "40003" INTEGER,
        "40011" INTEGER,
        "40012" INTEGER,
        "40020" TEXT,
        "40027" TEXT,
        "40033" INTEGER,
        "40050" INTEGER,
        "40062" BLOB,
        "40800" BLOB
      )
    `);
    sql
      .prepare(
        `INSERT INTO group_msg_table ("40001","40002","40003","40011","40012","40020","40027","40033","40050","40062","40800")
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(2001, 987654321, 55, 2, 1, 'u_alice', '80001', 123456, 1700001000, null, null);

    const db = new GroupMsgDb(createSqliteStub(), { dbPath });
    try {
      const rows = await db.browseRows('80001', { botEvidence: true }, undefined, 10);
      expect(rows).toHaveLength(1);
      const decoded = rows[0]!.decode();
      expect(decoded.msgId).toBe(2001n);
      expect(decoded.msgSeq).toBe(55n);
      expect(decoded.msgRandom).toBe(987654321n);
      expect(decoded.decoration).toBeUndefined();
      expect('messageBotType' in decoded ? decoded.messageBotType : undefined).toBeUndefined();
    } finally {
      db.close();
    }
  });
});

describe('GroupNotifyDb.listApprovedJoinsPage 分页与增量高水位', () => {
  it('支持按群号倒序翻页跨主表/过滤表，并支持单表高水位正序增量续扫', async () => {
    const dir = tempDir('weq-notify-page-');
    const dbPath = join(dir, 'group_info.db');
    const sql = fixtureDb(dbPath);
    const ddl = (table: string) => `
      CREATE TABLE ${table} (
        "61001" INTEGER,
        "61002" INTEGER,
        "61003" INTEGER,
        "61004" BLOB,
        "61005" BLOB,
        "61006" BLOB,
        "61007" BLOB,
        "61008" INTEGER,
        "61010" TEXT,
        "61011" TEXT
      )
    `;
    sql.exec(ddl('group_notify_list'));
    sql.exec(ddl('doubt_group_notify_list'));

    const insertRow = (
      table: 'group_notify_list' | 'doubt_group_notify_list',
      seq: number,
      groupUin: bigint,
      uid: string,
      approverUid: string,
      opTime: number,
      verifyStatus = GroupNotifyVerifyStatus.Agreed,
    ) => {
      sql
        .prepare(
          `INSERT INTO ${table} ("61001","61002","61003","61004","61005","61006","61007","61008","61010","61011")
           VALUES (?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          seq * 1000,
          GroupNotifyStatus.Apply,
          verifyStatus,
          groupCodec.encode({ body: { groupUin, groupName: `G${groupUin}` } }),
          operatedCodec.encode({ body: { uid, nick: uid } }),
          null,
          actorCodec.encode({ body: { uid: approverUid, nick: approverUid } }),
          opTime,
          '',
          '',
        );
    };

    insertRow('group_notify_list', 1, 100n, 'u_g1_a', 'u_admin', 1000);
    insertRow('group_notify_list', 2, 200n, 'u_g2_x', 'u_admin', 1010); // 其他群
    insertRow('group_notify_list', 3, 100n, 'u_g1_b', 'u_admin', 1020);
    insertRow(
      'group_notify_list',
      4,
      100n,
      'u_g1_pending',
      'u_admin',
      1030,
      GroupNotifyVerifyStatus.Pending,
    ); // 未同意
    insertRow('doubt_group_notify_list', 5, 100n, 'u_g1_doubt', 'u_admin2', 1040);

    const db = new GroupNotifyDb(createSqliteStub(), { dbPath });
    try {
      // 1) 按 groupCode=100n 倒序分页（每页扫描 2 条原始已同意行），应跨主表与过滤表无漏无重。
      const p1 = await db.listApprovedJoinsPage({ groupCode: 100n, limit: 2, direction: 'older' });
      expect(p1.scannedRows).toBe(2);
      expect(p1.rows.map((r) => r.operatedUser?.uid)).toEqual(['u_g1_b']);
      expect(p1.hasMore).toBe(true);
      expect(p1.nextCursor).toEqual({ table: 'group_notify_list', rowId: '2' });
      expect(p1.maxRowIds.group_notify_list).toBe('3');

      const p2 = await db.listApprovedJoinsPage({
        groupCode: 100n,
        limit: 2,
        direction: 'older',
        cursor: p1.nextCursor!,
      });
      // 主表剩 1 条 (rowid=1) + 过滤表 1 条 (rowid=1) → 共扫描 2 条。
      expect(p2.scannedRows).toBe(2);
      expect(p2.rows.map((r) => r.operatedUser?.uid)).toEqual(['u_g1_a', 'u_g1_doubt']);
      expect(p2.maxRowIds.doubt_group_notify_list).toBe('1');

      // 如未到达末页（恰好扫满 budget=2），再翻一页应返回空且 hasMore=false。
      const p3 = p2.hasMore
        ? await db.listApprovedJoinsPage({
            groupCode: 100n,
            limit: 2,
            direction: 'older',
            cursor: p2.nextCursor!,
          })
        : { rows: [], hasMore: false, nextCursor: null, maxRowIds: {}, scannedRows: 0 };
      expect(p3.rows).toEqual([]);
      expect(p3.hasMore).toBe(false);
      expect(p3.nextCursor).toBeNull();

      // 2) 新增一条记录后，用主表高水位 (afterRowId='3') 走正序增量续扫。
      insertRow('group_notify_list', 6, 100n, 'u_g1_new', 'u_admin3', 1050);
      const inc = await db.listApprovedJoinsPage({
        groupCode: 100n,
        table: 'group_notify_list',
        afterRowId: p1.maxRowIds.group_notify_list,
        direction: 'newer',
        limit: 10,
      });
      expect(inc.rows.map((r) => r.operatedUser?.uid)).toEqual(['u_g1_new']);
      expect(inc.hasMore).toBe(false);
      expect(inc.maxRowIds.group_notify_list).toBe('5');

      // 3) 原 listApprovedJoinsForGroup 前向兼容。
      const legacy = await db.listApprovedJoinsForGroup(100n);
      expect(legacy.map((r) => r.operatedUser?.uid)).toEqual([
        'u_g1_new',
        'u_g1_doubt',
        'u_g1_b',
        'u_g1_a',
      ]);
    } finally {
      db.close();
    }
  });
});
