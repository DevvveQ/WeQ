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
 * - 同一人 60 秒内的多源线索合并为同一次入群事件；超过 60 秒视为重复入群，分别保留时间线。
 * - 缺少本地灰条/通知/实时记录时保留未知，不伪造邀请人或入群方式。
 */

import { TipGroupElementType, type Element } from '@weq/codec';
import type { GroupMember, GroupNotify } from '@weq/db';
import { decodeGrayTipXmlEntities } from '../common/gray_tip_text';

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
  isCurrentJoin: boolean;
}

export interface GroupInvitedMemberSummary {
  member: GroupInvitationPerson;
  latestJoinedAt: number;
  joinTimes: number[];
  inviteCount: number;
  approver: GroupInvitationPerson | null;
  sources: GroupJoinRecordSource[];
}

export interface GroupMemberInvitationRelation {
  groupCode: string;
  target: GroupInvitationPerson & { joinTime: number };
  /** 对应当前在群 `joinTime`（若存在）的入群结论；缺记录为 `'unknown'`。 */
  currentJoinStatus: 'invited' | 'approved' | 'unknown';
  missingCurrentJoinRecord: boolean;
  currentJoin: GroupJoinRecord | null;
  /** 本成员在本群的全部本地入群记录（含重复入群），按时间倒序。 */
  joinHistory: GroupJoinRecord[];
  /** 本成员邀请入群的成员列表（含重复邀请次数与是否仍在群），按最近邀请时间倒序。 */
  invitedMembers: GroupInvitedMemberSummary[];
  invitedCount: number;
  invitedEventCount: number;
  grayTipTableAvailable: boolean;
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
}

export interface ParsedJoinEvent {
  member: GroupInvitationActorRef;
  joinedAt: number;
  method: GroupJoinRecordMethod;
  inviter?: GroupInvitationActorRef;
  approver?: GroupInvitationActorRef;
  source: GroupJoinRecordSource;
  msgSeq?: string;
}

export interface LiveJoinObservation {
  groupCode: string;
  uid: string;
  at: number;
  method: 'invite' | 'approve';
  operatorUid?: string;
}

const UID_RE = /^u_[A-Za-z0-9_-]+$/;
const UIN_RE = /^[1-9]\d{4,19}$/;
const JOIN_MERGE_WINDOW_SECONDS = 60;

type XmlToken = { kind: 'qq'; actor: GroupInvitationActorRef } | { kind: 'text'; text: string };

function xmlAttr(tag: string, name: string): string {
  const match = tag.match(new RegExp(`\\b${name}\\s*=\\s*(["'])(.*?)\\1`, 'i'));
  return match?.[2] ? decodeGrayTipXmlEntities(match[2]).trim() : '';
}

function parseQqTag(tag: string): GroupInvitationActorRef | null {
  const rawUin = xmlAttr(tag, 'uin');
  const rawUid = xmlAttr(tag, 'uid');
  const rawJp = xmlAttr(tag, 'jp');
  const name = xmlAttr(tag, 'nm') || undefined;

  let uid: string | undefined;
  let uin: string | undefined;
  for (const candidate of [rawUid, rawUin, rawJp]) {
    if (!candidate) continue;
    if (!uid && UID_RE.test(candidate)) uid = candidate;
    else if (!uin && UIN_RE.test(candidate)) uin = candidate;
  }
  if (!uid && !uin && !name) return null;
  return { ...(uid ? { uid } : {}), ...(uin ? { uin } : {}), ...(name ? { name } : {}) };
}

function tokenizeGrayTipXml(xml: string): XmlToken[] {
  const body = xml.match(/<gtip(?=\s|\/?>)[\s\S]*?<\/gtip\s*>/i)?.[0];
  if (!body) return [];
  const tokens: XmlToken[] = [];
  for (const match of body.matchAll(/<(qq|nor|url)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1\s*>|>)/gi)) {
    const tag = match[0];
    const kind = match[1]!.toLowerCase();
    if (kind === 'qq') {
      const actor = parseQqTag(tag);
      if (actor) tokens.push({ kind: 'qq', actor });
    } else {
      const txt = xmlAttr(tag, 'txt') || decodeGrayTipXmlEntities(match[3] ?? '').trim();
      if (txt) tokens.push({ kind: 'text', text: txt });
    }
  }
  return tokens;
}

