/**
 * 群聊互动聚合（`GroupMsgDb.tallyInteractions`）的离线回归 —— 用真实正文
 * （40800 编码后解码回 Element）在一个两行 SQLite fixture 上跑一遍，锁住年度报告
 * @ / 戳 / 复读三页共用的六组统计。
 *
 * 重点锁住这次拆页新增的两件事：
 *  - **被戳方向**（pokeMe）：别人戳到我要单独计数，并且冠军是「戳我最勤的人」，
 *    不能把我戳出去的那一半也算进去；
 *  - **去重人数**（at.distinct / atMe.distinct）：@ 的次数与「喊过多少个不同的
 *    名字」是两个口径，重复 @ 同一个人只加次数不加人数。
 *
 * 复读口径（连续相同正文 ≥ 4 条且至少两人）与「我参与过的最长一轮」也一并锁住。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { encodeElement, GrayTipSubType, ProtoMsg, type Element } from '@weq/codec';
import { MsgBody } from '@weq/codec/proto/msg/40800';
import { MsgEmoji } from '@weq/codec/proto/msg/40062';
import { GroupMsgDb, withDatabaseSignal } from '@weq/db';
import { createGroupInteractionAggregator } from '../src/msg/group_interactions_agg';
import { closeAllFixtureDbs, createSqliteStub, fixtureDb } from '@weq/testkit';

const GROUP = '777';
const SELF_UID = 'u_me';

let dir: string;
let db: GroupMsgDb;

const bodyCodec = new ProtoMsg(MsgBody);

afterEach(() => {
  db.close();
  closeAllFixtureDbs();
  rmSync(dir, { recursive: true, force: true });
});

/** 把一组 Element 编码成 40800 的 BLOB。 */
function encodeBody(elements: Element[]): Uint8Array {
  return bodyCodec.encode({ elements: elements.map((element) => encodeElement(element)) });
}

/** 一条纯文本消息。 */
function text(content: string): Element[] {
  return [{ kind: 'text', textContent: content }];
}

/** 一条带 @ 的消息（`atTargetUid` 非空才会解码成 at 而不是 text）。 */
function mention(targetUid: string, name: string): Element[] {
  return [{ kind: 'at', textContent: `@${name}`, atTargetUid: targetUid }];
}

/** 一条戳一戳灰条。 */
function poke(
  initiatorUid: string,
  initiatorName: string,
  targetUid: string,
  targetName: string,
): Element[] {
  return [
    {
      kind: 'grayTipPoke',
      subType: GrayTipSubType.JSON,
      actionId: 0,
      detailedId: 1061,
      typeFlag: 0,
      grayTipXmlContent: '',
      businessId: 0,
      actionUniqueId: 0,
      tipJson: '',
      tipType: 0,
      actionInitiator: { uid: initiatorUid, nickname: initiatorName },
      actionTarget: { uid: targetUid, nickname: targetName },
    },
  ];
}

