import {
  PLACEHOLDER_FORWARD_NICK,
  isOfficialBotTitleDisplay,
  isPlaceholderForwardSender,
  resolveGroupBotPresentation,
} from '@weq/codec';
import type { ForwardSupplementMeta } from '@weq/service';
import type { Conversation, GroupMember, User } from '../im-template/template/types';
import { avatarFromUin } from './avatarResolver';
import {
  forwardSupplementProtectedAvatarUrl,
  forwardSupplementProtectedSenderId,
  forwardSupplementSenderDisplayName,
  isForwardSupplementSenderProtected,
} from './forwardSupplementUi';
import { isMineMessage } from './messageDirection';
import { displayGroupMemberName } from '../im-template/template/user';
import { isMemberUin } from './groupMemberRefresh';
import { groupProfileMismatch } from './profileQuery';
import { CONVERSATION_WINDOW_LIMIT } from './conversationWindowCache';

type SenderMessage = {
  senderUid: string;
  senderUin: string;
  sendTime?: string | number;
  elements: readonly unknown[];
  forwardSupplement?: ForwardSupplementMeta;
  senderName?: string;
};
export interface SenderProfile {
  uid?: string;
  uin?: string;
  remark?: string | null;
  nick?: string | null;
  extInfo?: { botType?: number };
}
export type MemberUinLookup = (uin: string) => GroupMember | undefined;

/** 导入历史的发送者可能只有 QQ 号。 */
export function senderUinsWithoutUid(
  messages: readonly Pick<SenderMessage, 'senderUid' | 'senderUin' | 'forwardSupplement'>[],
) {
  return messages.flatMap((message) => {
    const { senderUid, senderUin } = message;
    if (
      isForwardSupplementSenderProtected(message) ||
      isPlaceholderForwardSender(senderUid, senderUin)
    ) {
      return [];
    }
    return !senderUid && isMemberUin(senderUin) ? [senderUin] : [];
  });
}

function memberNumber(member: GroupMember) {
  return member.uin ?? member.identityValue;
}

/** 仅供同一批只读成员快照使用。没有 UID 时才建索引，号码指向多个 UID 则不认领。 */
export function createMemberUinLookup(members: ReadonlyMap<string, GroupMember>): MemberUinLookup {
  let index: Map<string, GroupMember | null> | undefined;
  return (uin) => {
    if (!index) {
      index = new Map();
      for (const member of members.values()) {
        const key = memberNumber(member);
        if (!isMemberUin(key)) continue;
        const prior = index.get(key);
        if (prior === undefined) index.set(key, member);
        else if (prior && prior.id !== member.id) index.set(key, null);
      }
    }
    return index.get(uin) ?? undefined;
  };
}

function memberByUin(
  members: ReadonlyMap<string, GroupMember> | undefined,
  uin: string,
): GroupMember | undefined {
  let match: GroupMember | undefined;
  for (const member of members?.values() ?? []) {
    if (memberNumber(member) !== uin) continue;
    if (match && match.id !== member.id) return;
    match = member;
  }
  return match;
}

/** 消息标题和引用框使用同一身份。已有 UID 不按号码借用别人的群名片，缺号档仍可按 UID 识别。 */
export function groupSenderIdentity(
  senderUid: string,
  senderUin: string,
  user: User,
  memberMap?: ReadonlyMap<string, GroupMember>,
  profiles?: ReadonlyMap<string, SenderProfile>,
  lookupByUin?: MemberUinLookup,
) {
  const hasNumber = isMemberUin(senderUin);
  const uid = senderUid === '0' || senderUid === senderUin ? '' : senderUid;
  const isMine = hasNumber
    ? senderUin === user.identityValue && (!uid || !user.uid || uid === user.uid)
    : Boolean(uid && uid === user.uid);
  const selfConflict = Boolean(
    uid &&
      user.uid &&
      hasNumber &&
      isMemberUin(user.identityValue) &&
      (uid === user.uid) !== (senderUin === user.identityValue),
  );
  const key = uid || (isMine ? user.uid : undefined);
  const candidate = key
    ? memberMap?.get(key)
    : hasNumber
      ? lookupByUin
        ? lookupByUin(senderUin)
        : memberByUin(memberMap, senderUin)
      : undefined;
  const number = candidate && memberNumber(candidate);
  const wrongMember = Boolean(
    candidate && groupProfileMismatch(key ?? '', senderUin, { uid: candidate.id, uin: number }),
  );
  const member = selfConflict || wrongMember ? undefined : candidate;
  const profileUid = key || member?.id;
  const cached = profileUid ? profiles?.get(profileUid) : undefined;
  const wrongProfile = groupProfileMismatch(
    profileUid ?? '',
    hasNumber ? senderUin : number,
    cached,
  );
  // 成员号码冲突时，不从只有 UID 的资料重建备注。明确与本条号码一致的本地资料仍能用。
  const profile =
    selfConflict || wrongProfile || (wrongMember && cached?.uin !== senderUin) ? undefined : cached;
  const remark = (!wrongProfile ? member?.remark?.trim() : undefined) || profile?.remark?.trim();
  const nick = member?.nick?.trim() || profile?.nick?.trim();
  const name =
    member?.card?.trim() && member.displayName
      ? member.displayName
      : displayGroupMemberName(
          member?.card,
          remark,
          nick,
          !wrongProfile && member?.displayName !== senderUin ? (member?.displayName ?? '') : '',
        );
  return {
    member,
    profile,
    remark,
    nick,
    name,
    isMine,
    conflict: selfConflict || wrongMember || wrongProfile,
  };
}

