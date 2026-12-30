import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { AccountSession } from '@weq/account';
import { classifyBotAccount, ProtoMsg } from '@weq/codec';
import { ProfileExtBody } from '@weq/codec/proto/profile/21000';
import { MsgDressBody } from '@weq/codec/proto/msg/40801';
import { GroupMemberDb, GroupMsgDb, ProfileInfoDb } from '@weq/db';
import { closeAllFixtureDbs, createSqliteStub, fixtureDb } from '@weq/testkit';
import { BotDetectionService } from '../src/account/bot_detection';
import { GroupInfoService } from '../src/account/group_info';
import { GapHistoryService, type GapFetchedMessage } from '../src/account/gap_history';
import { AnalysisReportsService, type SavedAnalysisRequest } from '../src/account/analysis_reports';

// 与夹具中的第 2 条消息对应。各用例只改影响副本匹配的字段。
const roaming: GapFetchedMessage = {
  kind: 'group',
  conv: '777',
  sourceFormat: 'protocol',
  msgId: '2',
  msgSeq: '2',
  sendTime: '101',
  senderUid: 'u_xiaoq',
  senderUin: '10002',
  elements: [],
};
const retained = { revokeUid: 'u_xiaoq', sameSender: true, recallTs: 120, retained: true } as const;
let root = '';
afterEach(() => {
  vi.restoreAllMocks();
  closeAllFixtureDbs();
  if (root) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  root = mkdtempSync(join(tmpdir(), 'weq-bot-filter-'));
  const dbPath = join(root, 'fixture.db');
  const sql = fixtureDb(dbPath);
  sql.exec(`
    CREATE TABLE group_msg_table (
      "40001" INTEGER PRIMARY KEY, "40002" INTEGER, "40003" INTEGER, "40011" INTEGER DEFAULT 2,
      "40012" INTEGER DEFAULT 1, "40013" INTEGER DEFAULT 0, "40020" TEXT, "40027" TEXT,
      "40033" INTEGER, "40050" INTEGER, "40062" BLOB, "40800" BLOB, "40801" BLOB
    );
    CREATE INDEX group_msg_by_seq ON group_msg_table("40027","40003");
    CREATE TABLE profile_info_v6 ("1000" TEXT, "1002" INTEGER, "21000" BLOB);
    CREATE TABLE group_member3 ("60001" INTEGER,"1000" TEXT,"1002" INTEGER,
      "20002" TEXT,"64003" TEXT,"64007" INTEGER,"64008" INTEGER,
      "64009" INTEGER,"64010" INTEGER,"64016" INTEGER,"64022" INTEGER);
  `);
  const profile = new ProtoMsg(ProfileExtBody);
  const msg = new ProtoMsg(MsgDressBody);
  const addProfile = sql.prepare('INSERT INTO profile_info_v6 VALUES (?,?,?)');
  const addMember = sql.prepare(
    'INSERT INTO group_member3 ("60001","1000","1002","64003","64022") VALUES (?,?,?,?,?)',
  );
  const addMessage = sql.prepare(
    'INSERT INTO group_msg_table ("40001","40003","40020","40027","40033","40050","40801") VALUES (?,?,?,?,?,?,?)',
  );
  const people: Array<
    [string, number, number | undefined, number | undefined, number | undefined]
  > = [
    // UID，号码，资料标记，群内身份，消息标记
    ['u_third', 10001, 1, undefined, 1],
    ['u_xiaoq', 10002, undefined, undefined, 2],
    ['u_official', 10003, undefined, 310, undefined],
    ['u_range', 4010000166, undefined, undefined, undefined],
    ['u_conflict', 10005, 1, 310, undefined],
    ['u_regular', 10006, undefined, undefined, undefined],
    ['u_self', 10007, 1, undefined, 1],
    ['u_partial', 10008, undefined, undefined, undefined],
    ['u_mismatch', 10009, 2, undefined, undefined],
  ];
  for (const [i, [uid, uin, botType, display, messageType]] of people.entries()) {
    addProfile.run(
      uid,
      uin,
      botType || uid === 'u_partial'
        ? profile.encode({ ext: { miscFlags: { botMark: botType ? { botType } : {} } } })
        : null,
    );
    addMember.run(777, uid, uin, uid, display ?? null);
    addMessage.run(
      i + 1,
      i + 1,
      uid,
      '777',
      uid === 'u_mismatch' ? 99999 : uin,
      100 + i,
      messageType ? msg.encode({ dress: { botInfo: { botType: messageType } } }) : null,
    );
  }
  addMessage.run(10, 10, 'u_official', '888', 10003, 109, null);
  addMember.run(888, 'u_official', 10003, 'u_official', 301);
  const nt = createSqliteStub();
  const session = {
    context: { uin: 10007 },
    selfUid: 'u_self',
    profileInfo: new ProfileInfoDb(nt, { dbPath }),
    groupMembers: new GroupMemberDb(nt, { dbPath }),
    groupMsgs: new GroupMsgDb(nt, { dbPath }),
    groupDetail: { getDetail: async () => null },
  } as unknown as AccountSession;
  const group = new GroupInfoService(session);
  const cached: GapFetchedMessage[] = [];
  group.setAnalysisCache({
    cachedForExport: async () => cached,
    cachedConversations: async () => [],
  });
  return { group, session, cached, sql, addMember, addMessage, addProfile, profile, msg };
}

it('默认不查机器人名册；启用后成员、消息、群内身份的证据可合并，未知和冲突仍保留', async () => {
  const { group, session } = fixture();
  const profiles = vi.spyOn(session.profileInfo, 'botCandidates');
  const original = await group.getGroupStatsReport(777n);
  expect(original.totals.totalMessages).toBe(9);
  expect(original.botFilter).toBeUndefined();
  expect(profiles).not.toHaveBeenCalled();
  const scope = { excludeBots: true };
  const report = await group.getGroupStatsReport(777n, scope);
  expect(profiles).toHaveBeenCalledTimes(1);
  expect(report.botFilter).toEqual({
    excluded: 3,
    duplicates: 0,
    conflicts: 2,
    candidates: 2,
    bySource: {
      'third-party': 1,
      xiaoq: 0,
      'ai-agent': 1,
      'official-other': 1,
      'unknown-bot': 0,
    },
    profileOnly: { excluded: 0, unknownJoinTime: 0 },
    unavailable: [],
  });
  expect(report.totals.totalMessages).toBe(6);
  expect(report.ranking.map((row) => row.uid).sort()).toEqual([
    'u_conflict',
    'u_mismatch',
    'u_partial',
    'u_range',
    'u_regular',
    'u_self',
  ]);
  expect(report.timeline.daily[0]?.count).toBe(6);
  vi.spyOn(session.groupMsgs, 'browse').mockRejectedValue(new Error('图谱和入群批次不应读取正文'));
  expect((await group.getGroupConversationGraph(777n, scope)).messageCount).toBe(6);
  expect((await group.getGroupJoinBatches(777n, scope)).groupMessageTotal).toBe(6);
});

it('群身份不能跨群；全历史时间轴与所选区间均过滤，排除数只计区间内', async () => {
  const { group } = fixture();
  const other = await group.getGroupStatsReport(888n, { excludeBots: true });
  expect(other.totals.totalMessages).toBe(1);
  expect(other.botFilter?.excluded).toBe(0);
  const report = await group.getGroupStatsReport(777n, {
    excludeBots: true,
    startTime: 102,
    endTime: 104,
  });
  expect(report.timeline.daily[0]?.count).toBe(6);
  expect(report.totals.totalMessages).toBe(2);
  expect(report.botFilter).toMatchObject({ excluded: 1, conflicts: 1, candidates: 1 });
  expect(
    (await group.getGroupStatsReport(777n, { excludeBots: true, messageIds: [] })).botFilter
      ?.excluded,
  ).toBe(0);
});

it('先合并漫游重复副本，另计主动排除；实时来源候选不单独触发过滤，精确选区接替不算重复', async () => {
  const { group, cached } = fixture();
  const duplicate: GapFetchedMessage = {
    ...roaming,
    senderUid: 'u_third',
    senderUin: '10001',
    sendTime: '100',
    msgId: '1',
    msgSeq: '1',
    deviceSource: { fromAppId: 3091 },
  };
  cached.push(duplicate, {
    ...duplicate,
    msgId: '11',
    msgSeq: '11',
    senderUid: 'u_regular',
    senderUin: '10006',
  });
  const all = await group.getGroupStatsReport(777n, { excludeBots: true });
  expect(all.totals.totalMessages).toBe(7);
  expect(all.botFilter).toMatchObject({ excluded: 3, duplicates: 1, candidates: 3 });
  const exact = await group.getGroupStatsReport(777n, {
    excludeBots: true,
    messageIds: ['roaming:protocol:1:1'],
  });
  expect(exact.totals.totalMessages).toBe(0);
  expect(exact.botFilter).toMatchObject({ excluded: 1, duplicates: 0 });
  const both = await group.getGroupStatsReport(777n, {
    excludeBots: true,
    messageIds: ['1', 'roaming:protocol:1:1'],
  });
  expect(both.botFilter).toMatchObject({ excluded: 1, duplicates: 1 });
});

type Scope = { messageIds?: string[]; startTime?: number; endTime?: number };
async function compareStages(group: GroupInfoService, groupCode: bigint, scope: Scope = {}) {
  const range = { ...scope, excludeBots: true };
  const report = await group.getGroupStatsReport(groupCode, { ...range, rankingLimit: 100 });
  const graph = await group.getGroupConversationGraph(groupCode, range);
  const batches = await group.getGroupJoinBatches(groupCode, range);
  const summary = report.botFilter!;
  expect(report.exclusionStats).toMatchObject({
    retainedMessages: report.totals.totalMessages,
    duplicateMessages: summary.duplicates,
    excludedBotMessages: summary.excluded,
    excludedBotBySource: { 'unknown-bot': 0, ...summary.bySource },
    scannedMessages: report.totals.totalMessages + summary.duplicates + summary.excluded,
  });
  expect(graph.botFilter).toEqual(report.botFilter);
  expect(batches.botFilter).toEqual(report.botFilter);
  const speakers = report.totals.totalMessages - (report.botFilter?.withoutSender ?? 0);
  expect(batches.groupMessageTotal).toBe(speakers);
  expect(graph.messageCount).toBe(speakers - (report.botFilter?.withoutTime ?? 0));
  return report;
}

it('固定号只细分已有标记，身份冲突或仅有号码的消息保留', async () => {
  const { group, addMessage, msg } = fixture();
  const mark = msg.encode({ dress: { botInfo: { botType: 2 } } });
  addMessage.run(20, 20, 'u_q', '999', 66600000, 110, mark);
  addMessage.run(21, 21, 'u_manager', '999', 2854196310, 111, mark);
  addMessage.run(22, 22, 'u_ai', '999', 4010000123, 112, mark);
  addMessage.run(23, 23, 'u_q', '999', 66600000, 113, null);
  const report = await compareStages(group, 999n);
  expect(report.botFilter).toMatchObject({
    excluded: 2,
    conflicts: 1,
    candidates: 1,
    bySource: { xiaoq: 1, 'ai-agent': 1 },
  });
  expect(report.totals.totalMessages).toBe(2);
});

it('当前群身份不早于本次入群，单条消息标记不扩散到同人其他时间或其他群', async () => {
  const { group, sql, addMessage, msg } = fixture();
  sql.exec(`UPDATE group_member3 SET "64007"=102 WHERE "60001"=777 AND "1000"='u_official'`);
  addMessage.run(11, 11, 'u_official', '777', 10003, 101, null);
  addMessage.run(
    12,
    12,
    'u_official',
    '777',
    10003,
    89,
    msg.encode({ dress: { botInfo: { botType: 2 } } }),
  );
  addMessage.run(13, 13, 'u_official', '888', 10003, 102, null);
  addMessage.run(14, 14, 'u_official', '777', 10003, 0, null);
  const report = await compareStages(group, 777n, { messageIds: ['3', '11', '12', '13', '14'] });
  expect(report.totals.totalMessages).toBe(2);
  expect(report.botFilter).toMatchObject({
    excluded: 2,
    beforeJoin: 2,
    withoutTime: 1,
    bySource: { 'official-other': 1, 'ai-agent': 1 },
  });
  // 同一人入群前、后分别有消息标记和本群身份。按来源统计两行，排除人数仍为一人。
  expect(report.exclusionStats?.excludedBotAccountCount).toBe(1);
  expect(report.exclusionStats?.excludedBotProvenance).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ senderKey: 'u_official', source: 'ai-agent', count: 1 }),
      expect.objectContaining({ senderKey: 'u_official', source: 'official-other', count: 1 }),
    ]),
  );
  const old = await compareStages(group, 777n, {
    startTime: 89,
    endTime: 101,
    messageIds: ['3', '11', '12'],
  });
  expect(old.totals.totalMessages).toBe(1);
  expect(old.botFilter).toMatchObject({
    excluded: 1,
    beforeJoin: 1,
    bySource: { 'official-other': 0, 'ai-agent': 1 },
  });
  expect((await compareStages(group, 888n)).botFilter?.excluded).toBe(0);
});

