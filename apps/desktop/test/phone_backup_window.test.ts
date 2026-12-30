import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { Window as HappyWindow } from 'happy-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { applicationToolPopupOptions } from '../src/main/tool_window';
import { PhoneBackupWindowHost } from '../src/renderer/src/components/PhoneBackupWindow';
import { usePhoneBackupWindow } from '../src/renderer/src/state/phoneBackupWindow';
import { useAppLock } from '../src/renderer/src/state/lock';
import { useRenderDocument } from '../src/renderer/src/lib/renderDocument';
import { useTabActive } from '../src/renderer/src/components/RetainedTabs.shared';

vi.mock('../src/renderer/src/components/PhoneBackupManager', () => ({
  PhoneBackupManager: ({
    onClose,
    showCloseButton,
    onOpenRecord,
  }: {
    onClose: () => void;
    showCloseButton?: boolean;
    onOpenRecord: (id: string) => Promise<void>;
  }) =>
    h(
      'section',
      {
        'aria-label': '合成手机备份管理页',
        'data-own-document': String(useRenderDocument() !== document),
        'data-active': String(useTabActive()),
        'data-show-close': String(showCloseButton),
      },
      h('input', { defaultValue: '' }),
      h('button', { 'data-close-manager': true, onClick: onClose }, '关闭'),
      h(
        'button',
        {
          'data-open-record': true,
          onClick: () =>
            void onOpenRecord('rec-1').then(() => {
              onClose();
            }),
        },
        '打开查看',
      ),
    ),
}));
vi.mock('../src/renderer/src/components/Toast', () => ({ ToastHost: () => null }));
vi.mock('../src/renderer/src/components/HoverTooltip', () => ({ HoverTooltip: () => null }));

afterEach(() => {
  usePhoneBackupWindow.getState().dismiss();
  useAppLock.getState().unlock();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('只放行登记的手机备份系统窗，并保留 Wayland 悬浮窗口类型', () => {
  const options = applicationToolPopupOptions('about:blank', 'weq-phone-backup');
  expect(options).toMatchObject({
    title: 'WeQ - 手机备份',
    width: 1080,
    height: 780,
    minWidth: 680,
    minHeight: 520,
    frame: true,
    autoHideMenuBar: true,
    webPreferences: {
      preload: undefined,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: false,
    },
  });
  expect(options?.type).toBe(
    process.platform === 'linux' && process.env.WEQ_WINDOW_TYPE !== 'normal'
      ? (process.env.WEQ_WINDOW_TYPE ?? 'toolbar')
      : undefined,
  );
  expect(applicationToolPopupOptions('https://example.invalid', 'weq-phone-backup')).toBeNull();
  expect(applicationToolPopupOptions('about:blank', 'weq-phone-backup-extra')).toBeNull();
});

it('独立窗口挂在子文档，重复打开保留现场，锁定时隐藏内容', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const popup = new HappyWindow();
  const open = vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
  const focus = vi.spyOn(popup, 'focus');
  const root = createRoot(document.createElement('div'));
  try {
    act(() => root.render(h(PhoneBackupWindowHost, { onOpenRecord: async () => {} })));
    await act(async () => usePhoneBackupWindow.getState().open());
    expect(open).toHaveBeenCalledWith(
      'about:blank',
      'weq-phone-backup',
      'popup,width=1080,height=780',
    );
    const panel = popup.document.querySelector('[aria-label="合成手机备份管理页"]')!;
    expect(panel.getAttribute('data-own-document')).toBe('true');
    expect(panel.getAttribute('data-show-close')).toBe('false');
    expect(document.querySelector('[aria-label="合成手机备份管理页"]')).toBeNull();
    const input = panel.querySelector<HTMLInputElement>('input')!;
    input.value = '保留进度';
    await act(async () => usePhoneBackupWindow.getState().open());
    expect(open).toHaveBeenCalledOnce();
    expect(focus).toHaveBeenCalled();
    expect(input.value).toBe('保留进度');
    act(() => useAppLock.getState().lock());
    expect(popup.document.querySelector('.weq-phone-backup-window')?.hasAttribute('hidden')).toBe(
      true,
    );
    expect(popup.document.body.textContent).toContain('应用已锁定');
    expect(panel.getAttribute('data-active')).toBe('false');
    act(() => useAppLock.getState().unlock());
    expect(popup.document.querySelector('.weq-phone-backup-window')?.hasAttribute('hidden')).toBe(
      false,
    );
    expect(panel.getAttribute('data-active')).toBe('true');
    act(() =>
      popup.document
        .querySelector<HTMLButtonElement>('[data-close-manager]')!
        .dispatchEvent(new popup.MouseEvent('click', { bubbles: true })),
    );
    expect(usePhoneBackupWindow.getState().request).toBeNull();
  } finally {
    act(() => root.unmount());
    await Promise.resolve();
    popup.close();
  }
});

it('打开查看成功后关闭独立窗口', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const popup = new HappyWindow();
  vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
  const onOpenRecord = vi.fn(async () => {});
  const root = createRoot(document.createElement('div'));
  try {
    act(() => root.render(h(PhoneBackupWindowHost, { onOpenRecord })));
    await act(async () => usePhoneBackupWindow.getState().open());
    await act(async () => {
      popup.document
        .querySelector<HTMLButtonElement>('[data-open-record]')!
        .dispatchEvent(new popup.MouseEvent('click', { bubbles: true }));
    });
    expect(onOpenRecord).toHaveBeenCalledWith('rec-1');
    expect(usePhoneBackupWindow.getState().request).toBeNull();
  } finally {
    act(() => root.unmount());
    await Promise.resolve();
    popup.close();
  }
});

it('弹窗不可用时退回全屏工具页并显示关闭按钮', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(window, 'open').mockReturnValue(null);
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () => {
      root.render(h(PhoneBackupWindowHost, { onOpenRecord: async () => {} }));
      usePhoneBackupWindow.getState().open();
    });
    const panel =
      host.querySelector('[aria-label="合成手机备份管理页"]') ??
      document.querySelector('[aria-label="合成手机备份管理页"]');
    expect(panel).not.toBeNull();
    expect(panel?.getAttribute('data-show-close')).toBe('true');
    expect(panel?.getAttribute('data-own-document')).toBe('false');
    const close = panel?.querySelector<HTMLButtonElement>('[data-close-manager]');
    act(() => close!.click());
    expect(usePhoneBackupWindow.getState().request).toBeNull();
  } finally {
    act(() => root.unmount());
    await Promise.resolve();
  }
});
