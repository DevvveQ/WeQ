import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { closeAllFixtureDbs, createSqliteStub, fixtureDb } from '@weq/testkit';
import { ElementType, ProtoMsg, encodeElement } from '@weq/codec';
import { MsgBody } from '@weq/codec/proto/msg/40800';
import { C2cMsgDb, GroupMsgDb, UidMap } from '@weq/db';
import type { AccountSession } from '@weq/account';
import {
  ForwardSupplementStore,
  ROAMING_HINT_MESSAGE,
  type ForwardSupplementInput,
} from '../src/account/forward_supplement';
import { MsgService } from '../src/account/msg';

const bodyCodec = new ProtoMsg(MsgBody);
const roots: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  closeAllFixtureDbs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function encodeTextBody(text: string): Uint8Array {
  return bodyCodec.encode({
    elements: [encodeElement({ kind: 'text', elementType: ElementType.TEXT, textContent: text })],
  });
}

function setupFixture() {
  const root = mkdtempSync(join(tmpdir(), 'weq-forward-supplement-'));
  roots.push(root);
  const ntMsgDbPath = join(root, 'nt_msg.db');
  const supplementDbPath = join(root, 'forward_supplement', 'acc1', 'supplements.db');
  const sql = fixtureDb(ntMsgDbPath);

  sql.exec(`
    CREATE TABLE group_msg_table (
      "40001" INTEGER PRIMARY KEY,
      "40002" INTEGER,
      "40003" INTEGER,
      "40008" INTEGER,
      "40009" INTEGER,
      "40011" INTEGER,
      "40012" INTEGER,
      "40013" INTEGER,
      "40020" TEXT,
      "40021" TEXT,
      "40027" TEXT,
      "40033" INTEGER,
      "40040" INTEGER,
      "40041" INTEGER,
      "40050" INTEGER,
      "40062" BLOB,
      "40800" BLOB,
      "40801" BLOB,
      "40900" BLOB
    );
    CREATE INDEX group_seq_idx ON group_msg_table("40027", "40003");
    CREATE TABLE c2c_msg_table (
      "40001" INTEGER PRIMARY KEY,
      "40002" INTEGER,
      "40003" INTEGER,
      "40005" INTEGER,
      "40008" INTEGER,
      "40009" INTEGER,
      "40011" INTEGER,
      "40012" INTEGER,
      "40013" INTEGER,
      "40020" TEXT,
      "40021" TEXT,
      "40027" INTEGER,
      "40030" INTEGER,
      "40033" INTEGER,
      "40040" INTEGER,
      "40050" INTEGER,
      "40800" BLOB,
      "40801" BLOB,
      "40900" BLOB
    );
    CREATE INDEX c2c_seq_idx ON c2c_msg_table("40027", "40003");
    CREATE INDEX c2c_time_idx ON c2c_msg_table("40027", "40050");
  `);

  const insertGroup = sql.prepare(`
    INSERT INTO group_msg_table (
      "40001","40002","40003","40008","40009","40011","40012","40013",
      "40020","40021","40027","40033","40040","40041","40050","40800","40900"
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `);
  // seq=10: 真实正常消息
  insertGroup.run(
    10010,
    5010,
    10,
    10,
    1,
    2,
    1,
    0,
    'u_alice',
    '88888',
    '88888',
    10001,
    0,
    2,
    1700000100,
    encodeTextBody('本地真实消息 10'),
    null,
  );
  // seq=11: 本地已删除但保留真实正文的记录（非空壳，不得被覆盖）
  insertGroup.run(
    10011,
    5011,
    11,
    11,
    1,
    1,
    1,
    0,
    'u_bob',
    '88888',
    '88888',
    10002,
    0,
    2,
    1700000110,
    encodeTextBody('本地已删除但有正文 11'),
    null,
  );
  // seq=12: total_seq 同步水位占位空壳（40011=1, 40012=1, 40009=1, 40800=NULL）
  insertGroup.run(
    10012,
    990012,
    12,
    12,
    1,
    1,
    1,
    0,
    '88888',
    '88888',
    '88888',
    0,
    0,
    2,
    1700000120,
    null,
    null,
  );
  // seq=13: total_seq 同步水位占位空壳（40011=1, 40012=1, 40009=1, 40800=0字节空BLOB）
  insertGroup.run(
    10013,
    990013,
    13,
    13,
    1,
    1,
    1,
    0,
    '88888',
    '88888',
    '88888',
    0,
    0,
    2,
    1700000130,
    Buffer.alloc(0),
    null,
  );
  // seq=15: 真实正常消息（14 为纯缺口）
  insertGroup.run(
    10015,
    5015,
    15,
    15,
    1,
    2,
    1,
    0,
    'u_carol',
    '88888',
    '88888',
    10003,
    0,
    2,
    1700000150,
    encodeTextBody('本地真实消息 15'),
    null,
  );

  const insertC2c = sql.prepare(`
    INSERT INTO c2c_msg_table (
      "40001","40002","40003","40005","40008","40009","40011","40012","40013",
      "40020","40021","40027","40030","40033","40040","40050","40800","40900"
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `);
  insertC2c.run(
    20100,
    6100,
    100,
    501,
    1,
    1,
    2,
    1,
    0,
    'u_friend',
    'u_friend',
    7,
    20001,
    20001,
    0,
    1700000100,
    encodeTextBody('私聊本地 100'),
    null,
  );
  insertC2c.run(
    20102,
    6102,
    102,
    503,
    1,
    1,
    2,
    1,
    0,
    'u_self',
    'u_friend',
    7,
    20001,
    99999,
    1,
    1700000300,
    encodeTextBody('私聊本地 102'),
    null,
  );

  const nt = createSqliteStub();
  const groupMsgs = new GroupMsgDb(nt, { dbPath: ntMsgDbPath });
  const c2cMsgs = new C2cMsgDb(nt, { dbPath: ntMsgDbPath });
  const uidMap = new UidMap([{ uid: 'u_friend', uin: 20001n, sortNo: 7n }]);
  const session = {
    msgDbPath: ntMsgDbPath,
    selfUid: 'u_self',
    uidMap,
    groupMsgs,
    c2cMsgs,
    datalineMsgs: c2cMsgs,
  } as unknown as AccountSession;

  const store = new ForwardSupplementStore(nt, supplementDbPath, session);
  const msgs = new MsgService(
    session,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    store,
  );

  return {
    root,
    sql,
    nt,
    ntMsgDbPath,
    supplementDbPath,
    session,
    store,
    msgs,
  };
}

