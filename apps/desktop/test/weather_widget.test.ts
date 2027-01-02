import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_HOME_SETTINGS } from '@weq/service/home-settings';
import { TitleBar } from '../src/renderer/src/im-template/template/TitleBar';
import { WeatherMenu } from '../src/renderer/src/components/WeatherMenu';
import { ChatHome } from '../src/renderer/src/views/ChatHome';
import { weatherTone, weatherVisual } from '../src/renderer/src/lib/weather';
import { useWeatherStore, WEATHER_STORAGE_KEY } from '../src/renderer/src/state/weather';
import type { User } from '../src/renderer/src/im-template/template/types';

const weatherQuery = vi.hoisted(() => vi.fn());
const fixture = vi.hoisted(() => ({
  home: {
    showHome: true,
    preferQqShow: false,
    showTags: false,
    showGreeting: false,
    showHitokoto: false,
    showOnThisDay: false,
    blockedWords: [] as string[],
  },
}));

vi.mock('../src/renderer/src/trpc/client', () => ({
  client: {
    weather: { currentByLocation: { query: weatherQuery } },
    clientState: {
      patch: {
        mutate: async (patch: Record<string, unknown>) => ({
          revision: 1,
          values: patch,
          records: {},
        }),
      },
    },
  },
  trpc: {
    useUtils: () => ({ account: { sampleHitokoto: { invalidate: vi.fn() } } }),
    bootstrap: {
      getSettings: { useQuery: () => ({ data: { home: fixture.home }, isError: false }) },
    },
    account: {
      getHomeDress: {
        useQuery: () => ({ data: { tags: [], widgetUrl: '' } }),
      },
      sampleHitokoto: {
        useQuery: () => ({ data: [], isFetching: false, isFetchedAfterMount: true }),
      },
      onThisDay: { summary: { useQuery: () => ({ data: undefined, isLoading: false }) } },
    },
  },
}));

vi.mock('../src/renderer/src/hooks/useContactCard', () => ({
  useContactQqShow: () => ({ data: null }),
}));
vi.mock('../src/renderer/src/components/dressPieces', () => ({
  AvatarOrb: () => null,
  CardBackdrop: () => null,
  ScreenRain: () => null,
  TagRing: () => null,
}));
vi.mock('../src/renderer/src/components/SelfProfileAvatar', () => ({
  SelfProfileAvatar: ({ children }: { children?: unknown }) => h('div', null, children as never),
}));
vi.mock('../src/renderer/src/components/OnlineStatus', () => ({ OnlineStatus: () => null }));
vi.mock('../src/renderer/src/components/VipBadge', () => ({ VipBadge: () => null }));
vi.mock('../src/renderer/src/components/RestrictedMode', () => ({
  RestrictedModeIndicator: () => null,
}));
vi.mock('../src/renderer/src/components/DataSaverMenu', () => ({ DataSaverMenu: () => null }));

