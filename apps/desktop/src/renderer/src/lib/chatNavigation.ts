import { createContext, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import { isDatalineUid } from '@weq/codec';
import type { Conversation, GroupConversation, User } from '../im-template/template/types';
import type { ProfilePerson } from '../hooks/useContactCard';
import type { ProfileShortcut } from './profileClick';

export type ProfileChatTarget =
  | {
      kind: 'direct';
      user: User;
      tempSourceGroupCode?: string;
      tempSourceGroupName?: string;
    }
  | { kind: 'group'; conversation: GroupConversation };
export const ChatNavigationContext = createContext<((target: ProfileChatTarget) => void) | null>(
  null,
);

export type ProfileShortcutTarget = ProfileChatTarget & {
  pokeGroupCode?: string;
  pokePeerId?: string;
};

/** 仅真人私聊（含自聊）提供对端标识，排除数据线、克隆与合成会话。 */
export function directPokePeerId(conversation?: Conversation | null): string | undefined {
  if (conversation?.type !== 'direct' || conversation.generated) return undefined;
  const peer = conversation.otherUser;
  if (
    peer.clone ||
    peer.identityLabel === '设备' ||
    conversation.id.startsWith('dataline:') ||
    isDatalineUid(peer.id)
  )
    return undefined;
  if (peer.identityLabel === 'QQ' && /^[1-9]\d{4,19}$/.test(peer.identityValue))
    return peer.identityValue;
  if (
    /^u_[A-Za-z0-9_-]+$/.test(peer.id) ||
    /^self:[1-9]\d{4,19}$/.test(peer.id) ||
    /^[1-9]\d{4,19}$/.test(peer.id)
  )
    return peer.id;
  return undefined;
}
export const ProfileChatShortcutContext = createContext<
  ((target: ProfileShortcutTarget) => ProfileShortcut | undefined) | null
>(null);

export const ProfilePreviewSourceContext = createContext<'member' | 'contact'>('member');
export const GroupSpeechPreviewContext = createContext<{
  open: (person: ProfilePerson, source: 'member' | 'contact', anchor?: HTMLElement) => void;
  close: (anchor?: HTMLElement) => void;
  anchored?: { anchor: HTMLElement; content: ReactNode };
} | null>(null);

export const GroupMessagePreviewContext = createContext<{
  open: (conversation: GroupConversation) => void;
  close: () => void;
  conversationId: string | null;
  content: ReactNode;
} | null>(null);

export const GroupHistoryNavigationContext = createContext<
  | ((group: { code: string; name: string }, anchor: { msgId: string; msgSeq: string }) => void)
  | null
>(null);

/** 主聊天内个人入口共用的头像右键菜单打开器；不提供时入口保持原有右键行为。 */
export type ChatAvatarMenuOpen = (
  event: ReactMouseEvent<Element>,
  user: User,
  anchor?: HTMLElement | null,
) => void;
export const ChatAvatarMenuContext = createContext<ChatAvatarMenuOpen | null>(null);

/** 主聊天向外登记当前可用的菜单打开器；只给同一会话的浮层使用。 */
export type ChatAvatarMenuHost = { current: ChatAvatarMenuOpen | null };
export const ChatAvatarMenuHostContext = createContext<ChatAvatarMenuHost | null>(null);
