/**
 * 群成员入群与邀请关系（双向离线溯源）。
 *
 * 严格依据本地客观记录交叉核对，不做主观推断：
 * - `grayTipXml`：仅将明确出现邀请语义（如「A 邀请 B 加入了群聊」「你邀请 B 加入了群聊」
 *   「A 邀请你加入了群聊」「B 通过扫描 A 分享的二维码加入群聊」）的前驱主体归为邀请人；
 *   审批语义（「同意」「审核通过」）归为审批人，绝不混为邀请人。
 * - `grayTipGroup`（`KMEMBERADD`）：`user2Uid` 为群管审核/操作人（审批人），绝不当作邀请人。
 * - `group_notify_list` / `doubt_group_notify_list`：已同意申请的 `operatorUser` 为审批人。
 * - `joins.json`（实时入群推送）：`method === 'invite'` 的 `operatorUid` 为邀请人，
 *   `method === 'approve'` 的 `operatorUid` 为审批人。
 * - 同一次入群只合并相容的多源线索。独立灰条、短时间重进和同秒冲突分别核对。
 * - 缺少本地灰条/通知/实时记录时保留未知，不伪造邀请人或入群方式。
 */

import { TipGroupElementType, type Element } from '@weq/codec';
import type { GroupNotify } from '@weq/db';
import type { AccountSession } from '@weq/account';
import { databaseRequestSignal } from '@weq/db';
import {
  INVITATION_UID_RE,
  INVITATION_UIN_RE,
  xmlJoinEvidence,
  messageInvitations,
  type InvitationActor,
  type SelfIdentity,
} from './group_invitation_evidence';
import {
  type InvitationMember,
  invitationIdentityIndex,
  isActorIdentityConsistent,
  joinMessagePages,
  validatedInvitations,
  JOIN_TIME_TOLERANCE,
} from './group_invitation_search';

export type GroupJoinRecordSource = 'grayTipXml' | 'grayTipGroup' | 'groupNotify' | 'liveJoin';

export type GroupJoinRecordMethod = 'invite' | 'approve' | 'unknown';

export interface GroupInvitationActorRef {
  uid?: string;
  uin?: string;
  name?: string;
}

export interface GroupInvitationPerson {
  uid: string;
  uin: string;
  displayName: string;
  card?: string;
  remark?: string;
  nick?: string;
  inGroup: boolean;
  membership?: 'active' | 'left' | 'unknown';
}

export interface GroupJoinRecord {
  id: string;
  member: GroupInvitationPerson;
  joinedAt: number;
  method: GroupJoinRecordMethod;
  inviter: GroupInvitationPerson | null;
  approver: GroupInvitationPerson | null;
  sources: GroupJoinRecordSource[];
  msgSeq?: string;
  msgId?: string;
  isCurrentJoin: boolean;
  /** 同样近的记录有不同邀请人或不同方式，不按读取顺序认定本次入群。 */
  currentConflict?: true;
}

export interface GroupInvitedMemberSummary {
  member: GroupInvitationPerson;
  latestJoinedAt: number;
  joinTimes: number[];
  inviteCount: number;
  messages?: { joinedAt: number; msgSeq?: string; msgId?: string }[];
  approver: GroupInvitationPerson | null;
  sources: GroupJoinRecordSource[];
}

export interface GroupMemberInvitationRelation {
  groupCode: string;
  target: GroupInvitationPerson & { joinTime: number };
  /** 对应当前在群 `joinTime`（若存在）的入群结论；缺记录为 `'unknown'`。 */
  currentJoinStatus: 'invited' | 'approved' | 'unknown';
  missingCurrentJoinRecord: boolean;
  currentJoinConflict?: true;
  currentJoin: GroupJoinRecord | null;
  /** 本成员在本群的全部本地入群记录（含重复入群），按时间倒序。 */
  joinHistory: GroupJoinRecord[];
  /** 本成员邀请入群的成员列表（含重复邀请次数与是否仍在群），按最近邀请时间倒序。 */
  invitedMembers: GroupInvitedMemberSummary[];
  invitedCount: number;
  invitedEventCount: number;
  grayTipTableAvailable: boolean;
  grayTipsPartial?: true;
}

