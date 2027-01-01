import './support/development-features.stub';
import { act, createElement as h, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DAY_LAST_SECOND_OFFSET,
  TIME_MACHINE_ALLOWED_VIEWS,
  TIME_MACHINE_EXIT_EVENT,
  allowLiveMutation,
  asOfSecToClock,
  clampAsOfSecToDateKey,
  clockToAsOfSec,
  dateKeyToDayBounds,
  formatBeijingDateLabel,
  isTimeMachineAllowedView,
  isTimeMachineReadOnly,
  isValidDateKey,
  shiftDateKey,
  useTimeMachineStore,
  type TimeMachineExitEventDetail,
} from '../src/renderer/src/state/timeMachine';
import {
  buildActivityBuckets,
  deriveConversationsAsOf,
  findNextTimelineEventSec,
} from '../src/renderer/src/views/time-machine/timelineDerivation';
import { TimeMachineScrubber } from '../src/renderer/src/views/time-machine/TimeMachineScrubber';
import { TimeMachineBanner } from '../src/renderer/src/views/time-machine/TimeMachineBanner';
import { TimeMachineShell } from '../src/renderer/src/views/time-machine/TimeMachineShell';
import { TimeMachineQzoneView } from '../src/renderer/src/views/time-machine/TimeMachineQzoneView';
import { TimeMachineHomeView } from '../src/renderer/src/views/time-machine/TimeMachineHomeView';
import { TimeMachineCollectionsView } from '../src/renderer/src/views/time-machine/TimeMachineCollectionsView';
import { TimeMachineContactsView } from '../src/renderer/src/views/time-machine/TimeMachineContactsView';
import { TimeMachineTrigger } from '../src/renderer/src/views/time-machine/TimeMachineTrigger';
import { AppRail } from '../src/renderer/src/im-template/template/rail';
import {
  noopChatShellHistoryAdapter,
  useChatShellController,
} from '../src/renderer/src/im-template/template/shellController';
import { WorkspaceMenuButton } from '../src/renderer/src/components/WorkspaceMenuButton';
import type { MainView } from '../src/renderer/src/im-template/template/types';
import { createTemplateDemoData } from './support/templateDemoData';
import type { TimeMachineDayTimeline } from '../src/renderer/src/views/time-machine/types';

const mockApi = vi.hoisted(() => ({
  getDayTimeline: vi.fn(),
  getMessagesAsOf: vi.fn(),
  getCollectionsAsOf: vi.fn(),
  getProfileSnapshotAsOf: vi.fn(),
  getQzoneAsOf: vi.fn(),
  listConversationsAsOf: vi.fn(),
}));

vi.mock('../src/renderer/src/trpc/client', () => ({
  client: {
    account: {
      timeMachine: {
        getDayTimeline: { query: mockApi.getDayTimeline },
        getMessagesAsOf: { query: mockApi.getMessagesAsOf },
        getCollectionsAsOf: { query: mockApi.getCollectionsAsOf },
        getProfileSnapshotAsOf: { query: mockApi.getProfileSnapshotAsOf },
        getQzoneAsOf: { query: mockApi.getQzoneAsOf },
        listConversationsAsOf: { query: mockApi.listConversationsAsOf },
      },
      recordedGroupSenderNames: { query: vi.fn().mockResolvedValue([]) },
      recordedC2cSenderNames: { query: vi.fn().mockResolvedValue([]) },
    },
    clientState: {
      patch: { mutate: vi.fn().mockResolvedValue({ revision: 1, values: {}, records: {} }) },
    },
  },
  trpc: {
    account: {
      dressup: {
        resolveMsgDecoration: {
          useQuery: () => ({ data: undefined, isLoading: false }),
        },
      },
    },
  },
}));

