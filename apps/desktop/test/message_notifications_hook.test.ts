import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  useNotificationPolicy,
  notificationEnabled,
  setNotificationAppLockedState,
} from '../src/renderer/src/lib/notificationPolicy';
import { useMessageNotifications } from '../src/renderer/src/hooks/useMessageNotifications';
import { useToast } from '../src/renderer/src/components/Toast.shared';
import { useWebNotices } from '../src/renderer/src/state/webNotices';
import { PRIVATE_MESSAGE_NOTICE } from '../src/shared/notification_copy';
import type { NewMessagesWire } from '../src/main/ipc/routers/account';
import {
  normalizeNotificationEvents,
  type NotificationScope,
  type ScopedNotificationEvent,
} from '@weq/service/notification-settings';

const originalVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState');

const f = vi.hoisted(() => ({
  web: false,
  values: { messageNotifications: false, applicationBadge: true, privacyMode: false },
  locked: false,
  scopes: {} as Partial<Record<ScopedNotificationEvent, NotificationScope>>,
  receive: undefined as undefined | ((batch: NewMessagesWire) => void),
  dismissSystem: undefined as undefined | ((notice: { key: string }) => void),
  notify: vi.fn(
    async (_input: {
      conv: string;
      reasons: string[];
      title?: string;
      body?: string;
      dismissKey?: string;
    }) => true,
  ),
  browserNotify: vi.fn(() => true),
  dismissBrowserByKey: vi.fn(() => 0),
  dismissReadBrowser: vi.fn(() => 0),
  dismissMailBrowser: vi.fn(() => 0),
  dismissPrivateBrowser: vi.fn(() => 0),
  dismissConfigured: vi.fn(async () => 0),
  suppressInput: vi.fn(async () => undefined),
  badge: vi.fn(async () => true),
  unsubscribe: vi.fn(),
}));

function setMessageNotifications(enabled: boolean) {
  f.values.messageNotifications = enabled;
  const events = useNotificationPolicy.getState().events;
  act(() =>
    useNotificationPolicy
      .getState()
      .setEvents(
        Object.fromEntries(
          Object.keys(events).map((event) => [event, { banner: false, system: enabled }]),
        ) as typeof events,
      ),
  );
}
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  setMessageNotifications(false);
});
vi.mock('../src/renderer/src/lib/browserNotifications', () => ({
  WEB_NOTICE_OPEN: 'weq:notice-open',
  browserNoticeChannel: () => ({ show: f.browserNotify, close() {} }),
  dismissBrowserNotificationByKey: f.dismissBrowserByKey,
  dismissReadBrowserNotifications: f.dismissReadBrowser,
  dismissMailBrowserNotifications: f.dismissMailBrowser,
  dismissPrivateBrowserNotifications: f.dismissPrivateBrowser,
}));
vi.mock('../src/renderer/src/lib/target', () => ({
  get IS_WEB() {
    return f.web;
  },
}));
vi.mock('../src/renderer/src/lib/target.shared', () => ({
  get IS_WEB() {
    return f.web;
  },
}));
vi.mock('../src/renderer/src/state/lock', () => ({
  useAppLock: (select: (state: { locked: boolean }) => unknown) => select(f),
}));
vi.mock('../src/renderer/src/lib/clientPreferences', () => ({
  PREFERENCES_CHANGED: 'weq:test-preferences-changed',
  useClientPreferences: () => 0,
  preferenceValue: (key: keyof typeof f.values) => f.values[key],
  usePreferenceValue: (key: keyof typeof f.values) => f.values[key],
  accountBinding: () => ({ expectedAccountUin: '10001', expectedAccountConfigId: 'fixture' }),
  currentAccountScope: () => '["10001","fixture"]',
  accountNotificationsReady: () => true,
  subscribeAccountRecords: () => () => {},
  isAccountStateReady: () => true,
  sharedAccountRecords: () => f.scopes,
}));
vi.mock('../src/renderer/src/trpc/client', () => ({
  client: {
    account: {
      onNewMessages: {
        subscribe: (_: unknown, callbacks: { onData(batch: NewMessagesWire): void }) => {
          f.receive = callbacks.onData;
          return { unsubscribe: f.unsubscribe };
        },
      },
      messageNotifications: {
        notify: { mutate: f.notify },
        badge: { mutate: f.badge },
        dismissRead: { mutate: async () => 0 },
        consume: { mutate: async () => null },
        onClick: { subscribe: () => ({ unsubscribe() {} }) },
        onDismissed: {
          subscribe: (_: unknown, callbacks: { onData(notice: { key: string }): void }) => {
            f.dismissSystem = callbacks.onData;
            return { unsubscribe() {} };
          },
        },
      },
      inputStatus: {
        suppress: { mutate: f.suppressInput },
      },
    },
    bootstrap: {
      dismissConfiguredNotification: { mutate: f.dismissConfigured },
      dismissPrivateNotifications: { mutate: async () => 0 },
    },
  },
}));
afterEach(() => {
  f.web = false;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  if (originalVisibility) Object.defineProperty(document, 'visibilityState', originalVisibility);
  else Reflect.deleteProperty(document, 'visibilityState');
  setMessageNotifications(false);
  f.values.applicationBadge = true;
  f.values.privacyMode = false;
  f.locked = false;
  f.scopes = {};
  f.receive = undefined;
  f.dismissSystem = undefined;
  f.notify.mockClear();
  f.browserNotify.mockClear();
  f.dismissBrowserByKey.mockClear();
  f.dismissReadBrowser.mockClear();
  f.dismissMailBrowser.mockClear();
  f.dismissPrivateBrowser.mockClear();
  f.dismissConfigured.mockClear();
  f.suppressInput.mockClear();
  f.badge.mockClear();
  f.unsubscribe.mockClear();
  useToast.setState({ toasts: [], leaving: [], seq: 0 });
});
it('Web 角标复用平台计数，退出账号工作区时清除', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  f.web = true;
  const setAppBadge = vi.fn(async () => undefined),
    clearAppBadge = vi.fn(async () => undefined);
  vi.stubGlobal('navigator', { setAppBadge, clearAppBadge });
  const root = createRoot(document.createElement('div'));
  try {
    await act(async () => root.render(createElement(Probe)));
    expect(setAppBadge).toHaveBeenLastCalledWith(7);
    expect(f.badge).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
  }
  expect(clearAppBadge).toHaveBeenCalledOnce();
});
type Options = Parameters<typeof useMessageNotifications>[0];
const conversations = [
  { id: 'peer', type: 'direct', otherUser: { displayName: '测试联系人' } },
  { id: '10003', type: 'group', group: { name: '测试群' } },
] as unknown as Options['conversations'];
let notifyInput: ReturnType<typeof useMessageNotifications>['notifyInput'];
let notifyReaction: ReturnType<typeof useMessageNotifications>['notifyReaction'];
function Probe(props: Partial<Options>) {
  const handlers = useMessageNotifications({
    selfUin: '10001',
    selfUid: 'self',
    conversations,
    preferences: {},
    badgeCount: 7,
    ...props,
  });
  notifyInput = handlers.notifyInput;
  notifyReaction = handlers.notifyReaction;
  return null;
}
it.each([
  { banner: true, system: true, focused: true, visible: true, expected: 'banner' },
  { banner: true, system: true, focused: false, visible: true, expected: 'system' },
  { banner: true, system: true, focused: false, visible: false, expected: 'system' },
  { banner: false, system: true, focused: true, visible: true, expected: 'system' },
  { banner: true, system: false, focused: false, visible: false, expected: 'banner' },
])(
  '私聊渠道 $banner/$system 聚焦=$focused 可见=$visible → $expected',
  async ({ banner, system, focused, visible, expected }) => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(focused);
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: visible ? 'visible' : 'hidden',
    });
    useNotificationPolicy
      .getState()
      .setEvents({ ...useNotificationPolicy.getState().events, directMessage: { banner, system } });
    const root = createRoot(document.createElement('div'));
    try {
      await act(async () =>
        root.render(createElement(Probe, { foregroundConversation: focused ? 'other' : 'peer' })),
      );
      await act(async () => f.receive?.(batch('99')));
      expect(useToast.getState().toasts).toHaveLength(expected === 'banner' ? 1 : 0);
      expect(f.notify).toHaveBeenCalledTimes(expected === 'system' ? 1 : 0);
    } finally {
      await act(async () => root.unmount());
    }
  },
);

it('邮件、撤回、关键词、联系人和助手回复按焦点择一，锁定时走系统，任务不受影响', () => {
  const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  const events = { ...useNotificationPolicy.getState().events };
  const messages = ['mail', 'recall', 'keyword', 'contact', 'assistantReply'] as const;
  for (const event of [...messages, 'taskFailure'] as const)
    events[event] = { banner: true, system: true };
  useNotificationPolicy.getState().setEvents(events);
  const assertChannels = (foreground: boolean) => {
    for (const event of messages) {
      expect(notificationEnabled(event, 'banner')).toBe(foreground);
      expect(notificationEnabled(event, 'system')).toBe(!foreground);
    }
    expect(notificationEnabled('taskFailure', 'banner')).toBe(true);
    expect(notificationEnabled('taskFailure', 'system')).toBe(true);
  };
  assertChannels(true);
  focus.mockReturnValue(false);
  assertChannels(false);
  focus.mockReturnValue(true);
  try {
    setNotificationAppLockedState(true);
    assertChannels(false);
  } finally {
    setNotificationAppLockedState(false);
  }
});

