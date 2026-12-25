import { act, createElement as h, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConversationSettingsDialog } from '../src/renderer/src/components/ConversationSettingsDialog';
import {
  normalizeNotificationEvents,
  notificationOverrideKey,
} from '@weq/service/notification-settings';
import { useNotificationPolicy } from '../src/renderer/src/lib/notificationPolicy';
import { acceptAccountState, bindAccountState } from '../src/renderer/src/lib/clientPreferences';
import { OPEN_NOTIFICATION_SETTINGS } from '../src/renderer/src/lib/notificationSettingsNavigation';
import type { AntiRecallStatus } from '@weq/service';

const intent = vi.hoisted(() => ({
  data: {
    enabled: false,
    suggestionsEnabled: false,
    profileEnabled: false,
    engine: 'api',
    apiConfigured: true,
    suggestionApiConfigured: true,
    profileAvailable: true,
    conversationOverrides: {} as Record<string, boolean>,
    suggestionOverrides: {} as Record<string, boolean>,
    profileOverrides: {} as Record<string, boolean>,
  },
  mutate: vi.fn(async () => intent.data),
}));
const groupEvents = vi.hoisted(() => ({
  data: {
    settings: { enabled: false, autoAnalyze: true, autoComic: false, collectQuotes: true },
    overrides: {} as Record<string, boolean>,
    globalDefaults: { enabled: false, autoAnalyze: true, autoComic: false, collectQuotes: true },
    textConfigured: true,
    imageConfigured: true,
    analysisMode: 'auto' as 'auto' | 'manual',
    autoCheckIntervalHours: 24,
    firstWindowHours: 24,
    summary: { eventCount: 0, comicCount: 0 },
  },
  mutate: vi.fn(async () => groupEvents.data.settings),
  refetch: vi.fn(async () => ({ data: groupEvents.data })),
}));
const anti = vi.hoisted(() => ({
  data: {
    enabled: false,
    mode: 'selected',
    targets: [],
    installed: [],
    notifyTargets: [],
    notifyEnabled: false,
    qqRunning: false,
  } as AntiRecallStatus,
  refetch: vi.fn(),
  write: vi.fn(),
  writeNotify: vi.fn(),
  invalidateAccount: vi.fn(),
  invalidateSettings: vi.fn(),
}));
const accountPatch = vi.hoisted(() => vi.fn());

