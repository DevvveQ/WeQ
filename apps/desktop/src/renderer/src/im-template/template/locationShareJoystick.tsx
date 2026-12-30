// @ts-nocheck
/**
 * 虚拟摇杆 —— 拖动改变自己的位置（模拟「走动」）。
 *
 * 只负责「方向 + 强度」的采集与展示，**不含任何坐标换算**：调用方按
 * `onMove(dx, dy)` 收到的归一化向量（长度 0..1）乘以当前速度，换算成经纬度增量。
 *
 * 触屏稳定性要点：
 *   - 按下时锁定单一指针并缓存底座圆心与半径，同时在 window 捕获阶段追踪
 *     pointermove / pointerup / pointercancel，即使手指滑出圆盘很远或 pointer capture
 *     意外丢失，仍能全程跟手并在抬手/取消/切后台时可靠归零；
 *   - 挂载非 passive 的 touchmove 拦截，防止 iOS WKWebView / Android WebView 把快速大距离
 *     拖动接管成滚动或系统手势；
 *   - 拖动中关闭 CSS transition 并用 translate3d 合成，松手回中时才做弹性过渡。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';
import { cn } from './classNames';
import { computeJoystickVector, type JOYSTICK_SPEEDS } from './locationShareJoystick.shared';

/** 手柄相对底座中心的位移上限（占底座半径的比例）。 */
const THUMB_TRAVEL = 0.62;

interface ActiveDrag {
  pointerId: number;
  cx: number;
  cy: number;
  radius: number;
}

