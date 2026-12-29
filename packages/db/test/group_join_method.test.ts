import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { ProtoMsg } from '@weq/codec';
import { MsgBody } from '@weq/codec/proto/msg/40800';
import {
  GroupNotifyActorColumn,
  GroupNotifyGroupInfoColumn,
  GroupNotifyOperatedColumn,
} from '@weq/codec/proto/group_info/notify';
import { closeAllFixtureDbs, createSqliteStub, fixtureDb } from '@weq/testkit';
import { GroupNotifyDb } from '../src/group_info/notify';
import { GroupMemberDb } from '../src/group_info/member';
import { GroupMsgDb } from '../src/msg/group';
import { withDatabasePriority } from '../src/query_schedule';

it('申请获批需要匹配群号、申请人、操作时间和审批结果，允许备份只含一张表', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weq-group-notices-'));
  const dbPath = join(root, 'group_info.db');
  const sql = fixtureDb(dbPath);
  const db = new GroupNotifyDb(createSqliteStub(), { dbPath });
  try {
    sql.exec(
      'CREATE TABLE doubt_group_notify_list ("61001" INTEGER,"61002" INTEGER,"61003" INTEGER,"61004" BLOB,"61005" BLOB,"61006" BLOB,"61007" BLOB,"61008" INTEGER,"61010" TEXT,"61011" TEXT)',
    );
    const insert = sql.prepare(
      'INSERT INTO doubt_group_notify_list VALUES (1000000, 1, ?, ?, ?, NULL, ?, 1501, NULL, NULL)',
    );
    const group = new ProtoMsg(GroupNotifyGroupInfoColumn).encode({ body: { groupUin: 42n } });
    const otherGroup = new ProtoMsg(GroupNotifyGroupInfoColumn).encode({ body: { groupUin: 43n } });
    const user = new ProtoMsg(GroupNotifyOperatedColumn);
    const actor = new ProtoMsg(GroupNotifyActorColumn);
    for (const [uid, status, g] of [
      ['u_member', 2, group],
      ['u_denied', 3, group],
      ['u_pending', 1, group],
      ['u_other_group', 2, otherGroup],
    ] as const) {
      insert.run(
        status,
        Buffer.from(g),
        Buffer.from(user.encode({ body: { uid } })),
        Buffer.from(actor.encode({ body: { uid: 'u_admin', nick: '审批管理员' } })),
      );
    }
    expect(await db.approvedJoin(42n, 'u_member', 1500)).toBe(true);
    expect(await db.approvedJoin(42n, 'u_denied', 1500)).toBe(false);
    expect(await db.approvedJoin(42n, 'u_pending', 1500)).toBe(false);
    expect(await db.approvedJoin(43n, 'u_member', 1500)).toBe(false);
    expect(await db.approvedJoin(42n, 'u_member', 1700)).toBe(false);

    const list = await db.listApprovedJoinsForGroup(42n);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      operatedUser: { uid: 'u_member' },
      operatorUser: { uid: 'u_admin', nick: '审批管理员' },
      opTime: 1501,
    });
  } finally {
    db.close();
    closeAllFixtureDbs();
    rmSync(root, { recursive: true, force: true });
  }
});

it('listGrayTipRows 仅拉取目标群的灰条消息行（40011=5），并兼容缺失消息表', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weq-group-graytips-'));
  const dbPath = join(root, 'nt_msg.db');
  const sql = fixtureDb(dbPath);
  const db = new GroupMsgDb(createSqliteStub(), { dbPath });
  try {
    expect(await db.listGrayTipRows('42')).toEqual({ available: false, rows: [] });

    sql.exec(`
      CREATE TABLE group_msg_table (
        "40001" INTEGER, "40003" INTEGER, "40011" INTEGER, "40012" INTEGER,
        "40027" TEXT, "40050" INTEGER, "40800" BLOB
      );
    `);
    const bodyCodec = new ProtoMsg(MsgBody);
    const inviteBlob = Buffer.from(
      bodyCodec.encode({
        elements: [
          {
            elementType: 8,
            subType: 12,
            grayTipXmlContent:
              '<gtip><qq uin="u_inviter"/><nor txt="邀请"/><qq uin="u_member"/><nor txt="加入了群聊。"/></gtip>',
          },
        ],
      }),
    );
    const textBlob = Buffer.from(
      bodyCodec.encode({ elements: [{ elementType: 1, textContent: '普通聊天消息' }] }),
    );
    const insert = sql.prepare('INSERT INTO group_msg_table VALUES (?, ?, ?, ?, ?, ?, ?)');
    insert.run(101, 10, 5, 12, '42', 1700000100, inviteBlob);
    insert.run(102, 11, 2, 1, '42', 1700000200, textBlob);
    insert.run(103, 12, 5, 12, '99', 1700000300, inviteBlob);

    const result = await db.listGrayTipRows('42');
    expect(result.available).toBe(true);
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]?.msgId).toBe(101n);
    expect(result.rows[0]?.msgSeq).toBe(10n);
    expect(result.rows[0]?.sendTime).toBe(1700000100);
    expect(result.rows[0]?.elements[0]).toMatchObject({
      kind: 'grayTipXml',
      grayTipXmlContent: expect.stringContaining('u_inviter'),
    });
  } finally {
    db.close();
    closeAllFixtureDbs();
    rmSync(root, { recursive: true, force: true });
  }
});