export interface GroupInviterSummary {
  inviter: GroupInvitationPerson;
  invitees: GroupInvitedMemberSummary[];
  invitedCount: number;
  invitedEventCount: number;
  latestInvitedAt: number;
}

export interface GroupInvitationOverview {
  groupCode: string;
  records: GroupJoinRecord[];
  inviters: GroupInviterSummary[];
  stats: {
    totalJoinRecords: number;
    inviteRecords: number;
    approvedRecords: number;
    unknownRecords: number;
    uniqueInviters: number;
    uniqueInvitees: number;
    activeMembersTotal: number;
    activeMembersWithoutRecord: number;
  };
  grayTipTableAvailable: boolean;
  grayTipsPartial?: true;
}

export interface ParsedJoinEvent {
  member: GroupInvitationActorRef;
  joinedAt: number;
  method: GroupJoinRecordMethod;
  inviter?: GroupInvitationActorRef;
  approver?: GroupInvitationActorRef;
  source: GroupJoinRecordSource;
  conflicted?: true;
  msgSeq?: string;
  msgId?: string;
}

export interface LiveJoinObservation {
  groupCode: string;
  uid: string;
  at: number;
  method: 'invite' | 'approve';
  operatorUid?: string;
  conflicted?: true;
}

export const JOIN_MERGE_WINDOW_SECONDS = 60;

function actorRef(person: InvitationActor): GroupInvitationActorRef {
  return {
    ...(INVITATION_UID_RE.test(person.id)
      ? { uid: person.id, ...(person.uin ? { uin: person.uin } : {}) }
      : { uin: person.id }),
    ...(person.name ? { name: person.name } : {}),
  };
}

/** 从单条群消息元素提取经过双向名册校验的标准入群事件（供全量读取与增量扫描共用）。 */
export function extractJoinEventsFromElements(
  elements: readonly Element[],
  at: number,
  id: bigint,
  seq: bigint,
  byId: ReadonlyMap<string, InvitationMember | null>,
  verified: ReadonlySet<string>,
  self: SelfIdentity,
): ParsedJoinEvent[] {
  const events: ParsedJoinEvent[] = [];
  const msgSeq = seq > 0n ? String(seq) : undefined;
  const msgId = id ? String(id) : undefined;
  const invitations = messageInvitations(undefined, elements, self);
  // 任一载荷相互矛盾时整条灰条不可证明邀请，不能再单读 XML 绕过校验。
  if (!invitations) return events;
  const edges = validatedInvitations(invitations, byId, verified);
  for (const { inviter, invitee, approver } of edges) {
    events.push({
      member: actorRef(invitee),
      inviter: actorRef(inviter),
      ...(approver ? { approver: actorRef(approver) } : {}),
      method: 'invite',
      source: 'grayTipXml',
      joinedAt: at,
      msgSeq,
      msgId,
    });
  }
  for (const element of elements) {
    if (element.kind === 'grayTipGroup') {
      const event = parseJoinGrayTipGroup(element, at, msgSeq);
      if (event) events.push({ ...event, msgId });
    } else if (
      !invitations.length &&
      (element.kind === 'grayTipXml' || element.kind === 'grayTipPoke') &&
      element.grayTipXmlContent
    ) {
      for (const event of parseJoinGrayTipXml(element.grayTipXmlContent, at, { self, msgSeq })) {
        if (event.method !== 'invite') events.push({ ...event, msgId });
      }
    }
  }
  return events;
}

/** 单条 XML 的公开解析接口。与双载荷解析共用结构校验，不能只按「邀请」关键字认人。 */
export function parseJoinGrayTipXml(
  xml: string,
  joinedAt: number,
  options: { self?: SelfIdentity; msgSeq?: string } = {},
): ParsedJoinEvent[] {
  const event = xmlJoinEvidence(xml, options.self);
  if (!event) return [];
  return event.invitees.map((member) => ({
    member: actorRef(member),
    joinedAt,
    method: event.method,
    source: 'grayTipXml',
    msgSeq: options.msgSeq,
    ...(event.inviter ? { inviter: actorRef(event.inviter) } : {}),
    ...(event.approver ? { approver: actorRef(event.approver) } : {}),
  }));
}

