import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { GroupMsgDb, C2cMsgDb } from '@weq/db';
import { fixtureDb, createSqliteStub, closeAllFixtureDbs } from '@weq/testkit';

let dir = '';
afterEach(() => {
  closeAllFixtureDbs();
  if (dir) rmSync(dir, { recursive: true, force: true });
});
function fixture() {
  dir = mkdtempSync(join(tmpdir(), 'weq-browse-'));
  const path = join(dir, 'nt_msg.db');
  const sql = fixtureDb(path);
  for (const table of ['group_msg_table', 'c2c_msg_table']) {
    sql.exec(
      `CREATE TABLE ${table} ("40001" INTEGER,"40002" INTEGER,"40003" INTEGER,"40005" INTEGER,"40011" INTEGER,"40012" INTEGER,"40020" TEXT,"40021" TEXT,"40027" TEXT,"40030" INTEGER,"40033" INTEGER,"40050" INTEGER,"40062" BLOB,"40800" BLOB,"40801" BLOB)`,
    );
    const add = sql.prepare(
      `INSERT INTO ${table} ("40001","40003","40020","40021","40027","40033","40050") VALUES(?,?,?,?,?,?,?)`,
    );
    sql.exec(`ALTER TABLE ${table} ADD COLUMN "40013" INTEGER DEFAULT 0`);
    // 私聊专用：带 40002（random）/ 40005（client sequence）的行，用来钉住列映射
    // 不错位 —— SELECT_COLUMNS 是按位置索引的，新列只能追加在末尾。
    const addIds = sql.prepare(
      `INSERT INTO ${table} ("40001","40002","40003","40005","40020","40021","40027","40033","40050") VALUES(?,?,?,?,?,?,?,?,?)`,
    );
    const midnight = Date.parse('2026-10-15T00:00:00+08:00') / 1000;
    // 单独一个会话（'888'），免得改动上面那批既有断言用的行序。
    addIds.run(8, 424242, 13, 6851, 'u_bob', 'u_peer2', '888', 456, midnight + 2);
    addIds.run(9, 0, 14, null, 'u_bob', 'u_peer2', '888', 456, midnight + 3);
    add.run(1, 10, 'u_alice', 'u_peer', '777', 123, midnight - 1);
    add.run(2, 11, 'u_alice', 'u_peer', '777', 123, midnight);
    add.run(3, 11, 'u_bob', 'u_peer', '777', 456, midnight);
    add.run(4, 0, 'u_alice', 'u_peer', '777', 123, midnight + 1);
    add.run(5, 12, 'u_alice', 'u_other', '999', 123, midnight);
    add.run(6, 0, 'u_alice', 'u_peer', '777', 123, null);
    add.run(7, 0, 'u_alice', 'u_peer', '777', 123, null);
  }
  const groupBinding = createSqliteStub();
  return {
    sql,
    groupBinding,
    group: new GroupMsgDb(groupBinding, { dbPath: path }),
    c2c: new C2cMsgDb(createSqliteStub(), { dbPath: path }),
  };
}
it('多群日期统计复用本地时间索引，并保留群和发送者筛选', async () => {
  const { group, groupBinding, sql } = fixture();
  const startTime = Date.parse('2026-10-15T00:00:00+08:00') / 1000;
  const opts = { startTime, endTime: startTime, senderUid: 'u_alice' };
  expect(await group.countByGroups(['777', '999'], opts)).toEqual({ '777': 1, '999': 1 });
  sql.exec('CREATE INDEX "date "" index" ON group_msg_table ("40050", "40027")');
  const execute = vi.spyOn(groupBinding, 'executeSql');
  expect(await group.countByGroups(['777', '999'], opts)).toEqual({ '777': 1, '999': 1 });
  expect(execute.mock.calls.some(([, query]) => query.includes('INDEXED BY "date "" index"'))).toBe(
    true,
  );
});
it('占位发送者（40020 写成群号）不进任何发言人统计', async () => {
  const { group, sql } = fixture();
  // QQ 删除/撤回留下的是占位行：40020 直接写成群号，40033 = 0，40800 为空。
  // 这类行不是人，任何「谁发过言」的聚合都不能把它算成发言人。
  sql.exec(
    `INSERT INTO group_msg_table ("40001","40003","40020","40027","40033","40050") VALUES (20,13,'777','777',0,NULL)`,
  );
  const identities = await group.listSenderIdentities('777');
  expect(identities.some((row) => row.uid === '777')).toBe(false);
  expect(identities).toHaveLength(2);
  expect(await group.countBySenders('777')).toEqual({ u_alice: 5, u_bob: 1 });
  const timeline = await group.browseSenderTimeline('777', {}, undefined, 100);
  expect(timeline.some((row) => row.uid === '777')).toBe(false);
});
it('calendar groups by Beijing date and never leaks another conversation', async () => {
  const { group, c2c } = fixture();
  expect(await group.calendar('777')).toEqual([
    { day: '2026-10-14', count: 1 },
    { day: '2026-10-15', count: 3 },
  ]);
  expect(await c2c.calendar({ uid: 'u_peer' })).toEqual(await group.calendar('777'));
});
it('按自然日分批读取计数，边界上的消息只统计一次', async () => {
  const { group, c2c } = fixture();
  const start = Date.parse('2026-10-15T00:00:00+08:00') / 1000;
  expect(await group.calendar('777', { start: start - 86400, end: start - 1 })).toEqual([
    { day: '2026-10-14', count: 1 },
  ]);
  expect(await c2c.calendar({ uid: 'u_peer' }, { start, end: start + 86399 })).toEqual([
    { day: '2026-10-15', count: 3 },
  ]);
});
it('date boundary uses chronological time and reports no usable seq explicitly', async () => {
  const { group } = fixture();
  const start = Date.parse('2026-10-15T00:00:00+08:00') / 1000;
  expect((await group.boundary('777', false, { start, end: start + 86399 }))?.msgId).toBe('2');
  expect((await group.boundary('777', true))?.msgId).toBe('3');
  expect(await group.boundary('777', false, { start: start + 1 })).toBeNull();
});
it('browse cursor handles same-time/same-seq rows without skipping and includes seqless records', async () => {
  const { group } = fixture();
  const first = await group.browse('777', {}, undefined, 2);
  expect(first.map((row) => String(row.message.msgId))).toEqual(['4', '3']);
  const last = first[1]!;
  const next = await group.browse(
    '777',
    {},
    { time: Number(last.message.sendTime), rowId: last.rowId },
    2,
  );
  expect(next.map((row) => String(row.message.msgId))).toEqual(['2', '1']);
  const lastNext = next[1]!;
  const undated = await group.browse(
    '777',
    {},
    { time: Number(lastNext.message.sendTime), rowId: lastNext.rowId },
    1,
  );
  expect(undated.map((row) => String(row.message.msgId))).toEqual(['7']);
  expect(
    (await group.browse('777', {}, { time: 0, rowId: undated[0]!.rowId }, 1)).map((row) =>
      String(row.message.msgId),
    ),
  ).toEqual(['6']);
});
it('sender UID/UIN and inclusive date bounds combine using bound SQL parameters', async () => {
  const { group, c2c } = fixture();
  const start = Date.parse('2026-10-15T00:00:00+08:00') / 1000;
  const filter = { start, end: start, sender: '123' };
  expect((await group.browse('777', filter)).map((row) => String(row.message.msgId))).toEqual([
    '2',
  ]);
  expect(
    (await c2c.browse({ uid: 'u_peer' }, { ...filter, sender: 'u_alice' })).map((row) =>
      String(row.message.msgId),
    ),
  ).toEqual(['2']);
  expect(await group.browse('777', { sender: "123' OR 1=1 --" })).toEqual([]);
});

