// @vitest-environment jsdom
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  useGroupNoticeInbox,
  useOnlineNoticeInbox,
} from '../src/renderer/src/components/qq-actions/RequestActions.shared';
import { useContactNoticeUpdates } from '../src/renderer/src/hooks/useContactNoticeUpdates';
import type { QQWriteBinding } from '../src/renderer/src/hooks/useQQWriteSession';
import type { GroupJoinRequest } from '../src/renderer/src/im-template/template/types';

const f = vi.hoisted(() => ({
  subscribe: vi.fn(),
  queryInbox: vi.fn(),
  utils: {
    account: {
      listBuddyRequests: { invalidate: vi.fn() },
      listGroupNotifies: { invalidate: vi.fn() },
      listBuddies: { invalidate: vi.fn() },
      listProfiles: { invalidate: vi.fn() },
      listRecentContacts: { invalidate: vi.fn() },
      getProfile: { invalidate: vi.fn() },
      getProfilesByUids: { invalidate: vi.fn() },
      qqActions: { requestInbox: { invalidate: vi.fn(), setData: vi.fn() } },
    },
  },
}));
vi.mock('../src/renderer/src/trpc/client', () => ({
  client: {
    account: {
      onContactNoticesChanged: { subscribe: f.subscribe },
      qqActions: { requestInbox: { query: f.queryInbox } },
    },
  },
  trpc: {
    useUtils: () => f.utils,
    account: {
      qqActions: {
        requestInbox: {
          useQuery: (input: QQWriteBinding & { kind: string }, options: { enabled: boolean }) =>
            useQuery(['group-inbox', input], () => f.queryInbox(input), options),
        },
      },
    },
  },
}));
vi.mock('../src/renderer/src/components/qq-actions/shared.shared', () => ({
  useQQAction: vi.fn(),
}));
vi.mock('../src/renderer/src/hooks/useQQAutoRefresh', () => ({
  useQQReadActivity: (enabled: boolean) => ({ enabled }),
  useQQAutoRefresh: vi.fn(),
}));
vi.mock('../src/renderer/src/lib/backgroundLoad', () => ({
  scheduleBackgroundLoad: (run: () => void, delay = 300) => {
    const timer = setTimeout(run, delay);
    return () => clearTimeout(timer);
  },
}));
const cleanups: Array<() => void> = [];
beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
});
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function fixture(panel: 'friend' | 'group' | null = null) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const reads = {
    friend: vi.fn(async () => ['friend']),
    group: vi.fn(async () => ['group']),
    buddy: vi.fn(async () => ['buddy']),
    contactProfile: vi.fn(async () => ({ uid: 'u_new', isFriend: false })),
    online: vi.fn(async () => ['pending']),
  };
  const subscriptions: Array<{
    onData: (data: { kind: 'friend' | 'group' | 'buddy' }) => void;
    unsubscribe: ReturnType<typeof vi.fn>;
  }> = [];
  f.subscribe.mockImplementation((_binding, handlers) => {
    const unsubscribe = vi.fn();
    subscriptions.push({ ...handlers, unsubscribe });
    return { unsubscribe };
  });
  f.utils.account.listBuddyRequests.invalidate.mockImplementation(() =>
    queryClient.invalidateQueries(['local', 'friend']),
  );
  f.utils.account.listGroupNotifies.invalidate.mockImplementation(() =>
    queryClient.invalidateQueries(['local', 'group']),
  );
  f.utils.account.listBuddies.invalidate.mockImplementation(() =>
    queryClient.invalidateQueries(['local', 'buddy']),
  );
  f.utils.account.listProfiles.invalidate.mockImplementation(() => Promise.resolve());
  f.utils.account.listRecentContacts.invalidate.mockImplementation(() => Promise.resolve());
  f.utils.account.getProfile.invalidate.mockImplementation(() => Promise.resolve());
  f.utils.account.getProfilesByUids.invalidate.mockImplementation(() => Promise.resolve());
  f.utils.account.qqActions.requestInbox.invalidate.mockImplementation(({ kind }) =>
    queryClient.invalidateQueries(['online', kind]),
  );
  const root = createRoot(document.createElement('div'));
  function OnlineReader({ kind }: { kind: 'friend' | 'doubtFriend' | 'group' | 'filteredGroup' }) {
    useQuery(['online', kind], reads.online, {
      enabled: panel === (kind === 'friend' || kind === 'doubtFriend' ? 'friend' : 'group'),
    });
    return null;
  }
  function Reader({ binding }: { binding: QQWriteBinding | null }) {
    useContactNoticeUpdates(binding);
    useQuery(['local', 'friend'], reads.friend);
    useQuery(['local', 'group'], reads.group);
    useQuery(['local', 'buddy'], reads.buddy);
    useQuery(
      ['contact-profile', binding?.expectedAccountUin, binding?.expectedAccountConfigId, 'u_new'],
      reads.contactProfile,
      { enabled: Boolean(binding) },
    );
    return h(
      'div',
      null,
      ...(['friend', 'doubtFriend', 'group', 'filteredGroup'] as const).map((kind) =>
        h(OnlineReader, { kind, key: kind }),
      ),
    );
  }
  const render = (configId: string | null = 'source-a') =>
    act(() =>
      root.render(
        h(
          QueryClientProvider,
          { client: queryClient },
          h(Reader, {
            binding: configId
              ? { expectedAccountUin: '10001', expectedAccountConfigId: configId }
              : null,
          }),
        ),
      ),
    );
  cleanups.push(() => {
    act(() => root.unmount());
    queryClient.clear();
  });
  render();
  return { reads, subscriptions, render };
}
const tick = (ms = 0) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