function buildSampleTimeline(dateKey = '2025-03-14'): TimeMachineDayTimeline {
  const { dayStartSec, dayEndSec } = dateKeyToDayBounds(dateKey);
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
        uin: '10002',
        avatarUrl: null,
        lastSendTime: dayStartSec - 600,
        lastMsgId: 'm_prev',
        lastMsgSeq: '10',
        lastSenderUid: 'u_alice',
        lastSenderName: 'Alice',
        lastPreviewText: '昨天见',
        dayMessageCount: 0,
      },
    ],
    events: [
      {
        sendTime: dayStartSec + 9 * 3600, // 09:00
        timeText: '09:00:00',
        kind: 'group',
        conv: 'g_dev',
        convName: '开发群',
        convUin: '',
        convAvatarUrl: null,
        msgId: 'm_1',
        msgSeq: '101',
        senderUid: 'u_bob',
        senderUin: '10003',
        senderName: 'Bob',
        isSelf: false,
        previewText: '早安各位',
      },
      {
        sendTime: dayStartSec + 14 * 3600 + 1800, // 14:30
        timeText: '14:30:00',
        kind: 'c2c',
        conv: 'u_alice',
        convName: 'Alice',
        convUin: '10002',
        convAvatarUrl: null,
        msgId: 'm_2',
        msgSeq: '11',
        senderUid: 'u_alice',
        senderUin: '10002',
        senderName: 'Alice',
        isSelf: false,
        previewText: '下午喝咖啡吗',
      },
    ],
    summary: {
      totalMessages: 2,
      c2cMessages: 1,
      groupMessages: 1,
      datalineMessages: 0,
      activeConversations: 2,
      hourlyCounts: new Array<number>(24).fill(0),
      quarterHourCounts: new Array<number>(96).fill(0),
    },
  };
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  useTimeMachineStore.getState().exit(null);
  useTimeMachineStore.getState().consumeExitTarget();
  mockApi.getDayTimeline.mockReset().mockResolvedValue(buildSampleTimeline('2025-03-14'));
  mockApi.getMessagesAsOf.mockReset().mockResolvedValue({
    kind: 'c2c',
    conv: 'u_alice',
    asOfSec: dateKeyToDayBounds('2025-03-14').dayEndSec,
    messages: [],
    hasMore: false,
    nextBeforeSendTime: null,
    nextBeforeMsgId: null,
  });
  mockApi.getCollectionsAsOf.mockReset().mockResolvedValue({
    asOfSec: dateKeyToDayBounds('2025-03-14').dayEndSec,
    items: [],
    total: 0,
    hasMore: false,
    available: true,
  });
  mockApi.getProfileSnapshotAsOf.mockReset().mockResolvedValue({
    asOfSec: dateKeyToDayBounds('2025-03-14').dayEndSec,
    dateKey: '2025-03-14',
    isSelf: true,
    targetUin: '10001',
    targetUid: 'u_self',
    fidelity: 'exact',
    note: '命中历史签名与头像缓存',
    nick: { value: '自己', fidelity: 'fallback', recordedAt: null, note: '' },
    remark: { value: null, fidelity: 'unavailable', recordedAt: null, note: '' },
    avatarUrl: { value: null, fidelity: 'exact', recordedAt: 1741900000, note: '' },
    signature: { value: '春风十里', fidelity: 'exact', recordedAt: 1741900000, note: '' },
    observedChanges: [],
  });
  mockApi.getQzoneAsOf.mockReset().mockResolvedValue({
    dateKey: '2025-03-14',
    status: 'offline',
    note: '当前离线',
    posts: [],
    fromCache: false,
  });
});

