import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { CalendarMetadataDb, GroupMemberDb, QqDb, type CalendarCursor } from '@weq/db';
import { closeAllFixtureDbs, createSqliteStub, fixtureDb } from '@weq/testkit';

const roots: string[] = [];
afterEach(() => {
  closeAllFixtureDbs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture(indexed: boolean) {
  const root = mkdtempSync(join(tmpdir(), 'weq-calendar-'));
  roots.push(root);
  const path = join(root, 'msg.db');
  const sql = fixtureDb(path);
  sql.exec(`CREATE TABLE group_msg_table("40001" INTEGER PRIMARY KEY,"40003" INTEGER,"40050" INTEGER,"40027" INTEGER,"40040" INTEGER);
    INSERT INTO group_msg_table VALUES(-9,0,100,10,NULL),(1,1,100,10,NULL),(2,2,100,20,0),(3,3,100,10,0),(4,4,100,10,1),(5,5,101,10,1),(6,6,102,10,1);`);
  if (indexed) sql.exec('CREATE INDEX time_dir ON group_msg_table("40050","40040")');
  const nt = createSqliteStub();
  return {
    reader: new CalendarMetadataDb(new QqDb(nt, { dbPath: path }), 'group_msg_table'),
    nt,
    path,
    sql,
  };
}
it.each([true, false])('元数据分页不丢同时间、NULL source、负 rowid，索引=%s', async (indexed) => {
  const { reader, nt } = fixture(indexed);
  const spy = vi.spyOn(nt, 'executeSql');
  let cursor: CalendarCursor | undefined;
  const ids = [];
  for (;;) {
    const page = await reader.page(100, 102, cursor, 2);
    ids.push(...page.items.map((row) => row.id));
    cursor = page.cursor;
    if (page.done) break;
  }
  expect(ids).toEqual(['-9', '1', '2', '3', '4', '5']);
  expect(new Set(ids).size).toBe(ids.length);
  expect(spy.mock.calls.every(([, query]) => !query.includes('40800'))).toBe(true);
});
it('计数使用真实索引，遵循会话范围、半开日期和隐藏删除', async () => {
  const { reader } = fixture(true);
  expect(await reader.count(['10'], 100, 102, ['3'])).toBe(4);
  expect(await reader.count(['20'], 100, 102, [])).toBe(1);
  expect(await reader.exists('-9')).toBe(true);
  expect(await reader.exists('123')).toBe(false);
});
it('缺失时间索引不做无界 COUNT', async () => {
  const { reader, nt } = fixture(false);
  const spy = vi.spyOn(nt, 'executeSql');
  expect(await reader.count(['10'], 100, 102, [])).toBeNull();
  expect(spy.mock.calls.some(([, query]) => query.includes('COUNT(*)'))).toBe(false);
});
it('后续页从复合时间游标寻址，不重复扫描当天前缀；NULL 游标也收紧时间下界', async () => {
  const { reader, nt, sql } = fixture(true);
  const read = vi.spyOn(nt, 'executeSql');
  const page = await reader.page(
    100,
    103,
    { time: 101, source: '1', id: '5', indexCol: '40040' },
    2,
  );
  expect(page.items.map((row) => row.id)).toEqual(['6']);
  const select = read.mock.calls.find(([, query]) => query.startsWith('SELECT rowid'))!;
  const plan = sql.prepare(`EXPLAIN QUERY PLAN ${select[1]}`).all(...select[2]!);
  expect(JSON.stringify(plan)).toContain('(40050,40040)>');
  read.mockClear();
  expect(
    (
      await reader.page(100, 103, { time: 101, source: null, id: '4', indexCol: '40040' }, 2)
    ).items.map((row) => row.id),
  ).toEqual(['5', '6']);
  const nullable = read.mock.calls.find(([, query]) => query.startsWith('SELECT rowid'))!;
  expect(nullable[2]?.[0]).toBe(101n);
});
it('单会话复用已有会话时间索引，只读取匹配会话且游标保持路径；旧全表游标不切换', async () => {
  const { reader, sql, nt } = fixture(true);
  sql.exec('CREATE INDEX conv_time ON group_msg_table("40027","40050","40040")');
  const read = vi.spyOn(nt, 'executeSql');
  const first = await reader.page(100, 102, undefined, 2, false, '20');
  expect(first.scanned).toBe(1);
  expect(first.items.map((row) => row.id)).toEqual(['2']);
  expect(first.cursor?.conv).toBe('20');
  expect(await reader.count(['20'], 100, 102, [])).toBe(1);
  const select = read.mock.calls.find(([, query]) => query.startsWith('SELECT rowid'))!;
  const plan = sql.prepare(`EXPLAIN QUERY PLAN ${select[1]}`).all(...select[2]!);
  expect(JSON.stringify(plan)).toContain('conv_time');
  const old = await reader.page(
    100,
    102,
    { time: 100, source: null, id: '1', indexCol: '40040' },
    2,
    false,
    '20',
  );
  expect(old.items.map((row) => row.id)).toEqual(['2', '3']);
  expect(old.cursor?.conv).toBeUndefined();
});
it('大范围过滤转为元数据续查，不拼接巨量 SQL 参数', async () => {
  const { reader, nt } = fixture(true);
  const spy = vi.spyOn(nt, 'executeSql');
  expect(
    await reader.count(
      Array.from({ length: 10000 }, () => '10'),
      100,
      102,
      [],
    ),
  ).toBeNull();
  expect(spy).not.toHaveBeenCalled();
});
it.each([true, false])('扫描数量来自实际读取行，不为进度增加 COUNT（索引=%s）', async (indexed) => {
  const { reader, nt } = fixture(indexed);
  const spy = vi.spyOn(nt, 'executeSql');
  const page = await reader.page(100, 102, undefined, 2);
  expect(page.scanned).toBe(2);
  expect(spy.mock.calls.some(([, sql]) => sql.includes('COUNT(*)'))).toBe(false);
});

it('群聊按发送者过滤时同时匹配 UID 与 UIN 并跨批推进游标，私聊不受发送者过滤限制', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weq-calendar-sender-'));
  roots.push(root);
  const path = join(root, 'msg.db');
  const sql = fixtureDb(path);
  sql.exec(`CREATE TABLE group_msg_table("40001" INTEGER PRIMARY KEY,"40003" INTEGER,"40050" INTEGER,"40027" INTEGER,"40040" INTEGER,"40020" TEXT,"40033" INTEGER);
    CREATE INDEX g_time ON group_msg_table("40050","40040");
    INSERT INTO group_msg_table VALUES
      (1,1,100,10,0,'u_other',20001),
      (2,2,100,10,0,'u_target',10002),
      (3,3,101,10,0,'',10002),
      (4,4,101,10,0,'10',0);
    CREATE TABLE c2c_msg_table("40001" INTEGER PRIMARY KEY,"40003" INTEGER,"40050" INTEGER,"40021" TEXT,"40040" INTEGER,"40020" TEXT,"40033" INTEGER);
    CREATE INDEX c_time ON c2c_msg_table("40050","40040");
    INSERT INTO c2c_msg_table VALUES(10,1,100,'u_target',1,'u_self',10001),(11,2,101,'u_target',0,'u_target',10002);`);
  const nt = createSqliteStub();
  const qq = new QqDb(nt, { dbPath: path });
  const groupReader = new CalendarMetadataDb(qq, 'group_msg_table');
  const c2cReader = new CalendarMetadataDb(qq, 'c2c_msg_table');
  const sender = { uid: 'u_target', uin: '10002' };
  expect(await groupReader.count(['10'], 100, 102, [], sender)).toBe(2);
  expect(await groupReader.count(['10'], 100, 102, ['3'], sender)).toBe(1);
  const page = await groupReader.page(100, 102, undefined, 1, false, undefined, sender);
  expect(page.items.map((item) => item.id)).toEqual(['2', '3']);
  expect(page.done).toBe(true);
  expect(await c2cReader.count(['u_target'], 100, 102, [], sender)).toBe(2);
  const c2cPage = await c2cReader.page(100, 102, undefined, 10, false, undefined, sender);
  expect(c2cPage.items.map((item) => item.id)).toEqual(['10', '11']);
});

it('listUserGroupCodes 支持含已退群与按 UID/UIN 发现全部群号', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weq-calendar-member-groups-'));
  roots.push(root);
  const path = join(root, 'group.db');
  const sql = fixtureDb(path);
  sql.exec(`CREATE TABLE group_member3("60001" INTEGER,"1000" TEXT,"1002" INTEGER,"64016" INTEGER);
    INSERT INTO group_member3 VALUES
      (101,'u_target',10002,0),
      (102,'u_target',0,1),
      (103,'',10002,1),
      (104,'u_other',20003,0);`);
  const db = new GroupMemberDb(createSqliteStub(), { dbPath: path });
  expect((await db.listUserGroupCodes('u_target', '10002', true)).sort()).toEqual([
    '101',
    '102',
    '103',
  ]);
  expect((await db.listUserGroupCodes('u_target', '10002', false)).sort()).toEqual(['101']);
});

