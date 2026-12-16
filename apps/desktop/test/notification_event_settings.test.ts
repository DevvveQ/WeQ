import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  NOTIFICATION_EVENTS,
  normalizeNotificationEvents,
  type NotificationEvents,
  type NotificationEvent,
} from '@weq/service/notification-settings';
import { NotificationEventSettings } from '../src/renderer/src/components/settings/NotificationEventSettings';
const state = vi.hoisted(() => ({
  settings: {} as { notificationEvents: NotificationEvents },
  save: vi.fn(),
  mode: 'contacts',
  setMode: vi.fn(),
  error: null as Error | null,
}));
vi.mock('../src/renderer/src/lib/clientPreferences', async (original) => ({
  ...(await original<typeof import('../src/renderer/src/lib/clientPreferences')>()),
  accountBinding: () => ({ expectedAccountUin: '12345', expectedAccountConfigId: 'test' }),
}));
vi.mock('../src/renderer/src/trpc/client', () => {
  const proxy = (path = ''): unknown =>
    new Proxy(() => {}, {
      apply: () => proxy(path),
      get: (_target, key) => {
        if (key === 'useQuery' && path === 'account.inputStatus.mode')
          return () => ({ data: state.mode });
        if (key === 'useMutation' && path === 'account.inputStatus.setMode')
          return () => ({ mutateAsync: state.setMode });
        if (key === 'setData' && path.endsWith('inputStatus.mode'))
          return (_input: unknown, value: string) => {
            state.mode = value;
          };
        if (key === 'useQuery')
          return () => ({
            data: path === 'bootstrap.getSettings' ? state.settings : undefined,
            error: state.error,
            isLoading: false,
            refetch: vi.fn(),
          });
        if (key === 'useMutation') return () => ({ mutateAsync: state.save, isLoading: false });
        if (key === 'setData')
          return (
            _input: unknown,
            update: (previous: typeof state.settings) => typeof state.settings,
          ) => {
            state.settings = update(state.settings);
          };
        if (key === 'invalidate' || key === 'cancel') return async () => {};
        return proxy(path ? `${path}.${String(key)}` : String(key));
      },
    });
  return { trpc: proxy(), client: proxy() };
});
const disposals: Array<() => void> = [];
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  state.settings = { notificationEvents: normalizeNotificationEvents(undefined) };
  state.error = null;
  state.mode = 'contacts';
  state.setMode.mockReset().mockImplementation(async ({ mode }) => mode);
  state.save
    .mockReset()
    .mockImplementation(
      async ({
        events,
        channel,
        enabled,
      }: {
        events: NotificationEvent[];
        channel: 'banner' | 'system';
        enabled: boolean;
      }) => {
        const next = structuredClone(state.settings.notificationEvents);
        for (const event of events) next[event][channel] = enabled;
        return next;
      },
    );
});
afterEach(() => {
  for (const dispose of disposals.splice(0)) dispose();
  vi.unstubAllGlobals();
});
function mount(settingId?: string) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  act(() =>
    root.render(
      h(NotificationEventSettings, {
        target: settingId ? { section: 'global', settingId, revision: 1 } : undefined,
      }),
    ),
  );
  disposals.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  return host;
}
function button(host: HTMLElement, label: string) {
  return [...host.querySelectorAll<HTMLButtonElement>('button')].find(
    (item) => item.textContent?.trim() === label || item.getAttribute('aria-label') === label,
  )!;
}
it('初始五组折叠，展开显示全部事件，官方公告支持双渠道且默认双开', () => {
  const host = mount();
  expect(host.querySelectorAll('thead th')).toHaveLength(3);
  expect(host.querySelectorAll('.weq-notification-group')).toHaveLength(5);
  expect(host.querySelectorAll('.weq-notification-event')).toHaveLength(0);
  expect(button(host, '普通消息：应用内横幅通知').getAttribute('aria-checked')).toBe('false');
  expect(button(host, '普通消息：系统通知').getAttribute('aria-checked')).toBe('true');
  for (const label of ['普通消息', '重点消息', '其他通知', '应用与状态', '任务与反馈'])
    act(() => button(host, label).click());
  expect(host.querySelectorAll('.weq-notification-event')).toHaveLength(NOTIFICATION_EVENTS.length);
  expect(
    host
      .querySelector('[data-setting-id="recall-notifications"]')
      ?.nextElementSibling?.getAttribute('data-setting-id'),
  ).toBe('poke-notifications');
  expect(
    host
      .querySelector('[data-setting-id="poke-notifications"]')
      ?.nextElementSibling?.getAttribute('data-setting-id'),
  ).toBe('reaction-notifications');
  expect(
    host
      .querySelector('[data-setting-id="reaction-notifications"]')
      ?.nextElementSibling?.getAttribute('data-setting-id'),
  ).toBe('input-status-notifications');
  expect(button(host, '重要官方公告：应用内横幅通知').getAttribute('aria-checked')).toBe('true');
  expect(button(host, '重要官方公告：系统通知').getAttribute('aria-checked')).toBe('true');
  for (const label of ['普通私聊消息', '普通群聊消息', '收到助手或克隆体的新回复'])
    expect(button(host, `${label}：应用内横幅通知`).getAttribute('aria-checked')).toBe('false');
  for (const label of [
    '特别关心',
    '群友回复',
    '群关键词',
    '撤回提醒',
    '戳一戳',
    '表情回应',
    '输入状态通知',
  ])
    expect(button(host, `${label}：选择提醒会话`)).toBeDefined();
  expect(host.textContent).not.toMatch(/N\d{2}/);
  expect(host.textContent).not.toContain('收到点赞');
});
it('定位输入状态通知与戳一戳，统一支持双渠道与范围选择', async () => {
  const host = mount('input-status-notifications');
  expect(button(host, '其他通知').getAttribute('aria-expanded')).toBe('true');
  const inputBanner = button(host, '输入状态通知：应用内横幅通知');
  const inputSystem = button(host, '输入状态通知：系统通知');
  expect(inputBanner.getAttribute('aria-checked')).toBe('false');
  expect(inputSystem.getAttribute('aria-checked')).toBe('false');
  await act(async () => inputBanner.click());
  expect(state.save).toHaveBeenLastCalledWith({
    events: ['inputStatus'],
    channel: 'banner',
    enabled: true,
  });
  await act(async () => inputSystem.click());
  expect(state.save).toHaveBeenLastCalledWith({
    events: ['inputStatus'],
    channel: 'system',
    enabled: true,
  });
  expect(button(host, '戳一戳：应用内横幅通知').getAttribute('aria-checked')).toBe('false');
  expect(button(host, '戳一戳：系统通知').getAttribute('aria-checked')).toBe('false');
  expect(button(host, '表情回应：应用内横幅通知').getAttribute('aria-checked')).toBe('false');
  expect(button(host, '表情回应：系统通知').getAttribute('aria-checked')).toBe('false');
});
it('数据库异常旧深链展开应用与状态，默认双渠道开启，两个渠道独立保存', async () => {
  const host = mount('damage-reminder');
  expect(button(host, '应用与状态').getAttribute('aria-expanded')).toBe('true');
  const row = host.querySelector('[data-setting-id="damage-reminder"]');
  expect(row?.textContent).toContain('数据库异常提醒');
  const banner = button(host, '数据库异常提醒：应用内横幅通知');
  const system = button(host, '数据库异常提醒：系统通知');
  expect(banner.getAttribute('aria-checked')).toBe('true');
  expect(system.getAttribute('aria-checked')).toBe('true');
  await act(async () => system.click());
  expect(state.save).toHaveBeenLastCalledWith({
    events: ['databaseDamage'],
    channel: 'system',
    enabled: false,
  });
  await act(async () => banner.click());
  expect(state.save).toHaveBeenLastCalledWith({
    events: ['databaseDamage'],
    channel: 'banner',
    enabled: false,
  });
  expect(system.getAttribute('aria-checked')).toBe('false');
  expect(host.textContent).not.toContain('数据库异常时弹窗提醒');
});
it('父项部分开启点击全开再全关，按列原子提交，不触发折叠或改动另一列', async () => {
  state.settings.notificationEvents.specialCare.banner = true;
  const host = mount();
  const group = button(host, '重点消息：系统通知');
  expect(group.getAttribute('aria-checked')).toBe('mixed');
  await act(async () => group.click());
  expect(state.save).toHaveBeenLastCalledWith({
    events: ['specialCare', 'mentionMe', 'mentionAll', 'replyMe', 'redPacket', 'keyword'],
    channel: 'system',
    enabled: true,
  });
  expect(group.getAttribute('aria-checked')).toBe('true');
  expect(button(host, '重点消息').getAttribute('aria-expanded')).toBe('false');
  expect(button(host, '重点消息：应用内横幅通知').getAttribute('aria-checked')).toBe('mixed');
  await act(async () => group.click());
  expect(group.getAttribute('aria-checked')).toBe('false');
});
it('旧深链自动展开对应组，子项双渠道分别保存，保存失败保留旧值并就地提示', async () => {
  state.settings.notificationEvents.mail.banner = true;
  const host = mount('mail-banner');
  expect(button(host, '其他通知').getAttribute('aria-expanded')).toBe('true');
  const system = button(host, '新邮件：系统通知');
  await act(async () => system.click());
  expect(state.save).toHaveBeenLastCalledWith({
    events: ['mail'],
    channel: 'system',
    enabled: false,
  });
  expect(button(host, '新邮件：应用内横幅通知').getAttribute('aria-checked')).toBe('true');
  state.save.mockRejectedValueOnce(new Error('合成写入失败'));
  await act(async () => system.click());
  expect(system.getAttribute('aria-checked')).toBe('false');
  expect(host.querySelector('[role="alert"]')?.textContent).toBe('合成写入失败');
});