afterEach(() => {
  useTimeMachineStore.getState().exit(null);
  useTimeMachineStore.getState().consumeExitTarget();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('时光机 store 与北京时间边界', () => {
  it('enter 默认落在该日 23:59:59，支持严格夹紧、切天保持时钟与从末尾播放自动回卷至 00:00', () => {
    expect(isValidDateKey('2025-03-14')).toBe(true);
    expect(isValidDateKey('2025-02-30')).toBe(false);
    expect(formatBeijingDateLabel('2025-03-14').full).toBe('2025年3月14日 · 星期五');

    const bounds = dateKeyToDayBounds('2025-03-14');
    // 2025-03-14 00:00:00 +08:00 === 2025-03-13 16:00:00 UTC === 1741881600
    expect(bounds.dayStartSec).toBe(1741881600);
    expect(bounds.dayEndSec).toBe(1741881600 + DAY_LAST_SECOND_OFFSET);

    const store = useTimeMachineStore.getState();
    store.enter('2025-03-14');
    expect(useTimeMachineStore.getState().active).toBe(true);
    expect(useTimeMachineStore.getState().asOfSec).toBe(bounds.dayEndSec);
    expect(asOfSecToClock('2025-03-14', useTimeMachineStore.getState().asOfSec).hhmm).toBe('23:59');
    expect(isTimeMachineReadOnly()).toBe(true);
    expect(allowLiveMutation()).toBe(false);
    expect(document.documentElement.hasAttribute('data-time-machine')).toBe(true);

    // 越界时间戳被严格夹紧在 [00:00:00, 23:59:59]
    useTimeMachineStore.getState().setAsOfSec(bounds.dayEndSec + 9999);
    expect(useTimeMachineStore.getState().asOfSec).toBe(bounds.dayEndSec);
    useTimeMachineStore.getState().setAsOfSec(bounds.dayStartSec - 9999);
    expect(useTimeMachineStore.getState().asOfSec).toBe(bounds.dayStartSec);

    // 位于 23:59:59 点播放自动回卷到 00:00:00 开始重演
    useTimeMachineStore.getState().setAsOfSec(bounds.dayEndSec);
    useTimeMachineStore.getState().togglePlay();
    expect(useTimeMachineStore.getState().playing).toBe(true);
    expect(useTimeMachineStore.getState().asOfSec).toBe(bounds.dayStartSec);

    // 切天保留日内偏移时钟并停止播放
    useTimeMachineStore.getState().setSecondsOfDay(10 * 3600 + 30 * 60); // 10:30
    useTimeMachineStore.getState().stepDay(-1);
    expect(useTimeMachineStore.getState().targetDateKey).toBe('2025-03-13');
    expect(useTimeMachineStore.getState().playing).toBe(false);
    expect(asOfSecToClock('2025-03-13', useTimeMachineStore.getState().asOfSec).hhmm).toBe('10:30');
    expect(shiftDateKey('2025-03-01', -1)).toBe('2025-02-28');
  });

  it('exit 触发交接目标与退出事件，并清除只读标记', () => {
    const events: TimeMachineExitEventDetail[] = [];
    const listener = (ev: Event) => {
      events.push((ev as CustomEvent<TimeMachineExitEventDetail>).detail);
    };
    window.addEventListener(TIME_MACHINE_EXIT_EVENT, listener);
    try {
      useTimeMachineStore.getState().enter('2025-03-14', undefined, { returnView: 'calendar' });
      useTimeMachineStore.getState().exit({
        kind: 'group',
        conv: 'g_dev',
        name: '开发群',
        msgId: 'm_1',
      });
      expect(useTimeMachineStore.getState().active).toBe(false);
      expect(isTimeMachineReadOnly()).toBe(false);
      expect(allowLiveMutation()).toBe(true);
      expect(document.documentElement.hasAttribute('data-time-machine')).toBe(false);
      expect(events).toHaveLength(1);
      expect(events[0]?.jumpToConv?.conv).toBe('g_dev');
      expect(events[0]?.returnView).toBe('calendar');
      expect(useTimeMachineStore.getState().consumeExitTarget()?.conv).toBe('g_dev');
      expect(useTimeMachineStore.getState().consumeExitTarget()).toBeNull();
    } finally {
      window.removeEventListener(TIME_MACHINE_EXIT_EVENT, listener);
    }
  });
});

describe('纯内存 24h 时间轴派生与零未来泄漏', () => {
  it('按 asOfSec 严格重排会话顺序，绝不透出晚于 asOfSec 的事件', () => {
    const timeline = buildSampleTimeline('2025-03-14');
    const at0800 = clockToAsOfSec('2025-03-14', 8 * 3600);
    const at1000 = clockToAsOfSec('2025-03-14', 10 * 3600);
    const at1600 = clockToAsOfSec('2025-03-14', 16 * 3600);

    // 08:00：当日尚无消息，仅 Alice 基线存在
    const r08 = deriveConversationsAsOf(timeline, at0800);
    expect(r08.dayTotalMessages).toBe(0);
    expect(r08.conversations.map((c) => c.conv)).toEqual(['u_alice']);

    // 10:00：09:00 开发群到达，排到 Alice 前面；14:30 Alice 消息绝不泄漏
    const r10 = deriveConversationsAsOf(timeline, at1000);
    expect(r10.dayTotalMessages).toBe(1);
    expect(r10.conversations.map((c) => c.conv)).toEqual(['g_dev', 'u_alice']);
    expect(r10.conversations[1]?.lastPreviewText).toBe('昨天见');

    // 16:00：14:30 Alice 新消息到达，重新跃居首位
    const r16 = deriveConversationsAsOf(timeline, at1600);
    expect(r16.dayTotalMessages).toBe(2);
    expect(r16.conversations.map((c) => c.conv)).toEqual(['u_alice', 'g_dev']);
    expect(r16.conversations[0]?.lastPreviewText).toBe('下午喝咖啡吗');
    expect(r16.conversations[0]?.dayMessageCount).toBe(1);

    // 活跃桶与按事件推进
    const buckets = buildActivityBuckets(timeline.events, timeline.dayStartSec, 96);
    expect(buckets).toHaveLength(96);
    expect(buckets[36]?.count).toBe(1); // 09:00 -> slot 36
    expect(buckets[58]?.count).toBe(1); // 14:30 -> slot 58
    expect(findNextTimelineEventSec(timeline.events, at0800)).toBe(timeline.events[0]?.sendTime);
    expect(findNextTimelineEventSec(timeline.events, at1000)).toBe(timeline.events[1]?.sendTime);
    expect(findNextTimelineEventSec(timeline.events, at1600)).toBeNull();
  });

  it('24h 时间轴滑块遵循键盘边界 Home / End / Arrow 步进', () => {
    const timeline = buildSampleTimeline('2025-03-14');
    const changes: number[] = [];
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      act(() =>
        root.render(
          h(TimeMachineScrubber, {
            dateKey: '2025-03-14',
            dayStartSec: timeline.dayStartSec,
            asOfSec: clockToAsOfSec('2025-03-14', 12 * 3600),
            events: timeline.events,
            onChangeAsOfSec: (sec) => changes.push(sec),
          }),
        ),
      );
      const slider = host.querySelector<HTMLElement>('[role="slider"]')!;
      expect(slider.getAttribute('aria-valuemin')).toBe('0');
      expect(slider.getAttribute('aria-valuemax')).toBe(String(DAY_LAST_SECOND_OFFSET));

      act(() => {
        slider.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
        slider.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
        slider.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      });
      expect(changes[0]).toBe(timeline.dayStartSec);
      expect(changes[1]).toBe(timeline.dayEndSec);
      expect(changes[2]).toBe(
        clampAsOfSecToDateKey('2025-03-14', clockToAsOfSec('2025-03-14', 12 * 3600 + 300)),
      );
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});

describe('左栏收敛、未读静默与 shellController 只读防线', () => {
  it('时光机激活时左栏仅收敛为 6 个可旅行视图、清零全部红点角标并禁用实时设置/工具', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const navigate = vi.fn();
    const openSettings = vi.fn();
    const noop = () => {};
    useTimeMachineStore.getState().enter('2025-03-14');

    try {
      act(() =>
        root.render(
          h(
            'div',
            { className: 'app-shell' },
            h(AppRail, {
              user: createTemplateDemoData().user,
              view: 'messages',
              hideAvatar: true,
              onViewChange: navigate,
              messageBadgeCount: 99,
              contactBadgeCount: 5,
              mailBadgeCount: 8,
              onOpenSettings: openSettings,
              onOpenCollection: noop,
              onOpenDressUp: noop,
              onOpenProfile: noop,
              onOpenAbout: noop,
              onOpenInvite: noop,
              onOpenWonderfulTools: noop,
              onOpenAntiRecall: noop,
              onOpenDbRepair: noop,
              onOpenQzoneAlbum: noop,
              footerContent: h(WorkspaceMenuButton),
            }),
          ),
        ),
      );

      // 顶部导航精确收敛为 6 项：主页 / 消息 / 收藏 / 空间 / 联系人 / 时光日历
      const topTabs = [...host.querySelectorAll('.rail-nav-primary .rail-tab')];
      expect(topTabs).toHaveLength(TIME_MACHINE_ALLOWED_VIEWS.length);
      expect(isTimeMachineAllowedView('calendar')).toBe(true);
      expect(isTimeMachineAllowedView('settings')).toBe(false);

      // 全部未读数字与红点角标被彻底屏蔽
      expect(host.querySelector('.rail-message-badge')).toBeNull();
      expect(host.querySelector('.rail-badge-dot')).toBeNull();
      expect(host.querySelector('.rail-badge-mail')).toBeNull();

      // 设置按钮被柔和禁用并提示「退出时光机后可用」
      const settingsBtn = host.querySelector<HTMLButtonElement>('.weq-rail-settings')!;
      expect(settingsBtn.disabled).toBe(true);
      expect(settingsBtn.title).toContain('退出时光机后可用');
      act(() => settingsBtn.click());
      expect(openSettings).not.toHaveBeenCalled();

      // 菜单按钮隐藏
      expect(host.querySelector('.weq-workspace-menu-trigger')).toBeNull();

      // 切到时光日历可正常导航
      const calendarBtn = host.querySelector<HTMLButtonElement>('.rail-tab-calendar')!;
      act(() => calendarBtn.click());
      expect(navigate).toHaveBeenCalledWith('calendar');
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('shellController 在时光机开启时屏蔽已读上报并拦截切往不支持的实时视图', () => {
    const onReadConversation = vi.fn();
    let controllerRef: ReturnType<typeof useChatShellController> | null = null;
    const demo = createTemplateDemoData();

    function Harness() {
      const shell = useChatShellController({
        conversations: demo.conversations,
        contacts: demo.contacts,
        initialActiveConversationId: demo.conversations[0]?.id ?? null,
        initialView: 'settings',
        sidebarWidthStorageKey: 'tm-test-sidebar',
        history: noopChatShellHistoryAdapter,
        onReadConversation,
      });
      controllerRef = shell;
      return h('div', { 'data-view': shell.view });
    }

    useTimeMachineStore.getState().enter('2025-03-14');
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      act(() => root.render(h(Harness)));
      // 从 settings 自动收敛到 messages
      expect(controllerRef?.view).toBe('messages');
      // 严禁调用 onReadConversation（零已读污染）
      expect(onReadConversation).not.toHaveBeenCalled();

      // 尝试切往不支持的实时视图会被拦截
      act(() => controllerRef?.switchView('analysis'));
      expect(controllerRef?.view).toBe('messages');
      act(() => controllerRef?.openPage('dressup'));
      expect(controllerRef?.view).toBe('messages');

      // 允许的视图可自由切换
      act(() => controllerRef?.switchView('collections'));
      expect(controllerRef?.view).toBe('collections');
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});

describe('TimeMachineShell、只读聊天交接与诚实降级视图', () => {
  it('聊天视图展示只读底部条，过滤未来消息，点击「回到现在并打开此会话」携带目标退出', async () => {
    const timeline = buildSampleTimeline('2025-03-14');
    const at1000 = clockToAsOfSec('2025-03-14', 10 * 3600);
    mockApi.getDayTimeline.mockResolvedValue(timeline);
    // 故意返回一条晚于 asOfSec 的未来消息，验证前端防御层也会拦截
    mockApi.getMessagesAsOf.mockResolvedValue({
      kind: 'group',
      conv: 'g_dev',
      asOfSec: at1000,
      messages: [
        {
          kind: 'group',
          conv: 'g_dev',
          msgId: 'm_1',
          msgSeq: '101',
          msgRandom: '1',
          sendTime: timeline.dayStartSec + 9 * 3600,
          sendTimeText: String(timeline.dayStartSec + 9 * 3600),
          senderUid: 'u_bob',
          senderUin: '10003',
          senderName: 'Bob',
          isSelf: false,
          elements: [{ type: 'text', data: { textContent: '早安各位' } }],
          previewText: '早安各位',
        },
        {
          kind: 'group',
          conv: 'g_dev',
          msgId: 'm_future',
          msgSeq: '102',
          msgRandom: '2',
          sendTime: at1000 + 3600,
          sendTimeText: String(at1000 + 3600),
          senderUid: 'u_bob',
          senderUin: '10003',
          senderName: 'Bob',
          isSelf: false,
          elements: [{ type: 'text', data: { textContent: '未来剧透消息' } }],
          previewText: '未来剧透消息',
        },
      ],
      hasMore: false,
      nextBeforeSendTime: null,
      nextBeforeMsgId: null,
    });

    useTimeMachineStore.getState().enter('2025-03-14', at1000);
    const demo = createTemplateDemoData();
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);

    function Harness() {
      const [view, setView] = useState<MainView>('messages');
      return h(TimeMachineShell, {
        view,
        onNavigateView: setView,
        user: demo.user,
        contacts: demo.contacts,
      });
    }

    try {
      await act(async () => {
        root.render(h(Harness));
        await new Promise((r) => setTimeout(r, 200));
      });

      expect(host.textContent).toContain('2025年3月14日 · 星期五');
      expect(host.textContent).toContain('正在模拟 2025-03-14 10:00 的聊天现场（只读）');
      expect(host.textContent).not.toContain('未来剧透消息');
      expect(host.querySelector('textarea')).toBeNull();

      // 点击「回到现在并打开此会话」退出并携带目标会话
      const handoff = host.querySelector<HTMLButtonElement>('.weq-tm-handoff-btn')!;
      act(() => handoff.click());
      expect(useTimeMachineStore.getState().active).toBe(false);
      const exitTarget = useTimeMachineStore.getState().consumeExitTarget();
      expect(exitTarget?.kind).toBe('group');
      expect(exitTarget?.conv).toBe('g_dev');
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('空间视图在离线状态下诚实呈现，不伪造动态', async () => {
    useTimeMachineStore.getState().enter('2025-03-14');
    mockApi.getQzoneAsOf.mockResolvedValue({
      dateKey: '2025-03-14',
      status: 'offline',
      note: '当前未联机，本地暂无该日空间缓存',
      posts: [],
      fromCache: false,
    });
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(h(TimeMachineQzoneView));
        await new Promise((r) => setTimeout(r, 50));
      });
      expect(host.textContent).toContain('当前未联机');
      expect(host.querySelectorAll('.weq-tm-qzone-card')).toHaveLength(0);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('顶部控制条支持快速切天、切换回放倍速与退出', () => {
    useTimeMachineStore.getState().enter('2025-03-14');
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      act(() => root.render(h(TimeMachineBanner, { totalDayEventCount: 12 })));
      expect(host.textContent).toContain('2025年3月14日 · 星期五');
      expect(host.textContent).toContain('12 条记录');

      const prevBtn = host.querySelector<HTMLButtonElement>('[aria-label="前一天"]')!;
      act(() => prevBtn.click());
      expect(useTimeMachineStore.getState().targetDateKey).toBe('2025-03-13');

      const speedBtn = host.querySelector<HTMLButtonElement>('.weq-tm-speed-btn')!;
      expect(speedBtn.textContent).toBe('60x');
      act(() => speedBtn.click());
      expect(useTimeMachineStore.getState().speed).toBe('event');

      const exitBtn = host.querySelector<HTMLButtonElement>('.weq-tm-exit-btn')!;
      act(() => exitBtn.click());
      expect(useTimeMachineStore.getState().active).toBe(false);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('主页、收藏与联系人时光机视图分别诚实呈现快照还原度与截至时间过滤', async () => {
    const timeline = buildSampleTimeline('2025-03-14');
    const at1400 = clockToAsOfSec('2025-03-14', 14 * 3600);
    useTimeMachineStore.getState().enter('2025-03-14', at1400);

    mockApi.getCollectionsAsOf.mockResolvedValue({
      asOfSec: at1400,
      available: true,
      total: 2,
      hasMore: false,
      items: [
        {
          cid: 'c_past',
          type: 1,
          kind: 'text',
          createTimeSec: at1400 - 3600,
          collectTimeSec: at1400 - 3600,
          effectiveTimeSec: at1400 - 3600,
          authorName: 'Alice',
          authorUin: '10002',
          groupName: '',
          title: '老笔记',
          previewText: '当时的收藏内容',
          text: '当时的收藏内容',
        },
        {
          cid: 'c_future',
          type: 1,
          kind: 'text',
          createTimeSec: at1400 + 7200,
          collectTimeSec: at1400 + 7200,
          effectiveTimeSec: at1400 + 7200,
          authorName: 'Alice',
          authorUin: '10002',
          groupName: '',
          title: '未来收藏',
          previewText: '不应出现',
          text: '不应出现',
        },
      ],
    });

    const demo = createTemplateDemoData();
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const nav = vi.fn();

    try {
      // 主页视图
      await act(async () => {
        root.render(
          h(TimeMachineHomeView, {
            user: demo.user,
            timeline,
            loadingTimeline: false,
            onNavigateView: nav,
          }),
        );
        await new Promise((r) => setTimeout(r, 40));
      });
      expect(host.textContent).toContain('春风十里');
      expect(host.textContent).toContain('历史快照精确还原');

      // 收藏视图（严格过滤未来收藏）
      await act(async () => {
        root.render(h(TimeMachineCollectionsView));
        await new Promise((r) => setTimeout(r, 40));
      });
      expect(host.textContent).toContain('老笔记');
      expect(host.textContent).not.toContain('未来收藏');

      // 联系人视图（诚实呈现本地观测说明）
      mockApi.getProfileSnapshotAsOf.mockResolvedValueOnce({
        asOfSec: at1400,
        dateKey: '2025-03-14',
        isSelf: false,
        targetUin: '10002',
        targetUid: 'u_alice',
        fidelity: 'fallback',
        note: '该日期早于 WeQ 本地记录起始时间',
        nick: { value: 'Alice', fidelity: 'fallback', recordedAt: null, note: '' },
        remark: { value: null, fidelity: 'unavailable', recordedAt: null, note: '' },
        avatarUrl: { value: null, fidelity: 'fallback', recordedAt: null, note: '' },
        signature: { value: null, fidelity: 'unavailable', recordedAt: null, note: '' },
        observedChanges: [
          { field: 'nick', value: '旧昵称', observedAt: at1400 - 1000 },
          { field: 'nick', value: '未来昵称', observedAt: at1400 + 5000 },
        ],
      });
      await act(async () => {
        root.render(h(TimeMachineContactsView, { contacts: demo.contacts, timeline }));
        await new Promise((r) => setTimeout(r, 40));
      });
      expect(host.textContent).toContain('该日期早于 WeQ 本地记录起始时间');
      expect(host.textContent).toContain('旧昵称');
      expect(host.textContent).not.toContain('未来昵称');
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('TimeMachineTrigger 在常规模式下展示入口并在时光机激活后自动隐藏', () => {
    useTimeMachineStore.getState().exit(null);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      act(() => root.render(h(TimeMachineTrigger, { variant: 'toolbar', currentView: 'home' })));
      const btn = host.querySelector<HTMLButtonElement>('.weq-tm-toolbar-trigger');
      expect(btn).not.toBeNull();
      act(() => useTimeMachineStore.getState().enter('2025-03-14'));
      expect(host.querySelector('.weq-tm-toolbar-trigger')).toBeNull();
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('空间视图正确还原 repost.nickname、结构化 videos，并在 commentNum 为 null 时不误渲染 0 评论', async () => {
    useTimeMachineStore.getState().enter('2025-03-14');
    mockApi.getQzoneAsOf.mockResolvedValue({
      dateKey: '2025-03-14',
      status: 'loaded',
      note: '',
      fromCache: true,
      posts: [
        {
          tid: 't_mem_1',
          time: clockToAsOfSec('2025-03-14', 18 * 3600),
          timeText: '2025-03-14 18:00',
          content: '那年今天的晚霞',
          images: [],
          videos: [{ coverUrl: 'https://example.com/v-cover.jpg', duration: 12 }],
          commentNum: null,
          forwardNum: null,
          isPrivate: false,
          authorUin: '10001',
          authorName: '我',
          source: 'memories',
          repost: {
            tid: 'orig_1',
            uin: '10002',
            nickname: '原博主小王',
            content: '转载的原说说正文',
          },
        },
      ],
    });
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(h(TimeMachineQzoneView));
        await new Promise((r) => setTimeout(r, 50));
      });
      expect(host.textContent).toContain('那年今天的晚霞');
      expect(host.textContent).toContain('@原博主小王：');
      expect(host.textContent).toContain('转载的原说说正文');
      expect(host.textContent).not.toContain('0 评论');
      expect(host.innerHTML).not.toContain('[object Object]');
      expect(host.querySelector('img[src="https://example.com/v-cover.jpg"]')).not.toBeNull();
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('24h 快速拖动/回放时收藏与资料快照查询自动防抖，不触发 IPC 风暴', async () => {
    const startSec = clockToAsOfSec('2025-03-14', 9 * 3600);
    useTimeMachineStore.getState().enter('2025-03-14', startSec);
    useTimeMachineStore.getState().setPlaying(true);

    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(h(TimeMachineCollectionsView));
        await new Promise((r) => setTimeout(r, 20));
      });
      const initialCalls = mockApi.getCollectionsAsOf.mock.calls.length;
      expect(initialCalls).toBe(1);

      // 连续触发 5 次快速 tick（模拟 60x 回放），防抖期内不应额外发 IPC
      await act(async () => {
        for (let i = 1; i <= 5; i++) {
          useTimeMachineStore.getState().setAsOfSec(startSec + i * 60);
        }
        await new Promise((r) => setTimeout(r, 120));
      });
      expect(mockApi.getCollectionsAsOf.mock.calls.length).toBe(1);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('24h 回放推进到新事件时，内存合成消息用 data.textContent 立即呈现正文而非「暂未解析的消息」', async () => {
    const timeline = buildSampleTimeline('2025-03-14');
    const at0800 = clockToAsOfSec('2025-03-14', 8 * 3600);
    const at1500 = clockToAsOfSec('2025-03-14', 15 * 3600);
    mockApi.getDayTimeline.mockResolvedValue(timeline);
    mockApi.getMessagesAsOf.mockResolvedValue({
      kind: 'c2c',
      conv: 'u_alice',
      asOfSec: at0800,
      messages: [],
      hasMore: false,
      nextBeforeSendTime: null,
      nextBeforeMsgId: null,
    });

    useTimeMachineStore.getState().enter('2025-03-14', at0800);
    useTimeMachineStore.getState().setSelectedConvKey('c2c:u_alice');
    useTimeMachineStore.getState().setPlaying(true);

    const demo = createTemplateDemoData();
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(
          h(TimeMachineShell, {
            view: 'messages',
            onNavigateView: vi.fn(),
            user: demo.user,
            contacts: demo.contacts,
          }),
        );
        await new Promise((r) => setTimeout(r, 80));
      });

      // 推进时钟至 15:00（播放防抖窗口 450ms 内尚未重新查询 getMessagesAsOf），
      // 14:30 的当日事件应立即以合成消息呈现在时间线里且正文正确。
      await act(async () => {
        useTimeMachineStore.getState().setAsOfSec(at1500);
        await new Promise((r) => setTimeout(r, 40));
      });

      expect(host.textContent).toContain('下午喝咖啡吗');
      expect(host.textContent).not.toContain('暂未解析的消息');
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});