/** 整群总览和个人弹窗都按 (消息秒数、64 位 rowid) 翻页。仅解析有可能是入群记录的消息。 */
export async function readGroupJoinEvents(
  groupMsgs: AccountSession['groupMsgs'],
  groupCode: bigint,
  members: readonly InvitationMember[],
  self: SelfIdentity,
): Promise<{ available: boolean; events: ParsedJoinEvent[]; partial?: true }> {
  const group = String(groupCode);
  const events: ParsedJoinEvent[] = [];
  const byId = invitationIdentityIndex(members, groupCode);
  const verified = new Set([...byId.values()].filter((m) => m && m.uin > 0n).map((m) => m!.uid));
  const signal = databaseRequestSignal();
  for await (const page of joinMessagePages(groupMsgs, group)) {
    signal?.throwIfAborted();
    if (!page.available) return { available: false, events: [] };
    for (const row of page.rows) {
      events.push(
        ...extractJoinEventsFromElements(
          row.elements,
          row.sendTime,
          row.msgId,
          row.msgSeq,
          byId,
          verified,
          self,
        ),
      );
    }
    if (page.partial) return { available: true, events, partial: true };
  }
  return { available: true, events };
}

/**
 * 解析结构化 `grayTipGroup`（`KMEMBERADD`）元素。
 * `user2Uid` 为操作人/审批人，绝不视作邀请人。
 */
export function parseJoinGrayTipGroup(
  element: Element,
  joinedAt: number,
  msgSeq?: string,
): ParsedJoinEvent | null {
  if (element.kind !== 'grayTipGroup') return null;
  if (element.groupTipType !== TipGroupElementType.KMEMBERADD) return null;
  const memberUid = element.user1Uid?.trim();
  const memberName = element.user1GroupNick?.trim() || element.user1Nick?.trim() || undefined;
  if (!memberUid && !memberName) return null;

  const operatorUid = element.user2Uid?.trim();
  const operatorName = element.user2GroupNick?.trim() || element.user2Nick?.trim() || undefined;
  const hasApprover = Boolean(operatorUid && operatorUid !== memberUid);
  return {
    member: {
      ...(memberUid && INVITATION_UID_RE.test(memberUid) ? { uid: memberUid } : {}),
      ...(memberUid && INVITATION_UIN_RE.test(memberUid) ? { uin: memberUid } : {}),
      ...(memberName ? { name: memberName } : {}),
    },
    joinedAt,
    method: hasApprover ? 'approve' : 'unknown',
    ...(hasApprover
      ? {
          approver: {
            ...(INVITATION_UID_RE.test(operatorUid!) ? { uid: operatorUid } : {}),
            ...(INVITATION_UIN_RE.test(operatorUid!) ? { uin: operatorUid } : {}),
            ...(operatorName ? { name: operatorName } : {}),
          },
        }
      : {}),
    source: 'grayTipGroup',
    msgSeq,
  };
}

/** 从 `group_notify_list` 已同意的入群申请构造入群事件（操作人为审批人，绝非邀请人）。 */
export function parseApprovedGroupNotify(notice: GroupNotify): ParsedJoinEvent | null {
  if (notice.status !== 1 || notice.verifyStatus !== 2) return null;
  const memberUid = notice.operatedUser?.uid?.trim();
  if (!memberUid) return null;
  const joinedAt =
    notice.opTime > 1
      ? notice.opTime
      : notice.msgTime >= 1e12
        ? Math.floor(notice.msgTime / 1000)
        : notice.msgTime;
  if (!Number.isSafeInteger(joinedAt) || joinedAt <= 1) return null;
  const approverUid = notice.operatorUser?.uid?.trim();
  const hasApprover = Boolean(approverUid && approverUid !== memberUid);
  return {
    member: {
      ...(INVITATION_UID_RE.test(memberUid) ? { uid: memberUid } : {}),
      ...(notice.operatedUser?.uin && INVITATION_UIN_RE.test(notice.operatedUser.uin)
        ? { uin: notice.operatedUser.uin }
        : {}),
      ...(notice.operatedUser?.nick?.trim() ? { name: notice.operatedUser.nick.trim() } : {}),
    },
    joinedAt,
    method: 'approve',
    ...(hasApprover
      ? {
          approver: {
            ...(INVITATION_UID_RE.test(approverUid!) ? { uid: approverUid } : {}),
            ...(notice.operatorUser?.uin && INVITATION_UIN_RE.test(notice.operatorUser.uin)
              ? { uin: notice.operatorUser.uin }
              : {}),
            ...(notice.operatorUser?.nick?.trim() ? { name: notice.operatorUser.nick.trim() } : {}),
          },
        }
      : {}),
    source: 'groupNotify',
  };
}

