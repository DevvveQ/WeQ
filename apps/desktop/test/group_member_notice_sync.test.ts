import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Storage } from 'happy-dom';
import { Fragment, act, createElement as h, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, it, expect, vi } from 'vitest';
import { ClientStateStore } from '@weq/service/client-state';
import {
  FRIENDLY_NOTIFICATION_EVENTS,
  normalizeNotificationEvents,
} from '@weq/service/notification-settings';
import type { ClientStateChange, ClientStateSnapshot } from '@weq/service/client-preferences';
import type { NewMessagesWire } from '../src/main/ipc/routers/account';
import { createMessageNotificationsRouter } from '../src/main/ipc/routers/message_notifications';
import { clientStateStore } from '../src/main/client_state_store';
import { ClientStateSync } from '../src/renderer/src/components/ClientStateSync';
import { MemberNoticeButton } from '../src/renderer/src/components/groupProfile/MemberNoticeButton';
import { installAccountBannerRouting } from '../src/renderer/src/lib/accountBanners';
import { WEB_NOTICE_OPEN } from '../src/renderer/src/lib/browserNotifications';
import { useToast } from '../src/renderer/src/components/Toast.shared';
import { useMessageNotifications } from '../src/renderer/src/hooks/useMessageNotifications';
import { useNotificationPolicy } from '../src/renderer/src/lib/notificationPolicy';
import {
  acceptAccountState,
  bindAccountState,
  sharedAccountRecords,
  patchAccountRecords,
  accountNotificationsReady,
} from '../src/renderer/src/lib/clientPreferences';

const first = { expectedAccountUin: '10001', expectedAccountConfigId: '10001_aabbccdd' };
const archive = { ...first, expectedAccountConfigId: '10001_11223344' };
const other = { expectedAccountUin: '10003', expectedAccountConfigId: '10003_11223344' };
const member = { uid: 'u_member', uin: '10002', card: '林同学' };
type Binding = typeof first;
const fixture = vi.hoisted(() => ({
  account: null as Binding | null,
  root: '',
  receive: new Set<(batch: NewMessagesWire) => void>(),
  snapshot: vi.fn<(binding: Binding) => Promise<ClientStateSnapshot>>(),
  patch: vi.fn(),
  notify: vi.fn(async (_payload: Record<string, unknown>) => true),
  present: vi.fn(() => true),
  privacyMode: false,
  dismiss: vi.fn(async () => true),
  resolve: vi.fn(async () => '林同学'),
}));
vi.mock('../src/main/context/app_context', () => ({
  requireBootstrap: () => ({ userConfig: { getSettings: () => ({ notificationEvents: events }) } }),
}));
vi.mock('../src/main/ipc/routers/client_state', () => ({
  globalClientState: () => ({ snapshot: () => ({ values: { privacyMode: fixture.privacyMode } }) }),
}));
vi.mock('@weq/service', () => ({
  logRequest: (_source: string, _path: string, _type: string, run: () => unknown) => run(),
  getHost: () => ({ showMessageNotification: fixture.present }),
}));
vi.mock('../src/renderer/src/state/view', () => ({
  useViewState: Object.assign(() => fixture.account?.expectedAccountUin, {
    getState: () => ({ view: 'main', openedUin: fixture.account?.expectedAccountUin }),
    subscribe: () => () => {},
  }),
}));
vi.mock('../src/renderer/src/components/Dialog', () => ({
  Modal: ({ children }: { children: ReactNode }) => h('div', null, children),
}));
vi.mock('../src/renderer/src/trpc/client', () => {
  const utils = {};
  const noop = () => ({ unsubscribe() {} });
  return {
    trpc: {
      useUtils: () => utils,
      bootstrap: { getSettings: { useQuery: () => ({}) } },
      account: {
        getAccountConfig: {
          useQuery: () => ({
            data: fixture.account
              ? {
                  uin: fixture.account.expectedAccountUin,
                  configId: fixture.account.expectedAccountConfigId,
                }
              : undefined,
          }),
        },
      },
    },
    client: {
      clientState: {
        snapshot: { query: async () => clientStateStore(fixture.root, 'global').snapshot() },
        seed: { mutate: async () => {} },
        changed: { subscribe: noop },
        accountSnapshot: { query: fixture.snapshot },
        accountPatch: { mutate: fixture.patch },
        accountChanged: {
          subscribe: (
            binding: Binding,
            callbacks: { onData: (change: ClientStateChange) => void },
          ) => ({
            unsubscribe: store(binding).subscribe(callbacks.onData),
          }),
        },
      },
      account: {
        getGroupMembersByUids: {
          query: async ({ groupCode }: { groupCode: string }) => [{ ...member, groupCode }],
        },
        onNewMessages: {
          subscribe: (_input: unknown, callbacks: { onData: (batch: NewMessagesWire) => void }) => {
            fixture.receive.add(callbacks.onData);
            return { unsubscribe: () => fixture.receive.delete(callbacks.onData) };
          },
        },
        messageNotifications: {
          badge: { mutate: async () => true },
          notify: { mutate: fixture.notify },
          dismissRead: { mutate: async () => 0 },
          onDismissed: { subscribe: noop },
          onClick: { subscribe: noop },
          consume: { mutate: async () => null },
        },
      },
      bootstrap: { dismissConfiguredNotification: { mutate: fixture.dismiss } },
    },
  };
});

