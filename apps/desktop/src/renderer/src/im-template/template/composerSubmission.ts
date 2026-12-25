import { tokenToElement } from './draftElements';
import { parseMessageParts } from './emojiPacks';

export type ComposerSubmitOptions = {
  extraTokens?: string[];
  text?: string;
  keepBody?: boolean;
  omitQuote?: boolean;
  /** 允许仅包含引用且无正文时直接发裸引用，不再自动补一个空格。 */
  allowBareReply?: boolean;
  /** 单张图片或收藏表情以图文混排形态发出，套上一层消息气泡。 */
  wrapInBubble?: boolean;
};

/** 仅含单张图片或收藏表情且无引用、文本与其他附件时，支持套气泡发送。 */
export function canSendSingleMediaInBubble(input: {
  body: string;
  hasQuote?: boolean;
  hasSingleSend?: boolean;
  hasMediaAttachments?: boolean;
}): boolean {
  if (input.hasQuote || input.hasSingleSend || input.hasMediaAttachments || !input.body)
    return false;
  const parts = parseMessageParts(input.body);
  if (parts.length !== 1) return false;
  const part = parts[0]!;
  if (part.type === 'emoji') return part.item.kind === 'fav';
  if (part.type !== 'element') return false;
  const element = tokenToElement(part.raw) as { kind?: unknown } | null;
  return element?.kind === 'pic';
}

/** 提交时捕获正文与槽位；引用元素始终排在最前面，独立附件不带走正文。 */
export function composerSubmission(input: {
  body: string;
  singleToken: string | null;
  quoteToken: string | null;
  options?: ComposerSubmitOptions;
}) {
  const options = input.options ?? {};
  const quoteToken = !options.omitQuote && input.quoteToken ? input.quoteToken : null;
  const otherTokens = [
    ...(input.singleToken ? [input.singleToken] : []),
    ...(options.extraTokens ?? []),
  ];
  const text = input.singleToken ? '' : (options.text ?? input.body);
  // 默认仅引用时补一个普通空格以兼容全端（如 iOS QQ）；允许裸引用时直接发送引用元素。
  const quoteOnly = Boolean(!text && quoteToken && otherTokens.length === 0);
  const hasQuote = Boolean(quoteToken);
  const bodyPart = quoteOnly && !options.allowBareReply ? ' ' : text;
  const basePayload = `${quoteToken ?? ''}${bodyPart}${otherTokens.join('')}`;
  const payloadBody =
    options.wrapInBubble &&
    canSendSingleMediaInBubble({
      body: basePayload,
      hasQuote,
      hasSingleSend: Boolean(input.singleToken),
    })
      ? `${basePayload}\n`
      : basePayload;
  return {
    payloadBody,
    empty: !text && !quoteToken && otherTokens.length === 0,
    clearsBody: !input.singleToken && !options.keepBody,
  };
}
