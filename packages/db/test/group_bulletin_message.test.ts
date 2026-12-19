import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { ProtoMsg } from '@weq/codec';
import { MsgBody } from '@weq/codec/proto/msg/40800';
import { GroupMsgDb } from '@weq/db';
import { closeAllFixtureDbs, createSqliteStub, fixtureDb } from '@weq/testkit';

let root: string;
let db: GroupMsgDb;
let add: (id: number, group: string, type: number, value: string) => void;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'weq-bulletin-message-'));
  const path = join(root, 'fixture.db');
  const sql = fixtureDb(path);
  sql.exec(`CREATE TABLE group_msg_table (
    "40001" INTEGER, "40002" INTEGER, "40003" INTEGER, "40011" INTEGER,
    "40012" INTEGER, "40020" TEXT, "40027" TEXT, "40033" INTEGER,
    "40050" INTEGER, "40062" BLOB, "40800" BLOB, "40801" BLOB);
    CREATE INDEX group_seq ON group_msg_table ("40027", "40003");`);
  const insert = sql.prepare('INSERT INTO group_msg_table VALUES (?,?,?,?,?,?,?,?,?,?,?,?)');
  const codec = new ProtoMsg(MsgBody);
  add = (id, group, type, value) => {
    const body = codec.encode({
      elements: [
        { elementType: type, ...(type === 10 ? { arkData: value } : { textContent: value }) },
      ],
    });
    insert.run(
      id,
      id,
      id === 1 ? null : id,
      2,
      0,
      'u_fixture',
      group,
      10001,
      1000 + id,
      null,
      body,
      null,
    );
  };
  db = new GroupMsgDb(createSqliteStub(), { dbPath: path });
});
afterEach(() => {
  db.close();
  closeAllFixtureDbs();
  rmSync(root, { recursive: true, force: true });
});
it('按当前群扫描原始 ARK，排除普通文本、其他群及无效短 ID', async () => {
  const fid = 'e260293a000000001e99d56a5d700600';
  add(1, '777', 10, JSON.stringify({ meta: { mannounce: { fid } } }));
  add(2, '777', 1, fid);
  add(3, '888', 10, JSON.stringify({ meta: { mannounce: { fid } } }));
  expect((await db.findArkMessages('777', fid)).map((row) => row.msgId)).toEqual([1n]);
  expect(await db.findArkMessages('777', 'short')).toEqual([]);
});
it('同群候选超过一页时继续查原始正文，不把前页普通文本当作结束', async () => {
  const fid = 'e260293a000000001e99d56a5d700600';
  add(1, '777', 10, JSON.stringify({ meta: { mannounce: { fid } } }));
  for (let id = 2; id <= 60; id++) add(id, '777', 1, fid);
  expect((await db.findArkMessages('777', fid)).map((row) => row.msgId)).toEqual([1n]);
});
it('有有效序号与无序号的公告原消息都能命中，且常规分页走序号倒序', async () => {
  const fid = 'f260293a000000001e99d56a5d700600';
  add(1, '777', 10, JSON.stringify({ meta: { mannounce: { fid } } }));
  add(80, '777', 10, JSON.stringify({ meta: { mannounce: { fid } } }));
  expect((await db.findArkMessages('777', fid)).map((row) => row.msgId)).toEqual([80n, 1n]);
});