function sameActorRef(a?: GroupInvitationActorRef, b?: GroupInvitationActorRef): boolean {
  if (!a || !b) return false;
  if (a.uid && b.uid && a.uid === b.uid) return true;
  if (a.uin && b.uin && a.uin === b.uin) return true;
  return false;
}

function selfRef(self?: { uid?: string; uin?: string }): GroupInvitationActorRef | null {
  const uid = self?.uid && UID_RE.test(self.uid) ? self.uid : undefined;
  const uin = self?.uin && UIN_RE.test(self.uin) ? self.uin : undefined;
  if (!uid && !uin) return null;
  return { ...(uid ? { uid } : {}), ...(uin ? { uin } : {}) };
}

/**
 * 解析单条 `grayTipXml` 中的群入群与邀请语义。
 *
 * 支持形态：
 * 1. `<qq inviter> 邀请 <qq m1>[、<qq m2>...] 加入了?群聊 […已由 <qq approver> 审核通过]`
 * 2. `你邀请 <qq m1>[、...] 加入了?群聊`（邀请人为本人）
 * 3. `<qq inviter> 邀请你加入了?群聊`（被邀请人为本人）
 * 4. `<qq member> 通过[扫描] <qq inviter> 分享的(二维码|群名片|邀请链接)加入了?群聊`
 * 5. `<qq approver> 同意 <qq member> 加入了?群聊` 或 `<qq member> 加入了?群聊（<qq approver> 审核通过）`
 *    —— 明确归为 `approve`，绝不把审批人记为邀请人
 * 6. `<qq member> 加入了?群聊` —— 无邀请人/审批人线索，归为 `unknown`
 */
