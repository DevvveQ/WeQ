import { useContext, type ReactElement } from 'react';
import type { MessageFontSizeEffect } from '@weq/codec';
import { QqTextLinks } from '../../components/QqTextLinks';
import { messageFontSeed, mixedFontSizeApplies } from '../../lib/messageFontSize';
import {
  BubbleInsideSlotsContext,
  renderBubbleInsideFooter,
  renderBubbleInsideTimeInline,
} from './messageBubbleSlots.shared';
import type { Message } from './types';

export function DefaultPlainMessageContent({
  message,
  fontSize,
}: {
  message: Message;
  fontSize?: MessageFontSizeEffect;
}): ReactElement {
  const slots = useContext(BubbleInsideSlotsContext);
  const effect = fontSize === 'mixed' && !mixedFontSizeApplies(message.body) ? undefined : fontSize;
  const textNode = (
    <QqTextLinks
      text={message.body}
      fontSize={effect}
      fontSeed={effect === 'mixed' ? messageFontSeed(message.body) : undefined}
    />
  );
  if (!slots || (!slots.header && !slots.time && !slots.reactions)) {
    return <span className="message-content qq-message-inline qq-text-run">{textNode}</span>;
  }
  const inlineTime = Boolean(slots.time && !slots.reactions);
  return (
    <div className="message-content qq-message-inline weq-has-inside-slots">
      {slots.header}
      <div className={`qq-message-body${inlineTime ? ' weq-inline-time-body' : ''}`}>
        <span className="qq-text-run">{textNode}</span>
        {inlineTime ? renderBubbleInsideTimeInline(slots.time) : null}
      </div>
      {renderBubbleInsideFooter(slots.reactions, inlineTime ? null : slots.time)}
    </div>
  );
}