const cleanups: Array<() => void> = [];
const WGS_BEIJING = { latitude: 39.908692, longitude: 116.397477 };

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
  for (let index = 0; index < 8; index += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function user(): User {
  return {
    id: 'self',
    uid: 'u_self',
    identityLabel: 'UIN',
    identityValue: '10001',
    username: '自己',
    displayName: '自己',
    avatarUrl: null,
  };
}

const WEATHER_RESULT = {
  condition: '小雨',
  conditionCode: '07',
  temperature: 16,
  tip: '出门记得带伞',
  observedAt: 1_800_000_000,
  humidity: 62,
  windDirection: '东北风',
  windPower: '2级',
  airQuality: '优',
  airLevel: 1,
  high: 20,
  low: 10,
  place: { province: '北京市', city: '北京市', district: '东城区', adcode: '110101' },
};

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  window.localStorage.clear();
  useWeatherStore.getState().hydrate();
  weatherQuery.mockReset();
  fixture.home = { ...DEFAULT_HOME_SETTINGS, ...fixture.home, blockedWords: [] };
  stubResizeObserver();
  vi.spyOn(window, 'matchMedia').mockReturnValue({
    matches: true,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  } as unknown as MediaQueryList);
});

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('天气展示与定位授权', () => {
  it('天气名称压缩为一两个字并匹配组件库图标', () => {
    expect(weatherVisual('晴')).toMatchObject({ label: '晴' });
    expect(weatherVisual('阴')).toMatchObject({ label: '阴' });
    expect(weatherVisual('多云转晴')).toMatchObject({ label: '多云' });
    expect(weatherVisual('小雨')).toMatchObject({ label: '小雨' });
    expect(weatherVisual('暴雨')).toMatchObject({ label: '暴雨' });
    expect(weatherVisual('雷阵雨')).toMatchObject({ label: '雷雨' });
    expect(weatherVisual('雾')).toMatchObject({ label: '雾' });
    expect(weatherVisual('沙尘暴')).toMatchObject({ label: '沙尘' });
    expect(weatherVisual('浮尘')).toMatchObject({ label: '沙尘' });
    expect(weatherTone('晴')).toBe('clear');
    expect(weatherTone('多云转晴')).toBe('cloudy');
    expect(weatherTone('雷阵雨')).toBe('storm');
    expect(weatherTone('小雪')).toBe('snow');
    expect(weatherTone('中雨')).toBe('rain');
    expect(weatherTone('霾')).toBe('fog');
    expect(weatherTone('沙尘暴')).toBe('wind');
  });

  it('顶栏天气位于搜索框左侧，未授权显示天气且点击卡片前不定位', async () => {
    const getCurrentPosition = stubGeolocation();
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      act(() =>
        root.render(
          h(TitleBar, {
            user: user(),
            weather: h(WeatherMenu),
            search: h('div', { className: 'weq-titlebar-search' }, '搜索'),
          }),
        ),
      );
      const entry = host.querySelector('.weq-weather-entry')!;
      const search = host.querySelector('.weq-titlebar-search')!;
      expect(entry.nextElementSibling).toBe(search);
      const trigger = host.querySelector<HTMLButtonElement>('.weq-weather-trigger')!;
      expect(trigger.textContent).toBe('天气');
      expect(getCurrentPosition).not.toHaveBeenCalled();
      expect(weatherQuery).not.toHaveBeenCalled();

      act(() => trigger.click());
      expect(document.querySelector('.weq-weather-card')?.textContent).toContain(
        '使用当前位置获取天气',
      );
      expect(getCurrentPosition).not.toHaveBeenCalled();
      expect(weatherQuery).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('点击授权后读取位置、查询天气并保存到顶栏和缓存', async () => {
    const getCurrentPosition = stubGeolocation();
    weatherQuery.mockResolvedValue(WEATHER_RESULT);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      act(() => root.render(h(TitleBar, { user: user(), weather: h(WeatherMenu) })));
      act(() => host.querySelector<HTMLButtonElement>('.weq-weather-trigger')!.click());
      await act(async () => {
        document.querySelector<HTMLButtonElement>('.weq-weather-authorize')!.click();
        await flush();
      });
      expect(getCurrentPosition).toHaveBeenCalledTimes(1);
      expect(weatherQuery).toHaveBeenCalledWith(WGS_BEIJING);
      expect(useWeatherStore.getState()).toMatchObject({
        authorized: true,
        showOnHome: true,
        error: '',
        weather: expect.objectContaining({
          condition: '小雨',
          temperature: 16,
        }),
      });
      expect(JSON.parse(window.localStorage.getItem(WEATHER_STORAGE_KEY)!)).toMatchObject({
        authorized: true,
        weather: { condition: '小雨', place: { district: '东城区' } },
      });
      expect(host.querySelector('.weq-weather-trigger')?.textContent).toBe('小雨');
      expect(document.querySelector('.weq-weather-card')?.textContent).toContain('当前天气');
      expect(document.querySelector('.weq-weather-card')?.textContent).toContain('北京市 东城区');
      const card = document.querySelector('.weq-weather-card');
      expect(card?.getAttribute('data-tone')).toBe('rain');
      expect(card?.textContent).toContain('东北风 2级');
      expect(card?.textContent).toContain('湿度 62%');
      expect(card?.textContent).toContain('空气优');
      expect(card?.textContent).toContain('20/10°C');
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('拒绝定位时保留未授权状态并提示原因', async () => {
    stubGeolocation((_success, error) => error?.({ code: 1 } as GeolocationPositionError));
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      act(() => root.render(h(WeatherMenu)));
      act(() => host.querySelector<HTMLButtonElement>('.weq-weather-trigger')!.click());
      await act(async () => {
        document.querySelector<HTMLButtonElement>('.weq-weather-authorize')!.click();
        await flush();
      });
      expect(weatherQuery).not.toHaveBeenCalled();
      expect(useWeatherStore.getState()).toMatchObject({ authorized: false, weather: null });
      expect(host.querySelector('.weq-weather-trigger')?.textContent).toBe('天气');
      expect(document.querySelector('[role="alert"]')?.textContent).toContain('未授予定位权限');
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('主页在日期后显示天气，并可在设置关闭显示', async () => {
    window.localStorage.setItem(
      WEATHER_STORAGE_KEY,
      JSON.stringify({
        authorized: true,
        showOnHome: true,
        weather: {
          ...WEATHER_RESULT,
          fetchedAt: Date.now(),
        },
      }),
    );
    useWeatherStore.getState().hydrate();
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      act(() => root.render(h(ChatHome, { nickname: '测试' })));
      const moment = host.querySelector('.weq-chathome-moment')!;
      expect(moment.textContent).toContain('小雨');
      expect(moment.querySelector('.weq-chathome-moment-weather svg')).not.toBeNull();
      expect(moment.textContent).toContain('16°');

      act(() => useWeatherStore.getState().setShowOnHome(false));
      expect(host.querySelector('.weq-chathome-moment-weather')).toBeNull();
      expect(host.querySelector('.weq-chathome-moment')?.textContent).not.toContain('小雨');

      act(() => useWeatherStore.getState().setShowOnHome(true));
      expect(host.querySelector('.weq-chathome-moment-weather')?.textContent).toContain('小雨');
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});
