import { useCallback, useEffect, useRef } from 'react';
import type { MutableRefObject, PointerEvent as ReactPointerEvent, RefObject } from 'react';
import { project, unproject, type GeoPoint } from './locationPicker.shared';
import {
  type MapPinchSession,
  type MapView,
  clampView,
  computePinchMapView,
  computePinchPair,
  computeWheelZoomDelta,
  zoomViewAt,
} from './locationShareMap.shared';

/** 拖拽判定阈值（像素）：超过就不算「单击/落点」。 */
export const MAP_CLICK_SLOP = 5;

type WebKitGestureEvent = UIEvent & {
  scale: number;
  clientX?: number;
  clientY?: number;
};

export interface UseSlippyMapInteractionOptions {
  hostRef: RefObject<HTMLDivElement | null>;
  viewRef: MutableRefObject<MapView>;
  /** 提交新视口：调用方同时负责同步更新状态与 `viewRef.current`。 */
  commitView: (next: MapView) => void;
  disabled?: boolean;
  shouldIgnorePointerTarget?: (target: EventTarget | null) => boolean;
  shouldIgnoreWheelTarget?: (target: EventTarget | null) => boolean;
  /** 单击/轻触（无拖拽、无捏合、未取消）回调。 */
  onTap?: (info: { clientX: number; clientY: number; pointerType: string; geo: GeoPoint }) => void;
}

/**
 * 统一处理桌面滚轮/触控板无极缩放、Safari 手势缩放、单指拖拽与双指无回弹捏合。
 */
