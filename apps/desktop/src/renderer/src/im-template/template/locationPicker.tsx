/**
 * 位置选点地图 —— **手写的 slippy map**（高德栅格瓦片），不依赖任何地图 SDK。
 *
 * 为什么不用地图 JS API：本应用的 CSP 是 `script-src 'self'`（见 index.html），引第三方
 * SDK 要放开脚本边界 —— 那是 XSS 的主防线，为一个选点组件不值得。瓦片是纯 `<img>`，
 * 只需 `img-src` 放行，无 key、无鉴权。
 *
 * 坐标：瓦片本身是 GCJ-02 的，所以从地图上读出来的经纬度就是 GCJ-02 —— 正好是
 * QQ 位置卡片要的那一套，不需要任何火星坐标转换。
 *
 * 交互：拖拽平移、滚轮 / 按钮缩放、单击（没拖动的那一下）落点。落点用图钉标出，
 * 与父级的经纬度输入框双向同步。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Loader2, LocateFixed, Minus, Plus } from 'lucide-react';
import { locationPoint } from '@weq/service/location-ark';
import { cn } from './classNames';
import { DEFAULT_CENTER, DEFAULT_ZOOM, project, formatCoordinate } from './locationPicker.shared';
import { type MapView, MIN_ZOOM, MAX_ZOOM, clampView } from './locationShareMap.shared';
import { SlippyMapTiles } from './slippyMap';
import { useSlippyMapInteraction } from './slippyMap.shared';

export function LocationPicker({
  latitude,
  longitude,
  onPick,
  onLocate,
  locating,
  disabled,
}: {
  /** 纬度（十进制度字符串）。空 = 还没落点。 */
  latitude: string;
  /** 经度（十进制度字符串）。空 = 还没落点。 */
  longitude: string;
  /** 点选回调；`onPick(lat, lng)` 都是定长小数字符串。 */
  onPick: (latitude: string, longitude: string) => void;
  /** 未落点时显示的「使用当前位置」回调；不传则不显示该入口。 */
  onLocate?: () => void;
  locating?: boolean;
  disabled?: boolean;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const picked = useMemo(() => locationPoint(latitude, longitude), [latitude, longitude]);

  const [view, setView] = useState<MapView>(() =>
    clampView({
      lng: picked?.lng ?? DEFAULT_CENTER.lng,
      lat: picked?.lat ?? DEFAULT_CENTER.lat,
      zoom: DEFAULT_ZOOM,
    }),
  );
  // 原生滚轮与指针监听里要同步读/写「当前视野」，避免 React 批处理间隔内的帧错拍。
  const viewRef = useRef(view);
  viewRef.current = view;
  /** 最近一次**地图内**落点的坐标签名：自己点的不用再「飞过去」，否则地图会在光标下跳。 */
  const internalPickRef = useRef<string | null>(null);

  const commitView = useCallback((next: MapView) => {
    const clamped = clampView(next);
    viewRef.current = clamped;
    setView(clamped);
  }, []);

  // 容器尺寸：瓦片要按可视区裁，尺寸靠 ResizeObserver 拿。
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const measure = (): void => setSize({ width: host.clientWidth, height: host.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(host);
    return () => observer.disconnect();
  }, []);

  // 经纬度**从外面**改了（搜索选了一条 / 用户在输入框里敲了坐标）：只在目标跑出
  // 视野时才跟着飞过去 —— 视野内不动，免得每敲一位数字地图都跳一下。
  // 地图内自己落的那一下直接跳过（否则地图会在光标下面跳走）。
  useEffect(() => {
    if (!picked) return;
    if (internalPickRef.current === `${latitude}|${longitude}`) return;
    const current = viewRef.current;
    const rect = hostRef.current?.getBoundingClientRect();
    const centerPx = project(current.lng, current.lat, current.zoom);
    const targetPx = project(picked.lng, picked.lat, current.zoom);
    const halfWidth = (rect?.width ?? 0) / 2;
    const halfHeight = (rect?.height ?? 0) / 2;
    const visible =
      Math.abs(targetPx.x - centerPx.x) <= halfWidth * 0.8 &&
      Math.abs(targetPx.y - centerPx.y) <= halfHeight * 0.8;
    if (visible) return;
    setView((v) => clampView({ ...v, lng: picked.lng, lat: picked.lat }));
  }, [latitude, longitude, picked]);

  const { zoomStep, pointerProps } = useSlippyMapInteraction({
    hostRef,
    viewRef,
    commitView,
    disabled,
    // 按钮自己处理点击，不能让地图捕获其指针并误把缩放当成选点。
    shouldIgnorePointerTarget: (target) => Boolean((target as Element | null)?.closest('button')),
    onTap: ({ geo }) => {
      const lat = formatCoordinate(geo.lat);
      const lng = formatCoordinate(geo.lng);
      internalPickRef.current = `${lat}|${lng}`;
      onPick(lat, lng);
    },
  });

  const centerPx = project(view.lng, view.lat, view.zoom);
  const markerPx = picked ? project(picked.lng, picked.lat, view.zoom) : null;

  return (
    <div
      className={cn('ark-map', disabled && 'is-disabled')}
      ref={hostRef}
      {...pointerProps}
      role="application"
      aria-label="位置选点地图"
    >
      <SlippyMapTiles
        view={view}
        size={size}
        layerClassName="ark-map-tiles"
        tileClassName="ark-map-tile"
      />

      {markerPx ? (
        <span
          className={cn('ark-map-pin')}
          style={{
            left: `${size.width / 2 + (markerPx.x - centerPx.x)}px`,
            top: `${size.height / 2 + (markerPx.y - centerPx.y)}px`,
          }}
          aria-hidden
        >
          <svg viewBox="0 0 24 24" width="24" height="24">
            <path
              d="M12 2c-3.9 0-7 3.1-7 7 0 5.1 7 13 7 13s7-7.9 7-13c0-3.9-3.1-7-7-7z"
              fill="currentColor"
            />
            <circle cx="12" cy="9" r="2.6" fill="#ffffff" />
          </svg>
        </span>
      ) : onLocate ? (
        <button
          type="button"
          className={cn('ark-map-hint', 'ark-map-locate')}
          title="通过设备定位使用当前位置"
          disabled={disabled || locating}
          aria-busy={locating}
          onClick={() => onLocate()}
        >
          {locating ? (
            <Loader2 size={13} strokeWidth={2.4} className={cn('ark-spin')} />
          ) : (
            <LocateFixed size={13} strokeWidth={2.2} />
          )}
          {locating ? '定位中…' : '使用当前位置'}
        </button>
      ) : null}

      <div className={cn('ark-map-zoom')}>
        <button
          type="button"
          title="放大"
          disabled={disabled || view.zoom >= MAX_ZOOM - 1e-4}
          onClick={() => zoomStep(1)}
        >
          <Plus size={13} strokeWidth={2.4} />
        </button>
        <button
          type="button"
          title="缩小"
          disabled={disabled || view.zoom <= MIN_ZOOM + 1e-4}
          onClick={() => zoomStep(-1)}
        >
          <Minus size={13} strokeWidth={2.4} />
        </button>
      </div>

      <span className={cn('ark-map-credit')}>© 高德地图</span>
    </div>
  );
}
