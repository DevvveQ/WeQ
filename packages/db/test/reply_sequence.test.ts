import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { C2cMsgDb, GroupMsgDb } from '@weq/db';
import { closeAllFixtureDbs, createSqliteStub, fixtureDb } from '@weq/testkit';

let root = '';
afterEach(() => {
  closeAllFixtureDbs();
  if (root) rmSync(root, { recursive: true, force: true });
});

it('私聊引用按会话、client sequence、发送者及时间消歧，不把 client sequence 当会话序号', async () => {
  root = mkdtempSync(join(tmpdir(), 'weq-reply-seq-'));
  const dbPath = join(root, 'synthetic.db');
  fixtureDb(
    dbPath,
  ).exec(`CREATE TABLE c2c_msg_table ("40020" TEXT,"40021" TEXT,"40027" INTEGER,"40003" INTEGER,"40005" INTEGER,"40033" INTEGER,"40050" INTEGER);
    INSERT INTO c2c_msg_table VALUES
      ('u_peer','u_peer',1,120,7,20002,1700000000),
      ('u_me','u_peer',1,121,7,10001,1700000001),
      ('u_me','u_peer',1,125,7,10001,1700000050),
      ('u_peer','u_other',2,999,7,20002,1700000000)`);
  const db = new C2cMsgDb(createSqliteStub(), { dbPath });
  expect(await db.resolveReplySeq({ sortNo: 1n }, 7n, 20002n, 1700000000n)).toBe(120n);
  expect(await db.resolveReplySeq({ sortNo: 1n }, 7n, 20002n, 1700000001n)).toBe(120n);
  expect(await db.resolveReplySeq({ uid: 'u_peer' }, 7n, undefined, undefined, 'u_peer')).toBe(
    120n,
  );
  expect(await db.resolveReplySeq({ uid: 'u_peer' }, 7n, undefined, 1700000001n, 'u_me')).toBe(
    121n,
  );
  expect(await db.resolveReplySeq({ uid: 'u_peer' }, 7n, 10001n)).toBeNull();
  expect(await db.resolveReplySeq({ uid: 'u_peer' }, 7n)).toBeNull();
  expect(await db.resolveReplySeq({ uid: 'u_peer' }, 7n, undefined, 1700000001n)).toBe(121n);
  expect(await db.resolveReplySeq({ uid: 'u_missing' }, 7n)).toBeUndefined();
});

it('按需读取引用行 40850/40851 兜底锚点，兼容缺列夹具与群表 40851=0', async () => {
  root = mkdtempSync(join(tmpdir(), 'weq-reply-ptr-'));
  const dbPath = join(root, 'synthetic.db');
  fixtureDb(dbPath).exec(`
    CREATE TABLE c2c_msg_table ("40001" INTEGER,"40021" TEXT,"40027" INTEGER,"40850" INTEGER,"40851" INTEGER);
    INSERT INTO c2c_msg_table VALUES
      (1001,'u_peer',1,7,1700000001),
      (1002,'u_peer',1,0,0),
      (1003,'u_other',2,9,1700000009);
    CREATE TABLE group_msg_table ("40001" INTEGER,"40027" TEXT,"40850" INTEGER,"40851" INTEGER);
    INSERT INTO group_msg_table VALUES
      (2001,'12345',88,0),
      (2002,'12345',0,0),
      (2003,'99999',99,0);
  `);
  const stub = createSqliteStub();
  const c2c = new C2cMsgDb(stub, { dbPath });
  const group = new GroupMsgDb(stub, { dbPath });
  expect(await c2c.readReplySourcePointer({ sortNo: 1n }, 1001n)).toEqual({
    sourceClientSeq: 7n,
    sourceSendTime: 1700000001n,
  });
  expect(await c2c.readReplySourcePointer({ sortNo: 1n }, 1002n)).toBeNull();
  expect(await c2c.readReplySourcePointer({ sortNo: 1n }, 1003n)).toBeNull();
  expect(await group.readReplySourcePointer('12345', 2001n)).toEqual({
    sourceClientSeq: 88n,
    sourceSendTime: 0n,
  });
  expect(await group.readReplySourcePointer('12345', 2002n)).toBeNull();
  expect(await group.readReplySourcePointer('12345', 2003n)).toBeNull();

  const strippedPath = join(root, 'stripped.db');
  fixtureDb(strippedPath).exec(
    `CREATE TABLE c2c_msg_table ("40001" INTEGER,"40027" INTEGER); INSERT INTO c2c_msg_table VALUES (1,1);`,
  );
  expect(
    await new C2cMsgDb(stub, { dbPath: strippedPath }).readReplySourcePointer({ sortNo: 1n }, 1n),
  ).toBeNull();
});