/** 从实时入群记录构造入群事件：按 `method` 严格分流邀请人与审批人。 */
export function parseLiveJoinObservation(entry: LiveJoinObservation): ParsedJoinEvent | null {
  const uid = entry.uid?.trim();
  if (!uid || !Number.isSafeInteger(entry.at) || entry.at <= 1) return null;
  const op = entry.operatorUid?.trim();
  const hasOp = Boolean(op && op !== uid && INVITATION_UID_RE.test(op));
  return {
    member: INVITATION_UID_RE.test(uid)
      ? { uid }
      : INVITATION_UIN_RE.test(uid)
        ? { uin: uid }
        : { name: uid },
    joinedAt: entry.at,
    method: entry.conflicted ? 'unknown' : entry.method,
    ...(entry.conflicted ? { conflicted: true as const } : {}),
    ...(!entry.conflicted && entry.method === 'invite' && hasOp ? { inviter: { uid: op } } : {}),
    ...(!entry.conflicted && entry.method === 'approve' && hasOp ? { approver: { uid: op } } : {}),
    source: 'liveJoin',
  };
}

export interface ProfileNameHint {
  uid: string;
  uin?: string;
  nick?: string;
  remark?: string;
}

interface IdentityResolver {
  identities: ReadonlyMap<string, InvitationMember | null>;
  canonicalKey(ref: GroupInvitationActorRef): string;
  resolvePerson(ref: GroupInvitationActorRef): GroupInvitationPerson;
  memberJoinTime(uidOrKey: string): number;
}

function createIdentityResolver(
  members: readonly InvitationMember[],
  profiles: ReadonlyMap<string, ProfileNameHint>,
  self?: { uid?: string; uin?: string },
): IdentityResolver {
  const identities = invitationIdentityIndex(members);
  const selfUid =
    self?.uid &&
    self.uin &&
    INVITATION_UID_RE.test(self.uid) &&
    INVITATION_UIN_RE.test(self.uin) &&
    !identities.has(self.uid) &&
    !identities.has(self.uin)
      ? self.uid
      : undefined;
  const normalize = (ref: GroupInvitationActorRef) => {
    const member = identities.get(ref.uid || ref.uin || '') ?? undefined;
    const uid = ref.uid || member?.uid || (ref.uin === self?.uin ? selfUid : undefined) || '';
    const candidate = uid && identities.get(uid) !== null ? profiles.get(uid) : undefined;
    const number = ref.uin || (member && member.uin > 0n ? String(member.uin) : undefined);
    const profile =
      candidate &&
      (!candidate.uin || !number || candidate.uin === number) &&
      (!candidate.uin ||
        !identities.has(candidate.uin) ||
        identities.get(candidate.uin)?.uid === uid)
        ? candidate
        : undefined;
    const resolvedUin =
      ref.uin ||
      (member && member.uin > 0n ? member.uin.toString() : '') ||
      profile?.uin ||
      (uid && self?.uid === uid ? self.uin || '' : '');
    return { uid, uin: resolvedUin, member, profile };
  };

  return {
    identities,
    canonicalKey(ref) {
      const { uid, uin } = normalize(ref);
      return uid || (uin ? `uin:${uin}` : `name:${ref.name?.trim() || 'unknown'}`);
    },
    resolvePerson(ref) {
      const { uid, uin, member, profile } = normalize(ref);
      const card = member?.card?.trim() || undefined;
      const remark = profile?.remark?.trim() || undefined;
      const nick = member?.nick?.trim() || profile?.nick?.trim() || ref.name?.trim() || undefined;
      const displayName = card || nick || uin || uid || '未知成员';
      return {
        uid: uid || (uin ? `uin:${uin}` : ''),
        uin,
        displayName,
        ...(card ? { card } : {}),
        ...(remark ? { remark } : {}),
        ...(nick ? { nick } : {}),
        inGroup: member?.memberFlag === 0,
        membership:
          member?.memberFlag === 0 ? 'active' : member?.memberFlag === 1 ? 'left' : 'unknown',
      };
    },
    memberJoinTime(uidOrKey) {
      const member = identities.get(uidOrKey);
      return member && member.memberFlag === 0 && member.joinTime > 1 ? member.joinTime : 0;
    },
  };
}

