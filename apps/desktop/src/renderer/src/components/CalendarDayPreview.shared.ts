import type { CalendarTarget } from '@weq/service/conversation-calendar';
import type {
  Conversation,
  DirectConversation,
  GroupMember,
  User,
} from '../im-template/template/types';
import type { MessageRenderer } from '../im-template/template/messageRenderers';
import type { VirtualConversation } from '../lib/conversationDirectory';
import type { SenderProfile } from '../lib/messageSender';
import type { RecordMessageActions } from './search/recordMessageActions';
import { fallbackPreference, groupAvatarSrc } from '../views/workspace/identity';
import { sharedGroupConversation } from './ark/groupShareCard';
import { cloneChatConversation, cloneChatUser } from '../views/agentlab/cloneChatAdapter';

export interface CalendarPreviewContext {
  user: User;
  renderers: MessageRenderer[];
  conversations: readonly Conversation[];
  virtual: readonly VirtualConversation[];
  profileByUid: ReadonlyMap<string, SenderProfile>;
  botUids: Set<string>;
  resolveProfiles: (uids: readonly string[]) => void;
  groupMembers: (groupCode: string) => ReadonlyMap<string, GroupMember>;
  resolveGroupMembers: (groupCode: string, uids: string[]) => void;
  actionsFor?: (conversation: Conversation) => RecordMessageActions | undefined;
}

function buildDirectConversation(
  id: string,
  target: CalendarTarget,
  directoryKind: DirectConversation['directoryKind'],
  chatType: DirectConversation['chatType'],
  profile?: SenderProfile,
): DirectConversation {
  const displayName = profile?.remark || profile?.nick || target.name || target.conv;
  return {
    id,
    type: 'direct',
    directoryKind,
    chatType,
    otherUser: {
      id,
      uid: target.kind === 'c2c' || target.kind === 'official' ? target.conv : undefined,
      username: displayName,
      displayName,
      identityLabel: 'UID',
      identityValue: target.conv,
      avatarUrl: target.avatar,
    },
    group: null,
    members: [],
    updatedAt: '',
    preference: fallbackPreference,
    unreadCount: 0,
    lastMessage: null,
  };
}

export function conversationForCalendarTarget(
  target: CalendarTarget,
  conversations: readonly Conversation[],
  virtual: readonly VirtualConversation[],
  members?: ReadonlyMap<string, GroupMember>,
  profileByUid?: ReadonlyMap<string, SenderProfile>,
  essenceSeqs?: readonly string[],
): Conversation {
  if (target.kind === 'persona' || target.kind === 'cloneGroup' || target.kind === 'assistant') {
    const generatedKind =
      target.kind === 'persona' ? 'persona' : target.kind === 'cloneGroup' ? 'group' : 'assistant';
    const viewId =
      target.kind === 'assistant'
        ? `virtual:assistant:${target.conv}`
        : `virtual:${generatedKind}:${target.conv}`;
    const persona = virtual.find((row) => row.kind === 'persona' && row.ownerId === target.conv);
    const peer =
      target.kind === 'assistant'
        ? { ...cloneChatUser('assistant', 'WeQ 助手'), kind: 'bot' as const }
        : cloneChatUser(target.conv, target.name || target.conv, persona?.uin, true);
    return cloneChatConversation({
      target:
        target.kind === 'assistant'
          ? { kind: 'assistant', ownerId: 'assistant', sessionId: target.conv }
          : target.kind === 'persona'
            ? { kind: 'persona', ownerId: target.conv, sessionId: null }
            : { kind: 'group', ownerId: target.conv, sessionId: null },
      viewId,
      name: target.name || target.conv,
      peer: { ...peer, displayName: target.name || target.conv },
    });
  }

  if (target.kind === 'group') {
    const existing = conversations.find((item) => item.type === 'group' && item.id === target.conv);
    const base =
      existing && existing.type === 'group'
        ? existing
        : sharedGroupConversation({
            code: target.conv,
            name: target.name || target.conv,
            avatar: target.avatar ?? groupAvatarSrc(target.conv) ?? '',
          });
    const mergedMembers = new Map(base.members.map((member) => [member.id, member]));
    for (const member of members?.values() ?? []) mergedMembers.set(member.id, member);
    return {
      ...base,
      members: [...mergedMembers.values()],
      group: {
        ...base.group,
        essenceSeqs: essenceSeqs ? [...essenceSeqs] : base.group.essenceSeqs,
      },
    };
  }

  if (target.kind === 'service') {
    const id = `service:${target.conv}`;
    const existing = conversations.find((item) => item.type === 'direct' && item.id === id);
    return existing ?? buildDirectConversation(id, target, 'service', 'service');
  }

  if (target.kind === 'guild') {
    const id = `guild:${target.conv}`;
    const existing = conversations.find((item) => item.type === 'direct' && item.id === id);
    return existing ?? buildDirectConversation(id, target, 'guild', 'guild');
  }

  if (target.kind === 'official') {
    const existing = conversations.find(
      (item) => item.type === 'direct' && item.id === target.conv,
    );
    return existing ?? buildDirectConversation(target.conv, target, 'official', 'official');
  }

  const existing = conversations.find((item) => item.type === 'direct' && item.id === target.conv);
  if (existing) return existing;
  return buildDirectConversation(target.conv, target, 'qq', 'c2c', profileByUid?.get(target.conv));
}