it('日期页可走普通复合时间索引，空时间与零时间的跨页顺序保持一致', async () => {
  const { group, groupBinding, sql } = fixture();
  const time = Date.parse('2026-10-15T00:00:00+08:00') / 1000;
  sql.exec(`CREATE INDEX by_conversation_time ON group_msg_table ("40027", "40050");
    INSERT INTO group_msg_table ("40001","40027","40050") VALUES (21,'777',0),(22,'777',-1);`);
  const execute = vi.spyOn(groupBinding, 'executeSql');
  const first = await group.browse('777', { start: time - 1, end: time + 1 }, undefined, 2);
  const anchor = first[1]!;
  const remaining = await group.browse(
    '777',
    { start: time - 1, end: time + 1 },
    {
      time: anchor.message.sendTime,
      rowId: anchor.rowId,
    },
  );
  expect([...first, ...remaining].map(({ message }) => message.msgId)).toEqual([4n, 3n, 2n, 1n]);
  const [, statement, params] = execute.mock.calls.at(-1)!;
  const plan = sql.prepare(`EXPLAIN QUERY PLAN ${statement}`).all(...(params ?? []));
  expect(
    plan.some(({ detail }) => String(detail).includes('COVERING INDEX by_conversation_time')),
  ).toBe(true);

  const rowId = (id: number) =>
    String(sql.prepare('SELECT rowid FROM group_msg_table WHERE "40001"=?').get(id)?.rowid);
  const undated = await group.browse('777', {}, { time: 0, rowId: rowId(21) }, 4);
  expect(undated.map(({ message }) => message.msgId)).toEqual([7n, 6n, 22n]);
  const newer = await group.browse('777', {}, { time: 0, rowId: rowId(7) }, 3, 'newer');
  expect(newer.map(({ message }) => message.msgId)).toEqual([21n, 1n, 2n]);
});