it('满页同秒审批继续按 64 位行号查找，兼顾两张表且不混淆申请人与审批人', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weq-join-notify-pages-'));
  const dbPath = join(root, 'fixture.db');
  const sql = fixtureDb(dbPath);
  const nt = createSqliteStub();
  const query = nt.executeSql;
  const pages: number[] = [];
  let cancel: AbortController | undefined;
  nt.executeSql = async (...args) => {
    const result = await query(...args);
    if (args[1].includes('SELECT rowid, "61004"')) {
      pages.push(result.length);
      if (cancel) cancel.abort(new Error('终止查找审批'));
    }
    return result;
  };
  const db = new GroupNotifyDb(nt, { dbPath });
  try {
    const group = new ProtoMsg(GroupNotifyGroupInfoColumn);
    const user = new ProtoMsg(GroupNotifyOperatedColumn);
    const actor = new ProtoMsg(GroupNotifyActorColumn);
    const applicant = Buffer.from(user.encode({ body: { uid: 'u_member' } }));
    const approver = Buffer.from(actor.encode({ body: { uid: 'u_approver' } }));
    const home = Buffer.from(group.encode({ body: { groupUin: 42n } }));
    const other = Buffer.from(group.encode({ body: { groupUin: 43n } }));
    const high = 7_600_000_000_000_000_000n;
    sql.exec('BEGIN');
    for (const table of ['group_notify_list', 'doubt_group_notify_list']) {
      sql.exec(
        `CREATE TABLE ${table} ("61004" BLOB,"61005" BLOB,"61007" BLOB,"61002" INTEGER,"61003" INTEGER,"61008" INTEGER)`,
      );
      const insert = sql.prepare(
        `INSERT INTO ${table}(rowid,"61004","61005","61007","61002","61003","61008") VALUES(?,?,?,?,1,2,?)`,
      );
      insert.setReadBigInts(true);
      insert.run(-high, home, applicant, approver, table === 'group_notify_list' ? 1497 : 1500);
      for (let i = 1n; i <= 259n; i++) insert.run(high + i, other, applicant, approver, 1500);
      insert.run(high + 260n, home, Buffer.from([0xff]), approver, 1500);
    }
    sql.exec('COMMIT');
    expect(await db.approvedJoinTime(42n, 'u_member', 1500, 5)).toBe(1500);
    expect(pages).toEqual([128, 128, 5, 128, 128, 5]);
    expect(await db.approvedJoin(42n, 'u_member', 1500)).toBe(true);
    expect(await db.approvedJoin(42n, 'u_approver', 1500)).toBe(false);
    expect(await db.approvedJoinTime(42n, 'u_member', 1520, 5)).toBeUndefined();
    expect(await db.approvedJoin(42n, 'u_member', 1520)).toBe(true);
    expect((await db.listApprovedJoinsForGroup(42n, -1)).map((item) => item.opTime)).toEqual([
      1500, 1497,
    ]);
    expect((await db.listApprovedJoinsForGroup(42n, 1)).map((item) => item.opTime)).toEqual([1500]);
    const budgets: number[] = [];
    const sizes: number[] = [];
    nt.executeSqlBudgeted = async (path, statement, params, budget) => {
      budgets.push(budget);
      const limit = Number(params?.at(-1));
      sizes.push(limit);
      if (limit > 64) throw new Error('database_query_execution_timeout');
      return query(path, statement, params);
    };
    expect(await db.approvedJoinTime(42n, 'u_member', 1500, 5)).toBe(1500);
    expect(sizes).toEqual([128, ...Array(10).fill(64)]);
    expect(budgets.every((value) => value > 0 && value <= 15)).toBe(true);
    delete nt.executeSqlBudgeted;
    pages.length = 0;
    cancel = new AbortController();
    await expect(
      withDatabasePriority(
        'background',
        () => db.approvedJoinTime(42n, 'u_member', 1500),
        cancel.signal,
      ),
    ).rejects.toThrow('终止查找审批');
    expect(pages).toEqual([128]);
  } finally {
    db.close();
    closeAllFixtureDbs();
    rmSync(root, { recursive: true, force: true });
  }
});

