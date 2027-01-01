import { useMemo } from 'react';
import type { StarOrbitNode, StarOrbitSelfIdentity } from '@weq/service/star-orbit';
import { GapMessagesModal } from '../../components/compose/GapMessagesModal';
import { groupAvatar, personAvatar } from '../../components/relationGraph/graphModel';
import type {
  Conversation,
  DirectConversation,
  GroupConversation,
  User,
} from '../../im-template/template/types';
import { createReplyPreviewIndex } from '../../lib/replyPreview';
import { trpc } from '../../trpc/client';
import { messageToTemplate } from '../workspace/messageProjection';
import { formatMonthZh } from './orbitMath';
import type { StarOrbitLocateTarget } from './types';

interface StarOrbitPreviewModalProps {
  self: StarOrbitSelfIdentity;
  node: StarOrbitNode;
  month: string;
  focusMessageId?: string;
  onClose: () => void;
  onLocateMessage?: (target: StarOrbitLocateTarget) => void;
}

export function StarOrbitPreviewModal({
  self,
  node,
  month,
  focusMessageId,
  onClose,
  onLocateMessage,
}: StarOrbitPreviewModalProps) {
  const previewQuery = trpc.account.starOrbit.monthPreview.useQuery(
    {
      kind: node.kind,
      targetId: node.targetId,
      month,
      limit: 100,
    },
    {
      refetchOnWindowFocus: false,
      staleTime: 60_000,
    },
  );

  const user = useMemo<User>(
    () => ({
      id: self.uid || `self:${self.uin || '0'}`,
      uid: self.uid || undefined,
      uin: self.uin || undefined,
      identityLabel: 'QQ',
      identityValue: self.uin || '',
      username: self.name || '我',
      displayName: self.name || '我',
      avatarUrl: self.uin ? personAvatar(self.uin) : null,
    }),
    [self.name, self.uid, self.uin],
  );

  const conversation = useMemo<Conversation>(() => {
    const nowIso = new Date().toISOString();
    if (node.kind === 'group') {
      const conv: GroupConversation = {
        id: `group:${node.targetId}`,
        type: 'group',
        directoryKind: 'qq',
        updatedAt: nowIso,
        lastMessage: null,
        otherUser: null,
        group: {
          id: node.targetId,
          name: node.name,
          identityLabel: '群号',
          identityValue: node.targetId,
          avatarUrl: groupAvatar(node.targetId),
          announcement: null,
          memberCount: 0,
          role: 'member',
        },
        members: [],
      };
      return conv;
    }
    const peerUser: User = {
      id: node.targetId,
      uid: node.targetId,
      uin: node.uin || undefined,
      identityLabel: 'QQ',
      identityValue: node.uin || node.targetId,
      username: node.name,
      displayName: node.name,
      avatarUrl: node.uin ? personAvatar(node.uin) : null,
      isFriend: true,
    };
    const conv: DirectConversation = {
      id: `c2c:${node.targetId}`,
      type: 'direct',
      directoryKind: 'qq',
      updatedAt: nowIso,
      lastMessage: null,
      otherUser: peerUser,
      group: null,
      members: [],
    };
    return conv;
  }, [node]);

  const messages = useMemo(() => {
    const items = previewQuery.data?.items ?? [];
    if (items.length === 0) return [];
    const replyIndex = createReplyPreviewIndex(items);
    return items.map((wire) =>
      messageToTemplate(wire, conversation, user, undefined, undefined, replyIndex),
    );
  }, [conversation, previewQuery.data?.items, user]);

  const deletedIds = useMemo(
    () => new Set(previewQuery.data?.deletedIds ?? []),
    [previewQuery.data?.deletedIds],
  );
  const hiddenIds = useMemo(
    () => new Set(previewQuery.data?.hiddenIds ?? []),
    [previewQuery.data?.hiddenIds],
  );

  return (
    <GapMessagesModal
      conversation={conversation}
      user={user}
      messages={messages}
      loading={previewQuery.isLoading}
      loadingMore={false}
      error={previewQuery.error ? previewQuery.error.message : null}
      hasMore={false}
      moreFailed={false}
      totalCount={messages.length}
      preview
      independent={false}
      showTimeDividers
      title={`${node.name} · ${formatMonthZh(month)}`}
      subtitle={`只读预览 · 最近 ${messages.length} 条当月记录`}
      emptyText="本月暂无可展示的消息记录。"
      focusMessageId={focusMessageId}
      deletedIds={deletedIds}
      hiddenIds={hiddenIds}
      onLoadMore={() => {}}
      onRetry={() => void previewQuery.refetch()}
      onClose={onClose}
      onLocateMessage={
        onLocateMessage
          ? (target) => {
              onClose();
              const seqCandidate =
                node.kind === 'group' ? target.seq : (target.index ?? target.seq);
              onLocateMessage({
                kind: node.kind,
                conv: node.targetId,
                msgId: target.msgId,
                msgSeq: seqCandidate != null ? String(seqCandidate) : undefined,
                sendTime:
                  target.sendTime != null && Number.isFinite(Number(target.sendTime))
                    ? Number(target.sendTime)
                    : undefined,
              });
            }
          : undefined
      }
    />
  );
}