const noticeKey = 'member:20001:u_member';
const store = (binding: Binding = first) =>
  clientStateStore(fixture.root, binding.expectedAccountConfigId);
const disk = (binding: Binding) =>
  new ClientStateStore(store(binding).path).snapshot().records.notifications ?? {};
const checkedStore = (binding: Binding) => {
  if (
    fixture.account?.expectedAccountUin !== binding.expectedAccountUin ||
    fixture.account.expectedAccountConfigId !== binding.expectedAccountConfigId
  )
    throw new Error('账号或数据源已切换');
  return store(binding);
};
const roots: Root[] = [];
let stopBannerRouting: (() => void) | undefined;
const defaults = normalizeNotificationEvents(undefined);
const events = normalizeNotificationEvents({
  groupMemberFocus: { banner: false, system: true },
  groupMessage: { banner: false, system: true },
  specialCare: { banner: false, system: false },
  keyword: { banner: false, system: false },
});
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('localStorage', new Storage());
  fixture.root = mkdtempSync(join(tmpdir(), 'weq-member-notice-sync-'));
  fixture.account = first;
  fixture.snapshot
    .mockReset()
    .mockImplementation(async (binding) => checkedStore(binding).snapshot());
  fixture.patch
    .mockReset()
    .mockImplementation(async (input) =>
      checkedStore(input).records(input.namespace, input.values, input.seed),
    );
  fixture.notify.mockReset().mockResolvedValue(true);
  fixture.present.mockClear();
  fixture.privacyMode = false;
  fixture.dismiss.mockClear();
  fixture.resolve.mockReset().mockResolvedValue('林同学');
  useNotificationPolicy.getState().setEvents(events);
  vi.spyOn(document, 'hasFocus').mockReturnValue(false);
});
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  bindAccountState(null);
  stopBannerRouting?.();
  stopBannerRouting = undefined;
  useToast.setState({ toasts: [], leaving: [], seq: 0, account: undefined });
  fixture.receive.clear();
  rmSync(fixture.root, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
async function editor() {
  const host = document.createElement('div');
  const root = createRoot(host);
  roots.push(root);
  const show = async (binding: Binding = first, group = '20001') => {
    fixture.account = binding;
    await act(async () =>
      root.render(
        h(Fragment, null, h(ClientStateSync), h(MemberNoticeButton, { groupCode: group, member })),
      ),
    );
  };
  const label = () => host.querySelector('button')?.textContent;
  const edit = async (mode: string) => {
    await act(async () => {
      if (!host.querySelector('[role="radio"]')) host.querySelector('button')!.click();
    });
    const radio = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="radio"]')).find(
      (button) => button.textContent === mode,
    );
    expect(radio?.disabled).toBe(false);
    await act(async () => radio!.click());
  };
  await show();
  return { host, show, label, edit };
}
function delaySnapshot() {
  const { promise, resolve } = Promise.withResolvers<ClientStateSnapshot>();
  fixture.snapshot.mockReturnValueOnce(promise);
  return (snapshot = store().snapshot()) => act(async () => resolve(snapshot));
}
// 只暂停下一次群名片读取，允许并行切换设置或切换账号。
async function delaySender(message: NewMessagesWire) {
  const { promise, resolve } = Promise.withResolvers<string>();
  fixture.resolve.mockReturnValueOnce(promise);
  await emit(message);
  return () => act(async () => resolve('林同学'));
}
async function updateFromOtherWindow(values: Record<string, unknown>) {
  await act(async () => {
    store().records('notifications', values);
  });
}
function expectNotices(...expected: Record<string, unknown>[]) {
  expect(fixture.notify.mock.calls.map(([payload]) => payload)).toMatchObject(expected);
}
type Options = Parameters<typeof useMessageNotifications>[0];
const conversations = ['20001', '20002'].map((id) => ({
  id,
  type: 'group',
  group: { name: '群' + id },
})) as Options['conversations'];
function Messages({ muted = false }: { muted?: boolean }) {
  useMessageNotifications({
    selfUin: first.expectedAccountUin,
    selfUid: 'u_self',
    conversations,
    badgeCount: 0,
    preferences: { '20001': { pinned: false, muted, blocked: false } },
    resolveGroupSenderName: fixture.resolve,
  });
  return null;
}
async function listen(muted = false) {
  const root = createRoot(document.createElement('div'));
  roots.push(root);
  await act(async () => root.render(h(Messages, { muted })));
}
const waitForShown = (count: number) =>
  vi.waitFor(() => expect(fixture.present).toHaveBeenCalledTimes(count));
