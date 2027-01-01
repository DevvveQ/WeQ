import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { Storage } from 'happy-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FeatureExperiencesHost } from '../src/renderer/src/views/FeatureExperiencesHost';
import { MainNavigationLayoutCard } from '../src/renderer/src/components/settings/MainNavigationLayoutCard';
import {
  acceptPreferences,
  preferenceValue,
  retryPreferences,
} from '../src/renderer/src/lib/clientPreferences';

const fixture = vi.hoisted(() => ({
  shared: {} as Record<string, unknown>,
  revision: 0,
  patches: [] as Array<Record<string, unknown>>,
}));

vi.mock('../src/renderer/src/trpc/client', () => {
  const proxy = (path: string[] = []): unknown =>
    new Proxy(() => proxy(path), {
      get: (_target, key) => {
        if (path.join('.') === 'clientState.patch' && key === 'mutate') {
          return async (patch: Record<string, unknown>) => {
            fixture.patches.push(patch);
            fixture.shared = { ...fixture.shared, ...patch };
            fixture.revision += 1;
            return {
              revision: fixture.revision,
              values: { ...fixture.shared },
              records: {},
            };
          };
        }
        return proxy([...path, String(key)]);
      },
    });
  return { trpc: proxy(), client: proxy() };
});

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('localStorage', new Storage());
  fixture.shared = {};
  fixture.revision = 0;
  fixture.patches = [];
  await act(async () => {
    retryPreferences();
    await new Promise((resolve) => setTimeout(resolve, 0));
    acceptPreferences({ epoch: `nav-${Date.now()}`, revision: 0, values: {}, records: {} }, false);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('FeatureExperiencesHost 公共独立页宿主', () => {
  it.each([
    ['star-orbit', '社交星轨'],
    ['meme-museum', '表情包博物馆'],
    ['on-this-day', '那年今日'],
  ] as const)('挂载 %s 并提供可返回消息的兜底视图', (view, label) => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const onNavigateView = vi.fn();
    try {
      act(() => root.render(createElement(FeatureExperiencesHost, { view, onNavigateView })));
      expect(host.querySelector(`[data-experience-view="${view}"]`)).not.toBeNull();
      expect(host.textContent).toContain(label);
      const backBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find((btn) =>
        btn.textContent?.includes('返回消息'),
      );
      expect(backBtn).toBeDefined();
      act(() => backBtn!.click());
      expect(onNavigateView).toHaveBeenCalledWith('messages');
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});

describe('主导航与菜单自定义卡片', () => {
  it('锁定消息/设置/菜单不可移除，并支持一键固定、取消固定与上下排序即时落盘', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      act(() => root.render(createElement(MainNavigationLayoutCard)));
      expect(host.querySelector('[data-nav-id="messages"].is-locked')).not.toBeNull();
      expect(host.querySelector('[data-nav-id="settings-menu-locked"].is-locked')).not.toBeNull();
      expect(host.querySelector('[aria-label="将消息移至菜单"]')).toBeNull();

      // 将社交星轨从菜单工具区一键固定到左栏
      const pinStarOrbit = host.querySelector<HTMLButtonElement>(
        '[aria-label="将社交星轨固定到左栏"]',
      )!;
      await act(async () => {
        pinStarOrbit.click();
        await vi.waitFor(() =>
          expect(preferenceValue('mainNavigationLayout').rail).toContain('star-orbit'),
        );
      });
      expect(preferenceValue('mainNavigationLayout').workspace).not.toContain('star-orbit');
      expect(fixture.patches.length).toBeGreaterThanOrEqual(1);

      // 上移社交星轨
      const moveUpStarOrbit = host.querySelector<HTMLButtonElement>('[aria-label="上移社交星轨"]')!;
      const beforeIdx = preferenceValue('mainNavigationLayout').rail.indexOf('star-orbit');
      await act(async () => {
        moveUpStarOrbit.click();
        await vi.waitFor(() =>
          expect(preferenceValue('mainNavigationLayout').rail.indexOf('star-orbit')).toBe(
            beforeIdx - 1,
          ),
        );
      });

      // 从左栏取消固定回菜单
      const unpinContacts = host.querySelector<HTMLButtonElement>(
        '[aria-label="将联系人移至菜单"]',
      )!;
      await act(async () => {
        unpinContacts.click();
        await vi.waitFor(() =>
          expect(preferenceValue('mainNavigationLayout').workspace).toContain('contacts'),
        );
      });
      expect(preferenceValue('mainNavigationLayout').rail).not.toContain('contacts');
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});
