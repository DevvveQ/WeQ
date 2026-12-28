import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { Window as HappyWindow } from 'happy-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { applicationToolPopupOptions } from '../src/main/tool_window';
import { OnlineStatusOverviewWindowHost } from '../src/renderer/src/components/OnlineStatusOverviewWindow';
import { useOnlineStatusWindow } from '../src/renderer/src/state/onlineStatusWindow';
import { useAppLock } from '../src/renderer/src/state/lock';

vi.mock('../src/renderer/src/components/OnlineStatusOverviewPage', () => ({
  OnlineStatusOverviewPage: ({ onClose }: { onClose?: () => void }) =>
    h(
      'section',
      {
        'aria-label': '合成好友在线状态页',
        'data-has-close': String(Boolean(onClose)),
      },
      h('button', { 'data-close-overview': true, onClick: onClose }, '关闭'),
    ),
}));
vi.mock('../src/renderer/src/components/Toast', () => ({ ToastHost: () => null }));
vi.mock('../src/renderer/src/components/HoverTooltip', () => ({ HoverTooltip: () => null }));

afterEach(() => {
  useOnlineStatusWindow.getState().dismiss();
  useAppLock.getState().unlock();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('只放行登记的好友在线状态系统页', () => {
  const options = applicationToolPopupOptions('about:blank', 'weq-online-status');
  expect(options).toMatchObject({
    title: 'WeQ - 好友在线状态',
    width: 1060,
    height: 780,
    minWidth: 640,
    minHeight: 480,
    frame: true,
    autoHideMenuBar: true,
    webPreferences: {
      preload: undefined,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });
  expect(applicationToolPopupOptions('https://example.invalid', 'weq-online-status')).toBeNull();
  expect(applicationToolPopupOptions('about:blank', 'weq-online-status-extra')).toBeNull();
});

it('独立页挂在子文档，重复打开复用窗口，锁定时隐藏内容', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const popup = new HappyWindow();
  const open = vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
  const focus = vi.spyOn(popup, 'focus');
  const root = createRoot(document.createElement('div'));
  try {
    act(() => root.render(h(OnlineStatusOverviewWindowHost)));
    await act(async () => useOnlineStatusWindow.getState().open());
    expect(open).toHaveBeenCalledWith(
      'about:blank',
      'weq-online-status',
      'popup,width=1060,height=780',
    );
    const page = popup.document.querySelector('[aria-label="合成好友在线状态页"]');
    expect(page).not.toBeNull();
    expect(page?.getAttribute('data-has-close')).toBe('false');
    expect(document.querySelector('[aria-label="合成好友在线状态页"]')).toBeNull();
    await act(async () => useOnlineStatusWindow.getState().open());
    expect(open).toHaveBeenCalledOnce();
    expect(focus).toHaveBeenCalled();
    act(() => useAppLock.getState().lock());
    expect(popup.document.querySelector('.weq-os-window')?.hasAttribute('hidden')).toBe(true);
    expect(popup.document.body.textContent).toContain('应用已锁定');
    act(() => useAppLock.getState().unlock());
    expect(popup.document.querySelector('.weq-os-window')?.hasAttribute('hidden')).toBe(false);
  } finally {
    act(() => root.unmount());
    await Promise.resolve();
    popup.close();
  }
});

it('弹窗不可用时退回全屏页面并允许关闭', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(window, 'open').mockReturnValue(null);
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () => {
      root.render(h(OnlineStatusOverviewWindowHost));
      useOnlineStatusWindow.getState().open();
    });
    const page =
      host.querySelector('[aria-label="合成好友在线状态页"]') ??
      document.querySelector('[aria-label="合成好友在线状态页"]');
    expect(page).not.toBeNull();
    expect(page?.getAttribute('data-has-close')).toBe('true');
    act(() =>
      page
        ?.querySelector<HTMLButtonElement>('[data-close-overview]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true })),
    );
    expect(useOnlineStatusWindow.getState().request).toBeNull();
  } finally {
    act(() => root.unmount());
    await Promise.resolve();
  }
});
