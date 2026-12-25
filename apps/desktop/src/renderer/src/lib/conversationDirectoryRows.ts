import { classifyChatType } from '@weq/codec';
import type { Conversation, User } from '../im-template/template/types';
import { resolveAvatar, avatarFromGroupCode } from './avatarResolver';
import { previewNodes, previewNodesToText } from './conversationPreview';
import { contactToConversation, groupDetailToConversation } from '../views/workspace/identity';
import type { GroupDetailWire, RecentContactWire, UserProfileWire } from '../views/workspace/types';

interface ProfileLike {
  nick?: string;
  remark?: string;
  qid?: string;
  uin?: string;
  avatarUrl?: string;
}
interface ArchivedSession {
  targetUid: string;
  targetUin?: string;
  chatType: string | number;
  sendTime: string;
  senderUid: string;
  preview?: unknown;
}
function isoTime(seconds: string): string {
  const value = Number(seconds);
  return new Date(Number.isFinite(value) && value > 0 ? value * 1000 : 0).toISOString();
}
export function archivedConversationRow(
  item: ArchivedSession,
  state: 'hidden' | 'deleted',
  profile?: ProfileLike,
  groupName?: string,
  previewOptions?: {
    selfIdentities?: ReadonlySet<string>;
    displayNames?: Pick<ReadonlyMap<string, string>, 'get'>;
  },
): Conversation {
  const group = classifyChatType(item.chatType) === 'group';
  const updatedAt = isoTime(item.sendTime);
  const nodes = previewNodes(
    item.preview ?? null,
    previewOptions?.selfIdentities,
    previewOptions?.displayNames,
  );
  const body = previewNodesToText(nodes) || null;
  const base = {
    id: item.targetUid,
    directoryKind: 'qq' as const,
    hidden: state === 'hidden',
    deleted: state === 'deleted',
    updatedAt,
    preference: { pinned: false, muted: false, blocked: false },
    unreadCount: 0,
    lastMessage: {
      id: `${state}:${item.targetUid}:${item.sendTime}`,
      senderId: item.senderUid,
      body,
      previewNodes: nodes.length ? nodes : null,
      createdAt: updatedAt,
    },
  };
  if (group)
    return {
      ...base,
      type: 'group',
      otherUser: null,
      group: {
        id: item.targetUid,
        name: groupName || item.targetUid,
        identityLabel: 'Group',
        identityValue: item.targetUid,
        avatarUrl: avatarFromGroupCode(item.targetUid),
        announcement: null,
        memberCount: 0,
        role: 'member',
      },
      members: [],
    };
  const uin = item.targetUin && item.targetUin !== '0' ? item.targetUin : profile?.uin;
  return {
    ...base,
    type: 'direct',
    chatType: item.chatType,
    otherUser: {
      id: item.targetUid,
      identityLabel: uin ? 'QQ' : 'UID',
      identityValue: uin || item.targetUid,
      username: item.targetUid,
      displayName: profile?.remark || profile?.nick || profile?.qid || uin || item.targetUid,
      kind: 'human',
      avatarUrl: resolveAvatar({ uin, profileAvatarUrl: profile?.avatarUrl }),
    },
    group: null,
    members: [],
  };
}
export function feedConversationRow(
  item: {
    id: string;
    name: string;
    uin?: string;
    avatarUrl?: string | null;
    sendTime: string;
    prompt: string | null;
    unreadCount?: number;
    directoryRead?: Conversation['directoryRead'];
  },
  kind: 'official' | 'service',
): Conversation {
  const id = kind === 'service' ? `service:${item.id}` : item.id;
  const updatedAt = isoTime(item.sendTime);
  return {
    id,
    directoryKind: kind,
    type: 'direct',
    chatType: kind === 'official' ? 103 : 118,
    otherUser: {
      id: item.id,
      identityLabel: kind === 'official' ? 'QQ' : 'AppID',
      identityValue: item.uin || item.id,
      username: item.id,
      displayName: item.name || item.id,
      avatarUrl: resolveAvatar({ uin: item.uin, profileAvatarUrl: item.avatarUrl }),
    },
    group: null,
    members: [],
    updatedAt,
    preference: { pinned: false, muted: false, blocked: false },
    unreadCount: item.unreadCount ?? 0,
    directoryRead: item.directoryRead,
    lastMessage: {
      id: `${id}:${item.sendTime}`,
      senderId: null,
      body: item.prompt,
      createdAt: updatedAt,
    },
  };
}
export function assistantConversationRow(item: {
  id: string;
  title: string;
  updatedAt: number;
  running?: boolean;
  preview?: string;
  draftPreview?: string;
  unreadCount?: number;
  directoryRead?: Conversation['directoryRead'];
}): Conversation {
  return {
    id: `assistant:${item.id}`,
    directoryKind: 'assistant',
    generated: { kind: 'assistant', ownerId: 'assistant', sessionId: item.id },
    draftPreview: item.draftPreview,
    type: 'direct',
    otherUser: {
      id: `assistant:${item.id}`,
      identityLabel: '助手',
      identityValue: '',
      username: item.title,
      displayName: item.title,
      avatarUrl: null,
    },
    group: null,
    members: [],
    updatedAt: new Date(item.updatedAt).toISOString(),
    preference: { pinned: false, muted: false, blocked: false },
    unreadCount: item.unreadCount ?? 0,
    directoryRead: item.directoryRead,
    lastMessage: {
      id: `assistant:${item.id}:preview`,
      senderId: null,
      body: item.preview || (item.running ? '正在回答…' : null),
      createdAt: new Date(item.updatedAt).toISOString(),
    },
  };
}
export function generatedAggregateRow(
  kind: 'clone' | 'assistant',
  rows: readonly Conversation[],
): Conversation {
  const latest = rows.reduce<Conversation | null>(
    (previous, row) =>
      !previous || Date.parse(row.updatedAt) > Date.parse(previous.updatedAt) ? row : previous,
    null,
  );
  const latestPreview = rows.reduce<Conversation | null>((previous, row) => {
    if (!row.lastMessage?.body) return previous;
    return !previous || Date.parse(row.updatedAt) > Date.parse(previous.updatedAt) ? row : previous;
  }, null);
  return {
    id: `merged:${kind}`,
    type: 'merged',
    mergedKind: kind,
    title: kind === 'clone' ? '克隆会话' : 'WeQ 助手会话',
    avatarUrl: null,
    otherUser: null,
    group: null,
    members: [],
    updatedAt: latest?.updatedAt ?? '',
    preference: { pinned: false, muted: false, blocked: false },
    unreadCount: rows.reduce((count, row) => count + (row.unreadCount ?? 0), 0),
    lastMessage:
      latestPreview?.type === 'direct'
        ? {
            id: `merged:${kind}:preview`,
            senderId: null,
            body: `${latestPreview.otherUser.displayName} · ${latestPreview.lastMessage?.body}`,
            createdAt: latestPreview.updatedAt,
          }
        : null,
  };
}

