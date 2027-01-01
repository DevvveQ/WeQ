import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { CalendarTarget } from '@weq/service/conversation-calendar';
import { ConversationOverviewCalendar } from '../src/renderer/src/components/ConversationOverviewCalendar';
import type {
  CalendarTaskOpening,
  PersonCalendarOpening,
} from '../src/renderer/src/lib/calendarNavigation';
import { CalendarWorkspacePage } from '../src/renderer/src/views/calendar/CalendarWorkspacePage';
import {
  buildPersonCalendarTargets,
  mergeCalendarContactOptions,
  mergeCalendarGroupOptions,
  previewGroupModeForSharedMessage,
} from '../src/renderer/src/views/calendar/CalendarWorkspacePage.shared';
import { preferencesForAnchor } from '../src/renderer/src/views/on-this-day/navigationAnchor';
import { DEFAULT_ON_THIS_DAY_PREFERENCES } from '../src/renderer/src/views/on-this-day/types';
import {
  ON_THIS_DAY_ANCHOR_EVENT,
  ON_THIS_DAY_PENDING_ANCHOR_STORAGE_KEY,
  type OnThisDayMonthMarksResponse,
  type OnThisDayResponseExt,
} from '../src/renderer/src/views/on-this-day/types';
import { changeInput } from './support/form-controls';

const f = vi.hoisted(() => ({
  start: vi.fn(),
  poll: vi.fn(),
  stop: vi.fn(),
  control: vi.fn(),
  locate: vi.fn(),
  background: vi.fn(),
  personTargetsQuery: vi.fn(),
  getDayCalls: [] as unknown[],
  onlineCalls: [] as unknown[],
  lastOnlineKey: { current: '' },
  availableYearsCalls: [] as unknown[],
  randomCalls: [] as unknown[],
  dayData: null as OnThisDayResponseExt | null,
  randomResult: null as OnThisDayResponseExt | null,
  monthMarksData: null as OnThisDayMonthMarksResponse | null,
  availableYears: [2026, 2025, 2024] as number[],
  peers: [] as Array<{
    uid: string;
    uin: string;
    name: string;
    source: 'directory' | 'messages';
    lastMessageTime?: number;
  }>,
  groups: [] as Array<{
    groupCode: string;
    groupName: string;
    memberCount: number;
    source: 'directory' | 'messages';
    lastMessageTime?: number;
  }>,
  profiles: [] as Array<{
    uid: string;
    uin: string;
    nick: string;
    remark: string;
    avatarUrl: string;
  }>,
}));