export function useSlippyMapInteraction({
  hostRef,
  viewRef,
  commitView,
  disabled = false,
  shouldIgnorePointerTarget,
  shouldIgnoreWheelTarget,
  onTap,
}: UseSlippyMapInteractionOptions) {
  const commitViewRef = useRef(commitView);
  commitViewRef.current = commitView;
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;
  const ignorePointerRef = useRef(shouldIgnorePointerTarget);
  ignorePointerRef.current = shouldIgnorePointerTarget;
  const ignoreWheelRef = useRef(shouldIgnoreWheelTarget);
  ignoreWheelRef.current = shouldIgnoreWheelTarget;
  const onTapRef = useRef(onTap);
  onTapRef.current = onTap;

  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    lng: number;
    lat: number;
    moved: number;
  } | null>(null);
  const pointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const pinchRef = useRef<MapPinchSession | null>(null);
  const gestureRef = useRef<MapPinchSession | null>(null);
  const hadPinchRef = useRef(false);

  const offsetFromCenter = useCallback(
    (clientX: number, clientY: number) => {
      const host = hostRef.current;
      if (!host) return { x: 0, y: 0 };
      const rect = host.getBoundingClientRect();
      return {
        x: clientX - rect.left - rect.width / 2,
        y: clientY - rect.top - rect.height / 2,
      };
    },
    [hostRef],
  );

  const geoAt = useCallback(
    (clientX: number, clientY: number): GeoPoint => {
      const current = viewRef.current;
      const offset = offsetFromCenter(clientX, clientY);
      const centerPx = project(current.lng, current.lat, current.zoom);
      return unproject(centerPx.x + offset.x, centerPx.y + offset.y, current.zoom);
    },
    [offsetFromCenter, viewRef],
  );

  const getFirstPair = useCallback(() => {
    const iter = pointersRef.current.values();
    const a = iter.next().value;
    const b = iter.next().value;
    if (!a || !b) return null;
    return computePinchPair(a, b);
  }, []);

  /**
   * 按钮或双击等离散缩放：默认落到相邻整数级（清晰 1:1 瓦片），
   * 给定屏幕锚点 `(clientX, clientY)` 时保持该处地理点不动。
   */
  const zoomStep = useCallback(
    (delta: number, anchorClient?: { x: number; y: number }) => {
      const current = viewRef.current;
      const targetZoom = Math.round(current.zoom + delta);
      const offset = anchorClient
        ? offsetFromCenter(anchorClient.x, anchorClient.y)
        : { x: 0, y: 0 };
      const next = zoomViewAt(current, targetZoom, offset.x, offset.y);
      if (next !== current) {
        commitViewRef.current(next);
      }
    },
    [offsetFromCenter, viewRef],
  );

  // 禁用时立即清理手势状态，避免残留指针。
  useEffect(() => {
    if (!disabled) return;
    pointersRef.current.clear();
    pinchRef.current = null;
    gestureRef.current = null;
    dragRef.current = null;
    hadPinchRef.current = false;
  }, [disabled]);

  // 滚轮 / 触控板无极缩放 + Safari 触控板 gesture 事件（需要 preventDefault → 挂原生非 passive 监听）。
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const onWheel = (event: WheelEvent): void => {
      if (disabledRef.current) return;
      if (ignoreWheelRef.current?.(event.target)) return;
      if (
        event.deltaY === 0 ||
        (!event.ctrlKey && Math.abs(event.deltaX) > Math.abs(event.deltaY) * 2)
      ) {
        return;
      }
      event.preventDefault();
      const dz = computeWheelZoomDelta(event.deltaY, event.deltaMode, event.ctrlKey);
      if (dz === 0) return;
      const current = viewRef.current;
      const offset = offsetFromCenter(event.clientX, event.clientY);
      const next = zoomViewAt(current, current.zoom + dz, offset.x, offset.y);
      if (next !== current) {
        commitViewRef.current(next);
      }
    };

    const onGestureStart = (rawEvent: Event): void => {
      const event = rawEvent as WebKitGestureEvent;
      if (ignoreWheelRef.current?.(event.target)) return;
      event.preventDefault();
      if (disabledRef.current || pointersRef.current.size >= 2) return;
      const hasClient = Number.isFinite(event.clientX) && Number.isFinite(event.clientY);
      const anchorGeo = hasClient
        ? geoAt(event.clientX!, event.clientY!)
        : { lng: viewRef.current.lng, lat: viewRef.current.lat };
      gestureRef.current = {
        startDist: 1,
        startZoom: viewRef.current.zoom,
        anchorGeo,
      };
    };

    const onGestureChange = (rawEvent: Event): void => {
      const event = rawEvent as WebKitGestureEvent;
      if (ignoreWheelRef.current?.(event.target)) return;
      event.preventDefault();
      if (disabledRef.current || pointersRef.current.size >= 2 || !gestureRef.current) return;
      const scale = Number.isFinite(event.scale) ? event.scale : 1;
      const hasClient = Number.isFinite(event.clientX) && Number.isFinite(event.clientY);
      const offset = hasClient ? offsetFromCenter(event.clientX!, event.clientY!) : { x: 0, y: 0 };
      const next = computePinchMapView(gestureRef.current, scale, offset.x, offset.y);
      commitViewRef.current(next);
    };

    const onGestureEnd = (rawEvent: Event): void => {
      if (!ignoreWheelRef.current?.(rawEvent.target)) {
        rawEvent.preventDefault();
      }
      gestureRef.current = null;
    };

    host.addEventListener('wheel', onWheel, { passive: false });
    host.addEventListener('gesturestart', onGestureStart, { passive: false });
    host.addEventListener('gesturechange', onGestureChange, { passive: false });
    host.addEventListener('gestureend', onGestureEnd, { passive: false });
    return () => {
      host.removeEventListener('wheel', onWheel);
      host.removeEventListener('gesturestart', onGestureStart);
      host.removeEventListener('gesturechange', onGestureChange);
      host.removeEventListener('gestureend', onGestureEnd);
    };
  }, [hostRef, offsetFromCenter, geoAt, viewRef]);

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (disabledRef.current || (event.pointerType === 'mouse' && event.button !== 0)) return;
      if (ignorePointerRef.current?.(event.target)) return;
      if (!pointersRef.current.has(event.pointerId) && pointersRef.current.size >= 2) return;
      pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
      event.currentTarget.setPointerCapture?.(event.pointerId);

      if (pointersRef.current.size === 2) {
        hadPinchRef.current = true;
        dragRef.current = null;
        gestureRef.current = null;
        const pair = getFirstPair();
        if (pair) {
          pinchRef.current = {
            startDist: Math.max(1, pair.dist),
            startZoom: viewRef.current.zoom,
            anchorGeo: geoAt(pair.midX, pair.midY),
          };
        }
        return;
      }

      if (pointersRef.current.size === 1) {
        hadPinchRef.current = false;
        dragRef.current = {
          pointerId: event.pointerId,
          startX: event.clientX,
          startY: event.clientY,
          lng: viewRef.current.lng,
          lat: viewRef.current.lat,
          moved: 0,
        };
      }
    },
    [getFirstPair, geoAt, viewRef],
  );

  const handlePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (disabledRef.current) return;
      if (!pointersRef.current.has(event.pointerId)) return;
      pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });

      if (pointersRef.current.size >= 2 && pinchRef.current) {
        const pair = getFirstPair();
        if (!pair) return;
        if (pinchRef.current.startDist < 2 && pair.dist >= 2) {
          pinchRef.current = {
            startDist: pair.dist,
            startZoom: viewRef.current.zoom,
            anchorGeo: geoAt(pair.midX, pair.midY),
          };
          return;
        }
        const offset = offsetFromCenter(pair.midX, pair.midY);
        const nextView = computePinchMapView(pinchRef.current, pair.dist, offset.x, offset.y);
        commitViewRef.current(nextView);
        return;
      }

      const drag = dragRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      const dx = event.clientX - drag.startX;
      const dy = event.clientY - drag.startY;
      drag.moved = Math.max(drag.moved, Math.hypot(dx, dy));
      const current = viewRef.current;
      const startPx = project(drag.lng, drag.lat, current.zoom);
      const next = unproject(startPx.x - dx, startPx.y - dy, current.zoom);
      commitViewRef.current(clampView({ ...current, lng: next.lng, lat: next.lat }));
    },
    [getFirstPair, geoAt, offsetFromCenter, viewRef],
  );

  const finishPointer = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) => {
      if (!pointersRef.current.has(event.pointerId)) return;
      const wasPinching = pinchRef.current !== null;
      pointersRef.current.delete(event.pointerId);
      if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }

      if (wasPinching && pointersRef.current.size < 2) {
        // 连续缩放已在每帧直接落进 viewRef.current，松手保持当前小数倍率不回弹。
        pinchRef.current = null;
        if (pointersRef.current.size === 1) {
          const remaining = pointersRef.current.entries().next().value;
          if (remaining) {
            const [remId, remPos] = remaining;
            const current = viewRef.current;
            dragRef.current = {
              pointerId: remId,
              startX: remPos.x,
              startY: remPos.y,
              lng: current.lng,
              lat: current.lat,
              moved: MAP_CLICK_SLOP + 1,
            };
          }
        } else {
          dragRef.current = null;
          hadPinchRef.current = false;
        }
        return;
      }

      const drag = dragRef.current;
      dragRef.current = null;
      const hadPinch = hadPinchRef.current;
      if (pointersRef.current.size === 0) {
        hadPinchRef.current = false;
      }
      if (cancelled || hadPinch || !drag || drag.pointerId !== event.pointerId) return;
      if (disabledRef.current || drag.moved > MAP_CLICK_SLOP) return;
      onTapRef.current?.({
        clientX: event.clientX,
        clientY: event.clientY,
        pointerType: event.pointerType,
        geo: geoAt(event.clientX, event.clientY),
      });
    },
    [geoAt, viewRef],
  );

  const handlePointerUp = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => finishPointer(event, false),
    [finishPointer],
  );
  const handlePointerCancel = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => finishPointer(event, true),
    [finishPointer],
  );

  return {
    geoAt,
    zoomStep,
    pointerProps: {
      onPointerDown: handlePointerDown,
      onPointerMove: handlePointerMove,
      onPointerUp: handlePointerUp,
      onPointerCancel: handlePointerCancel,
      onLostPointerCapture: handlePointerCancel,
    },
  };
}
