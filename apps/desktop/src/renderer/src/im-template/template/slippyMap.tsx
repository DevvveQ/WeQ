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
import { cn } from './classNames';
import { TILE_SIZE, project, tileUrl } from './locationPicker.shared';
import { type MapView, resolveTileZoom } from './locationShareMap.shared';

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