it('未打开联系人或通知面板也刷新对应本地列表，不读取在线申请', async () => {
  const { reads, subscriptions } = fixture();
  await tick();
  subscriptions[0]!.onData({ kind: 'friend' });
  await tick(1);
  expect(reads.friend).toHaveBeenCalledTimes(2);
  expect(reads.group).toHaveBeenCalledTimes(1);
  expect(reads.online).not.toHaveBeenCalled();
  subscriptions[0]!.onData({ kind: 'group' });
  await tick(1);
  expect(reads.group).toHaveBeenCalledTimes(2);
  subscriptions[0]!.onData({ kind: 'buddy' });
  await tick(1);
  expect(reads.buddy).toHaveBeenCalledTimes(2);
  expect(reads.contactProfile).toHaveBeenCalledTimes(2);
  expect(f.utils.account.listProfiles.invalidate).toHaveBeenCalledTimes(1);
  expect(f.utils.account.listRecentContacts.invalidate).toHaveBeenCalledTimes(1);
  expect(f.utils.account.getProfile.invalidate).toHaveBeenCalledTimes(1);
  expect(f.utils.account.getProfilesByUids.invalidate).toHaveBeenCalledTimes(1);
  expect(reads.online).not.toHaveBeenCalled();
});

it('好友面板的在线补读合并重复事件并保留尾轮', async () => {
  const { reads, subscriptions } = fixture('friend');
  await tick();
  expect(reads.online).toHaveBeenCalledTimes(2);
  subscriptions[0]!.onData({ kind: 'friend' });
  await tick(1);
  expect(reads.online).toHaveBeenCalledTimes(4);
  for (let i = 0; i < 10; i++) {
    subscriptions[0]!.onData({ kind: 'friend' });
    await tick(100);
  }
  expect(reads.online).toHaveBeenCalledTimes(4);
  await tick(4000);
  expect(reads.online).toHaveBeenCalledTimes(6);
  const allowed = ['friend', 'doubtFriend'];
  expect(
    f.utils.account.qqActions.requestInbox.invalidate.mock.calls.every(
      ([input]) => allowed.includes(input.kind) && input.expectedAccountConfigId === 'source-a',
    ),
  ).toBe(true);
});

it('群面板打开时，群通知变化也只刷新本地列表', async () => {
  const { reads, subscriptions } = fixture('group');
  await tick();
  expect(reads.online).toHaveBeenCalledTimes(2);
  subscriptions[0]!.onData({ kind: 'group' });
  await tick(61_000);
  expect(reads.group).toHaveBeenCalledTimes(2);
  expect(reads.online).toHaveBeenCalledTimes(2);
});