it.each([true, false])(
  '当前资料变更不得改写入群前的统计，三处结果保持一致（有群标记列 %s）',
  async (hasTitle) => {
    const { group, sql, addMember, addMessage, addProfile, profile, msg } = fixture();
    addMember.run(999, 'u_history', 30001, '本群', null);
    addMember.run(998, 'u_history', 30001, '其他群', null);
    sql.exec(`UPDATE group_member3 SET "64007"=1500 WHERE "60001"=999;
  UPDATE group_member3 SET "64007"=900 WHERE "60001"=998;`);
    if (!hasTitle) sql.exec('ALTER TABLE group_member3 DROP COLUMN "64022"');
    addProfile.run('u_history', 30001, null);
    const mark = profile.encode({ ext: { miscFlags: { botMark: { botType: 1 } } } });
    const change = sql.prepare('UPDATE profile_info_v6 SET "21000"=? WHERE "1000"=\'u_history\'');
    addMessage.run(20, 20, 'u_history', '999', 30001, 1100, null);
    addMessage.run(21, 21, 'u_history', '998', 30001, 1100, null);
    addMessage.run(22, 22, 'u_history', '999', 30001, 1500, null);
    addMessage.run(23, 23, 'u_history', '999', 30001, 0, null);
    expect((await compareStages(group, 999n)).totals.totalMessages).toBe(3);
    change.run(mark);
    const local = await compareStages(group, 999n);
    expect(local.totals.totalMessages).toBe(2);
    expect(local.botFilter).toMatchObject({
      excluded: 1,
      beforeJoin: 2,
      withoutTime: 1,
      unavailable: hasTitle ? [] : ['group'],
      profileOnly: { excluded: 1, unknownJoinTime: 0 },
    });
    expect((await compareStages(group, 998n)).totals.totalMessages).toBe(0);
    change.run(null);
    expect((await compareStages(group, 999n)).totals.totalMessages).toBe(3);
    change.run(mark);
    addMessage.run(
      24,
      24,
      'u_history',
      '999',
      30001,
      1200,
      msg.encode({ dress: { botInfo: { botType: 1 } } }),
    );
    addMessage.run(
      25,
      25,
      'u_history',
      '999',
      30001,
      1201,
      msg.encode({ dress: { botInfo: { botType: 2 } } }),
    );
    const direct = await compareStages(group, 999n, { messageIds: ['24', '25'] });
    expect(direct.botFilter).toMatchObject({
      excluded: 1,
      conflicts: 1,
      profileOnly: { excluded: 0, unknownJoinTime: 0 },
    });
    sql.exec('UPDATE group_member3 SET "64007"=NULL WHERE "60001"=998');
    expect((await compareStages(group, 998n)).botFilter?.profileOnly).toEqual({
      excluded: 1,
      unknownJoinTime: 1,
    });
  },
);