it('同一窗口切换焦点只影响后续消息，聚焦当前会话时静默', async () => {
  const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  useNotificationPolicy.getState().setEvents({
    ...useNotificationPolicy.getState().events,
    directMessage: { banner: true, system: true },
  });
  const root = createRoot(document.createElement('div'));
  try {
    await act(async () => root.render(createElement(Probe, { foregroundConversation: 'other' })));
    await act(async () => f.receive?.(batch('301')));
    expect(useToast.getState().toasts).toHaveLength(1);
    expect(f.notify).not.toHaveBeenCalled();
    focus.mockReturnValue(false);
    window.dispatchEvent(new Event('blur'));
    await act(async () => f.receive?.(batch('302')));
    expect(f.notify).toHaveBeenCalledOnce();
    expect(f.notify).toHaveBeenCalledWith(
      expect.objectContaining({ seq: '302', title: '测试联系人' }),
    );
    focus.mockReturnValue(true);
    window.dispatchEvent(new Event('focus'));
    await act(async () => root.render(createElement(Probe, { foregroundConversation: 'peer' })));
    await act(async () => f.receive?.(batch('303')));
    expect(f.notify).toHaveBeenCalledOnce();
    expect(useToast.getState().toasts).toMatchObject([
      { title: '测试联系人', messageReadTarget: { seq: '301' } },
    ]);
  } finally {
    await act(async () => root.unmount());
  }
});

it.each([false, true])(
  '输入提醒走统一双渠道与范围，前台会话静默，免打扰默认仍提醒，保留隐私（Web=%s）',
  async (web) => {
    f.web = web;
    vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    useNotificationPolicy.getState().setEvents({
      ...normalizeNotificationEvents(undefined),
      inputStatus: { banner: true, system: true },
    });
    const root = createRoot(document.createElement('div'));
    const notify = web ? f.browserNotify : f.notify;
    try {
      await act(async () => root.render(createElement(Probe)));
      notifyInput('peer', 12000);
      if (web) {
        expect(notify).toHaveBeenCalledWith(
          expect.objectContaining({
            body: '测试联系人正在输入中',
            target: { kind: 'c2c', conv: 'peer', seq: '' },
          }),
          expect.objectContaining({
            key: 'input:fixture:peer',
            containsPrivateContent: true,
          }),
        );
      } else {
        expect(notify).toHaveBeenCalledWith(
          expect.objectContaining({
            body: '测试联系人正在输入中',
            conv: 'peer',
            inputStatus: true,
            reasons: ['inputStatus'],
            dismissKey: 'input:fixture:peer',
            seq: '',
          }),
        );
      }
      expect(
        useToast.getState().toasts.filter((toast) => toast.event === 'inputStatus'),
      ).toHaveLength(web ? 1 : 0);
      f.locked = true;
      await act(async () => root.render(createElement(Probe)));
      notifyInput('peer', 18000);
      // 稳定 key 原地替换横幅，不堆叠多条
      expect(
        useToast.getState().toasts.filter((toast) => toast.event === 'inputStatus'),
      ).toHaveLength(web ? 1 : 0);
      if (web) {
        expect(notify).toHaveBeenLastCalledWith(
          expect.objectContaining({ title: 'WeQ', body: '收到新提醒' }),
          expect.objectContaining({ key: 'input:fixture:peer', containsPrivateContent: false }),
        );
      } else {
        expect(notify).toHaveBeenLastCalledWith(
          expect.objectContaining({ title: 'WeQ', body: '收到新提醒' }),
        );
      }
      f.locked = false;
      vi.spyOn(document, 'hasFocus').mockReturnValue(true);
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      await act(async () => root.render(createElement(Probe, { foregroundConversation: 'peer' })));
      // 切入并聚焦该私聊后自动收起已有输入状态横幅与系统通知
      expect(useToast.getState().leaving.length).toBe(web ? 1 : 0);
      expect(f.dismissBrowserByKey).toHaveBeenCalledWith('input:fixture:peer');
      notifyInput('peer', 24000);
      expect(notify).toHaveBeenCalledTimes(2);
      await act(async () =>
        root.render(
          createElement(Probe, {
            foregroundConversation: 'other',
            preferences: { peer: { pinned: false, muted: true, blocked: false } },
          }),
        ),
      );
      notifyInput('peer', 30000);
      expect(notify).toHaveBeenCalledTimes(web ? 3 : 2);
      expect(useToast.getState().toasts.at(-1)?.event).toBe('inputStatus');
    } finally {
      await act(async () => root.unmount());
    }
  },
);
it.each([false, true])(
  '戳一戳通知支持双渠道与范围，不受免打扰影响，前台会话静默（Web=%s）',
  async (web) => {
    f.web = web;
    vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    useNotificationPolicy.getState().setEvents({
      ...normalizeNotificationEvents(undefined),
      directMessage: { banner: false, system: false },
      groupMessage: { banner: false, system: false },
      poke: { banner: true, system: true },
    });
    const root = createRoot(document.createElement('div'));
    const notify = web ? f.browserNotify : f.notify;
    const pokeElements = [
      {
        type: 'grayTipPoke',
        data: {
          detailedId: 1061,
          grayTipXmlContent:
            '<gtip><qq uin="peer" nm="测试联系人" /><nor txt="拍了拍" /><qq uin="self" /></gtip>',
        },
      },
    ];
    try {
      await act(async () =>
        root.render(
          createElement(Probe, {
            preferences: { peer: { pinned: false, muted: true, blocked: false } },
          }),
        ),
      );
      await act(async () => {
        f.receive?.(
          batch('792', {
            msgId: '9001',
            msgSeq: '792',
            senderUid: 'self',
            senderUin: '10001',
            elements: pokeElements,
          }),
        );
      });
      const expectedPokeKey = '["interaction","10001","fixture"]:["c2c","peer","9001","poke"]';
      if (web) {
        expect(notify).toHaveBeenCalledWith(
          expect.objectContaining({
            title: '戳一戳：测试联系人',
            body: '测试联系人戳了戳你',
            target: { kind: 'c2c', conv: 'peer', seq: '792', msgId: '9001' },
          }),
          expect.objectContaining({
            key: expectedPokeKey,
            messageReadTarget: undefined,
            containsPrivateContent: true,
          }),
        );
      } else {
        expect(notify).toHaveBeenCalledWith(
          expect.objectContaining({
            title: '戳一戳：测试联系人',
            body: '测试联系人戳了戳你',
            conv: 'peer',
            reasons: ['poke'],
            seq: '792',
            dismissKey: expectedPokeKey,
          }),
        );
        expect(notify.mock.calls[0]?.[0]).not.toHaveProperty('readSeq');
      }
      const pokeToast = useToast.getState().toasts.find((toast) => toast.event === 'poke');
      if (web) expect(pokeToast).toMatchObject({ key: expectedPokeKey });
      else expect(pokeToast).toBeUndefined();
      expect(pokeToast?.messageReadTarget).toBeUndefined();
      useToast
        .getState()
        .dismissReadMessages({ expectedAccountUin: '10001', expectedAccountConfigId: 'fixture' }, [
          { chatType: 1, uid: 'peer', readSeq: '792' },
        ]);
      expect(useToast.getState().leaving).not.toContain(pokeToast?.id);
      vi.spyOn(document, 'hasFocus').mockReturnValue(true);
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      await act(async () => root.render(createElement(Probe, { foregroundConversation: 'peer' })));
      await act(async () => {
        f.receive?.(
          batch('0', {
            msgId: '9002',
            msgSeq: '0',
            senderUid: 'peer',
            senderUin: '10002',
            elements: pokeElements,
          }),
        );
      });
      expect(notify).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
    }
  },
);
it('同一批两次戳一戳累计为 2 次', async () => {
  useNotificationPolicy.getState().setEvents({
    ...normalizeNotificationEvents(undefined),
    directMessage: { banner: false, system: false },
    poke: { banner: true, system: false },
  });
  const pokeElements = [
    {
      type: 'grayTipPoke',
      data: {
        detailedId: 1061,
        grayTipXmlContent:
          '<gtip><qq uin="peer" nm="测试联系人" /><nor txt="拍了拍" /><qq uin="self" /></gtip>',
      },
    },
  ];
  const root = createRoot(document.createElement('div'));
  try {
    await act(async () => root.render(createElement(Probe)));
    await act(async () => {
      f.receive?.({
        ...batch('792', { msgId: '9001', msgSeq: '792', elements: pokeElements }),
        messages: [
          batch('792', { msgId: '9001', msgSeq: '792', elements: pokeElements }).messages[0]!,
          {
            ...batch('793', { msgId: '9002', msgSeq: '793', elements: pokeElements }).messages[0]!,
          },
        ],
      });
    });
    expect(useToast.getState().toasts.at(-1)).toMatchObject({
      event: 'poke',
      title: '戳一戳：测试联系人（2 次）',
      summary: '测试联系人戳了戳你',
    });
  } finally {
    await act(async () => root.unmount());
  }
});