function groupBotIdentity(
  message: SenderMessage,
  identity: ReturnType<typeof groupSenderIdentity>,
) {
  const { member, profile, conflict, isMine } = identity;
  const titleDisplay = member?.titleDisplay;
  const type = profile?.extInfo?.botType;
  const profileType = type ?? member?.botProfileType;
  const stale =
    type !== undefined && member?.botProfileType !== undefined && type !== member.botProfileType;
  const officialBotTitle = isOfficialBotTitleDisplay(titleDisplay);
  if (profileType === undefined && !officialBotTitle) return { titleDisplay, bot: false };
  // 当前群身份与资料不证明上次入群的发言。当时的称谓由消息自己的历史姓名选项决定。
  const sent = Number(message.sendTime);
  const joined = member?.joinedAt ? Date.parse(member.joinedAt) / 1000 : 0;
  if (
    conflict ||
    stale ||
    isMine ||
    !message.senderUid ||
    /^\d/.test(message.senderUid) ||
    !Number.isSafeInteger(sent) ||
    sent <= 0 ||
    (joined > 1 && sent < joined)
  ) {
    return { titleDisplay: officialBotTitle ? undefined : titleDisplay, bot: false };
  }
  // 消息与名册可能都没有号码。只在身份和入群时间核对后才采用同 UID 的资料号。
  const botUin = isMemberUin(message.senderUin)
    ? message.senderUin
    : member?.uin && isMemberUin(member.uin)
      ? member.uin
      : profile?.uin && isMemberUin(profile.uin)
        ? profile.uin
        : undefined;
  const presentation = resolveGroupBotPresentation({
    profileType,
    titleDisplay,
    uin: botUin,
  });
  // 全局名录包含其他群的身份和弱线索，不能据此给本群历史消息挂角标。
  const marked = presentation.evidence.includes('profile');
  if (!marked && !officialBotTitle) return { titleDisplay, bot: false };
  return {
    titleDisplay,
    botUin,
    botProfileType: profileType,
    bot: Boolean(marked && !presentation.conflict),
  };
}

/** 名片携带的云端名称不能覆盖会话中的本地名称。 */
export function localProfileUser(user: User, profile?: SenderProfile): User & SenderProfile {
  if (!profile) return user;
  return {
    ...user,
    remark: profile.remark,
    nick: profile.nick,
    displayName: profile.remark?.trim() || profile.nick?.trim() || user.identityValue || user.id,
  };
}

