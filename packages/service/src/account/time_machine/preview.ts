/**
 * 消息单行摘要提取：复用 `plainContentText` 并将多媒体、引用、灰条压缩为可读单行文本。
 */

import type { Element } from '@weq/codec';
import { classifyLocalEmptyMessage } from '../../common/empty_message';
import { plainContentText } from '../../common/message_plain_text';
import { toRenderElements, type RenderElement } from '../msg_view';

const DEFAULT_MAX_CHARS = 96;

function normalizeSingleLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function truncatePreview(text: string, maxChars = DEFAULT_MAX_CHARS): string {
  const cleaned = normalizeSingleLine(text);
  if (!cleaned) return '';
  const chars = Array.from(cleaned);
  if (chars.length <= maxChars) return cleaned;
  return `${chars
    .slice(0, maxChars - 1)
    .join('')
    .trimEnd()}…`;
}

export function renderElementsPreviewText(
  elements: readonly RenderElement[],
  msgType?: bigint,
  subType?: bigint,
  maxChars = DEFAULT_MAX_CHARS,
): string {
  if (elements.length > 0) {
    const raw = plainContentText(elements);
    const truncated = truncatePreview(raw, maxChars);
    if (truncated) return truncated;
  }
  if (msgType !== undefined && subType !== undefined) {
    const emptyKind = classifyLocalEmptyMessage(msgType, subType);
    if (emptyKind === 'placeholder') return '[系统/已撤回消息]';
    if (emptyKind === 'syncPlaceholder') return '[同步占位消息]';
  }
  return '[消息]';
}

export function elementsPreviewText(
  elements: Element[],
  msgType?: bigint,
  subType?: bigint,
  maxChars = DEFAULT_MAX_CHARS,
): string {
  const rendered = elements.length > 0 ? toRenderElements(elements) : [];
  return renderElementsPreviewText(rendered, msgType, subType, maxChars);
}
