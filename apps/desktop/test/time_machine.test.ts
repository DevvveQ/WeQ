// @vitest-environment happy-dom

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createTRPCProxyClient, type TRPCLink } from '@trpc/client';
import { observable } from '@trpc/server/observable';
import { formatChatTime, formatConversationTime, getNow, unixDate } from '@weq/time';
import type { AppRouter } from '../src/shared/router';
import {
  DAY_LAST_SECOND_OFFSET,
  allowLiveMutation,
  asOfSecToClock,
  clampAsOfSecToDateKey,
  clockToAsOfSec,
  dateKeyToDayBounds,
  isTimeMachineReadOnly,
  shiftDateKey,
  useTimeMachineStore,
} from '../src/renderer/src/state/timeMachine';
import {
  deriveConversationsAsOf,
  filterDayEventsForConversation,
  findNextTimelineEventSec,
} from '../src/renderer/src/views/time-machine/timelineDerivation';
import { createTimeMachineLink } from '../src/renderer/src/trpc/timeMachineLink';
import { TimeMachineDock } from '../src/renderer/src/views/time-machine/TimeMachineDock';
import { TimeMachineScrubber } from '../src/renderer/src/views/time-machine/TimeMachineScrubber';
import type {
  TimeMachineDayTimeline,
  TimeMachineMessageItem,
} from '../src/renderer/src/views/time-machine/types';

function makeFixtureTimeline(dateKey = '2024-06-15'): TimeMachineDayTimeline {
  const { dayStartSec, dayEndSec } = dateKeyToDayBounds(dateKey);
  const t0900 = dayStartSec + 9 * 3600;
  const t1430 = dayStartSec + 14 * 3600 + 30 * 60;
  const t2100 = dayStartSec + 21 * 3600;
  const prevDay = dayStartSec - 7200;

  return {
    dateKey,
    dayStartSec,
    dayEndSec,
    truncated: false,
    baseConversations: [
      {
        kind: 'c2c',
        conv: 'u_alice',
        name: 'Alice',
        uin: '10001',
        avatarUrl: null,
        lastSendTime: prevDay,
        lastMsgId: '100',
        lastMsgSeq: '10',
        lastSenderUid: 'u_alice',
        lastSenderName: 'Alice',
        lastPreviewText: '昨晚早点睡',
        dayMessageCount: 0,
      },
      {
        kind: 'group',
        conv: '888001',
        name: '老同学群',
        uin: '',
        avatarUrl: null,
        lastSendTime: prevDay - 3600,
        lastMsgId: '99',
        lastMsgSeq: '9',
        lastSenderUid: 'u_bob',
        lastSenderName: 'Bob',
        lastPreviewText: '明早见',
        dayMessageCount: 0,
      },
    ],
    events: [
      {
        kind: 'group',
        conv: '888001',
        convName: '老同学群',
        convUin: '',
        convAvatarUrl: null,
        msgId: '201',
        msgSeq: '20',
        sendTime: t0900,
        senderUid: 'u_bob',
        senderUin: '10002',
        senderName: 'Bob',
        isSelf: false,
        previewText: '早上好呀',
      },
      {
        kind: 'c2c',
        conv: 'u_alice',
        convName: 'Alice',
        convUin: '10001',
        convAvatarUrl: null,
        msgId: '202',
        msgSeq: '21',
        sendTime: t1430,
        senderUid: 'u_alice',
        senderUin: '10001',
        senderName: 'Alice',
        isSelf: false,
        previewText: '下午去喝咖啡吗',
      },
      {
        kind: 'group',
        conv: '888001',
        convName: '老同学群',
        convUin: '',
        convAvatarUrl: null,
        msgId: '203',
        msgSeq: '22',
        sendTime: t2100,
        senderUid: 'u_self',
        senderUin: '99999',
        senderName: '我',
        isSelf: true,
        previewText: '晚上九点发一条',
      },
    ],
    summary: {
      totalMessages: 3,
      c2cMessages: 1,
      groupMessages: 2,
      datalineMessages: 0,
      activeConversations: 2,
      hourlyCounts: new Array<number>(24).fill(0),
      quarterHourCounts: new Array<number>(96).fill(0),
    },
  };
}

