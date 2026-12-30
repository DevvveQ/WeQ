// @ts-nocheck
/**
 * 位置共享地图 —— 多成员头像标记 + 可交互的 slippy map。
 *
 * 与 `locationPicker.tsx` 同源（同一套高德栅格瓦片与 Web Mercator 投影），但那个
 * 组件是「选一个点」的受控输入框（固定 150px 高、视口不可控、单图钉），位置共享
 * 要的是「看一屋子人在哪 + 自己随时能挪」：
 *
 *   - 视口（中心 / 缩放）由外部控制，便于「跟随我」；
 *   - 每个成员一个头像标记，自己高亮；
 *   - 点击地图 = 把自己挪过去（可选）；
 *   - 拖拽平移、滚轮/按钮缩放。
 *
 * CSP：瓦片是纯 `<img>`，`img-src` 已放行 `https://*.is.autonavi.com`。
 * 坐标全程 GCJ-02 —— 瓦片与 QQ 的共享协议是同一套，不需要火星坐标转换。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from 'react';
import { LocateFixed, MapPin, Minus, Plus, X } from 'lucide-react';
import { cn } from './classNames';
import { Avatar } from './primitives';
import { project, tileUrl, unproject } from './locationPicker.shared';
import {
  type MapPinchSession,
  type MapView,
  MIN_ZOOM,
  MAX_ZOOM,
  clampView,
  computePinchMapView,
  computePinchPair,
  createWheelZoomState,
  distanceMeters,
  formatDistance,
  formatReportAge,
  stepWheelZoom,
} from './locationShareMap.shared';

const TILE_SIZE = 256;
/** 拖拽判定阈值（像素）：超过就不算「点击落点」。 */
const CLICK_SLOP = 5;
/** 触摸双击放大窗口（毫秒 / 像素）。 */
const DOUBLE_TAP_MS = 300;
const DOUBLE_TAP_SLOP = 28;

/** 地图上的一个成员标记。 */
export interface MapMember {
  /** 稳定 key（uin 字符串，或 'self'）。 */
  id: string;
  /** 显示名（昵称 / 群名片），用于头像兜底与展示。 */
  name: string;
  avatarUrl?: string | null;
  /** 头像兜底种子（通常给 uid 或 uin）。 */
  seed?: string;
  longitude: number;
  latitude: number;
  /** 是不是自己 —— 自己用主题色描边 + 呼吸圈。 */
  isSelf?: boolean;
  /** 最近一次上报距今多少秒；用于「位置陈旧」的视觉提示。 */
  ageSeconds?: number;
  /** 已知地名 / 地址提示（例如自己通过搜索选中的地点）。 */
  addressHint?: string | null;
}

