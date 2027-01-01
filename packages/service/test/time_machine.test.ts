import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AccountSession } from '@weq/account';
import { DATALINE_SELF_UID, ProtoMsg } from '@weq/codec';
import { MsgBody } from '@weq/codec/proto/msg/40800';
import { QqDb, type CollectionItem } from '@weq/db';
import { closeAllFixtureDbs, createSqliteStub, encodeTextMsgBody, fixtureDb } from '@weq/testkit';
import {
  TimeMachineService,
  beijingDayRange,
  projectConversationsAtTime,
  type TimeMachineContactHistorySource,
  type TimeMachineProfileExtrasSource,
  type TimeMachineQzoneSource,
} from '../src/account/time_machine';

const msgBodyCodec = new ProtoMsg(MsgBody);
const tempDirs: string[] = [];

const DATALINE_PHONE_UID = 'u_Wcc5rknRRqRO8y5gxMD6sA';

afterEach(() => {
  closeAllFixtureDbs();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function bjSec(isoWithOffset: string): number {
  return Math.floor(Date.parse(isoWithOffset) / 1000);
}

function createMsgSchema(dbPath: string) {
  const sql = fixtureDb(dbPath);
  sql.exec(`
    CREATE TABLE c2c_msg_table (
      "40001" INTEGER PRIMARY KEY,
      "40002" INTEGER,
      "40003" INTEGER,
      "40005" INTEGER,
      "40011" INTEGER,
      "40012" INTEGER,
      "40013" INTEGER,
      "40020" TEXT,
      "40021" TEXT,
      "40027" INTEGER,
      "40030" INTEGER,
      "40033" INTEGER,
      "40050" INTEGER,
      "40058" INTEGER,
      "40093" TEXT,
      "40800" BLOB
    );
    CREATE TABLE group_msg_table (
      "40001" INTEGER PRIMARY KEY,
      "40002" INTEGER,
      "40003" INTEGER,
      "40011" INTEGER,
      "40012" INTEGER,
      "40013" INTEGER,
      "40020" TEXT,
      "40027" TEXT,
      "40033" INTEGER,
      "40050" INTEGER,
      "40058" INTEGER,
      "40090" TEXT,
      "40093" TEXT,
      "40800" BLOB
    );
    CREATE TABLE dataline_msg_table (
      "40001" INTEGER PRIMARY KEY,
      "40002" INTEGER,
      "40003" INTEGER,
      "40011" INTEGER,
      "40012" INTEGER,
      "40013" INTEGER,
      "40020" TEXT,
      "40021" TEXT,
      "40030" INTEGER,
      "40033" INTEGER,
      "40050" INTEGER,
      "40800" BLOB
    );
    CREATE INDEX weq_tm_c2c_time ON c2c_msg_table("40050");
    CREATE INDEX weq_tm_group_time ON group_msg_table("40050");
    CREATE INDEX weq_tm_dataline_time ON dataline_msg_table("40050");
  `);
  return sql;
}

function createSpyReadOnlyQqDb(dbPath: string) {
  const executedSql: string[] = [];
  const baseStub = createSqliteStub();
  const msgDb = new QqDb(baseStub as never, { dbPath });
  const originalQuery = msgDb.query.bind(msgDb);
  vi.spyOn(msgDb, 'query').mockImplementation((sql: string, params?: never) => {
    executedSql.push(sql.trim());
    if (
      !/^\s*(SELECT|WITH|PRAGMA\s+table_info|PRAGMA\s+index_list|PRAGMA\s+index_info)/i.test(sql)
    ) {
      throw new Error(`Forbidden non-read-only SQL executed in TimeMachineService: ${sql}`);
    }
    return originalQuery(sql, params);
  });
  return { msgDb, executedSql };
}

function createMockSession(
  dbPath: string,
  overrides: {
    collections?: CollectionItem[];
    hasCollectionTable?: boolean;
    selfProfile?: {
      nick?: string;
      signature?: string;
      sigUpdateTime?: number;
      avatarUrl?: string;
    };
    aliceProfile?: {
      nick?: string;
      remark?: string;
      signature?: string;
      sigUpdateTime?: number;
      avatarUrl?: string;
    };
  } = {},
): AccountSession {
  const collections = overrides.collections ?? [];
  const hasCollectionTable = overrides.hasCollectionTable ?? true;

  const profiles = new Map<string, Record<string, unknown>>([
    [
      'u_self',
      {
        uid: 'u_self',
        uin: 10001n,
        nick: overrides.selfProfile?.nick ?? '当前本名',
        remark: '',
        signature: overrides.selfProfile?.signature ?? '2026年最新签名',
        sigUpdateTime: overrides.selfProfile?.sigUpdateTime ?? bjSec('2026-01-01T00:00:00+08:00'),
        avatarUrl: overrides.selfProfile?.avatarUrl ?? 'https://q.qlogo.cn/self-current',
      },
    ],
    [
      'u_alice',
      {
        uid: 'u_alice',
        uin: 20002n,
        nick: overrides.aliceProfile?.nick ?? 'AliceNow',
        remark: overrides.aliceProfile?.remark ?? '阿狸备注',
        signature: overrides.aliceProfile?.signature ?? 'Alice最新签名',
        sigUpdateTime: overrides.aliceProfile?.sigUpdateTime ?? bjSec('2026-02-01T00:00:00+08:00'),
        avatarUrl: overrides.aliceProfile?.avatarUrl ?? 'https://q.qlogo.cn/alice-current',
      },
    ],
    [
      'u_bob',
      {
        uid: 'u_bob',
        uin: 30003n,
        nick: 'Bob',
        remark: '',
        signature: '',
        sigUpdateTime: 0,
        avatarUrl: '',
      },
    ],
  ]);

  return {
    context: { uin: '10001', dbKey: '', algos: {} },
    selfUid: 'u_self',
    msgDbPath: dbPath,
    groupDetail: {
      detailsByGroupCodes: async (codes: bigint[]) =>
        codes
          .filter((c) => c === 88888n || c === 99999n)
          .map((c) => ({
            groupCode: c,
            name: c === 88888n ? '老友茶话会' : '周末徒步小队',
            remark: c === 88888n ? '寝室群' : '',
            memberCount: 18,
          })),
    },
    profileInfo: {
      profilesByUids: async (uids: string[]) =>
        uids.map((uid) => profiles.get(uid)).filter(Boolean),
      getProfileByUin: async (uin: bigint) => {
        for (const p of profiles.values()) {
          if (p.uin === uin) return p;
        }
        return null;
      },
    },
    uidMap: {
      uinByUid: (uid: string) => (uid === 'u_alice' ? 20002n : uid === 'u_bob' ? 30003n : null),
      uidByUin: (uin: bigint) => (uin === 20002n ? 'u_alice' : uin === 30003n ? 'u_bob' : null),
      sortNoByUid: (uid: string) => (uid === 'u_alice' ? 7n : null),
    },
    collection: {
      hasLocalList: async () => hasCollectionTable,
      listAll: async (limit = 50, offset = 0) => collections.slice(offset, offset + limit),
    },
  } as unknown as AccountSession;
}

describe('TimeMachineService — 全局只读、零未来泄露与 24h 时间轴', () => {
  it('严格执行 UTC+8 截断、排除脏分区/群同步占位行，并在同日拖动时命中缓存零重复查询', async () => {
    const dir = makeTempDir('weq-tm-conv-');
    const dbPath = join(dir, 'nt_msg.db');
    const sql = createMsgSchema(dbPath);

    const insC2c = sql.prepare(
      `INSERT INTO c2c_msg_table
       ("40001","40002","40003","40005","40011","40012","40013","40020","40021","40027","40030","40033","40050","40058","40093","40800")
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    );
    const insGroup = sql.prepare(
      `INSERT INTO group_msg_table
       ("40001","40002","40003","40011","40012","40013","40020","40027","40033","40050","40058","40090","40093","40800")
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    );
    const insDataline = sql.prepare(
      `INSERT INTO dataline_msg_table
       ("40001","40002","40003","40011","40012","40013","40020","40021","40030","40033","40050","40800")
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    );

    const tPrevDay = bjSec('2024-06-14T23:59:59+08:00');
    const tMorning = bjSec('2024-06-15T08:30:00+08:00');
    const tNoon = bjSec('2024-06-15T12:15:00+08:00');
    const tEvening = bjSec('2024-06-15T21:45:00+08:00');
    const tNextDay = bjSec('2024-06-16T00:00:00+08:00');

    // 前一日：Alice 发了 1 条（作为 2024-06-15 00:00 前的基准会话）
    insC2c.run(
      1,
      1001,
      1,
      1,
      2,
      1,
      0,
      'u_alice',
      'u_alice',
      7,
      20002,
      20002,
      tPrevDay,
      20240615,
      '昨日阿狸',
      encodeTextMsgBody('昨晚的晚安'),
    );
    // 2024-06-15 08:30：群 88888 发言（带当时群名片）
    insGroup.run(
      2,
      1002,
      10,
      2,
      1,
      0,
      'u_bob',
      '88888',
      30003,
      tMorning,
      19990101,
      '老鲍勃(旧名片)',
      'BobOld',
      encodeTextMsgBody('早安，周末去爬山吗？'),
    );
    // 脏分区 40027='0' 与群同步占位空壳（必须完全排除）
    insGroup.run(
      3,
      1003,
      11,
      2,
      1,
      0,
      'u_bob',
      '0',
      30003,
      tMorning + 10,
      20240615,
      null,
      null,
      encodeTextMsgBody('脏分区消息绝不能出现'),
    );
    insGroup.run(4, 1004, 12, 1, 1, 0, '', '88888', 0, tMorning + 20, 20240615, null, null, null);
    // 2024-06-15 12:15：数据线（我的手机）消息
    insDataline.run(
      5,
      1005,
      1,
      2,
      1,
      1,
      DATALINE_SELF_UID,
      DATALINE_PHONE_UID,
      0,
      10001,
      tNoon,
      encodeTextMsgBody('传给手机的午餐攻略'),
    );
    // 2024-06-15 21:45：Alice 晚上发言
    insC2c.run(
      6,
      1006,
      2,
      2,
      1,
      1,
      1,
      'u_self',
      'u_alice',
      7,
      10001,
      10001,
      tEvening,
      19990101,
      null,
      encodeTextMsgBody('今晚海风很舒服'),
    );
    // 次日零点（未来消息！绝对不能泄露到 2024-06-15 23:59:59）
    insC2c.run(
      7,
      1007,
      3,
      2,
      1,
      0,
      0,
      'u_alice',
      'u_alice',
      7,
      20002,
      20002,
      tNextDay,
      20240615,
      null,
      encodeTextMsgBody('未来的剧透消息'),
    );

    const { msgDb, executedSql } = createSpyReadOnlyQqDb(dbPath);
    const session = createMockSession(dbPath);
    const svc = new TimeMachineService(session, { msgDb });

    // 1. 截断到 09:00（午间数据线 & 晚间 Alice & 次日未来消息均不可见）
    const atMorning = await svc.listConversationsAsOf({ asOfSec: tMorning + 600 });
    expect(atMorning.dateKey).toBe('2024-06-15');
    expect(atMorning.conversations.map((c) => `${c.kind}:${c.conv}`)).toEqual([
      'group:88888',
      'c2c:u_alice',
    ]);
    expect(atMorning.conversations[0]!.lastPreviewText).toBe('早安，周末去爬山吗？');
    expect(atMorning.conversations[0]!.lastSenderName).toBe('老鲍勃(旧名片)');
    expect(atMorning.conversations[0]!.dayMessageCount).toBe(1);
    expect(atMorning.conversations[1]!.lastPreviewText).toBe('昨晚的晚安');
    expect(atMorning.conversations[1]!.dayMessageCount).toBe(0);
    expect(atMorning.totalDayMessages).toBe(1);

    const sqlCountAfterFirstQuery = executedSql.length;
    expect(sqlCountAfterFirstQuery).toBeGreaterThan(0);

    // 2. 同日拖动到 13:00 和 23:59:59 —— 命中日缓存，SQLite 查询次数必须保持为 0 新增！
    const atNoon = await svc.listConversationsAsOf({ asOfSec: tNoon + 60 });
    expect(atNoon.conversations.map((c) => `${c.kind}:${c.conv}`)).toEqual([
      'dataline:' + DATALINE_PHONE_UID,
      'group:88888',
      'c2c:u_alice',
    ]);
    expect(atNoon.conversations[0]!.name).toBe('我的手机');
    expect(atNoon.totalDayMessages).toBe(2);

    const atEndOfDay = await svc.listConversationsAsOf({
      asOfSec: beijingDayRange('2024-06-15').endInclusiveSec,
    });
    expect(atEndOfDay.conversations.map((c) => `${c.kind}:${c.conv}`)).toEqual([
      'c2c:u_alice',
      'dataline:' + DATALINE_PHONE_UID,
      'group:88888',
    ]);
    expect(atEndOfDay.conversations[0]!.lastPreviewText).toBe('今晚海风很舒服');
    expect(atEndOfDay.conversations[0]!.dayMessageCount).toBe(1);
    expect(atEndOfDay.totalDayMessages).toBe(3);

    // 确认未泄露次日消息
    expect(JSON.stringify(atEndOfDay)).not.toContain('未来的剧透消息');
    expect(JSON.stringify(atEndOfDay)).not.toContain('脏分区消息');

    // 确认同日拖动零额外 SQLite 查询！
    expect(executedSql.length).toBe(sqlCountAfterFirstQuery);

    // 3. 验证 hiddenConvs / deletedConvs / includeDataline 过滤
    const filtered = await svc.listConversationsAsOf({
      asOfSec: beijingDayRange('2024-06-15').endInclusiveSec,
      includeDataline: false,
      hiddenConvs: ['group:88888'],
    });
    expect(filtered.conversations.map((c) => `${c.kind}:${c.conv}`)).toEqual(['c2c:u_alice']);
    expect(filtered.totalDayMessages).toBe(1);
    expect(executedSql.length).toBe(sqlCountAfterFirstQuery);
  });

  it('getDayTimeline 返回严格升序的 24 小时事件流、00:00 前基准快照、精确小时分布与超量安全封顶', async () => {
    const dir = makeTempDir('weq-tm-timeline-');
    const dbPath = join(dir, 'nt_msg.db');
    const sql = createMsgSchema(dbPath);
    const insC2c = sql.prepare(
      `INSERT INTO c2c_msg_table
       ("40001","40002","40003","40005","40011","40012","40013","40020","40021","40027","40030","40033","40050","40058","40093","40800")
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    );

    const tBase = bjSec('2024-07-09T20:00:00+08:00');
    insC2c.run(
      1,
      1,
      1,
      1,
      2,
      1,
      0,
      'u_bob',
      'u_bob',
      2,
      30003,
      30003,
      tBase,
      0,
      null,
      encodeTextMsgBody('前一天 Bob 的消息'),
    );

    // 2024-07-10 分布于 01:00, 09:30, 15:00, 22:30 共 12 条消息
    const slots = [
      bjSec('2024-07-10T01:05:00+08:00'),
      bjSec('2024-07-10T09:30:00+08:00'),
      bjSec('2024-07-10T15:10:00+08:00'),
      bjSec('2024-07-10T22:35:00+08:00'),
    ];
    let id = 10;
    for (const baseT of slots) {
      for (let i = 0; i < 3; i++) {
        id += 1;
        insC2c.run(
          id,
          id,
          id,
          id,
          2,
          1,
          i % 2,
          i % 2 === 0 ? 'u_alice' : 'u_self',
          'u_alice',
          7,
          20002,
          i % 2 === 0 ? 20002 : 10001,
          baseT + i * 10,
          0,
          null,
          encodeTextMsgBody(`消息-${id}`),
        );
      }
    }

    const { msgDb } = createSpyReadOnlyQqDb(dbPath);
    const svc = new TimeMachineService(createMockSession(dbPath), { msgDb });

    // 全量模式
    const full = await svc.getDayTimeline({ dateKey: '2024-07-10' });
    expect(full.truncated).toBe(false);
    expect(full.baseConversations.map((c) => c.conv)).toEqual(['u_bob']);
    expect(full.baseConversations[0]!.dayMessageCount).toBe(0);
    expect(full.events).toHaveLength(12);
    expect(full.summary.totalMessages).toBe(12);
    expect(full.summary.hourlyCounts[1]).toBe(3);
    expect(full.summary.hourlyCounts[9]).toBe(3);
    expect(full.summary.hourlyCounts[15]).toBe(3);
    expect(full.summary.hourlyCounts[22]).toBe(3);
    // 严格升序校验
    for (let i = 1; i < full.events.length; i++) {
      expect(full.events[i]!.sendTime).toBeGreaterThanOrEqual(full.events[i - 1]!.sendTime);
    }

    // 内存投影与服务端 listConversationsAsOf 100% 一致
    const midSec = bjSec('2024-07-10T10:00:00+08:00');
    const projected = projectConversationsAtTime(full.baseConversations, full.events, midSec);
    const fromService = await svc.listConversationsAsOf({ asOfSec: midSec });
    expect(projected.conversations).toEqual(fromService.conversations);
    expect(projected.totalDayMessages).toBe(6);

    // 安全封顶模式（maxEvents = 4）保留全天精确 summary 且不会丢光晚间消息
    const capped = await svc.getDayTimeline({ dateKey: '2024-07-10', maxEvents: 4 });
    expect(capped.truncated).toBe(true);
    expect(capped.events).toHaveLength(4);
    expect(capped.summary.totalMessages).toBe(12);
    expect(capped.events[capped.events.length - 1]!.sendTime).toBeGreaterThanOrEqual(
      bjSec('2024-07-10T22:00:00+08:00'),
    );
  });

  it('getMessagesAsOf 严格截断未来消息、支持同秒游标分页并解码富媒体元素', async () => {
    const dir = makeTempDir('weq-tm-msgs-');
    const dbPath = join(dir, 'nt_msg.db');
    const sql = createMsgSchema(dbPath);
    const insGroup = sql.prepare(
      `INSERT INTO group_msg_table
       ("40001","40002","40003","40011","40012","40013","40020","40027","40033","40050","40058","40090","40093","40800")
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    );

    const t1 = bjSec('2024-08-01T10:00:00+08:00');
    const t2 = bjSec('2024-08-01T10:05:00+08:00');
    const tFuture = bjSec('2024-08-01T10:05:01+08:00');

    // 富媒体组合消息：引用 + 文本 + 图片 + 表情 + 文件 + 语音 + 视频
    const richBody = msgBodyCodec.encode({
      elements: [
        {
          elementType: 7,
          origMsgSeq: 1,
          origSenderUin: 20002,
          origSenderName: '阿狸',
          replyTextSummary: '原消息',
        },
        { elementType: 1, textContent: '看这张照片' },
        {
          elementType: 2,
          subType: 0,
          fileName: 'sunset.jpg',
          fileToken: 'tok-pic-1',
          fileSize: 102400,
          imgWidth: 1920,
          imgHeight: 1080,
          md5: '0123456789abcdef0123456789abcdef',
        },
        { elementType: 6, faceId: 14, faceText: '/微笑' },
        {
          elementType: 3,
          fileName: 'report.pdf',
          fileSize: 4096,
          fileToken: 'tok-file-1',
        },
        {
          elementType: 4,
          fileName: 'voice.amr',
          fileSize: 2048,
          fileToken: 'tok-ptt-1',
          pttDuration: 12,
        },
        {
          elementType: 5,
          fileName: 'clip.mp4',
          fileSize: 512000,
          fileToken: 'tok-vid-1',
          videoDuration: 8,
        },
      ],
    });

    // 同秒两条（msgId 100, 101）+ 后续一条（msgId 102）+ 未来一条（msgId 103）
    insGroup.run(
      100,
      1,
      1,
      2,
      1,
      0,
      'u_alice',
      '88888',
      20002,
      t1,
      0,
      '旧阿狸',
      null,
      encodeTextMsgBody('第一条'),
    );
    insGroup.run(
      101,
      2,
      2,
      2,
      1,
      1,
      'u_self',
      '88888',
      10001,
      t1,
      0,
      '我(2024)',
      null,
      encodeTextMsgBody('同秒第二条'),
    );
    insGroup.run(102, 3, 3, 2, 1, 0, 'u_bob', '88888', 30003, t2, 0, '群友老鲍', null, richBody);
    insGroup.run(
      103,
      4,
      4,
      2,
      1,
      0,
      'u_bob',
      '88888',
      30003,
      tFuture,
      0,
      '未来鲍',
      null,
      encodeTextMsgBody('绝不能泄露的未来消息'),
    );

    const { msgDb } = createSpyReadOnlyQqDb(dbPath);
    const svc = new TimeMachineService(createMockSession(dbPath), { msgDb });

    // 第 1 页（limit = 2，截断 t2）
    const p1 = await svc.getMessagesAsOf({ kind: 'group', conv: '88888', asOfSec: t2, limit: 2 });
    expect(p1.hasMore).toBe(true);
    expect(p1.messages.map((m) => m.msgId)).toEqual(['101', '102']);
    expect(p1.messages[0]!.isSelf).toBe(true);
    expect(p1.messages[1]!.senderName).toBe('群友老鲍');
    expect(p1.messages[1]!.elements.map((e) => e.type)).toEqual([
      'reply',
      'text',
      'pic',
      'face',
      'file',
      'ptt',
      'video',
    ]);
    expect(p1.nextBeforeSendTime).toBe(t1);
    expect(p1.nextBeforeMsgId).toBe('101');

    // 第 2 页（同秒游标续翻，精准拿到 msgId=100，无重复无遗漏）
    const p2 = await svc.getMessagesAsOf({
      kind: 'group',
      conv: '88888',
      asOfSec: t2,
      beforeSendTime: p1.nextBeforeSendTime!,
      beforeMsgId: p1.nextBeforeMsgId!,
      limit: 2,
    });
    expect(p2.hasMore).toBe(false);
    expect(p2.messages.map((m) => m.msgId)).toEqual(['100']);
    expect(p2.messages[0]!.senderName).toBe('旧阿狸');

    // 防御校验：即便恶意传入未来 beforeSendTime，也绝不泄露 tFuture
    const guard = await svc.getMessagesAsOf({
      kind: 'group',
      conv: '88888',
      asOfSec: t2,
      beforeSendTime: tFuture + 1000,
      limit: 10,
    });
    expect(guard.messages.map((m) => m.msgId)).toEqual(['100', '101', '102']);
  });

  it('getCollectionsAsOf 严格截断未来收藏并按最新优先排序', async () => {
    const dir = makeTempDir('weq-tm-coll-');
    const dbPath = join(dir, 'nt_msg.db');
    createMsgSchema(dbPath);

    const tOldMs = Date.parse('2023-05-01T10:00:00+08:00');
    const tCutMs = Date.parse('2024-05-01T18:00:00+08:00');
    const tFutureMs = Date.parse('2024-05-01T18:00:01+08:00');

    const items: CollectionItem[] = [
      {
        cid: 'c-future',
        type: 1,
        kind: 'text',
        createTime: tFutureMs,
        collectTime: tFutureMs,
        modifyTime: tFutureMs,
        author: { uid: 'u_alice', numId: 20002n },
        summary: { textSummary: { text: '未来收藏绝不能出现' } },
      },
      {
        cid: 'c-old',
        type: 2,
        kind: 'link',
        createTime: tOldMs,
        collectTime: tOldMs,
        modifyTime: tOldMs,
        author: { uid: 'u_alice', numId: 20002n },
        summary: { linkSummary: { url: 'https://example.com', title: '2023 文章' } },
      },
      {
        cid: 'c-at-cut',
        type: 1,
        kind: 'text',
        createTime: tCutMs,
        collectTime: 0, // 缺 collectTime 时回退 createTime
        modifyTime: tCutMs,
        author: { groupId: 88888n, uid: 'u_bob', numId: 30003n },
        summary: { textSummary: { text: '恰好在截断时刻的收藏' } },
      },
    ];

    const { msgDb } = createSpyReadOnlyQqDb(dbPath);
    const svc = new TimeMachineService(createMockSession(dbPath, { collections: items }), {
      msgDb,
    });

    const res = await svc.getCollectionsAsOf({ asOfSec: Math.floor(tCutMs / 1000), limit: 10 });
    expect(res.available).toBe(true);
    expect(res.total).toBe(2);
    expect(res.items.map((i) => i.cid)).toEqual(['c-at-cut', 'c-old']);
    expect(res.items[0]!.groupName).toBe('寝室群');
    expect(res.items[1]!.authorName).toBe('阿狸备注');
  });

  it('getProfileSnapshotAsOf 支持本人在线懒缓存落盘复用，以及联系人本地历史与诚实降级', async () => {
    const dir = makeTempDir('weq-tm-profile-');
    const cacheDir = join(dir, 'cache');
    const dbPath = join(dir, 'nt_msg.db');
    createMsgSchema(dbPath);

    const t2022 = bjSec('2022-03-01T00:00:00+08:00');
    const t2023 = bjSec('2023-06-01T00:00:00+08:00');
    const t2024 = bjSec('2024-06-01T00:00:00+08:00');
    const t2025 = bjSec('2025-06-01T00:00:00+08:00');

    const avatarHistory = vi.fn(async () => ({
      items: [
        {
          id: 'av-2025',
          url: 'https://q.qlogo.cn/av-2025',
          thumbnailUrl: 'https://q.qlogo.cn/av-2025-thumb',
          faceFlag: null,
          fileSize: null,
          firstUsedAt: t2025,
          lastUsedAt: null,
        },
        {
          id: 'av-2023',
          url: 'https://q.qlogo.cn/av-2023',
          thumbnailUrl: 'https://q.qlogo.cn/av-2023-thumb',
          faceFlag: null,
          fileSize: null,
          firstUsedAt: t2023,
          lastUsedAt: t2025 - 10,
        },
      ],
      hasMore: false,
      nextCursor: null,
    }));
    const signatureHistory = vi.fn(async () => ({
      items: [
        {
          id: 'sig-2025',
          createdAt: t2025,
          text: '2025新签名',
          likes: null,
          likeUsers: [],
          commentItems: [],
        },
        {
          id: 'sig-2023',
          createdAt: t2023 + 3600,
          text: '夏风正好',
          action: '在海边',
          likes: null,
          likeUsers: [],
          commentItems: [],
        },
      ],
      hasMore: false,
      nextCursor: null,
    }));

    const profileExtras: TimeMachineProfileExtrasSource = {
      avatarHistory,
      signatureHistory,
    };

    const contactHistory: TimeMachineContactHistorySource = {
      fieldVersions: async (entity, field) => {
        if (entity === 'friend:u_alice' && field === 'nick') {
          return {
            rows: [
              { id: 2, first_at: t2025 * 1000, last_at: t2025 * 1000, value: 'Alice2025' },
              { id: 1, first_at: t2023 * 1000, last_at: t2024 * 1000, value: 'Alice2023' },
            ],
            nextBefore: null,
          };
        }
        if (entity === 'friend:u_alice' && field === 'signature') {
          return {
            rows: [
              { id: 4, first_at: (t2024 + 100) * 1000, last_at: (t2024 + 100) * 1000, value: '' },
              { id: 3, first_at: t2023 * 1000, last_at: t2024 * 1000, value: '旧签名2023' },
            ],
            nextBefore: null,
          };
        }
        return { rows: [], nextBefore: null };
      },
    };

    const { msgDb } = createSpyReadOnlyQqDb(dbPath);
    const session = createMockSession(dbPath);
    const fixedNow = () => Date.parse('2026-09-01T12:00:00+08:00');

    const svc1 = new TimeMachineService(session, {
      msgDb,
      cacheDirectory: cacheDir,
      isOnline: () => true,
      profileExtras,
      contactHistory,
      now: fixedNow,
    });

    // 1. 本人 2024-06-01：首次在线懒加载并落盘，精确命中 2023 头像与签名，绝不泄露 2025
    const self2024 = await svc1.getProfileSnapshotAsOf({
      asOfSec: t2024,
      allowOnlineCache: true,
    });
    expect(self2024.isSelf).toBe(true);
    expect(self2024.fidelity).toBe('exact');
    expect(self2024.avatarUrl.value).toBe('https://q.qlogo.cn/av-2023');
    expect(self2024.avatarUrl.fidelity).toBe('exact');
    expect(self2024.signature.value).toBe('在海边 夏风正好');
    expect(self2024.signature.fidelity).toBe('exact');
    expect(self2024.cacheStatus?.refreshedOnline).toBe(true);
    expect(avatarHistory).toHaveBeenCalledTimes(1);
    expect(signatureHistory).toHaveBeenCalledTimes(1);

    // 2. 重建服务实例，同日复用磁盘缓存 —— 零重复在线拉取！
    const svc2 = new TimeMachineService(session, {
      msgDb,
      cacheDirectory: cacheDir,
      isOnline: () => true,
      profileExtras,
      contactHistory,
      now: fixedNow,
    });
    const self2022 = await svc2.getProfileSnapshotAsOf({
      asOfSec: t2022,
      allowOnlineCache: true,
    });
    expect(avatarHistory).toHaveBeenCalledTimes(1);
    expect(signatureHistory).toHaveBeenCalledTimes(1);
    // 早于所有历史头像/签名记录：头像诚实降级为 fallback，签名不可伪造为 unavailable
    expect(self2022.avatarUrl.fidelity).toBe('fallback');
    expect(self2022.signature.fidelity).toBe('unavailable');
    expect(self2022.signature.value).toBeNull();
    expect(self2022.fidelity).toBe('fallback');

    // 3. 联系人 Alice 在 2024-06-01：命中 2023 历史昵称与旧签名，不泄露 2025
    const alice2024 = await svc2.getProfileSnapshotAsOf({
      asOfSec: t2024,
      targetUin: '20002',
    });
    expect(alice2024.isSelf).toBe(false);
    expect(alice2024.fidelity).toBe('exact');
    expect(alice2024.nick.value).toBe('Alice2023');
    expect(alice2024.nick.fidelity).toBe('exact');
    expect(alice2024.signature.value).toBe('旧签名2023');

    // 4. 联系人 Alice 在清空签名之后（t2024 + 200）：应忠实反映已清空 ""，不复活旧签名
    const aliceCleared = await svc2.getProfileSnapshotAsOf({
      asOfSec: t2024 + 200,
      targetUin: '20002',
    });
    expect(aliceCleared.signature.fidelity).toBe('exact');
    expect(aliceCleared.signature.value).toBe('');

    // 5. 联系人 Alice 早于记录起点（2022）：诚实回退 fallback / unavailable
    const alice2022 = await svc2.getProfileSnapshotAsOf({
      asOfSec: t2022,
      targetUin: '20002',
    });
    expect(alice2022.fidelity).toBe('fallback');
    expect(alice2022.nick.fidelity).toBe('fallback');
    expect(alice2022.signature.fidelity).toBe('unavailable');
    expect(alice2022.signature.value).toBeNull();
  });

  it('getQzoneAsOf 支持离线诚实提示、同月日走 getQzoneMemories 缓存、以及受限翻页 out_of_range / empty / loaded', async () => {
    const dir = makeTempDir('weq-tm-qzone-');
    const cacheDir = join(dir, 'cache');
    const dbPath = join(dir, 'nt_msg.db');
    createMsgSchema(dbPath);

    const fixedNow = () => Date.parse('2026-05-01T15:00:00+08:00');
    const getQzoneMemories = vi.fn(async (year: number) => ({
      feeds: [
        {
          uin: 10001,
          nickname: '我自己',
          time: bjSec(`${year}-05-01T10:30:00+08:00`),
          appid: 311,
          key: `mem-${year}`,
          html: '<p>五一快乐！<img src="https://img.example.com/1.jpg" /></p>',
        },
        {
          uin: 10001,
          nickname: '我自己',
          time: bjSec(`${year}-05-02T00:00:01+08:00`),
          appid: 311,
          key: `mem-wrong-day`,
          html: '<p>次日内容必须被过滤</p>',
        },
      ],
      hasMore: false,
    }));

    // 构造 20 条/页的说说分页：第 1 页覆盖 2025-10-10 ~ 2025-10-01，第 2 页覆盖 2025-09-20 ~ 2025-09-01
    const getQzoneMsgList = vi.fn(async (_uin: string, pos = 0, num = 20) => {
      const makePage = (startTs: number, tag: string) =>
        Array.from({ length: num }, (_, i) => ({
          tid: `${tag}-${i}`,
          content: `说说 ${tag}-${i}`,
          time: startTs - i * 3600,
          commentNum: 2,
          isPrivate: false,
          images: [],
          videos: [],
        }));

      if (pos === 0) {
        return {
          owner: { uin: '10001', nickname: '我自己' },
          total: 200,
          totalKnown: true as const,
          list: makePage(bjSec('2025-10-10T20:00:00+08:00'), 'p1'),
        };
      }
      if (pos === 20) {
        return {
          owner: { uin: '10001', nickname: '我自己' },
          total: 200,
          totalKnown: true as const,
          list: makePage(bjSec('2025-09-20T18:00:00+08:00'), 'p2'),
        };
      }
      return {
        owner: { uin: '10001', nickname: '我自己' },
        total: 200,
        totalKnown: true as const,
        list: [],
      };
    });

    const qzone: TimeMachineQzoneSource = { getQzoneMemories, getQzoneMsgList };
    const { msgDb } = createSpyReadOnlyQqDb(dbPath);
    const session = createMockSession(dbPath);

    // 1. 离线诚实返回 offline
    const offlineSvc = new TimeMachineService(session, {
      msgDb,
      cacheDirectory: cacheDir,
      isOnline: () => false,
      qzone,
      now: fixedNow,
    });
    const offlineRes = await offlineSvc.getQzoneAsOf({ dateKey: '2024-05-01', allowOnline: true });
    expect(offlineRes.status).toBe('offline');
    expect(offlineRes.posts).toEqual([]);

    // 2. 在线且目标日期 MM-DD 恰好等于今日（05-01）：优先走 getQzoneMemories(2024)
    const onlineSvc = new TimeMachineService(session, {
      msgDb,
      cacheDirectory: cacheDir,
      isOnline: () => true,
      qzone,
      now: fixedNow,
    });
    const memRes = await onlineSvc.getQzoneAsOf({ dateKey: '2024-05-01', allowOnline: true });
    expect(memRes.status).toBe('loaded');
    expect(memRes.fromCache).toBe(false);
    expect(memRes.posts).toHaveLength(1);
    expect(memRes.posts[0]!.content).toBe('五一快乐！');
    expect(memRes.posts[0]!.images).toEqual(['https://img.example.com/1.jpg']);
    expect(getQzoneMemories).toHaveBeenCalledWith(2024);

    // 再次请求同日：命中磁盘缓存，不再联网！
    const memCached = await onlineSvc.getQzoneAsOf({ dateKey: '2024-05-01', allowOnline: false });
    expect(memCached.status).toBe('loaded');
    expect(memCached.fromCache).toBe(true);
    expect(getQzoneMemories).toHaveBeenCalledTimes(1);

    // 3. 非今日 MM-DD：受限翻页命中当日（2025-10-10）
    const loadedDay = await onlineSvc.getQzoneAsOf({
      dateKey: '2025-10-10',
      allowOnline: true,
      maxPages: 2,
    });
    expect(loadedDay.status).toBe('loaded');
    expect(loadedDay.posts.length).toBeGreaterThan(0);
    expect(loadedDay.pagesScanned).toBe(2); // 翻到第 2 页 coveredFromSec < 2025-10-10 00:00 后立即停手

    // 4. 在已覆盖时间窗口内无说说（2025-10-05）：直接命中缓存返回 empty，零额外请求
    const prevCalls = getQzoneMsgList.mock.calls.length;
    const emptyDay = await onlineSvc.getQzoneAsOf({
      dateKey: '2025-10-05',
      allowOnline: true,
      maxPages: 2,
    });
    expect(emptyDay.status).toBe('empty');
    expect(emptyDay.fromCache).toBe(true);
    expect(getQzoneMsgList.mock.calls.length).toBe(prevCalls);

    // 5. 非常早的日期（2020-01-01），设置 maxPages=1 触顶后诚实返回 out_of_range（绝不挂死）
    const outOfRangeSvc = new TimeMachineService(session, {
      msgDb,
      cacheDirectory: makeTempDir('weq-tm-qzone-oor-'),
      isOnline: () => true,
      qzone: {
        getQzoneMsgList: vi.fn(async (_uin: string, pos = 0, num = 20) => ({
          owner: { uin: '10001', nickname: '我自己' },
          total: 5000,
          totalKnown: true as const,
          list: Array.from({ length: num }, (_, i) => ({
            tid: `recent-${pos + i}`,
            content: '近期动态',
            time: bjSec('2025-12-01T12:00:00+08:00') - (pos + i) * 3600,
            commentNum: 0,
            isPrivate: false,
            images: [],
            videos: [],
          })),
        })),
      },
      now: fixedNow,
    });
    const oor = await outOfRangeSvc.getQzoneAsOf({
      dateKey: '2020-01-01',
      allowOnline: true,
      maxPages: 1,
    });
    expect(oor.status).toBe('out_of_range');
    expect(oor.pagesScanned).toBe(1);
    expect(oor.posts).toEqual([]);
  });

  it('覆盖 c2c/dataline 消息查询、空收藏库降级与非法日期参数校验', async () => {
    const dir = makeTempDir('weq-tm-edge-');
    const dbPath = join(dir, 'nt_msg.db');
    const sql = createMsgSchema(dbPath);
    const insC2c = sql.prepare(
      `INSERT INTO c2c_msg_table
       ("40001","40002","40003","40005","40011","40012","40013","40020","40021","40027","40030","40033","40050","40058","40093","40800")
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    );
    const insDataline = sql.prepare(
      `INSERT INTO dataline_msg_table
       ("40001","40002","40003","40011","40012","40013","40020","40021","40030","40033","40050","40800")
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    );

    const t1 = bjSec('2024-02-29T10:00:00+08:00'); // 闰年 2 月 29 日
    const t2 = bjSec('2024-02-29T10:01:00+08:00');
    insC2c.run(
      1,
      1,
      1,
      10,
      2,
      1,
      0,
      'u_bob',
      'u_bob',
      null,
      30003,
      30003,
      t1,
      0,
      null,
      encodeTextMsgBody('无 sortNo 的私聊'),
    );
    insC2c.run(
      2,
      2,
      2,
      11,
      2,
      1,
      0,
      'u_bob',
      'u_bob',
      null,
      30003,
      30003,
      t2,
      0,
      null,
      encodeTextMsgBody('未来一分钟私聊'),
    );

    insDataline.run(
      10,
      1,
      1,
      2,
      1,
      1,
      DATALINE_SELF_UID,
      DATALINE_PHONE_UID,
      0,
      10001,
      t1,
      encodeTextMsgBody('电脑发给手机'),
    );
    insDataline.run(
      11,
      2,
      2,
      2,
      1,
      0,
      DATALINE_PHONE_UID,
      DATALINE_PHONE_UID,
      0,
      10001,
      t1 + 10,
      encodeTextMsgBody('手机发回电脑'),
    );
    insDataline.run(
      12,
      3,
      3,
      2,
      1,
      0,
      DATALINE_PHONE_UID,
      DATALINE_PHONE_UID,
      0,
      10001,
      t2,
      encodeTextMsgBody('未来数据线消息'),
    );

    const { msgDb } = createSpyReadOnlyQqDb(dbPath);
    const svc = new TimeMachineService(createMockSession(dbPath, { hasCollectionTable: false }), {
      msgDb,
    });

    const c2c = await svc.getMessagesAsOf({ kind: 'c2c', conv: 'u_bob', asOfSec: t1 });
    expect(c2c.messages.map((m) => m.msgId)).toEqual(['1']);
    expect(c2c.messages[0]!.clientSeq).toBe('10');

    const dl = await svc.getMessagesAsOf({
      kind: 'dataline',
      conv: DATALINE_PHONE_UID,
      asOfSec: t1 + 10,
    });
    expect(dl.messages.map((m) => ({ id: m.msgId, isSelf: m.isSelf }))).toEqual([
      { id: '10', isSelf: true },
      { id: '11', isSelf: false },
    ]);

    // 缺失 collection.db 表时安全返回 available: false
    const emptyColl = await svc.getCollectionsAsOf({ asOfSec: t1 });
    expect(emptyColl).toEqual({
      asOfSec: t1,
      items: [],
      total: 0,
      hasMore: false,
      available: false,
    });

    // 非闰年 2 月 29 日校验失败
    await expect(svc.getDayTimeline({ dateKey: '2023-02-29' })).rejects.toThrow(
      '无效的北京日期格式',
    );
    await expect(svc.getQzoneAsOf({ dateKey: '2023-02-29' })).rejects.toThrow('无效的北京日期格式');
    // 闰年 2 月 29 日正常通过
    const leap = await svc.getDayTimeline({ dateKey: '2024-02-29' });
    expect(leap.summary.totalMessages).toBe(5);
  });
});
