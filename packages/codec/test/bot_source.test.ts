import { describe, expect, it } from 'vitest';
import {
  OFFICIAL_BOT_TITLE_DISPLAY,
  analyzeOfflineClientClusterFromBlob,
  classifyBotAccount,
  classifyBotMessage,
  createEmptyBotSourceCounts,
  parse40801MergedFields,
  groupBotDecision,
  isKnownBotUin,
  isOfficialBotTitleDisplay,
  messageBotType,
  resolveGroupBotPresentation,
  type BotAccountClassificationInput,
  type BotSourceKind,
} from '../src/index';

function encodeVarint(value: number): number[] {
  let n = BigInt(value);
  const out: number[] = [];
  while (n >= 0x80n) {
    out.push(Number((n & 0x7fn) | 0x80n));
    n >>= 7n;
  }
  out.push(Number(n));
  return out;
}

function fieldVarint(tag: number, value: number): number[] {
  return [...encodeVarint(tag * 8), ...encodeVarint(value)];
}

function fieldLen(tag: number, bytes: number[]): number[] {
  return [...encodeVarint(tag * 8 + 2), ...encodeVarint(bytes.length), ...bytes];
}

function wrap40801(...entries: number[][]): Uint8Array {
  return Uint8Array.from(entries.flatMap((entry) => fieldLen(40801, entry)));
}

