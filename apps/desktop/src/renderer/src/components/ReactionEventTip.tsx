import { useContext } from 'react';
import type { Conversation, Message, User } from '../im-template/template/types';
import { createGrayTipNameResolver, GrayTipNamesContext } from '../lib/grayTipProfile';
import { isSelfIdentity, SELF_LABEL, selfIdentityValues } from '../lib/selfIdentity';
import { ReplyJumpContext } from '../state/messageContext';
import { FaceEmoji } from './FaceEmoji';
import { GrayTipPerson } from './GrayTipPerson';

export interface ReactionEventTipData {
  id: number;
  groupCode: string;
  targetSeq: number;
  emojiCode: string;
  operatorUid: string;
  added: boolean;
  eventTime: number;
  targetSenderUid: string;
  targetSenderUin: string;
  targetIsSelf: boolean;
}

function isOpaqueFallback(value: string): boolean {
  return !value || value === 'Member' || value.startsWith('u_');
}

export function ReactionEventTip({
  data,
  conversation,
  message,
  user,
}: {
  data: ReactionEventTipData;
  conversation?: Conversation;
  message?: Message;
  user?: User;
}) {
  const jumpToMessage = useContext(ReplyJumpContext);
  const fallbackNames = useContext(GrayTipNamesContext);
  const personName = createGrayTipNameResolver(conversation, message, user, fallbackNames);
  const selfIds = new Set(selfIdentityValues(user));

  const operatorUid = typeof data?.operatorUid === 'string' ? data.operatorUid.trim() : '';
  const operatorIsSelf = Boolean(operatorUid && isSelfIdentity(selfIds, operatorUid));
  const rawOperatorName = operatorUid
    ? operatorIsSelf
      ? SELF_LABEL
      : personName([operatorUid], [])
    : '';
  const operatorName = !isOpaqueFallback(rawOperatorName) ? rawOperatorName : '';

  const targetUid = typeof data?.targetSenderUid === 'string' ? data.targetSenderUid.trim() : '';
  const targetUin = typeof data?.targetSenderUin === 'string' ? data.targetSenderUin.trim() : '';
  const targetIdentities = [targetUid, targetUin].filter(Boolean);
  const targetIsSelf =
    Boolean(data?.targetIsSelf) ||
    targetIdentities.some((identity) => isSelfIdentity(selfIds, identity));
  const rawTargetName = targetIsSelf
    ? SELF_LABEL
    : targetIdentities.length
      ? personName(targetIdentities, [targetUin])
      : '';
  const targetName = !isOpaqueFallback(rawTargetName) ? rawTargetName : '';

  const targetSeq =
    Number.isSafeInteger(data?.targetSeq) && data.targetSeq > 0 ? data.targetSeq : 0;
  const emojiCode = typeof data?.emojiCode === 'string' ? data.emojiCode.trim() : '';
  const faceId = emojiCode ? Number(emojiCode) : Number.NaN;
  const emojiType = emojiCode.length > 3 ? 2 : 1;

  const messageLink = targetSeq ? (
    <button
      type="button"
      className="weq-graytip-accent weq-graytip-message-link"
      title="跳转到原消息"
      onClick={(event) => {
        event.stopPropagation();
        jumpToMessage({ seq: String(targetSeq) });
      }}
    >
      消息
    </button>
  ) : (
    <span>消息</span>
  );

  return (
    <div className="weq-graytip text-center text-xs py-2">
      {operatorName ? (
        <GrayTipPerson
          identities={operatorIsSelf ? selfIdentityValues(user) : [operatorUid]}
          name={operatorName}
          conversation={conversation}
          message={message}
          user={user}
        />
      ) : (
        <span>有人</span>
      )}
      {data?.added ? (
        <>
          <span>回应了</span>
          {targetName ? (
            <>
              <GrayTipPerson
                identities={targetIsSelf ? selfIdentityValues(user) : targetIdentities}
                name={targetName}
                conversation={conversation}
                message={message}
                user={user}
              />
              <span>的</span>
            </>
          ) : (
            <span>一条</span>
          )}
          {messageLink}
          <span>：</span>
        </>
      ) : (
        <>
          <span>取消了对</span>
          {targetName ? (
            <>
              <GrayTipPerson
                identities={targetIsSelf ? selfIdentityValues(user) : targetIdentities}
                name={targetName}
                conversation={conversation}
                message={message}
                user={user}
              />
              <span>的</span>
            </>
          ) : (
            <span>一条</span>
          )}
          {messageLink}
          <span>的回应：</span>
        </>
      )}
      {emojiCode && Number.isInteger(faceId) && faceId >= 0 ? (
        <FaceEmoji element={{ faceId, emojiType }} size="1.25em" className="inline align-middle" />
      ) : emojiCode ? (
        <span>{emojiCode}</span>
      ) : null}
    </div>
  );
}