function connectDesktopRouter() {
  const api = createMessageNotificationsRouter(() => {}).createCaller({});
  fixture.notify.mockImplementation((input) =>
    api.notify(input as Parameters<typeof api.notify>[0]),
  );
}
async function listenWithSettings({
  mode,
  muted = false,
}: {
  mode?: string;
  muted?: boolean;
} = {}) {
  const screen = await editor();
  if (mode) await screen.edit(mode);
  await listen(muted);
  return screen;
}
const batch = (id: string, patch: Record<string, unknown> = {}, binding: Binding = first) =>
  ({
    accountUin: binding.expectedAccountUin,
    configId: binding.expectedAccountConfigId,
    observedAt: Date.now(),
    messages: [
      {
        kind: 'group',
        conv: '20001',
        senderUid: member.uid,
        senderUin: member.uin,
        msgId: id,
        msgSeq: id,
        sendTime: String(Math.floor(Date.now() / 1000)),
        elements: [{ type: 'text', data: { textContent: '消息' + id } }],
        ...patch,
      },
    ],
  }) as unknown as NewMessagesWire;
async function emit(...batches: NewMessagesWire[]) {
  await act(async () => {
    for (const event of batches) for (const callback of fixture.receive) callback(event);
  });
}

it('配置原子落盘，资料卡与其他窗口之间按账号、数据源、群切换，重启仍能独立恢复', async () => {
  const screen = await editor();
  expect(screen.label()).toBe('默认');
  await screen.edit('特别关注');
  expect(disk(first)).toEqual({ [noticeKey]: 'focus' });
  await screen.show(first, '20002');
  expect(screen.label()).toBe('默认');
  await screen.edit('屏蔽');
  for (const target of [archive, other]) {
    await screen.show(target);
    expect(screen.label()).toBe('默认');
    await screen.edit('屏蔽');
    expect(disk(target)).toEqual({ [noticeKey]: 'shield' });
  }
  await screen.show(first);
  expect(screen.label()).toBe('特别关注');
  // 另一窗口经同一账号服务落盘。当前组件由 ClientStateSync 的真实订阅回读。
  await updateFromOtherWindow({ [noticeKey]: 'shield' });
  expect(screen.label()).toBe('屏蔽');
  await screen.edit('默认');
  expect(disk(first)).toEqual({ 'member:20002:u_member': 'shield' });
  expect(disk(archive)).toEqual({ [noticeKey]: 'shield' });
  expect(disk(other)).toEqual({ [noticeKey]: 'shield' });
});