it('UID 复用时同时校验无标记资料、普通群成员和消息号码，缺失号码不能掩盖冲突', async () => {
  const { group, session, sql, addProfile, addMember } = fixture();
  addProfile.run('u_third', 90001, null);
  const context = await new BotDetectionService(session).filterContext();
  expect(context.botClassifications.has('u_third')).toBe(false);
  addMember.run(777, 'u_official', 90003, '另一位成员', 301);
  sql.exec(`UPDATE group_msg_table SET "40033"=0 WHERE "40001" IN (1,3,9);
    UPDATE group_member3 SET "1002"=90009 WHERE "1000"='u_mismatch'`);
  const report = await compareStages(group, 777n, { messageIds: ['1', '3', '9'] });
  expect(report.botFilter).toMatchObject({ excluded: 0, conflicts: 3 });
  expect(report.totals.totalMessages).toBe(3);
});

it('普通资料的号码也可否决群身份和单条标记，入群前不借用当前群的冲突', async () => {
  const { group, sql, addMessage, addProfile } = fixture();
  sql.exec(`UPDATE profile_info_v6 SET "1002"=99888 WHERE "1000" IN ('u_xiaoq', 'u_official');
    UPDATE group_member3 SET "64007"=102 WHERE "1000"='u_official' AND "60001"=777;`);
  addMessage.run(11, 11, 'u_official', '777', 10003, 101, null);
  const range = { messageIds: ['2', '3', '11'] };
  const report = await compareStages(group, 777n, range);
  expect(report.botFilter).toMatchObject({ conflicts: 2, excluded: 0, beforeJoin: 1 });
  expect(report.totals.totalMessages).toBe(3);
  // 同 UID 多份普通资料、一端没有号码，也不能任选一个号码完成排除。
  addProfile.run('u_xiaoq', 10002, null);
  sql.exec(`UPDATE group_msg_table SET "40033"=0 WHERE "40001" IN (2,3);
    DELETE FROM group_member3 WHERE "1000"='u_xiaoq';`);
  expect((await compareStages(group, 777n, range)).botFilter).toMatchObject({
    conflicts: 2,
    excluded: 0,
    beforeJoin: 1,
  });
});