function resetStore() {
  useTimeMachineStore.getState().exit(null);
  useTimeMachineStore.getState().consumeExitState();
  useTimeMachineStore.setState({
    playing: false,
    speed: 60,
    dayTimeline: null,
    loadingTimeline: false,
    activeConv: null,
    pendingExitTarget: null,
    pendingReturnView: null,
    returnView: null,
  });
}

beforeEach(() => {
  resetStore();
});

afterEach(() => {
  resetStore();
  vi.useRealTimers();
  document.body.innerHTML = '';
});

describe('虚拟时钟与时光机状态层', () => {
  it('进入时光机后将 @weq/time 虚拟时钟拨至目标时刻，退出后恢复真实时间', () => {
    const dateKey = '2023-06-18';
    const asOfSec = clockToAsOfSec(dateKey, 21 * 3600 + 30 * 60); // 21:30:00
    useTimeMachineStore.getState().enter(dateKey, asOfSec, { returnView: 'calendar' });

    expect(isTimeMachineReadOnly()).toBe(true);
    expect(allowLiveMutation()).toBe(false);
    expect(getNow()).toBe(asOfSec * 1000);

    // 当天稍早的消息应显示紧凑时刻而非多年以前的绝对日期
    const earlierSameDay = unixDate(asOfSec - 120)!;
    expect(formatChatTime(earlierSameDay)).toBe('21:28');
    expect(formatConversationTime(earlierSameDay)).toBe('21:28');

    // 前一天的消息应自然显示「昨天 HH:mm」
    const prevDayEvening = unixDate(asOfSec - 24 * 3600)!;
    expect(formatChatTime(prevDayEvening)).toBe('昨天 21:30');
    expect(formatConversationTime(prevDayEvening)).toBe('昨天 21:30');

    // 退出后立刻恢复真实时钟
    const beforeExit = Date.now();
    useTimeMachineStore.getState().exit(null);
    expect(isTimeMachineReadOnly()).toBe(false);
    expect(allowLiveMutation()).toBe(true);
    expect(Math.abs(getNow() - beforeExit)).toBeLessThan(5000);
  });

  it('支持时间夹紧、跨天保留时刻与退出时衔接当前浏览会话', () => {
    const { dayStartSec, dayEndSec } = dateKeyToDayBounds('2024-06-15');
    expect(clampAsOfSecToDateKey('2024-06-15', dayStartSec - 10)).toBe(dayStartSec);
    expect(clampAsOfSecToDateKey('2024-06-15', dayEndSec + 10)).toBe(dayEndSec);

    const noonSec = clockToAsOfSec('2024-06-15', 12 * 3600);
    useTimeMachineStore.getState().enter('2024-06-15', noonSec, { returnView: 'messages' });
    useTimeMachineStore.getState().stepDay(-1);
    expect(useTimeMachineStore.getState().targetDateKey).toBe(shiftDateKey('2024-06-15', -1));
    expect(
      asOfSecToClock(
        useTimeMachineStore.getState().targetDateKey,
        useTimeMachineStore.getState().asOfSec,
      ).hhmm,
    ).toBe('12:00');

    // 从消息页进入时，退出衔接当前浏览会话
    useTimeMachineStore
      .getState()
      .setActiveConv({ kind: 'group', conv: '888001', name: '老同学群' });
    useTimeMachineStore.getState().exit();
    const handoff = useTimeMachineStore.getState().consumeExitState();
    expect(handoff.jumpToConv).toEqual({ kind: 'group', conv: '888001', name: '老同学群' });
    expect(handoff.returnView).toBeNull();

    // 从日历进入时，即使消息页自动选中了首会话，点击退出仍忠实回到原视图
    useTimeMachineStore.getState().enter('2024-06-15', noonSec, { returnView: 'calendar' });
    useTimeMachineStore
      .getState()
      .setActiveConv({ kind: 'group', conv: '888001', name: '老同学群' });
    useTimeMachineStore.getState().exit();
    const calendarReturn = useTimeMachineStore.getState().consumeExitState();
    expect(calendarReturn.jumpToConv).toBeNull();
    expect(calendarReturn.returnView).toBe('calendar');
  });
});