it('群通知只在打开时读取；空闲期间无轮询，在线刷新失败后保留已有申请', async () => {
  const queryClient = new QueryClient();
  const root = createRoot(document.createElement('div'));
  const binding = { expectedAccountUin: '10001', expectedAccountConfigId: 'source-a' };
  let inbox: ReturnType<typeof useGroupNoticeInbox> | undefined;
  f.utils.account.qqActions.requestInbox.setData.mockImplementation((key, data) =>
    queryClient.setQueryData(['group-inbox', key], data),
  );
  f.queryInbox.mockResolvedValue({ operations: [{ token: 'request' }], canReportRead: false });
  function Reader({ open }: { open: boolean }) {
    inbox = useGroupNoticeInbox(open, binding);
    return null;
  }
  const render = (open: boolean) =>
    act(() => root.render(h(QueryClientProvider, { client: queryClient }, h(Reader, { open }))));
  cleanups.push(() => {
    act(() => root.unmount());
    queryClient.clear();
  });
  render(false);
  await tick(61_000);
  expect(f.queryInbox).not.toHaveBeenCalled();
  render(true);
  await tick(61_000);
  expect(f.queryInbox.mock.calls.map(([input]) => input.kind)).toEqual(['group', 'filteredGroup']);
  expect(inbox?.operations).toHaveLength(2);

  f.queryInbox.mockRejectedValueOnce(new Error('服务端限制'));
  act(() => inbox?.onRefresh?.());
  await tick(61_000);
  expect(f.queryInbox.mock.calls.slice(2).map(([input]) => input.kind)).toEqual([
    'group',
    'filteredGroup',
  ]);
  expect(f.utils.account.listGroupNotifies.invalidate).toHaveBeenCalledTimes(1);
  expect(inbox?.error).toBe('服务端限制');
  expect(inbox?.operations).toHaveLength(2);
});

it('可见群通知只补读新增待审批记录所在的收件箱，处理完成后隐藏旧审批入口', async () => {
  const queryClient = new QueryClient();
  const root = createRoot(document.createElement('div'));
  const binding = { expectedAccountUin: '10001', expectedAccountConfigId: 'source-a' };
  let inbox: ReturnType<typeof useGroupNoticeInbox> | undefined;
  const incoming = {
    id: 'group-request',
    sequence: '123',
    action: '申请加入',
    handleState: 'pending',
    isDoubt: true,
    user: { id: 'u_applicant', identityLabel: 'QQ', identityValue: '10002' },
  } as GroupJoinRequest;
  f.queryInbox.mockResolvedValue({ operations: [], canReportRead: false });
  f.utils.account.qqActions.requestInbox.invalidate.mockImplementation((key) =>
    queryClient.invalidateQueries(['group-inbox', key]),
  );
  function Reader({ localNotices }: { localNotices: GroupJoinRequest[] }) {
    inbox = useGroupNoticeInbox(true, binding, localNotices);
    return null;
  }
  const render = (localNotices: GroupJoinRequest[]) =>
    act(() =>
      root.render(h(QueryClientProvider, { client: queryClient }, h(Reader, { localNotices }))),
    );
  cleanups.push(() => {
    act(() => root.unmount());
    queryClient.clear();
  });
  render([]);
  await tick(1);
  expect(f.queryInbox).toHaveBeenCalledTimes(2);
  f.queryInbox.mockResolvedValueOnce({
    operations: [{ token: 'new-application', noticeId: 'group-notify-seq:filtered:123' }],
    canReportRead: false,
  });
  render([incoming]);
  render([{ ...incoming }]);
  await tick(1);
  expect(f.queryInbox.mock.calls.map(([input]) => input.kind)).toEqual([
    'group',
    'filteredGroup',
    'filteredGroup',
  ]);
  expect(inbox?.operations.map(({ token }) => token)).toEqual(['new-application']);
  render([{ ...incoming, handleState: 'agreed' }]);
  await tick(61_000);
  expect(f.queryInbox).toHaveBeenCalledTimes(3);
  expect(inbox?.operations).toEqual([]);
});

it('同源重绘不重建订阅，换源后清理定时器并拒绝旧订阅的迟到通知', async () => {
  const { reads, subscriptions, render } = fixture('group');
  await tick();
  render();
  expect(f.subscribe).toHaveBeenCalledTimes(1);
  subscriptions[0]!.onData({ kind: 'group' });
  await tick(1);
  subscriptions[0]!.onData({ kind: 'group' });
  await tick(1);
  render('source-b');
  expect(subscriptions[0]!.unsubscribe).toHaveBeenCalledTimes(1);
  const previous = reads.online.mock.calls.length;
  subscriptions[0]!.onData({ kind: 'friend' });
  await tick(10_000);
  expect(reads.online).toHaveBeenCalledTimes(previous);
  expect(reads.friend).toHaveBeenCalledTimes(1);
  subscriptions[1]!.onData({ kind: 'friend' });
  await tick(1);
  expect(reads.friend).toHaveBeenCalledTimes(2);
  render(null);
  expect(subscriptions[1]!.unsubscribe).toHaveBeenCalledTimes(1);
});

