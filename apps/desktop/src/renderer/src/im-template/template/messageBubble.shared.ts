import { isChatVideoAttachment } from '@weq/service/message-filter';
import {
  shouldShowBubbleAvatar,
  type BubbleAvatarAlign,
  type BubbleLayoutPreferenceValues,
} from '../../lib/bubbleLayoutPreferences';
import { parseFlashShareCode } from '../../lib/flashShare';
import { isLegacyShareLocationText } from '../../components/QqShareLocation.shared';
import type { MessageGroupPosition } from './chatTimelineModel';
import type { Message } from './types';

export const COLLAPSE_LONG_MESSAGE_HEIGHT_PX = 440;
export const COLLAPSE_LONG_MESSAGE_THRESHOLD_PX = 520;

export type BubbleContentKind = 'bubble' | 'borderless-media' | 'standalone-card';

const BORDERLESS_MEDIA_TYPES = new Set(['pic', 'video', 'mface', 'bubbleVideo', 'emojiBounce']);
const STANDALONE_CARD_TYPES = new Set([
  'ark',
  'wallet',
  'shareLocation',
  'qqDynamic',
  'multiMsg',
  'structLongMsg',
  'ptt',
]);
const INLINE_FACE_SUBTYPES = new Set([1, 2]);

function elementText(element: { type?: string; data?: Record<string, unknown> }): string {
  const value = element.data?.textContent;
  return typeof value === 'string' ? value : '';
}

function isFlashTransferMarkdown(element: {
  type?: string;
  data?: Record<string, unknown>;
}): boolean {
  if (element.type !== 'markdown') return false;
  const info = element.data?.flashTransferInfo;
  return Boolean(info && typeof info === 'object' && Object.keys(info as object).length > 0);
}

function isStandaloneTextCard(element: { type?: string; data?: Record<string, unknown> }): boolean {
  if (element.type !== 'text') return false;
  const text = elementText(element);
  return parseFlashShareCode(text) !== null || isLegacyShareLocationText(text);
}

/**
 * 与 `QqMessageContent` 分支对齐：判定当前消息是否拥有常规气泡底框，
 * 还是无底框纯媒体（纯图/视频/贴纸）或独立卡片/语音条。
 */
export function classifyBubbleContentKind(
  message: Pick<Message, 'body' | 'qqElements'>,
): BubbleContentKind {
  const elements = message.qqElements;
  if (!elements || elements.length === 0) return 'bubble';

  let hasReply = false;
  const body: Array<{ type?: string; data?: Record<string, unknown> }> = [];
  for (const el of elements) {
    if (!el) continue;
    if (el.type === 'reply') {
      hasReply = true;
      continue;
    }
    if (el.type === 'text' && elementText(el).length === 0) continue;
    body.push(el);
  }
  if (hasReply || body.length === 0) return 'bubble';

  // 与 QqMessageContent.filterLegacyFallbackElements 一致：单枚商城表情/位置共享附带兼容文案仍归为单一元素。
  let effective = body;
  if (body.length > 1) {
    const mfaceItems = body.filter((el) => el.type === 'mface');
    if (
      mfaceItems.length === 1 &&
      body.every((el) => el.type === 'mface' || (el.type === 'text' && !isStandaloneTextCard(el)))
    ) {
      const mface = mfaceItems[0]!.data ?? {};
      const rawName = String(mface.faceName || mface.faceText || '').trim();
      const bareName = rawName.replace(/^\[|\]$/g, '').trim();
      const labels = new Set(['[动画表情]', '[商城表情]']);
      if (rawName) labels.add(rawName);
      if (bareName) {
        labels.add(bareName);
        labels.add(`[${bareName}]`);
      }
      if (body.every((el) => el.type !== 'text' || labels.has(elementText(el).trim()))) {
        effective = mfaceItems;
      }
    } else {
      const shareItems = body.filter((el) => el.type === 'shareLocation');
      if (shareItems.length === 1) {
        const shareText = String(shareItems[0]!.data?.shareLocationText ?? '').trim();
        if (
          body.every(
            (el) =>
              el.type === 'shareLocation' ||
              (el.type === 'text' &&
                (isLegacyShareLocationText(elementText(el)) ||
                  (shareText !== '' && elementText(el).trim() === shareText) ||
                  elementText(el).trim() === '发起了位置共享')),
          )
        ) {
          effective = shareItems;
        }
      }
    }
  }

  if (effective.length !== 1) return 'bubble';
  const lone = effective[0]!;
  if (!lone.type) return 'bubble';
  if (
    STANDALONE_CARD_TYPES.has(lone.type) ||
    isFlashTransferMarkdown(lone) ||
    isStandaloneTextCard(lone)
  ) {
    return 'standalone-card';
  }
  if (BORDERLESS_MEDIA_TYPES.has(lone.type) || isChatVideoAttachment(lone)) {
    return 'borderless-media';
  }
  if (lone.type === 'face') {
    return INLINE_FACE_SUBTYPES.has(Number(lone.data?.subType)) ? 'bubble' : 'borderless-media';
  }
  return 'bubble';
}