vi.mock('../src/renderer/src/trpc/client', () => ({
  client: {
    account: {
      calendarOverview: {
        start: { mutate: f.start },
        poll: { query: f.poll },
        stop: { mutate: f.stop },
        control: { mutate: f.control },
        locate: { mutate: f.locate },
        background: { mutate: f.background },
      },
    },
  },
  trpc: {
    useUtils: () => ({ backgroundTasks: { list: { invalidate: vi.fn() } } }),
    account: {
      analysisPeerDirectory: {
        useQuery: (_input: unknown, options?: { enabled?: boolean }) => ({
          data: options?.enabled ? f.peers : undefined,
          isLoading: false,
          isError: false,
          error: null,
          refetch: vi.fn(),
        }),
      },
      analysisGroupDirectory: {
        useQuery: (_input: unknown, options?: { enabled?: boolean }) => ({
          data: options?.enabled ? f.groups : undefined,
          isLoading: false,
          isError: false,
          error: null,
          refetch: vi.fn(),
        }),
      },
      listProfiles: {
        useQuery: (_input: unknown, options?: { enabled?: boolean }) => ({
          data: options?.enabled ? f.profiles : undefined,
          isLoading: false,
          isError: false,
          error: null,
          refetch: vi.fn(),
        }),
      },
      calendarOverview: {
        personTargets: {
          useQuery: (input: { uid?: string; uin?: string }, options?: { enabled?: boolean }) => {
            if (!options?.enabled) {
              return { data: undefined, isSuccess: false, isLoading: false, error: null };
            }
            const data = f.personTargetsQuery(input);
            return { data, isSuccess: Boolean(data), isLoading: false, error: null };
          },
        },
      },
      onThisDay: {
        getDay: {
          useQuery: (input: unknown, options?: { enabled?: boolean }) => {
            if (options?.enabled !== false) {
              f.getDayCalls.push(input);
            }
            return {
              data: options?.enabled === false ? undefined : f.dayData,
              isLoading: false,
              error: null,
              refetch: vi.fn(),
            };
          },
        },
        getMonthMarks: {
          useQuery: (_input: unknown, options?: { enabled?: boolean }) => ({
            data: options?.enabled === false ? undefined : f.monthMarksData,
            isLoading: false,
            error: null,
            refetch: vi.fn(),
          }),
        },
        getOnlineEnrichment: {
          // 模拟真实 react-query：同一请求不因重渲染重复发起。
          useQuery: (input: unknown, options?: { enabled?: boolean }) => {
            if (options?.enabled) {
              const key = JSON.stringify(input);
              if (f.lastOnlineKey.current !== key) {
                f.lastOnlineKey.current = key;
                f.onlineCalls.push(input);
              }
            }
            return {
              data: undefined,
              isLoading: false,
              error: null,
              refetch: vi.fn(),
            };
          },
        },
        availableYears: {
          useQuery: (input?: unknown) => {
            f.availableYearsCalls.push(input);
            return {
              data: f.availableYears,
              isLoading: false,
              error: null,
              refetch: vi.fn(),
            };
          },
        },
        randomDay: {
          useMutation: () => ({
            isLoading: false,
            mutateAsync: async (input: unknown) => {
              f.randomCalls.push(input);
              return f.randomResult!;
            },
          }),
        },
      },
    },
  },
}));

const binding = { expectedAccountUin: '10001', expectedAccountConfigId: 'fixture' };
const overviewTargets: CalendarTarget[] = [
  { kind: 'c2c', conv: 'u_lin', name: '林同学', avatar: null, ancestors: [] },
  { kind: 'group', conv: '777', name: '测试群', avatar: null, ancestors: [] },
];

function makeSnapshot(month = '2026-11') {
  return {
    month,
    days: [{ day: `${month}-10`, count: 5, complete: true, errors: [], paused: false }],
    rows: [],
    totalRows: 0,
    complete: true,
    hasPending: false,
    cancelled: false,
    logs: [],
    controls: {
      month: { state: 'done', completed: 1, total: 1 },
      day: { state: 'done', completed: 1, total: 1 },
    },
  };
}