it('缺少资料标记列仍按页查号码，重复发送者和无资料者跨页只查一次', async () => {
  const { group, sql, session, addMessage, msg } = fixture();
  sql.exec(`ALTER TABLE profile_info_v6 DROP COLUMN "21000";
    UPDATE profile_info_v6 SET "1002"=90002 WHERE "1000"='u_xiaoq';
    DELETE FROM group_member3 WHERE "1000"='u_xiaoq';`);
  const mark = msg.encode({ dress: { botInfo: { botType: 2 } } });
  const profileIds = vi.spyOn(session.profileInfo, 'botProfileIdentities');
  sql.exec('BEGIN');
  for (let i = 0; i < 1002; i++)
    addMessage.run(100 + i, 100 + i, i % 2 ? 'u_xiaoq' : 'u_unknown', '999', 10002, 200 + i, mark);
  sql.exec('COMMIT');
  const report = await compareStages(group, 999n);
  expect(report.botFilter).toMatchObject({
    unavailable: ['profile'],
    excluded: 501,
    conflicts: 501,
  });
  expect(report.totals.totalMessages).toBe(501);
  expect(profileIds).toHaveBeenCalledTimes(3);
  for (const [ids] of profileIds.mock.calls) expect(ids).toEqual(['u_unknown', 'u_xiaoq']);
});

