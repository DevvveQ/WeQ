import { create } from 'zustand';
import { createContext } from 'react';

export const TextMarkdownContext = createContext(false);

const MARKDOWN_BLOCK_PATTERN =
  /(?:^|\n) {0,3}(?:#{1,6}[ \t]+\S|[-*+][ \t]+\S|\d+\.[ \t]+\S|>[ \t]+\S|(?:```|~~~))/;
const MARKDOWN_SETEXT_PATTERN = /(?:^|\n)[^\n]*\S[^\n]*\n {0,3}(?:={3,}|-{3,})[ \t]*(?:\n|$)/;
const MARKDOWN_TABLE_PATTERN =
  /(?:^|\n)[^\n|]*\|[^\n]*\n {0,3}\|?[ \t]*:?-{3,}:?[ \t]*\|[ \t:|-]*(?:\n|$)/;
const MARKDOWN_INLINE_PATTERN =
  /\*\*[^\s*\n](?:[^*\n]*[^\s*\n])?\*\*|(?<![\w_])__[^\s_\n](?:[^_\n]*[^\s_\n])?__(?![\w_])|(?<![*\d])\*(?!\*)[^\s*\n](?:[^*\n]*[^\s*\n])?\*(?![*\d])|(?<![\w_])_[^\s_\n](?:[^_\n]*[^\s_\n])?_(?![\w_])|~~[^\s~\n](?:[^~\n]*[^\s~\n])?~~|==[^\s=\n](?:[^=\n]*[^\s=\n])?==|`[^`\n]*\S[^`\n]*`|!?\[[^\]\n]+\]\([^)\n]+\)/;

/** 廉价检测，避免给普通聊天文本启动 Markdown 渲染管线或展示无关切换按钮。 */
export function looksLikeMarkdown(text: string): boolean {
  const normalized = text.replace(/\r\n?/g, '\n');
  return (
    MARKDOWN_BLOCK_PATTERN.test(normalized) ||
    MARKDOWN_SETEXT_PATTERN.test(normalized) ||
    MARKDOWN_TABLE_PATTERN.test(normalized) ||
    MARKDOWN_INLINE_PATTERN.test(normalized)
  );
}

export function textMarkdownBody(
  elements: readonly { type?: string; data?: Record<string, unknown> }[],
): string | null {
  if (!elements.length || !elements.every((element) => element.type === 'text')) return null;
  const body = elements
    .map((element) => String(element.data?.textContent ?? ''))
    .join('')
    .replace(/\r\n?/g, '\n');
  return body.trim() ? body : null;
}

export function autoTextMarkdownBody(
  elements: readonly { type?: string; data?: Record<string, unknown> }[],
): string | null {
  const body = textMarkdownBody(elements);
  return body !== null && looksLikeMarkdown(body) ? body : null;
}

export function textMarkdownKey(message: { conversationId: string; id: string }): string {
  return JSON.stringify([message.conversationId, message.id]);
}

/** 仅保存本次打开期间的单条选择，不改变全局设置或消息内容。 */
export const useTextMarkdownStore = create<{
  modes: ReadonlyMap<string, boolean>;
  setRendered: (key: string, rendered: boolean) => void;
}>((set) => ({
  modes: new Map(),
  setRendered: (key, rendered) =>
    set((state) => {
      const modes = new Map(state.modes);
      modes.set(key, rendered);
      return { modes };
    }),
}));
