import type { Conversation, ConversationPreferences } from '../im-template/template/types';
import { sortConversationRows } from './conversationListOrder';
import { IS_MAC } from './target.shared';

export type ChatPaneShortcutAction = 'search' | 'cancel-quote';

export type MainViewShortcutAction =
  | 'prev-conversation'
  | 'next-conversation'
  | 'next-unread'
  | 'toggle-sidebar'
  | 'open-settings';

export interface KeyEventLike {
  key: string;
  code?: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  defaultPrevented?: boolean;
  isComposing?: boolean;
  keyCode?: number;
  repeat?: boolean;
  target?: EventTarget | null;
}

function isIgnoredKeyEvent(event: KeyEventLike): boolean {
  return Boolean(event.defaultPrevented || event.isComposing || event.keyCode === 229);
}

function hasPrimaryModifier(event: KeyEventLike, isMac: boolean): boolean {
  return isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
}

/**
 * 判断 contenteditable 聊天输入框是否处于多行态（含显式换行符、WeQ 换行标记、
 * 块级子元素或带正文的 `<br>`；忽略空编辑器的单个占位 `<br>`）。
 */
export function isMultiLineComposer(editor: Element): boolean {
  const text = editor.textContent ?? '';
  if (text.includes('\n')) return true;
  if (editor.querySelector('[data-weq-line-break], div, p')) return true;
  const breaks = editor.querySelectorAll('br');
  if (breaks.length > 1) return true;
  return breaks.length === 1 && text.trim().length > 0;
}

const NON_COMPOSER_EDITABLE =
  'input, textarea, select, [contenteditable]:not([contenteditable="false"])';

/**
 * 判断 Esc 关闭当前会话时是否应避让当前焦点控件：
 * - 当前会话自己的 `.composer-editor` 允许直接关闭会话（草稿保留）；
 * - 其余输入框/下拉框/可编辑区（如侧栏搜索、群成员搜索、全局搜索）保留自身 Esc 行为。
 */
export function shouldBlockConversationEscape(
  target: EventTarget | null | undefined,
  activeElement: Element | null | undefined,
  pane: HTMLElement | null | undefined,
): boolean {
  const ElementType =
    pane?.ownerDocument?.defaultView?.Element ??
    (typeof Element === 'undefined' ? undefined : Element);
  if (!ElementType) return false;
  const check = (node: unknown): boolean => {
    if (!(node instanceof ElementType)) return false;
    const editable = node.closest(NON_COMPOSER_EDITABLE);
    if (!editable) return false;
    const composer = node.closest('.composer-editor');
    return !(composer && pane?.contains(composer));
  };
  return check(target) || check(activeElement);
}

/**
 * Alt+Up/Down 与 Alt+Shift+Down 在下拉菜单、普通输入框以及多行草稿中保留原生行为；
 * 单行或空聊天输入框允许直接切换会话，兼顾键盘流与段落移动/选区扩展。
 */
export function shouldBlockAltArrow(target: EventTarget | null | undefined): boolean {
  if (typeof Element === 'undefined' || !(target instanceof Element)) return false;
  if (target.closest('select, [role="menu"], [role="listbox"], [role="combobox"]')) {
    return true;
  }
  const composerEditor = target.closest('.composer-editor');
  if (composerEditor) {
    return isMultiLineComposer(composerEditor);
  }
  return Boolean(target.closest('input, textarea, [contenteditable="true"]'));
}

export function matchChatPaneShortcut(
  event: KeyEventLike,
  isMac: boolean = IS_MAC,
): ChatPaneShortcutAction | null {
  if (isIgnoredKeyEvent(event) || event.repeat) return null;
  if (
    hasPrimaryModifier(event, isMac) &&
    !event.altKey &&
    !event.shiftKey &&
    event.key.toLowerCase() === 'f'
  ) {
    return 'search';
  }
  if (
    !event.metaKey &&
    !event.ctrlKey &&
    !event.altKey &&
    !event.shiftKey &&
    event.key === 'Escape'
  ) {
    return 'cancel-quote';
  }
  return null;
}

export function matchMainViewShortcut(
  event: KeyEventLike,
  isMac: boolean = IS_MAC,
): MainViewShortcutAction | null {
  if (isIgnoredKeyEvent(event) || event.repeat) return null;
  const primary = hasPrimaryModifier(event, isMac);

  if (primary && !event.altKey && !event.shiftKey) {
    if (event.key === '\\' || event.code === 'Backslash') return 'toggle-sidebar';
    if (event.key === ',' || event.code === 'Comma') return 'open-settings';
    return null;
  }

  if (event.altKey && !event.metaKey && !event.ctrlKey) {
    if (event.shiftKey && event.key === 'ArrowDown') {
      if (shouldBlockAltArrow(event.target)) return null;
      return 'next-unread';
    }
    if (!event.shiftKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
      if (shouldBlockAltArrow(event.target)) return null;
      return event.key === 'ArrowUp' ? 'prev-conversation' : 'next-conversation';
    }
  }

  return null;
}

/** 按当前可见排序取相邻可切换会话（跳过聚合入口，触顶/触底不循环回绕）。 */
export function adjacentSelectableConversation(
  conversations: readonly Conversation[],
  preferences: ConversationPreferences,
  activeId: string | null | undefined,
  delta: -1 | 1,
): Conversation | undefined {
  const ordered = sortConversationRows(conversations, preferences).filter(
    (row) => row.type !== 'merged',
  );
  if (!ordered.length) return undefined;
  const index = activeId ? ordered.findIndex((row) => row.id === activeId) : -1;
  if (index === -1) return delta > 0 ? ordered[0] : ordered[ordered.length - 1];
  const nextIndex = index + delta;
  if (nextIndex < 0 || nextIndex >= ordered.length) return undefined;
  return ordered[nextIndex];
}