it.each([true, false])('旧库缺少资料和成员标记列，单条消息依据可用 %s', async (hasMessage) => {
  const { group, sql } = fixture();
  sql.exec(`ALTER TABLE profile_info_v6 DROP COLUMN "21000";
   ALTER TABLE group_member3 DROP COLUMN "64022";`);
  if (!hasMessage) sql.exec('ALTER TABLE group_msg_table DROP COLUMN "40801"');
  const report = await compareStages(group, 777n);
  expect(report.totals.totalMessages).toBe(hasMessage ? 7 : 9);
  expect(report.botFilter).toMatchObject({
    excluded: hasMessage ? 2 : 0,
    unavailable: hasMessage ? ['profile', 'group'] : ['profile', 'group', 'message'],
  });
});

it('副本查找按消息号与群序号取并集，同一条只解码一次，不借用其他群的同序号标记', async () => {
  const { session, addMessage, msg } = fixture();
  addMessage.run(
    11,
    6,
    'u_regular',
    '888',
    10006,
    105,
    msg.encode({ dress: { botInfo: { botType: 1 } } }),
  );
  const matches = await session.groupMsgs.listBotAnalysisMatches(
    '777',
    [2n, 6n],
    [1n, 2n, 10n, 11n],
  );
  expect(matches.map((row) => [row.msgId, row.messageBotType]).sort()).toEqual([
    [1n, 1],
    [2n, 2],
    [6n, undefined],
  ]);
});

it('真实漫游缓存和本地消息仅 ID 碰撞时不串人，选区与完整群聊均保留普通消息', async () => {
  const { group, session } = fixture();
  const history = new GapHistoryService(
    createSqliteStub(),
    session,
    () => {
      throw new Error('禁止请求网络');
    },
    join(root, 'roam.db'),
  );
  group.setAnalysisCache(history);
  await history.retainForBatch([
    {
      ...roaming,
      msgSeq: '21',
      msgRandom: '2',
      sendTime: '120',
      senderUid: 'u_regular',
      senderUin: '10006',
      deviceSource: { fromAppId: 3091 },
    },
  ]);
  const selected = { messageIds: ['roaming:protocol:21:2'] };
  const report = await compareStages(group, 777n, selected);
  expect(report.ranking.map((item) => item.uid)).toEqual(['u_regular']);
  expect(report.botFilter).toMatchObject({ candidates: 1, excluded: 0, duplicates: 0 });
  expect((await group.getGroupStatsReport(777n, selected)).ranking[0]?.uid).toBe('u_regular');
  const all = await compareStages(group, 777n);
  expect(all.totals.totalMessages).toBe(7);
  expect(all.botFilter).toMatchObject({ candidates: 3, excluded: 3, duplicates: 0 });
});

it('同群序号、同 ID 仍复核发送者与随机数，防撤回不能覆盖另一人的本地记录', async () => {
  const { group, sql, cached } = fixture();
  sql.exec(`UPDATE group_msg_table SET "40002"=-1 WHERE "40001"=2`);
  const copy = { ...roaming, senderUid: 'u_regular', senderUin: '10006' };
  for (const row of [
    copy,
    {
      ...copy,
      recall: { revokeUid: 'u_regular', sameSender: true, recallTs: 125, retained: true as const },
    },
    { ...roaming, msgRandom: '888' },
  ]) {
    cached[0] = row;
    const report = await compareStages(group, 777n, { messageIds: ['2', 'roaming:protocol:2:2'] });
    expect(report.totals.totalMessages).toBe(1);
    expect(report.botFilter).toMatchObject({ excluded: 1, duplicates: 0 });
    expect(report.ranking[0]?.uid).toBe(row.senderUid);
  }
  for (const id of ['2', '4294967295']) {
    cached[0] = { ...roaming, msgId: id, msgRandom: '4294967295' };
    const duplicate = await compareStages(group, 777n, {
      messageIds: ['2', `roaming:protocol:2:${id}`],
    });
    expect(duplicate.botFilter).toMatchObject({ excluded: 1, duplicates: 1 });
    expect(duplicate.totals.totalMessages).toBe(0);
  }
});

it('旧缓存只有序号时按作者定位，同人同序号歧义不能沿用任意一条标记', async () => {
  const { group, cached, addMessage } = fixture();
  cached.push({
    ...roaming,
    sourceFormat: undefined,
    msgId: '99',
    sendTime: '102',
    senderUid: 'u_regular',
    senderUin: '10006',
  });
  const scope = { messageIds: ['roaming:2:99'] };
  const unrelated = await compareStages(group, 777n, scope);
  expect(unrelated.ranking[0]?.uid).toBe('u_regular');
  addMessage.run(11, 2, 'u_regular', '777', 10006, 105, null);
  const matched = await compareStages(group, 777n, scope);
  expect(matched.totals.firstMessageTime).toBe(105);
  addMessage.run(12, 2, 'u_regular', '777', 10006, 106, null);
  const ambiguous = await compareStages(group, 777n, scope);
  expect(ambiguous.totals.firstMessageTime).toBe(102);
  expect(ambiguous.botFilter).toMatchObject({ excluded: 0, duplicates: 0 });
});

