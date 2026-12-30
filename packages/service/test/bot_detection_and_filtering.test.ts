import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ProtoMsg, classifyBotAccount, type BotSourceClassification } from '@weq/codec';
import { ProfileExtBody } from '@weq/codec/proto/profile/21000';
import { BotProfileDb, GroupMemberDb, ProfileInfoDb } from '@weq/db';
import { closeAllFixtureDbs, createSqliteStub, fixtureDb } from '@weq/testkit';
import { BotDetectionService, type MessageExclusionStats } from '../src/account/bot_detection';
import { AnalyticsMessageSource } from '../src/account/analytics_source';
import { iterateGroupMessages } from '../src/account/export/message_source';
import { exportReport, exportReportHtml } from '../src/account/export/export_report';
import { ExportTaskManager } from '../src/account/export/task_manager';
import { GroupInfoService } from '../src/account/group_info';
import { compileMessageFilter, evaluateMessageFilter } from '../src/account/message_filter';
import { devicesPage } from '../src/account/annual_report/pages/devices/compute';
import { MsgService, type RenderGroupMsg } from '../src/account/msg';
import type { GapFetchedMessage } from '../src/account/gap_history';

const extCodec = new ProtoMsg(ProfileExtBody);

function extBlob(value: Record<string, unknown>): Uint8Array {
  const encoded = extCodec.encode(value);
  return encoded instanceof Uint8Array ? encoded : new TextEncoder().encode(encoded as string);
}

let tempDir: string | null = null;
const closers: Array<() => void> = [];

afterEach(() => {
  while (closers.length) closers.pop()?.();
  closeAllFixtureDbs();
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
    tempDir = null;
  }
});

function createBotDbFixtures() {
  tempDir = mkdtempSync(join(tmpdir(), 'weq-bot-service-'));
  const profilePath = join(tempDir, 'profile_info.db');
  const groupPath = join(tempDir, 'group_info.db');
  const nt = createSqliteStub();

  const pSql = fixtureDb(profilePath);
  pSql.exec(`
    CREATE TABLE profile_info_v6 (
      "1000" TEXT, "1001" TEXT, "1002" INTEGER, "20002" TEXT,
      "20004" TEXT, "20006" INTEGER, "20007" INTEGER, "20008" INTEGER, "20009" TEXT,
      "20011" TEXT, "20014" INTEGER, "20057" BLOB, "20070" INTEGER, "20072" BLOB,
      "24103" INTEGER, "24104" INTEGER, "21000" BLOB, "20083" INTEGER
    );
    CREATE TABLE profile_info_adelie (
      "1000" TEXT, "1002" INTEGER, "320001" TEXT, "320002" TEXT, "320003" TEXT,
      "320004" TEXT, "320007" TEXT, "320011" BLOB, "320014" BLOB, "320065" BLOB,
      "320068" TEXT, "320082" BLOB, "320084" BLOB
    );
  `);
  const insP = pSql.prepare(
    `INSERT INTO profile_info_v6 ("1000","1002","20002","21000") VALUES (?,?,?,?)`,
  );
  insP.run(
    'u_xiaoq',
    66600000n,
    '小Q',
    extBlob({ ext: { miscFlags: { botMark: { botType: 2 } } } }),
  );
  insP.run(
    'u_3p',
    4010057831n,
    '天气助手',
    extBlob({ ext: { miscFlags: { botMark: { botType: 1 } } } }),
  );
  // 默认补值：29100 存在但 29101 缺失
  insP.run(
    'u_default_fill',
    3889001111n,
    '神秘机器人',
    extBlob({ ext: { miscFlags: { botMark: {} } } }),
  );
  // 宽号段内的真实人类（无 21000.botMark，后续配合实时人类客户端证据应撤回误标）
  insP.run('u_human_in_3889', 3889777777n, '真人测试', null);
  // 普通高活跃 VIP 人类（绝不能误标）
  insP.run('u_human_vip', 1707889225n, '小Q粉丝机器人', null);

  const gSql = fixtureDb(groupPath);
  gSql.exec(`
    CREATE TABLE group_member3 (
      "60001" INTEGER, "1000" TEXT, "1002" INTEGER, "64003" TEXT, "20002" TEXT,
      "64007" INTEGER, "64008" INTEGER, "64009" INTEGER, "64010" INTEGER, "64016" INTEGER,
      "64022" INTEGER, "64023" TEXT, "64035" INTEGER, "64004" BLOB, "64017" INTEGER,
      "64018" INTEGER, "64031" INTEGER, "64020" INTEGER, "64021" INTEGER, "64024" INTEGER,
      "64027" INTEGER, "64029" TEXT, "64034" INTEGER
    );
  `);
  const insG = gSql.prepare(
    `INSERT INTO group_member3 ("60001","1000","1002","20002","64016","64022","64027","64020","64035","64017")
     VALUES (?,?,?,?,0,?,?,?,?,?)`,
  );
  // Q群管家：profile_info_v6 里没有行，但群 A 有 64022=310/64027=1/64035=NULL，群 B 缺 64022
  insG.run(10001n, 'u_qgj', 2854196310n, 'Q群管家', 310, 1, 9, null, 2);
  insG.run(10002n, 'u_qgj', 2854196310n, 'Q群管家', null, null, 9, null, 0);
  // 跨群冲突成员：群 A 为 64022=310，群 B 为 64022=332（班主任）+ 真实群等级 25
  insG.run(10001n, 'u_cross_conflict', 199887766n, '跨群异常号', 310, 1, 8, null, 0);
  insG.run(10002n, 'u_cross_conflict', 199887766n, '跨群异常号', 332, 0, 8, 25, 0);
  // 宽号段人类在群里有真实群等级
  insG.run(10001n, 'u_human_in_3889', 3889777777n, '真人测试', 10315, 1, 8, 19, 0);
  // 普通 VIP 人类：带 64027=1、64020=10、64035=NULL，但 64022=10315（非 310）
  insG.run(10001n, 'u_human_vip', 1707889225n, '小Q粉丝机器人', 10315, 1, 10, null, 0);

  const profileInfo = new ProfileInfoDb(nt, { dbPath: profilePath });
  const botProfiles = new BotProfileDb(nt, { dbPath: profilePath });
  const groupMembers = new GroupMemberDb(nt, { dbPath: groupPath });
  closers.push(
    () => profileInfo.close(),
    () => botProfiles.close(),
    () => groupMembers.close(),
  );

  return { profileInfo, botProfiles, groupMembers };
}