export interface BubbleLayoutState {
  showAvatar: boolean;
  avatarAlign: BubbleAvatarAlign;
  /** 本行是否在原位渲染头像（分组时 top 放首行，bottom 放末行）。 */
  renderAvatarOnRow: boolean;
  /** 群聊他人昵称（含头衔/等级）是否移入气泡内首行。 */
  senderNameInside: boolean;
  /** 气泡内昵称模式下，群聊己方气泡隐藏外侧冗余昵称行。 */
  hideOutsideOwnGroupName: boolean;
  /** 是否将时间（及发送轻状态）从外侧移入气泡内。 */
  timeInside: boolean;
  /** 气泡内时间的呈现模式。 */
  timeInsideMode: 'none' | 'bubble' | 'media' | 'collapsed';
  /** 是否将贴表情胶囊移入气泡内部底行。 */
  reactionsInside: boolean;
}

/**
 * 汇总 7 项气泡排布设置与全部降级边界（装扮气泡回退外置、无底框纯媒体、折叠长消息、自定义渲染器等）。
 */
export function resolveBubbleLayoutState({
  preferences,
  conversationType,
  mine,
  visualMine,
  align,
  variant,
  metaPlacement,
  dressed,
  isCustomRenderer,
  contentKind,
  groupPosition,
  senderNameVisible,
  hasGroupBadge,
  alwaysShowSenderName,
  isLongMessageCollapsed,
  hasReactions,
}: {
  preferences: BubbleLayoutPreferenceValues;
  conversationType: string;
  mine: boolean;
  visualMine: boolean;
  align: 'auto' | 'start';
  variant: 'timeline' | 'compact' | 'plain';
  metaPlacement: 'side' | 'heading';
  dressed: boolean;
  isCustomRenderer: boolean;
  contentKind: BubbleContentKind;
  groupPosition?: MessageGroupPosition;
  senderNameVisible: boolean;
  hasGroupBadge: boolean;
  alwaysShowSenderName?: boolean;
  isLongMessageCollapsed: boolean;
  hasReactions: boolean;
}): BubbleLayoutState {
  const showAvatar =
    variant === 'plain' || align === 'start'
      ? true
      : shouldShowBubbleAvatar({
          scope: preferences.bubbleAvatarScope,
          mine: visualMine,
          conversationType,
        });
  const avatarAlign: BubbleAvatarAlign =
    variant === 'plain' ? 'top' : preferences.bubbleAvatarAlign;
  const renderAvatarOnRow = !showAvatar
    ? false
    : !groupPosition
      ? true
      : avatarAlign === 'bottom'
        ? groupPosition === 'last'
        : groupPosition === 'first';

  const groupContinuation = groupPosition === 'middle' || groupPosition === 'last';
  const insideLayoutAllowed = !dressed && variant !== 'plain' && !isCustomRenderer;

  const senderNameInside =
    insideLayoutAllowed &&
    preferences.bubbleSenderNamePlacement === 'inside' &&
    align !== 'start' &&
    conversationType === 'group' &&
    !mine &&
    !groupContinuation &&
    contentKind === 'bubble' &&
    (senderNameVisible || hasGroupBadge);

  const hideOutsideOwnGroupName =
    !dressed &&
    variant !== 'plain' &&
    align !== 'start' &&
    !alwaysShowSenderName &&
    preferences.bubbleSenderNamePlacement === 'inside' &&
    conversationType === 'group' &&
    mine &&
    !groupContinuation;

  const timeInside =
    insideLayoutAllowed &&
    preferences.messageTimePlacement === 'inside' &&
    metaPlacement === 'side' &&
    (contentKind === 'bubble' || contentKind === 'borderless-media');

  const timeInsideMode: BubbleLayoutState['timeInsideMode'] = !timeInside
    ? 'none'
    : isLongMessageCollapsed
      ? 'collapsed'
      : contentKind === 'borderless-media'
        ? 'media'
        : 'bubble';

  const reactionsInside =
    insideLayoutAllowed &&
    preferences.reactionPlacement === 'inside' &&
    contentKind === 'bubble' &&
    !isLongMessageCollapsed &&
    hasReactions;

  return {
    showAvatar,
    avatarAlign,
    renderAvatarOnRow,
    senderNameInside,
    hideOutsideOwnGroupName,
    timeInside,
    timeInsideMode,
    reactionsInside,
  };
}

const SAFE_SHORT_TEXT_MAX_LINES = 14;
const SAFE_SHORT_TEXT_CHARS_PER_LINE = 10;
const SAFE_SHORT_FACE_MAX_COUNT = 8;

/**
 * 快速判断一条消息是否可能超过自动折叠高度阈值（520px）。
 *
 * 绝大多数聊天消息是简短纯文本（几十个字以内、无媒体/卡片/引用/Markdown 块），
 * 即使在最窄移动端气泡和大字号下也不可能超过 520px；跳过这些消息的折叠包装、
 * 同步 `scrollHeight` 测量与 `ResizeObserver` 订阅，可大幅降低快滚挂载热路径开销。
 */
