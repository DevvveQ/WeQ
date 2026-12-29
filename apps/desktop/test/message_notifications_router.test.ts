// @vitest-environment node
import { beforeEach, expect, it, vi } from 'vitest';
import { createMessageNotificationsRouter } from '../src/main/ipc/routers/message_notifications';
import type { WebNotice } from '../src/main/web/notices';
import {
  normalizeNotificationEvents,
  type NotificationEvents,
} from '@weq/service/notification-settings';
const f = vi.hoisted(() => ({
  values: { applicationBadge: true, messageNotifications: false, privacyMode: false },
  badge: vi.fn(() => true),
  notify: vi.fn(
    (_notice: WebNotice, _onClick: () => void, _conversation?: unknown, _meta?: unknown) => true,
  ),
  dismissRead: vi.fn(() => 1),
  policy: undefined as NotificationEvents | undefined,
}));
vi.mock('../src/main/context/app_context', () => ({
  requireBootstrap: () => ({
    userConfig: { getSettings: () => ({ notificationEvents: f.policy }) },
  }),
}));
vi.mock('@weq/service', () => ({
  logRequest: (_source: string, _path: string, _type: string, run: () => unknown) => run(),
  getHost: () => ({
    setApplicationBadge: f.badge,
    showMessageNotification: f.notify,
    dismissReadSystemNotifications: f.dismissRead,
  }),
}));
vi.mock('../src/main/ipc/routers/client_state', () => ({
  globalClientState: () => ({ snapshot: () => ({ values: f.values }) }),
}));
beforeEach(() => {
  vi.clearAllMocks();
  f.values.applicationBadge = true;
  f.values.messageNotifications = false;
  f.values.privacyMode = false;
  f.policy = undefined;
});
it('私聊与群聊系统通知分别服从事件表，不再由旧总开关覆盖', async () => {
  const api = createMessageNotificationsRouter(() => {}).createCaller({});
  f.values.messageNotifications = true;
  f.policy = normalizeNotificationEvents(undefined);
  f.policy.directMessage.system = false;
  f.policy.inputStatus.system = false;
  f.policy.poke.system = false;
  expect(
    await api.notify({
      ...binding,
      messageId: 'split-direct',
      kind: 'c2c',
      conv: 'peer',
      seq: '2',
      title: '名字',
      body: '正文',
      private: false,
    }),
  ).toBe(false);
  expect(
    await api.notify({
      ...binding,
      messageId: 'split-group',
      kind: 'group',
      conv: '20001',
      seq: '3',
      title: '群名',
      body: '正文',
      private: false,
    }),
  ).toBe(true);
  expect(f.notify).toHaveBeenCalledOnce();
  expect(f.notify.mock.calls[0]?.[2]).toMatchObject({ kind: 'group', conv: '20001' });
});
const binding = { expectedAccountUin: '10001', expectedAccountConfigId: 'fixture' };
it('群成员特别关注只用于群聊，并独立检查通知渠道', async () => {
  const api = createMessageNotificationsRouter(() => {}).createCaller({});
  f.policy = normalizeNotificationEvents({ specialCare: { system: false } });
  const message = {
    ...binding,
    messageId: 'focus-100',
    conv: '12345',
    seq: '100',
    title: '群成员特别关注',
    body: '正文',
    private: false,
    reasons: ['groupMemberFocus' as const],
  };
  expect(await api.notify({ ...message, kind: 'c2c' })).toBe(false);
  expect(await api.notify({ ...message, kind: 'group' })).toBe(true);
  f.policy.groupMemberFocus.system = false;
  expect(await api.notify({ ...message, kind: 'group', seq: '101', messageId: 'focus-101' })).toBe(
    false,
  );
  expect(f.notify).toHaveBeenCalledOnce();
});
it('输入状态与戳一戳均受统一通知开关约束，无序号与群聊共号戳一戳均可正常提交', async () => {
  f.policy = normalizeNotificationEvents(undefined);
  f.policy.directMessage.system = false;
  f.policy.inputStatus.system = false;
  f.policy.poke.system = false;
  const api = createMessageNotificationsRouter(() => undefined).createCaller({});
  const inputNotice = {
    ...binding,
    messageId: 'input:peer:6000',
    inputStatus: true,
    reasons: ['inputStatus'],
    kind: 'c2c',
    conv: 'peer',
    seq: '',
    title: '输入状态',
    body: '测试联系人正在输入中',
    private: false,
  } satisfies Parameters<typeof api.notify>[0];
  expect(await api.notify(inputNotice)).toBe(false);
  f.policy.inputStatus.system = true;
  expect(await api.notify(inputNotice)).toBe(true);
  expect(f.notify).toHaveBeenCalledOnce();
  expect(f.notify.mock.calls[0]?.[0].body).toBe(inputNotice.body);
  const pokeNotice = {
    ...binding,
    messageId: 'poke:peer:9001',
    reasons: ['poke' as const],
    kind: 'c2c' as const,
    conv: 'peer',
    seq: '',
    title: '戳一戳：测试联系人',
    body: '测试联系人戳了戳你',
    private: false,
  };
  expect(await api.notify(pokeNotice)).toBe(false);
  f.policy.poke.system = true;
  expect(await api.notify(pokeNotice)).toBe(true);
  expect(f.notify).toHaveBeenCalledTimes(2);
  expect(f.notify.mock.calls[1]?.[0].body).toBe(pokeNotice.body);
  expect(
    await api.notify({
      ...binding,
      messageId: 'group-msg-792',
      reasons: ['groupMessage' as const],
      kind: 'group',
      conv: 'group-1',
      seq: '792',
      title: '测试群',
      body: '正文',
      private: false,
    }),
  ).toBe(true);
  expect(
    await api.notify({
      ...binding,
      messageId: 'group-poke-792',
      reasons: ['poke' as const],
      kind: 'group',
      conv: 'group-1',
      seq: '792',
      readSeq: '792',
      dismissKey: '["interaction","10001","fixture"]:["group","group-1","group-poke-792","poke"]',
      title: '戳一戳：测试群',
      body: '群友戳了戳你',
      private: true,
    }),
  ).toBe(true);
  expect(f.notify).toHaveBeenCalledTimes(4);
  expect(f.notify.mock.calls[3]?.[0].body).toBe('有人戳了戳你');
  expect(f.notify.mock.calls[3]?.[3]).toEqual(
    expect.objectContaining({
      key: '["interaction","10001","fixture"]:["group","group-1","group-poke-792","poke"]',
      containsPrivateContent: false,
    }),
  );
  expect(f.notify.mock.calls[3]?.[3]).not.toHaveProperty('messageReadTarget');
});
it('私聊不能借用群友回复的系统通知开关', async () => {
  const api = createMessageNotificationsRouter(() => {}).createCaller({});
  const notice = {
    ...binding,
    messageId: 'private-reply',
    kind: 'c2c' as const,
    conv: 'peer',
    seq: '4',
    title: '名字',
    body: '正文',
    private: false,
  };
  f.policy = normalizeNotificationEvents(undefined);
  expect(await api.notify({ ...notice, reasons: ['replyMe'] })).toBe(false);
  expect(await api.notify({ ...notice, reasons: ['directMessage'] })).toBe(true);
  expect(f.notify).toHaveBeenCalledOnce();
});
it('原生桥复核共享开关、隐私和去重，关闭角标清零', async () => {
  const resolve = vi.fn();
  const api = createMessageNotificationsRouter(resolve).createCaller({});
  const notice = {
    ...binding,
    messageId: 'router-1',
    kind: 'c2c' as const,
    conv: 'peer',
    seq: '1',
    title: '名字',
    body: '正文',
    private: false,
  };
  expect(await api.notify(notice)).toBe(false);
  expect(f.notify).not.toHaveBeenCalled();
  f.values.messageNotifications = true;
  f.values.privacyMode = true;
  await api.notify(notice);
  await api.notify(notice);
  expect(f.notify).toHaveBeenCalledOnce();
  expect(f.notify).toHaveBeenCalledWith(
    expect.objectContaining({ title: 'WeQ', body: '收到新消息' }),
    expect.any(Function),
    undefined,
    expect.objectContaining({
      account: binding,
      containsPrivateContent: false,
      messageReadTarget: { chatType: 1, uid: 'peer', seq: '1' },
    }),
  );
  expect(
    await api.dismissRead({
      ...binding,
      rows: [{ chatType: 1, uid: 'peer', readSeq: '1' }],
    }),
  ).toBe(1);
  expect(f.dismissRead).toHaveBeenCalledWith(binding, [{ chatType: 1, uid: 'peer', readSeq: '1' }]);
  await api.badge({ ...binding, count: 8 });
  expect(f.badge).toHaveBeenLastCalledWith(8);
  f.values.applicationBadge = false;
  await api.badge({ ...binding, count: 8 });
  expect(f.badge).toHaveBeenLastCalledWith(0);
  expect(resolve).toHaveBeenCalledTimes(5);
});

