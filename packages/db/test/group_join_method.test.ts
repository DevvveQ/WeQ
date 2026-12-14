import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { ProtoMsg } from '@weq/codec';
import {
  GroupNotifyGroupInfoColumn,
  GroupNotifyOperatedColumn,
} from '@weq/codec/proto/group_info/notify';
import { closeAllFixtureDbs, createSqliteStub, fixtureDb } from '@weq/testkit';
import { GroupNotifyDb } from '../src/group_info/notify';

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
      'INSERT INTO doubt_group_notify_list VALUES (1000000, 1, ?, ?, ?, NULL, NULL, 1501, NULL, NULL)',
    );
    const group = new ProtoMsg(GroupNotifyGroupInfoColumn).encode({ body: { groupUin: 42n } });
    const user = new ProtoMsg(GroupNotifyOperatedColumn);
    for (const [uid, status] of [
      ['u_member', 2],
      ['u_denied', 3],
      ['u_pending', 1],
    ] as const) {
      insert.run(status, Buffer.from(group), Buffer.from(user.encode({ body: { uid } })));
    }
    expect(await db.approvedJoin(42n, 'u_member', 1500)).toBe(true);
    expect(await db.approvedJoin(42n, 'u_denied', 1500)).toBe(false);
    expect(await db.approvedJoin(42n, 'u_pending', 1500)).toBe(false);
    expect(await db.approvedJoin(43n, 'u_member', 1500)).toBe(false);
    expect(await db.approvedJoin(42n, 'u_member', 1700)).toBe(false);
  } finally {
    db.close();
    closeAllFixtureDbs();
    rmSync(root, { recursive: true, force: true });
  }
});
