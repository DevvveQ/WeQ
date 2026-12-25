/**
 * 手机备份会话查看面板：只读渲染解密后的 msgbackup 消息。
 *
 * 复用 ChatPane 的只读模式、标准消息渲染器、群资料面板与成员资料卡；备份只提供
 * 消息与会话身份，群资料 / 群成员 / 好友资料都走当前账号本地的常规查询。
 */

import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { History, RefreshCw } from 'lucide-react';
import { client, trpc } from '../trpc/client';
import { accountBinding } from '../lib/clientPreferences';
import { EmptyState } from './EmptyState';
import { MessageDeviceDirectoryContext } from './MessageProvenance.shared';
import { ChatPane } from '../im-template/template/chatPane';
import type { Conversation, GroupMember, Message, User } from '../im-template/template/types';
import type { RepeatElement } from '../lib/messageRepeat';
import type { MessageRenderer } from '../im-template/template/messageRenderers';
import { qqMessageRenderer } from './QqMessageContent.shared';
import { ConvContext } from '../state/messageContext';
import { MemberProfileCard } from './MemberProfileCard';
import { useGroupMemberResolver } from '../hooks/useGroupMemberResolver';
import type { GroupMemberLookup } from '../lib/groupMemberRefresh';
import type { GroupMemberWire } from '../../../main/ipc/serde';
import type {
  PhoneBackupConversationKind,
  PhoneBackupMessagesResult,
} from '../../../main/phone_backup';
import {
  fallbackPreference,
  groupAvatarSrc,
  groupDetailToConversation,
  groupMemberWireToMember,
  senderAvatarSrc,
} from '../views/workspace/identity';
import '../styles/phone-backup-pane.css';

const renderersDefault: MessageRenderer[] = [qqMessageRenderer];
const emptyDraft = () => {};
const noSend = async () => {
  throw new Error('手机备份只读，暂不支持发送消息');
};

function messageTime(seconds: string): string {
  const value = Number(seconds);
  if (!Number.isFinite(value) || value <= 0) return '';
  return new Date(value * 1000).toISOString();
}

function profileName(profile: {
  remark?: string;
  nick?: string;
  qid?: string;
  uin?: string;
  uid?: string;
}): string {
  const remark = typeof profile.remark === 'string' ? profile.remark.trim() : '';
  const nick = typeof profile.nick === 'string' ? profile.nick.trim() : '';
  const qid = typeof profile.qid === 'string' ? profile.qid.trim() : '';
  return remark || nick || qid || '';
}