function makeGroupItem(
  seq: number,
  text: string,
  overrides: Partial<ForwardSupplementInput> = {},
): ForwardSupplementInput {
  return {
    kind: 'group',
    convId: '88888',
    msgSeq: String(seq),
    sendTime: 1700000000 + seq * 10,
    sourceForwardKind: 'group',
    sourceForwardMsgId: 'fwd_msg_1',
    sourceForwardConvId: '99999',
    sanitizationLevel: 'identity',
    senderUid: 'u_B-xbHgFtPzMTjvfvZNVuqw',
    senderUin: '1094950020',
    sendNick: `群友${seq}`,
    sendMemberName: `名片${seq}`,
    msgType: 2,
    record: {
      elements: [{ type: 'text', data: { textContent: text } }],
      origMsgId: `orig_${seq}`,
      avatarEncryptedUin: `enc_avatar_${seq}`,
      avatarUrl: `http://qh.qlogo.cn/g?b=oidb&ek=enc_${seq}&s=0`,
      sanitizationNote: '一级脱敏：发送者号为官方占位，保留头像键与昵称',
    },
    ...overrides,
  };
}

describe('ForwardSupplementStore 与主聊天流独立补全层闭环', () => {
  it('按需懒初始化：未写入前不建库文件，读路径零 SQLite 开销', async () => {
    const { nt, supplementDbPath, store, msgs } = setupFixture();
    const readSpy = vi.spyOn(nt, 'executeSql');
    const writeSpy = vi.spyOn(nt, 'executeSqlWrite');

    expect(existsSync(supplementDbPath)).toBe(false);
    expect(store.hasSupplementsFor('group', '88888')).toBe(false);
    expect(await store.listForConversation('group', '88888')).toEqual([]);
    expect(
      await store.listForConversationRange('group', '88888', { minSeq: 1, maxSeq: 100 }),
    ).toEqual([]);
    expect(await store.listBySourceForward('fwd_msg_1')).toEqual([]);

    const latest = await msgs.getGroupLatest('88888', 20, { deferReplyMedia: true });
    // seq=12 (40800=NULL) 已由 GroupMsgDb 过滤，seq=13 (0 字节 BLOB) 尚未补全时保持原样
    expect(latest.map((m) => m.msgSeq)).toEqual([15n, 13n, 11n, 10n]);

    expect(existsSync(supplementDbPath)).toBe(false);
    expect(readSpy.mock.calls.filter(([p]) => p === supplementDbPath)).toHaveLength(0);
    expect(writeSpy.mock.calls.filter(([p]) => p === supplementDbPath)).toHaveLength(0);
  });

  it('建表写入、本地已有跳过、排除 total_seq 空壳（40011=1,40012=1,40009=1），且全程零写入 nt_msg.db', async () => {
    const { nt, sql, ntMsgDbPath, supplementDbPath, store } = setupFixture();
    const writeSpy = vi.spyOn(nt, 'executeSqlWrite');
    const beforeCount = sql.prepare('SELECT COUNT(*) AS c FROM group_msg_table').get() as {
      c: number;
    };

    const result = await store.upsertSupplements(
      [
        makeGroupItem(10, '冲突本地正常消息 10'),
        makeGroupItem(11, '冲突本地已删有正文 11'),
        makeGroupItem(12, '补全覆盖 NULL 空壳 12'),
        makeGroupItem(13, '补全覆盖 0 字节空壳 13'),
        makeGroupItem(14, '补全纯缺口 14'),
        // 官方占位群号应被拒绝
        makeGroupItem(16, '非法占位群', { convId: '284840486' }),
      ],
      { nowMs: 1700001000000 },
    );

    expect(existsSync(supplementDbPath)).toBe(true);
    expect(result.skippedInvalid).toHaveLength(1);
    expect(result.skippedExisting.map((s) => [s.msgSeq, s.existingMsgId])).toEqual([
      ['10', '10010'],
      ['11', '10011'],
    ]);
    expect(result.inserted.map((r) => r.msgSeq)).toEqual(['12', '13', '14']);
    expect(result.updated).toEqual([]);

    // 官方占位 senderUid/senderUin 不落盘为真实身份，同时完整保留快照字段与脱敏状态
    const rec14 = result.inserted.find((r) => r.msgSeq === '14')!;
    expect(rec14.senderUid).toBe('');
    expect(rec14.senderUin).toBe('');
    expect(rec14.sendNick).toBe('群友14');
    expect(rec14.sendMemberName).toBe('名片14');
    expect(rec14.sanitizationLevel).toBe('identity');
    expect(rec14.record.avatarEncryptedUin).toBe('enc_avatar_14');
    expect(rec14.record.sanitizationNote).toContain('一级脱敏');

    // 前置分流提示：目标 10..14 紧贴最新水位 15，提示优先在线历史补拉
    expect(result.roamingHint?.shouldPreferOnlineBackfill).toBe(true);
    expect(result.roamingHint?.message).toBe(ROAMING_HINT_MESSAGE);
    expect(result.roamingHint?.latestLocalSeq).toBe('15');

    // 重复写入相同 (kind, conv_id, msg_seq) 走更新而非重复插入
    const second = await store.upsertSupplements([
      makeGroupItem(14, '更新后的纯缺口 14', {
        sanitizationLevel: 'full',
        sendNick: 'QQ用户',
        sendMemberName: '',
      }),
    ]);
    expect(second.inserted).toEqual([]);
    expect(second.updated).toHaveLength(1);
    expect(second.updated[0]?.sanitizationLevel).toBe('full');

    // 零写 nt_msg.db 验证
    const ntWrites = writeSpy.mock.calls.filter(([p]) => p === ntMsgDbPath);
    expect(ntWrites).toHaveLength(0);
    const afterCount = sql.prepare('SELECT COUNT(*) AS c FROM group_msg_table').get() as {
      c: number;
    };
    expect(afterCount.c).toBe(beforeCount.c);
  });

  it('远古缺口不误报漫游期内提示，且 dryRun 不落盘不建库', async () => {
    const { sql, supplementDbPath, store } = setupFixture();
    sql
      .prepare(
        `INSERT INTO group_msg_table (
          "40001","40002","40003","40008","40009","40011","40012","40013",
          "40020","40021","40027","40033","40040","40041","40050","40800","40900"
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        19999,
        59999,
        50000,
        50000,
        1,
        2,
        1,
        0,
        'u_carol',
        '88888',
        '88888',
        10003,
        0,
        2,
        1750000000,
        encodeTextBody('最新消息 50000'),
        null,
      );

    const preview = await store.upsertSupplements(
      [makeGroupItem(14, '远古绝版消息 14', { sendTime: 1650000000 })],
      { dryRun: true, nowMs: 1750000100000 },
    );
    expect(preview.inserted).toHaveLength(1);
    expect(preview.roamingHint?.shouldPreferOnlineBackfill).toBe(false);
    expect(existsSync(supplementDbPath)).toBe(false);
  });

  it('主聊天流只读合并投影（Latest / Before / After / From），导出隔离，本地后续补齐时本地优先', async () => {
    const { sql, store, msgs } = setupFixture();
    await store.upsertSupplements(
      [makeGroupItem(12, '补全 12'), makeGroupItem(13, '补全 13'), makeGroupItem(14, '补全 14')],
      { nowMs: 1700002000000 },
    );

    const latest = await msgs.getGroupLatest('88888', 20, { deferReplyMedia: true });
    expect(latest.map((m) => m.msgSeq)).toEqual([15n, 14n, 13n, 12n, 11n, 10n]);
    const sup14 = latest.find((m) => m.msgSeq === 14n)!;
    expect(sup14.msgId < 0n).toBe(true);
    expect(sup14.forwardSupplement).toMatchObject({
      sourceForwardMsgId: 'fwd_msg_1',
      sourceForwardKind: 'group',
      sourceForwardConvId: '99999',
      supplementedAt: 1700002000000,
      sanitizationLevel: 'identity',
      sendNick: '群友14',
      sendMemberName: '名片14',
    });
    expect(sup14.elements).toEqual([{ type: 'text', data: { textContent: '补全 14' } }]);

    const before15 = await msgs.getGroupBefore('88888', 15n, 20, { deferReplyMedia: true });
    expect(before15.map((m) => m.msgSeq)).toEqual([14n, 13n, 12n, 11n, 10n]);

    const after11 = await msgs.getGroupAfter('88888', 11n, 20, { deferReplyMedia: true });
    expect(after11.map((m) => m.msgSeq)).toEqual([12n, 13n, 14n, 15n]);

    const from13 = await msgs.getGroupFrom('88888', 13n, 20, { deferReplyMedia: true });
    expect(from13.map((m) => m.msgSeq)).toEqual([15n, 14n, 13n]);

    // 导出用 withExportFilter 不携带补全层，绝不污染导出/统计
    const exportMsgs = msgs.withExportFilter();
    const exportPage = await exportMsgs.getGroupAfter('88888', 0n, 20, { deferReplyMedia: true });
    expect(exportPage.map((m) => m.msgSeq)).toEqual([10n, 11n, 13n, 15n]);
    expect(exportPage.some((m) => m.forwardSupplement)).toBe(false);

    // 若 QQ 原库后续同步来真实 seq=14，主聊天流优先本地事实，不重复展示补全
    sql
      .prepare(
        `INSERT INTO group_msg_table (
          "40001","40002","40003","40008","40009","40011","40012","40013",
          "40020","40021","40027","40033","40040","40041","40050","40800","40900"
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        10014,
        5014,
        14,
        14,
        1,
        2,
        1,
        0,
        'u_dave',
        '88888',
        '88888',
        10004,
        0,
        2,
        1700000140,
        encodeTextBody('本地后同步真实 14'),
        null,
      );
    const refreshed = await msgs.getGroupLatest('88888', 20, { deferReplyMedia: true });
    const rowsAt14 = refreshed.filter((m) => m.msgSeq === 14n);
    expect(rowsAt14).toHaveLength(1);
    expect(rowsAt14[0]?.msgId).toBe(10014n);
    expect(rowsAt14[0]?.forwardSupplement).toBeUndefined();
  });

  it('私聊支持 msgSeq 与无有效 msgSeq 的 (clientSeq, sendTime) 唯一键、区间投影与重复校验', async () => {
    const { store, msgs } = setupFixture();

    const res = await store.upsertSupplements([
      // 命中本地 seq=100 -> 跳过
      {
        kind: 'c2c',
        convId: 'u_friend',
        msgSeq: '100',
        clientSeq: '501',
        sendTime: 1700000100,
        sourceForwardKind: 'c2c',
        sourceForwardMsgId: 'fwd_c2c_1',
        sourceForwardConvId: 'u_other',
        sanitizationLevel: 'none',
        senderUid: 'u_friend',
        senderUin: '20001',
        sendNick: '好友',
        record: { elements: [{ type: 'text', data: { textContent: '重复 seq 100' } }] },
      },
      // 无 msgSeq 但命中本地 (clientSeq=501, sendTime=1700000100) -> 跳过
      {
        kind: 'c2c',
        convId: 'u_friend',
        msgSeq: '0',
        clientSeq: '501',
        sendTime: 1700000100,
        sourceForwardKind: 'c2c',
        sourceForwardMsgId: 'fwd_c2c_1',
        sourceForwardConvId: 'u_other',
        sanitizationLevel: 'identity',
        sendNick: '好友',
        record: { elements: [{ type: 'text', data: { textContent: '重复 clientSeq 501' } }] },
      },
      // 真实缺口：无 msgSeq，按 (clientSeq=502, sendTime=1700000200) 落盘
      {
        kind: 'c2c',
        convId: 'u_friend',
        msgSeq: '0',
        clientSeq: '502',
        sendTime: 1700000200,
        sourceForwardKind: 'c2c',
        sourceForwardMsgId: 'fwd_c2c_1',
        sourceForwardConvId: 'u_other',
        sanitizationLevel: 'identity',
        sendNick: '好友',
        record: { elements: [{ type: 'text', data: { textContent: '私聊绝版片段 502' } }] },
      },
      // 真实缺口：带 msgSeq=101
      {
        kind: 'c2c',
        convId: 'u_friend',
        msgSeq: '101',
        clientSeq: '5020',
        sendTime: 1700000150,
        sourceForwardKind: 'c2c',
        sourceForwardMsgId: 'fwd_c2c_1',
        sourceForwardConvId: 'u_other',
        sanitizationLevel: 'none',
        senderUid: 'u_friend',
        senderUin: '20001',
        sendNick: '好友',
        record: { elements: [{ type: 'text', data: { textContent: '私聊带序号缺口 101' } }] },
      },
    ]);

    expect(res.skippedExisting).toHaveLength(2);
    expect(res.inserted).toHaveLength(2);

    // 按 sendTime 区间读取同时返回有/无 msgSeq 的私聊补全记录
    const range = await store.listForConversationRange('c2c', 'u_friend', {
      minSendTime: 1700000120,
      maxSendTime: 1700000250,
      descending: false,
    });
    expect(range.map((r) => [r.msgSeq, r.clientSeq, r.sendTime])).toEqual([
      ['101', '5020', 1700000150],
      ['0', '502', 1700000200],
    ]);

    // 主聊天流私聊投影：无 msgSeq 的 502 按 sendTime 准确落在 101 (t=150) 与 102 (t=300) 之间
    const latest = await msgs.getC2cLatest('u_friend', 20, { deferReplyMedia: true });
    expect(latest.map((m) => [Number(m.sendTime), m.forwardSupplement?.seqless ?? false])).toEqual([
      [1700000300, false],
      [1700000200, true],
      [1700000150, false],
      [1700000100, false],
    ]);
  });

  it('私聊 seqless (msgSeq=0) 补全消息在 before 翻页缝隙与本地已无更早消息时不丢漏', async () => {
    const { store, msgs } = setupFixture();

    // 本地 c2c 基线已有：seq=100 (t=1700000100) 与 seq=102 (t=1700000300)
    // 写入两条 seqless 补全：
    // - gapMid: t=1700000200（落在 seq=100 与 seq=102 两页缝隙之间）
    // - oldest: t=1700000050（早于全部本地消息 seq=100）
    await store.upsertSupplements([
      {
        kind: 'c2c',
        convId: 'u_friend',
        msgSeq: '0',
        clientSeq: '601',
        sendTime: 1700000200,
        sourceForwardKind: 'c2c',
        sourceForwardMsgId: 'fwd_c2c_page',
        sourceForwardConvId: 'u_other',
        sanitizationLevel: 'identity',
        sendNick: '好友',
        record: { elements: [{ type: 'text', data: { textContent: '页缝 seqless 200' } }] },
      },
      {
        kind: 'c2c',
        convId: 'u_friend',
        msgSeq: '0',
        clientSeq: '600',
        sendTime: 1700000050,
        sourceForwardKind: 'c2c',
        sourceForwardMsgId: 'fwd_c2c_page',
        sourceForwardConvId: 'u_other',
        sanitizationLevel: 'identity',
        sendNick: '好友',
        record: { elements: [{ type: 'text', data: { textContent: '最老 seqless 50' } }] },
      },
    ]);

    // 1. 首屏 limit=1 仅取到 seq=102 (t=300)
    const page1 = await msgs.getC2cLatest('u_friend', 1, { deferReplyMedia: true });
    expect(page1.map((m) => [m.msgSeq, Number(m.sendTime)])).toEqual([[102n, 1700000300]]);

    // 2. 向上翻页 beforeSeq=102 (limit=2)：不传 beforeSendTime 时自动回查 seq=102 锚点时间 300，
    //    落在 100..300 缝隙里的 seqless (t=200) 必须被取到而非被 maxLocalTime=100 裁掉
    const page2 = await msgs.getC2cBefore('u_friend', 102n, 2, { deferReplyMedia: true });
    expect(page2.map((m) => [Number(m.sendTime), m.forwardSupplement?.seqless ?? false])).toEqual([
      [1700000200, true],
      [1700000100, false],
    ]);

    // 3. 继续向上翻页 beforeSeq=100：此时本地已无更早消息 (local.length === 0)，
    //    仍应返回更早的 seqless (t=50)，不被 hasSeqFilter && !hasTimeFilter 过滤掉
    const page3 = await msgs.getC2cBefore('u_friend', 100n, 2, { deferReplyMedia: true });
    expect(page3.map((m) => [Number(m.sendTime), m.forwardSupplement?.seqless ?? false])).toEqual([
      [1700000050, true],
    ]);

    // 4. 显式传入 beforeSendTime 时直接使用调用方上界
    const page3Explicit = await msgs.getC2cBefore('u_friend', 100n, 2, {
      deferReplyMedia: true,
      beforeSendTime: 1700000100,
    });
    expect(
      page3Explicit.map((m) => [Number(m.sendTime), m.forwardSupplement?.seqless ?? false]),
    ).toEqual([[1700000050, true]]);
  });

  it('重开持久化、单条撤销与按来源转发一键撤销', async () => {
    const { nt, supplementDbPath, session, store } = setupFixture();

    await store.upsertSupplements([
      makeGroupItem(12, '来源1-12', { sourceForwardMsgId: 'fwd_A' }),
      makeGroupItem(13, '来源1-13', { sourceForwardMsgId: 'fwd_A' }),
      makeGroupItem(14, '来源2-14', { sourceForwardMsgId: 'fwd_B' }),
    ]);
    store.dispose();

    // 重新构造 store 实例验证磁盘持久化
    const reopened = new ForwardSupplementStore(nt, supplementDbPath, session);
    const all = await reopened.listForConversation('group', '88888');
    expect(all.map((r) => [r.msgSeq, r.sourceForwardMsgId])).toEqual([
      ['12', 'fwd_A'],
      ['13', 'fwd_A'],
      ['14', 'fwd_B'],
    ]);

    const byA = await reopened.listBySourceForward('fwd_A');
    expect(byA.map((r) => r.msgSeq)).toEqual(['12', '13']);

    // 单条撤销
    expect(await reopened.removeSupplement('group', '88888', { msgSeq: '12' })).toBe(1);
    expect(await reopened.removeSupplement('group', '88888', { msgSeq: '12' })).toBe(0);
    expect((await reopened.listForConversation('group', '88888')).map((r) => r.msgSeq)).toEqual([
      '13',
      '14',
    ]);

    // 按来源转发一键撤销（仅移除 fwd_A，保留 fwd_B）
    expect(await reopened.removeBySourceForward('fwd_A')).toBe(1);
    expect((await reopened.listForConversation('group', '88888')).map((r) => r.msgSeq)).toEqual([
      '14',
    ]);

    // 撤完最后一条后快速检查变为 false
    expect(await reopened.removeBySourceForward('fwd_B')).toBe(1);
    expect(reopened.hasSupplementsFor('group', '88888')).toBe(false);
    expect(await reopened.listForConversation('group', '88888')).toEqual([]);
  });
});
