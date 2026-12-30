import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { C2cMsgDb, GroupMsgDb, withDatabaseSignal } from '@weq/db';
import { closeAllFixtureDbs, createSqliteStub, fixtureDb } from '@weq/testkit';

function varint(value: number): number[] {
  const bytes: number[] = [];
  let v = value >>> 0;
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v > 0) byte |= 0x80;
    bytes.push(byte);
  } while (v > 0);
  return bytes;
}

function fieldVarint(tag: number, value: number): number[] {
  return [...varint((tag << 3) | 0), ...varint(value)];
}

function fieldLen(tag: number, payload: number[]): number[] {
  return [...varint((tag << 3) | 2), ...varint(payload.length), ...payload];
}

function wrap40801(...entries: number[][]): Uint8Array {
  return Uint8Array.from(entries.flatMap((entry) => fieldLen(40801, entry)));
}

let root = '';
afterEach(() => {
  closeAllFixtureDbs();
  if (root) {
    rmSync(root, { recursive: true, force: true });
    root = '';
  }
});

describe('tallyClientClusters 离线 40801 参考端簇聚合', () => {
  it('按好友聚合私聊 2/1 并按合并分项聚合群聊 2/1 与 9/33，排除本人发送与图片/转发', async () => {
    root = mkdtempSync(join(tmpdir(), 'weq-device-tally-'));
    const dbPath = join(root, 'msg.db');
    const sql = fixtureDb(dbPath);
    sql.exec(`
      CREATE TABLE c2c_msg_table (
        "40021" TEXT,
        "40003" INTEGER, "40005" INTEGER, "40800" BLOB,
        "40011" INTEGER,
        "40012" INTEGER,
        "40013" INTEGER,
        "40050" INTEGER,
        "40801" BLOB
      );
      CREATE TABLE group_msg_table (
        "40011" INTEGER,
        "40012" INTEGER,
        "40013" INTEGER,
        "40050" INTEGER,
        "40801" BLOB
      );
    `);

    const c2cAndroid = wrap40801([
      ...fieldVarint(41511, 0),
      ...fieldVarint(41512, 0),
      ...fieldVarint(41523, 1),
    ]);
    const c2cIos = wrap40801([...fieldVarint(41511, 0), ...fieldVarint(41512, 0)]);
    const c2cDesktop = wrap40801([...fieldVarint(41511, 0)]);

    const insertC2c = sql.prepare(
      'INSERT INTO c2c_msg_table ("40021","40011","40012","40013","40050","40801") VALUES (?,?,?,?,?,?)',
    );
    insertC2c.run('u_a', 2, 1, 0, 1000, c2cAndroid);
    insertC2c.run('u_a', 2, 1, 0, 1010, c2cAndroid);
    insertC2c.run('u_a', 2, 1, 0, 1020, c2cDesktop);
    insertC2c.run('u_b', 2, 1, 0, 1030, c2cIos);
    // 与普通文本共享完全相同的装扮，聚合时也必须单独判断。
    const special = sql.prepare('INSERT INTO c2c_msg_table VALUES (?,?,?,?,2,1,0,1031,?)');
    special.run('u_a', 1, 1, null, c2cDesktop);
    special.run(
      'u_a',
      42,
      56,
      Uint8Array.from(
        fieldLen(40800, fieldLen(45101, [...Buffer.from('[闪照]请使用新版手机QQ查看闪照。')])),
      ),
      c2cDesktop,
    );
    // 本人发送、图片和超窗行必须排除
    insertC2c.run('u_a', 2, 1, 1, 1040, c2cAndroid);
    insertC2c.run('u_a', 2, 2, 0, 1050, c2cAndroid);
    insertC2c.run('u_b', 2, 1, 0, 9999, c2cIos);

    const badge = fieldVarint(41502, 2);
    const groupAndroid = wrap40801(badge, [
      ...fieldVarint(41502, 0),
      ...fieldVarint(41511, 0),
      ...fieldVarint(41512, 0),
      ...fieldVarint(41521, 0),
      ...fieldVarint(41532, 0),
    ]);
    const groupIos41532 = wrap40801(badge, [
      ...fieldVarint(41502, 0),
      ...fieldVarint(41511, 0),
      ...fieldVarint(41512, 0),
      ...fieldVarint(41532, 0),
    ]);
    const groupDesktop = wrap40801(badge, [...fieldVarint(41502, 0), ...fieldVarint(41531, 0)]);
    const groupIos = wrap40801(
      badge,
      [41511, 41512, 41528].flatMap((t) => fieldVarint(t, 0)),
    );
    const groupPc = wrap40801(
      badge,
      [41528, 41531].flatMap((t) => fieldVarint(t, 0)),
    );
    const groupBot = wrap40801(badge, [
      ...fieldVarint(41502, 22),
      ...fieldLen(52346, fieldVarint(29101, 1)),
    ]);

    const insertGroup = sql.prepare(
      'INSERT INTO group_msg_table ("40011","40012","40013","40050","40801") VALUES (?,?,?,?,?)',
    );
    insertGroup.run(2, 1, 0, 1000, groupAndroid);
    insertGroup.run(9, 33, 0, 1010, groupIos41532);
    insertGroup.run(2, 1, 0, 1020, groupDesktop);
    insertGroup.run(2, 1, 0, 1030, groupBot);
    for (const blob of [groupIos, groupPc]) {
      insertGroup.run(2, 1, 0, 1031, blob);
      insertGroup.run(9, 33, 0, 1032, blob);
    }
    // 排除图片/表情包/本人发送
    insertGroup.run(2, 2, 0, 1040, groupDesktop);
    insertGroup.run(2, 4096, 0, 1050, groupDesktop);
    insertGroup.run(2, 1, 2, 1060, groupAndroid);

    const nt = createSqliteStub();
    const c2c = new C2cMsgDb(nt, { dbPath });
    const group = new GroupMsgDb(nt, { dbPath });

    const c2cResult = await c2c.tallyClientClusters({ startTime: 500, endTime: 5000 });
    expect(c2cResult.totals).toEqual({ android: 2, ios: 1, desktop: 1, bot: 0 });
    expect(c2cResult.peers).toEqual(
      expect.arrayContaining([
        { peerUid: 'u_a', android: 2, ios: 0, desktop: 1, bot: 0 },
        { peerUid: 'u_b', android: 0, ios: 1, desktop: 0, bot: 0 },
      ]),
    );

    const groupResult = await group.tallyClientClusters({ startTime: 500, endTime: 5000 });
    expect(groupResult.totals).toEqual({ android: 1, ios: 1, desktop: 1, bot: 1 });
  });

  it('缺少 40013 列时安全返回空统计', async () => {
    root = mkdtempSync(join(tmpdir(), 'weq-device-tally-legacy-'));
    const dbPath = join(root, 'msg.db');
    const sql = fixtureDb(dbPath);
    sql.exec(`
      CREATE TABLE c2c_msg_table (
        "40021" TEXT,
        "40011" INTEGER,
        "40012" INTEGER,
        "40050" INTEGER,
        "40801" BLOB
      );
    `);
    const nt = createSqliteStub();
    const c2c = new C2cMsgDb(nt, { dbPath });
    expect(await c2c.tallyClientClusters()).toEqual({
      totals: { android: 0, ios: 0, desktop: 0, bot: 0 },
      peers: [],
    });
  });

  it('带时间窗且存在 40050 索引时显式 INDEXED BY，并在单句超时时自动二分时间片完成聚合', async () => {
    root = mkdtempSync(join(tmpdir(), 'weq-device-tally-indexed-'));
    const dbPath = join(root, 'msg.db');
    const sql = fixtureDb(dbPath);
    sql.exec(`
      CREATE TABLE group_msg_table (
        "40011" INTEGER,
        "40012" INTEGER,
        "40013" INTEGER,
        "40027" TEXT,
        "40050" INTEGER,
        "40801" BLOB
      );
      CREATE INDEX group_msg_table_idx40011_40012_40027 ON group_msg_table("40011", "40012", "40027");
      CREATE INDEX weq_annual_sendtime_src_group ON group_msg_table("40050", "40013");
    `);
    const badge = fieldVarint(41502, 2);
    const groupAndroid = wrap40801(badge, [
      ...fieldVarint(41502, 0),
      ...fieldVarint(41511, 0),
      ...fieldVarint(41512, 0),
      ...fieldVarint(41521, 0),
      ...fieldVarint(41532, 0),
    ]);
    const groupDesktop = wrap40801(
      badge,
      [41528, 41531].flatMap((t) => fieldVarint(t, 0)),
    );
    const insert = sql.prepare(
      'INSERT INTO group_msg_table ("40011","40012","40013","40027","40050","40801") VALUES (?,?,?,?,?,?)',
    );
    insert.run(2, 1, 0, '10001', 1000, groupAndroid);
    insert.run(2, 1, 0, '10001', 1500, groupAndroid);
    insert.run(2, 1, 0, '10002', 1900, groupDesktop);
    // 窗口外的历史行不应影响结果
    insert.run(2, 1, 0, '10001', 5000, groupDesktop);

    const nt = createSqliteStub();
    const orig = nt.executeSql.bind(nt);
    const groupBySqls: string[] = [];
    let simulatedTimeout = false;
    nt.executeSql = async (p, q, params) => {
      if (q.includes('GROUP BY "40801", "40011", "40012"')) {
        groupBySqls.push(q);
        // 首次整窗查询模拟超时，验证自适应时间片二分恢复。
        if (!simulatedTimeout) {
          simulatedTimeout = true;
          throw new Error('database_query_execution_timeout');
        }
      }
      return orig(p, q, params);
    };

    const group = new GroupMsgDb(nt, { dbPath });
    const result = await group.tallyClientClusters({ startTime: 1000, endTime: 2000 });
    expect(result.totals).toEqual({ android: 2, ios: 0, desktop: 1, bot: 0 });
    expect(groupBySqls.length).toBeGreaterThanOrEqual(3);
    expect(groupBySqls.every((q) => q.includes('INDEXED BY "weq_annual_sendtime_src_group"'))).toBe(
      true,
    );
  });

  it('无时间索引时走 rowid 分块并在超时时缩块重试，且片间响应 AbortSignal', async () => {
    root = mkdtempSync(join(tmpdir(), 'weq-device-tally-rowid-'));
    const dbPath = join(root, 'msg.db');
    const sql = fixtureDb(dbPath);
    sql.exec(`
      CREATE TABLE group_msg_table (
        "40011" INTEGER,
        "40012" INTEGER,
        "40013" INTEGER,
        "40050" INTEGER,
        "40801" BLOB
      );
    `);
    const badge = fieldVarint(41502, 2);
    const groupAndroid = wrap40801(badge, [
      ...fieldVarint(41502, 0),
      ...fieldVarint(41511, 0),
      ...fieldVarint(41512, 0),
      ...fieldVarint(41521, 0),
      ...fieldVarint(41532, 0),
    ]);
    const insert = sql.prepare(
      'INSERT INTO group_msg_table ("40011","40012","40013","40050","40801") VALUES (?,?,?,?,?)',
    );
    for (let i = 0; i < 600; i++) {
      insert.run(2, 1, 0, 1000 + i, groupAndroid);
    }

    const nt = createSqliteStub();
    const orig = nt.executeSql.bind(nt);
    const limitsSeen: number[] = [];
    nt.executeSql = async (p, q, params) => {
      if (q.includes('WITH page AS MATERIALIZED')) {
        const limit = Number(params?.[1] ?? params?.[2] ?? 0);
        limitsSeen.push(limit);
        if (limit > 500) {
          throw new Error('database_query_execution_timeout');
        }
      }
      return orig(p, q, params);
    };

    const group = new GroupMsgDb(nt, { dbPath });
    const res = await group.tallyClientClusters({ startTime: 1000, endTime: 2000 });
    expect(res.totals.android).toBe(600);
    expect(limitsSeen.some((l) => l > 500)).toBe(true);
    expect(limitsSeen.some((l) => l <= 500)).toBe(true);

    // 取消信号应立即中止扫描。
    const aborted = new AbortController();
    aborted.abort();
    await expect(
      withDatabaseSignal(aborted.signal, () =>
        group.tallyClientClusters({ startTime: 1000, endTime: 2000 }),
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });
});

it('按人跨私聊读取本人消息，保留原消息、客户端和称呼，续读只使用物理行号', async () => {
  root = mkdtempSync(join(tmpdir(), 'weq-person-history-'));
  const dbPath = join(root, 'msg.db');
  const sql = fixtureDb(dbPath);
  sql.exec(`CREATE TABLE c2c_msg_table (
    "40001" INTEGER,"40003" INTEGER,"40005" INTEGER,"40020" TEXT,"40021" TEXT,
    "40011" INTEGER,"40012" INTEGER,"40013" INTEGER,"40050" INTEGER,"40093" TEXT,"40801" BLOB
  );
  INSERT INTO c2c_msg_table VALUES
    (9007199254740995,NULL,123,'u_me','u_b',2,1,1,30,' 本人 ',NULL),
    (5,4,124,'u_me','u_a',2,1,2,40,'以前',NULL),
    (7,6,125,'u_a','u_a',2,1,0,41,'收到',NULL),
    (8,6,125,'u_me','u_a',5,1,2,42,'灰条',NULL);
  `);
  sql
    .prepare('UPDATE c2c_msg_table SET "40801"=? WHERE "40001"=5')
    .run(wrap40801([...fieldVarint(41511, 0), ...fieldVarint(41512, 0)]));
  const db = new C2cMsgDb(createSqliteStub(), { dbPath });
  const input = { kind: 'c2c' as const, self: true, uid: 'u_me', limit: 2 };
  const first = await db.personHistoryPage(input);
  expect(first).toEqual({
    rows: [],
    scanned: 2,
    nextCursor: '3',
    highWater: '4',
    scannedTime: 41,
  });
  sql.exec(`INSERT INTO c2c_msg_table VALUES (1,0,40,'u_me','u_me',2,1,1,20,'漫游',NULL)`);
  const second = await db.personHistoryPage({ ...input, cursor: first.nextCursor });
  expect(second.rows).toMatchObject([
    {
      kind: 'c2c',
      isSelf: true,
      msgId: '5',
      seq: '4',
      conv: 'u_a',
      clientSeq: 124,
      time: 40,
      nickname: '以前',
      sendType: 2,
      cluster: 'ios-ipad',
    },
    { msgId: '9007199254740995', seq: '0', conv: 'u_b', time: 30, nickname: '本人', sendType: 1 },
  ]);
  const last = await db.personHistoryPage({ ...input, cursor: second.nextCursor });
  expect(last.nextCursor).toBeUndefined();
  expect(last.scanned).toBe(0);
  const added = await db.personHistoryPage({ ...input, after: first.highWater });
  expect(added.rows).toMatchObject([{ msgId: '1', conv: 'u_me', time: 20 }]);
  expect(added.nextCursor).toBeUndefined();
  expect(added.highWater).toBe('5');
  const peer = await db.personHistoryPage({ ...input, self: false, uid: 'u_a', limit: 8 });
  expect(peer.rows).toMatchObject([{ msgId: '7', isSelf: false, nickname: '收到' }]);
  await expect(db.personHistoryPage({ ...input, signal: AbortSignal.abort() })).rejects.toThrow();
});

it('私聊图片在缺 41512 时结合 40800.45424 补出 iOS/iPad 特征（兼容 personHistoryPage）', async () => {
  root = mkdtempSync(join(tmpdir(), 'weq-person-history-pic-'));
  const dbPath = join(root, 'msg.db');
  const sql = fixtureDb(dbPath);
  sql.exec(`CREATE TABLE c2c_msg_table (
    "40001" INTEGER,"40003" INTEGER,"40005" INTEGER,"40020" TEXT,"40021" TEXT,
    "40011" INTEGER,"40012" INTEGER,"40013" INTEGER,"40050" INTEGER,"40093" TEXT,
    "40800" BLOB,"40801" BLOB
  )`);
  const md5 = [...Buffer.from('cb05f44501a7d3d6c2ed7e626071df60', 'ascii')];
  const picBody = (val: number[]) =>
    Uint8Array.from(fieldLen(40800, [...fieldVarint(45002, 2), ...fieldLen(45424, val)]));
  const nonAndroid = wrap40801([...fieldVarint(41511, 0), ...fieldVarint(41531, 65536)]);
  const insert = sql.prepare('INSERT INTO c2c_msg_table VALUES (?,?,?,?,?,?,?,?,?,?,?,?)');
  insert.run(11, 1, 9844, 'u_me', 'u_a', 2, 2, 2, 100, '我', picBody(md5), nonAndroid);
  insert.run(12, 2, 9845, 'u_me', 'u_a', 2, 2, 2, 101, '我', picBody([]), nonAndroid);
  const db = new C2cMsgDb(createSqliteStub(), { dbPath });
  const page = await db.personHistoryPage({ kind: 'c2c', self: true, uid: 'u_me', limit: 10 });
  expect(page.rows.map((r) => [r.msgId, r.cluster])).toEqual([
    ['12', undefined],
    ['11', 'ios-ipad'],
  ]);
});

it('私聊统计与联系人设备样本排除好友通过/位置共享等系统文案与重加好友验证上下文，不误伤普通 clientSeq=10', async () => {
  root = mkdtempSync(join(tmpdir(), 'weq-device-tally-system-'));
  const dbPath = join(root, 'msg.db');
  const sql = fixtureDb(dbPath);
  sql.exec(`CREATE TABLE c2c_msg_table (
    "40001" INTEGER,"40003" INTEGER,"40005" INTEGER,"40020" TEXT,"40021" TEXT,"40027" INTEGER,
    "40011" INTEGER,"40012" INTEGER,"40013" INTEGER,"40050" INTEGER,"40800" BLOB,"40801" BLOB
  )`);
  const textBody = (text: string) =>
    Uint8Array.from(
      fieldLen(40800, [...fieldVarint(45002, 1), ...fieldLen(45101, [...Buffer.from(text)])]),
    );
  const grayTipBody = (xml: string) =>
    Uint8Array.from(fieldLen(40800, [...fieldLen(45201, [...Buffer.from(xml)])]));
  const desktop40801 = wrap40801([
    ...fieldVarint(41502, 0),
    ...fieldVarint(41511, 0),
    ...fieldVarint(41531, 65536),
  ]);
  const insert = sql.prepare('INSERT INTO c2c_msg_table VALUES (?,?,?,?,?,?,?,?,?,?,?,?)');
  // 重加好友验证消息（seq=51, clientSeq=1）+ 同 seq 验证灰条 + seq=52 自动打招呼
  insert.run(
    1,
    51,
    1,
    'u_peer',
    'u_peer',
    77,
    2,
    1,
    0,
    1000,
    textBody('问题1:请留cn\n回答:小号'),
    desktop40801,
  );
  insert.run(
    2,
    51,
    0,
    '',
    'u_peer',
    77,
    5,
    12,
    3,
    1000,
    grayTipBody('<gtip><nor>以上为验证消息</nor></gtip>'),
    null,
  );
  insert.run(
    3,
    52,
    10,
    'u_peer',
    'u_peer',
    77,
    2,
    1,
    0,
    1000,
    textBody('我们已成功添加为好友，现在可以开始聊天啦～'),
    desktop40801,
  );
  // 位置共享、泡泡消息、班级作业系统提醒
  insert.run(
    4,
    53,
    12775,
    'u_peer',
    'u_peer',
    77,
    2,
    1,
    0,
    1010,
    textBody('[位置共享]请在新版手机QQ查看。'),
    desktop40801,
  );
  insert.run(
    5,
    54,
    2250,
    'u_peer',
    'u_peer',
    77,
    2,
    1,
    0,
    1020,
    textBody('发送了一条泡泡消息，请在最新版本手机QQ查看。'),
    desktop40801,
  );
  insert.run(
    6,
    55,
    3300,
    'u_peer',
    'u_peer',
    77,
    2,
    1,
    0,
    1030,
    textBody('请查看群内的班级作业 (系统发送的提醒，无需回复)'),
    desktop40801,
  );
  // 普通聊天碰巧 clientSeq=10，以及普通 clientSeq=1 无验证上下文：仍应保留 desktop
  insert.run(
    7,
    56,
    10,
    'u_peer',
    'u_peer',
    77,
    2,
    1,
    0,
    1040,
    textBody('这个可以无限用'),
    desktop40801,
  );
  insert.run(
    8,
    60,
    1,
    'u_peer',
    'u_peer',
    77,
    2,
    1,
    0,
    1050,
    textBody('普通测试消息'),
    desktop40801,
  );

  // 无灰条、仅靠 seq+1 好友通过打招呼（clientSeq=10）识别的重加好友验证消息（seq=81）
  insert.run(
    9,
    81,
    1,
    'u_peer',
    'u_peer',
    77,
    2,
    1,
    0,
    1060,
    textBody('无灰条重加验证'),
    desktop40801,
  );
  insert.run(
    10,
    82,
    10,
    'u_peer',
    'u_peer',
    77,
    2,
    1,
    0,
    1060,
    textBody('我们已成功添加为好友，现在可以开始聊天啦～'),
    desktop40801,
  );

  const c2c = new C2cMsgDb(createSqliteStub(), { dbPath });
  const tally = await c2c.tallyClientClusters();
  // 全表统计按单行规则：52/53/54/55/82 全部过滤，51/56/60/81 为普通文本行（聚合不做灰条自连接）
  expect(tally.totals).toEqual({ android: 0, ios: 0, desktop: 4, bot: 0 });
  // 联系人设备样本带同 seq 灰条 / seq+1 核验：51（灰条）与 81（仅 seq+1 打招呼）均被撤回，仅保留真正聊天 56 与 60
  const samples = await c2c.contactDeviceSamples(77n, 'u_peer');
  expect(samples.filter((s) => s.cluster === 'desktop').map((s) => s.seq)).toEqual(['56', '60']);
  expect(await c2c.hasFriendVerifyContext(77n, 51n)).toBe(true);
  expect(await c2c.hasFriendVerifyContext(77n, 81n)).toBe(true);
  expect(await c2c.hasFriendVerifyContext(77n, 60n)).toBe(false);
  // 40027=0 未分配分区不跨好友误查
  expect(await c2c.hasFriendVerifyContext(0n, 51n)).toBe(false);
});
