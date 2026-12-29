import type { AccountSession } from '@weq/account';
import {
  BOT_SOURCE_META,
  describeGroupBotDecision,
  groupBotDecision,
  type BotSourceClassification,
  type SpecificBotSourceKind,
  type MessageBotType,
} from '@weq/codec';
import { resolveMessageBotClassification, type MessageFilterContext } from './message_filter';
import { databaseRequestSignal, isSenderUid } from '@weq/db';
import { analyticsDayParts, type AnalyticsRange } from '../common/analytics_time';

/** 保存的是消息数量和证据渠道，不把成员名册或原始资料带入分析结果。 */
export interface GroupBotSummary {
  excluded: number;
  duplicates: number;
  conflicts: number;
  candidates: number;
  bySource: Record<SpecificBotSourceKind, number> & { 'unknown-bot'?: number };
  unavailable: Array<'profile' | 'group' | 'message'>;
  /** 新报告区分仅靠当时读取的资料排除的消息，其中可能无法确认本次入群时间。 */
  profileOnly?: { excluded: number; unknownJoinTime: number };
  /** 早于本次入群或缺少发送时间，且无其他确证，不能以当前资料或群身份排除。 */
  beforeJoin?: number;
  withoutSender?: number;
  withoutTime?: number;
}

interface SenderRow {
  senderUid: string;
  senderUin: bigint;
  sendTime: bigint;
  messageBotType?: MessageBotType;
  fromAppId?: number;
  copyUin?: bigint;
  copyConflict?: boolean;
}