describe('当日内存派生与零未来泄露', () => {
  it('按 asOfSec 严格重排会话，绝不泄露未来消息', () => {
    const timeline = makeFixtureTimeline('2024-06-15');
    const at1000 = clockToAsOfSec('2024-06-15', 10 * 3600);
    const derived10 = deriveConversationsAsOf(timeline, at1000);
    expect(derived10.conversations[0]?.conv).toBe('888001');
    expect(derived10.conversations[0]?.lastPreviewText).toBe('早上好呀');
    expect(derived10.conversations[1]?.conv).toBe('u_alice');
    expect(derived10.conversations[1]?.lastPreviewText).toBe('昨晚早点睡');

    const at1500 = clockToAsOfSec('2024-06-15', 15 * 3600);
    const derived15 = deriveConversationsAsOf(timeline, at1500);
    expect(derived15.conversations[0]?.conv).toBe('u_alice');
    expect(derived15.conversations[0]?.lastPreviewText).toBe('下午去喝咖啡吗');

    const evGroup15 = filterDayEventsForConversation(timeline.events, 'group', '888001', at1500);
    expect(evGroup15.map((e) => e.msgId)).toEqual(['201']);
    expect(findNextTimelineEventSec(timeline.events, at1500)).toBe(timeline.events[2]!.sendTime);
  });
});

