import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from 'happy-dom';

vi.mock('../src/renderer/src/trpc/client', () => ({
  client: {
    clientState: {
      patch: {
        mutate: async (patch: Record<string, unknown>) => ({
          revision: 1,
          values: patch,
          records: {},
        }),
      },
      snapshot: {
        query: async () => ({ revision: 0, values: {}, records: {} }),
      },
    },
  },
  trpc: { useUtils: () => ({}) },
}));

function stubMatchMedia(initialDark: boolean) {
  let matches = initialDark;
  const listeners = new Set<() => void>();
  const media = {
    get matches() {
      return matches;
    },
    media: '(prefers-color-scheme: dark)',
    addEventListener: vi.fn((type: string, cb: () => void) => {
      if (type === 'change') listeners.add(cb);
    }),
    removeEventListener: vi.fn((type: string, cb: () => void) => {
      if (type === 'change') listeners.delete(cb);
    }),
  };
  vi.spyOn(window, 'matchMedia').mockImplementation((query: string) => {
    if (query === '(prefers-color-scheme: dark)') return media as unknown as MediaQueryList;
    return {
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as MediaQueryList;
  });
  return {
    media,
    listeners,
    setDark(next: boolean) {
      matches = next;
    },
    emitChange() {
      for (const cb of [...listeners]) cb();
    },
  };
}

beforeEach(() => {
  vi.resetModules();
  vi.stubGlobal('localStorage', new Storage());
  delete document.documentElement.dataset.theme;
  delete document.documentElement.dataset.themePreference;
  delete document.documentElement.dataset.background;
  delete document.documentElement.dataset.componentStyle;
  delete document.documentElement.dataset.density;
  document.documentElement.classList.remove('dark');
  document.documentElement.removeAttribute('style');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('theme store 初始化与明暗同步', () => {
  it('优先从 DOM html[data-theme] 初始化 resolved，冷读或 HMR 不回落成硬编码 light', async () => {
    stubMatchMedia(false);
    document.documentElement.dataset.theme = 'dark';

    const { useThemeStore } = await import('../src/renderer/src/state/theme');
    expect(useThemeStore.getState().resolved).toBe('dark');
  });

  it('DOM 尚未设置有效 data-theme 时，按本地偏好与系统主题解析初始 resolved', async () => {
    stubMatchMedia(true);
    document.documentElement.dataset.theme = 'invalid';

    const modSystem = await import('../src/renderer/src/state/theme');
    expect(modSystem.useThemeStore.getState().resolved).toBe('dark');

    vi.resetModules();
    delete document.documentElement.dataset.theme;
    localStorage.setItem('weq.theme-preference', 'dark');
    stubMatchMedia(false);

    const modStored = await import('../src/renderer/src/state/theme');
    expect(modStored.useThemeStore.getState().preference).toBe('dark');
    expect(modStored.useThemeStore.getState().resolved).toBe('dark');
  });

  it('setAccent / setBackground / setComponentStyle / setDensity 保持 store.resolved 与 DOM 同步', async () => {
    const mm = stubMatchMedia(false);
    const { useThemeStore } = await import('../src/renderer/src/state/theme');
    const store = useThemeStore.getState();
    store.setPreference('system');
    expect(useThemeStore.getState().resolved).toBe('light');

    // 系统切暗色后即使未先触发 syncResolved，外观 setter 也应同步更新 resolved。
    mm.setDark(true);
    store.setAccent('#10b981');
    expect(useThemeStore.getState().resolved).toBe('dark');
    expect(document.documentElement.dataset.theme).toBe('dark');

    mm.setDark(false);
    store.setBackground('paper');
    expect(useThemeStore.getState().resolved).toBe('light');
    expect(document.documentElement.dataset.theme).toBe('light');

    mm.setDark(true);
    store.setComponentStyle('classic');
    expect(useThemeStore.getState().resolved).toBe('dark');
    expect(document.documentElement.dataset.theme).toBe('dark');

    mm.setDark(false);
    store.setDensity('compact');
    expect(useThemeStore.getState().resolved).toBe('light');
    expect(document.documentElement.dataset.theme).toBe('light');
  });

  it('disposeThemeListeners 清理全部全局与媒体监听，重复初始化不泄漏旧监听', async () => {
    const mm = stubMatchMedia(false);
    const addSpy = vi.spyOn(window, 'addEventListener');
    const removeSpy = vi.spyOn(window, 'removeEventListener');

    const { ensureThemeInitialized, disposeThemeListeners, useThemeStore } = await import(
      '../src/renderer/src/state/theme'
    );

    ensureThemeInitialized();
    expect(mm.listeners.size).toBe(1);

    mm.setDark(true);
    mm.emitChange();
    expect(useThemeStore.getState().resolved).toBe('dark');

    disposeThemeListeners();
    expect(mm.listeners.size).toBe(0);

    const addedTypes = addSpy.mock.calls.map(([type]) => type);
    const removedTypes = removeSpy.mock.calls.map(([type]) => type);
    for (const type of ['pointerdown', 'weq-remote-theme-accent']) {
      expect(addedTypes).toContain(type);
      expect(removedTypes).toContain(type);
    }

    // 释放后系统变化不再驱动旧监听；重新初始化后恢复同步。
    mm.setDark(false);
    mm.emitChange();
    expect(useThemeStore.getState().resolved).toBe('dark');

    ensureThemeInitialized();
    expect(mm.listeners.size).toBe(1);
    expect(useThemeStore.getState().resolved).toBe('light');

    disposeThemeListeners();
  });
});