it('无日期筛选时按普通时间索引定位游标，双向翻页合并空时间和零时间', async () => {
  const { group, groupBinding, sql } = fixture();
  sql.exec(`CREATE INDEX by_conversation_time ON group_msg_table ("40027","40050");
    INSERT INTO group_msg_table ("40001","40027","40020","40050") VALUES
      (11,'777','u_alice',0),(12,'777','u_alice',NULL),(13,'777','u_alice',-1),
      (14,'777','u_alice',0),(15,'777','u_alice',-2),(16,'777','u_bob',NULL),
      (17,'999','u_alice',NULL);`);
  const execute = vi.spyOn(groupBinding, 'executeSql');
  await group.browse('777', {}, { time: 1, rowId: '1' }, 2);
  const [, statement, params] = execute.mock.calls.at(-1)!;
  const plan = sql.prepare(`EXPLAIN QUERY PLAN ${statement}`).all(...(params ?? []));
  expect(plan.some(({ detail }) => /by_conversation_time.*40050</.test(String(detail)))).toBe(true);

  const older = [4n, 2n, 1n, 14n, 12n, 11n, 7n, 6n, 13n, 15n];
  for (const direction of ['older', 'newer'] as const) {
    const expected = direction === 'older' ? older : [...older].reverse();
    let cursor: { time: bigint; rowId: string } | undefined;
    for (let offset = 0; offset <= expected.length; offset += 2) {
      const page = await group.browse('777', { sender: 'u_alice' }, cursor, 2, direction);
      expect(page.map(({ message }) => message.msgId)).toEqual(expected.slice(offset, offset + 2));
      const last = page.at(-1);
      if (last) cursor = { time: last.message.sendTime, rowId: last.rowId };
    }
  }
});