vi.mock('../src/renderer/src/components/WindowSurface', () => ({
  WindowSurface: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('../src/renderer/src/components/Dialog', () => ({
  useDialog: () => vi.fn(),
}));
vi.mock('../src/renderer/src/components/Dialog.shared', () => ({
  useDialog: () => vi.fn(),
}));
vi.mock('../src/renderer/src/components/GroupKeywordEditor', () => ({
  GroupKeywordEditor: () => h('div', null, '关键词编辑器'),
}));
vi.mock('../src/renderer/src/components/QQConversationControls', () => ({
  QQConversationControls: ({ section }: { section?: string }) =>
    h('div', { 'data-testid': 'qq-controls', 'data-section': section ?? 'conversation' }),
}));
vi.mock('../src/renderer/src/trpc/client', () => ({
  client: { clientState: { accountPatch: { mutate: accountPatch } } },
  trpc: {
    settings: { antiRecall: { getStatus: { useQuery: () => ({}) } } },
    bootstrap: {
      getSettings: {
        useQuery: () => ({ data: { notificationEvents: normalizeNotificationEvents(undefined) } }),
      },
      setNotificationEvents: { useMutation: () => ({ mutateAsync: vi.fn() }) },
    },
    useUtils: () => ({
      settings: { antiRecall: { getStatus: { invalidate: anti.invalidateSettings } } },
      account: {
        intentSense: { getStatus: { setData: vi.fn() } },
        inputStatus: { settings: { setData: vi.fn() } },
        antiRecall: {
          getTriggerNotice: { invalidate: vi.fn() },
          getStatus: {
            invalidate: anti.invalidateAccount,
            setData: (_input: undefined, data: typeof anti.data) => {
              anti.data = data;
            },
          },
        },
      },
    }),
    account: {
      qqWrite: { peerState: { useQuery: () => ({}) } },
      inputStatus: {
        settings: {
          useQuery: () => ({ data: { record: false }, isError: false, refetch: vi.fn() }),
        },
        set: { useMutation: () => ({ isLoading: false, mutate: vi.fn() }) },
      },
      antiRecall: {
        getStatus: { useQuery: () => ({ data: anti.data, refetch: anti.refetch }) },
        setScope: { useMutation: () => ({ mutateAsync: anti.write }) },
        setTargets: { useMutation: () => ({ mutateAsync: anti.write }) },
        setConversationNotify: {
          useMutation: ({ onSuccess }: { onSuccess: () => Promise<void> }) => ({
            mutateAsync: async (input: unknown) => {
              await anti.writeNotify(input);
              await onSuccess();
            },
          }),
        },
      },
      intentSense: {
        getStatus: { useQuery: () => ({ data: intent.data }) },
        setConversationOverride: { useMutation: () => ({ mutateAsync: intent.mutate }) },
      },
      groupEvents: {
        getGroupSettings: {
          useQuery: () => ({ data: groupEvents.data, refetch: groupEvents.refetch }),
        },
        setGroupSettings: { useMutation: () => ({ mutateAsync: groupEvents.mutate }) },
      },
    },
  },
}));
const cleanups: Array<() => void> = [];
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  intent.data = {
    enabled: false,
    suggestionsEnabled: false,
    profileEnabled: false,
    engine: 'api',
    apiConfigured: true,
    suggestionApiConfigured: true,
    profileAvailable: true,
    conversationOverrides: {},
    suggestionOverrides: {},
    profileOverrides: {},
  };
  intent.mutate.mockClear();
  groupEvents.data = {
    settings: { enabled: false, autoAnalyze: true, autoComic: false, collectQuotes: true },
    overrides: {},
    globalDefaults: { enabled: false, autoAnalyze: true, autoComic: false, collectQuotes: true },
    textConfigured: true,
    imageConfigured: true,
    analysisMode: 'auto',
    autoCheckIntervalHours: 24,
    firstWindowHours: 24,
    summary: { eventCount: 0, comicCount: 0 },
  };
  groupEvents.mutate.mockClear();
  groupEvents.refetch.mockClear();
  anti.data = {
    enabled: false,
    mode: 'selected',
    targets: [],
    installed: [],
    notifyTargets: [],
    notifyEnabled: false,
    qqRunning: false,
  };
  anti.refetch.mockReset();
  anti.write.mockReset();
  anti.writeNotify.mockReset();
  anti.invalidateAccount.mockClear();
  anti.invalidateSettings.mockClear();
  accountPatch.mockReset();
  useNotificationPolicy.setState(useNotificationPolicy.getInitialState());
});

it('防撤回写入的期望触发器不冒充安装状态，独立回读后显示真实结果', async () => {
  const expected = {
    ...anti.data,
    enabled: true,
    targets: [{ kind: 'group' as const, id: '12345' }],
    installed: [{ name: 'weq_anti_recall_group', table: 'group_msg_table' }],
  };
  anti.write.mockResolvedValue(expected);
  let resolve: (value: { data: typeof anti.data }) => void = () => {};
  anti.refetch.mockImplementation(
    () =>
      new Promise<{ data: typeof anti.data }>((done) => {
        resolve = (result) => {
          anti.data = result.data;
          done(result);
        };
      }),
  );
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  cleanups.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  act(() =>
    root.render(
      h(ConversationSettingsDialog, {
        kind: 'group',
        conv: '12345',
        title: '群',
        onClose: vi.fn(),
      }),
    ),
  );
  act(() =>
    [...host.querySelectorAll<HTMLButtonElement>('.weq-cvs-nav-item')]
      .find((button) => button.textContent === '防撤回')!
      .click(),
  );
  await act(async () =>
    host.querySelector<HTMLButtonElement>('[aria-label="保护此会话"]')!.click(),
  );
  expect(host.textContent).toContain('正在核对保护状态');
  expect(host.textContent).not.toContain('数据库规则已安装');
  await act(async () =>
    resolve({
      data: {
        ...expected,
        installed: [],
        databaseRules: {
          state: 'missing',
          byKind: { c2c: 'none', group: 'missing', dataline: 'none' },
        },
      },
    }),
  );
  expect(host.textContent).toContain('数据库规则尚未安装');
  expect(anti.refetch).toHaveBeenCalledTimes(1);
});

it('单会话按当前留存方式显示状态，代理不以数据库规则为前提', () => {
  const { host, render } = mountRecallSettings();
  anti.data = { ...anti.data, enabled: true, mode: 'all', method: 'proxy' };
  render();
  expect(host.querySelector('[role="status"]')?.textContent).toBe('等待 QQ 连接代理');
  anti.data = { ...anti.data, proxyConnected: true };
  render();
  expect(host.querySelector('[role="status"]')?.textContent).toBe('QQ 已连接代理');
  anti.data = { ...anti.data, method: 'weq' };
  render();
  expect(host.querySelector('[role="status"]')?.textContent).toBe('在 WeQ 中留存');
});

function mountRecallSettings() {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  cleanups.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  const render = () =>
    act(() =>
      root.render(
        h(ConversationSettingsDialog, {
          kind: 'group',
          conv: '12345',
          title: '群',
          initialSection: 'antirecall',
          onClose: vi.fn(),
        }),
      ),
    );
  return { host, render };
}
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  bindAccountState(null);
  vi.unstubAllGlobals();
});

