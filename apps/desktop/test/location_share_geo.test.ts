// @vitest-environment node
/**
 * 位置共享的地理换算单测。
 *
 * 只测纯函数（摇杆 → 经纬度增量、多人视野拟合），不碰 React / DOM ——
 * 这两个函数出错的表现是「摇杆方向反了」「看全部时有人跑出画面」，
 * 在界面上很难一眼看出来，值得钉住。
 */

import { describe, expect, it } from 'vitest';
import {
  computeJoystickVector,
  describeJoystickSpeed,
  MAX_JOYSTICK_SPEED,
  MIN_JOYSTICK_SPEED,
  offsetLatLng,
  sliderToSpeed,
  speedToSlider,
} from '../src/renderer/src/im-template/template/locationShareJoystick.shared';
import {
  clampView,
  computePinchMapView,
  computePinchPair,
  computeWheelZoomDelta,
  distanceMeters,
  fitView,
  formatDistance,
  formatReportAge,
  resolveTileZoom,
  zoomViewAt,
} from '../src/renderer/src/im-template/template/locationShareMap.shared';
import { project } from '../src/renderer/src/im-template/template/locationPicker.shared';

describe('offsetLatLng', () => {
  it('向北 111.32 米约等于 +0.001 度纬度', () => {
    const next = offsetLatLng(30, 104, 111.32, 0);
    expect(next.latitude).toBeCloseTo(30.001, 5);
    expect(next.longitude).toBeCloseTo(104, 6);
  });

  it('向东同样距离时，经度增量随纬度放大（高纬更「窄」）', () => {
    const low = offsetLatLng(0, 0, 0, 1000);
    const high = offsetLatLng(60, 0, 0, 1000);
    // 纬度越高，同样的东向距离对应的经度变化越大。
    expect(high.longitude).toBeGreaterThan(low.longitude);
    // 赤道上 1000 米 ≈ 0.00898 度。
    expect(low.longitude).toBeCloseTo(1000 / 111320, 6);
  });

  it('纬度被夹在 ±85 度内（Web Mercator 可渲染范围）', () => {
    const next = offsetLatLng(84, 0, 1_000_000, 0);
    expect(next.latitude).toBeLessThanOrEqual(85);
  });

  it('经度跨 180 度时回绕到 [-180, 180)', () => {
    const next = offsetLatLng(0, 179.999, 0, 10_000);
    expect(next.longitude).toBeGreaterThanOrEqual(-180);
    expect(next.longitude).toBeLessThan(180);
  });
});

describe('computeJoystickVector / 无极对数速度映射', () => {
  it('死区内归零，超过半径任意远均稳定夹在单位圆上', () => {
    expect(computeJoystickVector(2, 1, 50)).toEqual({ x: 0, y: 0 });
    const far = computeJoystickVector(500, 0, 48);
    expect(far.x).toBeCloseTo(1, 6);
    expect(far.y).toBeCloseTo(0, 6);
    const diag = computeJoystickVector(300, -300, 48);
    expect(Math.hypot(diag.x, diag.y)).toBeCloseTo(1, 6);
    expect(diag.x).toBeCloseTo(Math.SQRT1_2, 5);
    expect(diag.y).toBeCloseTo(-Math.SQRT1_2, 5);
  });

  it('speedToSlider 与 sliderToSpeed 双向对数互逆，覆盖慢走到高速全区间', () => {
    expect(speedToSlider(MIN_JOYSTICK_SPEED)).toBe(0);
    expect(speedToSlider(MAX_JOYSTICK_SPEED)).toBe(1);
    expect(sliderToSpeed(0)).toBe(MIN_JOYSTICK_SPEED);
    expect(sliderToSpeed(1)).toBe(MAX_JOYSTICK_SPEED);
    for (const mps of [0.8, 1.4, 4, 8, 22, 40]) {
      expect(sliderToSpeed(speedToSlider(mps))).toBeCloseTo(mps, 2);
    }
    // 0..1000 全区间受控回算严格单调，无键盘左右微调卡死
    for (let step = 0; step <= 1000; step++) {
      const roundTrip = Math.round(speedToSlider(sliderToSpeed(step / 1000)) * 1000);
      expect(roundTrip).toBe(step);
    }
    expect(describeJoystickSpeed(1.4)).toMatchObject({ kmhText: '5.0 km/h', label: '步行' });
    expect(describeJoystickSpeed(22)).toMatchObject({ kmhText: '79 km/h', label: '驾车' });
    expect(describeJoystickSpeed(45)).toMatchObject({ kmhText: '162 km/h', label: '高速' });
  });
});