it('匹配现行 (40050,40013) 年度覆盖索引并兼容单列 40050；索引变更时通知上层重置旧游标', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weq-calendar-src-index-'));
  roots.push(root);
  const path = join(root, 'msg.db');
  const sql = fixtureDb(path);
  sql.exec(`CREATE TABLE c2c_msg_table("40001" INTEGER PRIMARY KEY,"40003" INTEGER,"40050" INTEGER,"40021" TEXT,"40040" INTEGER,"40013" INTEGER);
    CREATE INDEX weq_annual_sendtime_src_c2c ON c2c_msg_table("40050","40013");
    INSERT INTO c2c_msg_table VALUES
      (1,1,100,'u_a',0,0),
      (2,2,100,'u_a',1,NULL),
      (3,3,100,'u_a',0,1),
      (4,4,101,'u_b',0,2);`);
  const nt = createSqliteStub();
  const reader = new CalendarMetadataDb(new QqDb(nt, { dbPath: path }), 'c2c_msg_table');
  expect(await reader.count(['u_a'], 100, 102, [])).toBe(3);

  const spy = vi.spyOn(nt, 'executeSql');
  let cursor: CalendarCursor | undefined;
  const ids: string[] = [];
  for (;;) {
    const page = await reader.page(100, 102, cursor, 1);
    ids.push(...page.items.map((row) => row.id));
    expect(page.cursor?.indexCol).toBe('40013');
    cursor = page.cursor;
    if (page.done) break;
  }
  expect(ids).toEqual(['2', '1', '3', '4']);
  const select = spy.mock.calls.find(([, query]) => query.startsWith('SELECT rowid'))!;
  const plan = sql.prepare(`EXPLAIN QUERY PLAN ${select[1]}`).all(...select[2]!);
  expect(JSON.stringify(plan)).toContain('weq_annual_sendtime_src_c2c');

  // 旧游标缺少 indexCol（无法区分 rowid 与已删除的 40040 索引）时必须请求重置，不沿旧路径漏计或重计。
  const stale = await reader.page(100, 102, { id: '1', time: 50, source: null }, 2);
  expect(stale).toEqual({ items: [], cursor: undefined, done: false, scanned: 0, reset: true });
  const unindexedPath = join(root, 'unindexed.db');
  fixtureDb(unindexedPath).exec(
    `CREATE TABLE c2c_msg_table("40001" INTEGER PRIMARY KEY,"40003" INTEGER,"40050" INTEGER,"40021" TEXT);
     INSERT INTO c2c_msg_table VALUES (1,1,100,'u_a'),(2,2,100,'u_a');`,
  );
  const unindexedReader = new CalendarMetadataDb(
    new QqDb(createSqliteStub(), { dbPath: unindexedPath }),
    'c2c_msg_table',
  );
  expect(await unindexedReader.page(100, 102, { id: '1', time: 100, source: null }, 2)).toEqual({
    items: [],
    cursor: undefined,
    done: false,
    scanned: 0,
    reset: true,
  });
  const rowidPage = await unindexedReader.page(
    100,
    102,
    { id: '1', time: 100, source: null, indexCol: 'rowid' },
    2,
  );
  expect(rowidPage.reset).toBeUndefined();
  expect(rowidPage.items.map((row) => row.id)).toEqual(['2']);
  expect(rowidPage.cursor?.indexCol).toBe('rowid');

  // 单列 (40050) 索引也能用于计数与有序分页。
  const singlePath = join(root, 'single.db');
  const singleSql = fixtureDb(singlePath);
  singleSql.exec(`CREATE TABLE c2c_msg_table("40001" INTEGER PRIMARY KEY,"40003" INTEGER,"40050" INTEGER,"40021" TEXT);
    CREATE INDEX c2c_time_only ON c2c_msg_table("40050");
    INSERT INTO c2c_msg_table VALUES (1,1,100,'u_a'),(2,2,100,'u_a'),(3,3,101,'u_b');`);
  const singleReader = new CalendarMetadataDb(
    new QqDb(createSqliteStub(), { dbPath: singlePath }),
    'c2c_msg_table',
  );
  expect(await singleReader.count(['u_a'], 100, 102, [])).toBe(2);
  const singlePage1 = await singleReader.page(100, 102, undefined, 2);
  expect(singlePage1.cursor?.indexCol).toBe('40050');
  const singlePage2 = await singleReader.page(100, 102, singlePage1.cursor, 2);
  expect([...singlePage1.items, ...singlePage2.items].map((row) => row.id)).toEqual([
    '1',
    '2',
    '3',
  ]);
});