it('在私聊会话设置中开启当时称呼，并写入该会话的共享设置', async () => {
  const binding = { expectedAccountUin: '10001', expectedAccountConfigId: 'live' };
  const displayKey = 'c2c:u_peer';
  bindAccountState(binding);
  acceptAccountState({ revision: 1, values: {}, records: {} }, binding);
  accountPatch.mockResolvedValue({
    revision: 2,
    values: {},
    records: { conversationDisplay: { [displayKey]: true } },
  });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  cleanups.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  act(() =>
    root.render(
      h(ConversationSettingsDialog, {
        kind: 'c2c',
        conv: 'u_peer',
        title: '联系人',
        onClose: vi.fn(),
      }),
    ),
  );
  const toggle = host.querySelector<HTMLButtonElement>('[aria-label="显示当时称呼"]')!;
  expect(toggle.getAttribute('aria-checked')).toBe('false');
  await act(async () => toggle.click());
  expect(accountPatch).toHaveBeenCalledWith({
    ...binding,
    namespace: 'conversationDisplay',
    seed: false,
    values: { [displayKey]: true },
  });
  expect(toggle.getAttribute('aria-checked')).toBe('true');
});

it('全局不通知时仍可在当前会话开关提醒，兼容旧撤回名单并写入统一单会话覆盖', async () => {
  const binding = { expectedAccountUin: '10001', expectedAccountConfigId: 'fixture' };
  const overrideKey = notificationOverrideKey('recall', 'dataline:123');
  bindAccountState(binding);
  acceptAccountState({ revision: 1, values: {}, records: {} }, binding);
  accountPatch.mockImplementation(async ({ values }: { values: Record<string, unknown> }) => ({
    revision: 2,
    values: {},
    records: {
      notifications: values[overrideKey] === null ? {} : { [overrideKey]: values[overrideKey] },
    },
  }));
  const policy = normalizeNotificationEvents(undefined);
  policy.recall = { banner: false, system: false };
  useNotificationPolicy.getState().setEvents(policy);
  anti.data.notifyTargets = ['c2c:123'];
  const onClose = vi.fn();
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  cleanups.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  const render = () =>
    act(() =>
      root.render(
        h(ConversationSettingsDialog, {
          kind: 'dataline',
          conv: '123',
          title: '手机',
          initialSection: 'notifications',
          onClose,
        }),
      ),
    );
  render();
  const toggle = host.querySelector<HTMLButtonElement>('[aria-label="本会话撤回提醒"]')!;
  expect(toggle.getAttribute('aria-checked')).toBe('false');
  expect(toggle.disabled).toBe(false);
  await act(async () => toggle.click());
  expect(accountPatch).toHaveBeenLastCalledWith({
    ...binding,
    namespace: 'notifications',
    seed: false,
    values: { [overrideKey]: true },
  });
  expect(toggle.getAttribute('aria-checked')).toBe('true');
  await act(async () => toggle.click());
  expect(accountPatch).toHaveBeenLastCalledWith({
    ...binding,
    namespace: 'notifications',
    seed: false,
    values: { [overrideKey]: null },
  });
  expect(toggle.getAttribute('aria-checked')).toBe('false');
  expect(onClose).not.toHaveBeenCalled();
});