/**
 * 合并来自灰条、群通知与实时记录的原始入群事件：
 * - 同一人 60 秒内相容的多源线索可合并（如灰条给邀请人 + 群通知给审批人）；
 * - 超过 60 秒视为重复入群，分别独立保留；
 * - 合并时绝不把审批人覆盖为邀请人，也不把邀请人覆盖为审批人。
 */
export function reconcileGroupJoinRecords(input: {
  events: readonly ParsedJoinEvent[];
  members: readonly InvitationMember[];
  profiles: ReadonlyMap<string, ProfileNameHint>;
  self?: { uid?: string; uin?: string };
}): GroupJoinRecord[] {
  const resolver = createIdentityResolver(input.members, input.profiles, input.self);
  const byId = resolver.identities;
  function valid(ref: GroupInvitationActorRef | undefined) {
    if (!ref) return true;
    return isActorIdentityConsistent(ref.uid, ref.uin, byId);
  }

  // 按时间升序聚簇同一人的同一次入群
  const sorted = [...input.events]
    .filter(
      (event) =>
        Number.isSafeInteger(event.joinedAt) &&
        event.joinedAt > 1 &&
        valid(event.member) &&
        valid(event.inviter) &&
        valid(event.approver),
    )
    .sort((a, b) => a.joinedAt - b.joinedAt);

  type Bucket = {
    memberKey: string;
    memberRef: GroupInvitationActorRef;
    joinedAt: number;
    method: GroupJoinRecordMethod;
    inviterRef?: GroupInvitationActorRef;
    approverRef?: GroupInvitationActorRef;
    sources: Set<GroupJoinRecordSource>;
    msgSeq?: string;
    msgId?: string;
    conflicted?: boolean;
    conflictingInviters?: boolean;
    conflictingApprovers?: boolean;
  };

  const bucketsByMember = new Map<string, Bucket[]>();

  const mergeRef = (
    existing: GroupInvitationActorRef | undefined,
    incoming: GroupInvitationActorRef | undefined,
  ): GroupInvitationActorRef | undefined => {
    if (!existing) return incoming;
    if (!incoming) return existing;
    return {
      uid: existing.uid || incoming.uid,
      uin: existing.uin || incoming.uin,
      name: existing.name || incoming.name,
    };
  };

  for (const event of sorted) {
    const memberKey = resolver.canonicalKey(event.member);
    let list = bucketsByMember.get(memberKey);
    if (!list) {
      list = [];
      bucketsByMember.set(memberKey, list);
    }
    // 时间接近不能抹掉两个不同的入群灰条，也不能把旧入群与当前的精确记录拼接。
    const last = list.at(-1);
    const distinctMessages =
      last &&
      ((last.msgId && event.msgId && last.msgId !== event.msgId) ||
        (last.msgSeq && event.msgSeq && last.msgSeq !== event.msgSeq));
    const current = resolver.memberJoinTime(memberKey);
    const currentWindow =
      last &&
      current > 1 &&
      (Math.abs(last.joinedAt - current) <= JOIN_TIME_TOLERANCE ||
        Math.abs(event.joinedAt - current) <= JOIN_TIME_TOLERANCE);
    // 近邻重进不能拼成一条。申请获批和邀请的独立证据等距时，保留两份事实，不强猜本次来源。
    const separateCurrent =
      currentWindow &&
      (last.joinedAt !== event.joinedAt ||
        (last.method !== event.method &&
          (event.source === 'groupNotify' || last.sources.has('groupNotify'))));
    const sameSource = last?.sources.has(event.source);
    const existing =
      last &&
      !distinctMessages &&
      !separateCurrent &&
      (!sameSource || last.joinedAt === event.joinedAt) &&
      Math.abs(last.joinedAt - event.joinedAt) <= JOIN_MERGE_WINDOW_SECONDS
        ? last
        : undefined;
    if (!existing) {
      list.push({
        memberKey,
        memberRef: event.member,
        joinedAt: event.joinedAt,
        method: event.method,
        inviterRef: event.inviter,
        approverRef: event.approver,
        sources: new Set([event.source]),
        msgSeq: event.msgSeq,
        msgId: event.msgId,
        conflicted: event.conflicted,
      });
      continue;
    }
    existing.memberRef = mergeRef(existing.memberRef, event.member)!;
    const hadGrayTipXml = existing.sources.has('grayTipXml');
    existing.sources.add(event.source);
    existing.conflicted ||= event.conflicted;
    if (!existing.msgId && event.msgId) {
      existing.msgId = event.msgId;
      existing.msgSeq = event.msgSeq;
    } else if (!existing.msgId && !existing.msgSeq && event.msgSeq) existing.msgSeq = event.msgSeq;
    // 保留更精确的灰条时间戳
    if (event.source === 'grayTipXml' && !hadGrayTipXml) {
      existing.joinedAt = event.joinedAt;
    }
    if (event.inviter) {
      if (
        existing.inviterRef &&
        resolver.canonicalKey(existing.inviterRef) !== resolver.canonicalKey(event.inviter)
      )
        existing.conflictingInviters = true;
      else existing.inviterRef = mergeRef(existing.inviterRef, event.inviter);
    }
    if (event.approver) {
      if (
        existing.approverRef &&
        resolver.canonicalKey(existing.approverRef) !== resolver.canonicalKey(event.approver)
      )
        existing.conflictingApprovers = true;
      else existing.approverRef = mergeRef(existing.approverRef, event.approver);
    }
    // 优先级：invite（有明确邀请证据） > approve > unknown
    if (event.method === 'invite') {
      existing.method = 'invite';
    } else if (event.method === 'approve' && existing.method === 'unknown') {
      existing.method = 'approve';
    }
  }

  const records: GroupJoinRecord[] = [];
  for (const [memberKey, list] of bucketsByMember) {
    const currentJoinTime = resolver.memberJoinTime(memberKey);
    // 与进群方式查询使用同一个秒级窗口。等距、互相矛盾的证据不按数据源顺序决胜。
    let currentIdx = -1;
    let currentConflict = false;
    let bestDelta = Infinity;
    if (currentJoinTime > 1) {
      list.forEach((bucket, index) => {
        const delta = Math.abs(bucket.joinedAt - currentJoinTime);
        if (delta > JOIN_TIME_TOLERANCE || delta > bestDelta) return;
        if (delta < bestDelta) {
          bestDelta = delta;
          currentIdx = index;
          currentConflict = Boolean(bucket.conflicted || bucket.conflictingInviters);
          return;
        }
        const prior = list[currentIdx]!;
        if (
          bucket.conflicted ||
          bucket.conflictingInviters ||
          (prior.method !== bucket.method &&
            prior.method !== 'unknown' &&
            bucket.method !== 'unknown') ||
          (prior.inviterRef &&
            bucket.inviterRef &&
            resolver.canonicalKey(prior.inviterRef) !== resolver.canonicalKey(bucket.inviterRef))
        )
          currentConflict = true;
        if (prior.method === 'unknown' && bucket.method !== 'unknown') currentIdx = index;
      });
    }
    list.forEach((bucket, index) => {
      const member = resolver.resolvePerson(bucket.memberRef);
      const inviter =
        !bucket.conflictingInviters && bucket.inviterRef
          ? resolver.resolvePerson(bucket.inviterRef)
          : null;
      const approver =
        !bucket.conflictingApprovers && bucket.approverRef
          ? resolver.resolvePerson(bucket.approverRef)
          : null;
      const resolvedInviter = inviter && inviter.uid !== member.uid ? inviter : null;
      const resolvedApprover = approver && approver.uid !== member.uid ? approver : null;
      const method: GroupJoinRecordMethod = resolvedInviter
        ? 'invite'
        : bucket.method === 'invite'
          ? 'invite'
          : resolvedApprover || bucket.method === 'approve'
            ? 'approve'
            : 'unknown';
      records.push({
        id: `${memberKey}:${bucket.joinedAt}:${index}`,
        member,
        joinedAt: bucket.joinedAt,
        method,
        inviter: resolvedInviter,
        approver: resolvedApprover,
        sources: [...bucket.sources],
        ...(bucket.msgSeq ? { msgSeq: bucket.msgSeq } : {}),
        ...(bucket.msgId ? { msgId: bucket.msgId } : {}),
        isCurrentJoin: !currentConflict && index === currentIdx,
        ...(currentConflict && Math.abs(bucket.joinedAt - currentJoinTime) === bestDelta
          ? { currentConflict: true as const }
          : {}),
      });
    });
  }

  records.sort((a, b) => b.joinedAt - a.joinedAt || a.id.localeCompare(b.id));
  return records;
}