it.each([false, true])('群聊连续戳一戳跨批次合并为一条并累计次数（Web=%s）', async (web) => {
  f.web = web;
  vi.spyOn(document, 'hasFocus').mockReturnValue(false);
  useNotificationPolicy.getState().setEvents({
    ...normalizeNotificationEvents(undefined),
    groupMessage: { banner: false, system: false },
    poke: { banner: true, system: true },
  });
  const resolveGroupSenderName = vi.fn(async () => '本地群名片');
  const groupPoke = (seq: string, msgId: string) =>
    batch(seq, {
      kind: 'group',
      conv: '10003',
      msgId,
      msgSeq: seq,
      senderUid: 'actor',
      senderUin: '10002',
      elements: [
        {
          type: 'grayTipPoke',
          data: {
            detailedId: 1061,
            grayTipXmlContent:
              '<gtip><qq uin="10002" nm="星风酱" /><nor txt="戳了戳" /><qq uin="10001" /></gtip>',
          },
        },
      ],
    });
  const pokeKey = (msgId: string) =>
    `${JSON.stringify(['interaction', '10001', 'fixture'])}:${JSON.stringify([
      'group',
      '10003',
      msgId,
      'poke',
    ])}`;
  const root = createRoot(document.createElement('div'));
  try {
    await act(async () => root.render(createElement(Probe, { resolveGroupSenderName })));
    await act(async () => f.receive?.(groupPoke('800', '9001')));
    if (web) {
      expect(f.browserNotify).toHaveBeenLastCalledWith(
        expect.objectContaining({
          title: '戳一戳：测试群',
          body: '本地群名片戳了戳你',
          target: { kind: 'group', conv: '10003', seq: '800', msgId: '9001' },
        }),
        expect.objectContaining({
          key: pokeKey('9001'),
          messageReadTarget: undefined,
          skipClaim: true,
        }),
      );
    } else {
      expect(f.notify).toHaveBeenLastCalledWith(
        expect.objectContaining({
          title: '戳一戳：测试群',
          body: '本地群名片戳了戳你',
          kind: 'group',
          conv: '10003',
          seq: '800',
          dismissKey: pokeKey('9001'),
          reasons: ['poke'],
        }),
      );
    }
    await act(async () => f.receive?.(groupPoke('801', '9002')));
    if (web) {
      expect(f.browserNotify).toHaveBeenLastCalledWith(
        expect.objectContaining({ title: '戳一戳：测试群（2 次）' }),
        expect.objectContaining({ key: pokeKey('9002') }),
      );
      expect(f.dismissBrowserByKey).toHaveBeenCalledWith(pokeKey('9001'));
    } else {
      expect(f.notify).toHaveBeenLastCalledWith(
        expect.objectContaining({
          title: '戳一戳：测试群（2 次）',
          body: '本地群名片戳了戳你',
          dismissKey: pokeKey('9002'),
        }),
      );
      expect(f.dismissConfigured).toHaveBeenCalledWith({ key: pokeKey('9001') });
    }
    const state = useToast.getState();
    const activePokes = state.toasts.filter(
      (toast) => toast.event === 'poke' && !state.leaving.includes(toast.id),
    );
    expect(activePokes).toHaveLength(web ? 1 : 0);
    if (web)
      expect(activePokes[0]).toMatchObject({
        key: pokeKey('9002'),
        title: '戳一戳：测试群（2 次）',
        summary: '本地群名片戳了戳你',
      });
    expect(resolveGroupSenderName).toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
  }
});

it('同批戳一戳与消息分开提醒，普通消息不会因戳一戳而漏掉', async () => {
  useNotificationPolicy.getState().setEvents({
    ...normalizeNotificationEvents(undefined),
    directMessage: { banner: true, system: false },
    poke: { banner: true, system: false },
  });
  const poke = batch('500', {
    msgId: '9001',
    msgSeq: '500',
    elements: [
      {
        type: 'grayTipPoke',
        data: {
          detailedId: 1061,
          grayTipXmlContent:
            '<gtip><qq uin="peer" nm="测试联系人" /><nor txt="拍了拍" /><qq uin="self" /></gtip>',
        },
      },
    ],
  });
  const message = batch('501');
  const root = createRoot(document.createElement('div'));
  try {
    await act(async () => root.render(createElement(Probe)));
    await act(async () => {
      f.receive?.({ ...poke, messages: [...poke.messages, ...message.messages] });
    });
    expect(useToast.getState().toasts.map((toast) => toast.event)).toEqual([
      'poke',
      'directMessage',
    ]);
    expect(useToast.getState().toasts.at(-1)).toMatchObject({
      title: '测试联系人',
      summary: '消息正文',
    });
  } finally {
    await act(async () => root.unmount());
  }
});
const batch = (id = '1', patch = {}) =>
  ({
    accountUin: '10001',
    configId: 'fixture',
    observedAt: Date.now(),
    messages: [
      {
        kind: 'c2c',
        conv: 'peer',
        msgId: id,
        msgSeq: id,
        senderUid: 'peer',
        senderUin: '10002',
        sendTime: String(Math.floor(Date.now() / 1000)),
        elements: [{ type: 'text', data: { textContent: '消息正文' } }],
        ...patch,
      },
    ],
  }) as unknown as NewMessagesWire;
it.each([false, true])('会话摘要的预览和点击目标取最高优先级的代表消息（Web=%s）', async (web) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  f.web = web;
  setMessageNotifications(true);
  const resolveGroupSenderName = vi.fn(async () => '本地群名片');
  const root = createRoot(document.createElement('div'));
  try {
    await act(async () => root.render(createElement(Probe, { resolveGroupSenderName })));
    const first = batch('20', {
      kind: 'group',
      conv: '10003',
      senderUid: 'first',
      elements: [{ type: 'text', data: { textContent: '第一条正文' } }],
    });
    const last = batch('21', {
      kind: 'group',
      conv: '10003',
      senderUid: 'last',
      elements: [{ type: 'text', data: { textContent: '最后一条正文' } }],
    });
    await act(async () =>
      f.receive?.({ ...first, messages: [...last.messages, ...first.messages] }),
    );
    expect(resolveGroupSenderName).toHaveBeenCalledOnce();
    expect(resolveGroupSenderName).toHaveBeenCalledWith(last.messages[0]);
    const expectedMeta = expect.objectContaining({
      containsPrivateContent: true,
      messageReadTarget: { chatType: 2, uid: '10003', seq: '21' },
    });
    if (web) {
      expect(f.browserNotify).toHaveBeenLastCalledWith(
        expect.objectContaining({
          title: '测试群（共 2 条新消息）',
          body: '本地群名片：最后一条正文',
          target: { seq: '21', msgId: '21', kind: 'group', conv: '10003' },
        }),
        expectedMeta,
      );
    } else {
      expect(f.notify).toHaveBeenLastCalledWith(
        expect.objectContaining({
          title: '测试群（共 2 条新消息）',
          body: '本地群名片：最后一条正文',
          seq: '21',
          readSeq: '21',
          anchorId: '21',
        }),
      );
    }
    await act(async () => f.receive?.(batch('22')));
    if (web) {
      expect(f.browserNotify).toHaveBeenLastCalledWith(
        expect.objectContaining({ title: '测试联系人', body: '消息正文' }),
        expect.objectContaining({
          containsPrivateContent: true,
          messageReadTarget: { chatType: 1, uid: 'peer', seq: '22' },
        }),
      );
    } else {
      expect(f.notify).toHaveBeenLastCalledWith(
        expect.objectContaining({ title: '测试联系人', body: '消息正文' }),
      );
    }
  } finally {
    await act(async () => root.unmount());
  }
});
it('群发送者资料缺失时回退 QQ 号，不显示内部 UID 或占位符', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  setMessageNotifications(true);
  const root = createRoot(document.createElement('div'));
  try {
    await act(async () => root.render(createElement(Probe)));
    await act(async () => f.receive?.(batch('23', { kind: 'group', conv: '10003' })));
    expect(f.notify).toHaveBeenLastCalledWith(expect.objectContaining({ body: '10002：消息正文' }));
  } finally {
    await act(async () => root.unmount());
  }
});