function createFixture(): void {
  dir = mkdtempSync(join(tmpdir(), 'weq-group-interactions-'));
  const sql = fixtureDb(join(dir, 'nt_msg.db'));
  sql.exec(`
    CREATE TABLE group_msg_table (
      "40001" INTEGER, "40002" INTEGER, "40003" INTEGER, "40011" INTEGER,
      "40012" INTEGER, "40020" TEXT, "40027" TEXT, "40033" INTEGER,
      "40050" INTEGER, "40062" BLOB, "40800" BLOB, "40801" BLOB
    )
  `);
  const ins = sql.prepare(
    `INSERT INTO group_msg_table
       ("40001","40002","40003","40011","40012","40020","40027","40033","40050","40062","40800","40801")
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
  );
  ins.setReadBigInts(true);

  const rows: Array<{ sender: string; uin: bigint; elements: Element[] }> = [
    // 连续四条一样的正文 → 一个达标复读回合，且我参与过。
    { sender: 'u_a', uin: 10001n, elements: text('哈哈哈') },
    { sender: SELF_UID, uin: 10002n, elements: text('哈哈哈') },
    { sender: 'u_b', uin: 10003n, elements: text('哈哈哈') },
    { sender: 'u_c', uin: 10004n, elements: text('哈哈哈') },
    // 我 @ 同一个人两次：次数 +2，人数只 +1。
    { sender: SELF_UID, uin: 10002n, elements: mention('u_b', 'B') },
    { sender: SELF_UID, uin: 10002n, elements: mention('u_b', 'B') },
    // 别人 @ 我一次。
    { sender: 'u_b', uin: 10003n, elements: mention(SELF_UID, '我') },
    // 我戳出去一次。
    { sender: SELF_UID, uin: 10002n, elements: poke(SELF_UID, '我', 'u_b', 'B') },
    // 别人戳我一次。
    { sender: 'u_b', uin: 10003n, elements: poke('u_b', 'B', SELF_UID, '我') },
  ];

  rows.forEach((row, index) => {
    ins.run(
      BigInt(index + 1), // 40001
      1n, // 40002
      BigInt(index + 1), // 40003
      2n, // 40011
      16n, // 40012
      row.sender, // 40020
      GROUP, // 40027
      row.uin, // 40033
      BigInt(1700000000 + index), // 40050
      null, // 40062
      encodeBody(row.elements), // 40800
      null, // 40801
    );
  });

  db = new GroupMsgDb(createSqliteStub(), { dbPath: join(dir, 'nt_msg.db') });
}

it('按群和序号补读表情，返回移除后的空状态并排除其他群', async () => {
  createFixture();
  const sql = fixtureDb(join(dir, 'nt_msg.db'));
  const reaction = new ProtoMsg(MsgEmoji).encode({
    stickers: [{ emojiId: '76', emojiNum: 2, isSelfSet: true }],
  });
  sql.prepare('UPDATE group_msg_table SET "40062"=? WHERE "40001"=1').run(reaction);
  sql.exec('UPDATE group_msg_table SET "40027"=888, "40003"=1 WHERE "40001"=9');
  const read = await db.listReactionStates(GROUP, [1n, 2n]);
  expect(read).toEqual(
    expect.arrayContaining([
      { msgId: '1', msgSeq: '1', setEmojiList: [{ emojiId: '76', setNum: 2, isSelfSet: true }] },
      { msgId: '2', msgSeq: '2', setEmojiList: undefined },
    ]),
  );
  expect(read).toHaveLength(2);
});

it('解码 40062 时保留 setFlag 作为 emojiType（区分系统表情与 Unicode 码点）', async () => {
  createFixture();
  const sql = fixtureDb(join(dir, 'nt_msg.db'));
  const reaction = new ProtoMsg(MsgEmoji).encode({
    stickers: [
      { emojiId: '520', setFlag: 1, emojiNum: 1, isSelfSet: false },
      { emojiId: '12951', setFlag: 2, emojiNum: 3, isSelfSet: true },
    ],
  });
  sql.prepare('UPDATE group_msg_table SET "40062"=? WHERE "40001"=1').run(reaction);
  const read = await db.listReactionStates(GROUP, [1n]);
  expect(read).toEqual([
    {
      msgId: '1',
      msgSeq: '1',
      setEmojiList: [
        { emojiId: '520', setNum: 1, isSelfSet: false, emojiType: 1 },
        { emojiId: '12951', setNum: 3, isSelfSet: true, emojiType: 2 },
      ],
    },
  ]);
});

it('按页读正文时保留同秒消息、时间和群范围，跳过新写入的 rowid', async () => {
  createFixture();
  const sql = fixtureDb(join(dir, 'nt_msg.db'));
  sql.exec('CREATE INDEX group_msg_seq ON group_msg_table ("40027","40003")');
  const insert = sql.prepare(
    'INSERT INTO group_msg_table (rowid, "40027", "40020", "40050", "40800", "40003") VALUES (?, ?, ?, ?, ?, ?)',
  );
  insert.setReadBigInts(true);
  for (let index = 0; index < 630; index++) {
    insert.run(
      BigInt(index) * 2n - 100n + 9_007_199_254_740_000n,
      GROUP,
      SELF_UID,
      200,
      encodeBody(text(`话${index}`)),
      Math.floor(index / 10),
    );
  }
  insert.run(-24n, GROUP, SELF_UID, 199, encodeBody(text('早于窗口')), null);
  insert.run(-23n, GROUP, SELF_UID, 200, encodeBody(text('负数行号')), null);
  insert.run(-20n, '888', SELF_UID, 200, encodeBody(text('另一个群')), 1);
  insert.run(-19n, GROUP, SELF_UID, 201, encodeBody(text('晚于窗口')), 1);
  const collected: string[] = [];
  for await (const batch of db.speechBatchesInGroup(GROUP, { startTime: 200, endTime: 201 })) {
    if (!collected.length) {
      expect(batch.length).toBeLessThan(631);
      insert.run(9_007_199_254_750_000n, GROUP, SELF_UID, 200, encodeBody(text('翻页时才写入')), 2);
    }
    collected.push(
      ...batch.map((row) => (row.elements[0]?.kind === 'text' ? row.elements[0].textContent : '')),
    );
  }
  expect(collected).toEqual([
    '负数行号',
    ...Array.from({ length: 630 }, (_, index) => `话${index}`),
  ]);
});

describe('GroupMsgDb.tallyInteractions (offline fixture)', () => {
  it('separates poking out from being poked', async () => {
    createFixture();

    const tally = await db.tallyInteractions({ senderUid: SELF_UID });

    expect(tally.poke.total).toBe(1);
    expect(tally.poke.top?.targetUid).toBe('u_b');
    expect(tally.poke.top?.count).toBe(1);

    expect(tally.pokeMe.total).toBe(1);
    expect(tally.pokeMe.top?.targetUid).toBe('u_b');
    expect(tally.pokeMe.top?.displayName).toBe('B');
  });

  it('counts @ by total and by distinct people separately', async () => {
    createFixture();

    const tally = await db.tallyInteractions({ senderUid: SELF_UID });

    // 我 @ 同一个人两次：总次数 2，人数 1。
    expect(tally.at.total).toBe(2);
    expect(tally.at.distinct).toBe(1);
    expect(tally.at.top?.targetUid).toBe('u_b');
    expect(tally.at.top?.count).toBe(2);

    // 别人 @ 我一次：总次数 1，人数 1，落点是我所在的那个群。
    expect(tally.atMe.total).toBe(1);
    expect(tally.atMe.distinct).toBe(1);
    expect(tally.atMe.topGroup?.groupCode).toBe(GROUP);
  });

  it('keeps the echo run totals and the longest run I joined', async () => {
    createFixture();

    const tally = await db.tallyInteractions({ senderUid: SELF_UID });

    expect(tally.echo.runs).toBe(1);
    expect(tally.echo.messages).toBe(4);
    expect(tally.echo.participatedRuns).toBe(1);
    expect(tally.echo.longest?.count).toBe(4);
    expect(tally.echo.longest?.text).toBe('哈哈哈');
    expect(tally.echo.mineLongest?.count).toBe(4);
    expect(tally.echo.mineLongest?.groupCode).toBe(GROUP);
  });

  it('原生互动扫描超时时平滑返回 null 供上层回退分块扫描，不再炸整页', async () => {
    createFixture();
    const nt = createSqliteStub();
    nt.annualReportTallyInteractions = async () => {
      throw new Error('database_query_execution_timeout');
    };
    const nativeDb = new GroupMsgDb(nt, { dbPath: join(dir, 'nt_msg.db') });
    try {
      expect(await nativeDb.tallyInteractionsNative({ senderUid: SELF_UID })).toBeNull();
    } finally {
      nativeDb.close();
    }
  });

  it('带 (40027, 40003) 索引时走跳扫列群、分块缩批容错并支持片间取消', async () => {
    createFixture();
    const sql = fixtureDb(join(dir, 'nt_msg.db'));
    sql.exec('CREATE INDEX group_seq_idx ON group_msg_table("40027", "40003")');

    const nt = createSqliteStub();
    const orig = nt.executeSql.bind(nt);
    const executed: string[] = [];
    let timedOutOnce = false;
    nt.executeSql = async (p, q, params) => {
      executed.push(q);
      if (q.includes('ORDER BY "40003" ASC, rowid ASC') && !timedOutOnce) {
        timedOutOnce = true;
        throw new Error('database_query_execution_timeout');
      }
      return orig(p, q, params);
    };

    const indexedDb = new GroupMsgDb(nt, { dbPath: join(dir, 'nt_msg.db') });
    try {
      const tally = await indexedDb.tallyInteractions({
        startTime: 1699999000,
        endTime: 1700001000,
        senderUid: SELF_UID,
      });
      expect(tally.echo.runs).toBe(1);
      expect(tally.at.total).toBe(2);
      expect(tally.poke.total).toBe(1);
      expect(tally.pokeMe.total).toBe(1);
      // 确认群号列举走 WITH RECURSIVE 跳扫且不触碰 40800。
      expect(executed.some((q) => q.includes('WITH RECURSIVE groups'))).toBe(true);
      expect(executed.some((q) => q.includes('DISTINCT "40027"') && q.includes('40800'))).toBe(
        false,
      );

      // 验证 AbortSignal 立即中止分块扫描。
      const ctrl = new AbortController();
      ctrl.abort();
      await expect(
        withDatabaseSignal(ctrl.signal, () => indexedDb.tallyInteractions({ senderUid: SELF_UID })),
      ).rejects.toMatchObject({ name: 'AbortError' });
    } finally {
      indexedDb.close();
    }
  });

  it('countAllGroupsByDirection 聚合含退群在内的全部群并按 40013 与总览同口径扣除同步空壳', async () => {
    createFixture();
    const dbPath = join(dir, 'all_groups.db');
    const sql = fixtureDb(dbPath);
    sql.exec(`
      CREATE TABLE group_msg_table (
        "40011" INTEGER,
        "40012" INTEGER,
        "40013" INTEGER,
        "40020" TEXT,
        "40027" TEXT,
        "40050" INTEGER,
        "40800" BLOB
      );
      CREATE INDEX weq_annual_sendtime_src_group ON group_msg_table("40050", "40013");
    `);
    const body = encodeBody(text('hi'));
    const ins = sql.prepare(
      'INSERT INTO group_msg_table ("40011","40012","40013","40020","40027","40050","40800") VALUES (?,?,?,?,?,?,?)',
    );
    // 在群 10001：我发 2、收到 1
    ins.run(2, 1, 1, SELF_UID, '10001', 1700000100, body);
    ins.run(2, 1, 2, SELF_UID, '10001', 1700000110, body);
    ins.run(2, 1, 0, 'u_other', '10001', 1700000120, body);
    // 已退/解散群 20002：我发 3、收到 2 + 1 条同步空壳
    ins.run(2, 1, 1, SELF_UID, '20002', 1700000200, body);
    ins.run(2, 1, 4, SELF_UID, '20002', 1700000210, body);
    ins.run(2, 1, 5, SELF_UID, '20002', 1700000220, body);
    ins.run(2, 1, 0, 'u_other', '20002', 1700000230, body);
    ins.run(2, 1, 0, 'u_other', '20002', 1700000240, body);
    ins.run(1, 1, 0, '20002', '20002', 1700000250, null);
    // 脏分区 0：必须排除
    ins.run(2, 1, 1, SELF_UID, '0', 1700000300, body);

    const allDb = new GroupMsgDb(createSqliteStub(), { dbPath });
    try {
      const rows = await allDb.countAllGroupsByDirection({
        startTime: 1700000000,
        endTime: 1700001000,
      });
      expect(rows).toEqual(
        expect.arrayContaining([
          { groupCode: '10001', sent: 2, total: 3 },
          { groupCode: '20002', sent: 3, total: 5 },
        ]),
      );
      expect(rows).toHaveLength(2);
      expect(await allDb.latestSendTime()).toBe(1700000300n);
    } finally {
      allDb.close();
    }
  });

  it('跨批次分块与中间空文本行不会截断或重复计入同一群的复读回合', () => {
    const agg = createGroupInteractionAggregator({ senderUid: SELF_UID });
    const echoBody = encodeBody(text('确实'));
    const emptyBody = encodeBody(text('   '));
    // 同一群分两批传入 3 + 3（中间夹一条空白文本），必须合并为 1 场 6 条，而非漏算或算 2 场。
    agg.processGroup('999', [
      { senderUid: 'u_a', senderUin: 1n, body: echoBody },
      { senderUid: SELF_UID, senderUin: 2n, body: echoBody },
      { senderUid: 'u_b', senderUin: 3n, body: echoBody },
    ]);
    agg.processGroup('999', [
      { senderUid: 'u_c', senderUin: 4n, body: emptyBody },
      { senderUid: 'u_a', senderUin: 1n, body: echoBody },
      { senderUid: 'u_b', senderUin: 3n, body: echoBody },
      { senderUid: SELF_UID, senderUin: 2n, body: echoBody },
    ]);
    // 切群后自动结算上一群，不串群。
    agg.processGroup('1000', [{ senderUid: 'u_d', senderUin: 5n, body: echoBody }]);
    const tally = agg.finish();
    expect(tally.echo.runs).toBe(1);
    expect(tally.echo.messages).toBe(6);
    expect(tally.echo.participatedRuns).toBe(1);
    expect(tally.echo.longest).toEqual({ groupCode: '999', count: 6, text: '确实' });
    expect(tally.echo.mineLongest).toEqual({ groupCode: '999', count: 6, text: '确实' });
  });
});