it('代理提醒和落库后的提醒共用宿主去重，两端提交也只发一次', async () => {
  const api = createMessageNotificationsRouter(() => {});
  const first = api.createCaller({});
  const second = api.createCaller({});
  f.policy = normalizeNotificationEvents(undefined);
  const event = {
    ...binding,
    messageId: 'proxy:42:7:u_peer',
    anchorId: 'proxy:42:7:u_peer',
    kind: 'c2c' as const,
    conv: 'u_peer',
    seq: '42',
    title: '联系人',
    body: '同一条消息',
    private: false,
  };
  expect(await first.notify(event)).toBe(true);
  expect(await second.notify({ ...event, anchorId: '987654321' })).toBe(true);
  expect(f.notify).toHaveBeenCalledOnce();
  const [shownNotice, click, conversation] = f.notify.mock.calls[0]!;
  expect(conversation).toMatchObject({ kind: 'c2c', conv: 'u_peer' });
  click();
  expect(shownNotice.target).toEqual({
    kind: 'c2c',
    conv: 'u_peer',
    seq: '42',
    msgId: event.anchorId,
  });
  expect(await first.consume(binding)).toEqual(shownNotice);
});

it('会话摘要更新跳过群消息一次性去重，普通按序号的群提醒仍会被去重', async () => {
  const api = createMessageNotificationsRouter(() => {}).createCaller({});
  f.policy = normalizeNotificationEvents(undefined);
  f.policy.groupMessage.system = true;
  const base = {
    ...binding,
    messageId: 'digest:1',
    anchorId: '7',
    kind: 'group' as const,
    conv: 'route-digest-group',
    seq: '701',
    title: '测试群（共 2 条新消息）',
    body: '正文',
    reasons: ['groupMessage' as const],
    private: false,
    dismissKey: 'digest:key',
    skipGroupClaim: true,
  };
  expect(await api.notify(base)).toBe(true);
  expect(
    await api.notify({ ...base, messageId: 'digest:2', title: '测试群（共 3 条新消息）' }),
  ).toBe(true);
  expect(f.notify).toHaveBeenCalledTimes(2);

  const { skipGroupClaim: _skip, dismissKey: _key, messageId: _id, ...normal } = base;
  expect(await api.notify({ ...normal, messageId: 'normal:701' })).toBe(true);
  expect(await api.notify({ ...normal, messageId: 'normal:701b' })).toBe(true);
  expect(f.notify).toHaveBeenCalledTimes(3);
});