it('第一次落盘会生成新世代，旧的空快照比保存回执晚到时不会回滚显示值', async () => {
  const screen = await editor();
  const old = store().snapshot();
  const finishRead = delaySnapshot();
  await act(async () => {
    store().records('tasks', { 'task:1': 'done' });
  });
  // 让原读取继续在途，新状态已由写入回执接纳。
  await screen.edit('屏蔽');
  expect(sharedAccountRecords('notifications')).toEqual({ [noticeKey]: 'shield' });
  const next = delaySnapshot();
  await finishRead(old);
  expect(sharedAccountRecords('notifications')).toEqual({ [noticeKey]: 'shield' });
  await next();
  expect(screen.label()).toBe('屏蔽');
  expect(sharedAccountRecords('notifications')).toEqual(disk(first));
});

it.each(['focus', 'shield'])('先挂载后绑定账号，读回 %s 后合并实时和入库消息', async (mode) => {
  const focus = mode === 'focus';
  await listen(focus);
  expect(fixture.receive.size).toBe(0);
  act(() => bindAccountState(first));
  expect(fixture.receive.size).toBe(1);
  const snapshot = store().records('notifications', { [noticeKey]: mode });
  const live = batch('1', { live: true, noticeIdentity: 'proxy:1:u_member' });
  const persisted = batch('1', { noticeIdentity: 'proxy:1:u_member' });
  await emit(live, persisted);
  expectNotices();
  await act(async () => {
    acceptAccountState(snapshot, first);
  });
  expect(fixture.notify).toHaveBeenCalledTimes(focus ? 1 : 0);
  await emit(live, persisted);
  if (!focus) {
    expectNotices();
    await emit(mention('3', true));
  }
  expectNotices({
    reasons: [focus ? 'groupMemberFocus' : 'mentionMe'],
    seq: focus ? '1' : '3',
  });
});

it.each([
  ['默认', true, true, '811'],
  ['默认', false, false, '812'],
  ['亲切', true, false, '813'],
  ['亲切', false, false, '814'],
] as const)(
  '%s预设下免打扰群的特别关注只提醒一次（前台 %s）',
  async (preset, focused, banner, id) => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(focused);
    useNotificationPolicy
      .getState()
      .setEvents(preset === '亲切' ? FRIENDLY_NOTIFICATION_EVENTS : defaults);
    await listenWithSettings({ mode: '特别关注', muted: true });
    await emit(batch(id), batch(id));
    await emit(batch(id));
    const toast = { event: 'groupMemberFocus', messageReadTarget: { binding: first, seq: id } };
    expect(activeBanners()).toMatchObject(banner ? [toast] : []);
    expectNotices(...(banner ? [] : [{ seq: id, reasons: ['groupMemberFocus'] }]));
  },
);

it('补全成员名期间移出特别关注的提醒范围，免打扰群不再补发', async () => {
  await listenWithSettings({ mode: '特别关注', muted: true });
  const finishName = await delaySender(batch('10'));
  expect(fixture.resolve).toHaveBeenCalledOnce();
  await updateFromOtherWindow({ groupMemberFocus: { mode: 'nonMuted', targets: [] } });
  await finishName();
  await emit(batch('11'));
  expectNotices();
});

it('切回原数据源后，先前窗口订阅残留的迟到回调与写入回执均不生效', async () => {
  const screen = await listenWithSettings();
  const stale = [...fixture.receive][0]!;
  const delayed = Promise.withResolvers<ClientStateSnapshot>();
  fixture.patch.mockReturnValueOnce(delayed.promise);
  let write!: Promise<void>;
  await act(async () => {
    write = patchAccountRecords('notifications', { [noticeKey]: 'shield' });
  });
  await screen.show(archive);
  await screen.show(first);
  await act(async () => stale(batch('12')));
  expectNotices();
  await act(async () => {
    delayed.resolve(store(archive).records('notifications', { [noticeKey]: 'shield' }));
    await write;
  });
  expect(sharedAccountRecords('notifications')).toEqual({});
});

