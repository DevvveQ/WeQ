import { Bookmark, ChevronsUp, Sparkles } from 'lucide-react';
import { Component, createRef, type PointerEvent, type ReactNode, useRef } from 'react';
import { allowsLayoutMotion, layoutMotionTiming } from '../../lib/layoutMotion';
import { fadeRemovedSurface } from '../../lib/surfaceExit';
import { surfaceMotionTiming } from '../../lib/surfaceMotion';
import type { UnreadDockStop } from './types';
import { dockStopLabel, highlightLabel } from './unreadDock';

export type ChatJumpStop = UnreadDockStop | { kind: 'reading' };

type JumpStackProps = { slots: string[]; children: ReactNode };

export class ChatJumpStack extends Component<JumpStackProps> {
  private readonly root = createRef<HTMLDivElement>();
  private readonly animations: Animation[] = [];

  override getSnapshotBeforeUpdate(previous: JumpStackProps) {
    const stack = this.root.current;
    const { slots } = this.props;
    if (
      !previous.slots.length ||
      (previous.slots.length === slots.length &&
        slots.every((key, i) => key === previous.slots[i])) ||
      !stack?.animate ||
      !allowsLayoutMotion(stack)
    )
      return null;

    // 在 React 移除任一按钮前记下整组位置，退场副本不参与纵向排列。
    const bounds = stack.getBoundingClientRect();
    const tops = new Map<HTMLElement, number>();
    for (const row of stack.querySelectorAll<HTMLElement>('[data-jump-slot]:not([inert])')) {
      const rect = row.getBoundingClientRect();
      const top = rect.top - bounds.top;
      if (slots.includes(row.dataset.jumpSlot!)) {
        tops.set(row, top);
        continue;
      }
      fadeRemovedSurface(row, {
        prepare: (_, snapshot) => {
          Object.assign(snapshot.style, {
            zIndex: '-1',
            position: 'absolute',
            top: `${top}px`,
            right: `${bounds.right - rect.right}px`,
            width: `${rect.width}px`,
            maxWidth: 'none',
            translate: 'none',
          });
        },
      });
    }
    return { tops, width: bounds.width };
  }

  private stopMotion() {
    for (const animation of this.animations) animation.cancel();
    this.animations.length = 0;
  }

  override componentDidUpdate(
    _previous: JumpStackProps,
    _state: unknown,
    before: ReturnType<ChatJumpStack['getSnapshotBeforeUpdate']>,
  ) {
    const stack = this.root.current;
    if (!before || !stack) return;
    this.stopMotion();
    if (!before.tops.size) return;
    const width = stack.getBoundingClientRect().width;
    if (width !== before.width) {
      this.animations.push(
        stack.animate(
          [{ width: `${before.width}px` }, { width: `${width}px` }],
          layoutMotionTiming,
        ),
      );
    }
    for (const [row, top] of before.tops) {
      const offset = top - row.offsetTop;
      if (Math.abs(offset) < 1) continue;
      // 等上方按钮淡出后再补位，避免两行文字叠在一起。
      this.animations.push(
        row.animate([{ transform: `translateY(${offset}px)` }, { transform: 'none' }], {
          ...layoutMotionTiming,
          delay: offset > 0 ? surfaceMotionTiming.exit : 0,
          fill: 'backwards',
        }),
      );
    }
  }

  override componentWillUnmount() {
    this.stopMotion();
  }

  override render() {
    return (
      <div ref={this.root} className="weq-chat-jump-stack">
        {this.props.children}
      </div>
    );
  }
}

const DRAG_SLOP = 10;
const DISMISS_DISTANCE = 60;
const LONG_PRESS_MS = 450;

export function UnreadDockJumpButton({
  stop,
  importantRemaining,
  jumping,
  onJump,
  onOpenImportant,
  onSwipeDismiss,
}: {
  stop: ChatJumpStop;
  importantRemaining: number;
  jumping: boolean;
  onJump: () => void;
  onOpenImportant?: () => void;
  onSwipeDismiss?: () => void;
}) {
  const press = useRef<{
    id: number;
    x: number;
    y: number;
    at: number;
    direction?: 'right' | 'other';
  }>(undefined);
  const suppressClick = useRef(false);
  const important = stop.kind !== 'unread' && stop.kind !== 'reading';
  const label = stop.kind === 'reading' ? '跳到上次阅读位置' : dockStopLabel(stop);

  function finish(event: PointerEvent<HTMLButtonElement>, cancelled: boolean) {
    const start = press.current;
    if (!start || start.id !== event.pointerId) return;
    press.current = undefined;
    const capsule = event.currentTarget.parentElement;
    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    if (
      !cancelled &&
      onSwipeDismiss &&
      start.direction !== 'other' &&
      dx >= DISMISS_DISTANCE &&
      dx > Math.abs(dy) * 1.5
    ) {
      suppressClick.current = true;
      onSwipeDismiss();
      return;
    }
    capsule?.style.removeProperty('--weq-dock-drag');
    if (cancelled || start.direction || Math.hypot(dx, dy) >= DRAG_SLOP) {
      suppressClick.current = true;
    } else if (onOpenImportant && performance.now() - start.at >= LONG_PRESS_MS) {
      suppressClick.current = true;
      onOpenImportant();
    }
  }

  return (
    <button
      type="button"
      className={onSwipeDismiss ? 'weq-dock-touch' : undefined}
      title={important ? `下一条：${label}` : label}
      disabled={jumping}
      onPointerDown={(event) => {
        if (!event.isPrimary) return;
        suppressClick.current = false;
        if (event.pointerType !== 'touch' || (!onOpenImportant && !onSwipeDismiss)) return;
        press.current = {
          id: event.pointerId,
          x: event.clientX,
          y: event.clientY,
          at: performance.now(),
        };
        event.currentTarget.setPointerCapture?.(event.pointerId);
      }}
      onPointerMove={(event) => {
        const start = press.current;
        if (!start || start.id !== event.pointerId) return;
        const dx = event.clientX - start.x;
        const dy = event.clientY - start.y;
        if (!start.direction && Math.hypot(dx, dy) >= DRAG_SLOP)
          start.direction = dx > Math.abs(dy) * 1.5 ? 'right' : 'other';
        if (onSwipeDismiss && start.direction === 'right')
          event.currentTarget.parentElement?.style.setProperty(
            '--weq-dock-drag',
            `${Math.min(96, Math.max(0, dx))}px`,
          );
      }}
      onPointerUp={(event) => finish(event, false)}
      onPointerCancel={(event) => finish(event, true)}
      onLostPointerCapture={(event) => finish(event, true)}
      onContextMenu={(event) => {
        if (press.current) event.preventDefault();
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') suppressClick.current = false;
      }}
      onClick={() => {
        const suppressed = suppressClick.current;
        suppressClick.current = false;
        if (!suppressed) onJump();
      }}
    >
      {stop.kind === 'reading' ? (
        <Bookmark size={13} aria-hidden />
      ) : stop.kind === 'unread' ? (
        <ChevronsUp size={13} strokeWidth={2.4} aria-hidden />
      ) : (
        <Sparkles size={13} strokeWidth={2.4} aria-hidden />
      )}
      <span className="unread-dock-label">
        {stop.kind === 'unread' || stop.kind === 'reading' ? label : highlightLabel(stop.kind)}
      </span>
      {important ? (
        <span className="unread-dock-count" aria-label={`剩余 ${importantRemaining} 条重要消息`}>
          {importantRemaining}
        </span>
      ) : null}
    </button>
  );
}