it('邀请名册精简读取超过一页，保留同一群在群和退群的 64 位身份，无荣誉或备注字段', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weq-invitation-roster-'));
  const dbPath = join(root, 'fixture.db');
  const sql = fixtureDb(dbPath);
  const db = new GroupMemberDb(createSqliteStub(), { dbPath });
  try {
    sql.exec(`CREATE TABLE group_member3 ("60001" INTEGER,"1000" TEXT,"1002" INTEGER,"64016" INTEGER,"64029" TEXT);
   WITH RECURSIVE ids(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM ids WHERE i<515)
   INSERT INTO group_member3(rowid,"60001","1000","1002","64016","64029")
   SELECT 7600000000000000000+i,42,'u_'||i,7600000000000000000+i,i%2,'不应读取的备注' FROM ids;
   INSERT INTO group_member3 VALUES(777,'u_other',777,0,'别群');`);
    const result = await db.listInvitationMembers(42n);
    expect(result).toHaveLength(516);
    expect(result[515]).toEqual({
      uid: 'u_515',
      uin: 7600000000000000515n,
      groupCode: 42n,
      memberFlag: 1,
      nick: '',
      card: '',
      joinTime: 0,
    });
    expect(result.some((member) => 'autoRemark' in member || 'honorIds' in member)).toBe(false);
  } finally {
    db.close();
    closeAllFixtureDbs();
    rmSync(root, { recursive: true, force: true });
  }
});

it('精简表预算降页后按实际页长续读，正负 64 位行号密集且同秒同序号也不漏不重', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weq-graytip-pages-'));
  const dbPath = join(root, 'fixture.db');
  const fixture = fixtureDb(dbPath);
  const binding = createSqliteStub();
  const read = binding.executeSql;
  const attempts: bigint[] = [];
  binding.executeSql = async (...args) => {
    const size = args[2]?.at(-1);
    if (
      typeof size === 'bigint' &&
      args[1].includes('group_msg_table') &&
      args[1].includes('LIMIT ?')
    ) {
      attempts.push(size);
      if (size > 32n) throw new Error('database_query_execution_timeout');
    }
    return read(...args);
  };
  const db = new GroupMsgDb(binding, { dbPath });
  try {
    fixture.exec(`CREATE TABLE group_msg_table ("40001" INTEGER, "40003" INTEGER, "40027" TEXT, "40050" INTEGER, "40800" BLOB);
      WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<257)
      INSERT INTO group_msg_table (rowid,"40001","40003","40027","40050","40800")
      SELECT CASE WHEN i<129 THEN -7600000000000000000+i ELSE 7600000000000000000+i END,
             i, 5, '42', 1500, X'' FROM n`);
    const ids: bigint[] = [];
    for await (const page of db.legacyGrayTipPages('42')) {
      expect(page.partial).toBeUndefined();
      expect(page.rows.length).toBeLessThanOrEqual(32);
      ids.push(...page.rows.map((row) => row.msgId));
    }
    expect(attempts.slice(0, 3)).toEqual([128n, 64n, 32n]);
    expect(attempts.slice(3)).toEqual(Array(8).fill(32n));
    expect(ids).toEqual(Array.from({ length: 257 }, (_, i) => BigInt(257 - i)));
    expect((await db.listGrayTipRows('42', { limit: 2 })).rows.map((row) => row.msgId)).toEqual([
      257n,
      256n,
    ]);
  } finally {
    db.close();
    closeAllFixtureDbs();
    rmSync(root, { recursive: true, force: true });
  }
});
