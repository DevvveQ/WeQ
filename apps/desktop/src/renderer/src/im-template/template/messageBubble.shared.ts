import type { Message } from './types';

export const COLLAPSE_LONG_MESSAGE_HEIGHT_PX = 440;
export const COLLAPSE_LONG_MESSAGE_THRESHOLD_PX = 520;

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
