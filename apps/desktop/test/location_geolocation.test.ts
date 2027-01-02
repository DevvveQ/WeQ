import { act, createElement as h, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ArkLocationTab } from '../src/renderer/src/im-template/template/arkLocationTab';
import {
  emptyLocationDraft,
  type ArkLocationDraft,
} from '../src/renderer/src/im-template/template/arkLocationTab.shared';
import { LocationSharePanel } from '../src/renderer/src/im-template/template/locationSharePanel';
import {
  getDeviceLocation,
  wgs84ToGcj02,
  type DeviceLocation,
} from '../src/renderer/src/lib/geolocation';

const start = vi.hoisted(() => vi.fn());
const stop = vi.hoisted(() => vi.fn());
const report = vi.hoisted(() => vi.fn());
const query = vi.hoisted(() => vi.fn());

vi.mock('../src/renderer/src/trpc/client', () => ({
  client: {
    account: {
      locationShareStop: { mutate: stop },
      locationShareStart: { mutate: start },
      locationShareReport: { mutate: report },
      locationShareQuery: { query },
    },
  },
}));

vi.mock('../src/renderer/src/im-template/template/locationShareMap', () => ({
  LocationShareMap: () => null,
}));

vi.mock('../src/renderer/src/im-template/template/locationShareJoystick', () => ({
  LocationShareJoystick: () => null,
}));

const cleanups: Array<() => void> = [];
const WGS_BEIJING = { latitude: 39.908692, longitude: 116.397477 };
const GCJ_BEIJING = { latitude: 39.91009549393981, longitude: 116.40372056710368 };

function stubResizeObserver() {
  class FakeResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
}

function stubGeolocation(
  impl?: (
    success: PositionCallback,
    error?: PositionErrorCallback,
    options?: PositionOptions,
  ) => void,
) {
  const original = Object.getOwnPropertyDescriptor(navigator, 'geolocation');
  const getCurrentPosition = vi.fn(
    impl ??
      ((success: PositionCallback) =>
        success({ coords: { ...WGS_BEIJING } } as GeolocationPosition)),
  );
  Object.defineProperty(navigator, 'geolocation', {
    configurable: true,
    value: { getCurrentPosition },
  });
  cleanups.push(() => {
    if (original) Object.defineProperty(navigator, 'geolocation', original);
    else delete (navigator as { geolocation?: unknown }).geolocation;
  });
  return getCurrentPosition;
}

async function flush() {
  for (let index = 0; index < 6; index += 1) await Promise.resolve();
}

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.resetAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

