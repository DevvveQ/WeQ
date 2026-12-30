/**
 * 位置共享的地理换算单测。
 *
 * 只测纯函数（摇杆 → 经纬度增量、多人视野拟合），不碰 React / DOM ——
 * 这两个函数出错的表现是「摇杆方向反了」「看全部时有人跑出画面」，
 * 在界面上很难一眼看出来，值得钉住。
 */

import { describe, expect, it } from 'vitest';
import { offsetLatLng } from '../src/renderer/src/im-template/template/locationShareJoystick.shared';
import {
  clampView,
  computePinchMapView,
  computePinchPair,
  createWheelZoomState,
  distanceMeters,
  fitView,
  formatDistance,
  formatReportAge,
  stepWheelZoom,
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

  it('fitView 始终返回整数 zoom，防止高德栅格瓦片因小数 z 裂图', () => {
    const view = fitView(
      [
        { longitude: 116.397, latitude: 39.909 },
        { longitude: 116.432, latitude: 39.927 },
      ],
      { width: 420, height: 260 },
    )!;
    expect(Number.isInteger(view.zoom)).toBe(true);
    expect(view.zoom).toBeGreaterThanOrEqual(3);
    expect(view.zoom).toBeLessThanOrEqual(18);
  });
});

describe('clampView', () => {
  it('把小数 zoom 规整为整数并夹在有效范围内', () => {
    expect(clampView({ lng: 116.4, lat: 39.9, zoom: 14.6 }).zoom).toBe(15);
    expect(clampView({ lng: 116.4, lat: 39.9, zoom: 1.2 }).zoom).toBe(3);
    expect(clampView({ lng: 116.4, lat: 39.9, zoom: 22.8 }).zoom).toBe(18);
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

describe('stepWheelZoom', () => {
  it('忽略纯横向滑动（deltaY=0）', () => {
    const r = stepWheelZoom(createWheelZoomState(), 0, 0, false, 1000);
    expect(r.delta).toBe(0);
  });

  it('鼠标滚轮单格立即缩放一级，且在冷却期内防连跳', () => {
    const s0 = createWheelZoomState();
    const r1 = stepWheelZoom(s0, -100, 0, false, 1000);
    expect(r1.delta).toBe(1);
    // 30ms 内惯性事件不重复触发
    const r2 = stepWheelZoom(r1.nextState, -100, 0, false, 1030);
    expect(r2.delta).toBe(0);
    // 冷却过后再次滚动正常触发
    const r3 = stepWheelZoom(r2.nextState, 100, 0, false, 1200);
    expect(r3.delta).toBe(-1);
  });

  it('触控板细粒度滚动累计到阈值才触发，捏合手势更灵敏', () => {
    let state = createWheelZoomState();
    for (let i = 0; i < 4; i++) {
      const r = stepWheelZoom(state, -10, 0, false, 1000 + i * 16);
      expect(r.delta).toBe(0);
      state = r.nextState;
    }
    const triggered = stepWheelZoom(state, -10, 0, false, 1080);
    expect(triggered.delta).toBe(1);

    // 双指捏合 ctrlKey=true 在较小累计量即可触发
    const pinch = stepWheelZoom(createWheelZoomState(), -22, 0, true, 2000);
    expect(pinch.delta).toBe(1);
  });
});

describe('computePinchPair / computePinchMapView', () => {
  it('双指放大与缩小平滑切换整数级别并保持锚点在双指中点下', () => {
    const pair = computePinchPair({ x: 100, y: 120 }, { x: 200, y: 120 });
    expect(pair).toEqual({ midX: 150, midY: 120, dist: 100 });

    const session = {
      startDist: 100,
      startZoom: 15,
      anchorGeo: { lng: 116.397428, lat: 39.90923 },
    };

    // 拉大到 1.3 倍：还在 zoom=15，visualScale=1.3，锚点偏离中心 (40, -20) 仍准确对齐
    const mid = computePinchMapView(session, 130, 40, -20);
    expect(mid.view.zoom).toBe(15);
    expect(mid.visualScale).toBeCloseTo(1.3, 4);
    const midCenterPx = project(mid.view.lng, mid.view.lat, mid.view.zoom);
    const midAnchorPx = project(session.anchorGeo.lng, session.anchorGeo.lat, mid.view.zoom);
    expect((midAnchorPx.x - midCenterPx.x) * mid.visualScale).toBeCloseTo(40, 2);
    expect((midAnchorPx.y - midCenterPx.y) * mid.visualScale).toBeCloseTo(-20, 2);

    // 拉大到 2.0 倍：切到 zoom=16，visualScale=1
    const zoomIn = computePinchMapView(session, 200, 40, -20);
    expect(zoomIn.view.zoom).toBe(16);
    expect(zoomIn.visualScale).toBeCloseTo(1, 4);

    // 缩小到 0.5 倍：切到 zoom=14，松手 commitScaleOne 收口到 visualScale=1 且不漂移
    const zoomOut = computePinchMapView(session, 50, -30, 15, { commitScaleOne: true });
    expect(zoomOut.view.zoom).toBe(14);
    expect(zoomOut.visualScale).toBe(1);
    const outCenterPx = project(zoomOut.view.lng, zoomOut.view.lat, zoomOut.view.zoom);
    const outAnchorPx = project(session.anchorGeo.lng, session.anchorGeo.lat, zoomOut.view.zoom);
    expect(outAnchorPx.x - outCenterPx.x).toBeCloseTo(-30, 2);
    expect(outAnchorPx.y - outCenterPx.y).toBeCloseTo(15, 2);
  });

  it('捏合到极限缩放级时夹在 [3, 18] 区间内', () => {
    const maxSession = {
      startDist: 100,
      startZoom: 18,
      anchorGeo: { lng: 116.4, lat: 39.9 },
    };
    const overMax = computePinchMapView(maxSession, 400, 0, 0);
    expect(overMax.view.zoom).toBe(18);
    expect(overMax.visualScale).toBeLessThanOrEqual(2 ** 0.35 + 1e-6);

    const minSession = {
      startDist: 100,
      startZoom: 3,
      anchorGeo: { lng: 116.4, lat: 39.9 },
    };
    const underMin = computePinchMapView(minSession, 20, 0, 0);
    expect(underMin.view.zoom).toBe(3);
    expect(underMin.visualScale).toBeGreaterThanOrEqual(2 ** -0.35 - 1e-6);
  });
});
