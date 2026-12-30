import type { ConversationReadingPosition } from './conversationReadingPosition';

export const TIMELINE_MESSAGE_SELECTOR =
  '.message-line[data-message-id], .weq-system-message-row[data-message-id]';
export const TIMELINE_MESSAGE_LOCATED = 'weq:timeline-message-located';

export interface TimelineGeometry {
  id: string;
  top: number;
  bottom: number;
}
export interface ReadingRestoreOptions {
  ease?: boolean;
}

export type TimelineLocationResult = 'positioned' | 'unavailable' | 'cancelled';
export type TimelineLocationSettled = (result: TimelineLocationResult) => void;

export interface TimelineViewport {
  scrollRevision?(): number;
  distanceFromStart?(): number;
  olderLookaheadPx?(): number;
  isUserScrolling?(): boolean;
  isProgrammaticScroll?(): boolean;
  isScrollingToBottom?(): boolean;
  measureRows?(rows: Iterable<HTMLDivElement>, anchor?: HTMLDivElement | null): void;
  /** 拖拽自定义滚动条等在 rAF 内改写 scrollTop 后，同帧同步虚拟范围避免延后一帧白屏。 */
  syncScrollOffset?(): void;
  cancelScroll?(): void;
  capture?(): ConversationReadingPosition | undefined;
  hasMessage?(id: string): boolean;
  scrollTo(
    id: string,
    options?: {
      align?: 'start' | 'center' | 'end';
      flash?: boolean;
      focus?: boolean;
      onSettled?: TimelineLocationSettled;
    },
  ): boolean;
  restore(position: ConversationReadingPosition, options?: ReadingRestoreOptions): boolean;
  geometry(): TimelineGeometry[];
  offset(id: string): number | undefined;
  bottom(onCancelled?: () => void): void;
}

const viewports = new WeakMap<HTMLElement, TimelineViewport>();
export const timelineViewport = (element: HTMLElement) => viewports.get(element);
export function registerTimelineViewport(element: HTMLElement, viewport: TimelineViewport) {
  viewports.set(element, viewport);
  return () => {
    if (viewports.get(element) === viewport) viewports.delete(element);
  };
}

const messageIdAttribute = (id: string) =>
  `[data-message-id="${id.replace(
    /["\\]|[^\x20-\x7e\u0080-\uffff]/g,
    (character) => `\\${character.charCodeAt(0).toString(16)} `,
  )}"]`;

/** 只查目标节点；保留 DOM 顺序及原有的灰条／外层优先规则。 */
export function messageElement(
  scroll: HTMLElement,
  id: string,
  selector = '[data-message-id]',
): HTMLElement | undefined {
  if (id.includes('\0'))
    return [...scroll.querySelectorAll<HTMLElement>(selector)].find(
      (element) => element.dataset.messageId === id,
    );
  const targeted = selector.replaceAll('[data-message-id]', () => messageIdAttribute(id));
  return scroll.querySelector<HTMLElement>(targeted) ?? undefined;
}

/** 虚拟化只改变 DOM，不把已加载但未挂载的消息当成不存在。 */
export function revealTimelineMessage(
  scroll: HTMLElement,
  id: string,
  flash = false,
  onSettled?: TimelineLocationSettled,
): boolean {
  const viewport = timelineViewport(scroll);
  if (viewport) {
    if (!viewport.scrollTo(id, { align: 'center', flash, ...(onSettled && { onSettled }) }))
      return false;
  } else {
    const line = messageElement(scroll, id);
    if (!line) return false;
    line.scrollIntoView({ block: 'center' });
    if (flash) {
      line.classList.add('weq-reply-target-flash');
      setTimeout(() => line.classList.remove('weq-reply-target-flash'), 1600);
    }
    onSettled?.('positioned');
  }
  scroll.dispatchEvent(new Event(TIMELINE_MESSAGE_LOCATED, { bubbles: true }));
  return true;
}
