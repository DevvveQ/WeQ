import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProtoMsg } from '@weq/codec';
import { MsgBody } from '@weq/codec/proto/msg/40800';
import { QqDb } from '@weq/db';
import { closeAllFixtureDbs, createSqliteStub, encodeTextMsgBody, fixtureDb } from '@weq/testkit';
import type { AccountSession } from '@weq/account';
import {
  OnThisDayService,
  beijingCalendarParts,
  beijingDayUnixRange,
  isValidMonthDay,
} from '../src/account/on_this_day';

const msgBodyCodec = new ProtoMsg(MsgBody);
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

function encodePicMsgBody(opts: {
  fileName: string;
  fileToken: string;
  md5?: string;
  imgWidth?: number;
  imgHeight?: number;
  subType?: number;
  fileSize?: number;
}): Uint8Array {
  return msgBodyCodec.encode({
    elements: [
      {
        elementType: 2,
        subType: opts.subType ?? 0,
        fileName: opts.fileName,
        fileToken: opts.fileToken,
        fileSize: opts.fileSize ?? 128000,
        imgWidth: opts.imgWidth ?? 1280,
        imgHeight: opts.imgHeight ?? 960,
        md5: opts.md5 ?? '',
      },
    ],
  });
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

function createFixtureSchema(dbPath: string) {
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
    CREATE INDEX weq_annual_sendtime_src_c2c ON c2c_msg_table("40050", "40013");
    CREATE INDEX weq_annual_sendtime_src_group ON group_msg_table("40050", "40013");
  `);
  return sql;
}

function createMockSession(dbPath: string): AccountSession {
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
            name: c === 88888n ? '老友茶话会' : '深夜摄影社',
            remark: c === 88888n ? '大学寝室群' : '',
            memberCount: 24,
          })),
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
            return null;
          })
          .filter(Boolean),
    },
    uidMap: {
      uinByUid: (uid: string) => (uid === 'u_alice' ? 20002n : uid === 'u_bob' ? 30003n : null),
    },
  } as unknown as AccountSession;
}

describe('那年今日 UTC+8 边界、40050 切片、占位排除与图墙高光', () => {
  it('严格按北京时间（UTC+8）切片，忽略不可靠的 40058 并排除群同步占位行与脏分区', async () => {
    const dir = makeTempDir('weq-otd-utc8-');
    const dbPath = join(dir, 'nt_msg.db');
    const sql = createFixtureSchema(dbPath);

    const insC2c = sql.prepare(
      `INSERT INTO c2c_msg_table
       ("40001","40003","40011","40012","40013","40020","40021","40030","40033","40050","40058","40800")
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    );
    const insGroup = sql.prepare(
      `INSERT INTO group_msg_table
       ("40001","40003","40011","40012","40013","40020","40027","40033","40050","40058","40800")
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    );

    // 2024-05-01 北京时间跨午夜精确边界验证：
    // - 2024-04-30 23:59:59+08:00（UTC 15:59:59）不应命中 5 月 1 日
    // - 2024-05-01 00:00:00+08:00（UTC 16:00:00，UTC 还是 4 月 30 日！）必须命中 5 月 1 日
    // - 2024-05-01 23:59:59+08:00 必须命中 5 月 1 日
    // - 2024-05-02 00:00:00+08:00 不应命中 5 月 1 日
    const tBefore = Date.parse('2024-04-30T23:59:59+08:00') / 1000;
    const tStart = Date.parse('2024-05-01T00:00:00+08:00') / 1000;
    const tEnd = Date.parse('2024-05-01T23:59:59+08:00') / 1000;
    const tAfter = Date.parse('2024-05-02T00:00:00+08:00') / 1000;
    const t2026 = Date.parse('2026-05-01T14:30:00+08:00') / 1000;

    // 故意把 40058 填成错误日期 19990101 / 20240501，确保代码完全不依赖 40058
    insC2c.run(
      1,
      10,
      2,
      1,
      0,
      'u_alice',
      'u_alice',
      20002,
      20002,
      tBefore,
      20240501,
      encodeTextMsgBody('四月最后这一秒不应该出现在五月一日里'),
    );
    insC2c.run(
      2,
      11,
      2,
      1,
      1,
      'u_self',
      'u_alice',
      20002,
      10001,
      tStart,
      19990101,
      encodeTextMsgBody('零点整快乐！终于迎来五一假期第一天了。'),
    );
    insC2c.run(
      3,
      12,
      2,
      1,
      0,
      'u_alice',
      'u_alice',
      20002,
      20002,
      tEnd,
      19990101,
      encodeTextMsgBody('睡前再说一句晚安，今天在海边吹风太舒服啦！'),
    );
    insC2c.run(
      4,
      13,
      2,
      1,
      0,
      'u_alice',
      'u_alice',
      20002,
      20002,
      tAfter,
      20240501,
      encodeTextMsgBody('五月二日零点不应该混进来'),
    );

    // 2024-05-01 群聊：1 条真实消息 + 1 条群同步占位空壳（40011=1,40012=1,40800=NULL）+ 1 条脏分区 40027='0'
    insGroup.run(
      101,
      50,
      2,
      1,
      0,
      'u_bob',
      '88888',
      30003,
      tStart + 3600,
      19990101,
      encodeTextMsgBody('大家假期都去哪玩啦？记得多拍点照片发群里。'),
    );
    insGroup.run(102, 51, 1, 1, 0, '', '88888', 0, tStart + 3700, 20240501, null);
    insGroup.run(
      103,
      52,
      2,
      1,
      0,
      'u_bob',
      '0',
      30003,
      tStart + 3800,
      20240501,
      encodeTextMsgBody('脏分区不应该被计入'),
    );

    // 2026-05-01 当年记录：验证倒序与「今年」vs「2 年前」标注
    insC2c.run(
      201,
      80,
      2,
      1,
      1,
      'u_self',
      'u_alice',
      20002,
      10001,
      t2026,
      19990101,
      encodeTextMsgBody('转眼两年过去了，今年五一又一起看海！'),
    );

    const nt = createSqliteStub();
    const writeSpy = vi.spyOn(nt, 'executeSqlWrite');
    const msgDb = new QqDb(nt, { dbPath });
    const service = new OnThisDayService(createMockSession(dbPath), {
      msgDb,
      now: () => Date.parse('2026-05-01T18:00:00+08:00'),
    });

    const result = await service.getDay({ month: 5, day: 1 });
    expect(writeSpy).not.toHaveBeenCalled();
    expect(result.isToday).toBe(true);
    expect(result.totalYears).toBe(2);
    expect(result.years.map((y) => y.year)).toEqual([2026, 2024]);
    expect(result.years[0]!.eraLabel).toBe('今年');
    expect(result.years[1]!.eraLabel).toBe('2 年前');

    const slice2024 = result.years[1]!;
    // 2024-05-01 只有 2 条私聊 + 1 条有效群聊 = 3 条（跨午夜前后 2 条、占位行、脏分区全部排除）
    expect(slice2024.totalMessages).toBe(3);
    expect(slice2024.c2cMessages).toBe(2);
    expect(slice2024.groupMessages).toBe(1);
    expect(slice2024.conversations.map((c) => c.name)).toEqual(['阿狸', '大学寝室群']);
    expect(slice2024.highlights.some((h) => h.text.includes('零点整快乐'))).toBe(true);
    expect(slice2024.highlights.some((h) => h.text.includes('四月最后这一秒'))).toBe(false);
    expect(slice2024.highlights.some((h) => h.text.includes('五月二日零点'))).toBe(false);

    // 排除当年模式
    const pastOnly = await service.getDay({ month: 5, day: 1, includeCurrentYear: false });
    expect(pastOnly.years.map((y) => y.year)).toEqual([2024]);
  });

  it('实拍图墙去重并过滤表情包（subType=1）与过小贴图，同时兼容闰年 2 月 29 日', async () => {
    const dir = makeTempDir('weq-otd-photos-');
    const dbPath = join(dir, 'nt_msg.db');
    const sql = createFixtureSchema(dbPath);
    const insGroup = sql.prepare(
      `INSERT INTO group_msg_table
       ("40001","40003","40011","40012","40013","40020","40027","40033","40050","40058","40800")
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    );

    const tLeap = Date.parse('2024-02-29T11:20:00+08:00') / 1000;
    const md5Photo = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4';
    // 1. 正常实拍图（带文案）
    insGroup.run(
      1,
      1,
      2,
      1,
      0,
      'u_bob',
      '99999',
      30003,
      tLeap,
      0,
      encodeMixedTextAndPic('四年一次的闰日晴空，拍到超绝晚霞！', md5Photo, 'sunset.jpg'),
    );
    // 2. 相同 MD5 的重复转图 → 必须去重
    insGroup.run(
      2,
      2,
      2,
      1,
      1,
      'u_self',
      '99999',
      10001,
      tLeap + 10,
      0,
      encodePicMsgBody({ fileName: 'sunset_copy.jpg', fileToken: 'tok-dup', md5: md5Photo }),
    );
    // 3. 接收的动画表情 subType=1 → 必须过滤
    insGroup.run(
      3,
      3,
      2,
      1,
      0,
      'u_bob',
      '99999',
      30003,
      tLeap + 20,
      0,
      encodePicMsgBody({
        fileName: 'meme.gif',
        fileToken: 'tok-meme',
        md5: '11111111111111111111111111111111',
        subType: 1,
      }),
    );
    // 4. 64x64 过小贴图 → 必须过滤
    insGroup.run(
      4,
      4,
      2,
      1,
      0,
      'u_bob',
      '99999',
      30003,
      tLeap + 30,
      0,
      encodePicMsgBody({
        fileName: 'icon.png',
        fileToken: 'tok-tiny',
        md5: '22222222222222222222222222222222',
        imgWidth: 64,
        imgHeight: 64,
      }),
    );
    // 5. 另一张正常实拍图
    insGroup.run(
      5,
      5,
      2,
      1,
      1,
      'u_self',
      '99999',
      10001,
      tLeap + 40,
      0,
      encodePicMsgBody({
        fileName: 'street.jpg',
        fileToken: 'tok-street',
        md5: '33333333333333333333333333333333',
        imgWidth: 1920,
        imgHeight: 1080,
      }),
    );

    const nt = createSqliteStub();
    const service = new OnThisDayService(createMockSession(dbPath), {
      msgDb: new QqDb(nt, { dbPath }),
      hasLocalPhoto: () => true,
      now: () => Date.parse('2026-02-28T10:00:00+08:00'),
    });

    expect(isValidMonthDay(2, 29)).toBe(true);
    expect(isValidMonthDay(2, 30)).toBe(false);
    expect(beijingCalendarParts(Date.parse('2024-02-28T16:00:00Z'))).toMatchObject({
      year: 2024,
      month: 2,
      day: 29,
      hour: 0,
    });
    expect(
      beijingDayUnixRange(2024, 2, 29).endSec - beijingDayUnixRange(2024, 2, 29).startSec,
    ).toBe(86400);

    const res = await service.getDay({ month: 2, day: 29 });
    expect(res.years).toHaveLength(1);
    expect(res.years[0]!.year).toBe(2024);
    expect(res.years[0]!.photos).toHaveLength(2);
    expect(res.years[0]!.photos.map((p) => p.md5)).toEqual([
      md5Photo,
      '33333333333333333333333333333333',
    ]);
  });

  it('盲盒穿越排除空日期与已抽日期，并优先抽中有图高密度日', async () => {
    const dir = makeTempDir('weq-otd-blindbox-');
    const dbPath = join(dir, 'nt_msg.db');
    const cacheDir = join(dir, 'cache');
    const sql = createFixtureSchema(dbPath);
    const insC2c = sql.prepare(
      `INSERT INTO c2c_msg_table
       ("40001","40003","40011","40012","40013","40020","40021","40030","40033","40050","40058","40800")
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    );

    // 日期 A：2023-08-15 仅有 1 条稀疏消息
    const tSparse = Date.parse('2023-08-15T10:00:00+08:00') / 1000;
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
      tSparse,
      0,
      encodeTextMsgBody('今天天气还不错'),
    );

    // 日期 B：2025-10-03 有 20 条消息 + 实拍图（高密度优质日）
    const tRich = Date.parse('2025-10-03T15:00:00+08:00') / 1000;
    for (let i = 0; i < 20; i++) {
      const body =
        i < 2
          ? encodeMixedTextAndPic(
              `国庆旅行第 ${i + 1} 站，山顶的风景真的太治愈了！`,
              `${String(i + 1).repeat(32)}`,
              `trip_${i}.jpg`,
            )
          : encodeTextMsgBody(`一起聊天打卡第 ${i + 1} 条回忆，今天特别开心。`);
      insC2c.run(
        100 + i,
        100 + i,
        2,
        1,
        i % 2,
        i % 2 ? 'u_self' : 'u_alice',
        'u_alice',
        20002,
        i % 2 ? 10001 : 20002,
        tRich + i * 30,
        0,
        body,
      );
    }

    const nt = createSqliteStub();
    const service = new OnThisDayService(createMockSession(dbPath), {
      msgDb: new QqDb(nt, { dbPath }),
      cacheDirectory: cacheDir,
      hasLocalPhoto: () => true,
      now: () => Date.parse('2026-06-01T12:00:00+08:00'),
      random: () => 0.1,
    });

    const firstDraw = await service.randomDay();
    expect(firstDraw.isBlindBox).toBe(true);
    expect(firstDraw.month).toBe(10);
    expect(firstDraw.day).toBe(3);
    expect(firstDraw.blindBoxYear).toBe(2025);
    expect(firstDraw.years[0]!.photos.length).toBeGreaterThanOrEqual(2);

    // 排除 2025-10-03 后换一天，必然落到 2023-08-15 且永不落空日期
    const secondDraw = await service.randomDay({ excludeDateKeys: ['2025-10-03'] });
    expect(secondDraw.isBlindBox).toBe(true);
    expect(secondDraw.month).toBe(8);
    expect(secondDraw.day).toBe(15);
    expect(secondDraw.blindBoxYear).toBe(2023);
    expect(secondDraw.years).toHaveLength(1);
  });

  it('轻量 summary 接口仅展示往年历史、无往年时返回 hasData=false、同日落盘缓存二次零查询', async () => {
    const dir = makeTempDir('weq-otd-summary-');
    const dbPath = join(dir, 'nt_msg.db');
    const cacheDir = join(dir, 'cache');
    const sql = createFixtureSchema(dbPath);
    const insC2c = sql.prepare(
      `INSERT INTO c2c_msg_table
       ("40001","40003","40011","40012","40013","40020","40021","40030","40033","40050","40058","40800")
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    );

    // 先仅写入「今年今日」消息，历史上往年为空 → summary 必须返回 hasData: false
    const tToday = Date.parse('2026-07-20T09:30:00+08:00') / 1000;
    insC2c.run(
      1,
      1,
      2,
      1,
      1,
      'u_self',
      'u_alice',
      20002,
      10001,
      tToday,
      0,
      encodeTextMsgBody('今天刚聊的一句话，还不算那年今日。'),
    );

    const nt = createSqliteStub();
    const msgDb = new QqDb(nt, { dbPath });
    const service1 = new OnThisDayService(createMockSession(dbPath), {
      msgDb,
      cacheDirectory: cacheDir,
      hasLocalPhoto: () => true,
      now: () => Date.parse('2026-07-20T12:00:00+08:00'),
    });

    const emptySummary = await service1.getSummary();
    expect(emptySummary.hasData).toBe(false);

    // 写入 2023-07-20 历史回忆并强制刷新
    const t2023 = Date.parse('2023-07-20T21:15:00+08:00') / 1000;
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
      t2023,
      0,
      encodeMixedTextAndPic(
        '今晚的夏夜星空特别亮，真希望时间慢一点。',
        'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        'star.jpg',
      ),
    );

    const freshSummary = await service1.getSummary({ forceRefresh: true });
    expect(freshSummary.hasData).toBe(true);
    expect(freshSummary.featuredYear).toBe(2023);
    expect(freshSummary.yearsAgo).toBe(3);
    expect(freshSummary.eraLabel).toBe('3 年前的今天');
    expect(freshSummary.convName).toBe('阿狸');
    expect(freshSummary.excerpt).toContain('夏夜星空');
    expect(freshSummary.thumbnailPhoto?.md5).toBe('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    expect(readdirSync(cacheDir)).toContain('summary-2026-07-20.json');

    // 新建服务实例（模拟重启后重新进入 ChatHome）：直接命中磁盘缓存，零 DB 查询
    const querySpy = vi.spyOn(msgDb, 'query');
    const service2 = new OnThisDayService(createMockSession(dbPath), {
      msgDb,
      cacheDirectory: cacheDir,
      now: () => Date.parse('2026-07-20T15:00:00+08:00'),
    });
    const cachedSummary = await service2.getSummary();
    expect(cachedSummary).toEqual(freshSummary);
    expect(querySpy).not.toHaveBeenCalled();
  });

  it('高光筛选过滤纯链接/机器人指令/单字水词并保持多会话多样性，空库优雅返回空态', async () => {
    const dir = makeTempDir('weq-otd-highlights-');
    const dbPath = join(dir, 'nt_msg.db');
    const sql = createFixtureSchema(dbPath);
    const insC2c = sql.prepare(
      `INSERT INTO c2c_msg_table
       ("40001","40003","40011","40012","40013","40020","40021","40030","40033","40050","40058","40800")
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    );

    const nt = createSqliteStub();
    const service = new OnThisDayService(createMockSession(dbPath), {
      msgDb: new QqDb(nt, { dbPath }),
      now: () => Date.parse('2026-09-10T10:00:00+08:00'),
    });

    // 空库时优雅返回 hasAnyHistory=false 且盲盒也不抛错
    const emptyDay = await service.getDay();
    expect(emptyDay.hasAnyHistory).toBe(false);
    expect(emptyDay.years).toEqual([]);
    const emptyBlind = await service.randomDay();
    expect(emptyBlind.isBlindBox).toBe(true);
    expect(emptyBlind.years).toEqual([]);

    // 写入噪声消息与有信息量的多会话消息
    const base = Date.parse('2024-09-10T18:00:00+08:00') / 1000;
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
      base,
      0,
      encodeTextMsgBody('https://example.com/just-a-link'),
    );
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
      base + 5,
      0,
      encodeTextMsgBody('/help'),
    );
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
      base + 10,
      0,
      encodeTextMsgBody('哈哈哈哈哈哈哈哈哈哈哈哈'),
    );
    insC2c.run(
      4,
      4,
      2,
      1,
      0,
      'u_alice',
      'u_alice',
      20002,
      20002,
      base + 20,
      0,
      encodeTextMsgBody('晚风吹过来的时候，突然觉得秋天真的到了。'),
    );
    insC2c.run(
      5,
      5,
      2,
      1,
      1,
      'u_self',
      'u_alice',
      20002,
      10001,
      base + 30,
      0,
      encodeTextMsgBody('我们周末一起去公园看银杏吧，顺便带上相机！'),
    );
    insC2c.run(
      6,
      6,
      2,
      1,
      0,
      'u_alice',
      'u_alice',
      20002,
      20002,
      base + 40,
      0,
      encodeTextMsgBody('好呀，我已经提前查好日落时间了，下午四点光线最柔和。'),
    );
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
      base + 50,
      0,
      encodeTextMsgBody('新买的胶片机今天终于出片了，色彩很有故事感！'),
    );

    service.clearCache();
    const res = await service.getDay({ month: 9, day: 10, maxHighlights: 3 });
    expect(res.hasAnyHistory).toBe(true);
    const highlights = res.years[0]!.highlights;
    expect(highlights).toHaveLength(3);
    // 噪声全被排除
    expect(
      highlights.every((h) => !h.text.includes('https://') && !h.text.startsWith('/help')),
    ).toBe(true);
    // 保持会话多样性：阿狸最多 2 条，Bob 也必须入选
    expect(highlights.some((h) => h.conv === 'u_bob')).toBe(true);
    expect(highlights.filter((h) => h.conv === 'u_alice').length).toBeLessThanOrEqual(2);
  });

  it('照片墙优先筛选本地已缓存图片（nt_data/Pic 与 media 缓存）再补足名额，并清理失效 localPath', async () => {
    const dir = makeTempDir('weq-otd-local-photos-');
    const dbDir = join(dir, 'nt_db');
    mkdirSync(dbDir, { recursive: true });
    const dbPath = join(dbDir, 'nt_msg.db');
    const cacheDir = join(dir, 'cache', 'on-this-day', 'cfg1');
    const mediaCacheDir = join(dir, 'cache', 'media');
    const picOriDir = join(dir, 'nt_data', 'Pic', '2024-06', 'Ori');
    const picThumbDir = join(dir, 'nt_data', 'Pic', '2024-06', 'Thumb');
    mkdirSync(mediaCacheDir, { recursive: true });
    mkdirSync(picOriDir, { recursive: true });
    mkdirSync(picThumbDir, { recursive: true });

    const sql = createFixtureSchema(dbPath);
    const insGroup = sql.prepare(
      `INSERT INTO group_msg_table
       ("40001","40003","40011","40012","40013","40020","40027","40033","40050","40058","40800")
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    );

    const base = Date.parse('2024-06-15T10:00:00+08:00') / 1000;
    // 前 5 张都是无本地缓存的旧图（时间更早）
    for (let i = 0; i < 5; i++) {
      const md5 = `${String(i + 1).repeat(32)}`;
      insGroup.run(
        i + 1,
        i + 1,
        2,
        1,
        0,
        'u_bob',
        '88888',
        30003,
        base + i * 60,
        0,
        encodePicMsgBody({ fileName: `remote_${i}.jpg`, fileToken: `tok-remote-${i}`, md5 }),
      );
    }

    // 第 6 张命中 nt_data/Pic/2024-06/Ori/<md5>.jpg
    const md5Ori = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    writeFileSync(join(picOriDir, `${md5Ori}.jpg`), Buffer.from('fake-ori-bytes'));
    insGroup.run(
      10,
      10,
      2,
      1,
      0,
      'u_bob',
      '88888',
      30003,
      base + 1000,
      0,
      encodePicMsgBody({ fileName: 'ori_hit.jpg', fileToken: 'tok-ori', md5: md5Ori }),
    );

    // 第 7 张命中 nt_data/Pic/2024-06/Thumb/<md5>_0.jpg
    const md5Thumb = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    writeFileSync(join(picThumbDir, `${md5Thumb}_0.jpg`), Buffer.from('fake-thumb-bytes'));
    insGroup.run(
      11,
      11,
      2,
      1,
      0,
      'u_bob',
      '88888',
      30003,
      base + 1100,
      0,
      encodePicMsgBody({ fileName: 'thumb_hit.jpg', fileToken: 'tok-thumb', md5: md5Thumb }),
    );

    // 第 8 张命中 WeQ cache/media/<sha1(fileToken)>
    const md5MediaCache = 'cccccccccccccccccccccccccccccccc';
    const cachedToken = 'tok-media-cached';
    const tokenSha1 = createHash('sha1').update(cachedToken).digest('hex');
    writeFileSync(join(mediaCacheDir, tokenSha1), Buffer.from('fake-media-cache-bytes'));
    insGroup.run(
      12,
      12,
      2,
      1,
      0,
      'u_bob',
      '88888',
      30003,
      base + 1200,
      0,
      encodePicMsgBody({
        fileName: 'media_cache_hit.jpg',
        fileToken: cachedToken,
        md5: md5MediaCache,
      }),
    );

    const nt = createSqliteStub();
    const service = new OnThisDayService(createMockSession(dbPath), {
      msgDb: new QqDb(nt, { dbPath }),
      cacheDirectory: cacheDir,
      now: () => Date.parse('2026-06-15T12:00:00+08:00'),
    });

    // maxPhotos=4：仅返回 3 张本地已缓存可展示照片，绝不拿未缓存远端图填充灰卡，改为 expiredPhotoCount=5
    const res = await service.getDay({ month: 6, day: 15, maxPhotos: 4 });
    expect(res.years).toHaveLength(1);
    expect(res.years[0]!.photos.map((p) => p.md5)).toEqual([md5Ori, md5Thumb, md5MediaCache]);
    expect(res.years[0]!.expiredPhotoCount).toBe(5);
    expect(res.years[0]!.expiredPhotos).toHaveLength(5);

    // summary 封面图仅在同会话命中本地缓存图时展示
    const summary = await service.getSummary({ forceRefresh: true });
    expect(summary.hasData).toBe(true);
    expect(summary.thumbnailPhoto?.md5).toBe(md5Ori);
    expect(summary.candidates.length).toBeGreaterThanOrEqual(1);
  });

  it('resolveNames 对退群历史群与缺失资料好友回退 recentContacts，不再裸露纯数字群号', async () => {
    const dir = makeTempDir('weq-otd-recent-fallback-');
    const dbPath = join(dir, 'nt_msg.db');
    const sql = createFixtureSchema(dbPath);
    const insGroup = sql.prepare(
      `INSERT INTO group_msg_table
       ("40001","40003","40011","40012","40013","40020","40027","40033","40050","40058","40800")
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    );
    const insC2c = sql.prepare(
      `INSERT INTO c2c_msg_table
       ("40001","40003","40011","40012","40013","40020","40021","40030","40033","40050","40058","40800")
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    );

    const t = Date.parse('2024-08-20T15:00:00+08:00') / 1000;
    // 255474436 不在 groupDetail 中（模拟已退群），但保留在 recentContacts
    insGroup.run(
      1,
      1,
      2,
      1,
      0,
      'u_old_friend',
      '255474436',
      40004,
      t,
      0,
      encodeTextMsgBody('毕业答辩终于顺利结束啦，大家合影留念！'),
    );
    insC2c.run(
      2,
      2,
      2,
      1,
      0,
      'u_old_friend',
      'u_old_friend',
      40004,
      40004,
      t + 60,
      0,
      encodeTextMsgBody('回头把毕业照原图发你网盘里。'),
    );

    const baseSession = createMockSession(dbPath);
    const sessionWithRecent = {
      ...baseSession,
      recentContacts: {
        getByTargetUids: async (uids: readonly string[]) =>
          uids
            .map((uid) => {
              if (uid === '255474436') {
                return {
                  targetUid: '255474436',
                  targetUin: 255474436n,
                  targetDisplayName: '2024 届计科毕业群',
                  targetRemark: '',
                };
              }
              if (uid === 'u_old_friend') {
                return {
                  targetUid: 'u_old_friend',
                  targetUin: 40004n,
                  targetDisplayName: '老同学小周',
                  targetRemark: '周同学',
                };
              }
              return null;
            })
            .filter(Boolean),
      },
    } as unknown as AccountSession;

    const nt = createSqliteStub();
    const service = new OnThisDayService(sessionWithRecent, {
      msgDb: new QqDb(nt, { dbPath }),
      now: () => Date.parse('2026-08-20T12:00:00+08:00'),
    });

    const res = await service.getDay({ month: 8, day: 20 });
    expect(res.years).toHaveLength(1);
    const convNames = res.years[0]!.conversations.map((c) => c.name);
    expect(convNames).toContain('2024 届计科毕业群');
    expect(convNames).not.toContain('255474436');
    expect(convNames).toContain('周同学');
  });
});