function summarizeInvitees(records: readonly GroupJoinRecord[]): GroupInvitedMemberSummary[] {
  const byInvitee = new Map<
    string,
    {
      member: GroupInvitationPerson;
      joinTimes: number[];
      messages: NonNullable<GroupInvitedMemberSummary['messages']>;
      approver: GroupInvitationPerson | null;
      sources: Set<GroupJoinRecordSource>;
    }
  >();
  for (const record of records) {
    const key =
      record.member.uid ||
      (record.member.uin ? `uin:${record.member.uin}` : record.member.displayName);
    const message = { joinedAt: record.joinedAt, msgId: record.msgId, msgSeq: record.msgSeq };
    const existing = byInvitee.get(key);
    if (!existing) {
      byInvitee.set(key, {
        member: record.member,
        joinTimes: [record.joinedAt],
        messages: [message],
        approver: record.approver,
        sources: new Set(record.sources),
      });
    } else {
      existing.joinTimes.push(record.joinedAt);
      existing.messages.push(message);
      // 审核人只对应最近一次邀请，不能回填另一次入群的操作人。
      for (const s of record.sources) existing.sources.add(s);
    }
  }
  return [...byInvitee.values()]
    .map((entry) => {
      const sortedTimes = [...entry.joinTimes].sort((a, b) => b - a);
      return {
        member: entry.member,
        latestJoinedAt: sortedTimes[0] ?? 0,
        joinTimes: sortedTimes,
        messages: entry.messages,
        inviteCount: sortedTimes.length,
        approver: entry.approver,
        sources: [...entry.sources],
      };
    })
    .sort((a, b) => b.latestJoinedAt - a.latestJoinedAt);
}

