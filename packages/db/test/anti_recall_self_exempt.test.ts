import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { ProtoMsg } from '@weq/codec';
import { MsgBody } from '@weq/codec/proto/msg/40800';
import { AntiRecallDb, compareAntiRecallRules } from '@weq/db';
import { closeAllFixtureDbs, createSqliteStub, fixtureDb } from '@weq/testkit';

const SELF = `u_${'s'.repeat(22)}`;
const OTHER = `u_${'o'.repeat(22)}`;
let dir: string;
let dbPath: string;
let db: AntiRecallDb;

afterEach(() => {
  db.close();
  closeAllFixtureDbs();
  rmSync(dir, { recursive: true, force: true });
});

it('只放行本机账号自己撤回自己的消息；对方自撤与管理员撤回仍被拦截', async () => {
  dir = mkdtempSync(join(tmpdir(), 'weq-recall-self-exempt-'));
  dbPath = join(dir, 'nt_msg.db');
  let sql = fixtureDb(dbPath);
  sql.exec(`CREATE TABLE group_msg_table (
    "40001" INTEGER PRIMARY KEY, "40002" INTEGER, "40003" INTEGER, "40005" INTEGER,
    "40006" INTEGER, "40008" INTEGER, "40009" INTEGER, "40010" INTEGER, "40011" INTEGER,
    "40012" INTEGER, "40013" INTEGER, "40020" TEXT, "40026" INTEGER, "40021" TEXT,
    "40027" INTEGER, "40040" INTEGER, "40041" INTEGER, "40050" INTEGER, "40052" INTEGER,
    "40058" INTEGER, "40030" INTEGER, "40033" INTEGER, "40105" INTEGER, "40100" INTEGER,
    "40060" INTEGER, "40850" INTEGER, "40851" INTEGER, "40090" TEXT, "40093" TEXT,
    "40800" BLOB
  )`);
  const codec = new ProtoMsg(MsgBody);
  const original = codec.encode({ elements: [{ elementType: 1, textContent: '原文' }] });
  const insert = sql.prepare(
    `INSERT INTO group_msg_table
      ("40001","40002","40003","40011","40012","40020","40027","40800")
     VALUES (?, 1, ?, 2, 1, ?, 777, ?)`,
  );
  for (const [id, sender] of [
    [10, SELF],
    [20, OTHER],
    [30, SELF],
  ] as const)
    insert.run(id, id, sender, original);

  db = new AntiRecallDb(createSqliteStub(), { dbPath, key: 'fixture-key' });
  const targets = [{ kind: 'group', id: '777' }] as const;
  await db.reconcile(targets, false, undefined, undefined, SELF, SELF);
  expect(compareAntiRecallRules(await db.status(), targets, false, SELF, SELF).state).toBe(
    'installed',
  );
  expect(compareAntiRecallRules(await db.status(), targets, false, SELF).state).toBe('mismatch');
  sql = fixtureDb(dbPath);

  const recallBody = (sender: string, revoker: string) =>
    codec.encode({
      elements: [
        {
          elementType: 8,
          subType: 1,
          recallSenderUid: sender,
          recallRevokeUid: revoker,
          recallDisplayText: '消息已撤回',
          recallElements: [{ elementType: 1, textContent: '原文' }],
        },
      ],
    });
  const update = sql.prepare('UPDATE group_msg_table SET "40800" = ? WHERE "40001" = ?');
  // 10：本人撤回自己的消息 —— 放行，QQ 才看得到自己写下的灰条与 47710。
  update.run(recallBody(SELF, SELF), 10);
  // 20：对方的自撤 —— 不能因为 sender = revoker 就放行，仍拦截。
  update.run(recallBody(OTHER, OTHER), 20);
  // 30：管理员撤回我的消息 —— 撤回者不是本机账号，仍拦截。
  update.run(recallBody(SELF, OTHER), 30);
  sql.exec(`UPDATE group_msg_table SET "40011" = 5, "40012" = 4 WHERE "40001" IN (10, 20, 30)`);

  const byId = (id: number) => {
    const statement = sql.prepare(
      `SELECT "40011", "40012", "40800" FROM group_msg_table WHERE "40001" = ?`,
    );
    statement.setReadBigInts(true);
    return statement.get(id)!;
  };
  expect(byId(10)['40011']).toBe(5n);
  expect(byId(10)['40012']).toBe(4n);
  expect(Buffer.from(byId(10)['40800'] as Uint8Array)).toEqual(Buffer.from(recallBody(SELF, SELF)));
  for (const id of [20, 30]) {
    expect(byId(id)['40011']).toBe(2n);
    expect(byId(id)['40012']).toBe(1n);
    expect(Buffer.from(byId(id)['40800'] as Uint8Array)).toEqual(Buffer.from(original));
  }

  // 开启「拦截后显示灰条」时也不能给被放行的自撤补一条「已拦截」伪灰条。
  expect(sql.prepare('SELECT count(*) AS n FROM group_msg_table WHERE "40001" = 11').get()!.n).toBe(
    0,
  );
  expect(sql.prepare('SELECT count(*) AS n FROM group_msg_table WHERE "40001" = 21').get()!.n).toBe(
    1,
  );

  const rows = await db.listRecalls('group', '777');
  expect(rows.map((row) => [row.msgid, row.revokeUid]).sort()).toEqual(
    [
      ['10', SELF],
      ['20', OTHER],
      ['30', OTHER],
    ].sort(),
  );
  const withBody = await db.listRecalls('group', '777', undefined, true);
  expect(Buffer.from(withBody.find((row) => row.msgid === '10')?.origBody ?? [])).toEqual(
    Buffer.from(original),
  );
});

