import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { Storage } from 'happy-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FeatureExperiencesHost } from '../src/renderer/src/views/FeatureExperiencesHost';
import { MainNavigationLayoutCard } from '../src/renderer/src/components/settings/MainNavigationLayoutCard';
import { MessageProvenance } from '../src/renderer/src/components/MessageProvenance';
import {
  ShowMessageTimeContext,
  ShowMessageTimeSecondsContext,
} from '../src/renderer/src/components/MessageProvenance.shared';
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

vi.mock('../src/renderer/src/views/star-orbit/StarOrbitView', () => ({
  StarOrbitView: ({ onNavigateView }: { onNavigateView?: (v: string) => void }) =>
    createElement(
      'section',
      { 'data-testid': 'real-star-orbit' },
      '社交星轨',
      createElement(
        'button',
        { type: 'button', onClick: () => onNavigateView?.('messages') },
        '返回消息',
      ),
    ),
}));

vi.mock('../src/renderer/src/views/meme-museum/MemeMuseumView', () => ({
  MemeMuseumView: ({ onNavigateView }: { onNavigateView?: (v: string) => void }) =>
    createElement(
      'section',
      { 'data-testid': 'real-meme-museum' },
      '表情包博物馆',
      createElement(
        'button',
        { type: 'button', onClick: () => onNavigateView?.('messages') },
        '返回消息',
      ),
    ),
}));