it('空壳和纯灰条不产生普通消息通知', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  setMessageNotifications(true);
  const root = createRoot(document.createElement('div'));
  try {
    await act(async () => root.render(createElement(Probe)));
    for (const [id, patch] of [
      ['empty-c2c', { elements: [] }],
      ['empty-group', { kind: 'group', conv: '10003', elements: [] }],
      ['poke-c2c', { elements: [{ type: 'grayTipPoke', data: { grayTipXmlContent: '<gtip/>' } }] }],
      [
        'poke-group',
        {
          kind: 'group',
          conv: '10003',
          elements: [{ type: 'grayTipPoke', data: { grayTipXmlContent: '<gtip/>' } }],
        },
      ],
    ] as const) {
      await act(async () => f.receive?.(batch(id, patch)));
    }
    expect(f.notify).not.toHaveBeenCalled();
    expect(f.browserNotify).not.toHaveBeenCalled();

    await act(async () => f.receive?.(batch('90')));
    expect(f.notify).toHaveBeenCalledOnce();
    expect(f.notify).toHaveBeenLastCalledWith(expect.objectContaining({ body: '消息正文' }));
  } finally {
    await act(async () => root.unmount());
  }
});

it('乱序批次与缺失序号按最大序号定位，不纳入无效序号', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  setMessageNotifications(true);
  const root = createRoot(document.createElement('div'));
  try {
    await act(async () => root.render(createElement(Probe)));
    const invalid = batch('missing-sequence', { msgSeq: '0' });
    const latest = batch('51');
    const first = batch('50');
    await act(async () =>
      f.receive?.({
        ...first,
        messages: [...invalid.messages, ...latest.messages, ...first.messages],
      }),
    );
    expect(f.notify).toHaveBeenLastCalledWith(
      expect.objectContaining({ conv: 'peer', seq: '51', readSeq: '51' }),
    );
  } finally {
    await act(async () => root.unmount());
  }
});

it('合并横幅只在同账号、同数据源和同会话确认最后一条已读后收起', async () => {
  const events = useNotificationPolicy.getState().events;
  act(() =>
    useNotificationPolicy.getState().setEvents({
      ...events,
      directMessage: { banner: true, system: false },
    }),
  );
  const root = createRoot(document.createElement('div'));
  try {
    await act(async () => root.render(createElement(Probe)));
    const latest = batch('9007199254740993');
    const first = batch('9007199254740992');
    const store = useToast.getState();
    store.push({ title: '不相关的提醒', system: false });
    await act(async () =>
      f.receive?.({ ...latest, messages: [...latest.messages, ...first.messages] }),
    );
    const id = useToast.getState().toasts.at(-1)!.id;
    expect(useToast.getState().toasts).toHaveLength(2);
    const binding = { expectedAccountUin: '10001', expectedAccountConfigId: 'fixture' };
    const row = { chatType: 1, uid: 'peer', readSeq: latest.messages[0]!.msgSeq };
    store.dismissReadMessages({ ...binding, expectedAccountConfigId: 'backup' }, [row]);
    store.dismissReadMessages(binding, [{ ...row, chatType: 2 }]);
    store.dismissReadMessages(binding, [{ ...row, readError: true }]);
    store.dismissReadMessages(binding, [{ ...row, readSeq: first.messages[0]!.msgSeq }]);
    expect(useToast.getState().leaving).toEqual([]);
    store.dismissReadMessages(binding, [row]);
    expect(useToast.getState().leaving).toEqual([id]);
  } finally {
    await act(async () => root.unmount());
  }
});

it('群友回复查看后只扣掉回复，普通消息仍保留到本轮全部读完', async () => {
  act(() =>
    useNotificationPolicy.getState().setEvents({
      ...useNotificationPolicy.getState().events,
      groupMessage: { banner: true, system: false },
      replyMe: { banner: true, system: false },
    }),
  );
  const root = createRoot(document.createElement('div'));
  const store = useToast.getState();
  const binding = { expectedAccountUin: '10001', expectedAccountConfigId: 'fixture' };
  const group = { kind: 'group', conv: '10003' } as const;
  const reply = (seq: string) =>
    batch(seq, { ...group, elements: [{ type: 'reply', data: { origSenderUid: 'self' } }] });
  try {
    await act(async () => root.render(createElement(Probe)));
    const first = reply('160');
    const last = reply('162');
    const ordinary = batch('163', group);
    await act(async () =>
      f.receive?.({
        ...last,
        messages: [...first.messages, ...last.messages, ...ordinary.messages],
      }),
    );
    const banner = useToast.getState().toasts.at(-1)!;
    expect(banner.event).toBe('replyMe');
    expect(banner.title).toBe('回复你：测试群（共 3 条新消息）');
    const row = { chatType: 2, uid: group.conv, readSeq: '159', viewedReplySeqs: ['162'] };
    store.dismissReadMessages(binding, [row]);
    store.dismissReadMessages({ ...binding, expectedAccountConfigId: 'backup' }, [
      { ...row, viewedReplySeqs: ['160', '162'] },
    ]);
    expect(useToast.getState().leaving).toEqual([]);
    store.dismissReadMessages(binding, [{ ...row, viewedReplySeqs: ['160', '162'] }]);
    await act(async () => undefined);
    // 回复都已查看，但只剩普通消息时横幅继续保留，并降回普通提醒的标题。
    expect(useToast.getState().leaving).toEqual([]);
    expect(useToast.getState().toasts.at(-1)).toMatchObject({
      id: banner.id,
      event: 'groupMessage',
      title: '测试群',
    });

    store.dismissReadMessages(binding, [{ chatType: 2, uid: group.conv, readSeq: '163' }]);
    expect(useToast.getState().leaving).toEqual([banner.id]);
  } finally {
    await act(async () => root.unmount());
  }
});

it('后来的普通消息不覆盖另一渠道的 @你预览和位置', async () => {
  const events = useNotificationPolicy.getState().events;
  const next = Object.fromEntries(
    Object.keys(events).map((event) => [event, { banner: false, system: false }]),
  ) as typeof events;
  next.groupMessage = { banner: true, system: false };
  next.mentionMe.system = true;
  act(() => useNotificationPolicy.getState().setEvents(next));
  const root = createRoot(document.createElement('div'));
  const opened = vi.fn();
  window.addEventListener('weq:notice-open', opened);
  try {
    const groups = conversations.map((conversation) =>
      conversation.id === '10003'
        ? {
            ...conversation,
            highlights: [{ kind: 'atMe' as const, rawKind: 0, senderUid: 'peer', msgSeq: '61' }],
          }
        : conversation,
    );
    await act(async () => root.render(createElement(Probe, { conversations: groups })));
    const ordinary = batch('60', { kind: 'group', conv: '10003' });
    const mention = batch('61', {
      kind: 'group',
      conv: '10003',
      elements: [
        { type: 'at', data: { atTargetUid: 'self', textContent: '@测试账号' } },
        { type: 'text', data: { textContent: ' 请确认报名' } },
      ],
    });
    const last = batch('62', { kind: 'group', conv: '10003' });
    await act(async () =>
      f.receive?.({
        ...mention,
        messages: [...ordinary.messages, ...mention.messages, ...last.messages],
      }),
    );
    expect(f.notify).toHaveBeenLastCalledWith(
      expect.objectContaining({
        conv: '10003',
        seq: '61',
        anchorId: '61',
        title: '@你：测试群',
        body: '10002：请确认报名',
      }),
    );
    expect(useToast.getState().toasts.at(-1)).toMatchObject({
      title: '测试群（共 3 条新消息）',
      summary: '10002：消息正文',
    });
    act(() => useToast.getState().toasts.at(-1)!.action!.run());
    expect(opened).toHaveBeenCalledWith(
      expect.objectContaining({
        detail: expect.objectContaining({
          target: { kind: 'group', conv: '10003', seq: '62', msgId: '62' },
        }),
      }),
    );
  } finally {
    window.removeEventListener('weq:notice-open', opened);
    await act(async () => root.unmount());
  }
});

for (const focused of [true, false])
  it.each([
    {
      seq: '170',
      event: 'mentionAll',
      origSenderUid: 'peer',
      mention: { atTargetUid: 'all', textContent: '@全体成员' },
      title: '@全体成员：测试群',
      body: '来自 测试成员',
    },
    {
      seq: '171',
      event: 'mentionMe',
      origSenderUid: 'other',
      mention: { atTargetUid: 'self', textContent: '@测试账号' },
      title: '@你：测试群',
      body: '来自 测试成员',
    },
    {
      seq: '172',
      event: 'replyMe',
      origSenderUid: 'self',
      title: '回复你：测试群',
      body: '测试成员回复了你',
    },
    {
      seq: '173',
      event: 'groupMessage',
      origSenderUid: 'other',
      title: '测试群',
      body: '测试成员引用了一条消息',
    },
  ])(`只有引用和可选 @ 时按 $event 显示（聚焦=${focused}）`, async (scenario) => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(focused);
    const both = { banner: true, system: true };
    act(() =>
      useNotificationPolicy.getState().setEvents({
        ...useNotificationPolicy.getState().events,
        groupMessage: both,
        mentionAll: both,
        mentionMe: both,
        replyMe: both,
      }),
    );
    const root = createRoot(document.createElement('div'));
    try {
      await act(async () =>
        root.render(createElement(Probe, { resolveGroupSenderName: () => '测试成员' })),
      );
      const { seq, event, origSenderUid, mention, title, body } = scenario;
      await act(async () =>
        f.receive?.(
          batch(seq, {
            kind: 'group',
            conv: '10003',
            elements: [
              {
                type: 'reply',
                data: {
                  origSenderUid,
                  origElements: [{ type: 'text', data: { textContent: '被引用的原文' } }],
                },
              },
              ...(mention ? [{ type: 'at', data: mention }] : []),
              { type: 'text', data: { textContent: ' ' } },
            ],
          }),
        ),
      );
      if (focused) {
        expect(useToast.getState().toasts).toMatchObject([{ event, title, summary: body }]);
        expect(f.notify).not.toHaveBeenCalled();
        return;
      }
      expect(useToast.getState().toasts).toHaveLength(0);
      expect(f.notify).toHaveBeenCalledOnce();
      expect(f.notify).toHaveBeenCalledWith(
        expect.objectContaining({ reasons: [event], seq, title, body }),
      );
    } finally {
      await act(async () => root.unmount());
    }
  });