describe('Geolocation 位置接入', () => {
  it('WGS-84 坐标转换为 GCJ-02，境外坐标保持不变', () => {
    const converted = wgs84ToGcj02(WGS_BEIJING.latitude, WGS_BEIJING.longitude);
    expect(converted.latitude).toBeCloseTo(GCJ_BEIJING.latitude, 6);
    expect(converted.longitude).toBeCloseTo(GCJ_BEIJING.longitude, 6);
    expect(wgs84ToGcj02(35.6762, 139.6503)).toEqual({
      latitude: 35.6762,
      longitude: 139.6503,
    });
  });

  it('浏览器定位不可用时回退到桌面端主进程网络定位', async () => {
    stubGeolocation((_success, error) =>
      error?.({
        code: 2,
        message: 'Failed to query location from network service.',
      } as GeolocationPositionError),
    );
    const fallback: DeviceLocation = {
      wgs84: WGS_BEIJING,
      gcj02: GCJ_BEIJING,
    };
    const getCurrent = vi.fn().mockResolvedValue({ ok: true, location: fallback });
    const originalWeq = Object.getOwnPropertyDescriptor(window, 'weq');
    Object.defineProperty(window, 'weq', {
      configurable: true,
      value: { deviceLocation: { getCurrent } },
    });
    cleanups.push(() => {
      if (originalWeq) Object.defineProperty(window, 'weq', originalWeq);
      else delete (window as { weq?: unknown }).weq;
    });
    await expect(getDeviceLocation()).resolves.toEqual(fallback);
    expect(getCurrent).toHaveBeenCalledTimes(1);
  });

  it('明确拒绝浏览器定位权限时不走桌面端回退', async () => {
    stubGeolocation((_success, error) => error?.({ code: 1 } as GeolocationPositionError));
    const getCurrent = vi.fn();
    const originalWeq = Object.getOwnPropertyDescriptor(window, 'weq');
    Object.defineProperty(window, 'weq', {
      configurable: true,
      value: { deviceLocation: { getCurrent } },
    });
    cleanups.push(() => {
      if (originalWeq) Object.defineProperty(window, 'weq', originalWeq);
      else delete (window as { weq?: unknown }).weq;
    });
    await expect(getDeviceLocation()).rejects.toMatchObject({ code: 1 });
    expect(getCurrent).not.toHaveBeenCalled();
  });

  it('桌面端网络定位失败时把原因抛给界面', async () => {
    stubGeolocation((_success, error) => error?.({ code: 2 } as GeolocationPositionError));
    const getCurrent = vi.fn().mockResolvedValue({
      ok: false,
      error: '无法通过网络获取当前位置，请检查网络后重试或手动选择位置',
    });
    const originalWeq = Object.getOwnPropertyDescriptor(window, 'weq');
    Object.defineProperty(window, 'weq', {
      configurable: true,
      value: { deviceLocation: { getCurrent } },
    });
    cleanups.push(() => {
      if (originalWeq) Object.defineProperty(window, 'weq', originalWeq);
      else delete (window as { weq?: unknown }).weq;
    });
    await expect(getDeviceLocation()).rejects.toThrow(
      '无法通过网络获取当前位置，请检查网络后重试或手动选择位置',
    );
  });

  it('发送位置面板打开时不静默获取定位，点击按钮后填入坐标和地址', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    stubResizeObserver();
    const getCurrentPosition = stubGeolocation();
    const reverse = vi.fn().mockResolvedValue({
      title: '天安门广场',
      address: '东长安街',
      region: '北京市东城区',
    });
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    let latest: ArkLocationDraft = emptyLocationDraft();
    function Host() {
      const [value, setValue] = useState<ArkLocationDraft>(emptyLocationDraft);
      latest = value;
      return h(ArkLocationTab, {
        value,
        onChange: (patch) => setValue((current) => ({ ...current, ...patch })),
        provider: {
          suggest: vi.fn().mockResolvedValue([]),
          reverse,
        },
      });
    }
    try {
      act(() => root.render(h(Host)));
      expect(getCurrentPosition).not.toHaveBeenCalled();
      expect(reverse).not.toHaveBeenCalled();
      expect(host.querySelector('.ark-use-location')).toBeNull();
      expect(host.textContent).not.toContain('点地图落点');
      expect(host.querySelector('.ark-map-hint')?.textContent).toContain('使用当前位置');

      await act(async () => {
        host.querySelector<HTMLButtonElement>('.ark-map-hint')!.click();
        await flush();
      });
      expect(getCurrentPosition).toHaveBeenCalledTimes(1);
      expect(reverse).toHaveBeenCalledWith(
        expect.closeTo(GCJ_BEIJING.latitude, 5),
        expect.closeTo(GCJ_BEIJING.longitude, 5),
      );
      expect(latest).toMatchObject({
        latitude: '39.910095',
        longitude: '116.403721',
        address: '天安门广场，东长安街',
        region: '北京市东城区',
      });
      expect(host.querySelector('.ark-map-hint')).toBeNull();
      expect(host.querySelector('.ark-map-pin')).toBeTruthy();
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('发送位置面板拒绝定位时提示原因且不改动已有坐标', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    stubResizeObserver();
    const getCurrentPosition = stubGeolocation((_success, error) =>
      error?.({ code: 1 } as GeolocationPositionError),
    );
    const reverse = vi.fn();
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const onChange = vi.fn();
    try {
      act(() =>
        root.render(
          h(ArkLocationTab, {
            value: emptyLocationDraft(),
            onChange,
            provider: { suggest: vi.fn().mockResolvedValue([]), reverse },
          }),
        ),
      );
      await act(async () => {
        host.querySelector<HTMLButtonElement>('.ark-map-hint')!.click();
        await flush();
      });
      expect(getCurrentPosition).toHaveBeenCalledTimes(1);
      expect(reverse).not.toHaveBeenCalled();
      expect(onChange).not.toHaveBeenCalled();
      expect(host.querySelector('.ark-locate-error')?.textContent).toContain('未授予定位权限');
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('位置共享面板仅在点击按钮时定位，并用作共享初始位置', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const getCurrentPosition = stubGeolocation();
    start.mockResolvedValue({ ok: true });
    stop.mockResolvedValue({ ok: true });
    report.mockResolvedValue({ ok: true, interval: 2 });
    query.mockResolvedValue({ ok: true, status: 2, interval: 5, members: [] });
    const reverse = vi.fn(
      () =>
        new Promise<{ title: string; address: string; region: string }>((resolve) =>
          setTimeout(
            () =>
              resolve({
                title: '天安门广场',
                address: '东长安街',
                region: '北京市东城区',
              }),
            0,
          ),
        ),
    );
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          h(LocationSharePanel, {
            scene: 'c2c',
            peer: 20002,
            selfUin: 10001,
            selfName: '我',
            conversationName: '小明',
            location: { suggest: vi.fn().mockResolvedValue([]), reverse },
          }),
        );
        await flush();
      });
      expect(getCurrentPosition).not.toHaveBeenCalled();
      expect(reverse).not.toHaveBeenCalled();

      await act(async () => {
        host.querySelector<HTMLButtonElement>('.lbs-idle-locate')!.click();
        await flush();
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      expect(getCurrentPosition).toHaveBeenCalledTimes(1);
      expect(reverse).toHaveBeenCalledWith(
        expect.closeTo(GCJ_BEIJING.latitude, 5),
        expect.closeTo(GCJ_BEIJING.longitude, 5),
      );
      expect(host.querySelector('.lbs-start-point')?.textContent).toContain('天安门广场，东长安街');

      await act(async () => {
        host.querySelector<HTMLButtonElement>('.lbs-primary')!.click();
        await flush();
      });
      expect(start).toHaveBeenCalledWith(
        expect.objectContaining({
          latitude: expect.closeTo(GCJ_BEIJING.latitude, 5),
          longitude: expect.closeTo(GCJ_BEIJING.longitude, 5),
        }),
      );
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('位置共享进行中也有当前位置按钮，点击后更新自己的位置', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const getCurrentPosition = stubGeolocation();
    start.mockResolvedValue({ ok: true });
    stop.mockResolvedValue({ ok: true });
    report.mockResolvedValue({ ok: true, interval: 2 });
    query.mockResolvedValue({ ok: true, status: 1, interval: 5, members: [] });
    const reverse = vi.fn().mockResolvedValue({
      title: '天安门广场',
      address: '东长安街',
      region: '北京市东城区',
    });
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          h(LocationSharePanel, {
            scene: 'c2c',
            peer: 20002,
            selfUin: 10001,
            selfName: '我',
            conversationName: '小明',
            location: { suggest: vi.fn().mockResolvedValue([]), reverse },
          }),
        );
        await flush();
      });
      await act(async () => {
        host.querySelector<HTMLButtonElement>('.lbs-primary')!.click();
        await flush();
      });
      expect(getCurrentPosition).not.toHaveBeenCalled();

      const locateButton = [...host.querySelectorAll<HTMLButtonElement>('.lbs-map-action')].find(
        (button) => button.textContent?.includes('当前位置'),
      )!;
      expect(locateButton).toBeTruthy();
      await act(async () => {
        locateButton.click();
        await flush();
      });
      expect(getCurrentPosition).toHaveBeenCalledTimes(1);
      expect(reverse).toHaveBeenCalledWith(
        expect.closeTo(GCJ_BEIJING.latitude, 5),
        expect.closeTo(GCJ_BEIJING.longitude, 5),
      );
      expect(host.querySelector('.lbs-member-chip.is-self')?.textContent).toContain(
        '天安门广场，东长安街',
      );
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('位置共享拒绝定位时在面板内提示且不改变初始位置', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    stubGeolocation((_success, error) => error?.({ code: 1 } as GeolocationPositionError));
    query.mockResolvedValue({ ok: true, status: 2, interval: 5, members: [] });
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          h(LocationSharePanel, {
            scene: 'c2c',
            peer: 20002,
            selfUin: 10001,
            selfName: '我',
            conversationName: '小明',
          }),
        );
        await flush();
      });
      expect(host.querySelector('.lbs-start-point')?.textContent).toContain('北京天安门');
      await act(async () => {
        host.querySelector<HTMLButtonElement>('.lbs-idle-locate')!.click();
        await flush();
      });
      expect(host.querySelector('.lbs-error[role="alert"]')?.textContent).toContain(
        '未授予定位权限',
      );
      expect(host.querySelector('.lbs-start-point')?.textContent).toContain('北京天安门');
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});