function exceedsShortTextLineLimit(text: string, state: { lines: number; units: number }): boolean {
  if (!text) return false;
  if (text.includes('```') || text.includes('![')) return true;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 10) {
      state.lines++;
      state.units = 0;
      if (state.lines > SAFE_SHORT_TEXT_MAX_LINES) return true;
      continue;
    }
    if (code === 13 || (code >= 0xdc00 && code <= 0xdfff)) continue;
    const width = code <= 0x7f ? 0.55 : 1;
    state.units += width;
    if (state.units > SAFE_SHORT_TEXT_CHARS_PER_LINE) {
      state.lines++;
      state.units = width;
      if (state.lines > SAFE_SHORT_TEXT_MAX_LINES) return true;
    }
  }
  return false;
}

export function mayExceedLongMessageThreshold(
  message: Pick<Message, 'body' | 'qqElements' | 'flashPhotoPlaceholder' | 'decoration'>,
): boolean {
  if (message.flashPhotoPlaceholder) return true;
  if (message.decoration?.fontSizeRaw && message.decoration.fontSizeRaw > 0) return true;

  const elements = message.qqElements;
  if (elements && elements.length > 0) {
    let faceCount = 0;
    const elementTextState = { lines: 1, units: 0 };
    for (let i = 0; i < elements.length; i++) {
      const element = elements[i]!;
      const type = element.type;
      if (type === 'text' || type === 'at') {
        const text =
          typeof element.data?.textContent === 'string'
            ? element.data.textContent
            : typeof element.data?.content === 'string'
              ? element.data.content
              : typeof element.data?.text === 'string'
                ? element.data.text
                : '';
        if (text && exceedsShortTextLineLimit(text, elementTextState)) return true;
        continue;
      }
      if (type === 'face') {
        const subType = Number(element.data?.subType);
        const isInline = subType === 1 || subType === 2;
        // 非内联超级/大表情单枚可达 256px，与其他元素组合或多枚叠加时保守进入测高。
        if (!isInline && elements.length > 1) return true;
        faceCount++;
        if (faceCount > SAFE_SHORT_FACE_MAX_COUNT) return true;
        continue;
      }
      return true;
    }
  }

  // 保守按最窄列宽 10 个全角字符估算行数，超限即早退，避免扫描整段长文。
  return exceedsShortTextLineLimit(message.body, { lines: 1, units: 0 });
}

type SharedObserverPool = {
  observer: ResizeObserver;
  listeners: Map<Element, Set<() => void>>;
};

const sharedCollapseObservers = new WeakMap<typeof ResizeObserver, SharedObserverPool>();

function getSharedCollapseObserver(Ctor: typeof ResizeObserver): SharedObserverPool {
  let pool = sharedCollapseObservers.get(Ctor);
  if (pool) return pool;
  const listeners = new Map<Element, Set<() => void>>();
  const observer = new Ctor((entries) => {
    const pending = new Set<() => void>();
    if (entries.length === 0) {
      for (const callbacks of listeners.values()) {
        for (const cb of callbacks) pending.add(cb);
      }
    } else {
      for (const entry of entries) {
        const callbacks = listeners.get(entry.target);
        if (!callbacks) continue;
        for (const cb of callbacks) pending.add(cb);
      }
    }
    for (const cb of pending) cb();
  });
  pool = { observer, listeners };
  sharedCollapseObservers.set(Ctor, pool);
  return pool;
}

/**
 * 复用单窗口共享的 `ResizeObserver` 监听长消息容器与其首子节点，
 * 避免快速滚动挂载多条图文/长文消息时每行重复创建与销毁独立的 `ResizeObserver`。
 */
export function observeLongMessageElement(
  element: Element,
  onResize: () => void,
): { syncChild: () => void; disconnect: () => void } {
  const Ctor = element.ownerDocument?.defaultView?.ResizeObserver ?? globalThis.ResizeObserver;
  if (typeof Ctor === 'undefined') {
    return { syncChild: () => {}, disconnect: () => {} };
  }
  const pool = getSharedCollapseObserver(Ctor);
  const watch = (target: Element) => {
    let set = pool.listeners.get(target);
    if (!set) {
      set = new Set();
      pool.listeners.set(target, set);
      pool.observer.observe(target);
    }
    set.add(onResize);
  };
  const unwatch = (target: Element) => {
    const set = pool.listeners.get(target);
    if (!set) return;
    set.delete(onResize);
    if (set.size === 0) {
      pool.listeners.delete(target);
      pool.observer.unobserve(target);
    }
  };
  let observedChild: Element | null = null;
  const syncChild = () => {
    const nextChild = element.firstElementChild;
    if (nextChild === observedChild) return;
    if (observedChild) unwatch(observedChild);
    observedChild = nextChild;
    if (observedChild) watch(observedChild);
  };
  watch(element);
  syncChild();
  return {
    syncChild,
    disconnect: () => {
      unwatch(element);
      if (observedChild) {
        unwatch(observedChild);
        observedChild = null;
      }
    },
  };
}