it('已处理的关注消息不因后续普通消息再次触发，屏蔽切换后移除之前的优先级', async () => {
  const screen = await listenWithSettings({ mode: '特别关注' });
  const focused = { seq: '21', reasons: ['groupMemberFocus'] };
  await emit(batch('21'), batch('21'));
  expectNotices(focused);
  await screen.edit('屏蔽');
  await emit(batch('22', { senderUid: 'u_other' }));
  expectNotices(focused, { seq: '22', title: '群20001', reasons: ['groupMessage'] });
});

it('本地文件无法写入时保留旧选项，不向界面泄露路径，解除故障后可直接重试', async () => {
  const screen = await editor();
  mkdirSync(store().path, { recursive: true });
  await screen.edit('屏蔽');
  expect(screen.label()).toBe('默认');
  const error = screen.host.querySelector('[role="alert"]')!;
  expect(error.textContent).toContain('未保存');
  expect(error.textContent).not.toContain(fixture.root);
  expect(error.querySelector('button')?.textContent).toBe('重试');
  rmSync(store().path, { recursive: true });
  await act(async () => error.querySelector('button')!.click());
  expect(screen.label()).toBe('屏蔽');
  expect(disk(first)).toEqual({ [noticeKey]: 'shield' });
  expect(screen.host.querySelector('[role="alert"]')).toBeNull();
});

it('读取失败时暂停群提醒，重试后按另一窗口已落盘的屏蔽处理，不使用过期关注缓存', async () => {
  const screen = await listenWithSettings({ mode: '特别关注', muted: true });
  fixture.snapshot.mockRejectedValueOnce(new Error('读取失败'));
  await updateFromOtherWindow({ [noticeKey]: 'shield' });
  expect(accountNotificationsReady()).toBe(false);
  expect(screen.label()).toBe('读取失败，点击重试');
  expect(useToast.getState().toasts).toContainEqual(
    expect.objectContaining({
      title: '账号设置读取失败',
      summary: '群消息提醒已暂停，请检查连接后重试。',
    }),
  );
  await emit(batch('170'));
  expectNotices();
  await act(async () => screen.host.querySelector('button')!.click());
  expect(accountNotificationsReady()).toBe(true);
  expect(screen.label()).toBe('屏蔽');
  expectNotices();
});

it('切回同账号的旧备份时不按关注缓存提醒，读取完成后以文件内的屏蔽为准', async () => {
  const screen = await editor();
  await screen.edit('屏蔽');
  const backup = readFileSync(store().path);
  await screen.edit('特别关注');
  await screen.show(archive);
  writeFileSync(store().path, backup);
  const finishRead = delaySnapshot();
  await screen.show(first);
  expect(screen.label()).toBe('正在读取…');
  expect(screen.host.querySelector('button')?.disabled).toBe(true);
  expect(sharedAccountRecords('notifications')).toEqual({ [noticeKey]: 'focus' });
  await listen(true);
  await emit(batch('171'));
  expectNotices();
  await finishRead();
  expect(accountNotificationsReady()).toBe(true);
  expect(screen.label()).toBe('屏蔽');
  await emit(batch('450'));
  expectNotices();
});

it('群名片在途时改成屏蔽，独立命中的 @我 仍提醒一次', async () => {
  const screen = await listenWithSettings({ mode: '特别关注', muted: true });
  const message = mention('173', true);
  const finishName = await delaySender(message);
  expectNotices();
  await screen.edit('屏蔽');
  await finishName();
  await emit(message);
  expectNotices({
    reasons: ['mentionMe'],
    title: '@你：群20001',
  });
});