it('好友在线通知不在后台按分钟轮询，切回前景且过期时才补读', async () => {
  const queryClient = new QueryClient();
  const root = createRoot(document.createElement('div'));
  const binding = { expectedAccountUin: '10001', expectedAccountConfigId: 'source-a' };
  f.queryInbox.mockResolvedValue({ operations: [], readSequence: null, canReportRead: false });
  function Reader({ foreground }: { foreground: boolean }) {
    useOnlineNoticeInbox(true, binding, foreground);
    return null;
  }
  const render = (foreground: boolean) =>
    act(() =>
      root.render(h(QueryClientProvider, { client: queryClient }, h(Reader, { foreground }))),
    );
  cleanups.push(() => {
    act(() => root.unmount());
    queryClient.clear();
  });

  render(false);
  await tick(700);
  expect(f.queryInbox.mock.calls.map(([input]) => input.kind)).toEqual(['friend', 'doubtFriend']);

  // 挂机 10 分钟不应再自动轮询任何在线接口。
  await tick(10 * 60_000);
  expect(f.queryInbox).toHaveBeenCalledTimes(2);

  // 超过 5 分钟过期后切入好友通知页，补读普通好友与可疑好友在线快照。
  render(true);
  await tick(1);
  expect(f.queryInbox.mock.calls.slice(2).map(([input]) => input.kind)).toEqual([
    'friend',
    'doubtFriend',
  ]);

  // 刚刷新过未过期，离开再切回不应重复请求。
  render(false);
  render(true);
  await tick(1);
  expect(f.queryInbox).toHaveBeenCalledTimes(4);
});

it('好友在线通知支持手动刷新并暴露合并后的 buddyRequests，刷新失败保留已有数据', async () => {
  const queryClient = new QueryClient();
  const root = createRoot(document.createElement('div'));
  const binding = { expectedAccountUin: '10001', expectedAccountConfigId: 'source-a' };
  let inbox: ReturnType<typeof useOnlineNoticeInbox> | undefined;
  f.utils.account.qqActions.requestInbox.setData.mockImplementation((key, data) =>
    queryClient.setQueryData(['group-inbox', key], data),
  );
  f.queryInbox.mockImplementation(async ({ kind }: { kind: string }) =>
    kind === 'friend'
      ? {
          operations: [{ token: 'u_online', noticeId: 'buddy-request:u_online:200' }],
          buddyRequests: [
            {
              timestamp: 200,
              peerUid: 'u_online',
              nick: '',
              isAccepted: 0,
              verifyMsg: '你好',
              source: '搜索账号',
              status: 1,
              sourceGroupCode: '0',
              initiator: 0,
            },
          ],
          readSequence: null,
          canReportRead: false,
        }
      : { operations: [], readSequence: null, canReportRead: false },
  );
  function Reader() {
    inbox = useOnlineNoticeInbox(true, binding, true);
    return null;
  }
  act(() => root.render(h(QueryClientProvider, { client: queryClient }, h(Reader))));
  cleanups.push(() => {
    act(() => root.unmount());
    queryClient.clear();
  });

  await tick(1);
  expect(inbox?.buddyRequests).toHaveLength(1);
  expect(inbox?.buddyRequests?.[0]?.peerUid).toBe('u_online');

  f.queryInbox.mockRejectedValueOnce(new Error('刷新受限'));
  act(() => inbox?.onRefresh?.());
  await tick(1);
  expect(f.queryInbox.mock.calls.slice(2)).toEqual([
    [{ ...binding, kind: 'friend', manual: true }],
    [{ ...binding, kind: 'doubtFriend', manual: true }],
  ]);
  expect(f.utils.account.listBuddyRequests.invalidate).toHaveBeenCalledTimes(1);
  expect(inbox?.error).toBe('刷新受限');
  expect(inbox?.buddyRequests).toHaveLength(1);
});