describe('统一机器人来源分类器（@weq/codec/bot-source）', () => {
  it('区分四类机器人来源与普通用户，并保留结构化判断依据', () => {
    // 1. 第三方机器人（21000.29101=1 + 401 号段）
    const thirdParty = classifyBotAccount({
      profile: { uid: 'u_tp', uin: 4010057831n, botMarkPresent: true, rawBotType: 1 },
    });
    expect(thirdParty.isBot).toBe(true);
    expect(thirdParty.source).toBe('third-party');
    expect(thirdParty.label).toBe('第三方机器人');
    expect(thirdParty.confidence).toBe('high');
    expect(thirdParty.independentSourceCount).toBe(2);
    expect(thirdParty.evidence.map((e) => e.id)).toEqual(
      expect.arrayContaining(['profile:21000.29101', 'uin:range:401']),
    );

    // 2. 小Q（66600000 + 21000.29101=2 + 群内 64022=310 兼容细化）
    const xiaoq = classifyBotAccount({
      profile: {
        uid: 'u_xiaoq',
        uin: 66600000n,
        botMarkPresent: true,
        rawBotType: 2,
        hasAdelieProfile: true,
        adelieHasGreeting: true,
      },
      groupMembers: [
        { groupCode: '10001', titleDisplay: 310, mssVipType: 1, memberLevelNull: true },
      ],
    });
    expect(xiaoq.isBot).toBe(true);
    expect(xiaoq.source).toBe('xiaoq');
    expect(xiaoq.label).toBe('小Q');
    expect(xiaoq.confidence).toBe('high');
    expect(xiaoq.conflicts).toHaveLength(0);
    expect(xiaoq.independentSourceCount).toBe(4);

    // 3. 其他官方机器人（Q群管家 2854196310 + 64022=310 + 同源伴随 64027=1/64020=9/64035=NULL）
    const qManager = classifyBotAccount({
      profile: { uid: 'u_qgj', uin: 2854196310n },
      groupMembers: [
        {
          groupCode: '10001',
          titleDisplay: 310,
          mssVipType: 1,
          globalGroupLevel: 9,
          memberLevel: null,
          memberLevelNull: true,
        },
      ],
    });
    expect(qManager.isBot).toBe(true);
    expect(qManager.source).toBe('official-other');
    expect(qManager.label).toBe('其他官方机器人');
    expect(qManager.confidence).toBe('high');
    expect(qManager.independentSourceCount).toBe(2); // uin-pool + group-title-310（伴随字段不重复计数）
    const companion = qManager.evidence.find((e) => e.id === 'group:10001:companions');
    expect(companion?.coSourcedWith).toContain('group:10001:64022=310');

    // 4. 未知来源机器人（仅实时 from_appid=3091，不伪造第三方）
    const liveOnly = classifyBotAccount({
      profile: { uid: 'u_unknown_3091', uin: 190000001n },
      messages: [{ msgKey: 'group:10001:10', scope: 'group', fromAppId: 3091 }],
    });
    expect(liveOnly.isBot).toBe(true);
    expect(liveOnly.source).toBe('unknown-bot');
    expect(liveOnly.label).toBe('未知来源机器人');

    // 5. 普通用户（含 VIP 64027=1、高全局等级 64020=10、旧库 64035=NULL、企点企业号、公众号 1016）
    const humanVip = classifyBotAccount({
      profile: { uid: 'u_vip', uin: 1707889225n, isEnterprise: true },
      groupMembers: [
        {
          groupCode: '10001',
          titleDisplay: 10315,
          mssVipType: 1,
          globalGroupLevel: 10,
          memberLevel: null,
          memberLevelNull: true,
        },
      ],
      messages: [{ msgKey: 'group:10001:20', scope: 'group', fromAppId: 1016 }],
    });
    expect(humanVip.isBot).toBe(false);
    expect(humanVip.source).toBe('human');
    expect(humanVip.confidence).toBe('none');
  });

  it('严格处理默认补值：21000.29100 与 40801.52346 缺失或写 0 时归为未知来源而非第三方', () => {
    const profileMissingType = classifyBotAccount({
      profile: { uid: 'u_df1', uin: 3889001234n, botMarkPresent: true, rawBotType: undefined },
    });
    expect(profileMissingType.isBot).toBe(true);
    expect(profileMissingType.source).toBe('unknown-bot');
    expect(profileMissingType.evidence.some((e) => e.defaultFilled)).toBe(true);
    expect(profileMissingType.conflicts.some((c) => c.kind === 'default-fill-ambiguous')).toBe(
      true,
    );

    const profileZeroType = classifyBotAccount({
      profile: { uid: 'u_df2', uin: 100000001n, botMarkPresent: true, rawBotType: 0 },
    });
    expect(profileZeroType.isBot).toBe(true);
    expect(profileZeroType.source).toBe('unknown-bot');
    expect(profileZeroType.conflicts.some((c) => c.kind === 'default-fill-ambiguous')).toBe(true);

    // 40801.41502=22, 52346={}（空子块）与 52346={29101=0}：在离线端簇与消息分类中均识别为未知来源机器人，不落入人类端簇
    const emptyBotExtBlob = wrap40801(
      [
        ...fieldVarint(41502, 0),
        ...fieldVarint(41511, 0),
        ...fieldVarint(41512, 0),
        ...fieldVarint(41521, 0),
        ...fieldVarint(41532, 0),
      ],
      [...fieldVarint(41502, 22), ...fieldLen(52346, [])],
    );
    const parsedEmpty = parse40801MergedFields(emptyBotExtBlob);
    expect(parsedEmpty.hasBotExt).toBe(true);
    expect(parsedEmpty.botType).toBeUndefined();
    expect(parsedEmpty.rawBotType).toBeUndefined();
    const analyzedEmpty = analyzeOfflineClientClusterFromBlob('group', emptyBotExtBlob, 2, 1, 0);
    expect(analyzedEmpty.hint).toMatchObject({
      kind: 'bot',
      botSource: 'unknown-bot',
      label: '未知来源机器人',
    });

    const zeroBotExtBlob = wrap40801([
      ...fieldVarint(41502, 22),
      ...fieldLen(52346, fieldVarint(29101, 0)),
    ]);
    const parsedZero = parse40801MergedFields(zeroBotExtBlob);
    expect(parsedZero.hasBotExt).toBe(true);
    expect(parsedZero.rawBotType).toBe(0);
    expect(parsedZero.botType).toBeUndefined();
    const msgZero = classifyBotMessage({
      message: {
        msgKey: 'group:10001:30',
        fromAppId: 3091,
        offlineBotExt: { present: true, rawBotType: 0, hasProtoVersion22: true },
      },
    });
    expect(msgZero.isBot).toBe(true);
    expect(msgZero.source).toBe('unknown-bot');
    expect(msgZero.independentSourceCount).toBe(1); // 同帧 3091 与 40801.52346 去重同源
  });

  it('核查证据同源：同帧 from_appid=3091 + 40801.52346 及同源 29101 不重复计作多路独立佐证', () => {
    const coSourcedFrame = classifyBotMessage({
      message: {
        msgKey: 'group:20002:99',
        scope: 'group',
        fromAppId: 3091,
        offlineBotExt: { present: true, rawBotType: 1, hasProtoVersion22: true },
      },
    });
    expect(coSourcedFrame.isBot).toBe(true);
    expect(coSourcedFrame.source).toBe('third-party');
    expect(coSourcedFrame.independentSourceCount).toBe(1);
    const liveEvidence = coSourcedFrame.evidence.find((e) => e.layer === 'message-live');
    const offlineEvidence = coSourcedFrame.evidence.find((e) => e.layer === 'message-offline');
    expect(liveEvidence?.coSourcedWith).toContain(offlineEvidence?.id);
    expect(offlineEvidence?.coSourcedWith).toContain(liveEvidence?.id);

    // 资料 21000.29101=1 与消息 40801.52346.29101=1 同属 29101 标识族
    const shared29101 = classifyBotAccount({
      profile: { uid: 'u_shared', uin: 123456789n, botMarkPresent: true, rawBotType: 1 },
      messages: [
        {
          msgKey: 'group:20002:100',
          fromAppId: 3091,
          offlineBotExt: { present: true, rawBotType: 1, hasProtoVersion22: true },
        },
      ],
    });
    expect(shared29101.source).toBe('third-party');
    expect(shared29101.independentSourceCount).toBe(1);
  });

  it('避免仅凭宽号段误标普通用户：候选号段遇强人类客户端证据时撤回机器人判定并记录冲突', () => {
    const rangeOnlyHuman = classifyBotAccount({
      profile: { uid: 'u_fp_3889', uin: 3889123456n },
      groupMembers: [{ groupCode: '30001', titleDisplay: 10315, memberLevel: 18 }],
      messages: [
        {
          msgKey: 'group:30001:55',
          scope: 'group',
          fromAppId: 1001,
          fromInstId: 537404830,
          hasVerifiedHumanBuild: true,
        },
      ],
    });
    expect(rangeOnlyHuman.isBot).toBe(false);
    expect(rangeOnlyHuman.source).toBe('human');
    expect(rangeOnlyHuman.conflicts.some((c) => c.kind === 'uin-range-vs-human')).toBe(true);

    // 对比：没有人类反证的 3889 机器人仍可检出，但来源严格标为未知来源机器人而非第三方
    const rangeOnlyBot = classifyBotAccount({
      profile: { uid: 'u_bot_3889', uin: 3889001776n },
    });
    expect(rangeOnlyBot.isBot).toBe(true);
    expect(rangeOnlyBot.source).toBe('unknown-bot');
    expect(rangeOnlyBot.confidence).toBe('low');
  });

  it('显式处理跨群差异、跨群冲突与强证据来源冲突', () => {
    // 跨群同步差异（A 群 64022=310，B 群缺列）：记录差异但非冲突
    const crossGroupDiff = classifyBotAccount({
      profile: { uid: 'u_cg_diff', uin: 2854196310n },
      groupMembers: [
        { groupCode: 'g1', titleDisplay: 310, memberLevelNull: true },
        { groupCode: 'g2', titleDisplay: null, memberLevel: 0 },
      ],
    });
    expect(crossGroupDiff.isBot).toBe(true);
    expect(crossGroupDiff.source).toBe('official-other');
    expect(crossGroupDiff.crossGroup).toMatchObject({
      totalGroups: 2,
      officialBotGroups: ['g1'],
      missingTitleGroups: ['g2'],
      hasDifference: true,
      hasConflict: false,
    });
    expect(crossGroupDiff.conflicts).toHaveLength(0);

    // 跨群冲突（A 群 64022=310，B 群 64022=332 班主任且有真实群等级 15）
    const crossGroupConflict = classifyBotAccount({
      profile: { uid: 'u_cg_conflict', uin: 199887766n },
      groupMembers: [
        { groupCode: 'g1', titleDisplay: 310, memberLevelNull: true },
        { groupCode: 'g2', titleDisplay: 332, memberLevel: 15 },
      ],
    });
    expect(crossGroupConflict.isBot).toBe(true);
    expect(crossGroupConflict.crossGroup?.hasConflict).toBe(true);
    expect(crossGroupConflict.conflicts.some((c) => c.kind === 'cross-group-mismatch')).toBe(true);

    // 强强来源冲突（资料 21000.29101=1 第三方 vs 群内 64022=310 官方机器人）→ 降级为未知来源机器人并标明冲突
    const sourceMismatch = classifyBotAccount({
      profile: { uid: 'u_mismatch', uin: 3889009999n, botMarkPresent: true, rawBotType: 1 },
      groupMembers: [{ groupCode: 'g1', titleDisplay: 310, memberLevelNull: true }],
    });
    expect(sourceMismatch.isBot).toBe(true);
    expect(sourceMismatch.source).toBe('unknown-bot');
    expect(sourceMismatch.conflicts.some((c) => c.kind === 'source-mismatch')).toBe(true);

    // 强机器人标记 + 人类客户端发送记录 → 维持机器人，但保留 bot-vs-human-signal 冲突供核查
    const botWithHumanMsg = classifyBotAccount({
      profile: { uid: 'u_bridge', uin: 4010099999n, botMarkPresent: true, rawBotType: 1 },
      messages: [
        {
          msgKey: 'group:g1:1',
          fromAppId: 1001,
          fromInstId: 537404830,
          hasVerifiedHumanBuild: true,
        },
      ],
    });
    expect(botWithHumanMsg.isBot).toBe(true);
    expect(botWithHumanMsg.source).toBe('third-party');
    expect(botWithHumanMsg.conflicts.some((c) => c.kind === 'bot-vs-human-signal')).toBe(true);
  });

  it('离线评测矩阵：覆盖普通用户防误标、全类机器人防漏判与冲突降级（FPR=0%, FNR=0%）', () => {
    const dataset: Array<{
      id: string;
      expected: BotSourceKind;
      expectBot: boolean;
      input: BotAccountClassificationInput;
    }> = [
      // 普通用户（绝不能误标）
      {
        id: 'human-normal',
        expected: 'human',
        expectBot: false,
        input: { profile: { uid: 'h1', uin: 100012345n } },
      },
      {
        id: 'human-vip-64027-and-level9-and-null-64035',
        expected: 'human',
        expectBot: false,
        input: {
          profile: { uid: 'h2', uin: 2854196300n }, // 紧邻官方号段下界
          groupMembers: [
            {
              groupCode: 'g1',
              titleDisplay: 10315,
              mssVipType: 1,
              globalGroupLevel: 9,
              memberLevelNull: true,
            },
          ],
        },
      },
      {
        id: 'human-adjacent-upper-bounds',
        expected: 'human',
        expectBot: false,
        input: { profile: { uid: 'h3', uin: 3890000000n } },
      },
      {
        id: 'human-adjacent-xiaoq',
        expected: 'human',
        expectBot: false,
        input: { profile: { uid: 'h4', uin: 66600001n } },
      },
      {
        id: 'human-enterprise',
        expected: 'human',
        expectBot: false,
        input: { profile: { uid: 'h5', uin: 2852199999n, isEnterprise: true } },
      },
      {
        id: 'human-official-account-1016',
        expected: 'human',
        expectBot: false,
        input: {
          profile: { uid: 'h6', uin: 200000001n },
          messages: [{ fromAppId: 1016 }],
        },
      },
      {
        id: 'human-in-3889-pool-with-verified-client',
        expected: 'human',
        expectBot: false,
        input: {
          profile: { uid: 'h7', uin: 3889555555n },
          messages: [{ fromAppId: 1001, fromInstId: 537404830, hasVerifiedHumanBuild: true }],
        },
      },
      {
        id: 'human-in-401-pool-with-human-cluster-and-group-level',
        expected: 'human',
        expectBot: false,
        input: {
          profile: { uid: 'h8', uin: 4010888888n },
          groupMembers: [{ groupCode: 'g1', titleDisplay: 10315, memberLevel: 22 }],
          messages: [{ offlineCluster: 'ios-ipad' }],
        },
      },
      // 第三方机器人
      {
        id: 'bot-3p-profile',
        expected: 'third-party',
        expectBot: true,
        input: { profile: { uid: 'b1', uin: 4010057831n, botMarkPresent: true, rawBotType: 1 } },
      },
      {
        id: 'bot-3p-offline-msg',
        expected: 'third-party',
        expectBot: true,
        input: {
          profile: { uid: 'b2', uin: 3889012345n },
          messages: [
            {
              fromAppId: 3091,
              offlineBotExt: { present: true, rawBotType: 1, hasProtoVersion22: true },
            },
          ],
        },
      },
      // 小Q（固定号 / AI 助手会话 / 小Q 开场白）与通用 AI 智能体（29101=2）
      {
        id: 'bot-xiaoq-uin-and-profile',
        expected: 'xiaoq',
        expectBot: true,
        input: { profile: { uid: 'b3', uin: 66600000n, botMarkPresent: true, rawBotType: 2 } },
      },
      {
        id: 'bot-xiaoq-adelie-greeting',
        expected: 'xiaoq',
        expectBot: true,
        input: {
          profile: {
            uid: 'b3b',
            uin: 199999998n,
            botMarkPresent: true,
            rawBotType: 2,
            hasAdelieProfile: true,
            adelieHasGreeting: true,
          },
        },
      },
      {
        id: 'bot-xiaoq-group310-and-greeting',
        expected: 'xiaoq',
        expectBot: true,
        input: {
          profile: {
            uid: 'b3c',
            uin: 199999997n,
            hasAdelieProfile: true,
            adelieHasGreeting: true,
          },
          groupMembers: [{ groupCode: 'g1', titleDisplay: 310 }],
        },
      },
      {
        id: 'bot-ai-agent-3889-profile',
        expected: 'ai-agent',
        expectBot: true,
        input: {
          profile: {
            uid: 'b4a',
            uin: 3889199119n,
            botMarkPresent: true,
            rawBotType: 2,
            hasAdelieProfile: true,
            adelieHasGreeting: false,
          },
        },
      },
      {
        id: 'bot-ai-agent-msg-only',
        expected: 'ai-agent',
        expectBot: true,
        input: {
          profile: { uid: 'b4', uin: 199999999n },
          messages: [{ offlineBotExt: { present: true, rawBotType: 2 } }],
        },
      },
      {
        id: 'bot-xiaoq-ai-session',
        expected: 'xiaoq',
        expectBot: true,
        input: { profile: { uid: 'b5', isAiAssistantSession: true } },
      },
      // 其他官方机器人
      {
        id: 'bot-official-qguanjia',
        expected: 'official-other',
        expectBot: true,
        input: {
          profile: { uid: 'b6', uin: 2854196310n },
          groupMembers: [
            { groupCode: 'g1', titleDisplay: 310, mssVipType: 1, memberLevelNull: true },
          ],
        },
      },
      {
        id: 'bot-official-xiaobing-group310-only',
        expected: 'official-other',
        expectBot: true,
        input: {
          profile: { uid: 'b7', uin: 2854196306n },
          groupMembers: [{ groupCode: 'g1', titleDisplay: 310 }],
        },
      },
      {
        id: 'bot-official-310-without-uin-range',
        expected: 'official-other',
        expectBot: true,
        input: {
          profile: { uid: 'b8', uin: 190000888n },
          groupMembers: [{ groupCode: 'g1', titleDisplay: 310 }],
        },
      },
      // 未知来源机器人
      {
        id: 'bot-unknown-default-fill-profile',
        expected: 'unknown-bot',
        expectBot: true,
        input: { profile: { uid: 'b9', uin: 3889000001n, botMarkPresent: true } },
      },
      {
        id: 'bot-unknown-3091-only',
        expected: 'unknown-bot',
        expectBot: true,
        input: {
          profile: { uid: 'b10', uin: 180000111n },
          messages: [{ fromAppId: 3091 }],
        },
      },
      {
        id: 'bot-unknown-range-only',
        expected: 'unknown-bot',
        expectBot: true,
        input: { profile: { uid: 'b11', uin: 3889001776n } },
      },
      {
        id: 'bot-unknown-conflict-3p-vs-xiaoq',
        expected: 'unknown-bot',
        expectBot: true,
        input: {
          profile: { uid: 'b12', uin: 4010000001n, botMarkPresent: true, rawBotType: 1 },
          messages: [{ offlineBotExt: { present: true, rawBotType: 2 } }],
        },
      },
    ];

    let falsePositives = 0;
    let falseNegatives = 0;
    let exactSourceMatches = 0;

    for (const sample of dataset) {
      const result = classifyBotAccount(sample.input);
      if (!sample.expectBot && result.isBot) falsePositives += 1;
      if (sample.expectBot && !result.isBot) falseNegatives += 1;
      if (result.source === sample.expected) exactSourceMatches += 1;
      expect(result.isBot, sample.id).toBe(sample.expectBot);
      expect(result.source, sample.id).toBe(sample.expected);
    }

    expect(falsePositives).toBe(0);
    expect(falseNegatives).toBe(0);
    expect(exactSourceMatches).toBe(dataset.length);
  });
});