it('两个桌面窗口收到相同的关注消息只展示一次，同群新消息仍会更新系统摘要', async () => {
  connectDesktopRouter();
  await listenWithSettings({ mode: '特别关注', muted: true });
  await listen(true);
  expect(fixture.receive.size).toBe(2);
  await emit(batch('271'));
  await waitForShown(1);
  expect(fixture.notify).toHaveBeenCalledTimes(2);
  expect(fixture.notify.mock.calls[0]?.[0]?.messageId).toEqual(
    fixture.notify.mock.calls[1]?.[0]?.messageId,
  );
  await emit(batch('272'));
  await waitForShown(2);
  expect(fixture.notify).toHaveBeenCalledTimes(4);
});

it.each(['20001', '20002'])(
  '另一窗口屏蔽群 %s 时，在途名片和新消息等待读回后按群决定',
  async (group) => {
    await listenWithSettings();
    const finishName = await delaySender(batch('401'));
    const finishRead = delaySnapshot();
    await updateFromOtherWindow({ [`member:${group}:u_member`]: 'shield' });
    await finishName();
    expectNotices();
    if (group === '20001') await emit(batch('402'));
    expectNotices();
    await finishRead();
    if (group === '20002') {
      expectNotices({ seq: '401', title: '群20001', body: '林同学：消息401' });
      expect(fixture.resolve).toHaveBeenCalledOnce();
    } else {
      expectNotices();
      await emit(batch('403', { senderUid: 'u_other' }));
      expectNotices({ seq: '403', title: '群20001' });
    }
  },
);

it('窗口连续从关注改成屏蔽，在途的中间快照不能释放队列，独立 @我 仍可展示', async () => {
  const screen = await listenWithSettings({ muted: true });
  const finishRead = delaySnapshot();
  let middle!: ClientStateSnapshot;
  await act(async () => {
    middle = store().records('notifications', { [noticeKey]: 'focus' });
    store().records('notifications', { [noticeKey]: 'shield' });
  });
  await emit(batch('421'), mention('422', true));
  expectNotices();
  await finishRead(middle);
  expect(screen.label()).toBe('屏蔽');
  expectNotices({
    seq: '422',
    reasons: ['mentionMe'],
    title: '@你：群20001',
  });
});

it('读取等待期间已读、超过新消息时限的消息不在恢复后补发', async () => {
  bindAccountState(first);
  await listen(true);
  await emit(batch('431'));
  const now = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(now + 60_000);
  await emit(batch('432', { conv: '20002' }));
  await act(async () => {
    useToast.getState().dismissReadMessages(first, [{ chatType: 2, uid: '20002', readSeq: '432' }]);
  });
  await act(async () => {
    acceptAccountState(
      store().records('notifications', {
        [noticeKey]: 'focus',
        'member:20002:u_member': 'focus',
      }),
      first,
    );
  });
  expectNotices();
  await emit(batch('433'));
  expectNotices({ seq: '433' });
});

it('同账号切换数据源后，相同序号可以独立提醒，主进程再按当前隐私模式过滤内容', async () => {
  connectDesktopRouter();
  const screen = await listenWithSettings({ mode: '特别关注', muted: true });
  await emit(batch('451'));
  await waitForShown(1);
  await screen.show(archive);
  await screen.edit('特别关注');
  fixture.privacyMode = true;
  await emit(batch('452'), batch('451', {}, archive));
  await waitForShown(2);
  expect(fixture.notify).toHaveBeenCalledTimes(2);
  expect(fixture.present).toHaveBeenNthCalledWith(
    2,
    expect.objectContaining({
      configId: archive.expectedAccountConfigId,
      title: 'WeQ',
      body: '收到新消息',
    }),
    expect.any(Function),
    undefined,
    expect.objectContaining({ containsPrivateContent: false, account: archive }),
  );
  expect(JSON.stringify(fixture.present.mock.calls[1])).not.toMatch(/消息451|林同学|群20001/);
  await screen.show(other);
  expect(fixture.receive.size).toBe(0);
  await emit(batch('453', {}, other));
  expect(fixture.present).toHaveBeenCalledTimes(2);
});

