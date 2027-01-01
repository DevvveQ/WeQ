import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProtoMsg } from '@weq/codec';
import { MsgBody } from '@weq/codec/proto/msg/40800';
import { GroupBulletinBody } from '@weq/codec/proto/group_info/64205';
import { QqDb, type CollectionItem } from '@weq/db';
import { closeAllFixtureDbs, createSqliteStub, encodeTextMsgBody, fixtureDb } from '@weq/testkit';
import type { AccountSession } from '@weq/account';
import {
  OnThisDayService,
  type OnThisDayOnlineProviders,
  type OnThisDayYearSlice,
} from '../src/account/on_this_day';

const msgBodyCodec = new ProtoMsg(MsgBody);
const bulletinCodec = new ProtoMsg(GroupBulletinBody);
const tempDirs: string[] = [];

afterEach(() => {
  closeAllFixtureDbs();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function encodeMixedTextAndPic(text: string, md5: string, fileName: string): Uint8Array {
  return msgBodyCodec.encode({
    elements: [
      { elementType: 1, textContent: text },
      {
        elementType: 2,
        subType: 0,
        fileName,
        fileToken: `tok-${md5.slice(0, 8)}`,
        fileSize: 204800,
        imgWidth: 1600,
        imgHeight: 1200,
        md5,
      },
    ],
  });
}

function encodePicOnly(md5: string, fileName: string): Uint8Array {
  return msgBodyCodec.encode({
    elements: [
      {
        elementType: 2,
        subType: 0,
        fileName,
        fileToken: `tok-${md5.slice(0, 8)}`,
        fileSize: 204800,
        imgWidth: 1600,
        imgHeight: 1200,
        md5,
      },
    ],
  });
}

function encodeArkOnly(prompt: string): Uint8Array {
  return msgBodyCodec.encode({
    elements: [
      {
        elementType: 10,
        arkData: JSON.stringify({ app: 'com.tencent.miniapp', prompt }),
      },
    ],
  });
}

function createMsgSchema(dbPath: string) {
  const sql = fixtureDb(dbPath);
  sql.exec(`
    CREATE TABLE c2c_msg_table (
      "40001" INTEGER PRIMARY KEY,
      "40003" INTEGER,
      "40011" INTEGER,
      "40012" INTEGER,
      "40013" INTEGER,
      "40020" TEXT,
      "40021" TEXT,
      "40030" INTEGER,
      "40033" INTEGER,
      "40050" INTEGER,
      "40058" INTEGER,
      "40800" BLOB
    );
    CREATE TABLE group_msg_table (
      "40001" INTEGER PRIMARY KEY,
      "40003" INTEGER,
      "40011" INTEGER,
      "40012" INTEGER,
      "40013" INTEGER,
      "40020" TEXT,
      "40027" TEXT,
      "40033" INTEGER,
      "40050" INTEGER,
      "40058" INTEGER,
      "40800" BLOB
    );
    CREATE TABLE dataline_msg_table (
      "40001" INTEGER PRIMARY KEY,
      "40003" INTEGER,
      "40011" INTEGER,
      "40012" INTEGER,
      "40013" INTEGER,
      "40020" TEXT,
      "40021" TEXT,
      "40050" INTEGER,
      "40800" BLOB
    );
    CREATE TABLE weq_recall_log (
      msgid INTEGER PRIMARY KEY,
      conv TEXT,
      table_kind TEXT,
      sender_uid TEXT,
      revoke_uid TEXT,
      orig_seq INTEGER,
      recall_ts INTEGER,
      orig_body BLOB
    );
    CREATE INDEX weq_annual_sendtime_src_c2c ON c2c_msg_table("40050", "40013");
    CREATE INDEX weq_annual_sendtime_src_group ON group_msg_table("40050", "40013");
  `);
  return sql;
}

function createBaseSession(
  dbPath: string,
  overrides: Partial<AccountSession> = {},
): AccountSession {
  return {
    context: { uin: '10001', dbKey: '', algos: {} },
    selfUid: 'u_self',
    msgDbPath: dbPath,
    groupDetail: {
      detailsByGroupCodes: async (codes: bigint[]) =>
        codes.map((c) => ({
          groupCode: c,
          groupName: c === 88888n ? '老友茶话会' : c === 99999n ? '深夜摄影社' : `群${c}`,
          remark: c === 88888n ? '大学寝室群' : '',
          ownerUid: c === 88888n ? 'u_self' : 'u_bob',
          createTime: 0,
          memberCount: 20,
        })),
      listAll: async () => [],
    },
    profileInfo: {
      profilesByUids: async (uids: string[]) =>
        uids
          .map((uid) => {
            if (uid === 'u_alice') {
              return { uid, uin: 20002n, nick: 'Alice', remark: '阿狸', avatarUrl: '' };
            }
            if (uid === 'u_bob') {
              return { uid, uin: 30003n, nick: 'Bob', remark: '', avatarUrl: '' };
            }
            if (uid === 'u_carol') {
              return { uid, uin: 40004n, nick: 'Carol', remark: '卡罗尔', avatarUrl: '' };
            }
            if (uid === 'u_bot') {
              return { uid, uin: 2854196310n, nick: 'Q群管家', remark: '', avatarUrl: '' };
            }
            return null;
          })
          .filter(Boolean),
      botUids: async () => new Set(['u_bot']),
    },
    uidMap: {
      uinByUid: (uid: string) =>
        uid === 'u_alice' ? 20002n : uid === 'u_bob' ? 30003n : uid === 'u_carol' ? 40004n : null,
      uidByUin: (uin: bigint) =>
        uin === 20002n ? 'u_alice' : uin === 30003n ? 'u_bob' : uin === 40004n ? 'u_carol' : null,
    },
    ...overrides,
  } as unknown as AccountSession;
}

function collectAnchorIdsInSlice(slice: OnThisDayYearSlice): Set<string> {
  const ids = new Set<string>();
  for (const h of slice.highlights) ids.add(h.id);
  for (const p of slice.photos) ids.add(p.id);
  for (const c of slice.collections) ids.add(c.id);
  for (const e of slice.groupEssences) ids.add(e.id);
  for (const b of slice.groupBulletins) ids.add(b.id);
  for (const a of slice.anniversaries) ids.add(a.id);
  for (const q of slice.qzoneMemories ?? []) ids.add(q.id);
  for (const s of slice.signatures ?? []) ids.add(s.id);
  for (const m of slice.firstSeenMemes) ids.add(m.id);
  for (const conv of slice.conversations) {
    ids.add(`${conv.kind}:${conv.conv}:${conv.firstMsgId || conv.sampleMsgId}`);
  }
  return ids;
}

describe('M1 统一多源回忆引擎：均衡分桶采样、胶囊 100% 一致、全五层数据源与范围过滤', () => {
  it('全天 6 时段均衡采样 + 顶会话锚点保底：上午 600 条群聊刷屏绝不挤丢下午/晚间消息与照片', async () => {
    const dir = makeTempDir('weq-otd-balanced-');
    const dbPath = join(dir, 'nt_msg.db');
    const sql = createMsgSchema(dbPath);
    const insGroup = sql.prepare(
      `INSERT INTO group_msg_table ("40001","40003","40011","40012","40013","40020","40027","40033","40050","40058","40800")
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    );
    const insC2c = sql.prepare(
      `INSERT INTO c2c_msg_table ("40001","40003","40011","40012","40013","40020","40021","40030","40033","40050","40058","40800")
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    );

    // 上午 08:00-10:00 群 88888 连续 600 条水消息（远超旧版 180 / 450 截断线）
    const tMorning = Date.parse('2024-05-10T08:00:00+08:00') / 1000;
    for (let i = 0; i < 600; i++) {
      insGroup.run(
        1000 + i,
        1000 + i,
        2,
        1,
        0,
        'u_bob',
        '88888',
        30003,
        tMorning + i * 5,
        0,
        encodeTextMsgBody(`早安水群第 ${i} 条消息打卡`),
      );
    }

    // 下午 14:30 群 99999 两条重要讨论（必须保住 firstMsgId 与 sampleMsgId）
    const tAfternoon = Date.parse('2024-05-10T14:30:00+08:00') / 1000;
    insGroup.run(
      2001,
      2001,
      2,
      1,
      0,
      'u_carol',
      '99999',
      40004,
      tAfternoon,
      0,
      encodeTextMsgBody('下午阳光穿过梧桐树叶的逆光太绝了，我用长焦连拍了十几张！'),
    );
    insGroup.run(
      2002,
      2002,
      2,
      1,
      1,
      'u_self',
      '99999',
      10001,
      tAfternoon + 45,
      0,
      encodeTextMsgBody('发群里看看原片，周末我也想去同一条街扫街！'),
    );

    // 晚间 21:30 群 88888 一条优质晚间总结 + 晚间 22:10 私聊阿狸照片与深聊
    const tEvening = Date.parse('2024-05-10T21:30:00+08:00') / 1000;
    const eveningMd5 = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
    insGroup.run(
      3001,
      3001,
      2,
      1,
      0,
      'u_bob',
      '88888',
      30003,
      tEvening,
      0,
      encodeTextMsgBody('今晚天台的风好温柔，大家一起吃烧烤聊到了十点半，真开心。'),
    );
    insC2c.run(
      4001,
      4001,
      2,
      1,
      0,
      'u_alice',
      'u_alice',
      20002,
      20002,
      tEvening + 2400,
      0,
      encodeMixedTextAndPic(
        '今晚散步路过江边拍到绝美蓝调时刻，特意第一时间发给你看！',
        eveningMd5,
        'evening_river.jpg',
      ),
    );

    const nt = createSqliteStub();
    const service = new OnThisDayService(createBaseSession(dbPath), {
      msgDb: new QqDb(nt, { dbPath }),
      hasLocalPhoto: () => true,
      now: () => Date.parse('2026-05-10T10:00:00+08:00'),
    });

    const day = await service.getDay({ month: 5, day: 10 });
    const slice = day.years[0]!;
    expect(slice.totalMessages).toBe(604);

    // 1. 下午群 99999 必须保留真实锚点
    const conv99999 = slice.conversations.find((c) => c.conv === '99999');
    expect(conv99999).toBeDefined();
    expect(conv99999!.firstMsgId).toBe('2001');
    expect(conv99999!.sampleMsgId).toBe('2002');

    // 2. 晚间照片与晚间高光必须被采到
    expect(slice.photos.some((p) => p.md5 === eveningMd5)).toBe(true);
    expect(slice.highlights.some((h) => h.text.includes('蓝调时刻'))).toBe(true);
    expect(slice.highlights.some((h) => h.text.includes('天台的风好温柔'))).toBe(true);
  });

  it('getSummary 与 getDay 100% 锚点一致，且严格禁止跨会话混拼缩略图', async () => {
    const dir = makeTempDir('weq-otd-capsule-consistency-');
    const dbPath = join(dir, 'nt_msg.db');
    const sql = createMsgSchema(dbPath);
    const insC2c = sql.prepare(
      `INSERT INTO c2c_msg_table ("40001","40003","40011","40012","40013","40020","40021","40030","40033","40050","40058","40800")
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    );
    const insGroup = sql.prepare(
      `INSERT INTO group_msg_table ("40001","40003","40011","40012","40013","40020","40027","40033","40050","40058","40800")
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    );

    const t2024 = Date.parse('2024-06-01T19:00:00+08:00') / 1000;
    const t2023 = Date.parse('2023-06-01T15:00:00+08:00') / 1000;

    // 2024 年：
    // - 阿狸（u_alice）只有一条极高质量纯文字语录（无照片）
    // - 群 88888 只有一张本地照片（无优质文字）
    // - Bob（u_bob）同时有优质文字和同会话照片
    insC2c.run(
      1,
      1,
      2,
      1,
      0,
      'u_alice',
      'u_alice',
      20002,
      20002,
      t2024,
      0,
      encodeTextMsgBody('今天傍晚的云像一幅油画，真想把这一刻永远留下来！'),
    );
    insGroup.run(
      2,
      2,
      2,
      1,
      0,
      'u_carol',
      '88888',
      40004,
      t2024 + 30,
      0,
      encodePicOnly('11111111111111111111111111111111', 'group_only.jpg'),
    );
    insC2c.run(
      3,
      3,
      2,
      1,
      0,
      'u_bob',
      'u_bob',
      30003,
      30003,
      t2024 + 120,
      0,
      encodeMixedTextAndPic(
        '带相机爬完山顶终于拍到日落金山，快看这张成片！',
        '22222222222222222222222222222222',
        'bob_sunset.jpg',
      ),
    );

    // 2023 年多条回忆验证跨年份 candidates 汇聚
    insC2c.run(
      4,
      4,
      2,
      1,
      1,
      'u_self',
      'u_alice',
      20002,
      10001,
      t2023,
      0,
      encodeTextMsgBody('儿童节快乐呀，今天去游乐园坐了摩天轮，风吹得好舒服。'),
    );
    insGroup.run(
      5,
      5,
      2,
      1,
      0,
      'u_carol',
      '99999',
      40004,
      t2023 + 100,
      0,
      encodeMixedTextAndPic(
        '去年六一大家在海边放烟花的照片翻出来了，太怀念了！',
        '33333333333333333333333333333333',
        'fireworks.jpg',
      ),
    );

    const nt = createSqliteStub();
    const service = new OnThisDayService(createBaseSession(dbPath), {
      msgDb: new QqDb(nt, { dbPath }),
      hasLocalPhoto: () => true,
      now: () => Date.parse('2026-06-01T12:00:00+08:00'),
    });

    const summary = await service.getSummary({ forceRefresh: true });
    const day = await service.getDay({ month: 6, day: 1 });

    expect(summary.hasData).toBe(true);
    expect(summary.candidates.length).toBeGreaterThanOrEqual(4);
    expect(summary.candidates.length).toBeLessThanOrEqual(12);

    // 1. 每一条 summary.candidates 都必须 100% 精确命中 getDay 中对应年份的真实锚点
    for (const cand of summary.candidates) {
      const slice = day.years.find((y) => y.year === cand.year);
      expect(slice, `candidate year ${cand.year} missing from getDay`).toBeDefined();
      const validIds = collectAnchorIdsInSlice(slice!);
      expect(validIds.has(cand.anchorId), `anchorId ${cand.anchorId} missing in getDay`).toBe(true);

      // 2. 若带缩略图，必须严格属于同一个会话（绝不跨会话混拼）
      if (cand.thumbnailPhoto) {
        expect(cand.thumbnailPhoto.kind).toBe(cand.convKind);
        expect(cand.thumbnailPhoto.conv).toBe(cand.conv);
      }
    }

    // 3. 阿狸在 2024 年没有照片，其语录候选绝不可挂上群 88888 或 Bob 的照片
    const alice2024Cand = summary.candidates.find(
      (c) => c.year === 2024 && c.conv === 'u_alice' && c.source === 'chat_highlight',
    );
    expect(alice2024Cand).toBeDefined();
    expect(alice2024Cand!.thumbnailPhoto).toBeUndefined();

    // 4. Bob 在 2024 年有同会话照片，其语录候选应匹配 Bob 自己的照片
    const bob2024Cand = summary.candidates.find(
      (c) => c.year === 2024 && c.conv === 'u_bob' && c.source === 'chat_highlight',
    );
    expect(bob2024Cand).toBeDefined();
    expect(bob2024Cand!.thumbnailPhoto?.md5).toBe('22222222222222222222222222222222');
  });

  it('高光微上下文对话、私聊加权、Ark/机器人/红包噪声过滤与 chatScope 切换', async () => {
    const dir = makeTempDir('weq-otd-curation-');
    const dbPath = join(dir, 'nt_msg.db');
    const sql = createMsgSchema(dbPath);
    const insC2c = sql.prepare(
      `INSERT INTO c2c_msg_table ("40001","40003","40011","40012","40013","40020","40021","40030","40033","40050","40058","40800")
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    );
    const insGroup = sql.prepare(
      `INSERT INTO group_msg_table ("40001","40003","40011","40012","40013","40020","40027","40033","40050","40058","40800")
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    );

    const base = Date.parse('2024-09-20T20:00:00+08:00') / 1000;
    // 远距消息（10 分钟前，不应进入微上下文）
    insC2c.run(
      1,
      1,
      2,
      1,
      0,
      'u_alice',
      'u_alice',
      20002,
      20002,
      base - 600,
      0,
      encodeTextMsgBody('十分钟前随口聊到的另一件事'),
    );
    // 紧邻前文（30 秒前）
    insC2c.run(
      2,
      2,
      2,
      1,
      1,
      'u_self',
      'u_alice',
      20002,
      10001,
      base - 30,
      0,
      encodeTextMsgBody('你猜我刚在旧书店翻到了什么？'),
    );
    // 核心高光句
    insC2c.run(
      3,
      3,
      2,
      1,
      0,
      'u_alice',
      'u_alice',
      20002,
      20002,
      base,
      0,
      encodeTextMsgBody('不会是我们高三一直在找的那本绝版画集吧，快拍照给我看看！'),
    );
    // 紧邻后文（40 秒后）
    insC2c.run(
      4,
      4,
      2,
      1,
      1,
      'u_self',
      'u_alice',
      20002,
      10001,
      base + 40,
      0,
      encodeTextMsgBody('就是那本！扉页居然还是全新的，我顺手帮你也留了一本。'),
    );

    // 群聊噪声：Ark 卡片 prompt + 机器人消息 + QQ 红包提示 + 正常群聊句
    insGroup.run(
      10,
      10,
      11,
      1,
      0,
      'u_bob',
      '88888',
      30003,
      base + 100,
      0,
      encodeArkOnly('[分享] 拼多多砍一刀快来助力'),
    );
    insGroup.run(
      11,
      11,
      2,
      1,
      0,
      'u_bot',
      '88888',
      2854196310,
      base + 110,
      0,
      encodeTextMsgBody('每日早报推送：今天天气晴朗，记得按时打卡签到哦！'),
    );
    insGroup.run(
      12,
      12,
      2,
      1,
      0,
      'u_bob',
      '88888',
      30003,
      base + 120,
      0,
      encodeTextMsgBody('[QQ红包] 恭喜发财，大吉大利'),
    );
    insGroup.run(
      13,
      13,
      2,
      1,
      0,
      'u_carol',
      '88888',
      40004,
      base + 130,
      0,
      encodeTextMsgBody('今晚宿舍阳台看月亮好圆，大家节日快乐呀！'),
    );

    const nt = createSqliteStub();
    const service = new OnThisDayService(createBaseSession(dbPath), {
      msgDb: new QqDb(nt, { dbPath }),
      now: () => Date.parse('2026-09-20T12:00:00+08:00'),
    });

    const allRes = await service.getDay({ month: 9, day: 20, maxHighlights: 6 });
    const highlights = allRes.years[0]!.highlights;

    // 噪声全被过滤
    expect(highlights.some((h) => h.text.includes('砍一刀'))).toBe(false);
    expect(highlights.some((h) => h.text.includes('每日早报'))).toBe(false);
    expect(highlights.some((h) => h.text.includes('[QQ红包]'))).toBe(false);

    // 核心高光带紧邻微上下文且不包含 10 分钟前远距消息
    const core = highlights.find((h) => h.msgId === '3');
    expect(core).toBeDefined();
    expect(core!.contextBefore?.map((m) => m.msgId)).toEqual(['2']);
    expect(core!.contextAfter?.map((m) => m.msgId)).toEqual(['4']);

    // chatScope='c2c' 仅含私聊；chatScope='group' 仅含群聊
    const c2cOnly = await service.getDay({ month: 9, day: 20, chatScope: 'c2c' });
    expect(c2cOnly.years[0]!.groupMessages).toBe(0);
    expect(c2cOnly.years[0]!.c2cMessages).toBe(4);

    const groupOnly = await service.getDay({ month: 9, day: 20, chatScope: 'group' });
    expect(groupOnly.years[0]!.c2cMessages).toBe(0);
    expect(groupOnly.years[0]!.groupMessages).toBe(4);
    expect(groupOnly.years[0]!.highlights.map((h) => h.msgId)).toEqual(['13']);
  });

  it('对象范围过滤（all/person/group）、单日模式（year）、scoped randomDay、getMonthMarks 与隐藏/删除会话排除', async () => {
    const dir = makeTempDir('weq-otd-scope-');
    const dbPath = join(dir, 'nt_msg.db');
    const sql = createMsgSchema(dbPath);
    const insC2c = sql.prepare(
      `INSERT INTO c2c_msg_table ("40001","40003","40011","40012","40013","40020","40021","40030","40033","40050","40058","40800")
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    );
    const insGroup = sql.prepare(
      `INSERT INTO group_msg_table ("40001","40003","40011","40012","40013","40020","40027","40033","40050","40058","40800")
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    );

    const t2023 = Date.parse('2023-05-01T11:00:00+08:00') / 1000;
    const t2024 = Date.parse('2024-05-01T11:00:00+08:00') / 1000;
    const t2024Day8 = Date.parse('2024-05-08T15:00:00+08:00') / 1000;

    // 2023-05-01 群 88888
    insGroup.run(
      1,
      1,
      2,
      1,
      0,
      'u_alice',
      '88888',
      20002,
      t2023,
      0,
      encodeTextMsgBody('2023 年五一我们在群 88888 约爬山！'),
    );
    // 2024-05-01：阿狸私聊 + 阿狸在群 88888 + 阿狸在群 99999 + Bob 在群 88888 + 隐藏好友 Carol 私聊
    insC2c.run(
      2,
      2,
      2,
      1,
      0,
      'u_alice',
      'u_alice',
      20002,
      20002,
      t2024,
      0,
      encodeTextMsgBody('2024 年五一和阿狸单独约咖啡啦！'),
    );
    insGroup.run(
      3,
      3,
      2,
      1,
      0,
      'u_alice',
      '88888',
      20002,
      t2024 + 30,
      0,
      encodeTextMsgBody('阿狸在寝室群 88888 发了聚餐定位！'),
    );
    insGroup.run(
      4,
      4,
      2,
      1,
      0,
      'u_alice',
      '99999',
      20002,
      t2024 + 60,
      0,
      encodeTextMsgBody('阿狸在摄影社 99999 分享了胶片样本！'),
    );
    insGroup.run(
      5,
      5,
      2,
      1,
      0,
      'u_bob',
      '88888',
      30003,
      t2024 + 90,
      0,
      encodeTextMsgBody('Bob 在寝室群 88888 响应聚餐！'),
    );
    insC2c.run(
      6,
      6,
      2,
      1,
      0,
      'u_carol',
      'u_carol',
      40004,
      40004,
      t2024 + 120,
      0,
      encodeTextMsgBody('隐藏会话里的消息不应该在 excludeHidden 时出现'),
    );
    // 2024-05-08 只有 Bob 私聊（用于验证 group scope 盲盒不会抽到 5 月 8 日）
    insC2c.run(
      7,
      7,
      2,
      1,
      0,
      'u_bob',
      'u_bob',
      30003,
      30003,
      t2024Day8,
      0,
      encodeTextMsgBody('五月八日 Bob 私聊记录'),
    );

    const session = createBaseSession(dbPath, {
      hiddenSessions: {
        listHiddenSessions: async () => [
          { storageKey: 'k1', chatType: 'KCHATTYPEC2C', targetUid: 'u_carol', targetUin: '40004' },
        ],
      } as unknown as AccountSession['hiddenSessions'],
      recentContacts: {
        hasTargetUids: async (uids: string[]) => new Set(uids),
      } as unknown as AccountSession['recentContacts'],
    });

    const nt = createSqliteStub();
    const service = new OnThisDayService(session, {
      msgDb: new QqDb(nt, { dbPath }),
      now: () => Date.parse('2026-05-01T12:00:00+08:00'),
      random: () => 0.1,
    });

    // 0. 年份清单按对象范围过滤：群 88888 有 2023/2024，群 99999 只有 2024；
    // 阿狸的私聊在 2024，群里发言来自 2023/2024 的同一天，所以阿狸也在 2023 有记录。
    await expect(service.getAvailableYears({ kind: 'group', groupCode: '88888' })).resolves.toEqual(
      [2023, 2024],
    );
    await expect(service.getAvailableYears({ kind: 'group', groupCode: '99999' })).resolves.toEqual(
      [2024],
    );
    await expect(service.getAvailableYears({ kind: 'person', uid: 'u_alice' })).resolves.toEqual([
      2023, 2024,
    ]);

    // 1. 单日模式（year=2024）只返回 2024 年
    const single = await service.getDay({ year: 2024, month: 5, day: 1 });
    expect(single.singleYear).toBe(2024);
    expect(single.years.map((y) => y.year)).toEqual([2024]);

    // 2. person scope + groupCodes 限定：只保留阿狸私聊与阿狸在群 88888 的发言
    const personScoped = await service.getDay({
      year: 2024,
      month: 5,
      day: 1,
      scope: { kind: 'person', uid: 'u_alice', groupCodes: ['88888'] },
    });
    expect(personScoped.years[0]!.c2cMessages).toBe(1);
    expect(personScoped.years[0]!.groupMessages).toBe(1);
    expect(personScoped.years[0]!.conversations.map((c) => c.conv).sort()).toEqual([
      '88888',
      'u_alice',
    ]);

    // 3. group scope：只保留群 88888（含 Alice 与 Bob），不含私聊与群 99999
    const groupScoped = await service.getDay({
      year: 2024,
      month: 5,
      day: 1,
      scope: { kind: 'group', groupCode: '88888' },
    });
    expect(groupScoped.years[0]!.c2cMessages).toBe(0);
    expect(groupScoped.years[0]!.groupMessages).toBe(2);

    // 4. excludeHidden 排除隐藏会话 u_carol
    const noHidden = await service.getDay({
      year: 2024,
      month: 5,
      day: 1,
      excludeHidden: true,
    });
    expect(noHidden.years[0]!.conversations.some((c) => c.conv === 'u_carol')).toBe(false);

    // 5. randomDay 遵守 scope：仅抽群 88888 有消息的日子（5 月 1 日），绝不抽到 5 月 8 日
    const randGroup = await service.randomDay({
      scope: { kind: 'group', groupCode: '88888' },
      excludeCurrentDay: false,
    });
    expect(randGroup.month).toBe(5);
    expect(randGroup.day).toBe(1);
    expect(randGroup.years.every((y) => y.c2cMessages === 0)).toBe(true);

    // 6. getMonthMarks 正确报告 2024-05 每日计数与跨年同日回忆标记
    const marks = await service.getMonthMarks({ year: 2024, month: 5 });
    expect(marks.daysInMonth).toBe(31);
    expect(marks.days['2024-05-01']?.messageCount).toBe(5);
    expect(marks.days['2024-05-01']?.hasOnThisDayMemories).toBe(true); // 2023-05-01 有记录
    expect(marks.days['2024-05-08']?.messageCount).toBe(1);
    expect(marks.days['2024-05-08']?.hasOnThisDayMemories).toBe(false);
  });

  it('全量本地 Tier 1 / Tier 2 / Tier 4 多源整合、严格只读零写入，且防撤回绝不泄漏到主页胶囊', async () => {
    const dir = makeTempDir('weq-otd-all-tiers-');
    const msgDbPath = join(dir, 'nt_msg.db');
    const groupInfoDbPath = join(dir, 'group_info.db');
    const profileInfoDbPath = join(dir, 'profile_info.db');
    const fileAssistantDbPath = join(dir, 'file_assistant.db');
    const guildMsgDbPath = join(dir, 'guild_msg.db');
    const recallArchivePath = join(dir, 'recall_archive.sqlite');
    const memeDbPath = join(dir, 'meme_museum.sqlite');
    const contactHistoryPath = join(dir, 'history.v2.sqlite');

    const t2024 = Date.parse('2024-08-15T16:30:00+08:00') / 1000;
    const t2022 = Date.parse('2022-08-15T10:00:00+08:00') / 1000;

    // 1. nt_msg.db（含 group 原消息用于精华预览回查 + dataline + weq_recall_log）
    const msgSql = createMsgSchema(msgDbPath);
    msgSql
      .prepare(
        `INSERT INTO group_msg_table ("40001","40003","40011","40012","40013","40020","40027","40033","40050","40058","40800")
         VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        9001,
        777,
        2,
        1,
        0,
        'u_bob',
        '88888',
        30003,
        t2024 - 60,
        0,
        encodeTextMsgBody('这是一条被设为精华的旅行攻略完整正文！'),
      );
    msgSql
      .prepare(
        `INSERT INTO dataline_msg_table ("40001","40003","40011","40012","40013","40020","40021","40050","40800")
         VALUES (?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        8001,
        1,
        2,
        1,
        1,
        'u_self',
        'u_phone_device',
        t2024 + 10,
        encodeTextMsgBody('从手机传给电脑的会议纪要草稿'),
      );
    msgSql
      .prepare(
        `INSERT INTO weq_recall_log (msgid, conv, table_kind, sender_uid, revoke_uid, orig_seq, recall_ts, orig_body)
         VALUES (?,?,?,?,?,?,?,?)`,
      )
      .run(
        7001,
        'u_alice',
        'c2c',
        'u_alice',
        'u_alice',
        55,
        t2024 + 20,
        encodeTextMsgBody('秘密防撤回原文：绝不能泄漏到主页胶囊！'),
      );

    // 2. group_info.db（精华 1 有效 + 1 已取消；群公告；本人入群 64007；群创建 60004）
    const groupSql = fixtureDb(groupInfoDbPath);
    groupSql.exec(`
      CREATE TABLE group_essence (
        "60001" INTEGER, "67501" INTEGER, "67502" INTEGER, "67503" INTEGER,
        "67504" TEXT, "67505" INTEGER, "67506" INTEGER, "67507" TEXT, "67508" INTEGER
      );
      CREATE TABLE group_bulletin ("60001" INTEGER, "64205" BLOB);
      CREATE TABLE group_member3 (
        "60001" INTEGER, "1000" TEXT, "1002" INTEGER, "64007" INTEGER, "64016" INTEGER
      );
      CREATE TABLE group_detail_info_ver1 (
        "60001" INTEGER, "60007" TEXT, "60026" TEXT, "60002" TEXT, "60004" INTEGER
      );
    `);
    groupSql
      .prepare(`INSERT INTO group_essence VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(88888, 777, 1, 30003, 'Bob', 1, 10001, '我', t2024);
    // 已取消精华 setStatus = 2，必须过滤
    groupSql
      .prepare(`INSERT INTO group_essence VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(88888, 778, 2, 30003, 'Bob', 2, 10001, '我', t2024 + 5);

    const bulletinBlob = bulletinCodec.encode({
      body: {
        detail: {
          publisherUid: 'u_bob',
          fid: 'fid-1',
          msgTime: BigInt(t2024 + 30),
          contentContainer: {
            items: [{ type: 1, textContent: '本周六上午九点校门口集合出发！' }],
          },
        },
      },
    });
    groupSql.prepare(`INSERT INTO group_bulletin VALUES (?,?)`).run(88888, bulletinBlob);
    groupSql
      .prepare(`INSERT INTO group_member3 VALUES (?,?,?,?,?)`)
      .run(88888, 'u_self', 10001, t2022, 0);
    groupSql
      .prepare(`INSERT INTO group_detail_info_ver1 VALUES (?,?,?,?,?)`)
      .run(88888, '老友茶话会', '大学寝室群', 'u_self', t2022 - 3600);

    // 3. profile_info.db（好友生日严格过滤 buddy_list + 好友申请 21204/21508）
    const profileSql = fixtureDb(profileInfoDbPath);
    profileSql.exec(`
      CREATE TABLE buddy_list ("1000" TEXT PRIMARY KEY, "1002" INTEGER);
      CREATE TABLE profile_info_v6 (
        "1000" TEXT PRIMARY KEY, "1002" INTEGER, "20002" TEXT, "20004" TEXT,
        "20006" INTEGER, "20007" INTEGER, "20008" INTEGER, "20009" TEXT
      );
      CREATE TABLE buddy_req_list_5 (
        "21204" INTEGER, "21001" TEXT, "20002" TEXT, "21508" TEXT, "21509" TEXT
      );
    `);
    profileSql.prepare(`INSERT INTO buddy_list VALUES (?,?)`).run('u_alice', 20002);
    profileSql
      .prepare(`INSERT INTO profile_info_v6 VALUES (?,?,?,?,?,?,?,?)`)
      .run('u_alice', 20002, 'Alice', '', 2000, 8, 15, '阿狸');
    // 陌生人也在 8 月 15 日过生日，但不在 buddy_list → 必须严格排除！
    profileSql
      .prepare(`INSERT INTO profile_info_v6 VALUES (?,?,?,?,?,?,?,?)`)
      .run('u_stranger', 999999, '陌生群友', '', 1998, 8, 15, '');
    profileSql
      .prepare(`INSERT INTO buddy_req_list_5 VALUES (?,?,?,?,?)`)
      .run(t2022 + 120, 'u_carol', 'Carol', '你好，我是摄影社社长！', '通过群聊添加');

    // 4. file_assistant.db
    const fileSql = fixtureDb(fileAssistantDbPath);
    const existingLocalFile = join(dir, 'trip_plan.pdf');
    writeFileSync(existingLocalFile, 'pdf-content');
    fileSql.exec(`
      CREATE TABLE file_assistant_v2 (
        "200002" TEXT, "200001" TEXT, "200016" INTEGER, "200005" INTEGER,
        "200009" INTEGER, "1000" TEXT, "40021" TEXT, "200011" TEXT
      );
    `);
    fileSql
      .prepare(`INSERT INTO file_assistant_v2 VALUES (?,?,?,?,?,?,?,?)`)
      .run(
        'trip_plan.pdf',
        'abc123',
        999,
        4096,
        t2024 * 1000,
        'u_self',
        'u_alice',
        existingLocalFile,
      );

    // 5. guild_msg.db
    const guildSql = fixtureDb(guildMsgDbPath);
    guildSql.exec(`
      CREATE TABLE direct_node_list_table (
        "40027" INTEGER, "42053" TEXT, "42054" TEXT, "42055" TEXT
      );
      CREATE TABLE guild_msg_table (
        "40001" INTEGER PRIMARY KEY, "40003" INTEGER, "40027" INTEGER,
        "40013" INTEGER, "40050" INTEGER, "40011" INTEGER, "40012" INTEGER, "40800" BLOB
      );
    `);
    guildSql
      .prepare(`INSERT INTO direct_node_list_table VALUES (?,?,?,?)`)
      .run(555, '独立游戏频道', '像素画师', '');
    guildSql
      .prepare(`INSERT INTO guild_msg_table VALUES (?,?,?,?,?,?,?,?)`)
      .run(
        6001,
        1,
        555,
        0,
        t2024 + 50,
        2,
        1,
        encodeTextMsgBody('频道私聊：新关卡美术资产已经更新！'),
      );

    // 6. Tier 4 本地 WeQ 库：recall_archive + meme_museum + contact_history
    const recallDb = new DatabaseSync(recallArchivePath);
    recallDb.exec(`
      CREATE TABLE recall_cold_staging (
        identity TEXT PRIMARY KEY, kind TEXT, conv TEXT, msg_id TEXT,
        seq INTEGER, sender TEXT, send_time INTEGER, payload TEXT
      );
    `);
    recallDb
      .prepare(`INSERT INTO recall_cold_staging VALUES (?,?,?,?,?,?,?,?)`)
      .run(
        'group:88888:88',
        'group',
        '88888',
        '7002',
        88,
        'u_bob',
        t2024 + 25,
        JSON.stringify({ text: '冷归档防撤回原文：同样绝不可进主页胶囊！' }),
      );
    recallDb.close();

    const memeDb = new DatabaseSync(memeDbPath);
    memeDb.exec(`
      CREATE TABLE meme_items (
        meme_key TEXT PRIMARY KEY, archive_code TEXT, kind TEXT, subtype TEXT,
        is_explicit INTEGER, md5 TEXT, file_name TEXT, file_token TEXT, original_url TEXT,
        label TEXT,
        msg_count INTEGER, spread_conv_count INTEGER, first_conv_type TEXT, first_conv_id TEXT,
        first_sender_uid TEXT, first_sender_uin TEXT, first_msg_id TEXT, first_msg_seq TEXT,
        first_time INTEGER
      );
    `);
    memeDb
      .prepare(`INSERT INTO meme_items VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(
        'meme_cat',
        'M-2024-001',
        'pic',
        'gif',
        1,
        'dddddddddddddddddddddddddddddddd',
        'cat.gif',
        'tok-cat',
        '',
        '猫咪震惊',
        18,
        3,
        'group',
        '88888',
        'u_bob',
        '30003',
        '5001',
        '50',
        t2024 + 40,
      );
    // 非显式且只出现 1 次的普通图（必须排除）
    memeDb
      .prepare(`INSERT INTO meme_items VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(
        'single_photo',
        'M-2024-002',
        'pic',
        'jpg',
        0,
        'ffffffffffffffffffffffffffffffff',
        'once.jpg',
        '',
        '',
        '',
        1,
        1,
        'group',
        '88888',
        'u_bob',
        '30003',
        '5002',
        '51',
        t2024 + 45,
      );
    memeDb.close();

    const contactDb = new DatabaseSync(contactHistoryPath);
    contactDb.exec(`
      CREATE TABLE field_versions (
        entity TEXT, member_uid TEXT, field TEXT, stream TEXT,
        version_id INTEGER, first_at REAL, last_at REAL, value TEXT
      );
    `);
    contactDb
      .prepare(`INSERT INTO field_versions VALUES (?,?,?,?,?,?,?,?)`)
      .run(
        'user:u_alice',
        '',
        'signature',
        'local',
        1,
        t2024 * 1000,
        t2024 * 1000,
        JSON.stringify('夏末的风吹过操场'),
      );
    contactDb.close();

    const collections: CollectionItem[] = [
      {
        cid: 'col-2024-1',
        type: 1,
        kind: 'text',
        createTime: t2024 * 1000,
        collectTime: t2024 * 1000,
        modifyTime: t2024 * 1000,
        author: { uid: 'u_alice', numId: 20002n, name: '阿狸' },
        summary: { textSummary: { text: '一份收藏了很久的京都秋日散步清单' } },
      },
    ];

    const nt = createSqliteStub();
    const writeSpy = vi.spyOn(nt, 'executeSqlWrite');
    const session = createBaseSession(msgDbPath, {
      collection: {
        listAll: async () => collections,
      } as unknown as AccountSession['collection'],
    });

    const service = new OnThisDayService(session, {
      msgDb: new QqDb(nt, { dbPath: msgDbPath }),
      groupInfoDb: new QqDb(nt, { dbPath: groupInfoDbPath }),
      profileInfoDb: new QqDb(nt, { dbPath: profileInfoDbPath }),
      fileAssistantDb: new QqDb(nt, { dbPath: fileAssistantDbPath }),
      guildMsgDb: new QqDb(nt, { dbPath: guildMsgDbPath }),
      recallArchiveDbPath: recallArchivePath,
      memeMuseumDbPath: memeDbPath,
      contactHistoryDbPath: contactHistoryPath,
      now: () => Date.parse('2026-08-15T12:00:00+08:00'),
    });

    const day = await service.getDay({ month: 8, day: 15 });
    expect(writeSpy).not.toHaveBeenCalled();

    // 1. 好友生日严格只含 buddy_list 中的阿狸，不含陌生人
    expect(day.birthdays).toHaveLength(1);
    expect(day.birthdays[0]!.uid).toBe('u_alice');
    expect(day.birthdays[0]!.turningAge).toBe(26);

    const slice2024 = day.years.find((y) => y.year === 2024)!;
    const slice2022 = day.years.find((y) => y.year === 2022)!;
    expect(slice2024).toBeDefined();
    expect(slice2022).toBeDefined();

    // 2. Tier 1 验证
    expect(slice2024.collections).toHaveLength(1);
    expect(slice2024.collections[0]!.excerpt).toContain('京都秋日散步清单');
    expect(slice2024.groupEssences).toHaveLength(1); // setStatus=2 已过滤
    expect(slice2024.groupEssences[0]!.messagePreview).toContain('旅行攻略完整正文');
    expect(slice2024.groupBulletins).toHaveLength(1);
    expect(slice2024.groupBulletins[0]!.text).toContain('本周六上午九点');
    expect(slice2022.anniversaries.map((a) => a.kind).sort()).toEqual([
      'friend_added',
      'group_create',
      'group_join',
    ]);
    expect(slice2022.anniversaries.find((a) => a.kind === 'friend_added')?.verifyMsg).toContain(
      '摄影社社长',
    );

    // 3. Tier 2 验证
    expect(slice2024.datalineItems).toHaveLength(1);
    expect(slice2024.datalineItems[0]!.text).toContain('会议纪要草稿');
    expect(slice2024.files).toHaveLength(1);
    expect(slice2024.files[0]!.fileName).toBe('trip_plan.pdf');
    expect(slice2024.files[0]!.localExists).toBe(true);
    expect(slice2024.guildDms).toHaveLength(1);
    expect(slice2024.guildDms[0]!.text).toContain('新关卡美术资产');

    // 4. Tier 4 验证
    expect(slice2024.recalledMessages).toHaveLength(2);
    expect(slice2024.recalledMessages.map((r) => r.source).sort()).toEqual([
      'recall_archive',
      'recall_log',
    ]);
    expect(slice2024.firstSeenMemes).toHaveLength(1); // single_photo 已被排除
    expect(slice2024.firstSeenMemes[0]!.memeKey).toBe('meme_cat');
    expect(slice2024.contactChanges).toHaveLength(1);
    expect(slice2024.contactChanges[0]!.valueText).toBe('夏末的风吹过操场');

    // 5. 主页胶囊绝不泄漏任何防撤回记录！
    const summary = await service.getSummary({ forceRefresh: true });
    expect(summary.hasData).toBe(true);
    expect(summary.birthdayCount).toBe(1);
    expect(summary.candidates.length).toBeGreaterThanOrEqual(6);
    for (const c of summary.candidates) {
      expect(c.source as string).not.toBe('anti_recall');
      expect(c.excerpt).not.toContain('秘密防撤回原文');
      expect(c.excerpt).not.toContain('冷归档防撤回原文');
    }
    expect(summary.excerpt).not.toContain('秘密防撤回原文');
    expect(summary.excerpt).not.toContain('冷归档防撤回原文');

    // 6. 当某天 ONLY 有防撤回记录时，getSummary 必须返回 hasData=false，且缺失的可选 WeQ 库绝不新建文件
    const dirOnlyRecall = makeTempDir('weq-otd-recall-only-');
    const recallOnlyDbPath = join(dirOnlyRecall, 'nt_msg.db');
    const recallOnlySql = createMsgSchema(recallOnlyDbPath);
    const tRecallOnly = Date.parse('2024-03-03T12:00:00+08:00') / 1000;
    recallOnlySql
      .prepare(
        `INSERT INTO weq_recall_log (msgid, conv, table_kind, sender_uid, revoke_uid, orig_seq, recall_ts, orig_body)
         VALUES (?,?,?,?,?,?,?,?)`,
      )
      .run(
        1,
        'u_alice',
        'c2c',
        'u_alice',
        'u_alice',
        1,
        tRecallOnly,
        encodeTextMsgBody('仅有一条撤回记录'),
      );
    const nonexistentMemePath = join(dirOnlyRecall, 'do-not-create-meme.sqlite');
    const recallOnlyService = new OnThisDayService(createBaseSession(recallOnlyDbPath), {
      msgDb: new QqDb(nt, { dbPath: recallOnlyDbPath }),
      memeMuseumDbPath: nonexistentMemePath,
      now: () => Date.parse('2026-03-03T12:00:00+08:00'),
    });
    const recallOnlyDay = await recallOnlyService.getDay({ month: 3, day: 3 });
    expect(recallOnlyDay.years[0]?.recalledMessages).toHaveLength(1);
    const recallOnlySummary = await recallOnlyService.getSummary({ forceRefresh: true });
    expect(recallOnlySummary.hasData).toBe(false);
    expect(recallOnlySummary.candidates).toEqual([]);
    expect(existsSync(nonexistentMemePath)).toBe(false);
  });

  it('Tier 3 在线懒加载补全：非今日跳过空间、按日缓存水合到 summary/getDay、Tier 5 邮箱默认关闭仅显式开启', async () => {
    const dir = makeTempDir('weq-otd-online-');
    const dbPath = join(dir, 'nt_msg.db');
    const cacheDir = join(dir, 'cache');
    const sql = createMsgSchema(dbPath);
    const t2024Today = Date.parse('2024-11-11T20:00:00+08:00') / 1000;
    sql
      .prepare(
        `INSERT INTO c2c_msg_table ("40001","40003","40011","40012","40013","40020","40021","40030","40033","40050","40058","40800")
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        1,
        1,
        2,
        1,
        0,
        'u_alice',
        'u_alice',
        20002,
        20002,
        t2024Today,
        0,
        encodeTextMsgBody('双十一晚上一起吃了热腾腾的寿喜锅！'),
      );

    const getQzoneMemories = vi.fn(async (year: number) => ({
      feeds:
        year === 2024
          ? [
              {
                uin: 10001,
                nickname: '我',
                time: t2024Today,
                appid: 311,
                key: 'qz-2024-1',
                html: '<div>双十一夜跑五公里打卡！<img src="https://a.qpic.cn/run.jpg" /></div>',
              },
            ]
          : [],
      hasMore: false,
    }));
    const getSignatureHistory = vi.fn(async () => ({
      items: [
        {
          id: 'sig-2024-1',
          text: '愿所有温柔如约而至',
          createdAt: t2024Today - 3600,
          location: '上海',
        },
        {
          id: 'sig-other-day',
          text: '其他日期的签名',
          createdAt: Date.parse('2024-11-12T10:00:00+08:00') / 1000,
        },
      ],
      nextCursor: null,
      hasMore: false,
    }));
    const getSelfAvatarHistory = vi.fn(async () => ({
      items: [
        {
          id: 'av-1',
          thumbnailUrl: 'https://q.qlogo.cn/thumb.jpg',
          url: 'https://q.qlogo.cn/full.jpg',
          firstUsedAt: t2024Today - 100,
          lastUsedAt: t2024Today + 86400 * 30,
        },
      ],
      nextCursor: null,
      hasMore: false,
    }));
    const getYundongStepRecord = vi.fn(async () => [
      {
        dateTimestamp: t2024Today,
        daySteps: 12888,
        praiseCount: 6,
        praised: false,
      },
    ]);
    const listMailForDay = vi.fn(async () => [
      {
        id: 'mail:1:m1',
        mailId: 'm1',
        folderId: 1,
        subject: '机票行程单确认',
        snippet: '您的航班已出票',
        senderName: '航空服务',
        senderEmail: 'ticket@example.com',
        hasAttachments: true,
        timestamp: t2024Today,
        timeText: '20:00',
      },
    ]);

    const providers: OnThisDayOnlineProviders = {
      getQzoneMemories,
      getSignatureHistory,
      getSelfAvatarHistory,
      getYundongStepRecord,
      listMailForDay,
    };

    const nt = createSqliteStub();
    const service = new OnThisDayService(createBaseSession(dbPath), {
      msgDb: new QqDb(nt, { dbPath }),
      cacheDirectory: cacheDir,
      onlineProviders: providers,
      now: () => Date.parse('2026-11-11T12:00:00+08:00'),
    });

    // 1. 首屏 getDay / getSummary 绝不发起任何在线请求
    const initialSummary = await service.getSummary();
    expect(initialSummary.hasData).toBe(true);
    expect(getQzoneMemories).not.toHaveBeenCalled();
    expect(getSignatureHistory).not.toHaveBeenCalled();
    expect(getSelfAvatarHistory).not.toHaveBeenCalled();
    expect(getYundongStepRecord).not.toHaveBeenCalled();
    expect(listMailForDay).not.toHaveBeenCalled();

    // 2. 非今日日期（11 月 12 日）调 getOnlineEnrichment：必须跳过 getQzoneMemories
    const otherDayOnline = await service.getOnlineEnrichment({ month: 11, day: 12 });
    expect(otherDayOnline.isToday).toBe(false);
    expect(otherDayOnline.qzoneSkippedReason).toBe('only_supported_for_today');
    expect(getQzoneMemories).not.toHaveBeenCalled();
    expect(otherDayOnline.signatures).toHaveLength(1);
    expect(otherDayOnline.signatures[0]!.id).toBe('sig:sig-other-day');
    expect(listMailForDay).not.toHaveBeenCalled();

    // 3. 今日（11 月 11 日）调 getOnlineEnrichment：命中全部 Tier 3，默认不调 Tier 5 邮箱
    const todayOnline = await service.getOnlineEnrichment({ month: 11, day: 11 });
    expect(todayOnline.isToday).toBe(true);
    expect(todayOnline.fromCache).toBe(false);
    expect(todayOnline.qzoneMemories).toHaveLength(1);
    expect(todayOnline.qzoneMemories[0]!.text).toContain('夜跑五公里');
    expect(todayOnline.qzonePhotos).toHaveLength(1);
    expect(todayOnline.signatures).toHaveLength(1);
    expect(todayOnline.avatars).toHaveLength(1);
    expect(todayOnline.sportsSteps[0]?.daySteps).toBe(12888);
    expect(todayOnline.mails).toEqual([]);
    expect(listMailForDay).not.toHaveBeenCalled();

    // 4. 二次调用直接命中按日磁盘缓存（零新增网络请求）
    const qzCallsBefore = getQzoneMemories.mock.calls.length;
    const cachedOnline = await service.getOnlineEnrichment({ month: 11, day: 11 });
    expect(cachedOnline.fromCache).toBe(true);
    expect(getQzoneMemories.mock.calls.length).toBe(qzCallsBefore);

    // 5. 今日缓存落盘后，getSummary 与 getDay 零网络同步水合空间回忆与历史签名，且锚点 100% 一致！
    const enrichedSummary = await service.getSummary();
    expect(getQzoneMemories.mock.calls.length).toBe(qzCallsBefore);
    expect(enrichedSummary.candidates.some((c) => c.source === 'qzone_memory')).toBe(true);
    expect(enrichedSummary.candidates.some((c) => c.source === 'signature_history')).toBe(true);

    const enrichedDay = await service.getDay({ month: 11, day: 11 });
    const slice2024 = enrichedDay.years.find((y) => y.year === 2024)!;
    expect(slice2024.qzoneMemories).toHaveLength(1);
    expect(slice2024.signatures).toHaveLength(1);
    expect(slice2024.photos.some((p) => p.source === 'qzone')).toBe(true);
    const validIds = collectAnchorIdsInSlice(slice2024);
    for (const c of enrichedSummary.candidates) {
      expect(validIds.has(c.anchorId)).toBe(true);
    }

    // 6. Tier 5：仅在显式 includeMail: true 时查询 QQ 邮箱
    const withMail = await service.getOnlineEnrichment({
      month: 11,
      day: 11,
      includeMail: true,
    });
    expect(listMailForDay).toHaveBeenCalled();
    expect(withMail.mails).toHaveLength(1);
    expect(withMail.mails[0]!.subject).toBe('机票行程单确认');

    // 7. 开启邮箱的在线缓存要能被 getDay 原样读回，且群聊范围不发起在线补全
    // 在线补全写出的缓存键带邮件标记，getDay 读旧缓存时只读不带邮件的那份；
    // 需要展示邮件时由前端显式开启后重新补全。
    const mailDay = await service.getDay({ month: 11, day: 11 });
    expect(mailDay.years.find((y) => y.year === 2024)?.mails).toBeUndefined();
    expect(mailDay.years.find((y) => y.year === 2024)?.signatures?.length).toBeGreaterThan(0);
    const mailCallsBefore = listMailForDay.mock.calls.length;
    const signatureCallsBefore = getSignatureHistory.mock.calls.length;
    const groupOnline = await service.getOnlineEnrichment({
      month: 11,
      day: 11,
      scope: { kind: 'group', groupCode: '88888' },
      includeMail: true,
    });
    expect(groupOnline.mails).toEqual([]);
    expect(listMailForDay.mock.calls.length).toBe(mailCallsBefore);
    expect(getSignatureHistory.mock.calls.length).toBe(signatureCallsBefore);
  });
});
