import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_HOME_SETTINGS } from '@weq/service/home-settings';
import { HomeSettingsSection } from '../src/renderer/src/components/settings/HomeSettingsSection';
import { PrivacySection } from '../src/renderer/src/components/settings/PrivacySection';
import { useWeatherStore, WEATHER_STORAGE_KEY } from '../src/renderer/src/state/weather';
import { searchAppEntries } from '../src/renderer/src/components/search/appSearchCatalog';

const state = vi.hoisted(() => ({
  home: {
    showHome: true,
    preferQqShow: true,
    showTags: true,
    showGreeting: true,
    showHitokoto: true,
    showOnThisDay: true,
    blockedWords: [] as string[],
  },
  save: vi.fn(async (patch: Record<string, unknown>) => ({ ...state.home, ...patch })),
}));

vi.mock('../src/renderer/src/trpc/client', () => ({
  client: {
    weather: { currentByLocation: { query: vi.fn() } },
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
    useUtils: () => ({
      bootstrap: {
        getSettings: {
          setData: (_: unknown, updater: (value: unknown) => unknown) =>
            updater({ home: state.home }),
        },
      },
    }),
    bootstrap: {
      getSettings: { useQuery: () => ({ data: { home: state.home }, isError: false }) },
      setHomeSettings: { useMutation: () => ({ mutateAsync: state.save, isLoading: false }) },
    },
  },
}));

vi.mock('../src/renderer/src/components/settings/AppLockSection', () => ({
  AppLockSection: () => null,
}));

const cleanups: Array<() => void> = [];

async function flush() {
  for (let index = 0; index < 6; index += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  window.localStorage.clear();
  useWeatherStore.getState().hydrate();
  state.home = { ...DEFAULT_HOME_SETTINGS, blockedWords: [] };
  state.save.mockReset().mockImplementation(async (patch) => ({ ...state.home, ...patch }));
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

describe('天气设置', () => {
  it('主页设置可以关闭或开启日期旁天气显示', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    cleanups.push(() => {
      act(() => root.unmount());
      host.remove();
    });
    act(() => root.render(h(HomeSettingsSection)));
    const toggle = host.querySelector<HTMLButtonElement>('[role="switch"][aria-label="主页天气"]')!;
    expect(toggle.getAttribute('aria-checked')).toBe('true');

    await act(async () => {
      toggle.click();
      await flush();
    });
    expect(useWeatherStore.getState().showOnHome).toBe(false);
    expect(JSON.parse(window.localStorage.getItem(WEATHER_STORAGE_KEY)!)).toMatchObject({
      showOnHome: false,
    });
    expect(toggle.getAttribute('aria-checked')).toBe('false');

    await act(async () => {
      toggle.click();
      await flush();
    });
    expect(useWeatherStore.getState().showOnHome).toBe(true);
    expect(toggle.getAttribute('aria-checked')).toBe('true');
  });

  it('隐私设置显示授权状态并可取消天气定位授权', async () => {
    window.localStorage.setItem(
      WEATHER_STORAGE_KEY,
      JSON.stringify({
        authorized: true,
        showOnHome: true,
        weather: {
          condition: '晴',
          conditionCode: '01',
          temperature: 20,
          tip: '',
          place: { province: '北京市', city: '北京市', district: '东城区' },
          fetchedAt: Date.now(),
        },
      }),
    );
    useWeatherStore.getState().hydrate();
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    cleanups.push(() => {
      act(() => root.unmount());
      host.remove();
    });
    act(() => root.render(h(PrivacySection)));
    const row = host.querySelector('.weq-set-row[data-setting-id="weather-location-auth"]')!;
    expect(row.textContent).toContain('已授权');
    const revoke = [...row.querySelectorAll<HTMLButtonElement>('button')].find((button) =>
      button.textContent?.includes('取消授权'),
    )!;
    expect(revoke).toBeTruthy();

    await act(async () => {
      revoke.click();
      await flush();
    });
    expect(useWeatherStore.getState()).toMatchObject({
      authorized: false,
      weather: null,
    });
    expect(JSON.parse(window.localStorage.getItem(WEATHER_STORAGE_KEY)!)).toMatchObject({
      authorized: false,
      weather: null,
    });
    expect(row.textContent).toContain('未授权');
    expect(row.textContent).not.toContain('取消授权');
  });

  it('设置搜索可以定位主页天气与天气定位授权', () => {
    expect(searchAppEntries('主页天气')[0]?.target).toMatchObject({
      kind: 'setting',
      section: 'home',
      settingId: 'home-weather',
    });
    expect(searchAppEntries('天气定位')[0]?.target).toMatchObject({
      kind: 'setting',
      section: 'privacy',
      settingId: 'weather-location',
    });
  });
});