it('群关键词只在所选群的已开启渠道接管普通通知', async () => {
  const events = useNotificationPolicy.getState().events;
  act(() =>
    useNotificationPolicy.getState().setEvents({
      ...events,
      groupMessage: { banner: true, system: true },
      keyword: { banner: false, system: true },
    }),
  );
  const root = createRoot(document.createElement('div'));
  try {
    await act(async () => root.render(createElement(Probe)));
    await act(async () =>
      f.receive?.(batch('85', { kind: 'group', conv: '10003', groupKeyword: true })),
    );
    expect(f.notify).not.toHaveBeenCalled();
    expect(useToast.getState().toasts.at(-1)).toMatchObject({ event: 'groupMessage' });
    vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    f.scopes.keyword = { mode: 'selected', targets: ['group:10004'] };
    await act(async () =>
      f.receive?.(batch('86', { kind: 'group', conv: '10003', groupKeyword: true })),
    );
    expect(f.notify).toHaveBeenCalledOnce();
    expect(f.notify).toHaveBeenCalledWith(
      expect.objectContaining({ conv: '10003', reasons: ['groupMessage'] }),
    );
  } finally {
    await act(async () => root.unmount());
  }
});

it.each([
  { scope: undefined, expected: ['10003', '10004', '10005'] },
  { scope: { mode: 'nonGroupAssistant', targets: [] }, expected: ['10003', '10005'] },
  { scope: { mode: 'nonMuted', targets: [] }, expected: ['10005'] },
  { scope: { mode: 'selected', targets: ['group:10004'] }, expected: ['10004'] },
] satisfies { scope: NotificationScope | undefined; expected: string[] }[])(
  '按 $scope 筛选回复，免打扰会话的普通消息保持静默',
  async ({ scope, expected }) => {
    f.scopes.replyMe = scope;
    const events = useNotificationPolicy.getState().events;
    act(() =>
      useNotificationPolicy.getState().setEvents({
        ...events,
        groupMessage: { banner: false, system: true },
        replyMe: { banner: false, system: true },
      }),
    );
    const root = createRoot(document.createElement('div'));
    const group = conversations.find((row) => row.type === 'group')!;
    try {
      await act(async () =>
        root.render(
          createElement(Probe, {
            conversations: [...conversations, { ...group, id: '10004' }, { ...group, id: '10005' }],
            preferences: { '10003': { pinned: false, muted: true, blocked: false } },
            groupAssistantIds: new Set(['10004']),
          }),
        ),
      );
      await act(async () => {
        f.receive?.(batch('70', { kind: 'group', conv: '10003' }));
        f.receive?.(batch('71', { kind: 'group', conv: '10004' }));
        expect(f.notify).not.toHaveBeenCalled();
        // 模拟引用消息先于 QQ 未读标记到达。
        for (const conv of ['10003', '10004', '10005']) {
          f.receive?.(
            batch('72', {
              kind: 'group',
              conv,
              elements: [{ type: 'reply', data: { origSenderUid: 'self' } }],
            }),
          );
        }
      });
      const replies = f.notify.mock.calls
        .map(([input]) => input)
        .filter((input) => input.reasons.includes('replyMe'));
      expect(replies.map((input) => input.conv)).toEqual(expected);
    } finally {
      await act(async () => root.unmount());
    }
  },
);
it.each([true, false])('私聊引用和 QQ 回复标记都只走普通私聊通知（聚焦=%s）', async (focused) => {
  vi.spyOn(document, 'hasFocus').mockReturnValue(focused);
  const events = useNotificationPolicy.getState().events;
  act(() =>
    useNotificationPolicy.getState().setEvents({
      ...events,
      directMessage: { banner: true, system: true },
      replyMe: { banner: true, system: true },
    }),
  );
  const root = createRoot(document.createElement('div'));
  try {
    await act(async () =>
      root.render(
        createElement(Probe, {
          conversations: [
            {
              ...conversations[0]!,
              highlights: [{ kind: 'replyMe', rawKind: 1002, senderUid: 'peer', msgSeq: '91' }],
            },
          ],
        }),
      ),
    );
    await act(async () => {
      f.receive?.(batch('90', { elements: [{ type: 'reply', data: { origSenderUid: 'self' } }] }));
      f.receive?.(batch('91'));
    });
    if (!focused) expect(f.notify.mock.calls.length).toBeGreaterThan(0);
    if (!focused)
      expect(f.notify.mock.calls.every(([input]) => input.reasons.join() === 'directMessage')).toBe(
        true,
      );
    if (focused)
      expect(useToast.getState().toasts.map(({ event }) => event)).toEqual(['directMessage']);
    if (focused)
      expect(useToast.getState().toasts.at(-1)).toMatchObject({
        title: '测试联系人（共 2 条新消息）',
      });
    if (focused) expect(f.notify).not.toHaveBeenCalled();
    else expect(useToast.getState().toasts).toHaveLength(0);
  } finally {
    await act(async () => root.unmount());
  }
});
it('特别关心默认提醒免打扰会话，仍遵循显式设置的范围', async () => {
  vi.spyOn(document, 'hasFocus').mockReturnValue(false);
  const events = useNotificationPolicy.getState().events;
  act(() =>
    useNotificationPolicy.getState().setEvents({
      ...events,
      specialCare: { banner: true, system: true },
    }),
  );
  const root = createRoot(document.createElement('div'));
  try {
    await act(async () =>
      root.render(
        createElement(Probe, {
          conversations: [
            {
              ...conversations[0]!,
              highlights: ['92', '93', '94'].map((msgSeq) => ({
                kind: 'specialCare' as const,
                rawKind: 1006,
                senderUid: 'peer',
                msgSeq,
              })),
            },
          ],
          preferences: { peer: { pinned: false, muted: true, blocked: false } },
        }),
      ),
    );
    await act(async () => f.receive?.(batch('92')));
    expect(f.notify).toHaveBeenCalledOnce();
    expect(f.notify).toHaveBeenLastCalledWith(
      expect.objectContaining({ conv: 'peer', reasons: ['specialCare'] }),
    );
    expect(useToast.getState().toasts).toHaveLength(0);
    f.scopes.specialCare = { mode: 'nonMuted', targets: [] };
    await act(async () => f.receive?.(batch('93')));
    expect(f.notify).toHaveBeenCalledOnce();
    f.scopes.specialCare = { mode: 'selected', targets: ['c2c:peer'] };
    await act(async () => f.receive?.(batch('94')));
    expect(f.notify).toHaveBeenCalledTimes(2);
    expect(f.notify).toHaveBeenLastCalledWith(
      expect.objectContaining({ conv: 'peer', reasons: ['specialCare'] }),
    );
  } finally {
    await act(async () => root.unmount());
  }
});
it('发送者解析期间锁定后不泄露群名、发送者或正文', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  setMessageNotifications(true);
  let finish!: (name: string) => void;
  const resolveGroupSenderName = vi.fn(() => new Promise<string>((resolve) => (finish = resolve)));
  const root = createRoot(document.createElement('div'));
  try {
    await act(async () => root.render(createElement(Probe, { resolveGroupSenderName })));
    await act(async () => f.receive?.(batch('25', { kind: 'group', conv: '10003' })));
    f.locked = true;
    await act(async () => root.render(createElement(Probe, { resolveGroupSenderName })));
    await act(async () => finish('群名片'));
    expect(f.notify).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: 'WeQ', body: '收到新消息', private: true }),
    );
  } finally {
    await act(async () => root.unmount());
  }
});
it('发送者解析失败仍显示消息，长名称和正文不超过原生通知限制', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  setMessageNotifications(true);
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const resolveGroupSenderName = vi.fn(async (): Promise<string> => {
    throw new Error('本地资料不可读');
  });
  const root = createRoot(document.createElement('div'));
  try {
    await act(async () => root.render(createElement(Probe, { resolveGroupSenderName })));
    await act(async () => f.receive?.(batch('26', { kind: 'group', conv: '10003' })));
    expect(f.notify).toHaveBeenLastCalledWith(expect.objectContaining({ body: '10002：消息正文' }));
    expect(warning).toHaveBeenCalledOnce();
    resolveGroupSenderName.mockImplementation(async () => '名'.repeat(1000));
    await act(async () =>
      f.receive?.(
        batch('27', {
          kind: 'group',
          conv: '10003',
          elements: [{ type: 'text', data: { textContent: '文'.repeat(3000) } }],
        }),
      ),
    );
    expect(f.notify).toHaveBeenLastCalledWith(
      expect.objectContaining({
        body: expect.stringMatching(/^名+…：文+…$/u),
      }),
    );
  } finally {
    await act(async () => root.unmount());
  }
});
it.each(['unmount', 'reading', 'disabled', 'muted', 'groupAssistant'])(
  '发送者查询未完成时 %s，不再弹出旧通知',
  async (state) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.spyOn(Document.prototype, 'hasFocus').mockReturnValue(true);
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    setMessageNotifications(true);
    if (state === 'muted' || state === 'groupAssistant') {
      Object.assign(f.scopes, { 'member:10003:u_member': 'focus' });
      f.scopes.groupMemberFocus = {
        mode: state === 'muted' ? 'nonMuted' : 'nonGroupAssistant',
        targets: [],
      };
    }
    let finish!: (name: string) => void;
    const resolveGroupSenderName = () => new Promise<string>((resolve) => (finish = resolve));
    const root = createRoot(document.createElement('div'));
    await act(async () => root.render(createElement(Probe, { resolveGroupSenderName })));
    await act(async () =>
      f.receive?.(batch('28', { kind: 'group', conv: '10003', senderUid: 'u_member' })),
    );
    try {
      if (state === 'unmount') await act(async () => root.unmount());
      else {
        if (state === 'disabled') setMessageNotifications(false);
        await act(async () =>
          root.render(
            createElement(Probe, {
              resolveGroupSenderName,
              foregroundConversation: state === 'reading' ? '10003' : undefined,
              preferences: { '10003': { pinned: false, muted: state === 'muted', blocked: false } },
              groupAssistantIds: state === 'groupAssistant' ? new Set(['10003']) : undefined,
            }),
          ),
        );
      }
      await act(async () => finish('旧账号群名片'));
      expect(f.notify).not.toHaveBeenCalled();
    } finally {
      if (state !== 'unmount') await act(async () => root.unmount());
    }
  },
);
it('消息渠道全部关闭时不订阅，角标使用现成计数，开关互不影响', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const root = createRoot(document.createElement('div'));
  try {
    await act(async () => root.render(createElement(Probe)));
    expect(f.receive).toBeUndefined();
    expect(f.badge).toHaveBeenLastCalledWith(expect.objectContaining({ count: 7 }));
    f.values.applicationBadge = false;
    await act(async () => root.render(createElement(Probe, { badgeCount: 10 })));
    expect(f.badge).toHaveBeenLastCalledWith(expect.objectContaining({ count: 0 }));
    expect(f.notify).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
  }
});
it('去重、历史、免打扰、群助手、前台阅读与隐私状态共同约束通知', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(Document.prototype, 'hasFocus').mockReturnValue(true);
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  setMessageNotifications(true);
  const root = createRoot(document.createElement('div'));
  try {
    await act(async () => root.render(createElement(Probe)));
    await act(async () => {
      f.receive?.(batch());
      f.receive?.(batch());
      f.receive?.(batch('2', { sendTime: '1' }));
    });
    expect(f.notify).toHaveBeenCalledTimes(1);
    await act(async () => root.render(createElement(Probe, { foregroundConversation: 'peer' })));
    await act(async () => f.receive?.(batch('3')));
    expect(f.notify).toHaveBeenCalledTimes(1);
    await act(async () =>
      root.render(
        createElement(Probe, {
          preferences: { peer: { pinned: false, muted: true, blocked: false } },
          groupAssistantIds: new Set(['10003']),
        }),
      ),
    );
    await act(async () => {
      f.receive?.(batch('4'));
      f.receive?.(batch('5', { kind: 'group', conv: '10003' }));
    });
    expect(f.notify).toHaveBeenCalledTimes(1);
    f.values.privacyMode = true;
    await act(async () => root.render(createElement(Probe)));
    await act(async () => f.receive?.(batch('6')));
    expect(f.notify).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: 'WeQ', body: '收到新消息', private: true }),
    );
  } finally {
    await act(async () => root.unmount());
  }
  expect(f.unsubscribe).toHaveBeenCalledOnce();
});