/** 群聊保留自己的群名片与等级；兼容只带 QQ 号的发送者。 */
export function messageSender(
  message: SenderMessage,
  conversation: Conversation,
  user: User,
  memberMap?: ReadonlyMap<string, GroupMember>,
  _botUids?: ReadonlySet<string>,
  profiles?: ReadonlyMap<string, SenderProfile>,
  lookupByUin?: MemberUinLookup,
): User {
  const supplementName = message.forwardSupplement
    ? forwardSupplementSenderDisplayName(message)
    : '';
  if (message.forwardSupplement && isForwardSupplementSenderProtected(message)) {
    const displayName = supplementName || PLACEHOLDER_FORWARD_NICK;
    return {
      id: forwardSupplementProtectedSenderId(message.forwardSupplement, displayName),
      identityLabel: 'ID',
      identityValue: '',
      username: '',
      displayName,
      avatarUrl: forwardSupplementProtectedAvatarUrl(message.forwardSupplement),
      kind: 'human',
    };
  }
  if (conversation.type === 'group') {
    const identity = groupSenderIdentity(
      message.senderUid,
      message.senderUin,
      user,
      memberMap,
      profiles,
      lookupByUin,
    );
    const { member, remark, nick, name, isMine } = identity;
    const { titleDisplay, botProfileType, botUin, bot } = groupBotIdentity(message, identity);
    const badges =
      isOfficialBotTitleDisplay(member?.titleDisplay) && titleDisplay === undefined
        ? undefined
        : member;
    return {
      id: isMine ? user.id : message.senderUid || `sender:${message.senderUin}`,
      uin: isMine
        ? (user.uin ?? (user.identityLabel === 'QQ' ? user.identityValue : undefined))
        : isMemberUin(message.senderUin)
          ? message.senderUin
          : (botUin ?? (member?.uin && isMemberUin(member.uin) ? member.uin : undefined)),
      identityLabel: isMine
        ? user.identityLabel
        : message.senderUin && message.senderUin !== '0'
          ? 'QQ'
          : 'UID',
      identityValue: isMine
        ? user.identityValue
        : message.senderUin && message.senderUin !== '0'
          ? message.senderUin
          : message.senderUid,
      username: isMine ? user.username : message.senderUid || message.senderUin,
      card: member?.card,
      remark,
      nick,
      displayName:
        name ||
        (isMine
          ? user.displayName
          : supplementName ||
            (isMemberUin(message.senderUin) ? message.senderUin : message.senderUid || 'Member')),
      avatarUrl: isMine ? user.avatarUrl : member?.avatarUrl || avatarFromUin(message.senderUin),
      kind: bot ? 'bot' : 'human',
      botProfileType,
      role: badges?.role,
      titleDisplay,
      customTitle: badges?.customTitle,
      levelName: badges?.levelName,
      memberLevel: badges?.memberLevel,
    } as User;
  }
  if (isMineMessage(message, conversation, user)) return user;
  if (conversation.type !== 'direct') return user;
  const peer = conversation.otherUser;
  return localProfileUser(peer, profiles?.get(peer.uid || peer.id));
}

/** 乐观消息也使用群身份，但保留账号自身的稳定 senderId。 */
export function optimisticMessageSender(
  conversation: Conversation,
  user: User,
  members: ReadonlyMap<string, GroupMember>,
  lookupByUin?: MemberUinLookup,
): User {
  return messageSender(
    { senderUid: user.uid ?? user.id, senderUin: user.identityValue, elements: [] },
    conversation,
    user,
    members,
    undefined,
    undefined,
    lookupByUin,
  );
}

/** 展示快照仅用于解析历史发言人，不能当作当前群成员名单。 */
export function mergeMessageMembers<T extends { uid: string }>(
  previous: readonly T[],
  updates: readonly T[],
): T[] {
  return Array.from(
    new Map([...previous, ...updates].map((member) => [member.uid, member])).values(),
  );
}

const INACTIVE_SENDER_MEMBER_LIMIT = 6_000;

/** 当前聊天和打开的记录仍可用旧名片。其余群按最近使用顺序留存。 */
export function rememberSenderMemberPages<T extends { uid: string }>(
  previous: ReadonlyMap<string, readonly T[]>,
  activeGroup: string,
  updates: readonly T[],
  openGroups: readonly string[],
): ReadonlyMap<string, readonly T[]> {
  const pinned = new Set([activeGroup, ...openGroups]);
  let next: Map<string, readonly T[]> | undefined;
  const cached = previous.get(activeGroup);
  const updated = updates.length ? mergeMessageMembers(cached ?? [], updates) : cached;
  if (activeGroup && updated) {
    next = new Map(previous);
    next.delete(activeGroup);
    next.set(activeGroup, updated);
  }
  let inactiveRows = 0;
  for (const [group, members] of next ?? previous) {
    if (!pinned.has(group)) inactiveRows += members.length;
  }
  for (const [group, members] of next ?? previous) {
    if (
      (next ?? previous).size <= CONVERSATION_WINDOW_LIMIT &&
      inactiveRows <= INACTIVE_SENDER_MEMBER_LIMIT
    )
      break;
    if (pinned.has(group)) continue;
    next ??= new Map(previous);
    next.delete(group);
    inactiveRows -= members.length;
  }
  return next ?? previous;
}
