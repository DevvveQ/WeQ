import type { ReactNode } from 'react';
import type { MessageFontSizeEffect } from '@weq/codec';
import { DefaultPlainMessageContent } from './DefaultPlainMessageContent';
import type { Conversation, Message, User } from './types';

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

/**
 * 兜底渲染器：只处理没有 qqMessageRenderer 认领的消息，
 * 保留 `message-content` 等 class 供消息选择与布局复用。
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