it.each([false, true])('普通代理提醒可先发，入库补齐时仍只通知一次（Web=%s）', async (web) => {
  f.web = web;
  const events = useNotificationPolicy.getState().events;
  act(() =>
    useNotificationPolicy.getState().setEvents({
      ...events,
      directMessage: { banner: false, system: true },
      specialCare: { banner: false, system: false },
    }),
  );
  const root = createRoot(document.createElement('div'));
  const identity = 'proxy:42:7:peer';
  try {
    await act(async () => root.render(createElement(Probe)));
    await act(async () =>
      f.receive?.(
        batch('7', {
          live: true,
          msgSeq: '42',
          noticeIdentity: identity,
        }),
      ),
    );
    const notify = web ? f.browserNotify : f.notify;
    expect(notify).toHaveBeenCalledOnce();
    if (web) {
      expect(notify).toHaveBeenCalledWith(
        expect.objectContaining({
          target: { kind: 'c2c', conv: 'peer', seq: '42', msgId: identity },
        }),
        expect.objectContaining({
          containsPrivateContent: true,
          messageReadTarget: { chatType: 1, uid: 'peer', seq: '42' },
        }),
      );
    } else {
      expect(notify).toHaveBeenCalledWith(
        expect.objectContaining({
          seq: '42',
          anchorId: identity,
          dismissKey: '["message-digest","system","fixture","c2c","peer"]',
        }),
      );
    }
    await act(async () =>
      f.receive?.(
        batch('123456', {
          msgSeq: '42',
          noticeIdentity: identity,
        }),
      ),
    );
    expect(notify).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
  }
});

it('代理正文到达时等待未确认的特别关心，落库后保留重点提醒', async () => {
  const events = useNotificationPolicy.getState().events;
  act(() =>
    useNotificationPolicy.getState().setEvents({
      ...events,
      directMessage: { banner: false, system: true },
      specialCare: { banner: false, system: true },
    }),
  );
  const root = createRoot(document.createElement('div'));
  const identity = 'proxy:43:8:peer';
  try {
    await act(async () => root.render(createElement(Probe)));
    await act(async () =>
      f.receive?.(
        batch('8', {
          live: true,
          msgSeq: '43',
          noticeIdentity: identity,
        }),
      ),
    );
    expect(f.notify).not.toHaveBeenCalled();
    const priority = conversations.map((item) =>
      item.id === 'peer'
        ? {
            ...item,
            highlights: [
              { kind: 'specialCare' as const, rawKind: 1006, senderUid: 'peer', msgSeq: '43' },
            ],
          }
        : item,
    );
    await act(async () => root.render(createElement(Probe, { conversations: priority })));
    await act(async () =>
      f.receive?.(
        batch('123457', {
          msgSeq: '43',
          noticeIdentity: identity,
        }),
      ),
    );
    expect(f.notify).toHaveBeenCalledOnce();
    expect(f.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        title: '特别关心：测试联系人',
        reasons: ['specialCare'],
        anchorId: '123457',
      }),
    );
  } finally {
    await act(async () => root.unmount());
  }
});

it('群提醒词优先级不清楚时不抢发普通通知', async () => {
  const events = useNotificationPolicy.getState().events;
  act(() =>
    useNotificationPolicy.getState().setEvents({
      ...events,
      groupMessage: { banner: false, system: true },
      specialCare: { banner: false, system: false },
      keyword: { banner: false, system: true },
    }),
  );
  const root = createRoot(document.createElement('div'));
  try {
    await act(async () => root.render(createElement(Probe)));
    const group = { kind: 'group', conv: '10003', senderUid: 'peer', live: true };
    await act(async () =>
      f.receive?.(batch('50', { ...group, noticeIdentity: 'proxy:50:7:peer' })),
    );
    await act(async () =>
      f.receive?.(
        batch('51', {
          ...group,
          noticeIdentity: 'proxy:51:7:peer',
          keywordChecked: true,
          groupKeyword: true,
        }),
      ),
    );
    expect(f.notify).not.toHaveBeenCalled();
    await act(async () =>
      f.receive?.(
        batch('52', {
          ...group,
          noticeIdentity: 'proxy:52:7:peer',
          keywordChecked: true,
        }),
      ),
    );
    expect(f.notify).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
  }
});