/** 按单成员汇总双向邀请关系（由谁邀请入群 + 邀请过谁入群）。 */
export function buildMemberInvitationRelation(input: {
  groupCode: string;
  targetUid: string;
  records: readonly GroupJoinRecord[];
  members: readonly InvitationMember[];
  profiles: ReadonlyMap<string, ProfileNameHint>;
  grayTipTableAvailable: boolean;
  grayTipsPartial?: true;
  self?: { uid?: string; uin?: string };
}): GroupMemberInvitationRelation {
  const resolver = createIdentityResolver(input.members, input.profiles, input.self);
  const targetMember = resolver.identities.get(input.targetUid);
  const targetPerson = resolver.resolvePerson({
    uid: input.targetUid,
    ...(targetMember && targetMember.uin > 0n ? { uin: targetMember.uin.toString() } : {}),
  });
  const joinTime =
    targetMember && targetMember.memberFlag === 0 && targetMember.joinTime > 1
      ? targetMember.joinTime
      : 0;

  const matchesTarget = (person: GroupInvitationPerson | null) =>
    Boolean(
      person &&
        targetMember !== null &&
        person.uid === targetPerson.uid &&
        (!person.uin || !targetPerson.uin || person.uin === targetPerson.uin),
    );

  const joinHistory = input.records.filter((record) => matchesTarget(record.member));
  const currentJoin = joinHistory.find((record) => record.isCurrentJoin) ?? null;

  const currentJoinStatus: GroupMemberInvitationRelation['currentJoinStatus'] =
    currentJoin?.method === 'invite'
      ? 'invited'
      : currentJoin?.method === 'approve'
        ? 'approved'
        : 'unknown';
  const currentJoinConflict = joinHistory.some((r) => r.currentConflict);
  const missingCurrentJoinRecord = joinTime > 1 && !currentJoin && !currentJoinConflict;

  const outgoingRecords = input.records.filter(
    (record) => record.method === 'invite' && matchesTarget(record.inviter),
  );
  const invitedMembers = summarizeInvitees(outgoingRecords);

  return {
    groupCode: input.groupCode,
    target: { ...targetPerson, joinTime },
    currentJoinStatus,
    missingCurrentJoinRecord,
    ...(currentJoinConflict ? { currentJoinConflict: true as const } : {}),
    currentJoin,
    joinHistory,
    invitedMembers,
    invitedCount: invitedMembers.length,
    invitedEventCount: outgoingRecords.length,
    grayTipTableAvailable: input.grayTipTableAvailable,
    ...(input.grayTipsPartial ? { grayTipsPartial: true } : {}),
  };
}

