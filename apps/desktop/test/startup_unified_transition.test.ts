import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  DEFAULT_STARTUP_ACCENT,
  resolveStartupBackground,
  resolveStartupThemeMode,
} from '../src/shared/startup_surface';
import { WarmupSplash } from '../src/renderer/src/components/WarmupSplash';
import { StartupProgressReporter } from '../src/renderer/src/components/StartupProgressReporter';
import { useStartupProgress, STARTUP_STAGES } from '../src/renderer/src/state/startupProgress';
import { useAccountSwitch } from '../src/renderer/src/state/accountSwitch';
import { useViewState } from '../src/renderer/src/state/view';

const mocks = vi.hoisted(() => ({
  calls: [] as string[],
  setWindowLayout: vi.fn(async (layout: string, opts?: { wait?: boolean }) => {
    mocks.calls.push(`layout:${layout}:${Boolean(opts?.wait)}`);
  }),
  loadMainWorkspace: vi.fn(async () => {
    mocks.calls.push('preload:main');
    return { default: () => null };
  }),
  preloadChatHome: vi.fn(async () => {
    mocks.calls.push('preload:chatHome');
  }),
}));

vi.mock('../src/renderer/src/lib/windowLayout', () => ({
  setWindowLayout: mocks.setWindowLayout,
}));
vi.mock('../src/renderer/src/lib/mainWorkspaceLoader', () => ({
  loadMainWorkspace: mocks.loadMainWorkspace,
  preloadChatHome: mocks.preloadChatHome,
}));

import { enterWorkspace } from '../src/renderer/src/lib/enterWorkspace';

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  mocks.calls.length = 0;
  mocks.setWindowLayout.mockClear();
  mocks.loadMainWorkspace.mockClear();
  mocks.preloadChatHome.mockClear();
  useStartupProgress.setState({
    active: true,
    stage: 'resources',
    percent: STARTUP_STAGES.resources.percent,
  });
  useAccountSwitch.getState().end();
  useViewState.setState({
    view: 'bootstrap',
    openedUin: null,
    homeStage: 'home',
    selectMode: 'existing',
  });
});

afterEach(() => {
  useAccountSwitch.getState().end();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('建窗底色单源映射所有皮肤与深浅模式，优先显式明暗偏好', () => {
  expect(DEFAULT_STARTUP_ACCENT).toBe('#8b5cf6');
  expect(resolveStartupThemeMode('dark', false)).toBe('dark');
  expect(resolveStartupThemeMode('light', true)).toBe('light');
  expect(resolveStartupThemeMode('system', true)).toBe('dark');
  expect(resolveStartupThemeMode(undefined, false)).toBe('light');

  expect(resolveStartupBackground('light', undefined)).toBe('#e8e8e8');
  expect(resolveStartupBackground('dark', 'yunli')).toBe('#191919');
  expect(resolveStartupBackground('light', 'qqnt')).toBe('#e8e8e8');
  expect(resolveStartupBackground('light', 's4u')).toBe('#f6f3ec');
  expect(resolveStartupBackground('dark', 's4u')).toBe('#24211b');
  expect(resolveStartupBackground('light', 'classic')).toBe('#fcfcfc');
  expect(resolveStartupBackground('dark', 'minimal')).toBe('#0a0a0a');
  expect(resolveStartupBackground('dark', 'starrail')).toBe('#0a0a0a');
});

it('冷启动结束后进入过渡仍显示确定百分比条与自定义提示，不退化成无数字滑块', () => {
  useStartupProgress.setState({ active: false, stage: 'ready', percent: 100 });
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    act(() =>
      root.render(
        h(WarmupSplash, {
          hint: '正在调整主窗口',
          progress: { done: 3, total: 4, pending: null, label: '正在调整主窗口' },
        }),
      ),
    );
    const bar = host.querySelector('[role="progressbar"]');
    expect(bar?.getAttribute('aria-valuenow')).toBe('75');
    expect(host.querySelector('.weq-warmup-bar')?.hasAttribute('data-determinate')).toBe(true);
    expect(host.textContent).toContain('正在调整主窗口');
    expect(host.textContent).toContain('75%');

    act(() => root.render(h(WarmupSplash, { hint: '正在加载会话界面' })));
    expect(host.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('10');
    expect(host.querySelector('.weq-warmup-bar')?.hasAttribute('data-determinate')).toBe(true);
  } finally {
    act(() => root.unmount());
  }
});

it('StartupProgressReporter 不再叠加顶部 3px 细进度条', () => {
  useStartupProgress.setState({ active: true, stage: 'painting', percent: 95 });
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    act(() => root.render(h(StartupProgressReporter)));
    expect(host.querySelector('.weq-startup-final-progress')).toBeNull();
    expect(host.querySelector('[role="progressbar"]')).toBeNull();
  } finally {
    act(() => root.unmount());
  }
});

it('enterWorkspace 先预取首屏数据与模块、再等待窗口放大、最后切入 main 视图', async () => {
  const utils = {
    bootstrap: {
      getSettings: {
        fetch: vi.fn(async () => {
          mocks.calls.push('fetch:settings');
          return { home: { showHome: true } };
        }),
      },
    },
    account: {
      getAccountConfig: {
        fetch: vi.fn(async () => {
          mocks.calls.push('fetch:config');
          return { uin: '10001', configId: 'cfg-1' };
        }),
      },
      getSelfProfile: {
        fetch: vi.fn(async () => {
          mocks.calls.push('fetch:profile');
          return { nick: '合成昵称' };
        }),
      },
      getHomeDress: {
        fetch: vi.fn(async () => {
          mocks.calls.push('fetch:homeDress');
          return null;
        }),
      },
    },
  };
  const unsubscribe = useViewState.subscribe((state, prev) => {
    if (state.view !== prev.view) mocks.calls.push(`view:${state.view}`);
  });
  try {
    await enterWorkspace({ uin: '10001', utils: utils as never });
  } finally {
    unsubscribe();
  }
  expect(useAccountSwitch.getState().active).toBe(false);
  expect(useViewState.getState()).toMatchObject({ view: 'main', openedUin: '10001' });
  const layoutIndex = mocks.calls.indexOf('layout:chat:true');
  const mainViewIndex = mocks.calls.indexOf('view:main');
  expect(layoutIndex).toBeGreaterThan(-1);
  expect(mainViewIndex).toBeGreaterThan(layoutIndex);
  expect(mocks.calls.indexOf('fetch:config')).toBeLessThan(layoutIndex);
  expect(mocks.calls.indexOf('fetch:profile')).toBeLessThan(layoutIndex);
  expect(mocks.calls.indexOf('fetch:homeDress')).toBeLessThan(layoutIndex);
  expect(mocks.calls.indexOf('preload:chatHome')).toBeLessThan(layoutIndex);
});

it('切号占用期间 enterWorkspace 直接让步，且切换进度单调不倒退', async () => {
  useAccountSwitch.getState().begin('正在切换账号…');
  expect(useAccountSwitch.getState().progress).toMatchObject({ done: 1, total: 10 });
  useAccountSwitch.getState().setProgress({ done: 0, total: 9, pending: '账号资料' });
  const after = useAccountSwitch.getState().progress!;
  expect(after.done / after.total).toBeGreaterThanOrEqual(0.1);

  await enterWorkspace({ uin: '10002', utils: {} as never });
  expect(useAccountSwitch.getState().active).toBe(true);
  expect(useViewState.getState().view).toBe('bootstrap');
  expect(mocks.setWindowLayout).not.toHaveBeenCalled();
});