it.each([true, false])(
  '表情回应仅在他人贴表情回应本人消息时触发统一横幅与系统通知，并携带目标 seq（聚焦=%s）',
  async (focused) => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(focused);
    useNotificationPolicy.getState().setEvents({
      ...normalizeNotificationEvents(undefined),
      reaction: { banner: true, system: true },
    });
    const root = createRoot(document.createElement('div'));
    try {
      await act(async () =>
        root.render(
          createElement(Probe, {
            resolveGroupSenderName: () => '群友甲',
          }),
        ),
      );
      // 取消回应 / 回应他人消息 / 本人操作均不触发
      await act(async () => {
        notifyReaction({
          id: 1,
          groupCode: '10003',
          targetSeq: '88',
          emojiCode: '128077',
          operatorUid: 'u_peer',
          added: false,
          eventTime: 1700000100,
          targetSenderUid: 'self',
          targetSenderUin: '10001',
          targetIsSelf: true,
        });
        notifyReaction({
          id: 2,
          groupCode: '10003',
          targetSeq: '89',
          emojiCode: '128077',
          operatorUid: 'u_peer',
          added: true,
          eventTime: 1700000101,
          targetSenderUid: 'u_other',
          targetSenderUin: '20002',
          targetIsSelf: false,
        });
        notifyReaction({
          id: 3,
          groupCode: '10003',
          targetSeq: '90',
          emojiCode: '128077',
          operatorUid: 'self',
          added: true,
          eventTime: 1700000102,
          targetSenderUid: 'self',
          targetSenderUin: '10001',
          targetIsSelf: true,
        });
      });
      expect(useToast.getState().toasts).toHaveLength(0);
      expect(f.notify).not.toHaveBeenCalled();

      await act(async () => {
        notifyReaction({
          id: 4,
          groupCode: '10003',
          targetSeq: '91',
          emojiCode: '128077',
          operatorUid: 'u_peer',
          added: true,
          eventTime: 1700000103,
          targetSenderUid: 'self',
          targetSenderUin: '10001',
          targetIsSelf: true,
        });
        await Promise.resolve();
      });
      if (focused)
        expect(useToast.getState().toasts).toEqual([
          expect.objectContaining({
            event: 'reaction',
            key: '["interaction","10001","fixture"]:["group","10003","4","reaction"]',
            title: '表情回应：测试群',
            summary: '群友甲 用 👍 回应了你的消息',
            detail: '群友甲 用 👍 回应了你的消息',
            action: expect.objectContaining({ label: '定位消息' }),
          }),
        ]);
      if (!focused)
        expect(f.notify).toHaveBeenCalledWith(
          expect.objectContaining({
            kind: 'group',
            conv: '10003',
            seq: '91',
            reasons: ['reaction'],
            dismissKey: '["interaction","10001","fixture"]:["group","10003","4","reaction"]',
            title: '表情回应：测试群',
            body: '群友甲 用 👍 回应了你的消息',
          }),
        );
      if (focused) expect(f.notify).not.toHaveBeenCalled();
      else expect(useToast.getState().toasts).toHaveLength(0);
    } finally {
      await act(async () => root.unmount());
    }
  },
);

it.each([true, false])(
  '同会话跨批次累计：单条原样、多条共 N 条，已读只扣减并在归零后收起（聚焦=%s）',
  async (focused) => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(focused);
    act(() =>
      useNotificationPolicy.getState().setEvents({
        ...useNotificationPolicy.getState().events,
        directMessage: { banner: true, system: true },
      }),
    );
    const root = createRoot(document.createElement('div'));
    const binding = { expectedAccountUin: '10001', expectedAccountConfigId: 'fixture' };
    try {
      await act(async () => root.render(createElement(Probe)));
      await act(async () => f.receive?.(batch('100')));
      if (!focused)
        expect(f.notify).toHaveBeenLastCalledWith(
          expect.objectContaining({ title: '测试联系人', body: '消息正文' }),
        );
      if (focused)
        expect(useToast.getState().toasts.at(-1)).toMatchObject({
          title: '测试联系人',
          summary: '消息正文',
        });
      const toastId = useToast.getState().toasts.at(-1)?.id;

      await act(async () =>
        f.receive?.(
          batch('101', { elements: [{ type: 'text', data: { textContent: '第二条' } }] }),
        ),
      );
      if (!focused)
        expect(f.notify).toHaveBeenLastCalledWith(
          expect.objectContaining({ title: '测试联系人（共 2 条新消息）', body: '第二条' }),
        );
      if (focused) expect(useToast.getState().toasts).toHaveLength(1);
      if (focused)
        expect(useToast.getState().toasts.at(-1)).toMatchObject({
          id: toastId,
          title: '测试联系人（共 2 条新消息）',
          summary: '第二条',
          messageReadTarget: expect.objectContaining({ seq: '101' }),
        });
      const callsAfterTwo = f.notify.mock.calls.length;
      await act(async () => f.receive?.(batch('101')));
      if (!focused) expect(f.notify.mock.calls.length).toBe(callsAfterTwo);

      useToast
        .getState()
        .dismissReadMessages(binding, [{ chatType: 1, uid: 'peer', readSeq: '100' }]);
      await act(async () => undefined);
      expect(useToast.getState().leaving).toEqual([]);
      if (!focused)
        expect(f.notify).toHaveBeenLastCalledWith(
          expect.objectContaining({ title: '测试联系人', body: '第二条', readSeq: '101' }),
        );
      if (focused)
        expect(useToast.getState().toasts.at(-1)).toMatchObject({
          id: toastId,
          title: '测试联系人',
          summary: '第二条',
        });

      useToast
        .getState()
        .dismissReadMessages(binding, [{ chatType: 1, uid: 'peer', readSeq: '101' }]);
      if (focused) expect(useToast.getState().leaving).toContain(toastId);
      await act(async () => undefined);

      await act(async () => f.receive?.(batch('102')));
      if (!focused)
        expect(f.notify).toHaveBeenLastCalledWith(
          expect.objectContaining({ title: '测试联系人', body: '消息正文' }),
        );
      if (focused) expect(useToast.getState().toasts.at(-1)).toMatchObject({ title: '测试联系人' });
      if (focused) expect(f.notify).not.toHaveBeenCalled();
      else expect(useToast.getState().toasts).toHaveLength(0);
    } finally {
      await act(async () => root.unmount());
    }
  },
);

it('手动关闭应用内横幅只结束横幅这一轮，下一条消息从单条重新开始', async () => {
  act(() =>
    useNotificationPolicy.getState().setEvents({
      ...useNotificationPolicy.getState().events,
      directMessage: { banner: true, system: false },
    }),
  );
  const root = createRoot(document.createElement('div'));
  try {
    await act(async () => root.render(createElement(Probe)));
    await act(async () => f.receive?.(batch('200')));
    await act(async () => f.receive?.(batch('201')));
    const toast = useToast.getState().toasts.at(-1)!;
    expect(toast.title).toBe('测试联系人（共 2 条新消息）');
    act(() => {
      useToast.getState().dismiss(toast.id, 'manual');
      useToast.getState().remove(toast.id);
    });
    await act(async () => f.receive?.(batch('202')));
    expect(useToast.getState().toasts.at(-1)).toMatchObject({ title: '测试联系人' });
  } finally {
    await act(async () => root.unmount());
  }
});

it('系统通知被手动关闭后结束本轮摘要，下一条消息重新从单条开始', async () => {
  act(() =>
    useNotificationPolicy.getState().setEvents({
      ...useNotificationPolicy.getState().events,
      directMessage: { banner: false, system: true },
    }),
  );
  const root = createRoot(document.createElement('div'));
  try {
    await act(async () => root.render(createElement(Probe)));
    await act(async () => f.receive?.(batch('300')));
    await act(async () => f.receive?.(batch('301')));
    expect(f.notify).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: '测试联系人（共 2 条新消息）' }),
    );
    const dismissKey = f.notify.mock.calls.at(-1)![0].dismissKey;
    expect(dismissKey).toBeTruthy();
    act(() => f.dismissSystem?.({ key: dismissKey! }));
    await act(async () => f.receive?.(batch('302')));
    expect(f.notify).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: '测试联系人', body: '消息正文' }),
    );
  } finally {
    await act(async () => root.unmount());
  }
});

it.each([false, true])(
  '群特别关注可突破免打扰，按群与范围隔离；实时和落库只发一次（Web=%s）',
  async (web) => {
    f.web = web;
    const root = createRoot(document.createElement('div'));
    const member = { kind: 'group', conv: '10003', senderUid: 'u_member' };
    const notify = web ? f.browserNotify : f.notify;
    useNotificationPolicy.getState().setEvents({
      ...useNotificationPolicy.getState().events,
      groupMemberFocus: { banner: false, system: true },
    });
    Object.assign(f.scopes, { 'member:10003:u_member': 'focus' });
    try {
      await act(async () =>
        root.render(
          createElement(Probe, {
            conversations: [...conversations, { ...conversations[1]!, id: '10004' }],
            preferences: { '10003': { pinned: false, muted: true, blocked: false } },
          }),
        ),
      );
      await act(async () => f.receive?.(batch('1', { ...member, conv: '10004' })));
      await act(async () => f.receive?.(batch('2', { ...member, senderUid: 'u_other' })));
      f.scopes.groupMemberFocus = { mode: 'nonMuted', targets: [] };
      await act(async () => f.receive?.(batch('3', member)));
      expect(notify).not.toHaveBeenCalled();
      f.scopes.groupMemberFocus = { mode: 'selected', targets: ['group:10003'] };
      const identity = { ...member, noticeIdentity: 'proxy:4:11:u_member', msgSeq: '4' };
      await act(async () => f.receive?.(batch('4', { ...identity, live: true })));
      await act(async () => f.receive?.(batch('400', identity)));
      expect(notify).toHaveBeenCalledOnce();
      expect(notify.mock.calls[0]?.[0]).toMatchObject({ title: '群成员特别关注：测试群' });
    } finally {
      await act(async () => root.unmount());
    }
  },
);