/** 按整群汇总双向邀请关系概览（供群管理与群资料页使用）。 */
export function buildGroupInvitationOverview(input: {
  groupCode: string;
  records: readonly GroupJoinRecord[];
  members: readonly InvitationMember[];
  grayTipTableAvailable: boolean;
  grayTipsPartial?: true;
}): GroupInvitationOverview {
  const byInviter = new Map<
    string,
    { inviter: GroupInvitationPerson; records: GroupJoinRecord[] }
  >();
  const uniqueInvitees = new Set<string>();
  const matchedActiveUids = new Set<string>();

  let inviteRecords = 0;
  let approvedRecords = 0;
  let unknownRecords = 0;

  for (const record of input.records) {
    if ((record.isCurrentJoin || record.currentConflict) && record.member.uid)
      matchedActiveUids.add(record.member.uid);
    if (record.method === 'invite') {
      inviteRecords++;
      const inviteeKey = record.member.uid || record.member.uin || record.member.displayName;
      uniqueInvitees.add(inviteeKey);
      if (record.inviter) {
        const key = record.inviter.uid || record.inviter.uin || record.inviter.displayName;
        let group = byInviter.get(key);
        if (!group) {
          group = { inviter: record.inviter, records: [] };
          byInviter.set(key, group);
        }
        group.records.push(record);
      }
    } else if (record.method === 'approve') {
      approvedRecords++;
    } else {
      unknownRecords++;
    }
  }

  const inviters: GroupInviterSummary[] = [...byInviter.values()]
    .map(({ inviter, records }) => {
      const invitees = summarizeInvitees(records);
      return {
        inviter,
        invitees,
        invitedCount: invitees.length,
        invitedEventCount: records.length,
        latestInvitedAt: invitees[0]?.latestJoinedAt ?? 0,
      };
    })
    .sort((a, b) => b.invitedCount - a.invitedCount || b.latestInvitedAt - a.latestInvitedAt);

  const activeMembers = [
    ...new Map(
      input.members.filter((m) => m.uid && m.memberFlag === 0).map((m) => [m.uid, m]),
    ).values(),
  ];
  const activeMembersWithoutRecord = activeMembers.filter(
    (m) => !matchedActiveUids.has(m.uid),
  ).length;

  return {
    groupCode: input.groupCode,
    records: [...input.records],
    inviters,
    stats: {
      totalJoinRecords: input.records.length,
      inviteRecords,
      approvedRecords,
      unknownRecords,
      uniqueInviters: inviters.length,
      uniqueInvitees: uniqueInvitees.size,
      activeMembersTotal: activeMembers.length,
      activeMembersWithoutRecord,
    },
    grayTipTableAvailable: input.grayTipTableAvailable,
    ...(input.grayTipsPartial ? { grayTipsPartial: true } : {}),
  };
}