it('在第二个分区单独保存当前群的提醒，即使全局渠道已关闭也不修改全局设置', async () => {
  const binding = { expectedAccountUin: '10001', expectedAccountConfigId: 'fixture' };
  const overrideKey = notificationOverrideKey('mentionMe', 'group:12345');
  bindAccountState(binding);
  acceptAccountState({ revision: 1, values: {}, records: {} }, binding);
  accountPatch.mockResolvedValue({
    revision: 2,
    values: {},
    records: { notifications: { [overrideKey]: false } },
  });
  const events = normalizeNotificationEvents({ mentionMe: { banner: false, system: false } });
  useNotificationPolicy.getState().setEvents(events);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const onClose = vi.fn();
  const navigation = vi.fn();
  window.addEventListener(OPEN_NOTIFICATION_SETTINGS, navigation);
  cleanups.push(() => {
    window.removeEventListener(OPEN_NOTIFICATION_SETTINGS, navigation);
    act(() => root.unmount());
    host.remove();
  });
  act(() =>
    root.render(
      h(ConversationSettingsDialog, {
        kind: 'group',
        conv: '12345',
        title: '群',
        notificationState: { muted: false, groupAssistant: false },
        onClose,
      }),
    ),
  );
  const section = host.querySelectorAll<HTMLButtonElement>('.weq-cvs-nav-item')[1]!;
  expect(section.textContent).toBe('消息提醒');
  act(() => section.click());
  expect(host.querySelector('[aria-label="本会话普通群聊消息提醒"]')).toBeNull();
  const toggle = host.querySelector<HTMLButtonElement>('[aria-label="本会话@自己提醒"]')!;
  expect(toggle.getAttribute('aria-checked')).toBe('true');
  await act(async () => toggle.click());
  expect(accountPatch).toHaveBeenCalledWith({
    ...binding,
    namespace: 'notifications',
    seed: false,
    values: { [overrideKey]: false },
  });
  expect(toggle.getAttribute('aria-checked')).toBe('false');
  expect(useNotificationPolicy.getState().events.mentionMe).toEqual({
    banner: false,
    system: false,
  });
  act(() =>
    [...host.querySelectorAll('button')]
      .find((button) => button.textContent === '前往通知设置')!
      .click(),
  );
  expect(onClose).toHaveBeenCalledOnce();
  expect(navigation.mock.calls[0]?.[0].detail.settingId).toBe('notification-events');
});

it.each([
  {
    enabled: false,
    ready: true,
    override: undefined,
    selected: '跟随全局',
    text: '意图感知：全局已关闭',
    click: '开启',
    expected: true,
  },
  {
    enabled: false,
    ready: true,
    override: true,
    selected: '开启',
    text: '意图感知：已生效',
    click: '跟随全局',
    expected: null,
  },
  {
    enabled: true,
    ready: false,
    override: undefined,
    selected: '跟随全局',
    text: '意图感知：引擎未就绪',
    click: '关闭',
    expected: false,
  },
  {
    enabled: true,
    ready: true,
    override: false,
    selected: '关闭',
    text: '意图感知：已在此会话关闭',
    click: '跟随全局',
    expected: null,
  },
  {
    enabled: true,
    ready: true,
    override: undefined,
    selected: '跟随全局',
    text: '意图感知：已生效',
    click: '关闭',
    expected: false,
  },
])(
  '意图感知三态分段区分会话覆盖与生效状态 $text',
  async ({ enabled, ready, override, selected, text, click, expected }) => {
    intent.data.enabled = enabled;
    intent.data.apiConfigured = ready;
    if (override !== undefined) intent.data.conversationOverrides['c2c:u_friend'] = override;
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    cleanups.push(() => {
      act(() => root.unmount());
      host.remove();
    });
    act(() =>
      root.render(
        h(ConversationSettingsDialog, {
          kind: 'c2c',
          conv: 'u_friend',
          title: '联系人',
          onClose: vi.fn(),
        }),
      ),
    );
    act(() =>
      [...host.querySelectorAll<HTMLButtonElement>('.weq-cvs-nav-item')]
        .find((button) => button.textContent === '意图感知')!
        .click(),
    );
    const intentGroup = host.querySelector<HTMLElement>(
      '[role="radiogroup"][aria-label="本会话意图感知"]',
    )!;
    expect(intentGroup.querySelector('[aria-checked="true"]')?.textContent).toBe(selected);
    expect(host.querySelector('[role="radiogroup"][aria-label="本会话推荐回复"]')).not.toBeNull();
    expect(host.querySelector('[role="radiogroup"][aria-label="本会话互动画像"]')).not.toBeNull();
    expect(host.textContent).toContain(text);
    const targetButton = [...intentGroup.querySelectorAll<HTMLButtonElement>('button')].find(
      (button) => button.textContent === click,
    )!;
    await act(async () => targetButton.click());
    expect(intent.mutate).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'c2c',
        id: 'u_friend',
        feature: 'intent',
        enabled: expected,
      }),
    );
  },
);

