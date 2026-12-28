import { Component, type ReactNode, type RefObject } from 'react';
import { allowsLayoutMotion } from '../../lib/layoutMotion';
import { surfaceMotionTiming } from '../../lib/surfaceMotion';

type Snapshot = { layer: HTMLDivElement; frame: HTMLDivElement; scrollTop: number };
type Props = {
  scope: string;
  active: boolean;
  waiting: boolean;
  scrollRef: RefObject<HTMLDivElement | null>;
  contentRef: RefObject<HTMLDivElement | null>;
  children: ReactNode;
};
const timing = {
  duration: surfaceMotionTiming.switch,
  easing: surfaceMotionTiming.easing,
  fill: 'both',
} as const;
const MAX_SNAPSHOT_NODES = 1200;
const MAX_SNAPSHOT_TEXT = 48 * 1024;
const MAX_MEASURED_ROWS = 240;
/** 旧会话静态快照最多停留 400ms，超时后退场让出新会话加载态，避免误导成旧内容残留。 */
const CONVERSATION_SNAPSHOT_MAX_WAIT_MS = 400;
const SNAPSHOT_FADE_FALLBACK_MS = surfaceMotionTiming.switch + 200;

/** 大卡片直接让出过渡，避免在 React 提交前复制任意大小的旧正文。 */
function fitsSnapshot(roots: readonly Element[]) {
  let nodes = 0;
  let text = 0;
  for (const root of roots) {
    const walker = root.ownerDocument.createTreeWalker(root);
    for (let node: Node | null = root; node; node = walker.nextNode()) {
      if (++nodes > MAX_SNAPSHOT_NODES) return false;
      text += node.nodeValue?.length ?? 0;
      if (node instanceof Element) for (const { value } of node.attributes) text += value.length;
      if (text > MAX_SNAPSHOT_TEXT) return false;
    }
  }
  return true;
}

// 位于按会话重挂载的媒体图库之外，才能在旧正文卸载前取到画面。
export class ConversationEntryTransition extends Component<Props> {
  private previousFrame?: Snapshot;
  private entering?: Animation;
  private leaving?: Animation;
  private waitTimer?: number;
  private fadeFallbackTimer?: number;
  private timerHost?: Pick<Window, 'setTimeout' | 'clearTimeout'>;
  private waitDeadline?: number;
  private expiring = false;

  override getSnapshotBeforeUpdate(previous: Props): Snapshot | null {
    const { active, scope, waiting, scrollRef, contentRef } = this.props;
    const scroll = scrollRef.current;
    if (
      !active ||
      !previous.active ||
      scope === previous.scope ||
      previous.waiting ||
      !waiting ||
      !scroll?.clientHeight
    )
      return null;
    const content = contentRef.current;
    const hasContent = Boolean(content && content.parentNode === scroll);
    const windowed = Boolean(hasContent && content?.classList.contains('is-windowed'));
    const visible: Element[] = [];
    if (hasContent && content) {
      if (content.children.length > MAX_MEASURED_ROWS) return null;
      const bounds = scroll.getBoundingClientRect();
      for (const row of content.children) {
        if (windowed && !row.classList.contains('weq-virtual-timeline-row')) continue;
        const rect = row.getBoundingClientRect();
        if (rect.height > 0 && rect.bottom > bounds.top && rect.top < bounds.bottom)
          visible.push(row);
      }
    }
    const children = [...scroll.children];
    if (
      !fitsSnapshot(
        hasContent ? [...children.filter((child) => child !== content), ...visible] : children,
      )
    )
      return null;

    const frame = scroll.cloneNode(false) as HTMLDivElement;
    frame.removeAttribute('tabindex');
    frame.removeAttribute('data-snapshot-conversation');
    frame.style.width = `${scroll.offsetWidth}px`;
    frame.style.height = `${scroll.offsetHeight}px`;
    for (const child of children) {
      if (hasContent && child === content) {
        // 仅复制与当前视口相交的行；短列表非虚拟化时同步过滤离屏行以减少深拷贝成本。
        const timeline = content.cloneNode(false) as HTMLDivElement;
        if (!windowed && visible.length) {
          const first = visible[0] as HTMLElement;
          const offset = first.offsetTop;
          if (offset > 0) timeline.style.paddingTop = `${offset}px`;
          if (content.offsetHeight > 0) timeline.style.minHeight = `${content.offsetHeight}px`;
        }
        for (const row of visible) timeline.appendChild(row.cloneNode(true));
        frame.append(timeline);
      } else {
        frame.append(child.cloneNode(true));
      }
    }
    for (const node of frame.querySelectorAll('[id], [data-message-id], [autofocus]')) {
      node.removeAttribute('id');
      node.removeAttribute('data-message-id');
      node.removeAttribute('autofocus');
    }
    // 静态画面不重新加载嵌入内容，也不启动旧会话的媒体。
    for (const embed of frame.querySelectorAll('iframe, object, embed')) embed.remove();
    for (const media of frame.querySelectorAll('audio, video')) {
      media.removeAttribute('autoplay');
      media.removeAttribute('src');
      for (const source of media.querySelectorAll('source, track')) source.remove();
    }
    const layer = scroll.ownerDocument.createElement('div');
    layer.className = 'weq-conversation-snapshot';
    layer.inert = true;
    layer.setAttribute('aria-hidden', 'true');
    layer.append(frame);
    return { layer, frame, scrollTop: scroll.scrollTop };
  }