it('QQ 号和 UID 可同时匹配多个发送者，并保留会话及时间条件', async () => {
  const { group, c2c } = fixture();
  const start = Date.parse('2026-10-15T00:00:00+08:00') / 1000;
  const filter = { start, end: start, senders: ['123', 'u_bob'] };
  expect((await group.browse('777', filter)).map(({ message }) => String(message.msgId))).toEqual([
    '3',
    '2',
  ]);
  expect(
    (await c2c.browse({ uid: 'u_peer' }, filter)).map(({ message }) => String(message.msgId)),
  ).toEqual(['3', '2']);
  expect(await group.browse('777', { senders: ['u_missing'] })).toEqual([]);
});
it('正序浏览按时间与行号完整翻页，不遗漏空序号或同时间记录', async () => {
  const { c2c, group } = fixture();
  const first = await c2c.browse({ uid: 'u_peer' }, {}, undefined, 2, 'newer');
  expect(first.map((row) => String(row.message.msgId))).toEqual(['6', '7']);
  const last = first.at(-1)!;
  const second = await c2c.browse(
    { uid: 'u_peer' },
    {},
    { time: Number(last.message.sendTime), rowId: last.rowId },
    2,
    'newer',
  );
  expect(second.map((row) => String(row.message.msgId))).toEqual(['1', '2']);
  const anchor = second.at(-1)!;
  expect(
    (
      await group.browse(
        '777',
        {},
        { time: Number(anchor.message.sendTime), rowId: anchor.rowId },
        2,
        'newer',
      )
    ).map((row) => String(row.message.msgId)),
  ).toEqual(['3', '4']);
  const timeline = await group.browseSenderTimeline('777', {}, undefined, 2);
  expect(timeline.map((row) => row.rowId)).toEqual(first.map((row) => row.rowId));
  const midnight = Date.parse('2026-10-15T00:00:00+08:00') / 1000;
  expect(await group.countBySenders('777', { start: midnight, end: midnight })).toEqual({
    u_alice: 1,
    u_bob: 1,
  });
});

it('私聊行把 40005 映射成 clientSeq，且不挤动 40002/40801 的位置', async () => {
  const { c2c } = fixture();
  const rows = await c2c.listLatest({ uid: 'u_peer2' }, 20);
  const withIds = rows.find((row) => row.msgId === 8n);
  expect(withIds?.msgSeq).toBe(13n);
  // 列是追加在 SELECT_COLUMNS 末尾的：位置错一格就会把 random / 装扮串成别的字段。
  expect(withIds?.clientSeq).toBe(6851n);
  expect(withIds?.msgRandom).toBe(424242n);
  expect(withIds?.decoration).toBeUndefined();
  expect(withIds?.sendType).toBe(0n);
  // 没有该列的老行不受影响：clientSeq 缺席（0n）而不是填到别人的值。
  expect(rows.find((row) => row.msgId === 9n)?.clientSeq).toBe(0n);
});

it('dailyDigestStats 一次聚合全天群聊与私聊统计及北京小时分布', async () => {
  const { group, c2c } = fixture();
  const start = Date.parse('2026-10-15T00:00:00+08:00') / 1000;
  const end = start + 86400;

  const gStats = await group.dailyDigestStats(start, end, { senderUid: 'u_alice' });
  expect(gStats.groups).toEqual([
    { groupCode: '777', total: 3, myCount: 2, lastSec: start + 1 },
    { groupCode: '888', total: 2, myCount: 0, lastSec: start + 3 },
    { groupCode: '999', total: 1, myCount: 1, lastSec: start },
  ]);
  expect(gStats.hourlyMine).toEqual([{ hour: 0, count: 3, firstSec: start, lastSec: start + 1 }]);

  const cStats = await c2c.dailyDigestStats(start, end, { senderUid: 'u_alice' });
  expect(cStats.peers).toEqual([
    { peerUid: 'u_other', total: 1, myCount: 1, lastSec: start },
    { peerUid: 'u_peer', total: 3, myCount: 2, lastSec: start + 1 },
    { peerUid: 'u_peer2', total: 2, myCount: 0, lastSec: start + 3 },
  ]);
});

function largeStaticGroup() {
  const { sql, group, groupBinding } = fixture();
  sql.exec(`
    ALTER TABLE group_msg_table ADD COLUMN "40058" INTEGER;
    CREATE INDEX "day "" key" ON group_msg_table ("40027", "40058");
    CREATE INDEX seq ON group_msg_table ("40027", "40003");
    WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i < 4300)
    INSERT INTO group_msg_table ("40001","40027","40003","40020","40050","40058")
    SELECT 9007199254740992+i,'444',i,'u_a',1700000000+i/3,i/300 FROM seq;
    INSERT INTO group_msg_table ("40001","40027","40003","40020","40050","40058") VALUES
      (7001,'444',4,'u_b',1700001433,-5),(7002,'444',5,'u_b',1700001433,0),
      (7003,'444',0,'u_b',NULL,1),(7004,'444',0,'u_b',0,1),
      (7005,'444',2,'u_b',-1,NULL);
  `);
  return {
    sql,
    group,
    groupBinding,
    indexed: new GroupMsgDb(groupBinding, {
      dbPath: join(dir, 'nt_msg.db'),
      staticTimeIndex: () => true,
    }),
  };
}

