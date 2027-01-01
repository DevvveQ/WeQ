import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OnThisDayResponse, OnThisDaySummary } from '@weq/service/on-this-day';
import { OnThisDayView } from '../src/renderer/src/views/on-this-day/OnThisDayView';
import { ChatHomeOnThisDayCapsule } from '../src/renderer/src/views/on-this-day/ChatHomeOnThisDayCapsule';

const state = vi.hoisted(() => ({
  dayData: null as OnThisDayResponse | null,
  summaryData: null as OnThisDaySummary | null,
  randomResult: null as OnThisDayResponse | null,
  randomCalls: [] as unknown[],
}));

vi.mock('../src/renderer/src/trpc/client', () => ({
  trpc: {
    account: {
      onThisDay: {
        getDay: {
          useQuery: () => ({
            data: state.dayData,
            isLoading: false,
            error: null,
            refetch: vi.fn(),
          }),
        },
        summary: {
          useQuery: () => ({
            data: state.summaryData,
            isLoading: false,
          }),
        },
        randomDay: {
          useMutation: () => ({
            isLoading: false,
            mutateAsync: async (input: unknown) => {
              state.randomCalls.push(input);
              return state.randomResult!;
            },
          }),
        },
      },
    },
  },
}));

const sampleResponse: OnThisDayResponse = {
  month: 5,
  day: 1,
  todayYear: 2026,
  todayMonth: 5,
  todayDay: 1,
  isToday: true,
  isBlindBox: false,
  totalYears: 1,
  earliestYear: 2024,
  totalMessagesAcrossYears: 18,
  hasAnyHistory: true,
  years: [
    {
      year: 2024,
      dateKey: '2024-05-01',
      yearsAgo: 2,
      eraLabel: '2 年前',
      totalMessages: 18,
      c2cMessages: 12,
      groupMessages: 6,
      activeConversations: 2,
      conversations: [
        {
          kind: 'c2c',
          conv: 'u_alice',
          uin: '20002',
          name: '阿狸',
          avatarUrl: null,
          messageCount: 12,
          sentCount: 6,
          firstMsgId: '100',
          firstMsgSeq: '10',
          firstSendTime: 1714521600,
          sampleMsgId: '105',
          sampleMsgSeq: '15',
          sampleSendTime: 1714540000,
        },
      ],
      photos: [
        {
          id: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4',
          md5: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4',
          fileName: 'sea.jpg',
          fileToken: 'tok-sea',
          imgWidth: 1600,
          imgHeight: 1200,
          fileSize: 204800,
          kind: 'c2c',
          conv: 'u_alice',
          convName: '阿狸',
          senderName: '阿狸',
          senderUid: 'u_alice',
          senderUin: '20002',
          msgId: '102',
          msgSeq: '12',
          sendTime: 1714536000,
          timeText: '12:00',
        },
      ],
      highlights: [
        {
          id: 'c2c:u_alice:105',
          kind: 'c2c',
          conv: 'u_alice',
          convName: '阿狸',
          convUin: '20002',
          convAvatarUrl: null,
          senderName: '阿狸',
          senderUid: 'u_alice',
          senderUin: '20002',
          isSelf: false,
          text: '今天在海边吹风太舒服啦，真希望夏天永远不要结束！',
          msgId: '105',
          msgSeq: '15',
          sendTime: 1714540000,
          timeText: '13:06',
        },
      ],
    },
  ],
};

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  state.dayData = sampleResponse;
  state.summaryData = {
    hasData: true,
    month: 5,
    day: 1,
    todayDateKey: '2026-05-01',
    yearCount: 2,
    featuredYear: 2024,
    yearsAgo: 2,
    eraLabel: '2 年前的今天',
    totalMessages: 18,
    convKind: 'c2c',
    conv: 'u_alice',
    convName: '阿狸',
    convUin: '20002',
    convAvatarUrl: null,
    excerpt: '今天在海边吹风太舒服啦',
    computedAt: Date.now(),
  };
  state.randomResult = {
    ...sampleResponse,
    month: 10,
    day: 3,
    isToday: false,
    isBlindBox: true,
    blindBoxYear: 2023,
    years: [
      {
        ...sampleResponse.years[0]!,
        year: 2023,
        dateKey: '2023-10-03',
        yearsAgo: 3,
        eraLabel: '3 年前',
      },
    ],
  };
  state.randomCalls = [];
  vi.spyOn(window, 'matchMedia').mockReturnValue({
    matches: true,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  } as unknown as MediaQueryList);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('OnThisDayView & ChatHomeOnThisDayCapsule', () => {
  it('杂志时间轴渲染年份、会话、高光与盲盒穿越，并触发前后文预览与原消息定位', async () => {
    const onOpenGapPreview = vi.fn();
    const onLocateMessage = vi.fn();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(
        createElement(OnThisDayView, {
          onOpenGapPreview,
          onLocateMessage,
        }),
      );
    });

    expect(host.textContent).toContain('2024');
    expect(host.textContent).toContain('2 年前');
    expect(host.textContent).toContain('阿狸');
    expect(host.textContent).toContain('今天在海边吹风太舒服啦');

    // 点击高光卡「前后文」与「定位」
    const previewBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('前后文'),
    );
    const locateBtn = [...host.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === '定位',
    );
    expect(previewBtn).toBeTruthy();
    expect(locateBtn).toBeTruthy();

    await act(async () => {
      previewBtn!.click();
      locateBtn!.click();
    });
    expect(onOpenGapPreview).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'c2c', conv: 'u_alice', msgId: '105', msgSeq: '15' }),
    );
    expect(onLocateMessage).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'c2c', conv: 'u_alice', msgId: '105', msgSeq: '15' }),
    );

    // 点击「随机穿越一天」盲盒按钮
    const blindBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('随机穿越一天'),
    );
    expect(blindBtn).toBeTruthy();
    await act(async () => {
      blindBtn!.click();
      await Promise.resolve();
    });
    expect(state.randomCalls).toHaveLength(1);
    expect(host.textContent).toContain('盲盒落点');
    expect(host.textContent).toContain('2023');

    await act(async () => root.unmount());
    host.remove();
  });

  it('ChatHome 回忆胶囊遵循偏好开关与 hasData，点击派发 weq:navigate-view 跳转', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    // 关闭开关时不渲染
    await act(async () => {
      root.render(createElement(ChatHomeOnThisDayCapsule, { enabled: false }));
    });
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(host.querySelector('.weq-otd-capsule')).toBeNull();

    // 开启且无数据时不渲染
    state.summaryData = { ...state.summaryData!, hasData: false };
    await act(async () => {
      root.render(createElement(ChatHomeOnThisDayCapsule, { enabled: true }));
    });
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(host.querySelector('.weq-otd-capsule')).toBeNull();

    // 开启且有数据时渲染并触发导航事件
    state.summaryData = { ...state.summaryData!, hasData: true };
    const dispatched: string[] = [];
    const listener = (event: Event) => {
      dispatched.push((event as CustomEvent<{ view: string }>).detail.view);
    };
    window.addEventListener('weq:navigate-view', listener);

    await act(async () => {
      root.render(createElement(ChatHomeOnThisDayCapsule, { enabled: false }));
    });
    await act(async () => {
      root.render(createElement(ChatHomeOnThisDayCapsule, { enabled: true }));
    });
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });

    const capsule = host.querySelector<HTMLButtonElement>('.weq-otd-capsule');
    expect(capsule).toBeTruthy();
    expect(capsule!.textContent).toContain('2 年前的今天');
    expect(capsule!.textContent).toContain('阿狸');

    await act(async () => {
      capsule!.click();
    });
    expect(dispatched).toEqual(['on-this-day']);

    window.removeEventListener('weq:navigate-view', listener);
    await act(async () => root.unmount());
    host.remove();
  });
});