const liveMention = (msgSeq: string, id: string) => ({
  elements: [{ type: 'at', data: { atTargetUid: 'u_self' } }],
  msgSeq,
  noticeIdentity: `proxy:${msgSeq}:${id}:u_member`,
});

it.each(['特别关注', '屏蔽'])(
  '默认重点渠道下%s成员明确 @我 可先于入库提醒，未知群提醒词仍等待',
  async (mode) => {
    useNotificationPolicy.getState().setEvents(defaults);
    await listenWithSettings({ mode, muted: true });
    const mention = liveMention('461', '8');
    await emit(batch('8', { ...mention, live: true, keywordChecked: true }));
    expectNotices({ seq: '461', reasons: ['mentionMe'] });
    await emit(batch('461', mention));
    expect(fixture.notify).toHaveBeenCalledOnce();
    const unknown = liveMention('462', '9');
    await emit(batch('9', { ...unknown, live: true }));
    expect(fixture.notify).toHaveBeenCalledOnce();
    await emit(batch('462', unknown));
    expect(fixture.notify).toHaveBeenCalledTimes(2);
    expect(fixture.notify.mock.calls[1]?.[0]).toMatchObject({ seq: '462', reasons: ['mentionMe'] });
  },
);

it('桌面前台横幅和系统提醒分属不同渠道时，@我 不会抢占待确认的特别关心', async () => {
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  useNotificationPolicy.getState().setEvents(
    normalizeNotificationEvents({
      mentionMe: { banner: true, system: true },
      specialCare: { banner: false, system: true },
      keyword: { banner: false, system: false },
    }),
  );
  await listenWithSettings({ mode: '屏蔽', muted: true });
  const mention = liveMention('463', '10');
  await emit(batch('10', { ...mention, live: true }));
  expectNotices();
  expect(useToast.getState().toasts).toHaveLength(0);
  await emit(batch('463', mention));
  expect(useToast.getState().toasts).toMatchObject([{ event: 'mentionMe', title: '@你：群20001' }]);
  expectNotices();
});

const mention = (id: string, sameMember = false) =>
  batch(id, {
    ...(sameMember ? {} : { senderUid: 'u_other', senderUin: '10009' }),
    elements: [
      { type: 'at', data: { atTargetUid: 'u_self' } },
      { type: 'text', data: { textContent: '独立提醒' + id } },
    ],
  });

async function showBanners() {
  stopBannerRouting = installAccountBannerRouting();
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  useNotificationPolicy.getState().setEvents(
    normalizeNotificationEvents({
      groupMemberFocus: { banner: true, system: false },
      groupMessage: { banner: true, system: false },
      mentionMe: { banner: true, system: false },
      specialCare: { banner: false, system: false },
      keyword: { banner: false, system: false },
    }),
  );
  return listenWithSettings();
}

function activeBanners() {
  const { toasts, leaving } = useToast.getState();
  return toasts.filter((toast) => !leaving.includes(toast.id));
}

it.each([true, false])(
  '屏蔽后原位保留独立 @我，计时、定位和已读水位正确（同一成员 %s）',
  async (sameMember) => {
    const screen = await showBanners();
    const seq = sameMember ? '502' : '500';
    if (sameMember) await emit(batch('501'), mention(seq, true));
    else await emit(mention(seq), batch('501'));
    const original = activeBanners()[0]!;
    expect(original.title).toBe('@你：群20001（共 2 条新消息）');
    if (!sameMember) expect(original.summary).toContain('消息501');
    const originalLookups = fixture.resolve.mock.calls.length;
    await screen.edit('屏蔽');
    expect(activeBanners()).toMatchObject([
      {
        id: original.id,
        occurredAt: original.occurredAt,
        timerRevision: original.timerRevision,
        ttl: original.ttl,
        event: 'mentionMe',
        title: '@你：群20001',
        summary: '林同学：独立提醒' + seq,
        messageReadTarget: { binding: first, seq },
      },
    ]);
    expect(activeBanners()[0]?.detail).not.toContain('消息501');
    expect(fixture.resolve).toHaveBeenCalledTimes(originalLookups);
    expectNotices();
    const open = vi.fn();
    window.addEventListener(WEB_NOTICE_OPEN, open);
    try {
      activeBanners()[0]!.action!.run();
      expect((open.mock.calls[0]![0] as CustomEvent).detail.target).toMatchObject({
        seq,
        msgId: seq,
      });
    } finally {
      window.removeEventListener(WEB_NOTICE_OPEN, open);
    }
    useToast.getState().dismissReadMessages(first, [{ chatType: 2, uid: '20001', readSeq: seq }]);
    expect(activeBanners()).toHaveLength(0);
  },
);

