import { useContext } from 'react';
import type { EmptyMessageKind } from '@weq/service';
import type { Conversation, Message, User } from '../im-template/template/types';
import { GrayTipNamesContext } from '../lib/grayTipProfile';
import { EMPTY_MESSAGE_LABELS, resolveEmptyMessageSender } from './EmptyMessageTip.shared';
import { GrayTipPerson } from './GrayTipPerson';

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
  const fallbackNames = useContext(GrayTipNamesContext);
  const label = EMPTY_MESSAGE_LABELS[emptyKind] ?? EMPTY_MESSAGE_LABELS.unsupported;
  const sender = resolveEmptyMessageSender(emptyKind, message, conversation, user, fallbackNames);
  return (
    <div className="weq-graytip text-center text-xs py-2">
      {sender ? (
        <>
          <GrayTipPerson
            identities={sender.identities}
            name={sender.name}
            conversation={conversation}
            message={message}
            user={user}
          />
          <span>{` · ${label}`}</span>
        </>
      ) : (
        <span>{label}</span>
      )}
    </div>
  );
}
