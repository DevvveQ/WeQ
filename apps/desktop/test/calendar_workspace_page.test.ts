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
} from '../src/renderer/src/views/calendar/CalendarWorkspacePage.shared';
import { changeInput } from './support/form-controls';

const f = vi.hoisted(() => ({
  start: vi.fn(),
  poll: vi.fn(),
  stop: vi.fn(),
  control: vi.fn(),
  locate: vi.fn(),
  background: vi.fn(),
  personTargetsQuery: vi.fn(),
  peers: [] as Array<{
    uid: string;
    uin: string;
    name: string;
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

vi.mock('../src/renderer/src/views/on-this-day/OnThisDayView', () => ({
  OnThisDayView: ({
    initialDate,
    onOpenInCalendar,
  }: {
    initialDate?: { month: number; day: number } | null;
    onOpenInCalendar?: (dateKey: string) => void;
  }) =>
    createElement(
      'div',
      { 'data-testid': 'on-this-day-fixture' },
      initialDate ? `那年今日 ${initialDate.month}月${initialDate.day}日` : '那年今日 默认今天',
      createElement(
        'button',
        { type: 'button', onClick: () => onOpenInCalendar?.('2025-05-20') },
        '当日日历',
      ),
    ),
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
  f.start.mockResolvedValue({ id: 'job-1', background: false });
  f.poll.mockResolvedValue(makeSnapshot());
  f.stop.mockResolvedValue(undefined);
  f.background.mockResolvedValue(undefined);
  f.locate.mockResolvedValue({
    target: overviewTargets[0],
    anchor: { id: '1', seq: '1', time: 1_700_000_000 },
  });
  f.peers = [
    {
      uid: 'u_lin',
      uin: '10002',
      name: '林同学',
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

it('CalendarWorkspacePage 支持「全会话 / 指定联系人」切换、搜索挑选好友或群成员及直接按 QQ 查找', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const onPersonChange = vi.fn();
  try {
    await act(async () =>
      root.render(
        createElement(CalendarWorkspacePage, {
          targets: overviewTargets,
          scope: 'regular',
          ready: true,
          binding,
          onPersonChange,
          onLocate: () => {},
        }),
      ),
    );
    await flush();

    const switcher = host.querySelector('[role="radiogroup"][aria-label="日历模式"]')!;
    expect([...switcher.querySelectorAll('[role="radio"]')].map((n) => n.textContent)).toEqual([
      '全会话',
      '指定联系人',
      '那年今日',
    ]);
    expect(switcher.querySelector('[aria-checked="true"]')?.textContent).toBe('全会话');
    expect(host.querySelector('.weq-overview-calendar.is-page')).not.toBeNull();

    // 切到「指定联系人」弹出页内搜索挑选器，可搜到好友与群成员
    await act(async () => findButton(switcher, '指定联系人').click());
    const search = host.querySelector<HTMLInputElement>('[aria-label="搜索好友或群成员"]')!;
    expect(host.textContent).toContain('林同学');
    expect(host.textContent).toContain('群成员小九');

    // 搜索并选中群成员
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

    // 点「更换联系人」并直接输入未缓存 QQ 号查找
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
      host.querySelector('[role="radiogroup"][aria-label="日历模式"] [aria-checked="true"]')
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

    // 点击「全会话」退出任务回执并恢复实时总览
    await act(async () => findButton(host, '全会话').click());
    await flush();
    expect(onTaskDismiss).toHaveBeenCalledOnce();
    expect(host.querySelector('.weq-calendar-task-banner')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it('辅助函数正确合并去重联系人并复用已知会话构建单人日历目标', () => {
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

it('CalendarWorkspacePage 合并「那年今日」并支持「历年这一天 ↔ 当日日历」双向联动', async () => {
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
    await act(async () => {
      await vi.dynamicImportSettled();
    });
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="on-this-day-fixture"]')).not.toBeNull();
    });
    expect(
      host.querySelector('[role="radiogroup"][aria-label="日历模式"] [aria-checked="true"]')
        ?.textContent,
    ).toBe('那年今日');

    // 从那年今日点击「当日日历」切回全会话日历并定位到 2025-05-20
    await act(async () => findButton(host, '当日日历').click());
    await flush();
    expect(
      host.querySelector('[role="radiogroup"][aria-label="日历模式"] [aria-checked="true"]')
        ?.textContent,
    ).toBe('全会话');
    expect(f.start).toHaveBeenLastCalledWith(
      expect.objectContaining({
        month: '2025-05',
        day: '2025-05-20',
      }),
    );

    // 从全会话日历点击「历年这一天」跳回那年今日并带上 5月20日
    await act(async () => {
      findButton(host, '历年这一天').click();
      await vi.dynamicImportSettled();
    });
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="on-this-day-fixture"]')?.textContent).toContain(
        '那年今日 5月20日',
      );
    });

    // 外部再次导航进入那年今日（如主页胶囊），清空旧的跨页跳转日期，回到默认今天
    await act(async () =>
      root.render(
        createElement(CalendarWorkspacePage, {
          targets: overviewTargets,
          scope: 'regular',
          ready: true,
          binding,
          initialMode: 'on-this-day',
          requestRevision: 2,
          onLocate: () => {},
        }),
      ),
    );
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="on-this-day-fixture"]')?.textContent).toContain(
        '那年今日 默认今天',
      );
    });
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