it.each(['已超时', '已移除', '手动关闭', '已读', '切换数据源', '切换账号'])(
  '%s后屏蔽成员，迟到的姓名不能恢复旧摘要',
  async (state) => {
    const screen = await showBanners();
    await emit(mention('511'), batch('512'));
    const { id } = activeBanners()[0]!;
    const finishName = await delaySender(batch('513'));
    const toasts = useToast.getState();
    const next = state === '切换账号' ? other : state === '切换数据源' ? archive : null;
    if (next) await screen.show(next);
    else if (state === '已读') {
      toasts.dismissReadMessages(first, [{ chatType: 2, uid: '20001', readSeq: '513' }]);
    } else {
      toasts.dismiss(id, state === '手动关闭' ? 'manual' : undefined);
      if (state === '已移除') toasts.remove(id);
    }
    expect(activeBanners()).toHaveLength(0);
    await screen.edit('屏蔽');
    await finishName();
    expect(activeBanners()).toHaveLength(0);
    expectNotices();
    if (!next) {
      await emit(mention('514'));
      expect(activeBanners()).toMatchObject([
        { event: 'mentionMe', messageReadTarget: { seq: '514' } },
      ]);
    }
  },
);

it('已展示的普通消息被屏蔽时尚未展示的 @我 正常送达一次', async () => {
  const screen = await showBanners();
  await emit(batch('531'));
  const finishName = await delaySender(mention('532'));
  await screen.edit('屏蔽');
  await finishName();
  expect(activeBanners()).toMatchObject([{ title: '@你：群20001', timerRevision: 1 }]);
  expect(activeBanners()[0]?.summary).toContain('独立提醒532');
  expect(activeBanners()[0]?.summary).not.toContain('消息531');
});

it('系统摘要从混合消息回到先前的单条 @我，定向替换当前摘要，后续新消息仍按首次投递', async () => {
  connectDesktopRouter();
  const screen = await listenWithSettings();
  await emit(mention('541'));
  await waitForShown(1);
  await emit(batch('542'));
  await waitForShown(2);
  await screen.edit('屏蔽');
  await waitForShown(3);
  const id = fixture.notify.mock.calls[0]![0].messageId;
  const replaces = fixture.notify.mock.calls[1]![0].messageId;
  expect(fixture.notify.mock.calls[2]![0]).toMatchObject({
    messageId: id,
    replaceDigestId: replaces,
    seq: '541',
    readSeq: '541',
    title: '@你：群20001',
  });
  expect(fixture.present).toHaveBeenLastCalledWith(
    expect.objectContaining({ body: '林同学：独立提醒541' }),
    expect.any(Function),
    expect.objectContaining({ seq: '541' }),
    expect.objectContaining({ messageDigest: { id, replaces }, account: first }),
  );
  await emit(mention('543'));
  await waitForShown(4);
  expect(fixture.notify.mock.calls[3]![0].replaceDigestId).toBeUndefined();
});

it('屏蔽一条尚未投递的普通消息，不触碰已经展示的单条 @我 系统通知', async () => {
  const screen = await listenWithSettings();
  await emit(mention('551'));
  expect(fixture.notify).toHaveBeenCalledOnce();
  const finishName = await delaySender(batch('552'));
  expect(fixture.notify).toHaveBeenCalledOnce();
  await screen.edit('屏蔽');
  await finishName();
  expect(fixture.notify).toHaveBeenCalledOnce();
  expect(fixture.dismiss).not.toHaveBeenCalled();
});