function makeMemoryResponse(): OnThisDayResponseExt {
  return {
    month: 5,
    day: 20,
    todayYear: 2026,
    todayMonth: 5,
    todayDay: 20,
    isToday: true,
    isBlindBox: false,
    totalYears: 2,
    earliestYear: 2024,
    totalMessagesAcrossYears: 24,
    hasAnyHistory: true,
    birthdays: [{ id: 'bday:u_lin', uid: 'u_lin', uin: '10002', name: '林同学' }],
    years: [
      {
        year: 2025,
        dateKey: '2025-05-20',
        yearsAgo: 1,
        eraLabel: '1 年前',
        totalMessages: 16,
        c2cMessages: 10,
        groupMessages: 6,
        activeConversations: 2,
        expiredPhotoCount: 3,
        conversations: [
          {
            kind: 'c2c',
            conv: 'u_lin',
            uin: '10002',
            name: '林同学',
            avatarUrl: null,
            messageCount: 10,
            sentCount: 5,
            firstMsgId: '200',
            firstMsgSeq: '20',
            firstSendTime: 1747700000,
            sampleMsgId: '205',
            sampleMsgSeq: '25',
            sampleSendTime: 1747720000,
          },
        ],
        photos: [],
        highlights: [
          {
            id: 'c2c:u_lin:205',
            anchorId: 'hl-2025-205',
            kind: 'c2c',
            conv: 'u_lin',
            convName: '林同学',
            convUin: '10002',
            convAvatarUrl: null,
            senderName: '林同学',
            senderUid: 'u_lin',
            senderUin: '10002',
            isSelf: false,
            text: '晚上一起去看日落吧！',
            msgId: '205',
            msgSeq: '25',
            sendTime: 1747720000,
            timeText: '18:30',
            contextBefore: [{ senderName: '我', isSelf: true, text: '今天天气超好' }],
            contextAfter: [{ senderName: '我', isSelf: true, text: '好呀，六点见' }],
          },
        ],
        firstSeenMemes: [
          {
            id: 'meme-2025-1',
            label: '新表情第一次出现',
            firstConvType: 'c2c',
            firstConvId: 'u_lin',
            firstConvName: '林同学',
            firstSenderName: '我',
            firstTime: 1747700000,
            firstMsgId: '206',
            firstMsgSeq: '26',
            text: '这个新表情第一次在聊天里出现',
            timeText: '18:32',
          },
        ],
        recalledMessages: [
          {
            id: 'egg-recall-1',
            senderName: '林同学',
            text: '这是一条默认折叠的撤回彩蛋',
            timeText: '18:31',
          },
        ],
      },
      {
        year: 2024,
        dateKey: '2024-05-20',
        yearsAgo: 2,
        eraLabel: '2 年前',
        totalMessages: 8,
        c2cMessages: 8,
        groupMessages: 0,
        activeConversations: 1,
        conversations: [],
        photos: [],
        highlights: [],
      },
    ],
  };
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function findButton(container: ParentNode, text: string): HTMLButtonElement {
  const button = [...container.querySelectorAll<HTMLButtonElement>('button')].find((node) =>
    node.textContent?.includes(text),
  );
  if (!button) throw new Error(`Button not found: ${text}`);
  return button;
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  try {
    sessionStorage.clear();
    localStorage.clear();
  } catch {
    // ignore
  }
  f.start.mockResolvedValue({ id: 'job-1', background: false });
  f.poll.mockResolvedValue(makeSnapshot());
  f.stop.mockResolvedValue(undefined);
  f.background.mockResolvedValue(undefined);
  f.locate.mockResolvedValue({
    target: overviewTargets[0],
    anchor: { id: '1', seq: '1', time: 1_700_000_000 },
  });
  f.getDayCalls = [];
  f.randomCalls = [];
  f.onlineCalls = [];
  f.lastOnlineKey.current = '';
  f.availableYearsCalls = [];
  f.dayData = makeMemoryResponse();
  f.randomResult = {
    ...makeMemoryResponse(),
    month: 10,
    day: 3,
    isToday: false,
    isBlindBox: true,
    blindBoxYear: 2024,
    years: [
      {
        ...makeMemoryResponse().years[1]!,
        dateKey: '2024-10-03',
      },
    ],
  };
  const todayStr = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
  f.monthMarksData = {
    year: Number(todayStr.slice(0, 4)),
    month: Number(todayStr.slice(5, 7)),
    daysInMonth: 30,
    days: {
      [todayStr]: {
        day: Number(todayStr.slice(8, 10)),
        dateKey: todayStr,
        messageCount: 12,
        hasOnThisDayMemories: true,
        hasBirthday: true,
      },
    },
  };
  f.peers = [
    {
      uid: 'u_lin',
      uin: '10002',
      name: '林同学',
      source: 'directory',
      lastMessageTime: 1_700_000_000,
    },
  ];
  f.groups = [
    {
      groupCode: '777',
      groupName: '测试群',
      memberCount: 42,
      source: 'directory',
      lastMessageTime: 1_700_000_000,
    },
  ];
  f.profiles = [
    {
      uid: 'u_member_9',
      uin: '20009',
      nick: '群成员小九',
      remark: '',
      avatarUrl: '',
    },
  ];
  f.personTargetsQuery.mockImplementation((input: { uid?: string; uin?: string }) => ({
    uid: input.uid || (input.uin === '30005' ? 'u_30005' : 'u_lin'),
    uin: input.uin || '10002',
    groups: [{ groupCode: '777', name: '测试群' }],
  }));
});

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it('ConversationOverviewCalendar 独立全宽渲染，支持隐藏/已删开关、失败态退出加载与离页自动转后台', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  f.poll.mockResolvedValueOnce({
    ...makeSnapshot(),
    complete: false,
    hasPending: true,
    controls: {
      month: { state: 'running', disabled: false },
      day: { state: 'running', disabled: false },
    },
  });
  try {
    await act(async () =>
      root.render(
        createElement(ConversationOverviewCalendar, {
          knownTargets: overviewTargets,
          binding,
          onLocate: () => {},
        }),
      ),
    );
    await flush();

    expect(document.querySelector('[aria-modal="true"]')).toBeNull();
    expect(host.querySelector('.weq-overview-calendar.is-page')).not.toBeNull();
    expect(host.querySelector('[aria-label="关闭"]')).toBeNull();
    expect(host.textContent).toContain('包含隐藏会话');
    expect(host.textContent).toContain('包含已删除会话');
    expect(host.textContent).not.toContain('任务日志');
    expect(host.textContent).not.toContain('后台进行');
    expect(f.start).toHaveBeenLastCalledWith(
      expect.objectContaining({
        mode: 'overview',
        includeHidden: false,
        includeDeleted: false,
      }),
    );

    // 卸载时仍在扫描则自动转入后台任务中心续跑
    await act(async () => root.unmount());
    expect(f.background).toHaveBeenCalledWith({ ...binding, id: 'job-1' });
  } finally {
    host.remove();
  }
});