describe('fitView', () => {
  const SIZE = { width: 400, height: 300 };

  it('空列表返回 null', () => {
    expect(fitView([], SIZE)).toBeNull();
  });

  it('单个点给一个较近的缩放级别', () => {
    const view = fitView([{ longitude: 104, latitude: 30 }], SIZE);
    expect(view).not.toBeNull();
    expect(view!.lng).toBeCloseTo(104, 4);
    expect(view!.lat).toBeCloseTo(30, 4);
    expect(view!.zoom).toBe(16);
  });

  it('两个点都被收进视野（中心在两点中间）', () => {
    const points = [
      { longitude: 104.0, latitude: 30.0 },
      { longitude: 104.02, latitude: 30.02 },
    ];
    const view = fitView(points, SIZE)!;
    expect(view.lng).toBeCloseTo(104.01, 3);
    expect(view.lat).toBeCloseTo(30.01, 3);
    // 缩放要够大才能同时看到这两点（约 2km 跨度）。
    expect(view.zoom).toBeGreaterThan(10);
    expect(view.zoom).toBeLessThanOrEqual(18);
  });

  it('点越分散，缩放越小', () => {
    const tight = fitView(
      [
        { longitude: 104, latitude: 30 },
        { longitude: 104.001, latitude: 30.001 },
      ],
      SIZE,
    )!;
    const wide = fitView(
      [
        { longitude: 104, latitude: 30 },
        { longitude: 105, latitude: 31 },
      ],
      SIZE,
    )!;
    expect(wide.zoom).toBeLessThan(tight.zoom);
  });

  it('尺寸为 0 时返回 null（还没测量出容器）', () => {
    expect(fitView([{ longitude: 104, latitude: 30 }], { width: 0, height: 0 })).toBeNull();
  });

  it('fitView 返回有效范围内的连续 zoom，且所有点都落在留白后的可视区内', () => {
    const pts = [
      { longitude: 116.397, latitude: 39.909 },
      { longitude: 116.432, latitude: 39.927 },
    ];
    const size = { width: 420, height: 260 };
    const view = fitView(pts, size, 56)!;
    expect(view.zoom).toBeGreaterThanOrEqual(3);
    expect(view.zoom).toBeLessThanOrEqual(18);
    const centerPx = project(view.lng, view.lat, view.zoom);
    for (const pt of pts) {
      const px = project(pt.longitude, pt.latitude, view.zoom);
      expect(Math.abs(px.x - centerPx.x)).toBeLessThanOrEqual(size.width / 2 - 55);
      expect(Math.abs(px.y - centerPx.y)).toBeLessThanOrEqual(size.height / 2 - 55);
    }
  });
});