it('撤回者 UID 尚未写入时，先不补「已拦截」灰条，避免随后确认本人自撤时出现重复', async () => {
  dir = mkdtempSync(join(tmpdir(), 'weq-recall-self-stage-'));
  dbPath = join(dir, 'nt_msg.db');
  let sql = fixtureDb(dbPath);
  sql.exec(`CREATE TABLE group_msg_table (
    "40001" INTEGER PRIMARY KEY, "40002" INTEGER, "40003" INTEGER, "40005" INTEGER,
    "40006" INTEGER, "40008" INTEGER, "40009" INTEGER, "40010" INTEGER, "40011" INTEGER,
    "40012" INTEGER, "40013" INTEGER, "40020" TEXT, "40026" INTEGER, "40021" TEXT,
    "40027" INTEGER, "40040" INTEGER, "40041" INTEGER, "40050" INTEGER, "40052" INTEGER,
    "40058" INTEGER, "40030" INTEGER, "40033" INTEGER, "40105" INTEGER, "40100" INTEGER,
    "40060" INTEGER, "40850" INTEGER, "40851" INTEGER, "40090" TEXT, "40093" TEXT,
    "40800" BLOB
  )`);
  const codec = new ProtoMsg(MsgBody);
  const original = codec.encode({ elements: [{ elementType: 1, textContent: '原文' }] });
  const insert = sql.prepare(
    `INSERT INTO group_msg_table
      ("40001","40002","40003","40011","40012","40020","40027","40800")
     VALUES (?, 1, ?, 2, 1, ?, 777, ?)`,
  );
  insert.run(10, 10, SELF, original);
  insert.run(20, 20, SELF, original);

  db = new AntiRecallDb(createSqliteStub(), { dbPath, key: 'fixture-key' });
  await db.reconcile([{ kind: 'group', id: '777' }], false, undefined, undefined, SELF, SELF);
  sql = fixtureDb(dbPath);
  const update = sql.prepare('UPDATE group_msg_table SET "40800" = ? WHERE "40001" = ?');
  const unknown = codec.encode({
    elements: [{ elementType: 8, subType: 1, recallDisplayText: '消息已撤回' }],
  });
  const recall = (revoker: string) =>
    codec.encode({
      elements: [
        {
          elementType: 8,
          subType: 1,
          recallSenderUid: SELF,
          recallRevokeUid: revoker,
          recallDisplayText: '消息已撤回',
          recallElements: [{ elementType: 1, textContent: '原文' }],
        },
      ],
    });
  const row = (id: number) =>
    sql
      .prepare('SELECT "40011" AS type, "40012" AS subtype FROM group_msg_table WHERE "40001" = ?')
      .get(id);
  const count = (id: number) =>
    sql.prepare('SELECT count(*) AS n FROM group_msg_table WHERE "40001" = ?').get(id)!['n'];

  update.run(unknown, 10);
  expect(row(10)).toMatchObject({ type: 2, subtype: 1 });
  expect(count(11)).toBe(0);
  update.run(recall(SELF), 10);
  sql.exec(`UPDATE group_msg_table SET "40011" = 5, "40012" = 4 WHERE "40001" = 10`);
  expect(row(10)).toMatchObject({ type: 5, subtype: 4 });
  expect(count(11)).toBe(0);

  update.run(unknown, 20);
  expect(row(20)).toMatchObject({ type: 2, subtype: 1 });
  expect(count(21)).toBe(0);
  update.run(recall(OTHER), 20);
  expect(row(20)).toMatchObject({ type: 2, subtype: 1 });
  expect(count(21)).toBe(1);
});
