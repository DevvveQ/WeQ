import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MailSettingsSection } from '../src/renderer/src/components/settings/MailSettingsSection';
import { SettingsNavigateContext } from '../src/renderer/src/components/settings/controls.shared';
import { useViewState } from '../src/renderer/src/state/view';
import {
  normalizeNotificationEvents,
  type NotificationEvents,
} from '@weq/service/notification-settings';
import { chooseFormOption } from './support/form-controls';

const mocks = vi.hoisted(() => ({
  preferences: {
    showUnread: false,
    notifications: true,
    pollIntervalMinutes: 1,
    imageDisplayMode: 'inline' as 'manual' | 'inline' | 'all',
  },
  showUnread: vi.fn(),
  notifications: vi.fn(),
  pollInterval: vi.fn(),
  imageDisplayMode: vi.fn(),
  events: undefined as NotificationEvents | undefined,
  setNotificationEvents: vi.fn(),
  invalidateEvents: vi.fn(),
  invalidate: vi.fn(),
}));
vi.mock('../src/renderer/src/trpc/client', () => ({
  trpc: {
    bootstrap: {
      getSettings: {
        useQuery: () => ({ data: { notificationEvents: mocks.events } }),
      },
      setNotificationEvents: { useMutation: () => ({ mutateAsync: mocks.setNotificationEvents }) },
    },
    useUtils: () => ({
      bootstrap: { getSettings: { setData: vi.fn(), invalidate: mocks.invalidateEvents } },
      settings: { mail: { get: { invalidate: mocks.invalidate } } },
    }),
    settings: {
      mail: {
        get: { useQuery: () => ({ data: mocks.preferences }) },
        patch: {
          useMutation: () => ({
            isLoading: false,
            mutateAsync: (input: Record<string, unknown>) =>
              'showUnread' in input
                ? mocks.showUnread(input)
                : 'notifications' in input
                  ? mocks.notifications(input)
                  : 'imageDisplayMode' in input
                    ? mocks.imageDisplayMode(input)
                    : mocks.pollInterval(input),
          }),
        },
      },
    },
  },
}));

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  useViewState.setState({ openedUin: '12345678' });
  mocks.events = normalizeNotificationEvents(undefined);
  mocks.setNotificationEvents.mockImplementation(async ({ events, channels }) => {
    mocks.events = { ...mocks.events!, [events[0]]: channels };
    return mocks.events;
  });
  mocks.showUnread.mockResolvedValue(true);
  mocks.notifications.mockResolvedValue({ notifications: false });
  mocks.pollInterval.mockResolvedValue(5);
  mocks.imageDisplayMode.mockResolvedValue({ imageDisplayMode: 'all' });
});
afterEach(() => {
  useViewState.setState({ openedUin: null });
  vi.unstubAllGlobals();
});

function mount() {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const navigate = vi.fn();
  act(() =>
    root.render(
      createElement(
        SettingsNavigateContext.Provider,
        { value: navigate },
        createElement(MailSettingsSection),
      ),
    ),
  );
  return {
    host,
    navigate,
    toggle: (label: string) => host.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!,
    close: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

describe('QQ 邮箱设置', () => {
  it('邮箱原位置直接显示统一通知方式与共享角标开关', () => {
    const view = mount();
    try {
      expect(view.toggle('邮箱导航未读角标').getAttribute('aria-checked')).toBe('false');
      expect(
        view.host.querySelector<HTMLButtonElement>('[aria-label="新邮件通知方式"]')?.dataset.value,
      ).toBe('system');
      expect(view.navigate).not.toHaveBeenCalled();
    } finally {
      view.close();
    }
  });
  it('查询间隔回显并自动保存到全局，无效输入不提交', async () => {
    vi.useFakeTimers();
    const view = mount();
    const input = view.host.querySelector<HTMLInputElement>('input[aria-label="邮件查询间隔"]')!;
    const change = async (value: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
          input,
          value,
        );
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => vi.advanceTimersByTimeAsync(2000));
    };
    try {
      expect(input.value).toBe('1 分钟');
      await change('5');
      expect(mocks.pollInterval).toHaveBeenCalledWith({ pollIntervalMinutes: 5 });
      mocks.pollInterval.mockClear();
      await change('0');
      expect(mocks.pollInterval).not.toHaveBeenCalled();
      expect(view.host.textContent).toContain('输入无效');
    } finally {
      view.close();
      vi.useRealTimers();
    }
  });
  it('回显原有偏好，角标与统一通知方式独立写入全局并刷新共享配置', async () => {
    const view = mount();
    try {
      expect(view.toggle('邮箱导航未读角标').getAttribute('aria-checked')).toBe('false');
      const select = view.host.querySelector<HTMLButtonElement>('[aria-label="新邮件通知方式"]')!;
      expect(select.dataset.value).toBe('system');
      await act(async () => view.toggle('邮箱导航未读角标').click());
      expect(mocks.showUnread).toHaveBeenCalledWith({ showUnread: true });
      expect(mocks.setNotificationEvents).not.toHaveBeenCalled();
      expect(mocks.invalidate).toHaveBeenCalledWith();
      await act(async () => chooseFormOption(select, 'banner'));
      expect(mocks.setNotificationEvents).toHaveBeenCalledWith({
        events: ['mail'],
        channels: { banner: true, system: false },
      });
      expect(mocks.notifications).not.toHaveBeenCalled();
      expect(mocks.invalidateEvents).toHaveBeenCalledWith();
      expect(select.dataset.value).toBe('banner');
    } finally {
      view.close();
    }
  });
  it('保存失败显示错误，保留服务端偏好并重新读取', async () => {
    mocks.showUnread.mockRejectedValueOnce(new Error('合成保存失败'));
    const view = mount();
    try {
      await act(async () => view.toggle('邮箱导航未读角标').click());
      expect(view.host.querySelector('[role="alert"]')?.textContent).toBe('合成保存失败');
      expect(view.toggle('邮箱导航未读角标').getAttribute('aria-checked')).toBe('false');
      expect(mocks.invalidate).not.toHaveBeenCalled();
    } finally {
      view.close();
    }
  });
  it('没有打开账号时仍可配置全局偏好', () => {
    useViewState.setState({ openedUin: null });
    const view = mount();
    try {
      expect(view.toggle('邮箱导航未读角标').disabled).toBe(false);
      expect(
        view.host.querySelector<HTMLButtonElement>('[aria-label="新邮件通知方式"]')?.disabled,
      ).toBe(false);
    } finally {
      view.close();
    }
  });
  it('自动显示图片默认仅内嵌，切换即刻保存三档偏好', async () => {
    const view = mount();
    try {
      const group = view.host.querySelector('[aria-label="自动显示图片"]')!;
      const checked = () =>
        group.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.textContent;
      expect(checked()).toBe('仅内嵌');
      const allBtn = [...group.querySelectorAll('button')].find(
        (b) => b.textContent === '全部显示',
      )!;
      await act(async () => allBtn.click());
      expect(mocks.imageDisplayMode).toHaveBeenCalledWith({ imageDisplayMode: 'all' });
      expect(mocks.invalidate).toHaveBeenCalledWith();
    } finally {
      view.close();
    }
  });
});