it('群聊会话隐藏互动画像并提供群聊事件三态分段控制', async () => {
  groupEvents.data.settings.enabled = true;
  groupEvents.data.overrides = { enabled: true };
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  cleanups.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  act(() =>
    root.render(
      h(ConversationSettingsDialog, {
        kind: 'group',
        conv: '10001',
        title: '测试群',
        onClose: vi.fn(),
      }),
    ),
  );
  act(() =>
    [...host.querySelectorAll<HTMLButtonElement>('.weq-cvs-nav-item')]
      .find((button) => button.textContent === '意图感知')!
      .click(),
  );
  expect(host.querySelector('[role="radiogroup"][aria-label="本会话推荐回复"]')).not.toBeNull();
  expect(host.querySelector('[role="radiogroup"][aria-label="本会话互动画像"]')).toBeNull();

  act(() =>
    [...host.querySelectorAll<HTMLButtonElement>('.weq-cvs-nav-item')]
      .find((button) => button.textContent === '群聊事件')!
      .click(),
  );
  const enableGroup = host.querySelector<HTMLElement>(
    '[role="radiogroup"][aria-label="本群群聊事件"]',
  )!;
  expect(enableGroup.querySelector('[aria-checked="true"]')?.textContent).toBe('开启');
  expect(host.querySelector('[role="radiogroup"][aria-label="本群自动整理"]')).not.toBeNull();
  expect(host.querySelector('[role="radiogroup"][aria-label="本群提炼经典发言"]')).not.toBeNull();
  expect(host.querySelector('[role="radiogroup"][aria-label="本群自动生成漫画"]')).not.toBeNull();
  const followBtn = [...enableGroup.querySelectorAll<HTMLButtonElement>('button')].find(
    (button) => button.textContent === '跟随全局',
  )!;
  await act(async () => followBtn.click());
  expect(groupEvents.mutate).toHaveBeenCalledWith({
    groupId: '10001',
    patch: { enabled: null },
  });

  // 全局手动模式下，单群显式开启自动整理直接生效并如实展示「仅本群自动整理」。
  groupEvents.data = {
    ...groupEvents.data,
    analysisMode: 'manual',
    settings: { ...groupEvents.data.settings, enabled: true, autoAnalyze: true },
    overrides: { enabled: true, autoAnalyze: true },
    globalDefaults: { ...groupEvents.data.globalDefaults, autoAnalyze: false },
  };
  act(() =>
    root.render(
      h(ConversationSettingsDialog, {
        kind: 'group',
        conv: '10001',
        title: '测试群',
        onClose: vi.fn(),
      }),
    ),
  );
  expect(host.textContent).toContain('仅本群自动整理');
  expect(host.textContent).not.toContain('此项在切回自动模式后生效');
});

describe('会话设置默认页面', () => {
  it.each(['c2c', 'group', 'dataline'] as const)('%s 打开可用的默认设置', (kind) => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    cleanups.push(() => {
      act(() => root.unmount());
      host.remove();
    });
    act(() =>
      root.render(
        h(ConversationSettingsDialog, { kind, conv: '123', title: '测试', onClose: vi.fn() }),
      ),
    );
    expect(host.querySelector('.weq-cvs-nav-item.is-on')?.textContent).toBe(
      kind === 'dataline' ? '防撤回' : '会话偏好',
    );
    expect(host.querySelector('[data-testid="qq-controls"]') !== null).toBe(kind !== 'dataline');
    const management = [...host.querySelectorAll<HTMLButtonElement>('.weq-cvs-nav-item')].find(
      (button) => button.textContent === '群管理',
    );
    expect(Boolean(management)).toBe(kind === 'group');
    if (management) {
      act(() => management.click());
      expect(host.querySelector('.weq-cvs-nav-item.is-on')?.textContent).toBe('群管理');
      expect(host.querySelector('[data-testid="qq-controls"]')?.getAttribute('data-section')).toBe(
        'group-management',
      );
      const preferences = [...host.querySelectorAll<HTMLButtonElement>('.weq-cvs-nav-item')].find(
        (button) => button.textContent === '会话偏好',
      )!;
      act(() => preferences.click());
      expect(host.querySelector('[data-testid="qq-controls"]')?.getAttribute('data-section')).toBe(
        'conversation',
      );
    }
    const protect = [...host.querySelectorAll<HTMLButtonElement>('.weq-cvs-nav-item')].find(
      (button) => button.textContent === '防撤回',
    )!;
    act(() => protect.click());
    expect(host.querySelector('.weq-cvs-nav-item.is-on')?.textContent).toBe('防撤回');
  });
});