it('静态群按真实时间摘要收窄索引；跨日期键的同秒消息、错位键和空时间在双向分页中不重不漏', async () => {
  const { group, indexed, groupBinding, sql } = largeStaticGroup();
  const execute = vi.spyOn(groupBinding, 'executeSql');
  for (const direction of ['older', 'newer'] as const) {
    const all = await group.browseRows('444', {}, undefined, 5000, direction);
    const ids: string[] = [];
    let cursor: { time: bigint; rowId: string } | undefined;
    for (let i = 0; i < all.length; i += 413) {
      const page = await indexed.browseRows('444', {}, cursor, 413, direction);
      ids.push(...page.map((row) => row.rowId));
      const last = page.at(-1)!;
      cursor = { time: last.time, rowId: last.rowId };
    }
    expect(ids).toEqual(all.map((row) => row.rowId));
  }
  const bounds = { start: 1700001432, end: 1700001433 };
  expect(await indexed.calendar('444', bounds)).toEqual(await group.calendar('444', bounds));
  expect(await indexed.boundary('444', true, bounds)).toEqual(
    await group.boundary('444', true, bounds),
  );
  expect(await indexed.browseAnalysisHeaders('444', bounds)).toEqual(
    await group.browseAnalysisHeaders('444', bounds),
  );
  expect(await indexed.browseSenderTimeline('444', bounds)).toEqual(
    await group.browseSenderTimeline('444', bounds),
  );
  expect(await indexed.browse('444', { ...bounds, sender: 'u_b' })).toEqual(
    await group.browse('444', { ...bounds, sender: 'u_b' }),
  );
  expect(execute.mock.calls.filter(([, q]) => q.includes('GROUP BY "40058"'))).toHaveLength(1);
  const [, sqlText, values] = execute.mock.calls.find(([, q]) => q.includes('"40058" IN'))!;
  const plan = sql.prepare(`EXPLAIN QUERY PLAN ${sqlText}`).all(...(values ?? []));
  expect(plan.some((row) => String(row.detail).includes('40027=? AND 40058=?'))).toBe(true);
});

it('静态大群按灰条命中数裁剪日期桶，普通消息满页不截断稀疏的入群历史', async () => {
  const { indexed, group, sql, groupBinding } = largeStaticGroup();
  sql.exec(`UPDATE group_msg_table SET "40011"=5
    WHERE "40027"='444' AND ("40003" IN (880,881,882,1802,3500) OR "40050" IS NULL)`);
  const query = vi.spyOn(groupBinding, 'executeSql');
  for (const direction of ['older', 'newer'] as const) {
    for (const filter of [{ grayTipsOnly: true, start: 1 }, { grayTipsOnly: true }]) {
      const expected = await group.browseRows('444', filter, undefined, 100, direction);
      expect(expected).toHaveLength(filter.start ? 5 : 6);
      const actual: string[] = [];
      let cursor: { time: bigint; rowId: string } | undefined;
      for (let i = 0; i < 4; i++) {
        const rows = await indexed.browseRows('444', filter, cursor, 2, direction);
        if (!rows.length) break;
        actual.push(...rows.map((row) => row.rowId));
        const last = rows.at(-1)!;
        cursor = { time: last.time, rowId: last.rowId };
      }
      expect(actual).toEqual(expected.map((row) => row.rowId));
    }
  }
  expect(query.mock.calls.filter(([, q]) => q.includes('GROUP BY "40058"'))).toHaveLength(1);
  expect(
    query.mock.calls.some(([, q]) => q.includes('"40058" IN') && q.includes('"40011"=5')),
  ).toBe(true);
});