/**
 * 手机备份会话行：复用常规目录的 `contactToConversation` / `groupDetailToConversation`，
 * 备份只提供会话身份与最新预览，群名、昵称、头像和权限字段都来自当前账号本地目录。
 */
export function phoneBackupConversationRow(
  item: {
    backupId: string;
    chatUin: string;
    title: string;
    kind: 'group' | 'direct';
    peerUid: string;
    peerUin: string;
    lastTime: number;
    lastPreview: string;
    lastSenderName: string;
    sourceTag: string;
  },
  sources: {
    user: User;
    detail?: GroupDetailWire | null;
    profileByUid?: ReadonlyMap<string, UserProfileWire>;
    groupNameByCode?: ReadonlyMap<string, string>;
    botUids?: ReadonlySet<string>;
  },
): Conversation {
  const updatedAt = new Date((item.lastTime > 0 ? item.lastTime : 0) * 1000).toISOString();
  const preview = item.lastPreview || '';
  const body = item.lastSenderName ? `${item.lastSenderName}：${preview}` : preview || '[消息]';
  const isGroup = item.kind === 'group';
  const targetUid = isGroup ? item.peerUid || item.chatUin : item.peerUid || item.chatUin;
  const targetUin = isGroup
    ? item.peerUin || item.chatUin
    : item.peerUin || (/^\d+$/.test(item.chatUin) ? item.chatUin : '');
  const synthetic = {
    targetUid,
    targetUin,
    chatType: isGroup ? 2 : 1,
    targetDisplayName: item.title || item.chatUin,
    targetRemark: '',
    sendTime: String(item.lastTime || 0),
    senderUid: '',
    preview: null,
    notifyLevel: 0,
    tempSourceGroupCode: '0',
  } as unknown as RecentContactWire;
  const base = contactToConversation(
    synthetic,
    sources.user,
    (sources.groupNameByCode ?? new Map<string, string>()) as ReadonlyMap<string, string>,
    sources.botUids ?? new Set<string>(),
    new Map(),
    new Map(),
    (sources.profileByUid ?? new Map<string, UserProfileWire>()) as ReadonlyMap<
      string,
      Pick<UserProfileWire, 'nick' | 'remark'>
    >,
  );
  let row: Conversation = base ?? {
    id: item.chatUin,
    directoryKind: 'phoneBackup',
    sourceTag: item.sourceTag,
    type: 'direct',
    chatType: isGroup ? 2 : 1,
    otherUser: {
      id: targetUid,
      identityLabel: targetUin ? 'QQ' : 'UID',
      identityValue: targetUin || targetUid,
      username: targetUid,
      displayName: item.title || item.chatUin,
      avatarUrl: null,
    },
    group: null,
    members: [],
    updatedAt,
    preference: { pinned: false, muted: false, blocked: false },
    unreadCount: 0,
    lastMessage: null,
  };
  if (isGroup && sources.detail) {
    row = groupDetailToConversation(
      sources.detail,
      { ...row, type: 'group', group: row.type === 'group' ? row.group : null } as Conversation,
      sources.user,
    );
  }
  return {
    ...row,
    id: `phoneBackup:${item.backupId}:${item.chatUin}`,
    directoryKind: 'phoneBackup',
    sourceTag: item.sourceTag,
    updatedAt,
    preference: { pinned: false, muted: false, blocked: false },
    unreadCount: 0,
    lastMessage: {
      id: `phoneBackup:${item.backupId}:${item.chatUin}:last`,
      senderId: null,
      body,
      createdAt: updatedAt,
    },
  };
}