  override componentDidUpdate(previous: Props, _state: unknown, snapshot: Snapshot | null) {
    const { active, scope, waiting, scrollRef } = this.props;
    const scroll = scrollRef.current;
    if (!active || !scroll) {
      this.stop();
    } else if (previous.active && scope !== previous.scope) {
      // 在 B 还没显示时从 A → B → C，未开始超时退场的 A 画面继续沿用剩余等待时间。
      const reused = !snapshot && previous.waiting && Boolean(this.previousFrame) && !this.expiring;
      const remainingWait =
        reused && this.waitDeadline !== undefined
          ? Math.max(0, this.waitDeadline - Date.now())
          : CONVERSATION_SNAPSHOT_MAX_WAIT_MS;
      const frame = snapshot ?? (reused ? this.previousFrame : undefined);
      this.stop();
      if (frame) {
        this.previousFrame = frame;
        scroll.after(frame.layer);
        frame.frame.scrollTop = frame.scrollTop;
        if (!waiting) this.reveal(scroll);
        else this.scheduleExpiry(scroll, remainingWait);
      }
    } else if (previous.active && previous.waiting && !waiting) {
      if (this.previousFrame) this.reveal(scroll);
    }
  }

  override componentWillUnmount() {
    this.stop();
  }

  override render() {
    return this.props.children;
  }

  private scheduleExpiry(scroll: HTMLDivElement, delayMs: number) {
    this.clearTimers();
    const host = scroll.ownerDocument.defaultView;
    if (!host) {
      this.stop();
      return;
    }
    this.timerHost = host;
    this.waitDeadline = Date.now() + delayMs;
    this.waitTimer = host.setTimeout(() => this.expireSnapshot(scroll), delayMs);
  }

  private expireSnapshot(scroll: HTMLDivElement) {
    this.waitTimer = undefined;
    this.waitDeadline = undefined;
    const frame = this.previousFrame;
    const host = scroll.ownerDocument.defaultView;
    if (!frame || !host || !this.props.active || !this.props.waiting) {
      this.stop();
      return;
    }
    if (!allowsLayoutMotion(scroll) || typeof frame.layer.animate !== 'function') {
      this.stop();
      return;
    }
    this.expiring = true;
    this.timerHost = host;
    const leaving = frame.layer.animate([{ opacity: 1 }, { opacity: 0 }], timing);
    this.leaving = leaving;
    const finish = () => {
      if (this.leaving === leaving) this.stop();
    };
    // 兜底移除快照，避免部分手机 WebView 未结算 finished 回调导致旧会话画面滞留。
    this.fadeFallbackTimer = host.setTimeout(finish, SNAPSHOT_FADE_FALLBACK_MS);
    void leaving.finished.then(finish, finish);
  }

  private reveal(scroll: HTMLDivElement) {
    // 超时退场已经启动时直接撤除旧快照，避免重新拉回不透明造成闪烁。
    if (this.expiring) {
      this.stop();
      return;
    }
    this.clearTimers();
    const host = scroll.ownerDocument.defaultView;
    // 仅在有旧会话画面垫底时交叉溶解；无快照时直接显示，避免刚就绪的消息区从 0 闪空。
    if (
      !this.previousFrame ||
      !host ||
      !allowsLayoutMotion(scroll) ||
      typeof scroll.animate !== 'function'
    ) {
      this.stop();
      return;
    }
    this.timerHost = host;
    const entering = scroll.animate([{ opacity: 0.72 }, { opacity: 1 }], timing);
    this.entering = entering;
    this.leaving = this.previousFrame.layer.animate([{ opacity: 1 }, { opacity: 0 }], timing);
    void this.leaving?.finished.catch(() => {});
    const finish = () => {
      if (this.entering === entering) this.stop();
    };
    this.fadeFallbackTimer = host.setTimeout(finish, SNAPSHOT_FADE_FALLBACK_MS);
    void entering.finished.then(finish, finish);
  }

  private clearTimers() {
    const host = this.timerHost;
    if (host) {
      if (this.waitTimer !== undefined) host.clearTimeout(this.waitTimer);
      if (this.fadeFallbackTimer !== undefined) host.clearTimeout(this.fadeFallbackTimer);
    }
    this.waitTimer = undefined;
    this.fadeFallbackTimer = undefined;
    this.waitDeadline = undefined;
    this.timerHost = undefined;
  }

  private stop() {
    this.clearTimers();
    this.entering?.cancel();
    this.leaving?.cancel();
    this.previousFrame?.layer.remove();
    this.entering = undefined;
    this.leaving = undefined;
    this.previousFrame = undefined;
    this.expiring = false;
  }
}