describe('clampView / resolveTileZoom / zoomViewAt', () => {
  it('clampView 保留小数 zoom 用于无极缩放并夹在 [3, 18] 区间内', () => {
    expect(clampView({ lng: 116.4, lat: 39.9, zoom: 14.6 }).zoom).toBeCloseTo(14.6, 6);
    expect(clampView({ lng: 116.4, lat: 39.9, zoom: 1.2 }).zoom).toBe(3);
    expect(clampView({ lng: 116.4, lat: 39.9, zoom: 22.8 }).zoom).toBe(18);
    expect(clampView({ lng: 116.4, lat: 39.9, zoom: Number.NaN }).zoom).toBe(15);
  });

  it('resolveTileZoom 始终返回整数层级并在半级临界点带迟滞防止抖动切换', () => {
    expect(resolveTileZoom(15.4)).toBe(15);
    expect(resolveTileZoom(15.6)).toBe(16);
    // 已有 tileZoom=15 时，15.60 在迟滞带内保持 15，越过 15.65 才升到 16
    expect(resolveTileZoom(15.6, 15)).toBe(15);
    expect(resolveTileZoom(15.7, 15)).toBe(16);
    // 升到 16 后轻微回撤到 15.40 不立刻回切，越过 15.35 才切回 15
    expect(resolveTileZoom(15.4, 16)).toBe(16);
    expect(resolveTileZoom(15.3, 16)).toBe(15);
    expect(Number.isInteger(resolveTileZoom(18.9))).toBe(true);
    expect(resolveTileZoom(18.9)).toBe(18);
    expect(resolveTileZoom(1.1)).toBe(3);
  });

  it('zoomViewAt 连续缩放时锚定光标处地理坐标不漂移，居中缩放不改中心经纬度', () => {
    const start = { lng: 116.397428, lat: 39.90923, zoom: 15 };
    const centered = zoomViewAt(start, 15.37, 0, 0);
    expect(centered.lng).toBe(start.lng);
    expect(centered.lat).toBe(start.lat);
    expect(centered.zoom).toBeCloseTo(15.37, 6);

    const offsetX = 65;
    const offsetY = -35;
    const startCenterPx = project(start.lng, start.lat, start.zoom);
    const anchored = zoomViewAt(start, 15.62, offsetX, offsetY);
    const afterCenterPx = project(anchored.lng, anchored.lat, anchored.zoom);
    // 用缩放前同一地理点投影到新 zoom，相对新中心仍落在 (offsetX, offsetY)
    const scale = 2 ** (anchored.zoom - start.zoom);
    const expectedAnchorPxX = (startCenterPx.x + offsetX) * scale;
    const expectedAnchorPxY = (startCenterPx.y + offsetY) * scale;
    expect(expectedAnchorPxX - afterCenterPx.x).toBeCloseTo(offsetX, 2);
    expect(expectedAnchorPxY - afterCenterPx.y).toBeCloseTo(offsetY, 2);
  });
});

describe('distanceMeters / formatDistance / formatReportAge', () => {
  it('计算距离并输出可读文案', () => {
    const same = distanceMeters(
      { longitude: 116.397428, latitude: 39.90923 },
      { longitude: 116.397428, latitude: 39.90923 },
    );
    expect(same).toBe(0);
    expect(formatDistance(same)).toBe('不到 10 米');

    // 向北约 0.001 度 ≈ 111 米
    const near = distanceMeters(
      { longitude: 116.397428, latitude: 39.90923 },
      { longitude: 116.397428, latitude: 39.91023 },
    );
    expect(near).toBeGreaterThan(100);
    expect(near).toBeLessThan(125);
    expect(formatDistance(near)).toMatch(/^\d+ 米$/);

    expect(formatDistance(1520)).toBe('1.5 公里');
    expect(formatDistance(128400)).toBe('128 公里');
  });

  it('格式化上报新鲜度', () => {
    expect(formatReportAge(undefined)).toBe('刚刚更新');
    expect(formatReportAge(2)).toBe('刚刚更新');
    expect(formatReportAge(18)).toBe('18 秒前更新');
    expect(formatReportAge(125)).toBe('2 分钟前更新');
    expect(formatReportAge(4000)).toBe('超过 1 小时前');
  });
});

