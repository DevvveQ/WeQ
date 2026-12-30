export type MobileBackOptions = {
  /** 本次返回已通过侧滑守卫 `beforeSwipeBack` 确认，执行返回时不再重复弹出二次确认框。 */
  swipeApproved?: boolean;
};

export type MobileBackEntry = {
  id: string;
  priority: number;
  back: (options?: MobileBackOptions) => void | Promise<void>;
  /** 侧滑松手达到提交阈值时的返回守卫；返回 false 或 Promise<false> 时平滑回弹，不先滑飞整页。 */
  beforeSwipeBack?: () => boolean | Promise<boolean>;
  target?: () => HTMLElement | null;
  retained?: boolean;
  /** 区分页面级与浮层/菜单级返回项，避免轻菜单开合震动底层主标签分页器。 */
  kind?: 'page' | 'overlay';
};

export type MobileNavigationChange = {
  direction: 'forward' | 'back' | 'root';
  source?: HTMLElement | null;
  kind?: 'page' | 'overlay';
};

/** 页面只登记现有的返回操作；不保存业务数据，也不重建页面。 */
export class MobileBackStack {
  private entries: MobileBackEntry[] = [];

  constructor(
    private compare = (left: MobileBackEntry, right: MobileBackEntry) =>
      left.priority - right.priority,
  ) {}

  get top(): MobileBackEntry | undefined {
    return this.entries.reduce<MobileBackEntry | undefined>(
      (top, entry) => (!top || this.compare(entry, top) >= 0 ? entry : top),
      undefined,
    );
  }

  get size(): number {
    return this.entries.length;
  }

  get hasPageEntry(): boolean {
    return this.entries.some((entry) => entry.kind !== 'overlay');
  }

  register(entry: MobileBackEntry) {
    this.remove(entry.id);
    this.entries.push(entry);
    return () => this.remove(entry.id);
  }

  remove(id: string) {
    this.entries = this.entries.filter((entry) => entry.id !== id);
  }

  clear() {
    this.entries = [];
  }

  backWithPending(options?: MobileBackOptions): { handled: boolean; pending?: Promise<void> } {
    const entry = this.top;
    if (!entry) return { handled: false };
    if (!entry.retained) this.remove(entry.id);
    const result = entry.back(options);
    const pending =
      result && typeof (result as Promise<void>).then === 'function'
        ? (result as Promise<void>)
        : undefined;
    return { handled: true, pending };
  }

  back(options?: MobileBackOptions): boolean {
    return this.backWithPending(options).handled;
  }
}

/** 屏幕左右边缘手势热区宽度（左缘用于返回，竖屏群聊右缘用于拉出群聊侧栏）。 */
export const MOBILE_EDGE_SWIPE_INSET = 24;

export function shouldCompleteMobileSwipe(distance: number, elapsed: number, width: number) {
  return (
    distance >= Math.min(width * 0.3, 120) ||
    (distance >= 40 && distance / Math.max(elapsed, 1) > 0.5)
  );
}