export function parseJoinGrayTipXml(
  xml: string,
  joinedAt: number,
  options: { self?: { uid?: string; uin?: string }; msgSeq?: string } = {},
): ParsedJoinEvent[] {
  if (!xml || !/加入了?群聊/u.test(xml)) return [];
  const tokens = tokenizeGrayTipXml(xml);
  if (tokens.length === 0) return [];
  const me = selfRef(options.self);

  // 先提取可选的尾部审批人（如「已由 <qq admin> 审核通过」或「（<qq admin> 审核通过）」）
  let trailingApprover: GroupInvitationActorRef | undefined;
  let effectiveEnd = tokens.length;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.kind !== 'text') continue;
    if (/审核通过|批准|同意了?/u.test(token.text) && i > 0) {
      // 仅检查「加入群聊」之后出现的审批人片段
      const beforeText = tokens
        .slice(0, i)
        .filter((t): t is { kind: 'text'; text: string } => t.kind === 'text')
        .map((t) => t.text)
        .join('');
      if (/加入了?群聊/u.test(beforeText)) {
        for (let j = i - 1; j >= 0; j--) {
          const prev = tokens[j]!;
          if (prev.kind === 'qq') {
            trailingApprover = prev.actor;
            effectiveEnd = j;
            break;
          }
          if (prev.kind === 'text' && /加入了?群聊/u.test(prev.text)) break;
        }
        break;
      }
    }
  }

  const head = tokens.slice(0, effectiveEnd);
  const joinTokenIdx = head.findIndex(
    (token) => token.kind === 'text' && /加入了?群聊/u.test(token.text),
  );
  if (joinTokenIdx < 0) return [];

  const joinText = (head[joinTokenIdx] as { kind: 'text'; text: string }).text;

  // 形态 4：<qq member> 通过[扫描] <qq inviter> 分享的...加入了?群聊
  const shareIdx = head.findIndex(
    (token, idx) =>
      idx < joinTokenIdx && token.kind === 'text' && /通过(?:扫描)?/u.test(token.text),
  );
  if (shareIdx >= 0) {
    const beforeShare = head.slice(0, shareIdx).filter((t) => t.kind === 'qq');
    const afterShare = head.slice(shareIdx + 1, joinTokenIdx).filter((t) => t.kind === 'qq');
    const betweenText = head
      .slice(shareIdx, joinTokenIdx + 1)
      .filter((t): t is { kind: 'text'; text: string } => t.kind === 'text')
      .map((t) => t.text)
      .join('');
    if (beforeShare.length >= 1 && afterShare.length >= 1 && /分享的|邀请/u.test(betweenText)) {
      const inviter = afterShare[0]!.actor;
      const member = beforeShare[0]!.actor;
      if (!sameActorRef(member, inviter)) {
        return [
          {
            member,
            joinedAt,
            method: 'invite',
            inviter,
            ...(trailingApprover && !sameActorRef(trailingApprover, member)
              ? { approver: trailingApprover }
              : {}),
            source: 'grayTipXml',
            msgSeq: options.msgSeq,
          },
        ];
      }
    }
  }

  // 形态 1/2/3：邀请语段
  const inviteIdx = head.findIndex(
    (token, idx) => idx <= joinTokenIdx && token.kind === 'text' && /邀请/u.test(token.text),
  );
  if (inviteIdx >= 0) {
    const inviteTokenText = (head[inviteIdx] as { kind: 'text'; text: string }).text;
    const beforeInviteQqs = head.slice(0, inviteIdx).filter((t) => t.kind === 'qq');
    const beforeInviteText = head
      .slice(0, inviteIdx)
      .filter((t): t is { kind: 'text'; text: string } => t.kind === 'text')
      .map((t) => t.text)
      .join('');
    const inviterIsSelf =
      beforeInviteQqs.length === 0 &&
      (/你$/u.test(beforeInviteText) || /你邀请/u.test(inviteTokenText));
    const inviter =
      beforeInviteQqs.at(-1)?.actor ?? (inviterIsSelf ? (me ?? undefined) : undefined);

    const inviteeQqs = head
      .slice(inviteIdx + 1, joinTokenIdx)
      .filter((t): t is { kind: 'qq'; actor: GroupInvitationActorRef } => t.kind === 'qq')
      .map((t) => t.actor);
    const afterInviteText =
      inviteTokenText.slice(inviteTokenText.indexOf('邀请') + 2) +
      head
        .slice(inviteIdx + 1, joinTokenIdx + 1)
        .filter((t): t is { kind: 'text'; text: string } => t.kind === 'text')
        .map((t) => t.text)
        .join('');
    const inviteeIsSelf =
      inviteeQqs.length === 0 && /你\s*加入了?群聊/u.test(afterInviteText) && Boolean(me);
    const invitees = inviteeQqs.length > 0 ? inviteeQqs : inviteeIsSelf && me ? [me] : [];

    if (invitees.length > 0) {
      return invitees.map((member) => ({
        member,
        joinedAt,
        method: 'invite' as const,
        ...(inviter && !sameActorRef(inviter, member) ? { inviter } : {}),
        ...(trailingApprover && !sameActorRef(trailingApprover, member)
          ? { approver: trailingApprover }
          : {}),
        source: 'grayTipXml' as const,
        msgSeq: options.msgSeq,
      }));
    }
  }

  // 形态 5：审批语义（如「<qq admin> 同意 <qq member> 加入了群聊」），绝不当作邀请
  const approveIdx = head.findIndex(
    (token, idx) => idx < joinTokenIdx && token.kind === 'text' && /同意|批准/u.test(token.text),
  );
  if (approveIdx >= 0) {
    const approvers = head.slice(0, approveIdx).filter((t) => t.kind === 'qq');
    const joined = head.slice(approveIdx + 1, joinTokenIdx).filter((t) => t.kind === 'qq');
    const approver = approvers.at(-1)?.actor;
    if (joined.length > 0) {
      return joined.map((item) => ({
        member: item.actor,
        joinedAt,
        method: 'approve' as const,
        ...(approver && !sameActorRef(approver, item.actor) ? { approver } : {}),
        source: 'grayTipXml' as const,
        msgSeq: options.msgSeq,
      }));
    }
  }

  // 形态 6：普通入群灰条（如「<qq member> 加入了群聊」或带尾部审核人）
  const beforeJoinQqs = head.slice(0, joinTokenIdx).filter((t) => t.kind === 'qq');
  if (beforeJoinQqs.length > 0) {
    return beforeJoinQqs.map((item) => ({
      member: item.actor,
      joinedAt,
      method: trailingApprover ? ('approve' as const) : ('unknown' as const),
      ...(trailingApprover && !sameActorRef(trailingApprover, item.actor)
        ? { approver: trailingApprover }
        : {}),
      source: 'grayTipXml' as const,
      msgSeq: options.msgSeq,
    }));
  }

  // 本人入群（如「你加入了群聊」）
  if (/你\s*加入了?群聊/u.test(joinText) && me) {
    return [
      {
        member: me,
        joinedAt,
        method: trailingApprover ? 'approve' : 'unknown',
        ...(trailingApprover && !sameActorRef(trailingApprover, me)
          ? { approver: trailingApprover }
          : {}),
        source: 'grayTipXml',
        msgSeq: options.msgSeq,
      },
    ];
  }

  return [];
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
      ...(memberUid && UID_RE.test(memberUid) ? { uid: memberUid } : {}),
      ...(memberUid && UIN_RE.test(memberUid) ? { uin: memberUid } : {}),
      ...(memberName ? { name: memberName } : {}),
    },
    joinedAt,
    method: hasApprover ? 'approve' : 'unknown',
    ...(hasApprover
      ? {
          approver: {
            ...(UID_RE.test(operatorUid!) ? { uid: operatorUid } : {}),
            ...(UIN_RE.test(operatorUid!) ? { uin: operatorUid } : {}),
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
      ...(UID_RE.test(memberUid) ? { uid: memberUid } : {}),
      ...(notice.operatedUser?.uin && UIN_RE.test(notice.operatedUser.uin)
        ? { uin: notice.operatedUser.uin }
        : {}),
      ...(notice.operatedUser?.nick?.trim() ? { name: notice.operatedUser.nick.trim() } : {}),
    },
    joinedAt,
    method: 'approve',
    ...(hasApprover
      ? {
          approver: {
            ...(UID_RE.test(approverUid!) ? { uid: approverUid } : {}),
            ...(notice.operatorUser?.uin && UIN_RE.test(notice.operatorUser.uin)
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
  const hasOp = Boolean(op && op !== uid && UID_RE.test(op));
  return {
    member: UID_RE.test(uid) ? { uid } : UIN_RE.test(uid) ? { uin: uid } : { name: uid },
    joinedAt: entry.at,
    method: entry.method,
    ...(entry.method === 'invite' && hasOp ? { inviter: { uid: op } } : {}),
    ...(entry.method === 'approve' && hasOp ? { approver: { uid: op } } : {}),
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
  canonicalKey(ref: GroupInvitationActorRef): string;
  resolvePerson(ref: GroupInvitationActorRef): GroupInvitationPerson;
  memberJoinTime(uidOrKey: string): number;
}

function createIdentityResolver(
  members: readonly GroupMember[],
  profiles: ReadonlyMap<string, ProfileNameHint>,
  self?: { uid?: string; uin?: string },
): IdentityResolver {
  const memberByUid = new Map<string, GroupMember>();
  const memberByUin = new Map<string, GroupMember>();
  const uidByUin = new Map<string, string>();
  const profileByUin = new Map<string, ProfileNameHint>();

  for (const m of members) {
    if (m.uid) memberByUid.set(m.uid, m);
    if (m.uin > 0n) {
      const uinStr = m.uin.toString();
      if (!memberByUin.has(uinStr) || m.memberFlag !== 1) memberByUin.set(uinStr, m);
      if (m.uid) uidByUin.set(uinStr, m.uid);
    }
  }
  for (const p of profiles.values()) {
    if (p.uin && UIN_RE.test(p.uin)) {
      profileByUin.set(p.uin, p);
      if (p.uid && !uidByUin.has(p.uin)) uidByUin.set(p.uin, p.uid);
    }
  }
  if (self?.uid && self?.uin && UID_RE.test(self.uid) && UIN_RE.test(self.uin)) {
    if (!uidByUin.has(self.uin)) uidByUin.set(self.uin, self.uid);
  }

  const normalize = (ref: GroupInvitationActorRef) => {
    const uid = ref.uid || (ref.uin ? uidByUin.get(ref.uin) : undefined) || '';
    const member =
      (uid ? memberByUid.get(uid) : undefined) ?? (ref.uin ? memberByUin.get(ref.uin) : undefined);
    const profile =
      (uid ? profiles.get(uid) : undefined) ?? (ref.uin ? profileByUin.get(ref.uin) : undefined);
    const resolvedUid = uid || member?.uid || profile?.uid || '';
    const resolvedUin =
      ref.uin ||
      (member && member.uin > 0n ? member.uin.toString() : '') ||
      profile?.uin ||
      (resolvedUid && self?.uid === resolvedUid ? self.uin || '' : '');
    return { uid: resolvedUid, uin: resolvedUin, member, profile };
  };

  return {
    canonicalKey(ref) {
      const { uid, uin } = normalize(ref);
      return uid || (uin ? `uin:${uin}` : `name:${ref.name?.trim() || 'unknown'}`);
    },
    resolvePerson(ref) {
      const { uid, uin, member, profile } = normalize(ref);
      const card = member?.card?.trim() || undefined;
      const remark = profile?.remark?.trim() || undefined;
      const nick = member?.nick?.trim() || profile?.nick?.trim() || ref.name?.trim() || undefined;
      const displayName = card || remark || nick || uin || uid || '未知成员';
      return {
        uid: uid || (uin ? `uin:${uin}` : ''),
        uin,
        displayName,
        ...(card ? { card } : {}),
        ...(remark ? { remark } : {}),
        ...(nick ? { nick } : {}),
        inGroup: Boolean(member && member.memberFlag !== 1),
      };
    },
    memberJoinTime(uidOrKey) {
      const member = memberByUid.get(uidOrKey);
      return member && member.memberFlag !== 1 && member.joinTime > 1 ? member.joinTime : 0;
    },
  };
}

/**
 * 合并来自灰条、群通知与实时记录的原始入群事件：
 * - 同一人 60 秒内的多条记录合并为一次入群（如灰条给邀请人 + 群通知给审批人）；
 * - 超过 60 秒视为重复入群，分别独立保留；
 * - 合并时绝不把审批人覆盖为邀请人，也不把邀请人覆盖为审批人。
 */
export function reconcileGroupJoinRecords(input: {
  events: readonly ParsedJoinEvent[];
  members: readonly GroupMember[];
  profiles: ReadonlyMap<string, ProfileNameHint>;
  self?: { uid?: string; uin?: string };
}): GroupJoinRecord[] {
  const resolver = createIdentityResolver(input.members, input.profiles, input.self);

  // 按时间升序聚簇同一人的同一次入群
  const sorted = [...input.events]
    .filter((event) => Number.isSafeInteger(event.joinedAt) && event.joinedAt > 1)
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
    const existing = list.find(
      (bucket) => Math.abs(bucket.joinedAt - event.joinedAt) <= JOIN_MERGE_WINDOW_SECONDS,
    );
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
      });
      continue;
    }
    existing.memberRef = mergeRef(existing.memberRef, event.member)!;
    const hadGrayTipXml = existing.sources.has('grayTipXml');
    existing.sources.add(event.source);
    if (!existing.msgSeq && event.msgSeq) existing.msgSeq = event.msgSeq;
    // 保留更精确的灰条时间戳
    if (event.source === 'grayTipXml' && !hadGrayTipXml) {
      existing.joinedAt = event.joinedAt;
    }
    if (event.inviter) {
      existing.inviterRef = mergeRef(existing.inviterRef, event.inviter);
    }
    if (event.approver) {
      existing.approverRef = mergeRef(existing.approverRef, event.approver);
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
    // 找出距离当前 joinTime 最近的一条（<= 60s）标记为当前入群
    let currentIdx = -1;
    let bestDelta = Infinity;
    if (currentJoinTime > 1) {
      list.forEach((bucket, index) => {
        const delta = Math.abs(bucket.joinedAt - currentJoinTime);
        if (delta <= JOIN_MERGE_WINDOW_SECONDS && delta < bestDelta) {
          bestDelta = delta;
          currentIdx = index;
        }
      });
    }
    list.forEach((bucket, index) => {
      const member = resolver.resolvePerson(bucket.memberRef);
      const inviter = bucket.inviterRef ? resolver.resolvePerson(bucket.inviterRef) : null;
      const approver = bucket.approverRef ? resolver.resolvePerson(bucket.approverRef) : null;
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
        isCurrentJoin: index === currentIdx,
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
      approver: GroupInvitationPerson | null;
      sources: Set<GroupJoinRecordSource>;
    }
  >();
  for (const record of records) {
    const key =
      record.member.uid ||
      (record.member.uin ? `uin:${record.member.uin}` : record.member.displayName);
    const existing = byInvitee.get(key);
    if (!existing) {
      byInvitee.set(key, {
        member: record.member,
        joinTimes: [record.joinedAt],
        approver: record.approver,
        sources: new Set(record.sources),
      });
    } else {
      existing.joinTimes.push(record.joinedAt);
      if (!existing.approver && record.approver) existing.approver = record.approver;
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
  members: readonly GroupMember[];
  profiles: ReadonlyMap<string, ProfileNameHint>;
  grayTipTableAvailable: boolean;
  self?: { uid?: string; uin?: string };
}): GroupMemberInvitationRelation {
  const resolver = createIdentityResolver(input.members, input.profiles, input.self);
  const targetMember = input.members.find((m) => m.uid === input.targetUid);
  const targetPerson = resolver.resolvePerson({
    uid: input.targetUid,
    ...(targetMember && targetMember.uin > 0n ? { uin: targetMember.uin.toString() } : {}),
  });
  const joinTime =
    targetMember && targetMember.memberFlag !== 1 && targetMember.joinTime > 1
      ? targetMember.joinTime
      : 0;

  const matchesTarget = (person: GroupInvitationPerson | null) =>
    Boolean(
      person &&
        ((person.uid && person.uid === targetPerson.uid) ||
          (person.uin && targetPerson.uin && person.uin === targetPerson.uin)),
    );

  const joinHistory = input.records.filter((record) => matchesTarget(record.member));
  const currentJoin =
    joinHistory.find((record) => record.isCurrentJoin) ??
    (joinTime <= 1 ? (joinHistory[0] ?? null) : null);

  const currentJoinStatus: GroupMemberInvitationRelation['currentJoinStatus'] =
    currentJoin?.method === 'invite'
      ? 'invited'
      : currentJoin?.method === 'approve'
        ? 'approved'
        : 'unknown';
  const missingCurrentJoinRecord = joinTime > 1 && !currentJoin;

  const outgoingRecords = input.records.filter(
    (record) => record.method === 'invite' && matchesTarget(record.inviter),
  );
  const invitedMembers = summarizeInvitees(outgoingRecords);

  return {
    groupCode: input.groupCode,
    target: { ...targetPerson, joinTime },
    currentJoinStatus,
    missingCurrentJoinRecord,
    currentJoin,
    joinHistory,
    invitedMembers,
    invitedCount: invitedMembers.length,
    invitedEventCount: outgoingRecords.length,
    grayTipTableAvailable: input.grayTipTableAvailable,
  };
}

/** 按整群汇总双向邀请关系概览（供群管理与群资料页使用）。 */
export function buildGroupInvitationOverview(input: {
  groupCode: string;
  records: readonly GroupJoinRecord[];
  members: readonly GroupMember[];
  grayTipTableAvailable: boolean;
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
    if (record.isCurrentJoin && record.member.uid) matchedActiveUids.add(record.member.uid);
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

  const activeMembers = input.members.filter((m) => m.uid && m.memberFlag !== 1);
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
  };
}