it('同人同序号随机数也相同时，缓存与防撤回只接替明确对应的记录', async () => {
  const { group, cached, sql, addMessage } = fixture();
  addMessage.run(12, 2, 'u_xiaoq', '777', 10002, 105, null);
  sql.exec(`UPDATE group_msg_table SET "40002"=50 WHERE "40001" IN (2,12)`);
  const copy = { ...roaming, msgId: '12', msgRandom: '50', sendTime: '106' };
  for (const id of ['12', '999']) {
    cached[0] = { ...copy, msgId: id };
    const one = await compareStages(group, 777n, { messageIds: [`roaming:protocol:2:${id}`] });
    expect(one.botFilter).toMatchObject({ excluded: 0, duplicates: 0 });
    expect(one.totals.firstMessageTime).toBe(id === '12' ? 105 : 106);
  }
  cached[0] = {
    ...copy,
    recall: retained,
  };
  const both = await compareStages(group, 777n, {
    messageIds: ['2', '12', 'roaming:protocol:2:12'],
  });
  expect(both.botFilter).toMatchObject({ excluded: 1, duplicates: 1 });
  expect(both.totals.totalMessages).toBe(1);
});

it('本地号码缺失时，同消息多份缓存的号码冲突不能被最后一份覆盖', async () => {
  const { group, cached, sql } = fixture();
  sql.exec(`UPDATE group_msg_table SET "40002"=42,"40033"=0 WHERE "40001"=2;
    DELETE FROM group_member3 WHERE "1000"='u_xiaoq';
    DELETE FROM profile_info_v6 WHERE "1000"='u_xiaoq';`);
  for (const uin of ['10002', '90002'])
    cached.push({ ...roaming, msgId: uin, msgRandom: '42', senderUin: uin });
  for (let i = 0; i < 2; i++) {
    cached.reverse();
    const exact = await compareStages(group, 777n, { messageIds: ['2'] });
    expect(exact.botFilter).toMatchObject({ excluded: 0, conflicts: 1, duplicates: 0 });
    expect(exact.totals.totalMessages).toBe(1);
  }
});

it('撤回原文替换本地行时沿用同一消息的离线标记，单选任一副本都只处理一次', async () => {
  const { group, cached } = fixture();
  const copy = { ...roaming, recall: retained };
  cached.push(copy);
  for (const ids of [['2'], ['roaming:protocol:2:2'], ['2', 'roaming:protocol:2:2']]) {
    const report = await compareStages(group, 777n, { messageIds: ids });
    expect(report.botFilter).toMatchObject({
      excluded: 1,
      duplicates: ids.length - 1,
      bySource: { 'ai-agent': 1 },
    });
    expect(report.totals.totalMessages).toBe(0);
  }
  cached[0] = { ...copy, senderUin: '99999' };
  const mismatch = await compareStages(group, 777n, { messageIds: ['2'] });
  expect(mismatch.botFilter).toMatchObject({ conflicts: 1, excluded: 0, duplicates: 0 });
  expect(mismatch.totals.totalMessages).toBe(1);
});

it('本地同时命中不同人的缓存 ID 和自己的撤回原文时，只将标记传给原文', async () => {
  const { group, cached, sql } = fixture();
  sql.exec(`UPDATE group_msg_table SET "40002"=50 WHERE "40001"=2`);
  const original = { ...roaming, msgId: '222', msgRandom: '50', recall: retained };
  cached.push(original, {
    ...original,
    msgId: '2',
    senderUid: 'u_regular',
    senderUin: '10006',
    msgRandom: '90',
    recall: undefined,
  });
  for (const id of ['2', 'roaming:protocol:2:222']) {
    const selected = await compareStages(group, 777n, { messageIds: [id] });
    expect(selected.botFilter).toMatchObject({ excluded: 1, duplicates: 0 });
    expect(selected.totals.totalMessages).toBe(0);
  }
  const both = await compareStages(group, 777n, {
    messageIds: ['2', 'roaming:protocol:2:222', 'roaming:protocol:2:2'],
  });
  expect(both.botFilter).toMatchObject({ excluded: 1, duplicates: 1 });
  expect(both.ranking.map((item) => item.uid)).toEqual(['u_regular']);
});

