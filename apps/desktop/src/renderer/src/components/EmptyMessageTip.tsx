import type { EmptyMessageKind } from '@weq/service';
import type { Conversation, Message, User } from '../im-template/template/types';
import { isSelfIdentity, selfIdentityValues } from '../lib/selfIdentity';

export const EMPTY_MESSAGE_LABELS: Record<EmptyMessageKind, string> = {
  placeholder: '无正文占位',
  recalled: '已撤回消息（无正文）',
  deleted: '已删除消息',
  unsupported: '暂未解析的消息',
};

export function EmptyMessageTip({
  emptyKind,
  message,
  conversation,
  user,
}: {
  emptyKind: EmptyMessageKind;
  message?: Message;
  conversation?: Conversation;
  user?: User;
}) {
  const label = EMPTY_MESSAGE_LABELS[emptyKind] ?? EMPTY_MESSAGE_LABELS.unsupported;
  let senderLabel = '';
  if (emptyKind !== 'deleted' && message?.senderUid) {
    const selfIds = new Set(selfIdentityValues(user));
    const mine = isSelfIdentity(selfIds, message.senderUid) || message.senderId === user?.id;
    if (mine) {
      senderLabel = '我';
    } else {
      const name =
        message.historicalSenderName ||
        message.sender?.displayName ||
        (conversation?.type === 'direct' ? conversation.otherUser.displayName : '');
      senderLabel = name;
    }
  }
  return (
    <div className="weq-graytip text-center text-xs py-2">
      <span>{senderLabel ? `${senderLabel} · ${label}` : label}</span>
    </div>
  );
}