it('Web 隐私模式下群特别关注的横幅和系统通知都不含正文，也不经通用横幅重复发送', async () => {
  f.web = true;
  f.values.privacyMode = true;
  const duplicate = vi.fn();
  vi.stubGlobal(
    'Notification',
    class {
      static permission = 'granted';
      constructor(title: string, options: NotificationOptions) {
        duplicate(title, options);
      }
    },
  );
  const enabled = useWebNotices.getState().enabled;
  useWebNotices.setState({ enabled: true });
  useNotificationPolicy.getState().setEvents({
    ...useNotificationPolicy.getState().events,
    groupMemberFocus: { banner: true, system: true },
  });
  Object.assign(f.scopes, { 'member:10003:u_member': 'focus' });
  const root = createRoot(document.createElement('div'));
  try {
    const resolveGroupSenderName = vi.fn(() => '林同学');
    await act(async () => root.render(createElement(Probe, { resolveGroupSenderName })));
    await act(async () =>
      f.receive?.(batch('310', { kind: 'group', conv: '10003', senderUid: 'u_member' })),
    );
    expect(f.browserNotify).toHaveBeenCalledOnce();
    expect(f.browserNotify).toHaveBeenCalledWith(
      expect.objectContaining(PRIVATE_MESSAGE_NOTICE),
      expect.objectContaining({ containsPrivateContent: false }),
    );
    const toasts = useToast.getState().toasts;
    expect(toasts).toMatchObject([
      {
        event: 'groupMemberFocus',
        title: PRIVATE_MESSAGE_NOTICE.title,
        summary: PRIVATE_MESSAGE_NOTICE.body,
      },
    ]);
    expect(JSON.stringify([f.browserNotify.mock.calls, toasts])).not.toMatch(
      /消息正文|林同学|测试群/,
    );
    expect(resolveGroupSenderName).not.toHaveBeenCalled();
    expect(duplicate).not.toHaveBeenCalled();
    expect(f.notify).not.toHaveBeenCalled();
  } finally {
    useWebNotices.setState({ enabled });
    await act(async () => root.unmount());
  }
});

it('群特别关注、好友特别关心、@我和普通提醒只产生一份摘要，标题沿用 @我', async () => {
  setMessageNotifications(true);
  Object.assign(f.scopes, { 'member:10003:u_member': 'focus' });
  const root = createRoot(document.createElement('div'));
  try {
    await act(async () =>
      root.render(
        createElement(Probe, {
          conversations: [
            {
              ...conversations[1]!,
              highlights: [
                { kind: 'specialCare', rawKind: 1006, senderUid: 'u_member', msgSeq: '11' },
              ],
            },
          ],
        }),
      ),
    );
    const input = batch('11', {
      kind: 'group',
      conv: '10003',
      senderUid: 'u_member',
      elements: [
        { type: 'at', data: { atTargetUid: 'self' } },
        { type: 'text', data: { textContent: '你好' } },
      ],
    });
    await act(async () => f.receive?.(input));
    await act(async () => f.receive?.(input));
    expect(f.notify).toHaveBeenCalledOnce();
    expect(f.notify.mock.calls[0]?.[0]).toMatchObject({
      title: '@你：测试群',
      reasons: ['mentionMe'],
    });
  } finally {
    await act(async () => root.unmount());
  }
});

it('屏蔽只静默本群普通提醒，未知标记保留消息，@我与恢复默认后的消息照常进入摘要', async () => {
  setMessageNotifications(true);
  const root = createRoot(document.createElement('div'));
  const member = { kind: 'group', conv: '10003', senderUid: 'u_member' };
  Object.assign(f.scopes, { 'member:10003:u_member': 'shield', 'member:10003:u_other': 2 });
  try {
    const group = {
      ...conversations[1]!,
      highlights: [{ kind: 'atMe' as const, rawKind: 0, senderUid: 'u_member', msgSeq: '53' }],
    };
    await act(async () => root.render(createElement(Probe, { conversations: [group] })));
    await act(async () => f.receive?.(batch('51', member)));
    expect(f.notify).not.toHaveBeenCalled();
    await act(async () => f.receive?.(batch('52', { ...member, senderUid: 'u_other' })));
    expect(f.notify).toHaveBeenCalledOnce();
    expect(f.notify.mock.calls[0]?.[0]).toMatchObject({
      title: '测试群',
      reasons: ['groupMessage'],
    });
    // 实时正文尚无 @ 元素，但同一条的会话高亮已确认。落库后不重复通知。
    const mention = { ...member, msgSeq: '53', noticeIdentity: 'proxy:53:7:u_member' };
    await act(async () =>
      f.receive?.(batch('7', { ...mention, live: true, keywordChecked: true })),
    );
    expect(f.notify.mock.calls[1]?.[0]).toMatchObject({ title: '@你：测试群（共 2 条新消息）' });
    await act(async () =>
      f.receive?.(
        batch('53', { ...mention, elements: [{ type: 'at', data: { atTargetUid: 'self' } }] }),
      ),
    );
    expect(f.notify).toHaveBeenCalledTimes(2);
    // 空正文实时推送即使命中高亮也不提前写 seen，待落库带正文时补发提醒。
    const emptyLive = {
      ...member,
      msgSeq: '53',
      noticeIdentity: 'proxy:53:8:u_member',
    };
    await act(async () =>
      f.receive?.(batch('8', { ...emptyLive, live: true, keywordChecked: true, elements: [] })),
    );
    expect(f.notify).toHaveBeenCalledTimes(2);
    await act(async () =>
      f.receive?.(
        batch('55', {
          ...emptyLive,
          elements: [{ type: 'at', data: { atTargetUid: 'self' } }],
        }),
      ),
    );
    expect(f.notify).toHaveBeenCalledTimes(3);
    expect(f.notify.mock.calls[2]?.[0]).toMatchObject({ title: '@你：测试群（共 3 条新消息）' });
    f.scopes = {};
    await act(async () => f.receive?.(batch('54', member)));
    expect(f.notify.mock.calls[3]?.[0]).toMatchObject({ title: '@你：测试群（共 4 条新消息）' });
  } finally {
    await act(async () => root.unmount());
  }
});

it.each([false, true])(
  '会话水位失败时单条回复查看仍生效，不会误删普通消息或在恢复后重发（等待目录=%s）',
  async (waitForDirectory) => {
    act(() =>
      useNotificationPolicy.getState().setEvents({
        ...useNotificationPolicy.getState().events,
        groupMessage: { banner: true, system: false },
        replyMe: { banner: true, system: false },
      }),
    );
    const root = createRoot(document.createElement('div'));
    const binding = { expectedAccountUin: '10001', expectedAccountConfigId: 'fixture' };
    const group = { kind: 'group', conv: '10003' } as const;
    const reply = batch('160', {
      ...group,
      elements: [{ type: 'reply', data: { origSenderUid: 'self' } }],
    });
    const ordinary = batch('163', group);
    try {
      await act(async () =>
        root.render(createElement(Probe, { conversations: waitForDirectory ? [] : conversations })),
      );
      await act(async () =>
        f.receive?.({ ...ordinary, messages: [...reply.messages, ...ordinary.messages] }),
      );
      if (waitForDirectory) expect(useToast.getState().toasts).toHaveLength(0);
      else expect(useToast.getState().toasts.at(-1)?.event).toBe('replyMe');
      const row = {
        chatType: 2,
        uid: group.conv,
        readSeq: '999',
        readError: true,
        viewedReplySeqs: ['160', '163'],
      };
      useToast.getState().dismissReadMessages(binding, [row]);
      if (waitForDirectory) await act(async () => root.render(createElement(Probe, {})));
      await act(async () => f.receive?.(reply));
      expect(useToast.getState().leaving).toEqual([]);
      expect(useToast.getState().toasts.at(-1)).toMatchObject({
        event: 'groupMessage',
        title: '测试群',
      });
      useToast
        .getState()
        .dismissReadMessages(binding, [{ ...row, readError: false, readSeq: '163' }]);
      expect(useToast.getState().leaving).toHaveLength(1);
    } finally {
      await act(async () => root.unmount());
    }
  },
);