export function LocationShareMap({
  view,
  onViewChange,
  members,
  onPick,
  pickEnabled = false,
  pickHint,
  onCancelPick,
  selfPosition,
  selectedMemberId,
  followedMemberId,
  onSelectMember,
  onFollowMember,
  resolveAddress,
  onSizeChange,
  className,
}: {
  view: MapView;
  onViewChange: (next: MapView) => void;
  members: MapMember[];
  /** 点地图落点（把自己挪过去）；`pickEnabled` 为假时不触发。 */
  onPick?: (longitude: number, latitude: number) => void;
  pickEnabled?: boolean;
  /** 选点模式顶部提示文案。 */
  pickHint?: string;
  onCancelPick?: () => void;
  /** 自己的坐标，用于计算其他成员与我的距离。 */
  selfPosition?: { longitude: number; latitude: number };
  /** 当前选中查看详情的成员 id。 */
  selectedMemberId?: string | null;
  /** 当前视角跟随的成员 id。 */
  followedMemberId?: string | null;
  onSelectMember?: (member: MapMember | null) => void;
  onFollowMember?: (member: MapMember) => void;
  /** 懒解析某个坐标的大概地址。 */
  resolveAddress?: (longitude: number, latitude: number) => Promise<string | null>;
  onSizeChange?: (size: { width: number; height: number }) => void;
  className?: string;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [resolvedAddress, setResolvedAddress] = useState<{
    key: string;
    text: string | null;
    loading: boolean;
  }>({ key: '', text: null, loading: false });
  const onSizeChangeRef = useRef(onSizeChange);
  onSizeChangeRef.current = onSizeChange;
  // 原生滚轮监听里要读当前视野，但不想让 effect 跟着 view 重挂。
  const safeView = useMemo(() => clampView(view), [view]);
  const viewRef = useRef(safeView);
  viewRef.current = safeView;
  const wheelStateRef = useRef(createWheelZoomState());

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const measure = (): void => {
      const next = { width: host.clientWidth, height: host.clientHeight };
      setSize(next);
      onSizeChangeRef.current?.(next);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(host);
    return () => observer.disconnect();
  }, []);

  /** 屏幕坐标 → 地理坐标。 */
  const geoAt = useCallback((clientX: number, clientY: number) => {
    const host = hostRef.current;
    const current = viewRef.current;
    if (!host) return { lng: current.lng, lat: current.lat };
    const rect = host.getBoundingClientRect();
    const centerPx = project(current.lng, current.lat, current.zoom);
    return unproject(
      centerPx.x + (clientX - rect.left) - rect.width / 2,
      centerPx.y + (clientY - rect.top) - rect.height / 2,
      current.zoom,
    );
  }, []);

  /** 缩放；给了锚点就让锚点下的地理坐标停在屏幕上的同一处。 */
  const zoomBy = useCallback(
    (delta: number, anchor?: { lng: number; lat: number }) => {
      const current = viewRef.current;
      const zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.round(current.zoom + delta)));
      if (zoom === current.zoom) return;
      if (!anchor) {
        onViewChange(clampView({ ...current, zoom }));
        return;
      }
      const before = project(anchor.lng, anchor.lat, current.zoom);
      const after = project(anchor.lng, anchor.lat, zoom);
      const centerPx = project(current.lng, current.lat, current.zoom);
      const next = unproject(
        centerPx.x + (after.x - before.x),
        centerPx.y + (after.y - before.y),
        zoom,
      );
      onViewChange(clampView({ lng: next.lng, lat: next.lat, zoom }));
    },
    [onViewChange],
  );

  // 滚轮/触控板缩放要 preventDefault，React 的合成 wheel 是 passive 的 —— 挂原生监听。
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const onWheel = (event: WheelEvent): void => {
      // 详情卡片内部滚动或纯横向触控板滑动不抢事件。
      if ((event.target as Element | null)?.closest('[data-map-interactive="popover"]')) return;
      if (
        event.deltaY === 0 ||
        (!event.ctrlKey && Math.abs(event.deltaX) > Math.abs(event.deltaY) * 2)
      ) {
        return;
      }
      event.preventDefault();
      const { delta, nextState } = stepWheelZoom(
        wheelStateRef.current,
        event.deltaY,
        event.deltaMode,
        event.ctrlKey,
        Date.now(),
      );
      wheelStateRef.current = nextState;
      if (delta !== 0) {
        zoomBy(delta, geoAt(event.clientX, event.clientY));
      }
    };
    host.addEventListener('wheel', onWheel, { passive: false });
    return () => host.removeEventListener('wheel', onWheel);
  }, [zoomBy, geoAt]);

  const selectedMember = useMemo(
    () => (selectedMemberId ? (members.find((m) => m.id === selectedMemberId) ?? null) : null),
    [members, selectedMemberId],
  );

  const selectedAddressHint = selectedMember?.addressHint ?? null;
  const selectedCoordKey = selectedMember
    ? `${selectedMember.latitude.toFixed(4)},${selectedMember.longitude.toFixed(4)}`
    : '';
  const selectedLatRounded = selectedMember ? Number(selectedMember.latitude.toFixed(4)) : null;
  const selectedLngRounded = selectedMember ? Number(selectedMember.longitude.toFixed(4)) : null;

  useEffect(() => {
    if (!selectedCoordKey || selectedLatRounded === null || selectedLngRounded === null) {
      setResolvedAddress({ key: '', text: null, loading: false });
      return;
    }
    if (selectedAddressHint) {
      setResolvedAddress({ key: selectedCoordKey, text: selectedAddressHint, loading: false });
      return;
    }
    if (!resolveAddress) {
      setResolvedAddress({ key: selectedCoordKey, text: null, loading: false });
      return;
    }
    let alive = true;
    setResolvedAddress({ key: selectedCoordKey, text: null, loading: true });
    void resolveAddress(selectedLngRounded, selectedLatRounded)
      .then((text) => {
        if (!alive) return;
        setResolvedAddress({ key: selectedCoordKey, text: text?.trim() || null, loading: false });
      })
      .catch(() => {
        if (!alive) return;
        setResolvedAddress({ key: selectedCoordKey, text: null, loading: false });
      });
    return () => {
      alive = false;
    };
  }, [
    selectedAddressHint,
    selectedCoordKey,
    selectedLatRounded,
    selectedLngRounded,
    resolveAddress,
  ]);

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
  const hadPinchRef = useRef(false);
  const lastTapRef = useRef<{ time: number; x: number; y: number } | null>(null);
  const lastTouchDoubleTapAtRef = useRef(0);
  const [pinchScale, setPinchScale] = useState(1);

  const getFirstPair = useCallback(() => {
    const iter = pointersRef.current.values();
    const a = iter.next().value;
    const b = iter.next().value;
    if (!a || !b) return null;
    return computePinchPair(a, b);
  }, []);

  const offsetFromCenter = useCallback((clientX: number, clientY: number) => {
    const host = hostRef.current;
    if (!host) return { x: 0, y: 0 };
    const rect = host.getBoundingClientRect();
    return {
      x: clientX - rect.left - rect.width / 2,
      y: clientY - rect.top - rect.height / 2,
    };
  }, []);

  function handlePointerDown(event: ReactPointerEvent<HTMLDivElement>): void {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    // 按钮、成员标记与浮窗自己处理点击，不能被地图容器捕获指针拦截。
    if ((event.target as Element | null)?.closest('button, [data-map-interactive]')) {
      lastTapRef.current = null;
      return;
    }
    if (!pointersRef.current.has(event.pointerId) && pointersRef.current.size >= 2) return;
    pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    event.currentTarget.setPointerCapture?.(event.pointerId);

    if (pointersRef.current.size === 2) {
      hadPinchRef.current = true;
      dragRef.current = null;
      lastTapRef.current = null;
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
  }

  function handlePointerMove(event: ReactPointerEvent<HTMLDivElement>): void {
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
      const { view: nextView, visualScale } = computePinchMapView(
        pinchRef.current,
        pair.dist,
        offset.x,
        offset.y,
      );
      setPinchScale(visualScale);
      onViewChange(nextView);
      return;
    }

    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    drag.moved = Math.max(drag.moved, Math.hypot(dx, dy));
    const startPx = project(drag.lng, drag.lat, viewRef.current.zoom);
    const next = unproject(startPx.x - dx, startPx.y - dy, viewRef.current.zoom);
    onViewChange(clampView({ ...viewRef.current, lng: next.lng, lat: next.lat }));
  }

  function finishPointer(event: ReactPointerEvent<HTMLDivElement>, cancelled: boolean): void {
    if (!pointersRef.current.has(event.pointerId)) return;
    const pinchBefore = pinchRef.current;
    const pairBefore = pinchBefore && pointersRef.current.size >= 2 ? getFirstPair() : null;
    pointersRef.current.delete(event.pointerId);
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }

    if (pinchBefore && pointersRef.current.size < 2) {
      let committed = viewRef.current;
      if (pairBefore && pinchBefore.startDist >= 2 && pairBefore.dist >= 2) {
        const offset = offsetFromCenter(pairBefore.midX, pairBefore.midY);
        committed = computePinchMapView(pinchBefore, pairBefore.dist, offset.x, offset.y, {
          commitScaleOne: true,
        }).view;
        onViewChange(committed);
      }
      pinchRef.current = null;
      setPinchScale(1);
      if (pointersRef.current.size === 1) {
        const remaining = pointersRef.current.entries().next().value;
        if (remaining) {
          const [remId, remPos] = remaining;
          dragRef.current = {
            pointerId: remId,
            startX: remPos.x,
            startY: remPos.y,
            lng: committed.lng,
            lat: committed.lat,
            moved: CLICK_SLOP + 1,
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
    if (cancelled || hadPinch || !drag || drag.pointerId !== event.pointerId) {
      lastTapRef.current = null;
      return;
    }
    // 拖动过就不是点击。
    if (drag.moved > CLICK_SLOP) {
      lastTapRef.current = null;
      return;
    }
    if (pickEnabled && onPick) {
      lastTapRef.current = null;
      const geo = geoAt(event.clientX, event.clientY);
      onPick(geo.lng, geo.lat);
      return;
    }
    if (event.pointerType !== 'mouse') {
      const now = Date.now();
      const prev = lastTapRef.current;
      if (
        prev &&
        now - prev.time <= DOUBLE_TAP_MS &&
        Math.hypot(event.clientX - prev.x, event.clientY - prev.y) <= DOUBLE_TAP_SLOP
      ) {
        lastTapRef.current = null;
        lastTouchDoubleTapAtRef.current = now;
        zoomBy(1, geoAt(event.clientX, event.clientY));
        return;
      }
      lastTapRef.current = { time: now, x: event.clientX, y: event.clientY };
    }
    if (selectedMember && onSelectMember) {
      onSelectMember(null);
    }
  }

  function handlePointerUp(event: ReactPointerEvent<HTMLDivElement>): void {
    finishPointer(event, false);
  }

  function handlePointerCancel(event: ReactPointerEvent<HTMLDivElement>): void {
    finishPointer(event, true);
  }

  function handleDoubleClick(event: ReactMouseEvent<HTMLDivElement>): void {
    if (pickEnabled) return;
    if ((event.target as Element | null)?.closest('button, [data-map-interactive]')) return;
    event.preventDefault();
    // 触屏/触控笔双击可能紧接着派发兼容性 dblclick，450ms 内不重复放大。
    if (Date.now() - lastTouchDoubleTapAtRef.current < 450) return;
    zoomBy(1, geoAt(event.clientX, event.clientY));
  }

  const centerPx = project(safeView.lng, safeView.lat, safeView.zoom);
  const originX = centerPx.x - size.width / 2;
  const originY = centerPx.y - size.height / 2;
  const tileCount = 2 ** safeView.zoom;

  const tiles: Array<{ key: string; src: string; left: number; top: number }> = [];
  if (size.width > 0 && size.height > 0) {
    // 捏合缩小时（pinchScale < 1）向外扩充瓦片覆盖区，避免视野边缘露白。
    const padScale = pinchScale < 1 ? 1 / pinchScale : 1;
    const halfSpanW = (size.width / 2) * padScale;
    const halfSpanH = (size.height / 2) * padScale;
    const startX = Math.floor((centerPx.x - halfSpanW) / TILE_SIZE);
    const endX = Math.floor((centerPx.x + halfSpanW) / TILE_SIZE);
    const startY = Math.floor((centerPx.y - halfSpanH) / TILE_SIZE);
    const endY = Math.floor((centerPx.y + halfSpanH) / TILE_SIZE);
    for (let tx = startX; tx <= endX; tx += 1) {
      for (let ty = startY; ty <= endY; ty += 1) {
        if (ty < 0 || ty >= tileCount) continue;
        const wrapped = ((tx % tileCount) + tileCount) % tileCount;
        tiles.push({
          key: `${safeView.zoom}/${tx}/${ty}`,
          src: tileUrl(safeView.zoom, wrapped, ty),
          left: tx * TILE_SIZE - originX,
          top: ty * TILE_SIZE - originY,
        });
      }
    }
  }

  const selectedDistance =
    selectedMember && !selectedMember.isSelf && selfPosition
      ? formatDistance(distanceMeters(selfPosition, selectedMember))
      : null;
  const selectedStale = Boolean(
    selectedMember && !selectedMember.isSelf && (selectedMember.ageSeconds ?? 0) > 60,
  );
  const selectedFollowed = Boolean(selectedMember && followedMemberId === selectedMember.id);

  return (
    <div
      className={cn('lbs-map', pickEnabled && 'is-pickable', className)}
      ref={hostRef}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerCancel}
      onLostPointerCapture={handlePointerCancel}
      onDoubleClick={handleDoubleClick}
      role="application"
      aria-label="位置共享地图"
    >
      <div
        className={cn('lbs-map-tiles')}
        style={
          pinchScale !== 1
            ? { transform: `scale(${pinchScale})`, transformOrigin: 'center center' }
            : undefined
        }
      >
        {tiles.map((tile) => (
          <img
            key={tile.key}
            className={cn('lbs-map-tile')}
            src={tile.src}
            alt=""
            draggable={false}
            referrerPolicy="no-referrer"
            style={{ left: `${tile.left}px`, top: `${tile.top}px` }}
          />
        ))}
      </div>

      {members.map((member) => {
        const px = project(member.longitude, member.latitude, safeView.zoom);
        const left = size.width / 2 + (px.x - centerPx.x) * pinchScale;
        const top = size.height / 2 + (px.y - centerPx.y) * pinchScale;
        // 视野外的标记不渲染 —— 否则它们会以「贴在边缘」的假位置出现。
        if (left < -80 || top < -80 || left > size.width + 80 || top > size.height + 80) {
          return null;
        }
        const stale = !member.isSelf && (member.ageSeconds ?? 0) > 60;
        const isSelected = selectedMemberId === member.id;
        const distLabel =
          !member.isSelf && selfPosition
            ? formatDistance(distanceMeters(selfPosition, member))
            : null;
        const tooltip = member.isSelf
          ? `${member.name}（我）`
          : `${member.name}${distLabel ? ` · 距我 ${distLabel}` : ''} · ${formatReportAge(member.ageSeconds)}`;
        return (
          <button
            key={member.id}
            type="button"
            data-map-interactive="member"
            className={cn(
              'lbs-map-member',
              member.isSelf && 'is-self',
              stale && 'is-stale',
              isSelected && 'is-selected',
            )}
            style={{ left: `${left}px`, top: `${top}px` }}
            title={tooltip}
            aria-label={tooltip}
            aria-pressed={isSelected}
            onClick={(event) => {
              event.stopPropagation();
              onSelectMember?.(isSelected ? null : member);
            }}
          >
            {member.isSelf ? <span className={cn('lbs-map-self-ring')} aria-hidden /> : null}
            <span className={cn('lbs-map-avatar')}>
              <Avatar
                name={member.name}
                avatarUrl={member.avatarUrl ?? null}
                seed={member.seed ?? member.id}
              />
            </span>
            <span className={cn('lbs-map-label')}>
              <span className={cn('lbs-map-label-name')}>{member.name}</span>
              {distLabel ? <span className={cn('lbs-map-label-dist')}>{distLabel}</span> : null}
            </span>
          </button>
        );
      })}

      {pickEnabled && pickHint ? (
        <div className={cn('lbs-map-pick-banner')} data-map-interactive="popover">
          <MapPin size={12} strokeWidth={2.2} />
          <span>{pickHint}</span>
          {onCancelPick ? (
            <button type="button" className={cn('lbs-map-pick-cancel')} onClick={onCancelPick}>
              取消
            </button>
          ) : null}
        </div>
      ) : null}

      <div className={cn('lbs-map-zoom')} data-map-interactive="zoom">
        <button
          type="button"
          title="放大"
          aria-label="放大地图"
          disabled={safeView.zoom >= MAX_ZOOM}
          onClick={() => zoomBy(1)}
        >
          <Plus size={13} strokeWidth={2.4} />
        </button>
        <button
          type="button"
          title="缩小"
          aria-label="缩小地图"
          disabled={safeView.zoom <= MIN_ZOOM}
          onClick={() => zoomBy(-1)}
        >
          <Minus size={13} strokeWidth={2.4} />
        </button>
      </div>

      {selectedMember ? (
        <div
          className={cn('lbs-map-member-card')}
          data-map-interactive="popover"
          role="region"
          aria-label={`${selectedMember.name}的位置详情`}
        >
          <div className={cn('lbs-map-member-card-head')}>
            <span className={cn('lbs-map-member-card-avatar')}>
              <Avatar
                name={selectedMember.name}
                avatarUrl={selectedMember.avatarUrl ?? null}
                seed={selectedMember.seed ?? selectedMember.id}
              />
            </span>
            <div className={cn('lbs-map-member-card-meta')}>
              <div className={cn('lbs-map-member-card-title')}>
                <strong>{selectedMember.name}</strong>
                {selectedMember.isSelf ? (
                  <span className={cn('lbs-badge', 'is-self')}>我</span>
                ) : selectedStale ? (
                  <span className={cn('lbs-badge', 'is-stale')}>较久未更新</span>
                ) : (
                  <span className={cn('lbs-badge', 'is-live')}>在线</span>
                )}
              </div>
              <div className={cn('lbs-map-member-card-sub')}>
                {selectedDistance ? <span>距我 {selectedDistance}</span> : null}
                <span>
                  {selectedMember.isSelf
                    ? '当前设定位置'
                    : formatReportAge(selectedMember.ageSeconds)}
                </span>
              </div>
            </div>
            <button
              type="button"
              className={cn('lbs-map-member-card-close')}
              title="关闭"
              aria-label="关闭成员详情"
              onClick={() => onSelectMember?.(null)}
            >
              <X size={13} strokeWidth={2.2} />
            </button>
          </div>
          <div className={cn('lbs-map-member-card-addr')}>
            <MapPin size={12} strokeWidth={2.1} />
            <span>
              {resolvedAddress.key === selectedCoordKey && resolvedAddress.text
                ? resolvedAddress.text
                : resolvedAddress.loading
                  ? '正在解析大概地址…'
                  : `${selectedMember.latitude.toFixed(5)}, ${selectedMember.longitude.toFixed(5)}`}
            </span>
          </div>
          {onFollowMember ? (
            <div className={cn('lbs-map-member-card-actions')}>
              <button
                type="button"
                className={cn('lbs-map-card-btn', selectedFollowed && 'is-on')}
                onClick={() => onFollowMember(selectedMember)}
              >
                <LocateFixed size={12} strokeWidth={2.2} />
                {selectedFollowed
                  ? '正在跟随（点击取消）'
                  : selectedMember.isSelf
                    ? '跟随我'
                    : '定位并跟随'}
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      <span className={cn('lbs-map-credit')}>© 高德地图</span>
    </div>
  );
}
export type { MapView } from './locationShareMap.shared';
