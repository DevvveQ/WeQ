/**
 * 个性装扮的可复用渲染部件 —— 首页（{@link ../views/ChatHome}）与他人的个性主页
 * （{@link ./PersonalityHomeDialog}）共用同一套视觉。
 *
 * 四层自下而上：名片背景 → 浮屏雨 → 头像+挂件 → 个性标签环。尺寸全部由宿主容器上的
 * `--weq-orb-size` 驱动，所以同一组件既能铺满首页、也能缩进一张竖屏卡片。
 */

import { useRef, type MouseEvent, type PointerEvent } from 'react';

/** 首页限制圆环布局的过冲，主动拖动时不使用此边界。 */
export function boundTagPosition(x: number, y: number, radius?: number) {
  const distance = Math.hypot(x, y);
  const scale = radius !== undefined && distance > radius ? radius / distance : 1;
  return { x: x * scale, y: y * scale };
}

export function useTagDrag() {
  const drag = useRef<{
    target: HTMLButtonElement;
    pointerId: number;
    x: number;
    y: number;
    moved: boolean;
  } | null>(null);

  return (
    move: (target: HTMLButtonElement, dx: number, dy: number) => void,
    end: (target: HTMLButtonElement) => void,
    activate?: (target: HTMLButtonElement) => void,
  ) => {
    function finish(event: PointerEvent<HTMLButtonElement>) {
      const current = drag.current;
      if (current?.pointerId !== event.pointerId || current.target !== event.currentTarget) return;
      if (current.target.classList.contains('is-dragging')) {
        current.target.classList.remove('is-dragging');
        end(current.target);
      }
    }

    return {
      onPointerDown(event: PointerEvent<HTMLButtonElement>) {
        if (!event.isPrimary || event.button !== 0) return;
        const target = event.currentTarget;
        drag.current = {
          target,
          pointerId: event.pointerId,
          x: event.clientX,
          y: event.clientY,
          moved: false,
        };
        target.setPointerCapture(event.pointerId);
      },
      onPointerMove(event: PointerEvent<HTMLButtonElement>) {
        const current = drag.current;
        if (
          current?.pointerId !== event.pointerId ||
          current.target !== event.currentTarget ||
          !current.target.hasPointerCapture(event.pointerId)
        )
          return;
        const dx = event.clientX - current.x;
        const dy = event.clientY - current.y;
        const started = !current.moved;
        if (started && Math.hypot(dx, dy) < 5) return;
        current.moved = true;
        if (started) current.target.classList.add('is-dragging');
        move(current.target, dx, dy);
      },
      onPointerUp: finish,
      onPointerCancel: finish,
      onLostPointerCapture: finish,
      onClick(event: MouseEvent<HTMLButtonElement>) {
        const current = drag.current;
        if (event.detail !== 0 && current?.target === event.currentTarget && current.moved) return;
        activate?.(event.currentTarget);
      },
    };
  };
}