it('同步后副本提供的弱线索可解释，两端时间不在同一区间时不虚增重复数', async () => {
  const { group, cached } = fixture();
  const copy = {
    ...roaming,
    senderUid: 'u_regular',
    senderUin: '10006',
    sendTime: '99',
    msgId: '6',
    msgSeq: '6',
    deviceSource: { fromAppId: 3091 },
  };
  cached.push(copy);
  const combined = await compareStages(group, 777n, { messageIds: ['6', 'roaming:protocol:6:6'] });
  expect(combined.botFilter).toMatchObject({ duplicates: 1, candidates: 1, excluded: 0 });
  expect(combined.totals.totalMessages).toBe(1);
  const early = await compareStages(group, 777n, { startTime: 99, endTime: 99 });
  expect(early.botFilter?.duplicates).toBe(0);
  expect(early.totals.totalMessages).toBe(0);
  const current = await compareStages(group, 777n, { startTime: 105, endTime: 105 });
  expect(current.botFilter).toMatchObject({
    duplicates: 0,
    candidates: 1,
  });
  expect(current.totals.totalMessages).toBe(1);
});

it('占位行不冒充群成员；缺失时间的普通消息与本人消息只记入支持它们的统计', async () => {
  const { group, addMessage } = fixture();
  addMessage.run(11, 11, '777', '777', 0, 105, null);
  addMessage.run(12, 12, 'u_regular', '777', 10006, 0, null);
  addMessage.run(13, 13, 'u_self', '777', 10007, 0, null);
  addMessage.run(14, 14, 'u_regular', '777', 10006, 9007199254740993n, null);
  const report = await compareStages(group, 777n, { messageIds: ['11', '12', '13', '14'] });
  expect(report.botFilter).toMatchObject({ excluded: 0, withoutSender: 1, withoutTime: 3 });
  expect(report.totals.totalMessages).toBe(4);
});

const request: SavedAnalysisRequest = {
  id: 'group-bots-777',
  kind: 'group',
  groupCode: '777',
  name: '离线测试群',
  period: '全部',
  scope: { expectedAccountUin: '10007', expectedAccountConfigId: 'fixture', excludeBots: true },
};
function reports(
  group: GroupInfoService,
  beforeStage?: (stage: string, signal: AbortSignal) => Promise<void>,
) {
  return new AnalysisReportsService(
    join(root, 'saved'),
    async ({ groupCode, scope }, stage, signal) => {
      await beforeStage?.(stage, signal);
      const code = BigInt(groupCode!);
      if (stage === 'graph') return group.getGroupConversationGraph(code, scope);
      if (stage === 'batches') return group.getGroupJoinBatches(code, scope);
      return group.getGroupStatsReport(code, scope);
    },
    new URL('../src/account/analysis_reports_worker.mjs', import.meta.url),
  );
}

it('保存报告 Worker 经真实 SQLite 重开、修改范围及回看历史版本后，筛选和三个阶段保持隔离', async () => {
  const { group } = fixture();
  let store = reports(group);
  try {
    await store.create(request);
    await store.resume(request.id);
    await vi.waitFor(async () => expect((await store.get(request.id)).status).toBe('completed'));
    await expect(
      store.create({ ...request, scope: { ...request.scope, excludeBots: false } }),
    ).rejects.toThrow('报告身份');
    await expect(
      store.create({ ...request, id: 'member', kind: 'member', memberUid: 'u_regular' }),
    ).rejects.toThrow('仅群聊分析');
    await store.dispose();
    store = reports(group);
    const original = await store.get(request.id);
    const summary = { excluded: 3, conflicts: 2, candidates: 2, duplicates: 0 };
    expect(original).toMatchObject({
      request: { scope: { excludeBots: true }, period: '全部本地历史 · 排除已确认的机器人消息' },
      results: {
        report: { totals: { totalMessages: 6 }, botFilter: summary },
        batches: { groupMessageTotal: 6, botFilter: summary },
        graph: { messageCount: 6, botFilter: summary },
      },
    });
    await store.revise(request.id, { startTime: 102, endTime: 104 });
    await vi.waitFor(async () => expect((await store.get(request.id)).resultRevision).toBe(2));
    expect((await store.version(request.id, 1))?.results).toEqual(original.results);
    expect(await store.version(request.id, 2)).toMatchObject({
      request: { scope: { excludeBots: true, startTime: 102, endTime: 104 } },
      results: {
        report: { totals: { totalMessages: 2 }, botFilter: { excluded: 1 } },
        batches: { groupMessageTotal: 2 },
        graph: { messageCount: 2 },
      },
    });
    const all = { ...request, id: 'all', scope: { ...request.scope, excludeBots: false } };
    await store.create(all);
    await store.resume(all.id);
    await vi.waitFor(async () => expect((await store.get(all.id)).status).toBe('completed'));
    const savedAll = await store.get(all.id);
    expect(savedAll.request.period).toBe('全部本地历史');
    expect(savedAll.results.report).toMatchObject({ totals: { totalMessages: 9 } });
    expect(savedAll.results.report).not.toHaveProperty('botFilter');
  } finally {
    await store.dispose();
  }
});