describe('BotDetectionService 融合识别、跨群核对与过滤排除统计', () => {
  it('融合 profile_info + group_member3 + 实时消息证据，识别全部来源并消除宽号段误标', async () => {
    const session = createBotDbFixtures();
    const detector = new BotDetectionService(session, {
      getSenderEvidence(uid) {
        if (uid === 'u_human_in_3889') {
          return [
            {
              msgKey: 'group:10001:500',
              scope: 'group',
              fromAppId: 1001,
              fromInstId: 537404830,
              hasVerifiedHumanBuild: true,
            },
          ];
        }
        if (uid === 'u_live_3091_only') {
          return [{ msgKey: 'group:10001:501', scope: 'group', fromAppId: 3091 }];
        }
        return [];
      },
      listRealtimeBotSenderUids() {
        return ['u_live_3091_only'];
      },
    });

    const map = await detector.listBotClassifications();

    expect(map.get('u_xiaoq')?.source).toBe('xiaoq');
    expect(map.get('u_3p')?.source).toBe('third-party');
    expect(map.get('u_qgj')?.source).toBe('official-other');
    expect(map.get('u_qgj')?.crossGroup).toMatchObject({
      totalGroups: 2,
      officialBotGroups: ['10001'],
      missingTitleGroups: ['10002'],
      hasDifference: true,
      hasConflict: false,
    });
    expect(map.get('u_default_fill')?.source).toBe('unknown-bot');
    expect(map.get('u_live_3091_only')?.source).toBe('unknown-bot');
    expect(map.get('u_cross_conflict')?.crossGroup?.hasConflict).toBe(true);
    expect(
      map.get('u_cross_conflict')?.conflicts.some((c) => c.kind === 'cross-group-mismatch'),
    ).toBe(true);

    // 关键防误标：VIP 人类与带真实人类客户端证据的 3889 号段用户绝不进机器人名录
    expect(map.has('u_human_vip')).toBe(false);
    expect(map.has('u_human_in_3889')).toBe(false);

    // 单人核验仍保留 uin-range-vs-human 冲突详情供排障查看
    const audited = await detector.classifyAccount('u_human_in_3889');
    expect(audited.isBot).toBe(false);
    expect(audited.source).toBe('human');
    expect(audited.conflicts.some((c) => c.kind === 'uin-range-vs-human')).toBe(true);
  });

  it('message_filter 按机器人来源精细过滤（全排除 / 仅排除特定来源 / 仅看特定来源）', () => {
    const botMap = new Map<string, BotSourceClassification>([
      [
        'u_3p',
        classifyBotAccount({
          profile: { uid: 'u_3p', uin: 4010057831n, botMarkPresent: true, rawBotType: 1 },
        }),
      ],
      [
        'u_xiaoq',
        classifyBotAccount({
          profile: { uid: 'u_xiaoq', uin: 66600000n, botMarkPresent: true, rawBotType: 2 },
        }),
      ],
      [
        'u_qgj',
        classifyBotAccount({
          profile: { uid: 'u_qgj', uin: 2854196310n },
          groupMembers: [{ groupCode: '10001', titleDisplay: 310 }],
        }),
      ],
      [
        'u_unknown',
        classifyBotAccount({
          profile: { uid: 'u_unknown', uin: 3889001111n, botMarkPresent: true },
        }),
      ],
    ]);

    const mk = (senderUid: string, senderUin: bigint, extra?: Record<string, unknown>) => ({
      msgId: 1n,
      msgSeq: 1n,
      senderUid,
      senderUin,
      elements: [{ type: 'text' as const, data: { textContent: 'hello' } }],
      ...extra,
    });

    const ctx = { botClassifications: botMap };
    const excludeAll = compileMessageFilter({ excludeBots: true }, ctx);
    expect(excludeAll(mk('u_human', 1707889225n))).toBe(true);
    expect(excludeAll(mk('u_3p', 4010057831n))).toBe(false);
    expect(excludeAll(mk('u_xiaoq', 66600000n))).toBe(false);
    expect(excludeAll(mk('u_qgj', 2854196310n))).toBe(false);
    expect(excludeAll(mk('u_unknown', 3889001111n))).toBe(false);
    // 消息自带 from_appid=3091 时即使账号未入表也能识别并排除
    expect(excludeAll(mk('u_unlisted', 123456789n, { deviceSource: { fromAppId: 3091 } }))).toBe(
      false,
    );

    // 仅排除第三方与未知来源，保留小Q 与 Q群管家
    const excludeThirdAndUnknown = compileMessageFilter(
      { excludeBotSources: ['third-party', 'unknown-bot'] },
      ctx,
    );
    expect(excludeThirdAndUnknown(mk('u_human', 1707889225n))).toBe(true);
    expect(excludeThirdAndUnknown(mk('u_xiaoq', 66600000n))).toBe(true);
    expect(excludeThirdAndUnknown(mk('u_qgj', 2854196310n))).toBe(true);
    expect(excludeThirdAndUnknown(mk('u_3p', 4010057831n))).toBe(false);
    expect(excludeThirdAndUnknown(mk('u_unknown', 3889001111n))).toBe(false);

    // 仅看小Q
    const onlyXiaoq = compileMessageFilter({ onlyBotSources: ['xiaoq'] }, ctx);
    expect(onlyXiaoq(mk('u_xiaoq', 66600000n))).toBe(true);
    expect(onlyXiaoq(mk('u_3p', 4010057831n))).toBe(false);
    expect(onlyXiaoq(mk('u_human', 1707889225n))).toBe(false);

    // 名录缺失时，消息级标记也要核对固定号，不能把小Q或冲突的 Q群管家归进普通 AI。
    const aiHint = { offlineDeviceHint: { kind: 'bot', botType: 2 } };
    const onlyAgent = compileMessageFilter({ onlyBotSources: ['ai-agent'] }, ctx);
    expect(onlyXiaoq(mk('u_missing', 66600000n, { deviceSource: { fromAppId: 3091 } }))).toBe(true);
    expect(onlyXiaoq(mk('u_missing', 66600000n, aiHint))).toBe(true);
    expect(onlyAgent(mk('u_missing', 2854196310n, aiHint))).toBe(false);
    expect(onlyAgent(mk('u_missing', 4010000123n, aiHint))).toBe(true);

    // evaluateMessageFilter 明确区分 bot-excluded 与 other-filter
    const botEval = evaluateMessageFilter(
      mk('u_3p', 4010057831n),
      { excludeBots: true },
      undefined,
      undefined,
      ctx,
    );
    expect(botEval.matched).toBe(false);
    expect(botEval.reason).toBe('bot-excluded');
    expect(botEval.botClassification?.source).toBe('third-party');
  });

  it('导出流 iterateGroupMessages 与导出报告严格区分重复消息与主动排除的机器人消息', async () => {
    const botMap = new Map<string, BotSourceClassification>([
      [
        'u_3p',
        classifyBotAccount({
          profile: { uid: 'u_3p', uin: 4010057831n, botMarkPresent: true, rawBotType: 1 },
        }),
      ],
      [
        'u_xiaoq',
        classifyBotAccount({
          profile: { uid: 'u_xiaoq', uin: 66600000n, botMarkPresent: true, rawBotType: 2 },
        }),
      ],
      [
        'u_qgj',
        classifyBotAccount({
          profile: { uid: 'u_qgj', uin: 2854196310n },
          groupMembers: [{ groupCode: '10001', titleDisplay: 310 }],
        }),
      ],
    ]);

    const localMsgs: RenderGroupMsg[] = [
      {
        msgId: 101n,
        msgSeq: 1n,
        sendTime: 1000n,
        senderUid: 'u_alice',
        senderUin: 10001n,
        targetGroupCode: '10001',
        elements: [{ type: 'text', data: { textContent: '人类消息 1' } }],
      },
      {
        msgId: 102n,
        msgSeq: 2n,
        sendTime: 1001n,
        senderUid: 'u_3p',
        senderUin: 4010057831n,
        targetGroupCode: '10001',
        elements: [{ type: 'text', data: { textContent: '第三方机器人消息' } }],
      },
      {
        msgId: 103n,
        msgSeq: 3n,
        sendTime: 1002n,
        senderUid: 'u_qgj',
        senderUin: 2854196310n,
        targetGroupCode: '10001',
        elements: [{ type: 'text', data: { textContent: 'Q群管家提醒' } }],
      },
      {
        msgId: 104n,
        msgSeq: 4n,
        sendTime: 1003n,
        senderUid: 'u_bob',
        senderUin: 10002n,
        targetGroupCode: '10001',
        elements: [{ type: 'text', data: { textContent: '人类消息 2' } }],
      },
    ];

    // 漫游补全含 2 条重复副本（1 条人类重复 + 1 条第三方机器人重复）+ 1 条新小Q 机器人消息
    const roamMsgs: GapFetchedMessage[] = [
      {
        kind: 'group',
        conv: '10001',
        msgId: '101',
        msgSeq: '1',
        msgRandom: '11',
        sendTime: '1000',
        senderUid: 'u_alice',
        senderUin: '10001',
        elements: [{ type: 'text', data: { textContent: '人类消息 1（漫游副本）' } }],
      },
      {
        kind: 'group',
        conv: '10001',
        msgId: '102',
        msgSeq: '2',
        msgRandom: '12',
        sendTime: '1001',
        senderUid: 'u_3p',
        senderUin: '4010057831',
        elements: [{ type: 'text', data: { textContent: '第三方机器人消息（漫游副本）' } }],
      },
      {
        kind: 'group',
        conv: '10001',
        msgId: '105',
        msgSeq: '5',
        msgRandom: '15',
        sendTime: '1004',
        senderUid: 'u_xiaoq',
        senderUin: '66600000',
        elements: [{ type: 'text', data: { textContent: '小Q 回复' } }],
      },
    ];

    const fakeMsgs = {
      exportFilter: { excludeBots: true },
      async *exportGroupMessages() {
        for (const m of localMsgs) yield m;
      },
    } as unknown as MsgService;

    let captured: MessageExclusionStats | undefined;
    const retained: RenderGroupMsg[] = [];
    for await (const row of iterateGroupMessages(fakeMsgs, '10001', {
      roam: () => roamMsgs,
      filterContext: { botClassifications: botMap },
      onExclusionStats: (stats) => {
        captured = stats;
      },
    })) {
      retained.push(row);
    }

    expect(retained.map((m) => String(m.msgId))).toEqual(['101', '104']);
    expect(captured).toBeDefined();
    expect(captured!.scannedMessages).toBe(7);
    // 2 条漫游重复副本只算重复，绝不重复计入机器人主动排除
    expect(captured!.duplicateMessages).toBe(2);
    expect(captured!.excludedBotMessages).toBe(3);
    expect(captured!.excludedBotBySource).toEqual({
      'third-party': 1,
      xiaoq: 1,
      'ai-agent': 0,
      'official-other': 1,
      'unknown-bot': 0,
    });
    expect(captured!.excludedOtherMessages).toBe(0);
    expect(captured!.retainedMessages).toBe(2);
    expect(captured!.excludedBotAccountCount).toBe(3);
    expect(
      captured!.duplicateMessages +
        captured!.excludedBotMessages +
        captured!.excludedOtherMessages +
        captured!.retainedMessages,
    ).toBe(captured!.scannedMessages);

    // 导出完整性报告（JSON + HTML）独立呈现去重与机器人排除计数
    const reportTask = {
      id: 'task-bot-stats',
      kind: 'group' as const,
      conv: '10001',
      name: '测试群',
      format: 'json' as const,
      status: 'completed' as const,
      progress: 100,
      current: 2,
      total: 2,
      stages: [],
      createdAt: 1,
      updatedAt: 2,
      filteringStats: captured,
    };
    const jsonReport = exportReport(reportTask);
    expect(jsonReport.messages.filtering?.duplicateMessages).toBe(2);
    expect(jsonReport.messages.filtering?.excludedBotMessages).toBe(3);
    const htmlReport = exportReportHtml(reportTask);
    expect(htmlReport).toContain('去重丢弃重复消息：2 条');
    expect(htmlReport).toContain('主动排除机器人消息：3 条');
    expect(htmlReport).toContain('第三方机器人 1');
    expect(htmlReport).toContain('小Q 1');
    expect(htmlReport).toContain('其他官方机器人 1');
  });

  it('AnalyticsMessageSource 在本地+漫游合并分析中独立统计去重数与机器人排除数', async () => {
    const botMap = new Map<string, BotSourceClassification>([
      [
        'u_3p',
        classifyBotAccount({
          profile: { uid: 'u_3p', uin: 4010057831n, botMarkPresent: true, rawBotType: 1 },
        }),
      ],
    ]);
    const localRows = [
      {
        rowId: 1n,
        message: {
          msgId: 201n,
          msgSeq: 10n,
          msgRandom: 100,
          sendTime: 2000n,
          senderUid: 'u_alice',
          senderUin: 10001n,
          targetGroupCode: '10001',
          elements: [{ kind: 'text', textContent: '人类' }],
        },
      },
      {
        rowId: 2n,
        message: {
          msgId: 202n,
          msgSeq: 11n,
          msgRandom: 101,
          sendTime: 2001n,
          senderUid: 'u_3p',
          senderUin: 4010057831n,
          targetGroupCode: '10001',
          elements: [{ kind: 'text', textContent: '机器人' }],
        },
      },
    ];
    const fakeSession = {
      uidMap: { sortNoByUid: () => undefined },
      groupMsgs: {
        listBySeqsInPartition: async () => localRows.map((r) => r.message),
        listByMsgIds: async () => [],
        browse: async () => localRows,
      },
    } as unknown as Parameters<typeof AnalyticsMessageSource>[0];

    const cache = {
      cachedConversations: async () => [],
      cachedForExport: async (): Promise<GapFetchedMessage[]> => [
        // 与本地 202 重复的机器人漫游副本
        {
          kind: 'group',
          conv: '10001',
          msgId: '202',
          msgSeq: '11',
          msgRandom: '101',
          sendTime: '2001',
          senderUid: 'u_3p',
          senderUin: '4010057831',
          elements: [{ type: 'text', data: { textContent: '机器人漫游副本' } }],
        },
      ],
    };

    const source = new AnalyticsMessageSource(fakeSession, cache);
    let stats: MessageExclusionStats | undefined;
    const kept = [];
    for await (const msg of source.messages('group', '10001', {
      excludeBots: true,
      botClassifications: botMap,
      onExclusionStats: (s) => {
        stats = s;
      },
    })) {
      kept.push(msg);
    }

    expect(kept.map((m) => String(m.msgId))).toEqual(['201']);
    expect(stats?.duplicateMessages).toBe(1);
    expect(stats?.excludedBotMessages).toBe(1);
    expect(stats?.excludedBotBySource['third-party']).toBe(1);
    expect(stats?.retainedMessages).toBe(1);
    expect(stats?.scannedMessages).toBe(3);
  });

  it('年度报告常用设备分布页透出机器人消息按来源拆分计数', async () => {
    const data = await devicesPage.compute({
      year: 2026,
      scope: { kind: 'year', year: 2026 },
      signal: new AbortController().signal,
      dataRevision: 'rev1',
      q: {
        devices: {
          clusterTally: async () => ({
            c2c: {
              totals: { android: 10, ios: 5, desktop: 2, bot: 2 },
              botBySource: {
                'third-party': 0,
                xiaoq: 2,
                'ai-agent': 0,
                'official-other': 0,
                'unknown-bot': 0,
              },
              peers: [],
            },
            group: {
              totals: { android: 4, ios: 1, desktop: 1, bot: 4 },
              botBySource: {
                'third-party': 3,
                xiaoq: 0,
                'ai-agent': 0,
                'official-other': 0,
                'unknown-bot': 1,
              },
              peers: [],
            },
          }),
          liveSummary: async () => null,
        },
      } as unknown as Parameters<typeof devicesPage.compute>[0]['q'],
    });

    expect(data.botTotal).toBe(6);
    expect(data.botBySource).toEqual({
      'third-party': 3,
      xiaoq: 2,
      'ai-agent': 0,
      'official-other': 0,
      'unknown-bot': 1,
    });
  });

  it('回归 #1：经实时人类证据核清的 3889/401 普通用户不会被过滤、分析或群关系图重新误标为机器人', async () => {
    const session = createBotDbFixtures();
    const detector = new BotDetectionService(session, {
      getSenderEvidence(uid) {
        if (uid === 'u_human_in_3889') {
          return [
            {
              msgKey: 'group:10001:900',
              scope: 'group',
              fromAppId: 1001,
              fromInstId: 537404830,
              hasVerifiedHumanBuild: true,
            },
          ];
        }
        return [];
      },
    });
    const filterCtx = await detector.filterContext();
    expect(filterCtx.clearedHumanUids.has('u_human_in_3889')).toBe(true);
    expect(filterCtx.botClassifications.has('u_human_in_3889')).toBe(false);

    // 1) message_filter 不把核清后的 3889 人类重新按号段排除
    const keep = compileMessageFilter({ excludeBots: true }, filterCtx);
    expect(
      keep({
        msgId: 1n,
        msgSeq: 1n,
        senderUid: 'u_human_in_3889',
        senderUin: 3889777777n,
        elements: [{ type: 'text', data: { textContent: '我是真人' } }],
      }),
    ).toBe(true);
    expect(
      keep({
        msgId: 2n,
        msgSeq: 2n,
        senderUid: 'u_3p',
        senderUin: 4010057831n,
        elements: [{ type: 'text', data: { textContent: '我是第三方机器人' } }],
      }),
    ).toBe(false);

    // 2) AnalyticsMessageSource 保留该 3889 人类消息且窗外漫游重复副本不计入 duplicateMessages
    const localRows = [
      {
        rowId: 1n,
        message: {
          msgId: 301n,
          msgSeq: 1n,
          msgRandom: 1,
          sendTime: 2000n,
          senderUid: 'u_human_in_3889',
          senderUin: 3889777777n,
          targetGroupCode: '10001',
          elements: [{ kind: 'text', textContent: '窗内真人消息' }],
        },
      },
      {
        rowId: 2n,
        message: {
          msgId: 302n,
          msgSeq: 2n,
          msgRandom: 2,
          sendTime: 2001n,
          senderUid: 'u_3p',
          senderUin: 4010057831n,
          targetGroupCode: '10001',
          elements: [{ kind: 'text', textContent: '窗内第三方机器人消息' }],
        },
      },
      {
        rowId: 3n,
        message: {
          msgId: 303n,
          msgSeq: 3n,
          msgRandom: 3,
          sendTime: 500n, // 窗外消息（startTime=1500）
          senderUid: 'u_human_in_3889',
          senderUin: 3889777777n,
          targetGroupCode: '10001',
          elements: [{ kind: 'text', textContent: '窗外历史消息' }],
        },
      },
    ];
    const fakeSession = {
      uidMap: { sortNoByUid: () => undefined },
      groupMsgs: {
        listBySeqsInPartition: async () => localRows.map((r) => r.message),
        listByMsgIds: async () => [],
        browse: async (_conv: string, f: { start?: number; end?: number }) =>
          localRows.filter(
            (r) =>
              (f.start === undefined || Number(r.message.sendTime) >= f.start) &&
              (f.end === undefined || Number(r.message.sendTime) <= f.end),
          ),
      },
    } as unknown as ConstructorParameters<typeof AnalyticsMessageSource>[0];

    const source = new AnalyticsMessageSource(fakeSession, {
      cachedConversations: async () => [],
      cachedForExport: async (): Promise<GapFetchedMessage[]> => [
        // 窗内重复副本（应计入 duplicateMessages）
        {
          kind: 'group',
          conv: '10001',
          msgId: '302',
          msgSeq: '2',
          msgRandom: '2',
          sendTime: '2001',
          senderUid: 'u_3p',
          senderUin: '4010057831',
          elements: [{ type: 'text', data: { textContent: '窗内机器人重复副本' } }],
        },
        // 窗外重复副本（sendTime=500 < startTime=1500，绝不能污染 duplicateMessages）
        {
          kind: 'group',
          conv: '10001',
          msgId: '303',
          msgSeq: '3',
          msgRandom: '3',
          sendTime: '500',
          senderUid: 'u_human_in_3889',
          senderUin: '3889777777',
          elements: [{ type: 'text', data: { textContent: '窗外重复副本' } }],
        },
      ],
    });
    let stats: MessageExclusionStats | undefined;
    const kept = [];
    for await (const msg of source.messages('group', '10001', {
      startTime: 1500,
      endTime: 2500,
      excludeBots: true,
      ...filterCtx,
      onExclusionStats: (s) => {
        stats = s;
      },
    })) {
      kept.push(msg);
    }
    expect(kept.map((m) => String(m.msgId))).toEqual(['301']);
    expect(stats?.duplicateMessages).toBe(1);
    expect(stats?.excludedBotMessages).toBe(1);
    expect(stats?.retainedMessages).toBe(1);
    expect(stats?.scannedMessages).toBe(3);

    // 3) GroupInfoService.buildRelationGraph 保留核清的 3889 人类，排除真正机器人
    const groupSvc = new GroupInfoService({
      context: { uin: 99999999n },
      profileInfo: session.profileInfo,
      botProfiles: session.botProfiles,
      groupMembers: {
        listMemberBriefsInGroup: async (code: bigint) =>
          code === 10001n || code === 10002n
            ? [
                {
                  uid: 'u_human_in_3889',
                  uin: '3889777777',
                  nick: '真人测试',
                  card: '',
                  memberLevel: 19,
                },
                {
                  uid: 'u_qgj',
                  uin: '2854196310',
                  nick: 'Q群管家',
                  card: '',
                  memberLevel: 0,
                },
                {
                  uid: 'u_3p',
                  uin: '4010057831',
                  nick: '天气助手',
                  card: '',
                  memberLevel: 0,
                },
              ]
            : [],
      },
      groupDetail: {
        listAll: async () => [
          { groupCode: 10001n, groupName: '群一', remark: '', memberCount: 3 },
          { groupCode: 10002n, groupName: '群二', remark: '', memberCount: 3 },
        ],
      },
    } as unknown as ConstructorParameters<typeof GroupInfoService>[0]);
    groupSvc.setBotFilterContextProvider(() => detector.filterContext());
    const graph = await (
      groupSvc as unknown as { buildRelationGraph(): Promise<{ nodes: Array<{ uid: string }> }> }
    ).buildRelationGraph();
    expect(graph.nodes.map((n) => n.uid)).toEqual(['u_human_in_3889']);
  });

  it('回归 #2：ExportTaskManager 与 MsgService 端到端注入融合过滤上下文并准确统计各来源机器人排除数', async () => {
    const session = createBotDbFixtures();
    const detector = new BotDetectionService(session, {
      getSenderEvidence(uid) {
        if (uid === 'u_human_in_3889') {
          return [
            {
              msgKey: 'group:10001:901',
              scope: 'group',
              fromAppId: 1001,
              fromInstId: 537404830,
              hasVerifiedHumanBuild: true,
            },
          ];
        }
        return [];
      },
    });
    const fakeMsgs = new MsgService(
      session as unknown as ConstructorParameters<typeof MsgService>[0],
    );
    fakeMsgs.setBotFilterContextProvider(() => detector.filterContext());
    const resolvedCtx = await fakeMsgs.resolveBotFilterContext({ excludeBots: true });
    expect(resolvedCtx?.botClassifications?.get('u_3p')?.source).toBe('third-party');
    expect(resolvedCtx?.botClassifications?.get('u_qgj')?.source).toBe('official-other');
    expect(resolvedCtx?.clearedHumanUids?.has('u_human_in_3889')).toBe(true);

    // 真实 ExportTaskManager 注入 botFilterContext 后执行导出，验证 filteringStats 精准按来源归因且保留核清人类
    const outDir = join(tempDir!, 'export-out');
    const cacheDir = join(tempDir!, 'export-cache');
    const rows: RenderGroupMsg[] = [
      {
        msgId: 401n,
        msgSeq: 1n,
        sendTime: 3000n,
        senderUid: 'u_human_in_3889',
        senderUin: 3889777777n,
        targetGroupCode: '10001',
        elements: [{ type: 'text', data: { textContent: '核清后的 3889 真人消息' } }],
      },
      {
        msgId: 402n,
        msgSeq: 2n,
        sendTime: 3001n,
        senderUid: 'u_3p',
        senderUin: 4010057831n,
        targetGroupCode: '10001',
        elements: [{ type: 'text', data: { textContent: '第三方机器人消息' } }],
      },
      {
        msgId: 403n,
        msgSeq: 3n,
        sendTime: 3002n,
        senderUid: 'u_qgj',
        senderUin: 2854196310n,
        targetGroupCode: '10001',
        elements: [{ type: 'text', data: { textContent: 'Q群管家消息' } }],
      },
    ];
    const exportMsgs = {
      exportDatabasePath: () => join(tempDir!, 'msg.db'),
      getGroupAfter: async (_conv: string, seq: bigint, limit: number) =>
        rows.filter((row) => row.msgSeq > seq).slice(0, limit),
      getGroupSeqlessAfterRowId: async () => [],
      countConv: async () => rows.length,
      takeSalvageSkips: () => [],
      withExportFilter(
        filter?: import('../src/account/message_filter').MessageFilter,
        signal?: AbortSignal,
      ) {
        return Object.assign(Object.create(this), { exportFilter: filter, exportSignal: signal });
      },
      resolveBotFilterContext: () => detector.filterContext(),
    } as unknown as MsgService;

    const manager = new ExportTaskManager(exportMsgs, cacheDir, {
      exportSavePolicy: () => ({ mode: 'before', directory: outDir }),
      botFilterContext: () => detector.filterContext(),
      getMembersByUids: async () => [],
      getNicksByUids: async () => ({}),
    });
    const taskId = await manager.startTask({
      kind: 'group',
      conv: '10001',
      name: '导出机器人过滤验证群',
      format: 'json',
      total: rows.length,
      filter: { excludeBots: true },
    });
    // 等待导出任务完成
    await new Promise<void>((resolve, reject) => {
      const check = () => {
        const current = manager.getTask(taskId);
        if (current?.status === 'completed') resolve();
        else if (current?.status === 'failed' || current?.status === 'cancelled')
          reject(new Error(current.error || current.status));
      };
      manager.on('progress', check);
      check();
    });

    const finished = manager.getTask(taskId)!;
    expect(finished.current).toBe(1);
    expect(finished.filteringStats).toBeDefined();
    expect(finished.filteringStats?.duplicateMessages).toBe(0);
    expect(finished.filteringStats?.excludedBotMessages).toBe(2);
    expect(finished.filteringStats?.excludedBotBySource).toEqual({
      'third-party': 1,
      xiaoq: 0,
      'ai-agent': 0,
      'official-other': 1,
      'unknown-bot': 0,
    });
    expect(finished.filteringStats?.retainedMessages).toBe(1);
  });
});
