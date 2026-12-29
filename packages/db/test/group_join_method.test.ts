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
import { GroupMsgDb } from '../src/msg/group';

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