vi.mock('../src/renderer/src/views/on-this-day/OnThisDayView', () => ({
  OnThisDayView: ({ onNavigateView }: { onNavigateView?: (v: string) => void }) =>
    createElement(
      'section',
      { 'data-testid': 'real-on-this-day' },
      '那年今日',
      createElement(
        'button',
        { type: 'button', onClick: () => onNavigateView?.('messages') },
        '返回消息',
      ),
    ),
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
  ] as const)('按需懒加载 %s 真实视图并透传导航回调', async (view, label) => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const onNavigateView = vi.fn();
    try {
      await act(async () => {
        root.render(createElement(FeatureExperiencesHost, { view, onNavigateView }));
        await vi.dynamicImportSettled();
      });
      await vi.waitFor(() => {
        expect(host.querySelector(`[data-testid="real-${view}"]`)).not.toBeNull();
      });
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

describe('主导航与菜单四档自定义卡片', () => {
  it('锁定菜单按钮在最底，设置不可隐藏，工具仅可菜单/隐藏，支持四档切换、排序、任务三态与全局搜索开关', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      act(() => root.render(createElement(MainNavigationLayoutCard)));
      // 菜单按钮唯一锁定在最底
      expect(host.querySelector('[data-nav-id="tools"].is-locked')).not.toBeNull();
      // 设置可在 top/bottom/menu 切换，但无「隐藏」按钮
      expect(host.querySelector('[aria-label="将设置设为菜单"]')).not.toBeNull();
      expect(host.querySelector('[aria-label="将设置设为隐藏"]')).toBeNull();
      // 四大独立页（分析与洞察 / 归档与导出 / 时光日历 / 合成）均解锁全部四档，且已移除旧分散入口
      for (const label of ['分析与洞察', '归档与导出', '时光日历', '合成']) {
        expect(host.querySelector(`[aria-label="将${label}设为置顶"]`), label).not.toBeNull();
        expect(host.querySelector(`[aria-label="将${label}设为置底"]`), label).not.toBeNull();
        expect(host.querySelector(`[aria-label="将${label}设为菜单"]`), label).not.toBeNull();
        expect(host.querySelector(`[aria-label="将${label}设为隐藏"]`), label).not.toBeNull();
      }
      for (const removed of [
        'backfill',
        'group-intersection',
        'annual',
        'star-orbit',
        'meme-museum',
        'on-this-day',
      ]) {
        expect(host.querySelector(`[data-nav-id="${removed}"]`), removed).toBeNull();
      }
      // 无独立页工具仅提供「菜单 / 隐藏」，无「置顶 / 置底」按钮
      for (const label of ['官方公告', 'WeQ 助手']) {
        expect(host.querySelector(`[aria-label="将${label}设为置顶"]`), label).toBeNull();
        expect(host.querySelector(`[aria-label="将${label}设为置底"]`), label).toBeNull();
        expect(host.querySelector(`[aria-label="将${label}设为隐藏"]`), label).not.toBeNull();
      }
      // 消息已解锁，支持隐藏
      expect(host.querySelector('[aria-label="将消息设为隐藏"]')).not.toBeNull();

      // 将设置移到菜单
      await act(async () => {
        host.querySelector<HTMLButtonElement>('[aria-label="将设置设为菜单"]')!.click();
        await vi.waitFor(() =>
          expect(preferenceValue('mainNavigationLayout').menu).toContain('settings'),
        );
      });

      // 将分析与洞察设为置顶并上移
      await act(async () => {
        host.querySelector<HTMLButtonElement>('[aria-label="将分析与洞察设为置顶"]')!.click();
        await vi.waitFor(() =>
          expect(preferenceValue('mainNavigationLayout').top).toContain('analysis'),
        );
      });
      const beforeIdx = preferenceValue('mainNavigationLayout').top.indexOf('analysis');
      await act(async () => {
        host.querySelector<HTMLButtonElement>('[aria-label="上移分析与洞察"]')!.click();
        await vi.waitFor(() =>
          expect(preferenceValue('mainNavigationLayout').top.indexOf('analysis')).toBe(
            beforeIdx - 1,
          ),
        );
      });

      // 切换任务入口形态为菜单内展开卡片
      const expandedTaskOption = [
        ...host.querySelectorAll<HTMLButtonElement>('[role="radio"]'),
      ].find((el) => el.textContent === '菜单内展开卡片')!;
      await act(async () => {
        expandedTaskOption.click();
        await vi.waitFor(() =>
          expect(preferenceValue('mainNavigationLayout').tasksPlacement).toBe('menu-expanded'),
        );
      });

      // 任务入口形态行带有稳定 settingId
      expect(host.querySelector('[data-setting-id="main-navigation-tasks"]')).not.toBeNull();

      // 同区向下拖拽：拖动 top[0] 到 top[2] 时应落在目标顶边指示线之前（成为索引 1）
      const topBefore = [...preferenceValue('mainNavigationLayout').top];
      expect(topBefore.length).toBeGreaterThanOrEqual(3);
      const dragHandle = host.querySelector<HTMLButtonElement>(
        `[data-nav-id="${topBefore[0]}"] .weq-nav-drag-handle`,
      )!;
      const dropTarget = host.querySelector<HTMLLIElement>(`[data-nav-id="${topBefore[2]}"]`)!;
      const dataTransfer = { effectAllowed: '', dropEffect: '', setData: vi.fn() };
      act(() => {
        const startEvent = new Event('dragstart', { bubbles: true, cancelable: true });
        Object.defineProperty(startEvent, 'dataTransfer', { value: dataTransfer });
        dragHandle.dispatchEvent(startEvent);
      });
      act(() => {
        const overEvent = new Event('dragover', { bubbles: true, cancelable: true });
        Object.defineProperty(overEvent, 'dataTransfer', { value: dataTransfer });
        dropTarget.dispatchEvent(overEvent);
      });
      expect(dropTarget.classList.contains('is-target')).toBe(true);
      await act(async () => {
        const dropEvent = new Event('drop', { bubbles: true, cancelable: true });
        Object.defineProperty(dropEvent, 'dataTransfer', { value: dataTransfer });
        dropTarget.dispatchEvent(dropEvent);
        await vi.waitFor(() =>
          expect(preferenceValue('mainNavigationLayout').top[1]).toBe(topBefore[0]),
        );
      });
      expect(preferenceValue('mainNavigationLayout').top[2]).toBe(topBefore[2]);

      // 关闭显示全局搜索开关
      const searchToggle = host.querySelector<HTMLButtonElement>(
        '[role="switch"][aria-label="显示全局搜索"]',
      )!;
      expect(searchToggle.getAttribute('aria-checked')).toBe('true');
      await act(async () => {
        searchToggle.click();
        await vi.waitFor(() => expect(preferenceValue('showGlobalSearch')).toBe(false));
      });
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});

describe('消息时间精度（ShowMessageTimeSecondsContext）', () => {
  it('默认显示北京时间 HH:mm，开启显示秒后显示 HH:mm:ss', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    // 2026-01-01T00:05:09Z = 北京时间 08:05:09
    const message = { id: 'm1', createdAt: '2026-01-01T00:05:09.000Z' };
    try {
      act(() =>
        root.render(
          createElement(
            ShowMessageTimeContext.Provider,
            { value: 'always' },
            createElement(
              ShowMessageTimeSecondsContext.Provider,
              { value: false },
              createElement(MessageProvenance, { message, placement: 'side' }),
            ),
          ),
        ),
      );
      expect(host.textContent).toContain('08:05');
      expect(host.textContent).not.toContain('08:05:09');

      act(() =>
        root.render(
          createElement(
            ShowMessageTimeContext.Provider,
            { value: 'always' },
            createElement(
              ShowMessageTimeSecondsContext.Provider,
              { value: true },
              createElement(MessageProvenance, { message, placement: 'side' }),
            ),
          ),
        ),
      );
      expect(host.textContent).toContain('08:05:09');
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});