it('暂停后群名册改变时，旧阶段不能和新筛选统计拼成一份报告；继续能完整重算', async () => {
  const { group, sql } = fixture();
  const pending = Promise.withResolvers<void>();
  const store = reports(group, async (stage, signal) => {
    if (stage !== 'batches') return;
    pending.resolve();
    await new Promise<void>((resolve) =>
      signal.addEventListener('abort', () => resolve(), { once: true }),
    );
    signal.throwIfAborted();
  });
  try {
    await store.create(request);
    await store.resume(request.id);
    await pending.promise;
    await store.pause(request.id);
    expect(await store.get(request.id)).toMatchObject({ status: 'paused', completed: ['report'] });
  } finally {
    await store.dispose();
  }
  sql.exec(`UPDATE group_member3 SET "64022"=301 WHERE "60001"=777 AND "1000"='u_official'`);
  const resumed = reports(group);
  try {
    await resumed.resume(request.id);
    await vi.waitFor(async () => expect((await resumed.get(request.id)).status).toBe('failed'));
    expect(await resumed.get(request.id)).toMatchObject({
      completed: [],
      pending: {},
      results: {},
      error: expect.stringContaining('筛选依据'),
    });
    await resumed.resume(request.id);
    await vi.waitFor(async () => expect((await resumed.get(request.id)).status).toBe('completed'));
    expect((await resumed.get(request.id)).results).toMatchObject({
      report: { totals: { totalMessages: 7 }, botFilter: { excluded: 2 } },
      graph: { messageCount: 7 },
      batches: { groupMessageTotal: 7 },
    });
  } finally {
    await resumed.dispose();
  }
});

it('按来源排除明确机器人不扩大到其他类别，未知来源必须单独选择，三处均尊重已核实的普通用户', async () => {
  const { group, sql } = fixture();
  const unknown = classifyBotAccount({ profile: { botMarkPresent: true } });
  expect(unknown.source).toBe('unknown-bot');
  const directory = vi.fn(async () => ({
    botClassifications: new Map([
      ...['u_partial', 'u_conflict', 'u_mismatch', 'u_self', 'u_range'].map(
        (uid) => [uid, unknown] as const,
      ),
      [
        'u_regular',
        classifyBotAccount({ profile: { botMarkPresent: true, rawBotType: 1 } }),
      ] as const,
    ]),
    clearedHumanUids: new Set(['u_range']),
    botDirectoryAuthoritative: true,
  }));
  group.setBotFilterContextProvider(directory);
  const selected = await group.getGroupStatsReport(777n, { excludeBotSources: ['third-party'] });
  expect(selected.botFilter).toMatchObject({
    excluded: 2,
    bySource: { 'third-party': 2, xiaoq: 0, 'official-other': 0 },
  });
  expect(directory).toHaveBeenCalledOnce();
  directory.mockClear();
  const strict = await group.getGroupStatsReport(777n, {
    excludeBots: true,
    excludeBotSources: ['unknown-bot'],
  });
  expect(strict.totals.totalMessages).toBe(6);
  expect(strict.botFilter).toMatchObject({ excluded: 3, conflicts: 2, candidates: 2 });
  expect(directory).not.toHaveBeenCalled();
  const range = { excludeBotSources: ['unknown-bot'] as const };
  const explicit = await group.getGroupStatsReport(777n, range);
  expect(explicit.botFilter).toMatchObject({
    excluded: 1,
    conflicts: 2,
    candidates: 1,
    bySource: { 'unknown-bot': 1 },
  });
  expect(explicit.exclusionStats).toMatchObject({
    excludedBotMessages: 1,
    retainedMessages: 8,
    excludedBotBySource: { 'unknown-bot': 1 },
  });
  expect(explicit.ranking.map((row) => row.uid)).not.toContain('u_partial');
  expect(explicit.ranking.map((row) => row.uid)).toEqual(
    expect.arrayContaining(['u_range', 'u_self', 'u_mismatch', 'u_conflict']),
  );
  expect((await group.getGroupConversationGraph(777n, range)).botFilter).toEqual(
    explicit.botFilter,
  );
  expect((await group.getGroupJoinBatches(777n, range)).botFilter).toEqual(explicit.botFilter);
  sql.exec(`UPDATE group_member3 SET "64007"=109 WHERE "1000"='u_partial'`);
  expect((await group.getGroupStatsReport(777n, range)).botFilter?.excluded).toBe(0);
});

it('选择其他来源时，缺发送时间的本条确证仍保留并解释关系图的差额', async () => {
  const { group, sql } = fixture();
  sql.exec('UPDATE group_msg_table SET "40050"=0 WHERE "40001"=2');
  const range = { excludeBotSources: ['third-party'] as const, messageIds: ['2'] };
  const report = await group.getGroupStatsReport(777n, range);
  const graph = await group.getGroupConversationGraph(777n, range);
  expect(report.totals.totalMessages).toBe(1);
  expect(graph.messageCount).toBe(0);
  expect(report.botFilter).toMatchObject({ excluded: 0, withoutTime: 1 });
  expect(graph.botFilter).toEqual(report.botFilter);
});
