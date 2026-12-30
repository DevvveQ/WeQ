/**
 * 高德栅格瓦片地图共用内核 —— 双层瓦片过渡 + 连续缩放交互。
 *
 * 供 `LocationShareMap`（位置共享）与 `LocationPicker`（发送位置选点）共用：
 * - 视口 `view.zoom` 保持连续浮点数，彻底消除松手归整回弹；
 * - 瓦片请求按带迟滞的整数 `tileZoom` 拉取，容器使用单次 GPU `translate3d + scale` 变换；
 * - 跨整数层级切换时保留上一层已解码瓦片作 underlay 垫底，新层就绪或超时后再撤掉，避免白屏闪烁；
 * - 桌面触控板捏合（`wheel`+`ctrlKey` / Safari `gesturechange`）与平滑滚轮直接走连续无极缩放。
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { MutableRefObject, PointerEvent as ReactPointerEvent, RefObject } from 'react';
import { cn } from './classNames';
import { TILE_SIZE, project, tileUrl, unproject, type GeoPoint } from './locationPicker.shared';
import {
  type MapPinchSession,
  type MapView,
  clampView,
  computePinchMapView,
  computePinchPair,
  computeWheelZoomDelta,
  resolveTileZoom,
  zoomViewAt,
} from './locationShareMap.shared';

/** 拖拽判定阈值（像素）：超过就不算「单击/落点」。 */
export const MAP_CLICK_SLOP = 5;
/** underlay 最长保留时间（毫秒），防止个别慢瓦片导致底图久留。 */
const UNDERLAY_MAX_MS = 1500;
/** 允许作为 underlay 的最大层级差（跨度过大时旧层缩成噪点无意义）。 */
const UNDERLAY_MAX_ZOOM_GAP = 3;

interface TileEntry {
  key: string;
  src: string;
  tx: number;
  ty: number;
}

interface TileLayerSnapshot {
  z: number;
  originTileX: number;
  originTileY: number;
  tiles: TileEntry[];
}

function buildTileLayer(
  view: MapView,
  size: { width: number; height: number },
  tileZoom: number,
): TileLayerSnapshot {
  if (size.width <= 0 || size.height <= 0) {
    return { z: tileZoom, originTileX: 0, originTileY: 0, tiles: [] };
  }
  // 限制最小比例，避免极端跳跃缩放瞬间生成过大的瓦片网格。
  const layerScale = Math.max(0.25, 2 ** (view.zoom - tileZoom));
  const centerPx = project(view.lng, view.lat, tileZoom);
  const originTileX = Math.floor(centerPx.x / TILE_SIZE);
  const originTileY = Math.floor(centerPx.y / TILE_SIZE);
  const halfSpanW = size.width / 2 / layerScale;
  const halfSpanH = size.height / 2 / layerScale;
  const startX = Math.floor((centerPx.x - halfSpanW) / TILE_SIZE);
  const endX = Math.floor((centerPx.x + halfSpanW) / TILE_SIZE);
  const startY = Math.floor((centerPx.y - halfSpanH) / TILE_SIZE);
  const endY = Math.floor((centerPx.y + halfSpanH) / TILE_SIZE);
  const tileCount = 2 ** tileZoom;

  const tiles: TileEntry[] = [];
  for (let tx = startX; tx <= endX; tx += 1) {
    for (let ty = startY; ty <= endY; ty += 1) {
      if (ty < 0 || ty >= tileCount) continue;
      const wrapped = ((tx % tileCount) + tileCount) % tileCount;
      tiles.push({
        key: `${tileZoom}/${tx}/${ty}`,
        src: tileUrl(tileZoom, wrapped, ty),
        tx,
        ty,
      });
    }
  }
  return { z: tileZoom, originTileX, originTileY, tiles };
}

function layerTransform(
  view: MapView,
  size: { width: number; height: number },
  z: number,
  originTileX: number,
  originTileY: number,
): { transform: string; isScaled: boolean } {
  const scale = 2 ** (view.zoom - z);
  const centerPx = project(view.lng, view.lat, z);
  const screenX = size.width / 2 + (originTileX * TILE_SIZE - centerPx.x) * scale;
  const screenY = size.height / 2 + (originTileY * TILE_SIZE - centerPx.y) * scale;
  const isScaled = Math.abs(scale - 1) > 1e-4;
  const transform = isScaled
    ? `translate3d(${screenX}px, ${screenY}px, 0) scale(${scale})`
    : `translate3d(${Math.round(screenX)}px, ${Math.round(screenY)}px, 0)`;
  return { transform, isScaled };
}

/**
 * 双层栅格瓦片渲染器：
 * - 活跃层置于 DOM 前方且 `z-index: 2`，始终使用整数 `z`；
 * - 跨级切换时把上一层瓦片快照保留在下方 `z-index: 1` 作无缝过渡底图，
 *   等新层可视瓦片全部落定（或超时）后自动清理。
 */