it('静态群并发查询合并摘要；WAL 追加后重算，新日期键的记录可以被找到', async () => {
  const { groupBinding, indexed, sql } = largeStaticGroup();
  sql.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA user_version=1;');
  const execute = vi.spyOn(groupBinding, 'executeSql');
  const bounds = { start: 1800000000, end: 1800000001 };
  const [rows, days] = await Promise.all([
    indexed.browseRows('444', bounds),
    indexed.calendar('444', bounds),
  ]);
  expect([rows, days]).toEqual([[], []]);
  expect(execute.mock.calls.filter(([, q]) => q.includes('GROUP BY "40058"'))).toHaveLength(1);
  sql.exec(
    `INSERT INTO group_msg_table ("40001","40027","40003","40050","40058") VALUES (8000,'444',1,1800000000,78)`,
  );
  expect((await indexed.browse('444', bounds)).map((row) => row.message.msgId)).toEqual([8000n]);
  expect(execute.mock.calls.filter(([, q]) => q.includes('GROUP BY "40058"'))).toHaveLength(2);
});

it('缺日期列、已有会话时间索引或摘要读取失败时，静态群仍可按原条件读消息', async () => {
  const { groupBinding, sql } = fixture();
  const indexed = new GroupMsgDb(groupBinding, {
    dbPath: join(dir, 'nt_msg.db'),
    staticTimeIndex: () => true,
  });
  const execute = vi.spyOn(groupBinding, 'executeSql');
  expect(await indexed.browseRows('777', {})).toHaveLength(6);
  sql.exec(
    'ALTER TABLE group_msg_table ADD COLUMN "40058" INTEGER; CREATE INDEX day ON group_msg_table ("40027","40058"); CREATE INDEX time ON group_msg_table ("40027","40050");',
  );
  expect(await indexed.browseRows('777', {})).toHaveLength(6);
  expect(execute.mock.calls.every(([, q]) => !q.includes('INDEXED BY'))).toBe(true);
  execute.mockRejectedValueOnce(new Error('探测失败'));
  expect(await indexed.browseRows('888', {})).toHaveLength(2);
});

it('扫描到取页之间源库发生变化时，按完整条件重查，不返回旧摘要裁剪的结果', async () => {
  const { indexed, groupBinding, sql } = largeStaticGroup();
  const execute = groupBinding.executeSql.bind(groupBinding);
  let changed = false;
  vi.spyOn(groupBinding, 'executeSql').mockImplementation(async (path, q, params) => {
    if (!changed && q.includes('"40058" IN')) {
      changed = true;
      sql.exec(
        `INSERT INTO group_msg_table ("40001","40027","40003","40050","40058") VALUES (8200,'444',1,1800000000,122)`,
      );
    }
    return execute(path, q, params);
  });
  expect((await indexed.browse('444', {}, undefined, 1))[0]!.message.msgId).toBe(8200n);
  expect(changed).toBe(true);
});

it('按发送者浏览支持 UID 与 UIN 并集，且仅在显式开启时召回缺发送者列的灰条候选', async () => {
  const { group, sql } = fixture();
  const base = Date.parse('2026-10-16T00:00:00+08:00') / 1000;
  sql.exec(`
    INSERT INTO group_msg_table ("40001","40003","40011","40012","40020","40027","40033","40050") VALUES
      (301, 20, 2, 1, '', '777', 123, ${base}),
      (302, 21, 5, 4, '', '777', 0, ${base + 1}),
      (303, 22, 5, 1, '777', '777', 0, ${base + 2}),
      (304, 23, 5, 1, 'u_bob', '777', 456, ${base + 3});
  `);
  // 默认不召回无发送者列灰条，但同时匹配 UID 与 UIN（含 40020 为空仅含 40033 的旧消息）
  const plain = await group.browse('777', {
    sender: 'u_alice',
    senderUin: '123',
    start: base,
    end: base + 10,
  });
  expect(plain.map((row) => String(row.message.msgId))).toEqual(['301']);

  // 显式开启 includeUnattributedGrayTips 时召回 40011=5 且 40020 为空/群号的候选，但不混入他人灰条
  const withGrayTips = await group.browse('777', {
    sender: 'u_alice',
    senderUin: '123',
    start: base,
    end: base + 10,
    includeUnattributedGrayTips: true,
  });
  expect(withGrayTips.map((row) => String(row.message.msgId))).toEqual(['303', '302', '301']);
});