export function PhoneBackupConversationPane({
  backupId,
  chatUin,
  kind: initialKind,
  peerUid: initialPeerUid,
  peerUin: initialPeerUin,
  title,
  sourceTag,
  user,
  onBack,
}: {
  backupId: string;
  chatUin: string;
  kind: PhoneBackupConversationKind;
  peerUid: string;
  peerUin: string;
  title: string;
  sourceTag: string;
  user: User;
  onBack: () => void;
}) {
  const binding = accountBinding();
  const [result, setResult] = useState<PhoneBackupMessagesResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const request = useRef(0);
  const key = `${backupId}:${chatUin}`;

  const load = useCallback(async () => {
    const version = ++request.current;
    setLoading(true);
    setError('');
    try {
      const data = await client.phoneBackup.messages.query({
        backupId,
        chatUin,
        ...(binding ?? {}),
      });
      if (version !== request.current) return;
      setResult(data);
    } catch (reason) {
      if (version !== request.current) return;
      setResult(null);
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      if (version === request.current) setLoading(false);
    }
  }, [backupId, chatUin, binding]);

  useEffect(() => {
    setResult(null);
    void load();
    return () => {
      request.current += 1;
    };
  }, [key, load]);

  const summary = result?.conversation;
  const isGroup = (summary?.kind ?? initialKind) === 'group';
  const peerUid = summary?.peerUid || initialPeerUid;
  const peerUin = summary?.peerUin || initialPeerUin;
  const effectiveTitle = summary?.title || title;
  const canUseLocalAccount =
    Boolean(binding) && (!result?.record.ownerUin || result.record.ownerUin === user.identityValue);
  const groupCode = isGroup ? chatUin : '';
  const canQueryGroup = isGroup && canUseLocalAccount && /^\d+$/.test(groupCode);

  const groupDetail = trpc.account.getGroupDetail.useQuery(
    { ...(binding ?? {}), groupCode: groupCode || '0' },
    {
      enabled: canQueryGroup,
      staleTime: 5000,
      refetchOnWindowFocus: false,
    },
  );
  const groupLevelInfo = trpc.account.getGroupMemberLevelInfo.useQuery(
    { ...(binding ?? {}), groupCode: groupCode || '0' },
    {
      enabled: canQueryGroup,
      staleTime: 30_000,
      refetchOnWindowFocus: false,
    },
  );
  const botUidList = trpc.account.botUids.useQuery(undefined, {
    enabled: canQueryGroup,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });
  const directByUid = trpc.account.getProfile.useQuery(
    { uid: peerUid, ...(binding ?? {}) },
    {
      enabled: !isGroup && canUseLocalAccount && Boolean(binding) && /^u_/i.test(peerUid),
      staleTime: 30_000,
      refetchOnWindowFocus: false,
    },
  );
  const directByUin = trpc.account.getProfileByUin.useQuery(
    { uin: peerUin, ...(binding ?? {}) },
    {
      enabled:
        !isGroup &&
        canUseLocalAccount &&
        Boolean(binding) &&
        !/^u_/i.test(peerUid) &&
        /^\d+$/.test(peerUin),
      staleTime: 30_000,
      refetchOnWindowFocus: false,
    },
  );
  const directProfile = directByUid.data ?? directByUin.data ?? null;

  const conversation = useMemo<Conversation>(() => {
    if (isGroup) {
      const fallback: Conversation = {
        id: groupCode || chatUin,
        directoryKind: 'phoneBackup',
        sourceTag,
        type: 'group',
        updatedAt: '',
        otherUser: null,
        group: {
          id: groupCode || chatUin,
          name: effectiveTitle || groupCode || chatUin,
          identityLabel: 'Group',
          identityValue: groupCode || chatUin,
          avatarUrl: groupAvatarSrc(groupCode || chatUin),
          announcement: null,
          memberCount: 0,
          role: 'member',
          listed: false,
          membershipKnown: false,
          roleKnown: false,
        },
        members: [],
        preference: fallbackPreference,
        unreadCount: 0,
        lastMessage: null,
      };
      if (!groupDetail.data) return fallback;
      return {
        ...groupDetailToConversation(groupDetail.data, fallback, user),
        directoryKind: 'phoneBackup',
        sourceTag,
      };
    }
    const uid = directProfile?.uid || peerUid;
    const uin = (directProfile?.uin && String(directProfile.uin)) || peerUin;
    const displayName = profileName(directProfile ?? {}) || effectiveTitle || uin || uid || chatUin;
    const otherUser: User = {
      id: uid || uin || chatUin,
      ...(uid ? { uid } : {}),
      identityLabel: uin && uin !== '0' ? 'QQ' : 'UID',
      identityValue: uin && uin !== '0' ? uin : uid || chatUin,
      username: uid || uin || chatUin,
      displayName,
      avatarUrl:
        (uin && uin !== '0' ? senderAvatarSrc(uin) : null) || directProfile?.avatarUrl || null,
      ...(directProfile?.signature ? { signature: directProfile.signature } : {}),
      ...(directProfile?.isFriend !== undefined ? { isFriend: directProfile.isFriend } : {}),
    };
    return {
      id: uid || uin || chatUin,
      directoryKind: 'phoneBackup',
      sourceTag,
      type: 'direct',
      chatType: 1,
      otherUser,
      group: null,
      members: [],
      updatedAt: '',
      preference: fallbackPreference,
      unreadCount: 0,
      lastMessage: null,
    };
  }, [
    isGroup,
    groupCode,
    chatUin,
    effectiveTitle,
    sourceTag,
    groupDetail.data,
    user,
    directProfile,
    peerUid,
    peerUin,
  ]);

  const levelConfigs = useMemo(
    () =>
      (groupLevelInfo.data?.levelConfigs ?? []).map((item) => ({
        level: item.level,
        levelName: item.levelName,
      })),
    [groupLevelInfo.data],
  );
  const botUids = useMemo(() => new Set(botUidList.data ?? []), [botUidList.data]);
  const mapGroupRosterMember = useCallback(
    (member: GroupMemberWire): GroupMember =>
      groupMemberWireToMember(member, {
        ownerUid: groupDetail.data?.ownerUid,
        levelConfigs,
        botUids,
        profileByUid: new Map(),
      }),
    [groupDetail.data?.ownerUid, levelConfigs, botUids],
  );

  const memberLookup = useMemo<GroupMemberLookup<GroupMemberWire>>(
    () =>
      async ({ groupCode: targetGroup, identities }) => {
        if (!identities.length) return [];
        const byUin = /^\d+$/.test(identities[0] ?? '');
        return byUin
          ? await client.account.getGroupMembersByUins.query({
              groupCode: targetGroup,
              uins: identities,
              historyFallback: true,
            })
          : await client.account.getGroupMembersByUids.query({
              groupCode: targetGroup,
              uids: identities,
              historyFallback: true,
            });
      },
    [],
  );
  const { missingMembers, resolveMembers } = useGroupMemberResolver<GroupMemberWire>(
    0,
    memberLookup,
  );
  useEffect(() => {
    if (!isGroup || !canQueryGroup || !result) return;
    const identities = new Set<string>();
    for (const message of result.messages) {
      if (message.senderUid) identities.add(message.senderUid);
      if (message.senderUin) identities.add(message.senderUin);
    }
    if (identities.size > 0) resolveMembers(groupCode, identities, new Set(), () => true);
  }, [isGroup, canQueryGroup, result, groupCode, resolveMembers]);

  const resolvedMembers = useMemo(() => {
    const map = new Map<string, GroupMember>();
    for (const wire of Object.values(missingMembers[groupCode] ?? {})) {
      const member = mapGroupRosterMember(wire);
      map.set(member.id, member);
      if (member.uin && member.uin !== '0') map.set(member.uin, member);
    }
    return map;
  }, [missingMembers, groupCode, mapGroupRosterMember]);

  const [memberCard, setMemberCard] = useState<{
    member: User;
    anchor: { x: number; y: number };
    groupCode?: string;
    groupName?: string;
  } | null>(null);
  const openGroupMember = useCallback(
    (member: User, anchor: { x: number; y: number }) => {
      setMemberCard({
        member,
        anchor,
        ...(isGroup
          ? {
              groupCode,
              groupName:
                conversation.type === 'group'
                  ? conversation.group.remark?.trim() || conversation.group.name || effectiveTitle
                  : effectiveTitle,
            }
          : {}),
      });
    },
    [isGroup, groupCode, conversation, effectiveTitle],
  );

  const messages = useMemo<Message[]>(() => {
    if (!result) return [];
    const peer = conversation.type === 'direct' ? conversation.otherUser : null;
    return result.messages.map((row) => {
      const mine =
        Boolean(row.senderUid && result.ownerUid && row.senderUid === result.ownerUid) ||
        Boolean(row.senderUin && result.ownerUin && row.senderUin === result.ownerUin);
      const member = mine
        ? undefined
        : (resolvedMembers.get(row.senderUid) ?? resolvedMembers.get(row.senderUin));
      const senderUid = member?.uid || row.senderUid;
      const senderUin = member?.uin || row.senderUin;
      const displayName = mine
        ? user.displayName
        : member?.displayName ||
          (peer ? peer.displayName : '') ||
          row.senderName ||
          senderUin ||
          senderUid ||
          '未知';
      const sender: User = mine
        ? user
        : member
          ? { ...member }
          : peer
            ? { ...peer }
            : {
                id: senderUid || senderUin || 'unknown',
                ...(senderUid ? { uid: senderUid } : {}),
                identityLabel: senderUin && senderUin !== '0' ? 'QQ' : 'UID',
                identityValue: senderUin && senderUin !== '0' ? senderUin : senderUid || 'unknown',
                username: senderUid || senderUin || 'unknown',
                displayName,
                avatarUrl: senderUin ? senderAvatarSrc(senderUin) : null,
              };
      if (!mine && !member && !peer) {
        sender.displayName = displayName;
      }
      return {
        id: row.msgId,
        msgId: row.msgId,
        msgSeq: row.msgSeq,
        msgRandom: row.msgRandom,
        conversationId: conversation.id,
        body: row.body,
        senderId: sender.id,
        sender,
        ...(senderUid ? { senderUid } : {}),
        createdAt: messageTime(row.sendTime),
        qqElements: row.elements as RepeatElement[],
      };
    });
  }, [result, conversation, resolvedMembers, user]);

  const providerConv = isGroup ? groupCode || chatUin : '';
  const parentDeviceDirectory = useContext(MessageDeviceDirectoryContext);
  const phoneBackupDeviceDirectory = useMemo(
    () => ({ ...parentDeviceDirectory, allowLocalSendType: false }),
    [parentDeviceDirectory],
  );

  return (
    <>
      <MessageDeviceDirectoryContext.Provider value={phoneBackupDeviceDirectory}>
        <ConvContext.Provider value={providerConv}>
          <ChatPane
            key={key}
            user={user}
            conversation={conversation}
            messages={messages}
            messageRenderers={renderersDefault}
            loading={loading && !result}
            loadError={error || undefined}
            composerVisible={false}
            readOnly
            sendAvailable={false}
            preference={undefined}
            draft=""
            onDraftChange={emptyDraft}
            onDraftClear={emptyDraft}
            onSend={noSend}
            onBack={onBack}
            atLatest
            onOpenGroupMember={openGroupMember}
            mapGroupRosterMember={canQueryGroup ? mapGroupRosterMember : undefined}
            profileLoading={groupDetail.isLoading}
            headerActions={
              sourceTag ? (
                <span className="weq-phone-backup-pane-tag" title={`来自手机备份：${sourceTag}`}>
                  <History size={13} aria-hidden />
                  {sourceTag}
                </span>
              ) : null
            }
            timelineNotice={
              error ? (
                <button
                  type="button"
                  className="icon-button"
                  aria-label="重新读取备份消息"
                  title="重新读取备份消息"
                  onClick={() => void load()}
                >
                  <RefreshCw size={16} aria-hidden />
                </button>
              ) : null
            }
            emptyTimeline={
              !loading && result && messages.length === 0 ? (
                <EmptyState
                  title="这个会话没有消息"
                  body="这份手机备份里的该会话表为空。"
                  icon={<History />}
                />
              ) : undefined
            }
          />
        </ConvContext.Provider>
      </MessageDeviceDirectoryContext.Provider>
      {memberCard ? (
        <MemberProfileCard
          key={`${memberCard.member.id}:${memberCard.groupCode ?? ''}`}
          member={memberCard.member}
          anchor={memberCard.anchor}
          groupCode={memberCard.groupCode}
          groupName={memberCard.groupName}
          onClose={() => setMemberCard(null)}
        />
      ) : null}
    </>
  );
}