describe('computeWheelZoomDelta', () => {
  it('忽略纯横向滑动（deltaY=0）与非法值', () => {
    expect(computeWheelZoomDelta(0, 0, false)).toBe(0);
    expect(computeWheelZoomDelta(Number.NaN, 0, true)).toBe(0);
  });

  it('触控板双指捏合（ctrlKey=true）与细粒度滚动直接产出连续浮点增量，无需等待阈值或冷却', () => {
    expect(computeWheelZoomDelta(-10, 0, true)).toBeCloseTo(0.1, 6);
    expect(computeWheelZoomDelta(5, 0, true)).toBeCloseTo(-0.05, 6);
    expect(computeWheelZoomDelta(-12, 0, false)).toBeCloseTo(0.05, 6);
    expect(computeWheelZoomDelta(-120, 0, false)).toBeCloseTo(0.5, 6);
  });

  it('行/页模式滚轮归一化并封顶单次最大跨度', () => {
    expect(computeWheelZoomDelta(-3, 1, false)).toBeCloseTo(0.5, 6);
    expect(computeWheelZoomDelta(-1, 2, false)).toBeCloseTo(1, 6);
    expect(computeWheelZoomDelta(-2000, 0, false)).toBe(1.5);
    expect(computeWheelZoomDelta(2000, 0, true)).toBe(-1.5);
  });
});

describe('computePinchPair / computePinchMapView', () => {
  it('双指放大与缩小输出连续浮点 zoom 并保持锚点在双指中点下', () => {
    const pair = computePinchPair({ x: 100, y: 120 }, { x: 200, y: 120 });
    expect(pair).toEqual({ midX: 150, midY: 120, dist: 100 });

    const session = {
      startDist: 100,
      startZoom: 15,
      anchorGeo: { lng: 116.397428, lat: 39.90923 },
    };

    // 拉大到 1.3 倍：直接保持 15 + log2(1.3) 连续级别，锚点偏离中心 (40, -20) 精准对齐
    const mid = computePinchMapView(session, 130, 40, -20);
    expect(mid.zoom).toBeCloseTo(15 + Math.log2(1.3), 5);
    const midCenterPx = project(mid.lng, mid.lat, mid.zoom);
    const midAnchorPx = project(session.anchorGeo.lng, session.anchorGeo.lat, mid.zoom);
    expect(midAnchorPx.x - midCenterPx.x).toBeCloseTo(40, 2);
    expect(midAnchorPx.y - midCenterPx.y).toBeCloseTo(-20, 2);

    // 拉大到 2.0 倍：zoom=16
    const zoomIn = computePinchMapView(session, 200, 40, -20);
    expect(zoomIn.zoom).toBeCloseTo(16, 5);

    // 缩小到 0.5 倍：zoom=14，锚点仍贴合 (-30, 15)
    const zoomOut = computePinchMapView(session, 50, -30, 15);
    expect(zoomOut.zoom).toBeCloseTo(14, 5);
    const outCenterPx = project(zoomOut.lng, zoomOut.lat, zoomOut.zoom);
    const outAnchorPx = project(session.anchorGeo.lng, session.anchorGeo.lat, zoomOut.zoom);
    expect(outAnchorPx.x - outCenterPx.x).toBeCloseTo(-30, 2);
    expect(outAnchorPx.y - outCenterPx.y).toBeCloseTo(15, 2);
  });

  it('捏合到极限缩放级时平稳停在 [3, 18] 区间内，不越界回弹', () => {
    const maxSession = {
      startDist: 100,
      startZoom: 18,
      anchorGeo: { lng: 116.4, lat: 39.9 },
    };
    const overMax = computePinchMapView(maxSession, 400, 0, 0);
    expect(overMax.zoom).toBe(18);

    const minSession = {
      startDist: 100,
      startZoom: 3,
      anchorGeo: { lng: 116.4, lat: 39.9 },
    };
    const underMin = computePinchMapView(minSession, 20, 0, 0);
    expect(underMin.zoom).toBe(3);
  });
});