it('摘要替换必须带同一来源和会话的系统键，不能伪装成首次提醒', async () => {
  const api = createMessageNotificationsRouter(() => {}).createCaller({});
  f.policy = normalizeNotificationEvents(undefined);
  const revision = {
    ...binding,
    messageId: 'digest:g:701:701:1:mentionMe',
    replaceDigestId: 'digest:g:701:702:2:mentionMe',
    skipGroupClaim: true,
    dismissKey: JSON.stringify(['message-digest', 'system', 'fixture', 'group', '20001']),
    kind: 'group' as const,
    conv: '20001',
    seq: '701',
    title: '@你',
    body: '独立提醒',
    private: false,
    reasons: ['mentionMe' as const],
  };
  for (const change of [
    { expectedAccountConfigId: 'archive' },
    { conv: '20002' },
    { skipGroupClaim: false },
    { dismissKey: undefined },
    { messageId: 'non-digest' },
    { replaceDigestId: 'non-digest' },
    { replaceDigestId: revision.messageId },
  ]) {
    await expect(api.notify({ ...revision, ...change })).rejects.toThrow();
  }
  expect(f.notify).not.toHaveBeenCalled();
  expect(await api.notify(revision)).toBe(true);
  expect(f.notify.mock.calls[0]![3]).toMatchObject({
    messageDigest: { id: revision.messageId, replaces: revision.replaceDigestId },
    account: binding,
    key: revision.dismissKey,
  });
});