export function LocationShareJoystick({
  onMove,
  disabled,
}: {
  /** 归一化方向向量；长度 0 表示停止。 */
  onMove: (dx: number, dy: number) => void;
  disabled?: boolean;
}) {
  const baseRef = useRef<HTMLDivElement | null>(null);
  const activeDragRef = useRef<ActiveDrag | null>(null);
  const windowCleanupRef = useRef<(() => void) | null>(null);
  const keysRef = useRef(new Set<string>());
  const onMoveRef = useRef(onMove);
  onMoveRef.current = onMove;
  /** 手柄当前偏移（-1..1 的归一化坐标，y 向下为正，与屏幕一致）。 */
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);

  const emit = useCallback((x: number, y: number) => {
    setOffset({ x, y });
    onMoveRef.current(x, y);
  }, []);

  const releaseAll = useCallback(
    (clearKeys = false) => {
      const active = activeDragRef.current;
      activeDragRef.current = null;
      windowCleanupRef.current?.();
      windowCleanupRef.current = null;
      const hadKeys = clearKeys && keysRef.current.size > 0;
      if (clearKeys) {
        keysRef.current.clear();
      }
      if (active) {
        try {
          if (baseRef.current?.hasPointerCapture?.(active.pointerId)) {
            baseRef.current.releasePointerCapture(active.pointerId);
          }
        } catch {
          // 部分浏览器在节点失活或指针已终止时抛错，静默忽略
        }
        setDragging(false);
      }
      if (active || hadKeys) {
        emit(0, 0);
      }
    },
    [emit],
  );

  const updateFromClient = useCallback(
    (clientX: number, clientY: number) => {
      const drag = activeDragRef.current;
      if (!drag) return;
      const next = computeJoystickVector(clientX - drag.cx, clientY - drag.cy, drag.radius);
      emit(next.x, next.y);
    },
    [emit],
  );

  function handlePointerDown(event: ReactPointerEvent<HTMLDivElement>): void {
    if (disabled) return;
    // 已有手指操控摇杆时忽略新落下的手指；不限制 isPrimary 以允许双手同时操控滑条/地图与摇杆。
    if (activeDragRef.current !== null) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    const base = baseRef.current;
    if (!base) return;

    event.preventDefault();
    event.stopPropagation();

    const rect = base.getBoundingClientRect();
    const radius = Math.max(1, Math.min(rect.width, rect.height) / 2);
    const pointerId = event.pointerId;
    activeDragRef.current = {
      pointerId,
      cx: rect.left + rect.width / 2,
      cy: rect.top + rect.height / 2,
      radius,
    };

    try {
      event.currentTarget.setPointerCapture(pointerId);
    } catch {
      // 捕获不可用时完全由 window 监听兜底
    }

    const onWindowMove = (nativeEvent: PointerEvent): void => {
      if (activeDragRef.current?.pointerId !== nativeEvent.pointerId) return;
      // 桌面端捕获丢失后在窗口外松开左键，回到窗口时立即释放避免黏住。
      if (nativeEvent.pointerType === 'mouse' && (nativeEvent.buttons & 1) === 0) {
        releaseAll(false);
        return;
      }
      if (nativeEvent.cancelable) nativeEvent.preventDefault();
      updateFromClient(nativeEvent.clientX, nativeEvent.clientY);
    };

    const onWindowEnd = (nativeEvent: PointerEvent): void => {
      if (activeDragRef.current?.pointerId !== nativeEvent.pointerId) return;
      releaseAll(false);
    };

    window.addEventListener('pointermove', onWindowMove, { capture: true, passive: false });
    window.addEventListener('pointerup', onWindowEnd, true);
    window.addEventListener('pointercancel', onWindowEnd, true);
    windowCleanupRef.current = () => {
      window.removeEventListener('pointermove', onWindowMove, true);
      window.removeEventListener('pointerup', onWindowEnd, true);
      window.removeEventListener('pointercancel', onWindowEnd, true);
    };

    setDragging(true);
    updateFromClient(event.clientX, event.clientY);
  }

  // 在元素上挂载非 passive 的 touchmove 拦截，防止 iOS WKWebView / 移动端浏览器
  // 在手指大幅甩出摇杆区域时将手势抢占为页面滚动或触发 pointercancel。
  useEffect(() => {
    const base = baseRef.current;
    if (!base) return;
    const onTouchMove = (event: TouchEvent): void => {
      if (activeDragRef.current !== null && event.cancelable) {
        event.preventDefault();
      }
    };
    base.addEventListener('touchmove', onTouchMove, { passive: false });
    return () => base.removeEventListener('touchmove', onTouchMove);
  }, []);

  // 禁用或卸载时立即释放拖拽并清空方向键状态。
  useEffect(() => {
    if (disabled) {
      releaseAll(true);
    }
  }, [disabled, releaseAll]);

  useEffect(() => () => releaseAll(true), [releaseAll]);

  // 键盘：方向键按住持续移动，松开归零。上下左右可组合（同时按 = 斜向）。
  const applyKeys = useCallback(() => {
    const keys = keysRef.current;
    let x = 0;
    let y = 0;
    if (keys.has('ArrowLeft')) x -= 1;
    if (keys.has('ArrowRight')) x += 1;
    if (keys.has('ArrowUp')) y -= 1;
    if (keys.has('ArrowDown')) y += 1;
    const len = Math.hypot(x, y);
    emit(len > 1 ? x / len : x, len > 1 ? y / len : y);
  }, [emit]);

  function handleKeyDown(event: ReactKeyboardEvent<HTMLDivElement>): void {
    if (disabled) return;
    if (!event.key.startsWith('Arrow')) return;
    event.preventDefault();
    keysRef.current.add(event.key);
    applyKeys();
  }

  function handleKeyUp(event: ReactKeyboardEvent<HTMLDivElement>): void {
    if (!event.key.startsWith('Arrow')) return;
    keysRef.current.delete(event.key);
    applyKeys();
  }

  // 失焦或切后台时清空拖拽与按键，避免「切窗口/锁屏后自己一直走」。
  useEffect(() => {
    const reset = (): void => releaseAll(true);
    const onVisibility = (): void => {
      if (document.hidden) reset();
    };
    window.addEventListener('blur', reset);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('blur', reset);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [releaseAll]);

  // 仅更新 CSS 变量，由纯 transform: translate3d 在合成层驱动手柄，避免拖动期布局回流。
  const thumbStyle = {
    '--lbs-joy-x': String(offset.x),
    '--lbs-joy-y': String(offset.y),
    '--lbs-joy-travel': String(THUMB_TRAVEL),
  } as React.CSSProperties;

  return (
    <div
      className={cn('lbs-joystick', dragging && 'is-dragging', disabled && 'is-disabled')}
      ref={baseRef}
      role="slider"
      data-no-swipe-back=""
      data-no-touch-context-menu=""
      aria-label="移动摇杆"
      aria-valuetext={offset.x || offset.y ? '移动中' : '停止'}
      tabIndex={disabled ? -1 : 0}
      onPointerDown={handlePointerDown}
      onContextMenu={(event) => event.preventDefault()}
      onKeyDown={handleKeyDown}
      onKeyUp={handleKeyUp}
    >
      <span className={cn('lbs-joystick-ring')} aria-hidden />
      <span className={cn('lbs-joystick-thumb')} style={thumbStyle} aria-hidden />
    </div>
  );
}

export type JoystickSpeedId = (typeof JOYSTICK_SPEEDS)[number]['id'];