it('时光日历支持三档正交对象范围（全部 / 指定联系人 / 指定群聊）、群搜索与按 QQ 号直查', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const onPersonChange = vi.fn();
  const onEnterTimeMachine = vi.fn();
  try {
    await act(async () =>
      root.render(
        createElement(CalendarWorkspacePage, {
          targets: overviewTargets,
          scope: 'regular',
          ready: true,
          binding,
          onPersonChange,
          onEnterTimeMachine,
          onLocate: () => {},
        }),
      ),
    );
    await flush();

    // 标题已更名为「时光日历」，无双层顶栏
    expect(host.querySelector('h1, h2')?.textContent).toContain('时光日历');
    expect(host.querySelector('.weq-otd-masthead')).toBeNull();

    // 正交对象范围选择：全部 / 指定联系人 / 指定群聊
    const switcher = host.querySelector('[role="radiogroup"][aria-label="对象范围"]')!;
    expect([...switcher.querySelectorAll('[role="radio"]')].map((n) => n.textContent)).toEqual([
      '全部',
      '指定联系人',
      '指定群聊',
    ]);
    expect(switcher.querySelector('[aria-checked="true"]')?.textContent).toBe('全部');

    // 当日会话作为平级模块渲染，且左月历展示记忆圆点
    expect(host.querySelector('[data-memory-module="conversations"]')).not.toBeNull();
    expect(host.querySelector('.weq-density-calendar-dots')).not.toBeNull();

    // 点击「回到这一天」触发时光机回调
    await act(async () => findButton(host, '回到这一天').click());
    expect(onEnterTimeMachine).toHaveBeenCalledTimes(1);
    expect(onEnterTimeMachine.mock.calls[0]?.[0]).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    // 切到「指定联系人」并选中群成员 + 按 QQ 号直查
    await act(async () => findButton(switcher, '指定联系人').click());
    const search = host.querySelector<HTMLInputElement>('[aria-label="搜索好友或群成员"]')!;
    expect(host.textContent).toContain('林同学');
    expect(host.textContent).toContain('群成员小九');

    await act(async () => changeInput(search, '小九'));
    await act(async () =>
      host.querySelector<HTMLButtonElement>('[data-calendar-contact="u_member_9"]')!.click(),
    );
    await flush();
    expect(onPersonChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ uid: 'u_member_9', uin: '20009', name: '群成员小九' }),
    );
    expect(host.querySelector('.weq-calendar-person-bar')?.textContent).toContain('群成员小九');
    expect(host.querySelector('.weq-calendar-person-bar')?.textContent).toContain('1 个共同群');
    expect(f.start).toHaveBeenLastCalledWith(
      expect.objectContaining({
        senderFilter: { uid: 'u_member_9', uin: '20009' },
      }),
    );

    await act(async () => findButton(host, '更换联系人').click());
    const nextSearch = host.querySelector<HTMLInputElement>('[aria-label="搜索好友或群成员"]')!;
    await act(async () => changeInput(nextSearch, '30005'));
    await act(async () =>
      host.querySelector<HTMLButtonElement>('[data-calendar-contact="30005"]')!.click(),
    );
    await flush();
    expect(onPersonChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ uin: '30005', name: 'QQ 30005' }),
    );

    // 切到「指定群聊」并选中测试群
    await act(async () => findButton(switcher, '指定群聊').click());
    const groupSearch = host.querySelector<HTMLInputElement>('[aria-label="搜索群聊"]')!;
    expect(groupSearch).not.toBeNull();
    await act(async () =>
      host.querySelector<HTMLButtonElement>('[data-calendar-group="777"]')!.click(),
    );
    await flush();
    expect(host.querySelector('.weq-calendar-person-bar')?.textContent).toContain('测试群');
    expect(host.textContent).toContain('预览当日群聊');
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it('名片带入单人日历时自动选中「指定联系人」与该人，并展示「返回原处」按钮', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const onReturn = vi.fn();
  const person: PersonCalendarOpening = { uid: 'u_lin', uin: '10002', name: '林同学' };
  try {
    await act(async () =>
      root.render(
        createElement(CalendarWorkspacePage, {
          targets: overviewTargets,
          scope: 'regular',
          ready: true,
          binding,
          person,
          returnLabel: '返回原处',
          onReturn,
          onLocate: () => {},
        }),
      ),
    );
    await flush();

    expect(
      host.querySelector('[role="radiogroup"][aria-label="对象范围"] [aria-checked="true"]')
        ?.textContent,
    ).toBe('指定联系人');
    expect(host.querySelector('.weq-calendar-person-bar')?.textContent).toContain('林同学');
    expect(f.start).toHaveBeenLastCalledWith(
      expect.objectContaining({ senderFilter: { uid: 'u_lin', uin: '10002' } }),
    );

    await act(async () => findButton(host, '返回原处').click());
    expect(onReturn).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it('任务中心带入日历统计结果时在同页展示回执并支持返回原处或切回全会话', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const onReturn = vi.fn();
  const onTaskDismiss = vi.fn();
  const task: CalendarTaskOpening = {
    mode: 'overview',
    taskId: 'bg-task-9',
    month: '2026-09',
    day: '2026-09-18',
    kinds: ['c2c'],
    includeHidden: true,
    includeDeleted: false,
    scopeLabel: '全会话（含隐藏）',
  };
  f.start.mockResolvedValueOnce({ id: 'bg-job-9', background: true, day: task.day });
  f.poll.mockResolvedValue(makeSnapshot(task.month));

  try {
    await act(async () =>
      root.render(
        createElement(CalendarWorkspacePage, {
          targets: overviewTargets,
          scope: 'regular',
          ready: true,
          binding,
          task,
          onReturn,
          onTaskDismiss,
          onLocate: () => {},
        }),
      ),
    );
    await flush();

    expect(host.querySelector('.weq-calendar-task-banner')?.textContent).toContain(
      '全会话（含隐藏）',
    );
    expect(f.start).toHaveBeenLastCalledWith(
      expect.objectContaining({ mode: 'task', taskId: 'bg-task-9' }),
    );

    await act(async () => findButton(host, '返回原处').click());
    expect(onReturn).toHaveBeenCalledOnce();

    // 点击「返回全会话」退出任务回执并恢复实时总览
    await act(async () => findButton(host, '返回全会话').click());
    await flush();
    expect(onTaskDismiss).toHaveBeenCalledOnce();
    expect(host.querySelector('.weq-calendar-task-banner')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it('Year-Strip Bridge 支持「历年同日 ↔ 单日」无双层顶栏无缝切换，胶囊锚点自动收起左月历并高亮定位', async () => {
  sessionStorage.setItem(
    ON_THIS_DAY_PENDING_ANCHOR_STORAGE_KEY,
    JSON.stringify({
      year: 2025,
      month: 5,
      day: 20,
      source: 'chat_highlight',
      anchorId: 'hl-2025-205',
      convKind: 'c2c',
      conv: 'u_lin',
      msgId: '205',
      collapseCalendar: true,
    }),
  );

  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        createElement(CalendarWorkspacePage, {
          targets: overviewTargets,
          scope: 'regular',
          ready: true,
          binding,
          initialMode: 'on-this-day',
          onLocate: () => {},
        }),
      ),
    );
    await flush();

    // 胶囊锚点自动落入历年同日并自动收起左月历
    expect(host.querySelector('.weq-calendar-workspace')?.getAttribute('data-calendar-span')).toBe(
      'cross-year',
    );
    expect(host.querySelector('.weq-timecal-left')).toBeNull();
    // 锚点卡片带轻高亮脉冲类，且微上下文与过期照片单行提示均正确渲染，彩蛋默认折叠
    const anchored = host.querySelector('[data-anchor-id="hl-2025-205"]');
    expect(anchored).not.toBeNull();
    expect(anchored?.classList.contains('is-anchor-pulse')).toBe(true);
    expect(host.textContent).toContain('今天天气超好');
    expect(host.textContent).toContain('另有 3 张历史图片未在本地缓存');
    expect(host.textContent).not.toContain('这是一条默认折叠的撤回彩蛋');

    // 点击「展开月历」恢复左栏
    await act(async () =>
      host.querySelector<HTMLButtonElement>('[aria-label="展开月历"]')!.click(),
    );
    expect(host.querySelector('.weq-timecal-left')).not.toBeNull();

    // 点击 Year-Strip 中的「2025」切入单日模式并定位到 2025-05-20
    const yearStrip = host.querySelector('.weq-timecal-year-strip')!;
    await act(async () => findButton(yearStrip, '2025').click());
    await flush();
    expect(host.querySelector('.weq-calendar-workspace')?.getAttribute('data-calendar-span')).toBe(
      'single-day',
    );
    expect(f.start).toHaveBeenLastCalledWith(
      expect.objectContaining({
        month: '2025-05',
        day: '2025-05-20',
      }),
    );

    // 点击「随机一日」抽签切入盲盒年份
    await act(async () => findButton(host, '随机一日').click());
    await vi.waitFor(() => {
      expect(f.randomCalls.length).toBeGreaterThanOrEqual(1);
      expect(
        host.querySelector('.weq-calendar-workspace')?.getAttribute('data-calendar-span'),
      ).toBe('cross-year');
    });

    // 已挂载状态下接收实时锚点事件时，同步清理 sessionStorage 避免后续误消费旧锚点
    sessionStorage.setItem(
      ON_THIS_DAY_PENDING_ANCHOR_STORAGE_KEY,
      JSON.stringify({
        year: 2025,
        month: 5,
        day: 20,
        source: 'chat_highlight',
        anchorId: 'c2c:u_lin:200',
        collapseCalendar: true,
      }),
    );
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent(ON_THIS_DAY_ANCHOR_EVENT, {
          detail: {
            year: 2025,
            month: 5,
            day: 20,
            source: 'chat_highlight',
            anchorId: 'c2c:u_lin:200',
            collapseCalendar: true,
          },
        }),
      );
    });
    expect(sessionStorage.getItem(ON_THIS_DAY_PENDING_ANCHOR_STORAGE_KEY)).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it('保活时接收主页锚点：外部 requestRevision 不覆盖跳转，首次表情彩蛋自动展开，关掉的来源临时放行', async () => {
  localStorage.setItem(
    'weq.timeCalendar.sourcePrefs.v1',
    JSON.stringify({
      showQzone: false,
      showCollections: false,
      showFilesAndEggs: false,
      includeMail: false,
    }),
  );
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    const render = (revision: number, mode: 'overview' | 'on-this-day') =>
      root.render(
        createElement(CalendarWorkspacePage, {
          targets: overviewTargets,
          scope: 'regular',
          ready: true,
          binding,
          initialMode: mode,
          requestRevision: revision,
          onLocate: () => {},
        }),
      );
    await act(async () => render(1, 'overview'));
    await flush();
    expect(host.textContent).not.toContain('这个新表情第一次在聊天里出现');

    // 模拟日历页已保活、外部同时递增参数并从主页点彩蛋
    sessionStorage.setItem(
      ON_THIS_DAY_PENDING_ANCHOR_STORAGE_KEY,
      JSON.stringify({
        year: 2025,
        month: 5,
        day: 20,
        source: 'meme_first_seen',
        anchorId: 'meme-2025-1',
        convKind: 'c2c',
        conv: 'u_lin',
        collapseCalendar: true,
      }),
    );
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent(ON_THIS_DAY_ANCHOR_EVENT, {
          detail: {
            year: 2025,
            month: 5,
            day: 20,
            source: 'meme_first_seen',
            anchorId: 'meme-2025-1',
            convKind: 'c2c',
            conv: 'u_lin',
            collapseCalendar: true,
          },
        }),
      );
    });
    await act(async () => render(2, 'on-this-day'));
    await flush();

    expect(host.querySelector('.weq-calendar-workspace')?.getAttribute('data-calendar-span')).toBe(
      'cross-year',
    );
    expect(host.querySelector('.weq-timecal-left')).toBeNull();
    expect(host.textContent).toContain('这个新表情第一次在聊天里出现');
    const egg = host.querySelector('[data-anchor-id="meme-2025-1"]');
    expect(egg?.classList.contains('is-anchor-pulse')).toBe(true);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it('单日看历史日期不请求在线补全；年份条按对象范围取年份', async () => {
  sessionStorage.setItem(
    ON_THIS_DAY_PENDING_ANCHOR_STORAGE_KEY,
    JSON.stringify({
      year: 2025,
      month: 5,
      day: 20,
      source: 'chat_highlight',
      anchorId: 'hl-2025-205',
      collapseCalendar: true,
    }),
  );
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        createElement(CalendarWorkspacePage, {
          targets: overviewTargets,
          scope: 'regular',
          ready: true,
          binding,
          initialMode: 'on-this-day',
          onLocate: () => {},
        }),
      ),
    );
    await flush();
    expect(f.availableYearsCalls[0]).toEqual(expect.objectContaining({ scope: { kind: 'all' } }));
    const initialOnlineCalls = f.onlineCalls.length;

    // 切到历史年份（单日 2025-05-20），不应再发起在线补全
    const yearStrip = host.querySelector('.weq-timecal-year-strip')!;
    await act(async () => findButton(yearStrip, '2025').click());
    await flush();
    await flush();
    expect(host.querySelector('.weq-calendar-workspace')?.getAttribute('data-calendar-span')).toBe(
      'single-day',
    );
    expect(f.onlineCalls).toHaveLength(initialOnlineCalls);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it('辅助函数正确合并去重联系人、群聊并复用已知会话构建单人日历目标', () => {
  const merged = mergeCalendarContactOptions([
    [{ uid: 'u_1', uin: '10001', name: '张三', lastMessageTime: 200 }],
    [
      { uid: 'u_1', uin: '10001', name: '旧名', avatarUrl: 'https://a.test/1.png' },
      { uid: 'u_2', uin: '10002', name: '李四', lastMessageTime: 100 },
    ],
  ]);
  expect(merged).toHaveLength(2);
  expect(merged[0]).toMatchObject({
    uid: 'u_1',
    name: '张三',
    avatarUrl: 'https://a.test/1.png',
    lastMessageTime: 200,
  });

  const mergedGroups = mergeCalendarGroupOptions([
    [{ groupCode: '777', name: '测试群', memberCount: 40, lastMessageTime: 300 }],
    [
      { groupCode: '777', name: '旧群名', lastMessageTime: 100 },
      { groupCode: '888', name: '二群', lastMessageTime: 200 },
    ],
  ]);
  expect(mergedGroups.map((g) => `${g.groupCode}:${g.name}`)).toEqual(['777:测试群', '888:二群']);

  const built = buildPersonCalendarTargets(
    { uid: 'u_lin', uin: '10002', name: '林同学' },
    {
      uid: 'u_lin',
      uin: '10002',
      groups: [
        { groupCode: '777', name: '远端群名' },
        { groupCode: '888', name: '新共同群' },
      ],
    },
    overviewTargets,
  );
  expect(built.map((item) => `${item.kind}:${item.conv}:${item.name}`)).toEqual([
    'c2c:u_lin:林同学',
    'group:777:测试群',
    'group:888:新共同群',
  ]);
});

it('主页冷启动带联系人参数时仍按锚点范围落位，并临时放行关掉的来源', async () => {
  localStorage.setItem(
    'weq.timeCalendar.sourcePrefs.v1',
    JSON.stringify({
      chatScope: 'c2c',
      includeCurrentYear: false,
      includeMail: false,
      showQzone: false,
      showCollections: false,
      showFilesAndEggs: false,
    }),
  );
  const anchor = {
    year: 2025,
    month: 5,
    day: 20,
    source: 'meme_first_seen',
    anchorId: 'meme-2025-1',
    convKind: 'group' as const,
    conv: '777',
    collapseCalendar: true,
  };
  expect(
    preferencesForAnchor(
      { year: 2027, month: 1, day: 2, source: 'mail', convKind: 'group' },
      { ...DEFAULT_ON_THIS_DAY_PREFERENCES, includeMail: false },
      2027,
    ).includeMail,
  ).toBe(true);
  sessionStorage.setItem(ON_THIS_DAY_PENDING_ANCHOR_STORAGE_KEY, JSON.stringify(anchor));
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        createElement(CalendarWorkspacePage, {
          targets: overviewTargets,
          scope: 'regular',
          ready: true,
          binding,
          person: { uid: 'u_lin', uin: '10002', name: '林同学' },
          initialMode: 'person',
          onLocate: () => {},
        }),
      ),
    );
    await flush();

    expect(f.availableYearsCalls.at(-1)).toEqual(
      expect.objectContaining({ scope: { kind: 'all' } }),
    );
    expect(host.querySelector('.weq-calendar-workspace')?.getAttribute('data-calendar-span')).toBe(
      'cross-year',
    );
    expect(host.textContent).toContain('这个新表情第一次在聊天里出现');
    expect(host.querySelector('[data-anchor-id="meme-2025-1"]')?.classList).toContain(
      'is-anchor-pulse',
    );
    // 只临时放行，不改写用户保存的偏好。
    expect(JSON.parse(localStorage.getItem('weq.timeCalendar.sourcePrefs.v1')!)).toMatchObject({
      showFilesAndEggs: false,
      includeMail: false,
    });
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it('保活跨过北京时间午夜后，历年同日的默认日期跟着更新', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2027-01-01T15:59:00.000Z'));
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        createElement(CalendarWorkspacePage, {
          targets: overviewTargets,
          scope: 'regular',
          ready: true,
          binding,
          initialMode: 'on-this-day',
          onLocate: () => {},
        }),
      ),
    );
    await flush();
    expect(f.getDayCalls.at(-1)).toEqual(expect.objectContaining({ month: 1, day: 1 }));
    await act(async () => {
      vi.advanceTimersByTime(2 * 60_000);
    });
    await flush();
    expect(f.getDayCalls.at(-1)).toEqual(expect.objectContaining({ month: 1, day: 2 }));
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.useRealTimers();
  }
});

it('指定联系人状态下从共享入口打开他人的群消息时不沿用旧 senderFilter', () => {
  const contact = { uid: 'u_lin', uin: '10002' };
  expect(previewGroupModeForSharedMessage({ senderUid: 'u_other' }, contact)).toBe('all');
  expect(previewGroupModeForSharedMessage({}, contact)).toBe('all');
  expect(previewGroupModeForSharedMessage({ senderUid: 'u_lin' }, contact)).toBe('sender');
  expect(previewGroupModeForSharedMessage({ senderUid: 'u_lin' }, undefined)).toBe('all');
});
