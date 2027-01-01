import { createContext, useContext, type ReactNode } from 'react';
import type { MessageFontSizeEffect } from '@weq/codec';
import { QqTextLinks } from '../../components/QqTextLinks';
import { messageFontSeed, mixedFontSizeApplies } from '../../lib/messageFontSize';
import type { Conversation, Message, User } from './types';

export interface BubbleInsideTimeSlot {
  /** 实际渲染的时间及轻状态节点。 */
  node: ReactNode;
  /** 用于末行 inline 贴合占位的等宽时间文案（aria-hidden，不进入剪贴板或读屏）。 */
  spacerText: string;
  /** 是否含发送中/失败/排队状态图标（用于同步占位宽度）。 */
  hasStatusIcon: boolean;
  /** 纯悬停显示模式标记。 */
  hoverOnly: boolean;
}

export interface BubbleInsideSlots {
  /** 气泡内顶部发送者首行（群聊他人 + inside + 常规气泡）。 */
  header?: ReactNode;
  /** 气泡内右下角时间与轻状态。 */
  time?: BubbleInsideTimeSlot | null;
  /** 无底框媒体（纯图/视频/贴纸）右下角半透深色胶囊时间。 */
  mediaTimeOverlay?: ReactNode;
  /** 气泡内部底行贴表情胶囊。 */
  reactions?: ReactNode;
}

export const BubbleInsideSlotsContext = createContext<BubbleInsideSlots | null>(null);

export function renderBubbleInsideTimeInline(slot: BubbleInsideTimeSlot | null | undefined) {
  if (!slot) return null;
  return (
    <>
      <span className="weq-bubble-time-spacer" aria-hidden="true">
        {slot.hasStatusIcon ? <span className="weq-bubble-time-spacer-icon" /> : null}
        {slot.spacerText}
      </span>
      <span className={`weq-bubble-inside-time is-inline${slot.hoverOnly ? ' is-hover-only' : ''}`}>
        {slot.node}
      </span>
    </>
  );
}

export function renderBubbleInsideFooter(
  reactions: ReactNode | undefined,
  time: BubbleInsideTimeSlot | null | undefined,
) {
  if (!reactions && !time) return null;
  return (
    <div className="weq-bubble-inside-footer">
      {reactions}
      {time ? (
        <span className={`weq-bubble-inside-time${time.hoverOnly ? ' is-hover-only' : ''}`}>
          {time.node}
        </span>
      ) : null}
    </div>
  );
}

export type MessageRendererContext = {
  message: Message;
  conversation: Conversation;
  sender: User;
  mine: boolean;
  fontSize?: MessageFontSizeEffect;
};

export type MessageRenderer = {
  id: string;
  match: (context: MessageRendererContext) => boolean;
  render: (context: MessageRendererContext) => ReactNode;
  renderTrailing?: (context: MessageRendererContext) => ReactNode;
};

export type ComposeMessageRenderersOptions = {
  base?: MessageRenderer[];
  prepend?: MessageRenderer[];
  append?: MessageRenderer[];
};

function DefaultPlainMessageContent({
  message,
  fontSize,
}: {
  message: Message;
  fontSize?: MessageFontSizeEffect;
}) {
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

/**
 * 兜底渲染：把 body 当纯文本画出来。
 *
 * 只有「没被 qqMessageRenderer 认领」的消息会走到这里——unknown-only 但 body 非空、
 * emojiBounce、qqDynamic，以及将来新增的 codec 元素类型。真实的文本/媒体/卡片消息都由
 * qqMessageRenderer 处理。`message-content` 这个 class 必须保留：messageBubble 的
 * selectMessageContent() 靠它做长按选中。
 */
export function renderDefaultMessageContent(message: Message, fontSize?: MessageFontSizeEffect) {
  return <DefaultPlainMessageContent message={message} fontSize={fontSize} />;
}

export const defaultMessageRenderers: MessageRenderer[] = [
  {
    id: 'plain-text',
    match: () => true,
    render: ({ message, fontSize }) => renderDefaultMessageContent(message, fontSize),
  },
];

export function composeMessageRenderers({
  base = defaultMessageRenderers,
  prepend = [],
  append = [],
}: ComposeMessageRenderersOptions = {}): MessageRenderer[] {
  return [...prepend, ...base, ...append];
}