export function SlippyMapTiles({
  view,
  size,
  layerClassName,
  tileClassName,
}: {
  view: MapView;
  size: { width: number; height: number };
  layerClassName: string;
  tileClassName: string;
}) {
  const [tileState, setTileState] = useState<{
    z: number;
    underlay: TileLayerSnapshot | null;
  }>(() => ({
    z: resolveTileZoom(view.zoom),
    underlay: null,
  }));

  const targetTileZoom = resolveTileZoom(view.zoom, tileState.z);
  const activeLayer = useMemo(
    () => buildTileLayer(view, size, targetTileZoom),
    [view, size, targetTileZoom],
  );

  const committedLayerRef = useRef<TileLayerSnapshot | null>(null);
  const activeKeysRef = useRef<string[]>([]);
  activeKeysRef.current = activeLayer.tiles.map((t) => t.key);
  const settledKeysRef = useRef<Set<string>>(new Set());

  // 跨整数级切换：在浏览器绘制前同步把上一已提交层保留作 underlay，再推进 tileState.z。
  useLayoutEffect(() => {
    const outgoing = committedLayerRef.current;
    if (outgoing && outgoing.z !== targetTileZoom) {
      let loadedCount = 0;
      for (const tile of outgoing.tiles) {
        if (settledKeysRef.current.has(tile.key)) loadedCount += 1;
      }
      const outgoingReady =
        outgoing.tiles.length > 0 && loadedCount >= Math.ceil(outgoing.tiles.length * 0.5);
      settledKeysRef.current = new Set();

      setTileState((prev) => {
        let nextUnderlay: TileLayerSnapshot | null = null;
        const canUseOutgoing =
          outgoing.tiles.length > 0 &&
          Math.abs(targetTileZoom - outgoing.z) <= UNDERLAY_MAX_ZOOM_GAP;
        const canKeepExisting =
          prev.underlay !== null &&
          Math.abs(targetTileZoom - prev.underlay.z) <= UNDERLAY_MAX_ZOOM_GAP;

        if (canUseOutgoing && (outgoingReady || !canKeepExisting)) {
          nextUnderlay = outgoing;
        } else if (canKeepExisting) {
          nextUnderlay = prev.underlay;
        }
        return { z: targetTileZoom, underlay: nextUnderlay };
      });
    } else if (tileState.z !== targetTileZoom) {
      setTileState((prev) => (prev.z === targetTileZoom ? prev : { ...prev, z: targetTileZoom }));
    }
    committedLayerRef.current = activeLayer;
  }, [activeLayer, targetTileZoom, tileState.z]);

  // 兜底超时：防止个别异常/超时瓦片导致 underlay 长期滞留。
  useEffect(() => {
    if (!tileState.underlay) return;
    const timer = window.setTimeout(() => {
      setTileState((prev) => (prev.underlay ? { ...prev, underlay: null } : prev));
    }, UNDERLAY_MAX_MS);
    return () => window.clearTimeout(timer);
  }, [tileState.z, tileState.underlay]);

  const markTileSettled = useCallback((tileKey: string) => {
    settledKeysRef.current.add(tileKey);
    const needed = activeKeysRef.current;
    if (needed.length === 0) return;
    for (const key of needed) {
      if (!settledKeysRef.current.has(key)) return;
    }
    setTileState((prev) => (prev.underlay ? { ...prev, underlay: null } : prev));
  }, []);

  const activeXf = layerTransform(
    view,
    size,
    activeLayer.z,
    activeLayer.originTileX,
    activeLayer.originTileY,
  );
  const underlay = tileState.underlay;
  const underlayXf = underlay
    ? layerTransform(view, size, underlay.z, underlay.originTileX, underlay.originTileY)
    : null;

  return (
    <>
      <div
        className={cn(layerClassName, activeXf.isScaled && 'is-scaled')}
        style={{ transform: activeXf.transform }}
      >
        {activeLayer.tiles.map((tile) => (
          <img
            key={tile.key}
            className={cn(tileClassName)}
            src={tile.src}
            alt=""
            draggable={false}
            referrerPolicy="no-referrer"
            style={{
              left: `${(tile.tx - activeLayer.originTileX) * TILE_SIZE}px`,
              top: `${(tile.ty - activeLayer.originTileY) * TILE_SIZE}px`,
            }}
            onLoad={() => markTileSettled(tile.key)}
            onError={() => markTileSettled(tile.key)}
          />
        ))}
      </div>

      {underlay && underlayXf ? (
        <div
          className={cn(layerClassName, 'is-underlay', underlayXf.isScaled && 'is-scaled')}
          style={{ transform: underlayXf.transform }}
          aria-hidden
        >
          {underlay.tiles.map((tile) => (
            <img
              key={tile.key}
              className={cn(tileClassName)}
              src={tile.src}
              alt=""
              draggable={false}
              referrerPolicy="no-referrer"
              style={{
                left: `${(tile.tx - underlay.originTileX) * TILE_SIZE}px`,
                top: `${(tile.ty - underlay.originTileY) * TILE_SIZE}px`,
              }}
            />
          ))}
        </div>
      ) : null}
    </>
  );
}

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
