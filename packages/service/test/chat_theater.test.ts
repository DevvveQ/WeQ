/**
 * ChatTheaterService + 分钟密度聚类 + 冷场识别 + 防撤回回放数据离线单测。
 *
 * 使用 `@weq/testkit` 明文 SQLite 夹具，严格验证：
 * 1. 分钟密度聚类、峰值条数/分、参与人数、贴表情/撤回活跃度排序与火花图；
 * 2. 冷场识别、时长文案与压缩播控节拍；
 * 3. `nt_msg.db` 只读红线（零写操作）、统一走 `"40050"` 与 `NOT_GROUP_SYNC_PLACEHOLDER_SQL` 过滤、
 *    静态历史备份时间锚定兼容；
 * 4. 防撤回原文复原（`weq_recall_log` `origBody` + `RecallArchive` 留存副本）与多选回放模式。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AccountSession } from '@weq/account';
import { ElementType, ProtoMsg, encodeElement } from '@weq/codec';
import { MsgBody } from '@weq/codec/proto/msg/40800';
import type { Platform } from '@weq/platform';
import { closeAllFixtureDbs, createSqliteStub, fixtureDb } from '@weq/testkit';
import {
  ChatTheaterService,
  buildTheaterSchedule,
  detectBurstClips,
  detectColdGaps,
  extractClipSummary,
  formatColdGapBanner,
  type MinuteScanRow,
} from '../src/account/chat_theater';

const bodyCodec = new ProtoMsg(MsgBody);

function textBody(text: string): Uint8Array {
  return bodyCodec.encode({
    elements: [
      encodeElement({
        kind: 'text',
        elementType: ElementType.TEXT,
        textContent: text,
      }),
    ],
  });
}

const tempDirs: string[] = [];

afterEach(() => {
  closeAllFixtureDbs();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('burst_detector: 分钟密度聚类与高能摘要', () => {
  it('能在平缓基线中精准聚出高能刷屏波峰并按综合能量排序', () => {
    const base = 1_700_000_000 - (1_700_000_000 % 60);
    const rows: MinuteScanRow[] = [];
    let id = 1;

    // 10 分钟平缓背景聊天（每分钟 1 条）
    for (let m = 0; m < 10; m += 1) {
      rows.push({
        msgId: String(id++),
        sendTime: base + m * 60 + 10,
        senderKey: 'u_alice',
        reactionCount: 0,
        isRecalled: false,
        isSticker: false,
        isGrayTip: false,
      });
    }

    // 波峰 A（中等强度：第 20 分钟 8 条，2 人参与）
    for (let i = 0; i < 8; i += 1) {
      rows.push({
        msgId: String(id++),
        sendTime: base + 20 * 60 + i * 5,
        senderKey: i % 2 === 0 ? 'u_alice' : 'u_bob',
        reactionCount: i === 2 ? 2 : 0,
        isRecalled: false,
        isSticker: false,
        isGrayTip: false,
      });
    }

    // 波峰 B（超高强度：第 45~46 分钟共 22 条，5 人参与 + 贴表情 + 撤回）
    const speakers = ['u_alice', 'u_bob', 'u_carol', 'u_dave', 'u_erin'];
    for (let i = 0; i < 14; i += 1) {
      rows.push({
        msgId: String(id++),
        sendTime: base + 45 * 60 + i * 4,
        senderKey: speakers[i % speakers.length]!,
        reactionCount: i % 4 === 0 ? 3 : 0,
        isRecalled: i === 5,
        isSticker: i % 3 === 0,
        isGrayTip: false,
      });
    }
    for (let i = 0; i < 8; i += 1) {
      rows.push({
        msgId: String(id++),
        sendTime: base + 46 * 60 + i * 5,
        senderKey: speakers[i % speakers.length]!,
        reactionCount: 1,
        isRecalled: false,
        isSticker: false,
        isGrayTip: false,
      });
    }

    const res = detectBurstClips(rows, { kind: 'group', conv: '888888' });
    expect(res.totalMessages).toBe(rows.length);
    expect(res.candidates.length).toBeGreaterThanOrEqual(2);

    const top = res.candidates[0]!;
    expect(top.peakPerMinute).toBe(14);
    expect(top.participantCount).toBe(5);
    expect(top.recallCount).toBe(1);
    expect(top.reactionCount).toBeGreaterThan(0);
    expect(top.sparkline.length).toBeGreaterThanOrEqual(4);
    expect(Math.max(...top.sparkline)).toBe(14);
    expect(top.energyScore).toBeGreaterThan(res.candidates[1]!.energyScore);
  });

  it('离线无结巴词典时仍能提炼高能关键词与代表句', () => {
    const peakMin = 1_700_002_700;
    const summary = extractClipSummary(
      [
        { text: '[图片]', senderName: '小艾', sendTime: peakMin + 5, reactionCount: 0 },
        {
          text: '深夜联机开黑居然抽中了隐藏金卡！全员沸腾了！',
          senderName: '阿博',
          sendTime: peakMin + 12,
          reactionCount: 5,
        },
        {
          text: '隐藏金卡也太离谱了吧，深夜联机欧气爆棚',
          senderName: '小卡',
          sendTime: peakMin + 18,
          reactionCount: 2,
        },
      ],
      peakMin,
    );
    expect(summary.keywords.length).toBeGreaterThan(0);
    expect(summary.sampleQuote).toContain('隐藏金卡');
    expect(summary.sampleSenderName).toBe('阿博');
  });
});

describe('cold_gap: 冷场识别与智能压缩播控计划', () => {
  it('能正确识别超过阈值的冷场并生成可读冷场提示与压缩节拍', () => {
    const msgs = [
      { sendTime: 1000, plainText: '第一句' },
      { sendTime: 1004, plainText: '紧接着回复' },
      { sendTime: 1364, plainText: '六分钟后再开口' }, // 360s 冷场
      { sendTime: 9464, plainText: '两小时十五分钟后继续' }, // 8100s = 2h 15m 冷场
    ];

    const gaps = detectColdGaps(msgs, 120);
    expect(gaps).toHaveLength(2);
    expect(gaps[0]).toEqual({
      beforeIndex: 2,
      gapSec: 360,
      label: '…… 压缩了 6 分钟冷场 ……',
    });
    expect(gaps[1]).toEqual({
      beforeIndex: 3,
      gapSec: 8100,
      label: '…… 压缩了 2 小时 15 分钟冷场 ……',
    });
    expect(formatColdGapBanner(45)).toBe('…… 压缩了 45 秒冷场 ……');

    const schedule = buildTheaterSchedule(msgs, { compressColdGaps: true, thresholdSec: 120 });
    expect(schedule).toHaveLength(4);
    expect(schedule[1]!.coldGap).toBeUndefined();
    expect(schedule[2]!.coldGap?.gapSec).toBe(360);
    expect(schedule[2]!.delayMs).toBe(900);
    expect(schedule[3]!.coldGap?.gapSec).toBe(8100);
  });
});

describe('ChatTheaterService: nt_msg.db 只读集成、占位过滤与防撤回回放', () => {
  it('只读扫描 40050、排除群同步占位空壳、兼容历史静态备份并组装防撤回原文与多选回放', async () => {
    const nt = createSqliteStub();
    const writeSpy = vi.spyOn(nt, 'executeSqlWrite');

    // 使用 2024 年历史时间戳验证静态备份（不依赖 Date.now()）
    const baseTime = 1_710_000_000 - (1_710_000_000 % 60);
    const groupCode = '55667788';

    const dir = mkdtempSync(join(tmpdir(), 'weq-chat-theater-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'nt_msg.db');
    const db = fixtureDb(dbPath);
    db.exec(`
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
        "40800" BLOB,
        "40062" BLOB,
        "40801" BLOB
      );
      CREATE INDEX weq_annual_sendtime_src_group ON group_msg_table ("40050", "40013");
    `);
    const insert = db.prepare(
      `INSERT INTO group_msg_table
        ("40001","40003","40011","40012","40013","40020","40027","40033","40050","40800","40062","40801")
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    );

    // 10 条群聊 total_seq 同步水位占位空壳（40011=1, 40012=1, 40800=NULL），必须被完全排除！
    for (let i = 0; i < 10; i += 1) {
      insert.run(
        9000 + i,
        900 + i,
        1,
        1,
        0,
        groupCode,
        groupCode,
        0,
        baseTime + 60 + i,
        null,
        null,
        null,
      );
    }

    // 平缓消息（第 0~4 分钟各 1 条）
    for (let m = 0; m < 5; m += 1) {
      insert.run(
        100 + m,
        10 + m,
        2,
        1,
        0,
        'u_alice',
        groupCode,
        10001,
        baseTime + m * 60 + 5,
        textBody(`日常打卡第 ${m + 1} 天`),
        null,
        null,
      );
    }

    // 高能刷屏片段（第 15 分钟：6 条密集互动，其中 204 是已被撤回但在 recallMap 保留原文的消息）
    const burstStart = baseTime + 15 * 60;
    const burstScript = [
      { id: 201, seq: 51, uid: 'u_alice', uin: 10001, off: 2, text: '快看刚才那个大新闻！' },
      { id: 202, seq: 52, uid: 'u_bob', uin: 10002, off: 6, text: '大新闻太炸裂了哈哈哈哈' },
      { id: 203, seq: 53, uid: 'u_carol', uin: 10003, off: 10, text: '全员集合围观大新闻！' },
      { id: 204, seq: 54, uid: 'u_bob', uin: 10002, off: 14, text: '（被撤回后的占位）' },
      { id: 205, seq: 55, uid: 'u_self', uin: 10000, off: 19, text: '我刚截完图你就撤回了！' },
      { id: 206, seq: 56, uid: 'u_alice', uin: 10001, off: 25, text: '大新闻名场面必须录下来' },
    ];
    for (const item of burstScript) {
      insert.run(
        item.id,
        item.seq,
        2,
        1,
        item.uid === 'u_self' ? 1 : 0,
        item.uid,
        groupCode,
        item.uin,
        burstStart + item.off,
        textBody(item.text),
        null,
        null,
      );
    }

    const recallMap = new Map([
      [
        '204',
        {
          revokeUid: 'u_bob',
          senderUid: 'u_bob',
          recallTs: burstStartTime(baseTime) + 17,
          origBody: textBody('其实我偷偷买了十张演唱会门票'),
        },
      ],
    ]);

    const archivedMessage = {
      kind: 'group' as const,
      conv: groupCode,
      msgId: '207',
      msgSeq: '57',
      senderUid: 'u_carol',
      senderUin: '10003',
      senderName: '卡罗尔',
      sendTime: String(burstStartTime(baseTime) + 28),
      elements: [{ type: 'text', data: { textContent: '我这里也留了防撤回档！' } }],
      recall: {
        revokeUid: 'u_alice',
        sameSender: false,
        recallTs: burstStartTime(baseTime) + 32,
        retained: true as const,
      },
    };

    const session = {
      msgDbPath: dbPath,
      selfUid: 'u_self',
      context: { uin: '10000', dbKey: '', algos: {} },
      groupDetail: {
        getDetail: vi.fn(async () => ({ groupName: '深夜吐槽研究所', remark: '' })),
      },
      groupMembers: {
        listMembersInGroup: vi.fn(async () => [
          {
            uid: 'u_alice',
            uin: 10001n,
            card: '爱丽丝',
            nick: 'Alice',
            privilege: 1,
            adminFlag: 0,
            customTitle: '',
          },
          {
            uid: 'u_bob',
            uin: 10002n,
            card: '鲍勃',
            nick: 'Bob',
            privilege: 0,
            adminFlag: 0,
            customTitle: '',
          },
          {
            uid: 'u_carol',
            uin: 10003n,
            card: '卡罗尔',
            nick: 'Carol',
            privilege: 2,
            adminFlag: 1,
            customTitle: '课代表',
          },
          {
            uid: 'u_self',
            uin: 10000n,
            card: '我自己',
            nick: 'Self',
            privilege: 0,
            adminFlag: 0,
            customTitle: '',
          },
        ]),
      },
      profileInfo: { getProfile: vi.fn(async () => null) },
      uidMap: { sortNoByUid: vi.fn(() => undefined), uinByUid: vi.fn(() => undefined) },
    } as unknown as AccountSession;

    const platform = { native: { ntHelper: nt } } as unknown as Platform;

    const service = new ChatTheaterService(session, platform, {
      antiRecall: {
        getRecallMap: vi.fn(async () => recallMap),
        archive: {
          list: vi.fn(async () => [archivedMessage]),
        } as never,
      },
    });

    // 1. 探测高能片段（验证历史静态备份兼容 + 排除同步占位空壳）
    const detected = await service.detectHighlights({
      kind: 'group',
      conv: groupCode,
      windowDays: 90,
    });
    expect(detected.title).toBe('深夜吐槽研究所');
    // 总消息应为 5 条平缓 + 6 条高能 = 11 条，绝不含那 10 条同步占位空壳
    expect(detected.totalMessages).toBe(11);
    expect(detected.clips.length).toBeGreaterThanOrEqual(1);
    expect(detected.clips[0]!.peakPerMinute).toBe(6);
    expect(detected.clips[0]!.recallCount).toBe(1);
    expect(detected.clips[0]!.sampleQuote.length).toBeGreaterThan(0);

    // 2. 构建高能片段剧场回放包（验证防撤回原文复原 + RecallArchive 合并）
    const topClip = detected.clips[0]!;
    const packet = await service.buildPlaybackPacket({
      mode: 'highlight',
      kind: 'group',
      conv: groupCode,
      startTime: topClip.startTime,
      endTime: topClip.endTime + 10,
    });

    expect(packet.title).toBe('深夜吐槽研究所');
    const recalledFromLog = packet.messages.find((m) => m.id === '204');
    expect(recalledFromLog).toBeDefined();
    expect(recalledFromLog?.plainText).toBe('其实我偷偷买了十张演唱会门票');
    expect(recalledFromLog?.recall?.hasOriginal).toBe(true);
    expect(recalledFromLog?.recall?.sameSender).toBe(true);
    expect(recalledFromLog?.grayTipText).toContain('鲍勃');
    expect(recalledFromLog?.grayTipText).toContain('撤回');

    const recalledFromArchive = packet.messages.find((m) => m.id === '207');
    expect(recalledFromArchive).toBeDefined();
    expect(recalledFromArchive?.plainText).toBe('我这里也留了防撤回档！');
    expect(recalledFromArchive?.recall?.hasOriginal).toBe(true);
    expect(recalledFromArchive?.recall?.retained).toBe(true);
    expect(recalledFromArchive?.recall?.sameSender).toBe(false);
    expect(recalledFromArchive?.recall?.revokeName).toBe('爱丽丝');

    // 3. 多选消息回放模式
    const selectedPacket = await service.buildPlaybackPacket({
      mode: 'selection',
      kind: 'group',
      conv: groupCode,
      msgIds: ['205', '201', '204'],
    });
    expect(selectedPacket.sourceMode).toBe('selection');
    expect(selectedPacket.messages.map((m) => m.id)).toEqual(['201', '204', '205']);
    expect(selectedPacket.messages[1]?.plainText).toBe('其实我偷偷买了十张演唱会门票');

    // 4. 严格只读断言：全流程对 nt_msg.db 零写操作
    expect(writeSpy).not.toHaveBeenCalled();
  });

  it('私聊会话同样通过 40050 与 sortNo 索引只读探测高能片段并组装剧场包', async () => {
    const nt = createSqliteStub();
    const writeSpy = vi.spyOn(nt, 'executeSqlWrite');
    const baseTime = 1_712_000_000 - (1_712_000_000 % 60);
    const peerUid = 'u_peer_friend';

    const dir = mkdtempSync(join(tmpdir(), 'weq-chat-theater-c2c-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'nt_msg.db');
    const db = fixtureDb(dbPath);
    db.exec(`
      CREATE TABLE c2c_msg_table (
        "40001" INTEGER PRIMARY KEY,
        "40003" INTEGER,
        "40011" INTEGER,
        "40012" INTEGER,
        "40013" INTEGER,
        "40020" TEXT,
        "40021" TEXT,
        "40027" INTEGER,
        "40033" INTEGER,
        "40050" INTEGER,
        "40800" BLOB,
        "40801" BLOB
      );
      CREATE INDEX weq_annual_sendtime_src_c2c ON c2c_msg_table ("40050", "40013");
    `);
    const insert = db.prepare(
      `INSERT INTO c2c_msg_table
        ("40001","40003","40011","40012","40013","40020","40021","40027","40033","40050","40800","40801")
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    );
    for (let i = 0; i < 6; i += 1) {
      const fromSelf = i % 2 === 1;
      insert.run(
        501 + i,
        10 + i,
        2,
        1,
        fromSelf ? 1 : 0,
        fromSelf ? 'u_self' : peerUid,
        peerUid,
        77,
        fromSelf ? 10000 : 20001,
        baseTime + 300 + i * 5,
        textBody(fromSelf ? `太绝了第 ${i} 句` : `你看这个名场面第 ${i} 句`),
        null,
      );
    }

    const session = {
      msgDbPath: dbPath,
      selfUid: 'u_self',
      context: { uin: '10000', dbKey: '', algos: {} },
      profileInfo: {
        getProfile: vi.fn(async (uid: string) =>
          uid === peerUid
            ? { uid: peerUid, uin: 20001n, nick: '林小北', remark: '小北' }
            : { uid: 'u_self', uin: 10000n, nick: '我自己', remark: '' },
        ),
      },
      uidMap: {
        sortNoByUid: vi.fn((uid: string) => (uid === peerUid ? 77n : undefined)),
        uinByUid: vi.fn(() => undefined),
      },
    } as unknown as AccountSession;

    const platform = { native: { ntHelper: nt } } as unknown as Platform;
    const service = new ChatTheaterService(session, platform);

    const detected = await service.detectHighlights({ kind: 'c2c', conv: peerUid });
    expect(detected.title).toBe('小北');
    expect(detected.totalMessages).toBe(6);
    expect(detected.clips).toHaveLength(1);

    const packet = await service.buildPlaybackPacket({
      mode: 'highlight',
      kind: 'c2c',
      conv: peerUid,
      startTime: detected.clips[0]!.startTime,
      endTime: detected.clips[0]!.endTime,
    });
    expect(packet.messages).toHaveLength(6);
    expect(packet.participants.map((p) => p.name).sort()).toEqual(['小北', '我自己']);
    expect(writeSpy).not.toHaveBeenCalled();
  });
});

function burstStartTime(baseTime: number): number {
  return baseTime + 15 * 60;
}