/** 每次分析只读取当前数据源的资料和当前群的 310 标记，不按发送者逐条查库。 */
export async function groupBotFilter(
  session: AccountSession,
  groupCode: bigint,
  range: AnalyticsRange,
  directory?: MessageFilterContext,
) {
  const selectedSources =
    !range.excludeBots && range.excludeBotSources?.length
      ? new Set(range.excludeBotSources)
      : undefined;
  const signal = databaseRequestSignal();
  signal?.throwIfAborted();
  const [candidates, membership, hasMessages] = await Promise.all([
    session.profileInfo?.botCandidates?.({ requireMarkerColumn: true }).catch(() => undefined),
    session.groupMembers?.botMembershipsInGroup?.(groupCode).catch(() => undefined),
    session.groupMsgs?.hasBotMessageEvidence?.(),
  ]);
  signal?.throwIfAborted();
  function selectedBot(row: SenderRow) {
    if (
      !directory ||
      directory.clearedHumanUids?.has(row.senderUid) ||
      (row.senderUin > 0n && directory.clearedHumanUids?.has(`uin:${row.senderUin}`))
    )
      return;
    const bot = resolveMessageBotClassification(
      { senderUid: row.senderUid, senderUin: row.senderUin, elements: [] },
      directory,
    );
    // 类型缺失属于未知来源，来源或身份冲突则保留。
    if (
      !bot?.isBot ||
      bot.source === 'human' ||
      bot.conflicts.some((item) => item.kind !== 'default-fill-ambiguous')
    )
      return;
    return { source: bot.source, summary: bot.summary };
  }
  const profiles = candidates && new Map(candidates.map((p) => [p.uid, p]));
  const members = membership?.members;
  const profileOnly = { excluded: 0, unknownJoinTime: 0 };
  const summary: GroupBotSummary = {
    excluded: 0,
    duplicates: 0,
    conflicts: 0,
    candidates: 0,
    bySource: { 'third-party': 0, xiaoq: 0, 'ai-agent': 0, 'official-other': 0 },
    profileOnly,
    unavailable: [],
  };
  if (!profiles) summary.unavailable.push('profile');
  if (!membership?.hasTitle) summary.unavailable.push('group');
  if (hasMessages === false) summary.unavailable.push('message');
  const selfUid = session.selfUid;
  const selfUin = String(session.context.uin ?? '');
  const start = range.startTime;
  const end = range.endTime;
  // 主报告会同步构建全历史时间轴。轨道也过滤，但排除数只记所选区间。
  const counted = (time: bigint) =>
    (start === undefined && end === undefined) ||
    (time > 0n && (start === undefined || time >= start) && (end === undefined || time <= end));

  // 有标记的资料已包含该 UID 的全量号码。仅按页补查其余确有排除依据的发送者，
  // 包括已退群的人和被防撤回原文接替的本地消息。查不到号码的 UID 也只查一次。
  const identities = new Map<string, { uin: bigint; identityConflict: boolean } | undefined>();
  let unavailable = false;
  async function prepare(rows: readonly (SenderRow | { message: SenderRow })[]) {
    if (unavailable || !session.profileInfo?.botProfileIdentities) return;
    const missing = new Set<string>();
    for (const item of rows) {
      const row = 'message' in item ? item.message : item;
      const uid = row.senderUid;
      if (profiles?.has(uid) || identities.has(uid) || uid === selfUid || !isSenderUid(uid))
        continue;
      if (
        row.messageBotType !== undefined ||
        members?.get(uid)?.official ||
        (directory && selectedBot(row))
      )
        missing.add(uid);
    }
    if (!missing.size) return;
    try {
      const found = await session.profileInfo.botProfileIdentities([...missing]);
      for (const uid of missing) identities.set(uid, found.get(uid));
    } catch {
      signal?.throwIfAborted();
      unavailable = true;
      if (!summary.unavailable.includes('profile')) summary.unavailable.push('profile');
    }
  }

  function retained(time: bigint, missingTime: boolean) {
    if (missingTime && counted(time)) summary.withoutTime = (summary.withoutTime ?? 0) + 1;
    return null;
  }

  function classify(
    row: SenderRow,
  ): Pick<BotSourceClassification, 'source' | 'label' | 'summary' | 'conflicts'> | null {
    if (!isSenderUid(row.senderUid)) {
      if (counted(row.sendTime)) summary.withoutSender = (summary.withoutSender ?? 0) + 1;
      return null;
    }
    // 正常协议时间为 uint32 秒。异常大整数沿用关系图的日期校验，不给每条消息重复建 Date。
    const missingTime =
      row.sendTime <= 0n ||
      (row.sendTime > 0xffffffffn && !analyticsDayParts(Number(row.sendTime)));
    if (row.senderUid === selfUid || (row.senderUin > 0n && String(row.senderUin) === selfUin))
      return retained(row.sendTime, missingTime);
    const profile = profiles?.get(row.senderUid);
    const current = members?.get(row.senderUid);
    const outsideMembership =
      missingTime || Boolean(current && current.joinedAt > 1n && row.sendTime < current.joinedAt);
    const member = outsideMembership ? undefined : current;
    const choice = directory && !outsideMembership ? selectedBot(row) : undefined;
    const profileType = profile?.botMarkPresent ? (profile.rawBotType ?? null) : undefined;
    const markedProfile = profileType === 1 || profileType === 2;
    const checkIdentity = Boolean(member?.official || row.messageBotType !== undefined || choice);
    const identity = checkIdentity ? identities.get(row.senderUid) : undefined;
    const profileUin = profile?.uin ?? identity?.uin ?? 0n;
    const memberUin = member?.uin ?? 0n;
    const uin = row.senderUin || row.copyUin || profileUin || memberUin;
    const result = groupBotDecision({
      // 旧消息仍核对身份及来源冲突。没有本条标记时，当前资料不能单独证明历史身份。
      profileType:
        outsideMembership && row.messageBotType === undefined && markedProfile
          ? undefined
          : profileType,
      messageType: row.messageBotType,
      titleDisplay: member?.official ? 310 : undefined,
      fromAppId: row.fromAppId,
      uin,
      identityConflict:
        (Boolean(profile) || checkIdentity) &&
        (profile?.identityConflict ||
          identity?.identityConflict ||
          row.copyConflict ||
          member?.identityConflict ||
          (row.copyUin !== undefined && row.copyUin > 0n && uin !== row.copyUin) ||
          (profileUin > 0n && uin !== profileUin) ||
          (memberUin > 0n && uin !== memberUin)),
    });
    const source = result.conflict ? undefined : (result.source ?? choice?.source);
    if (source && selectedSources && !selectedSources.has(source))
      return retained(row.sendTime, missingTime);
    if (counted(row.sendTime)) {
      if (result.conflict) summary.conflicts++;
      else if (source !== undefined) {
        summary.excluded++;
        summary.bySource[source] = (summary.bySource[source] ?? 0) + 1;
        if (markedProfile && !member?.official && row.messageBotType === undefined) {
          profileOnly.excluded++;
          if (!member || member.joinedAt <= 1n) profileOnly.unknownJoinTime++;
        }
      } else if (outsideMembership && (markedProfile || current?.official))
        summary.beforeJoin = (summary.beforeJoin ?? 0) + 1;
      else if (result.evidence.length) summary.candidates++;
    }
    if (!source) return retained(row.sendTime, missingTime);
    return {
      source,
      label: BOT_SOURCE_META[source].label,
      summary: !result.source && choice ? choice.summary : describeGroupBotDecision(result),
      conflicts: [],
    };
  }
  return {
    summary,
    prepare,
    classify,
    counted,
    duplicate(time: bigint, counterpart?: bigint) {
      if (!counted(time) || (counterpart !== undefined && !counted(counterpart))) return false;
      summary.duplicates++;
      return true;
    },
  };
}

export type GroupBotFilter = Awaited<ReturnType<typeof groupBotFilter>>;