describe('timeMachineLink 透明数据与只读拦截层', () => {
  function createHarness() {
    const timeline = makeFixtureTimeline('2024-06-15');
    const { dayStartSec } = dateKeyToDayBounds('2024-06-15');
    const msgEarly: TimeMachineMessageItem = {
      kind: 'group',
      conv: '888001',
      msgId: '201',
      msgSeq: '20',
      msgRandom: '1',
      senderUid: 'u_bob',
      senderUin: '10002',
      senderName: 'Bob',
      sendTime: dayStartSec + 9 * 3600,
      sendTimeText: '2024-06-15 09:00:00',
      isSelf: false,
      elements: [{ type: 'text', data: { textContent: '早上好呀' } }],
    };
    const msgFuture: TimeMachineMessageItem = {
      kind: 'group',
      conv: '888001',
      msgId: '203',
      msgSeq: '22',
      msgRandom: '2',
      senderUid: 'u_self',
      senderUin: '99999',
      senderName: '我',
      sendTime: dayStartSec + 21 * 3600,
      sendTimeText: '2024-06-15 21:00:00',
      isSelf: true,
      elements: [{ type: 'text', data: { textContent: '晚上九点发一条' } }],
    };

    const downstreamCalls: Array<{ type: string; path: string; input: unknown }> = [];

    const mockDownstream: TRPCLink<AppRouter> =
      () =>
      ({ op }) => {
        downstreamCalls.push({ type: op.type, path: op.path, input: op.input });
        return observable((observer) => {
          if (op.path === 'account.timeMachine.getDayTimeline') {
            observer.next({ result: { data: timeline } });
            observer.complete();
            return;
          }
          if (op.path === 'account.timeMachine.getMessagesAsOf') {
            const inp = op.input as { asOfSec: number };
            const filtered = [msgEarly, msgFuture].filter((m) => m.sendTime <= inp.asOfSec);
            observer.next({
              result: {
                data: {
                  kind: 'group',
                  conv: '888001',
                  asOfSec: inp.asOfSec,
                  messages: filtered,
                  hasMore: false,
                  nextBeforeSendTime: null,
                  nextBeforeMsgId: null,
                },
              },
            });
            observer.complete();
            return;
          }
          if (op.path === 'account.timeMachine.getCollectionsAsOf') {
            observer.next({
              result: {
                data: {
                  asOfSec: (op.input as { asOfSec: number }).asOfSec,
                  total: 1,
                  hasMore: false,
                  available: true,
                  items: [
                    {
                      cid: 'col-1',
                      kind: 'text',
                      type: 1,
                      createTimeSec: dayStartSec + 3600,
                      collectTimeSec: dayStartSec + 3600,
                      effectiveTimeSec: dayStartSec + 3600,
                      authorName: 'Alice',
                      authorUin: '10001',
                      groupName: '',
                      title: '',
                      text: '当时收藏的一句话',
                      previewText: '当时收藏的一句话',
                      link: null,
                      gallery: null,
                      audio: null,
                      video: null,
                      file: null,
                      location: null,
                      richMedia: null,
                    },
                  ],
                },
              },
            });
            observer.complete();
            return;
          }
          if (op.path === 'account.timeMachine.getProfileSnapshotAsOf') {
            observer.next({
              result: {
                data: {
                  asOfSec: (op.input as { asOfSec: number }).asOfSec,
                  targetUin: '99999',
                  isSelf: true,
                  fidelity: 'exact',
                  nick: { value: '那年的昵称', fidelity: 'exact' },
                  remark: { value: null, fidelity: 'unavailable' },
                  signature: { value: '2024 夏天快乐', fidelity: 'exact' },
                  avatarUrl: { value: 'https://example.test/old-avatar.png', fidelity: 'exact' },
                  observedChanges: [],
                },
              },
            });
            observer.complete();
            return;
          }
          if (op.path === 'account.getSelfProfile') {
            observer.next({
              result: {
                data: {
                  uid: 'u_self',
                  uin: '99999',
                  nick: '今天的昵称',
                  signature: '今天的签名',
                  avatarUrl: 'https://example.test/new-avatar.png',
                },
              },
            });
            observer.complete();
            return;
          }
          if (op.path === 'account.searchConversationRecords') {
            observer.next({ result: { data: { items: [], receivedInput: op.input } } });
            observer.complete();
            return;
          }
          if (op.path === 'account.qzone.feeds') {
            observer.next({
              result: {
                data: {
                  feeds: [
                    { tid: 'past', createdTime: dayStartSec + 1800, content: '过去动态' },
                    { tid: 'future', createdTime: dayStartSec + 22 * 3600, content: '未来动态' },
                  ],
                },
              },
            });
            observer.complete();
            return;
          }
          if (op.path === 'account.qzone.posts') {
            observer.next({
              result: {
                data: {
                  nickname: 'Me',
                  total: 2,
                  list: [
                    { tid: 'p-past', createdTime: dayStartSec + 3600, content: '过去说说' },
                    { tid: 'p-future', createdTime: dayStartSec + 22 * 3600, content: '未来说说' },
                  ],
                },
              },
            });
            observer.complete();
            return;
          }
          observer.next({ result: { data: { passthrough: op.path } } });
          observer.complete();
        });
      };

    let proxy!: ReturnType<typeof createTRPCProxyClient<AppRouter>>;
    proxy = createTRPCProxyClient<AppRouter>({
      links: [createTimeMachineLink(() => proxy), mockDownstream],
    });

    return { proxy, downstreamCalls, timeline, dayStartSec };
  }

  it('非时光机态零开销直接透传，不拦截任何请求', async () => {
    const { proxy, downstreamCalls } = createHarness();
    const res = await (
      proxy as unknown as {
        account: { listRecentContacts: { query: (i: unknown) => Promise<unknown> } };
      }
    ).account.listRecentContacts.query({ limit: 50, cursor: 0 });
    expect(res).toEqual({ passthrough: 'account.listRecentContacts' });
    expect(downstreamCalls.at(-1)?.path).toBe('account.listRecentContacts');
  });

  it('时光机态透明映射会话列表、消息页（倒序且防未来泄露）、收藏、历史资料、搜索与空间', async () => {
    const { proxy, downstreamCalls, dayStartSec } = createHarness();
    const at1500 = dayStartSec + 15 * 3600;
    useTimeMachineStore.getState().enter('2024-06-15', at1500);

    const anyProxy = proxy as unknown as Record<
      string,
      Record<string, Record<string, (...args: unknown[]) => Promise<unknown>>>
    >;

    // 1. listRecentContacts -> 标准 RecentContactWire（Alice 在 14:30 发过消息，排第一）
    const recent = (await anyProxy.account.listRecentContacts.query({ limit: 50, cursor: 0 })) as {
      items: Array<{ targetUid: string; chatType: number; preview: { textContent: string } }>;
      total: number;
    };
    expect(recent.total).toBe(2);
    expect(recent.items[0]?.targetUid).toBe('u_alice');
    expect(recent.items[0]?.chatType).toBe(1);
    expect(recent.items[0]?.preview?.textContent).toBe('下午去喝咖啡吗');
    expect(recent.items[1]?.targetUid).toBe('888001');
    expect(recent.items[1]?.chatType).toBe(2);

    // 2. listLatest -> 标准 ChatMsgWire[]，严格截断 <= 15:00（不含 21:00 的未来消息）
    const latest = (await anyProxy.account.listLatest.query({
      kind: 'group',
      conv: '888001',
      limit: 50,
    })) as Array<{ msgId: string }>;
    expect(latest.map((m) => m.msgId)).toEqual(['201']);

    // 3. listAfter -> 恒为空数组
    expect(
      await anyProxy.account.listAfter.query({ kind: 'group', conv: '888001', afterSeq: '20' }),
    ).toEqual([]);

    // 4. listCollections -> 标准 CollectionItemWire（时间戳为毫秒，不显示 1970）
    const cols = (await anyProxy.account.listCollections.query({ limit: 50, offset: 0 })) as {
      source: string;
      items: Array<{ cid: string; text: string; createTime: number; collectTime: number }>;
    };
    expect(cols.source).toBe('db');
    expect(cols.items).toHaveLength(1);
    expect(cols.items[0]?.text).toBe('当时收藏的一句话');
    expect(cols.items[0]?.createTime).toBe((dayStartSec + 3600) * 1000);
    expect(cols.items[0]?.collectTime).toBe((dayStartSec + 3600) * 1000);

    // 5. getSelfProfile -> 自动叠加历史头像、签名与昵称
    const selfProfile = (await anyProxy.account.getSelfProfile.query()) as {
      nick: string;
      signature: string;
      avatarUrl: string;
    };
    expect(selfProfile.nick).toBe('那年的昵称');
    expect(selfProfile.signature).toBe('2024 夏天快乐');
    expect(selfProfile.avatarUrl).toBe('https://example.test/old-avatar.png');

    // 6. getGroupAlbumAccessState -> 静态只读态；unseenBadges -> 标准空数组
    const access = (await anyProxy.account.getGroupAlbumAccessState.query()) as {
      accountIsStatic: boolean;
      qqOnline: boolean;
    };
    expect(access.accountIsStatic).toBe(true);
    expect(access.qqOnline).toBe(false);
    expect(
      await (
        proxy as unknown as {
          account: { inputStatus: { unseenBadges: { query: () => Promise<unknown> } } };
        }
      ).account.inputStatus.unseenBadges.query(),
    ).toEqual([]);

    // 7. 搜索查询自动注入 end <= asOfSec
    const searchRes = (await anyProxy.account.searchConversationRecords.query({
      source: 'group',
      conv: '888001',
      keyword: '早上',
    })) as { receivedInput: { recordFilter: { end: number } } };
    expect(searchRes.receivedInput.recordFilter.end).toBe(at1500);

    // 8. 空间动态（feeds 与 posts.list）均过滤掉未来时间条目，控制类 cancel 放行
    const qzoneApi = (
      proxy as unknown as {
        account: {
          qzone: {
            feeds: { query: (i: unknown) => Promise<{ feeds: Array<{ tid: string }> }> };
            posts: { query: (i: unknown) => Promise<{ list: Array<{ tid: string }> }> };
            cancel: { mutate: (i: unknown) => Promise<unknown> };
          };
        };
      }
    ).account.qzone;
    const qzone = await qzoneApi.feeds.query({ selfUin: '99999', requestId: '1' });
    expect(qzone.feeds.map((f) => f.tid)).toEqual(['past']);
    const qzonePosts = await qzoneApi.posts.query({
      selfUin: '99999',
      hostUin: '99999',
      offset: 0,
    });
    expect(qzonePosts.list.map((p) => p.tid)).toEqual(['p-past']);
    expect(await qzoneApi.cancel.mutate({ requestId: '1' })).toEqual({
      passthrough: 'account.qzone.cancel',
    });

    // 9. 写操作（含标为已读/未读）硬拦截，不打到后端也不静默返回 undefined
    const callsBeforeMutation = downstreamCalls.length;
    await expect(
      (
        proxy as unknown as {
          account: { setGroupMemberCard: { mutate: (i: unknown) => Promise<unknown> } };
        }
      ).account.setGroupMemberCard.mutate({
        groupCode: '888001',
        memberUid: 'u_bob',
        card: '改名',
      }),
    ).rejects.toThrow('只读');
    await expect(
      (
        proxy as unknown as {
          account: { setConversationReadState: { mutate: (i: unknown) => Promise<unknown> } };
        }
      ).account.setConversationReadState.mutate({}),
    ).rejects.toThrow('只读');
    expect(downstreamCalls.length).toBe(callsBeforeMutation);
  });

  it('account.onDbChanged 在时间推进跨越历史事件时合成推送变更通知', async () => {
    vi.useFakeTimers();
    const { proxy, timeline, dayStartSec } = createHarness();
    const at1000 = dayStartSec + 10 * 3600;
    useTimeMachineStore.getState().enter('2024-06-15', at1000);
    useTimeMachineStore.getState().setDayTimeline(timeline, false);

    const notices: Array<{ targets?: Array<{ kind: string; conv: string }> }> = [];
    const sub = (
      proxy as unknown as {
        account: {
          onDbChanged: {
            subscribe: (
              input: unknown,
              opts: {
                onData: (notice: { targets?: Array<{ kind: string; conv: string }> }) => void;
              },
            ) => { unsubscribe: () => void };
          };
        };
      }
    ).account.onDbChanged.subscribe(undefined, {
      onData: (n) => notices.push(n),
    });

    // 推进到 15:00，跨越 14:30 Alice 的私聊事件
    useTimeMachineStore.getState().setAsOfSec(dayStartSec + 15 * 3600);
    vi.advanceTimersByTime(100);
    expect(notices.length).toBe(1);
    expect(notices[0]?.targets).toEqual([{ kind: 'c2c', conv: 'u_alice' }]);

    // 同防抖窗口内先向回拖动（全量刷新）再向前推进，不应把全量刷新降级成单会话通知
    useTimeMachineStore.getState().setAsOfSec(dayStartSec + 8 * 3600);
    useTimeMachineStore.getState().setAsOfSec(dayStartSec + 10 * 3600);
    vi.advanceTimersByTime(100);
    expect(notices.length).toBe(2);
    expect(notices[1]?.targets).toBeUndefined();

    sub.unsubscribe();
  });
});