describe('机器人来源与排除依据', () => {
  it('只有号段、空标记、未识别类型或实时应用号时不下结论', () => {
    expect(isKnownBotUin('3889999999')).toBe(true);
    expect(isKnownBotUin('3890000000')).toBe(false);
    expect(isKnownBotUin('bad')).toBe(false);
    for (const profileType of [null, undefined, 0, 8]) {
      const result = groupBotDecision({ uin: 4010000123n, fromAppId: 3091, profileType });
      expect(result.source).toBeUndefined();
      expect(result.conflict).toBe(false);
      expect(result.evidence.length).toBeGreaterThan(0);
    }
    expect(groupBotDecision({ fromAppId: 1016 })).toEqual({
      source: undefined,
      conflict: false,
      evidence: [],
    });
  });

  it('当前群官方身份可细分小Q与 AI 智能体，不能当作第三方依据或跨群传播', () => {
    expect(groupBotDecision({ titleDisplay: 310 }).source).toBe('official-other');
    expect(groupBotDecision({ titleDisplay: 310, profileType: 2, messageType: 2 }).source).toBe(
      'ai-agent',
    );
    expect(
      groupBotDecision({ titleDisplay: 310, profileType: 2, messageType: 2, uin: 66600000n })
        .source,
    ).toBe('xiaoq');
    expect(groupBotDecision({ profileType: 2, uin: 3889199119n }).source).toBe('ai-agent');
    expect(groupBotDecision({ titleDisplay: 310, profileType: 1 })).toMatchObject({
      source: undefined,
      conflict: true,
    });
    expect(groupBotDecision({ profileType: 1, messageType: 2 })).toMatchObject({
      source: undefined,
      conflict: true,
    });
    expect(groupBotDecision({ profileType: 1, identityConflict: true }).source).toBeUndefined();
    expect(groupBotDecision({ messageType: 1 }).source).toBe('third-party');
    expect(groupBotDecision({ titleDisplay: 10315 }).source).toBeUndefined();
  });

  it('40801 相同证据只确认一次，重复标记有冲突时不采用最后一次，随机字节不命中', () => {
    const msg = (type: number) =>
      Buffer.from([0x8a, 0xf6, 0x13, 8, 0xd2, 0xc7, 0x19, 4, 0xe8, 0x9a, 0x0e, type]);
    expect(messageBotType(msg(1))).toBe(1);
    expect(messageBotType(Buffer.concat([msg(2), msg(2)]))).toBe(2);
    const conflict = Buffer.concat([msg(1), msg(2)]);
    expect(messageBotType(conflict)).toBe('conflict');
    expect(analyzeOfflineClientClusterFromBlob('group', conflict, 2, 1, 0)).toMatchObject({
      hint: null,
      diagnostic: { status: 'ambiguous' },
    });
    expect(
      messageBotType(
        Buffer.from([
          0x8a, 0xf6, 0x13, 12, 0xd2, 0xc7, 0x19, 8, 0xe8, 0x9a, 0x0e, 1, 0xe8, 0x9a, 0x0e, 2,
        ]),
      ),
    ).toBe('conflict');
    expect(messageBotType(msg(1).subarray(4))).toBeUndefined();
    expect(messageBotType(msg(1).subarray(0, 10))).toBeUndefined();
  });

  it('单源 createEmptyBotSourceCounts 与 resolveGroupBotPresentation 覆盖 310 与来源语义', () => {
    const a = createEmptyBotSourceCounts();
    const b = createEmptyBotSourceCounts();
    expect(a).toEqual({
      'third-party': 0,
      xiaoq: 0,
      'ai-agent': 0,
      'official-other': 0,
      'unknown-bot': 0,
    });
    a.xiaoq = 3;
    expect(b.xiaoq).toBe(0);

    expect(OFFICIAL_BOT_TITLE_DISPLAY).toBe(310);
    expect(isOfficialBotTitleDisplay(310)).toBe(true);
    expect(isOfficialBotTitleDisplay(10315)).toBe(false);
    expect(isOfficialBotTitleDisplay(null)).toBe(false);

    const xiaoq = resolveGroupBotPresentation({
      titleDisplay: OFFICIAL_BOT_TITLE_DISPLAY,
      profileType: 2,
      uin: 66600000n,
    });
    expect(xiaoq).toMatchObject({
      isOfficialBotTitle: true,
      isBot: true,
      source: 'xiaoq',
      conflict: false,
      badgeLabel: '小Q',
      shortLabel: '小Q',
      suppressGroupLevel: true,
      cacheKey: '310:2:xiaoq',
    });

    const conflict = resolveGroupBotPresentation({
      titleDisplay: OFFICIAL_BOT_TITLE_DISPLAY,
      profileType: 1,
    });
    expect(conflict).toMatchObject({
      isOfficialBotTitle: true,
      isBot: false,
      source: undefined,
      conflict: true,
      badgeLabel: '来源未确认',
      suppressGroupLevel: true,
      cacheKey: '310:1:unknown-bot',
    });

    const human = resolveGroupBotPresentation({ titleDisplay: 10315 });
    expect(human).toMatchObject({
      isOfficialBotTitle: false,
      isBot: false,
      source: undefined,
      conflict: false,
      suppressGroupLevel: false,
      cacheKey: '',
    });
  });
});