describe('TimeMachineDock 极轻悬浮胶囊与 24h 时间轴', () => {
  it('未开启时光机时 DOM 为空；开启后默认收起为小胶囊，可展开时间轴并一键退出', () => {
    const queryClient = new QueryClient();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    act(() => {
      root.render(h(QueryClientProvider, { client: queryClient }, h(TimeMachineDock)));
    });
    expect(host.innerHTML).toBe('');

    const asOfSec = clockToAsOfSec('2024-06-15', 14 * 3600 + 30 * 60);
    act(() => {
      useTimeMachineStore.getState().enter('2024-06-15', asOfSec);
      useTimeMachineStore.getState().setDayTimeline(makeFixtureTimeline('2024-06-15'), false);
    });

    // 默认收起态：只有胶囊，不展开大面板
    expect(host.querySelector('.weq-tm-pill')).not.toBeNull();
    expect(host.querySelector('.weq-tm-panel')).toBeNull();
    expect(host.textContent).toContain('2024-06-15');
    expect(host.textContent).toContain('14:30');

    // 点击胶囊展开面板与 24h 时间轴
    const toggleBtn = host.querySelector('.weq-tm-pill-main') as HTMLButtonElement;
    act(() => toggleBtn.click());
    expect(host.querySelector('.weq-tm-panel')).not.toBeNull();
    expect(host.querySelector('[role="slider"]')).not.toBeNull();

    // 点击「回到现在」退出时光机
    const exitBtn = host.querySelector('.weq-tm-pill-exit') as HTMLButtonElement;
    act(() => exitBtn.click());
    expect(useTimeMachineStore.getState().active).toBe(false);
    expect(host.innerHTML).toBe('');

    act(() => root.unmount());
  });

  it('TimeMachineScrubber 键盘步进严格限制在 [00:00, 23:59:59]', () => {
    const timeline = makeFixtureTimeline('2024-06-15');
    const changes: number[] = [];
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    act(() => {
      root.render(
        h(TimeMachineScrubber, {
          dateKey: '2024-06-15',
          dayStartSec: timeline.dayStartSec,
          asOfSec: timeline.dayStartSec + 3600,
          events: timeline.events,
          onChangeAsOfSec: (sec) => changes.push(sec),
        }),
      );
    });

    const slider = host.querySelector('[role="slider"]') as HTMLElement;
    act(() => {
      slider.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
      slider.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    });
    expect(changes).toEqual([timeline.dayStartSec, timeline.dayStartSec + DAY_LAST_SECOND_OFFSET]);

    act(() => root.unmount());
  });
});
