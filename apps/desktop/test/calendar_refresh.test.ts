import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useVirtualizer } from '@tanstack/react-virtual';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  calendarMonthDays,
  CALENDAR_SOURCE_ORDER,
  type CalendarRow,
  type CalendarTarget,
} from '@weq/service/conversation-calendar';
import { CalendarConversationList } from '../src/renderer/src/components/CalendarConversationList';
import { ConversationOverviewCalendar } from '../src/renderer/src/components/ConversationOverviewCalendar';
import {
  calendarCloneRevision,
  calendarAssistantRevision,
} from '../src/renderer/src/lib/calendarSourceRevision';
import type { ConversationView } from '../src/renderer/src/lib/conversationViews';
import type {
  CalendarTaskOpening,
  PersonCalendarOpening,
} from '../src/renderer/src/lib/calendarNavigation';
import type { CalendarControlState } from '@weq/service/conversation-calendar';

const fixture = vi.hoisted(() => ({
  start: vi.fn(),
  stop: vi.fn(),
  poll: vi.fn(),
  locate: vi.fn(),
  dayPreview: vi.fn(),
  background: vi.fn(),
  control: vi.fn(),
  invalidateBackgroundTasks: vi.fn(),
}));
vi.mock('../src/renderer/src/trpc/client', () => ({
  client: {
    account: {
      calendarOverview: {
        start: { mutate: fixture.start },
        stop: { mutate: fixture.stop },
        poll: { query: fixture.poll },
        locate: { mutate: fixture.locate },
        dayPreview: { query: fixture.dayPreview },
        background: { mutate: fixture.background },
        control: { mutate: fixture.control },
      },
    },
  },
  trpc: {
    useUtils: () => ({
      backgroundTasks: { list: { invalidate: fixture.invalidateBackgroundTasks } },
    }),
    bootstrap: {
      getSettings: {
        useQuery: () => ({ data: undefined }),
      },
    },
    account: {
      getAccountConfig: {
        useQuery: () => ({ data: undefined }),
      },
      listGroupEssenceSeqs: {
        useQuery: () => ({ data: undefined }),
      },
      intentSense: {
        getStatus: {
          useQuery: () => ({ data: { enabled: false, ready: false } }),
        },
      },
      dressup: {
        resolveMsgDecoration: {
          useQuery: () => ({ data: undefined }),
        },
      },
    },
  },
}));
vi.mock('../src/renderer/src/components/Dialog', () => ({
  Modal: ({
    children,
    className,
    width,
  }: {
    children: ReactNode;
    className?: string;
    width?: number | string;
  }) =>
    createElement(
      'div',
      {
        className: `weq-modal${className ? ` ${className}` : ''}`,
        'data-modal-width': width === undefined ? undefined : String(width),
      },
      children,
    ),
}));
vi.mock('../src/renderer/src/components/RetainedTabs', () => ({ useTabActive: () => true }));
vi.mock('../src/renderer/src/components/RetainedTabs.shared', () => ({ useTabActive: () => true }));
vi.mock('@tanstack/react-virtual', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-virtual')>();
  return { ...actual, useVirtualizer: vi.fn(actual.useVirtualizer) };
});

const month = '2026-11';
function snapshot(complete: boolean, selectedMonth = month) {
  return {
    controls: {
      month: {
        state: (complete ? 'complete' : 'running') as CalendarControlState,
        disabled: false,
      },
      day: { state: (complete ? 'complete' : 'running') as CalendarControlState, disabled: false },
    },
    hasPending: !complete,
    emptyReason: undefined as string | undefined,
    enabledKinds: [...CALENDAR_SOURCE_ORDER],
    readState: undefined as { state: 'idle' | 'queued' | 'reading'; since: number } | undefined,
    days: calendarMonthDays(selectedMonth).map(({ day }) => ({
      day,
      count: day === '2026-11-10' ? 42 : 0,
      complete: complete || day === '2026-11-10',
      errors: [] as string[],
    })),
    rows: [],
    totalRows: 0,
    complete,
    cancelled: false,
    metrics: { batches: 1, reads: 1, timeouts: 0, pauses: 0, maxBatchMs: 1, maxNativeAwaitMs: 1 },
  };
}
let state = snapshot(false);
beforeEach(() => {
  const saved = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    length: 0,
    key: () => null,
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => saved.set(key, value),
  });
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-10T12:00:00+08:00'));
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  state = snapshot(false);
  fixture.background.mockReset().mockResolvedValue({ taskId: 'background-fixture' });
  fixture.start
    .mockReset()
    .mockImplementation(async () => ({ id: `job-${fixture.start.mock.calls.length}` }));
  fixture.stop.mockReset().mockResolvedValue(true);
  fixture.poll.mockReset().mockImplementation(async () => structuredClone(state));
  fixture.locate.mockReset();
  fixture.dayPreview.mockReset().mockResolvedValue({
    mode: 'qq',
    items: [],
    deletedIds: [],
    hiddenIds: [],
    hasMore: false,
    nextCursor: null,
  });
  fixture.control.mockReset().mockImplementation(async () => structuredClone(state));
  fixture.invalidateBackgroundTasks.mockReset().mockResolvedValue(undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
async function tick(ms = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}
const defaultTargets: CalendarTarget[] = [
  { kind: 'group', conv: '42', name: 'fixture', avatar: null, ancestors: [] },
];
it.each([{ kinds: [] }, { kinds: ['c2c'] }] as const)(
  '日历跟随外部范围，不受记忆类型 $kinds 限制',
  async ({ kinds }) => {
    localStorage.setItem('weq.calendar.kinds', JSON.stringify(kinds));
    const view = mount();
    try {
      await tick();
      expect(view.host.querySelector('[aria-label="统计内容"]')).toBeNull();
      expect(fixture.start.mock.lastCall?.[0].targets).toEqual(defaultTargets);
      expect(fixture.start.mock.lastCall?.[0].kinds).toEqual(CALENDAR_SOURCE_ORDER);
      expect(fixture.poll.mock.lastCall?.[0].kinds).toEqual(CALENDAR_SOURCE_ORDER);
      expect(fixture.start).toHaveBeenCalledTimes(1);
    } finally {
      view.close();
    }
  },
);
it.each([
  ['regular', '常规视图'],
  ['all', '全部会话'],
  ['clone', '仅克隆会话'],
  ['assistant', '仅 WeQ 助手会话'],
  ['groupAssistant', '仅群助手'],
  ['official', '仅公众号'],
  ['service', '仅服务号'],
  ['guild', '仅频道私聊'],
  ['hidden', '仅已隐藏会话'],
  ['deleted', '仅已删除会话'],
] as const)('日历标题标明 %s 的统计范围', async (scope, label) => {
  const view = mount(defaultTargets, scope);
  try {
    await tick();
    expect(view.host.querySelector('h3')?.textContent).toBe(`会话日历（${label}）`);
  } finally {
    view.close();
  }
});
it('完成后从进度条重试沿用原句柄，并重新开始轮询而不创建新任务', async () => {
  state = snapshot(true);
  const view = mount();
  try {
    await tick();
    state = snapshot(false);
    const retry = view.host.querySelector<HTMLButtonElement>('[aria-label="重试当月统计"]')!;
    act(() => retry.click());
    await tick();
    expect(fixture.control).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'job-1', scope: 'month', action: 'retry' }),
    );
    expect(fixture.start).toHaveBeenCalledTimes(1);
    const reads = fixture.poll.mock.calls.length;
    await tick(1000);
    expect(fixture.poll.mock.calls.length).toBeGreaterThan(reads);
  } finally {
    view.close();
  }
});
it('北京时间今天之后置灰且不可选择，不显示待统计省略号或未来计数', async () => {
  const view = mount();
  try {
    await tick();
    const future = view.host.querySelector<HTMLButtonElement>(
      '[aria-label="2026-11-11，未来日期不统计"]',
    )!;
    expect(future.disabled).toBe(true);
    expect(future.classList.contains('is-future')).toBe(true);
    expect(future.querySelector('small')?.textContent).toBe('');
    expect(
      view.host.querySelector<HTMLButtonElement>('[aria-label="2026-11-10，42 条消息"]')?.disabled,
    ).toBe(false);
    const previous = fixture.poll.mock.lastCall?.[0].day;
    act(() => future.click());
    await tick();
    expect(fixture.poll.mock.lastCall?.[0].day).toBe(previous);
  } finally {
    view.close();
  }
});
it('零次原生读取不再冒充等待空闲，实际排队状态明确显示', async () => {
  state.metrics.reads = 0;
  state.readState = { state: 'queued', since: Date.now() };
  const view = mount();
  try {
    await tick();
    expect(view.host.textContent).toContain('等待可用读取连接，将自动继续');
    expect(view.host.textContent).not.toContain('等待数据库空闲');
  } finally {
    view.close();
  }
});

it('外部类型偏好变更不改变日历范围，重新打开仍统计当前视图全部类型', async () => {
  let view = mount();
  try {
    await tick();
    localStorage.setItem('weq.calendar.kinds', '[]');
    await tick();
    expect(fixture.start).toHaveBeenCalledTimes(1);
    expect(fixture.poll.mock.lastCall?.[0].kinds).toEqual(CALENDAR_SOURCE_ORDER);
    view.close();
    view = mount();
    await tick();
    expect(fixture.start.mock.lastCall?.[0].kinds).toEqual(CALENDAR_SOURCE_ORDER);
    expect(view.host.querySelector('[aria-label="统计内容"]')).toBeNull();
  } finally {
    view.close();
  }
});
it('切换会话类型复用月度任务，迟到的旧筛选结果不会覆盖当前计数', async () => {
  let finishFirstPoll!: (result: typeof state) => void;
  fixture.poll
    .mockImplementationOnce(
      () =>
        new Promise<typeof state>((resolve) => {
          finishFirstPoll = resolve;
        }),
    )
    .mockImplementation(async ({ kinds }) => {
      const count = (kinds.includes('c2c') ? 7 : 0) + (kinds.includes('group') ? 35 : 0);
      const result = snapshot(true);
      result.enabledKinds = kinds;
      result.days.find(({ day }) => day === '2026-11-10')!.count = count;
      return result;
    });
  const view = mount([
    ...defaultTargets,
    { kind: 'c2c', conv: '43', name: '私聊会话', avatar: null, ancestors: [] },
  ]);
  const pick = (label: string) => {
    const option = [...view.host.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(
      (button) => button.textContent === label,
    )!;
    act(() => option.click());
  };
  const showsCount = (count: number) =>
    view.host.querySelector(`[aria-label="2026-11-10，${count} 条消息"]`) !== null;
  try {
    await tick();
    pick('私聊');
    await tick();
    expect(fixture.poll.mock.lastCall?.[0]).toMatchObject({ id: 'job-1', kinds: ['c2c'] });
    expect(showsCount(7)).toBe(true);

    await act(async () => finishFirstPoll(snapshot(true)));
    expect(showsCount(7)).toBe(true);
    expect(showsCount(42)).toBe(false);

    pick('群聊');
    await tick();
    expect(showsCount(35)).toBe(true);
    pick('当前视图全部');
    await tick();
    expect(showsCount(42)).toBe(true);
    expect(fixture.start).toHaveBeenCalledOnce();
    expect(fixture.stop).not.toHaveBeenCalled();
  } finally {
    view.close();
  }
});
it('日历使用连续滚动会话列表，不显示分页入口', async () => {
  const view = mount();
  try {
    await tick();
    expect(view.host.querySelector('[aria-label="会话分页"]')).toBeNull();
    expect(view.host.querySelector('button[aria-label="任务日志"]')).toBeNull();
  } finally {
    view.close();
  }
});
it('后台进行复用当前月份任务，关闭日历不再取消；普通关闭仍停止', async () => {
  const view = mount();
  try {
    await tick();
    expect(view.host.querySelector('[aria-label="重新统计"]')).toBeNull();
    const button = [...view.host.querySelectorAll('button')].find((item) =>
      item.textContent?.includes('后台进行'),
    )!;
    expect(button.disabled).toBe(false);
    act(() => button.click());
    await tick();
    expect(fixture.background).toHaveBeenCalledTimes(1);
    expect(fixture.background.mock.calls[0]?.[0].id).toBe('job-1');
    expect(fixture.invalidateBackgroundTasks).toHaveBeenCalledTimes(1);
  } finally {
    view.close();
  }
  expect(fixture.stop).not.toHaveBeenCalled();
});
it('后台交接失败时显示错误，直接关闭仍然停止任务', async () => {
  fixture.background.mockRejectedValueOnce(new Error('交接失败'));
  const view = mount();
  try {
    await tick();
    const button = [...view.host.querySelectorAll('button')].find((item) =>
      item.textContent?.includes('后台进行'),
    )!;
    act(() => button.click());
    await tick();
    expect(view.host.textContent).toContain('交接失败');
    expect(button.disabled).toBe(false);
    expect(fixture.invalidateBackgroundTasks).not.toHaveBeenCalled();
  } finally {
    view.close();
  }
  expect(fixture.stop).toHaveBeenCalledTimes(1);
});
it('进度和默认展开的日志放在左下，右侧只保留当日会话', async () => {
  const view = mount();
  try {
    await tick();
    const button = view.host.querySelector<HTMLButtonElement>('.weq-exp-detail-tasklog-head')!;
    expect(button.closest('.weq-overview-calendar-left')).not.toBeNull();
    const right = view.host.querySelector('.weq-overview-calendar-conversations')!;
    expect(right.querySelector('[aria-label="统计内容"]')).toBeNull();
    expect(right.querySelector('[aria-label="当天会话列表"]')).not.toBeNull();
    expect(right.querySelector('.weq-overview-calendar-progress')).toBeNull();
    expect(right.querySelector('.weq-exp-detail-tasklog')).toBeNull();
    expect(view.host.querySelectorAll('progress')).toHaveLength(1);
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(fixture.poll.mock.calls.at(-1)?.[0].includeLogs).toBe(true);
    act(() => button.click());
    await tick();
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(fixture.poll.mock.calls.at(-1)?.[0].includeLogs).toBe(false);
    expect(fixture.start).toHaveBeenCalledTimes(1);
  } finally {
    view.close();
  }
});
it('再次点击当前日期不清空已完成的当天会话状态', async () => {
  state = snapshot(true);
  const view = mount();
  try {
    await tick();
    const status = view.host.querySelector(
      '.weq-overview-calendar-conversations p[role="status"]',
    )!;
    expect(status.textContent).toBe('0 个会话');
    act(() =>
      view.host.querySelector<HTMLButtonElement>('[aria-label="2026-11-10，42 条消息"]')!.click(),
    );
    await tick();
    expect(status.textContent).toBe('0 个会话');
  } finally {
    view.close();
  }
});
it('扫描状态和日志连续更新时复用会话数据，不重新渲染列表或改写月历节点', async () => {
  let processed = 0;
  fixture.poll.mockImplementation(async () => ({
    ...structuredClone(state),
    activeScan: {
      day: '2026-11-01',
      kind: 'group',
      progress: { phase: '本地元数据', processed: ++processed, unit: '条元数据' },
    },
    logs: [{ seq: 1, ts: 0, stage: 'group', level: 'info', text: `已处理 ${processed} 条` }],
  }));
  const view = mount();
  const changed = vi.fn();
  let observer: MutationObserver | undefined;
  try {
    await tick();
    const listRenders = vi.mocked(useVirtualizer).mock.calls.length;
    const grid = view.host.querySelector('.weq-density-calendar')!;
    observer = new MutationObserver(changed);
    observer.observe(grid, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true,
    });
    await tick(2500);
    expect(processed).toBeGreaterThan(3);
    expect(view.host.textContent).toContain(`已处理 ${processed} 条`);
    expect(vi.mocked(useVirtualizer).mock.calls.length).toBe(listRenders);
    expect(changed).not.toHaveBeenCalled();
    expect(view.host.querySelector('.weq-density-calendar')).toBe(grid);
    state.days[0]!.count = 123;
    await tick(500);
    expect(grid.textContent).toContain('123+');
    expect(vi.mocked(useVirtualizer).mock.calls.length).toBe(listRenders);
  } finally {
    observer?.disconnect();
    view.close();
  }
});
function mount(
  initialTargets = defaultTargets,
  initialScope: ConversationView = 'all',
  task?: CalendarTaskOpening,
) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const render = (sourceRevision: string, targets = initialTargets, scope = initialScope) =>
    act(() =>
      root.render(
        createElement(ConversationOverviewCalendar, {
          task,
          targets,
          scope,
          query: '',
          ready: true,
          binding: { expectedAccountUin: 'fixture', expectedAccountConfigId: 'fixture' },
          sourceRevision,
          onClose: () => {},
          onLocate: () => {},
        }),
      ),
    );
  render('a');
  return {
    host,
    render,
    close: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

it('从任务打开保存的月份、日期和类型，切月仍沿用原会话范围', async () => {
  const task: CalendarTaskOpening = {
    taskId: 'old-task',
    month: '2026-09',
    day: '2026-09-22',
    targets: [{ kind: 'c2c', conv: '123', name: '任务会话', avatar: null, ancestors: [] }],
    kinds: ['c2c'],
    scopeLabel: '仅已隐藏会话',
  };
  fixture.start.mockResolvedValueOnce({ id: 'existing', background: true, day: task.day });
  fixture.poll.mockResolvedValue(snapshot(true, task.month));
  const view = mount(defaultTargets, 'all', task);
  try {
    await tick();
    expect(view.host.querySelector('h3')?.textContent).toBe('会话日历（仅已隐藏会话）');
    expect(fixture.start.mock.lastCall?.[0]).toMatchObject({ taskId: task.taskId });
    expect(fixture.poll.mock.lastCall?.[0]).toMatchObject({
      id: 'existing',
      day: task.day,
      kinds: task.kinds,
    });
    nextMonth(view.host);
    await tick();
    expect(fixture.start.mock.lastCall?.[0]).toMatchObject({
      month: '2026-10',
      targets: task.targets,
      kinds: task.kinds,
    });
    expect(fixture.stop).not.toHaveBeenCalled();
  } finally {
    view.close();
  }
});

it('切换外部视图时同步更新标题和目标，并停止旧范围任务', async () => {
  const view = mount(defaultTargets, 'regular');
  try {
    await tick();
    const clones: CalendarTarget[] = [
      { kind: 'persona', conv: 'clone-fixture', name: '克隆角色', avatar: null, ancestors: [] },
    ];
    view.render('b', clones, 'clone');
    await tick();
    expect(view.host.querySelector('h3')?.textContent).toBe('会话日历（仅克隆会话）');
    expect(fixture.stop).toHaveBeenCalledWith(expect.objectContaining({ id: 'job-1' }));
    expect(fixture.start).toHaveBeenCalledTimes(2);
    expect(fixture.start.mock.lastCall?.[0].targets).toEqual(clones);
    expect(fixture.poll.mock.lastCall?.[0].kinds).toEqual(CALENDAR_SOURCE_ORDER);
  } finally {
    view.close();
  }
});

it('扫描期间的数据通知不遮住已完成数字，也不陷入等待重新统计', async () => {
  const view = mount();
  try {
    await tick();
    view.render('b');
    await tick(6000);
    const date = view.host.querySelector<HTMLButtonElement>('[aria-label="2026-11-10，42 条消息"]');
    expect(date?.querySelector('small')?.textContent).toBe('42');
    expect(view.host.textContent).not.toContain('等待重新统计');
    expect(fixture.start).toHaveBeenCalledTimes(1);
  } finally {
    view.close();
  }
});
it('会话因新消息重排、头像和名称更新不会重建相同统计范围', async () => {
  const a = defaultTargets[0]!,
    b = { ...a, conv: '43', name: 'second' };
  const view = mount([a, b]);
  try {
    await tick();
    view.render('b', [b, { ...a, name: 'renamed', avatar: 'https://example.invalid/avatar' }]);
    await tick(1000);
    expect(fixture.start).toHaveBeenCalledTimes(1);
    view.render('c', [b]);
    await tick();
    expect(fixture.start).toHaveBeenCalledTimes(2);
  } finally {
    view.close();
  }
});
it('创建任务即传入选中日，而不是先启动月底扫描再等轮询纠正', async () => {
  const view = mount();
  try {
    await tick();
    expect(fixture.start.mock.lastCall?.[0]).toMatchObject({ month: '2026-11', day: '2026-11-10' });
  } finally {
    view.close();
  }
});

it('统计完成后合并一次刷新，刷新期间的新通知不导致整月循环重扫', async () => {
  state = snapshot(true);
  const view = mount();
  try {
    await tick();
    view.render('b');
    await tick();
    state = snapshot(false);
    await tick(5000);
    await tick();
    expect(fixture.start).toHaveBeenCalledTimes(2);
    view.render('c');
    await tick(500);
    state = snapshot(true);
    await tick(15000);
    await tick();
    expect(fixture.start).toHaveBeenCalledTimes(2);
    expect(view.host.textContent).not.toContain('等待重新统计');
  } finally {
    view.close();
  }
});

it('来源暂停时显示具体状态，不等待永远无法完成的整月刷新', async () => {
  state.days[0]!.complete = false;
  state.days[0]!.errors = ['统计已暂停，点击重试'];
  const view = mount();
  try {
    await tick();
    view.render('b');
    await tick(10000);
    expect(view.host.textContent).toContain('统计已暂停，点击重试');
    expect(view.host.textContent).not.toContain('等待重新统计');
    expect(fixture.start).toHaveBeenCalledTimes(1);
  } finally {
    view.close();
  }
});
it('相同内容的目录重新拉取和顺序改变不算更新，实际消息变化才算', () => {
  const rows = [
    { id: 'a', updatedAt: 1, lastMessageTime: 2, preview: 'old', dataUpdatedAt: 100 },
    { id: 'b', updatedAt: 2 },
  ];
  const original = calendarCloneRevision(rows, []);
  expect(
    calendarCloneRevision(
      [...rows].reverse().map((row) => ({ ...row, dataUpdatedAt: 200 })),
      [],
    ),
  ).toBe(original);
  expect(calendarCloneRevision([{ ...rows[0]!, preview: 'new' }, rows[1]!], [])).not.toBe(original);
});

it('助手日历的来源版本只跟随各独立会话内容时间，目录重排不触发重新扫描', () => {
  const rows = [
    { id: 'one', updatedAt: 1 },
    { id: 'two', updatedAt: 2 },
  ];
  const original = calendarAssistantRevision(rows);
  expect(calendarAssistantRevision([...rows].reverse())).toBe(original);
  expect(calendarAssistantRevision([{ ...rows[0]!, updatedAt: 3 }, rows[1]!])).not.toBe(original);
  expect(calendarAssistantRevision([rows[1]!])).not.toBe(original);
});

it('扫描中的数据变更不重开任务，直接关闭后停止且没有轮询或自动重启', async () => {
  const view = mount();
  await tick();
  view.render('b');
  await tick();
  expect(fixture.start).toHaveBeenCalledTimes(1);
  view.close();
  const calls = fixture.poll.mock.calls.length;
  await tick(15000);
  expect(fixture.poll).toHaveBeenCalledTimes(calls);
  expect(fixture.start).toHaveBeenCalledTimes(1);
  expect(fixture.stop).toHaveBeenCalledTimes(1);
});

function nextMonth(host: HTMLElement) {
  act(() => host.querySelector<HTMLButtonElement>('[aria-label="下个月"]')!.click());
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it('切月创建任务期间不把新月份日期发给旧任务', async () => {
  const pending = deferred<{ id: string }>();
  const months = new Map([
    ['job-nov', '2026-11'],
    ['job-dec', '2026-12'],
  ]);
  fixture.start.mockImplementation((input: { month: string }) =>
    input.month === '2026-11' ? Promise.resolve({ id: 'job-nov' }) : pending.promise,
  );
  fixture.poll.mockImplementation(async (input: { id: string; day?: string }) => {
    const taskMonth = months.get(input.id)!;
    if (input.day && !input.day.startsWith(`${taskMonth}-`)) throw new Error('日期不属于当前月份');
    return snapshot(false, taskMonth);
  });
  const view = mount();
  try {
    await tick();
    nextMonth(view.host);
    await tick();
    expect(
      fixture.poll.mock.calls.every(
        ([input]) => !input.day || input.day.startsWith(`${months.get(input.id)}-`),
      ),
    ).toBe(true);
    pending.resolve({ id: 'job-dec' });
    await tick();
    expect(view.host.textContent).not.toContain('日期不属于当前月份');
    expect(fixture.poll.mock.lastCall?.[0]).toMatchObject({ id: 'job-dec', day: '2026-12-01' });
  } finally {
    view.close();
  }
});

it('快速跨年切月时丢弃迟到任务，不重启旧月份轮询', async () => {
  const december = deferred<{ id: string }>(),
    january = deferred<{ id: string }>();
  const months = new Map([
    ['job-nov', '2026-11'],
    ['job-dec', '2026-12'],
    ['job-jan', '2027-01'],
  ]);
  fixture.start.mockImplementation((input: { month: string }) =>
    input.month === '2026-11'
      ? Promise.resolve({ id: 'job-nov' })
      : input.month === '2026-12'
        ? december.promise
        : january.promise,
  );
  fixture.poll.mockImplementation(async (input: { id: string; day?: string }) =>
    snapshot(false, months.get(input.id)!),
  );
  const view = mount();
  try {
    await tick();
    nextMonth(view.host);
    await tick();
    nextMonth(view.host);
    await tick();
    january.resolve({ id: 'job-jan' });
    await tick();
    december.resolve({ id: 'job-dec' });
    await tick();
    expect(fixture.stop).toHaveBeenCalledWith(expect.objectContaining({ id: 'job-dec' }));
    expect(
      fixture.poll.mock.calls.every(
        ([input]) => !input.day || input.day.startsWith(`${months.get(input.id)}-`),
      ),
    ).toBe(true);
    expect(fixture.poll.mock.lastCall?.[0]).toMatchObject({ id: 'job-jan', day: '2027-01-01' });
  } finally {
    view.close();
  }
});

it('会话列表行显示当日最后消息时间与条数，并保留最早定位锚点', async () => {
  const firstAnchorTime = Date.parse('2026-11-10T08:05:00+08:00') / 1000;
  const firstLastTime = Date.parse('2026-11-10T21:43:12+08:00') / 1000;
  const rows: CalendarRow[] = [
    {
      target: defaultTargets[0]!,
      count: 15,
      lastTime: firstLastTime,
      anchor: { id: 'anchor-1', seq: '1', time: firstAnchorTime },
    },
  ];
  const onLocate = vi.fn();
  const actualVirtualizer = vi.mocked(useVirtualizer).getMockImplementation();
  vi.mocked(useVirtualizer).mockImplementation(
    (options) =>
      ({
        getTotalSize: () => options.count * 66,
        getVirtualItems: () =>
          Array.from({ length: options.count }, (_, index) => ({
            key: options.getItemKey?.(index) ?? index,
            index,
            start: index * 66,
            size: 66,
            end: (index + 1) * 66,
            lane: 0,
          })),
      }) as ReturnType<typeof useVirtualizer>,
  );
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        createElement(CalendarConversationList, {
          rows,
          total: 1,
          complete: true,
          busy: false,
          showEmpty: true,
          targets: new Map([['group:42', defaultTargets[0]!]]),
          onLocate,
          onLoadMore: () => {},
        }),
      ),
    );
    const row = host.querySelector<HTMLButtonElement>('.weq-overview-calendar-row')!;
    const timeEl = row.querySelector('time.weq-overview-calendar-time')!;
    expect(timeEl.textContent).toBe('21:43:12');
    expect(timeEl.getAttribute('title')).toBe('2026-11-10 21:43:12（北京时间）');
    expect(timeEl.hasAttribute('tabindex')).toBe(false);
    expect(row.querySelector('.weq-overview-calendar-count')?.textContent).toBe('15 条');
    await act(async () => row.click());
    expect(onLocate).toHaveBeenCalledWith(defaultTargets[0], rows[0]!.anchor);
  } finally {
    if (actualVirtualizer) vi.mocked(useVirtualizer).mockImplementation(actualVirtualizer);
    act(() => root.unmount());
    host.remove();
  }
});

it('个人会话日历固定按仅 TA 群发言统计月历，不在会话筛选栏重扫全群', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const person: PersonCalendarOpening = { uid: 'u_peer', uin: '10002', name: '林同学' };
  const targets: CalendarTarget[] = [
    { kind: 'c2c', conv: 'u_peer', name: '林同学', avatar: null, ancestors: [] },
    { kind: 'group', conv: '42', name: '共同群', avatar: null, ancestors: [] },
  ];
  try {
    await act(async () =>
      root.render(
        createElement(ConversationOverviewCalendar, {
          person,
          targets,
          scope: 'regular',
          ready: true,
          binding: { expectedAccountUin: 'fixture', expectedAccountConfigId: 'fixture' },
          onClose: () => {},
          onLocate: () => {},
        }),
      ),
    );
    await tick();
    expect(host.querySelector('h3')?.textContent).toBe('会话日历（林同学 · 私聊与共同群）');
    expect(fixture.start).toHaveBeenCalledTimes(1);
    expect(fixture.start.mock.lastCall?.[0]).toMatchObject({
      senderFilter: { uid: 'u_peer', uin: '10002' },
    });
    expect(host.querySelector('[aria-label="群聊范围"]')).toBeNull();
    expect(
      [...host.querySelectorAll<HTMLButtonElement>('[role="radio"]')].map((b) => b.textContent),
    ).toEqual(['全部', '私聊', '群聊']);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it('点击当天会话原地展开三栏预览，支持连续切换、群聊范围联动与显式定位跳转', async () => {
  const actualVirtualizer = vi.mocked(useVirtualizer).getMockImplementation();
  vi.mocked(useVirtualizer).mockImplementation(
    (options) =>
      ({
        getTotalSize: () => options.count * 66,
        getVirtualItems: () =>
          Array.from({ length: options.count }, (_, index) => ({
            key: options.getItemKey?.(index) ?? index,
            index,
            start: index * 66,
            size: 66,
            end: (index + 1) * 66,
            lane: 0,
          })),
      }) as ReturnType<typeof useVirtualizer>,
  );
  const targets: CalendarTarget[] = [
    { kind: 'c2c', conv: 'u_peer', name: '林同学', avatar: null, ancestors: [] },
    { kind: 'group', conv: '42', name: '共同群', avatar: null, ancestors: [] },
  ];
  const anchorTime = Date.parse('2026-11-10T09:30:00+08:00') / 1000;
  state = {
    ...snapshot(true),
    rows: [
      {
        target: targets[0]!,
        count: 2,
        anchor: { id: '101', seq: '11', time: anchorTime },
        lastTime: anchorTime,
      },
      {
        target: targets[1]!,
        count: 3,
        anchor: { id: '201', seq: '21', time: anchorTime },
        lastTime: anchorTime,
      },
    ],
    totalRows: 2,
  };
  fixture.dayPreview.mockImplementation(
    async (input: { target: CalendarTarget; senderFilter?: { uid?: string } }) => ({
      mode: 'qq',
      items: [
        {
          kind: input.target.kind === 'group' ? 'group' : 'c2c',
          msgId: input.target.kind === 'group' ? '201' : '101',
          msgSeq: input.target.kind === 'group' ? '21' : '11',
          senderUid: 'u_peer',
          senderUin: '10002',
          sendTime: String(anchorTime),
          elements: [
            {
              type: 'text',
              data: {
                textContent:
                  input.target.kind === 'group'
                    ? input.senderFilter
                      ? '共同群里仅 TA 发言'
                      : '共同群全部消息'
                    : '私聊当天消息',
              },
            },
          ],
        },
      ],
      deletedIds: [],
      hiddenIds: [],
      hasMore: false,
      nextCursor: null,
    }),
  );
  fixture.locate.mockImplementation(
    async (input: {
      target: CalendarTarget;
      anchor: { id: string; seq: string; time: number };
    }) => ({
      target: input.target,
      anchor: input.anchor,
      record: undefined,
    }),
  );
  const onClose = vi.fn();
  const onLocate = vi.fn();
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const previewContext = {
    user: {
      id: 'u_self',
      uid: 'u_self',
      username: '我',
      displayName: '我',
      identityLabel: 'QQ',
      identityValue: 'fixture',
      avatarUrl: null,
    },
    renderers: [],
    conversations: [],
    virtual: [],
    profileByUid: new Map(),
    botUids: new Set<string>(),
    resolveProfiles: () => {},
    groupMembers: () => new Map(),
    resolveGroupMembers: () => {},
  };
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(ConversationOverviewCalendar, {
            person: { uid: 'u_peer', uin: '10002', name: '林同学' },
            targets,
            scope: 'regular',
            ready: true,
            binding: { expectedAccountUin: 'fixture', expectedAccountConfigId: 'fixture' },
            preview: previewContext,
            onClose,
            onLocate,
          }),
        ),
      ),
    );
    await tick();
    const rows = host.querySelectorAll<HTMLButtonElement>('.weq-overview-calendar-row');
    expect(rows).toHaveLength(2);
    expect(host.querySelector('.weq-overview-calendar-preview')).toBeNull();

    // 点击私聊行：不显示群消息范围切换，原地展开三栏预览并定位到当日底部
    await act(async () => rows[0]!.click());
    await tick();
    expect(onClose).not.toHaveBeenCalled();
    expect(onLocate).not.toHaveBeenCalled();
    expect(host.querySelector('.weq-overview-calendar-modal.is-preview-open')).not.toBeNull();
    expect(
      host.querySelector('.weq-overview-calendar-preview [aria-label="群消息范围"]'),
    ).toBeNull();
    expect(rows[0]!.getAttribute('aria-current')).toBe('true');
    expect(host.querySelector('.weq-overview-calendar-preview')?.textContent).toContain(
      '私聊当天消息',
    );

    // 模拟在私聊预览中向上滚动到中间位置（scrollTop = 120），切走后再切回记忆上次位置不回到底部
    const firstScroll = host.querySelector<HTMLDivElement>('.weq-private-preview-scroll')!;
    Object.defineProperty(firstScroll, 'scrollHeight', { value: 1000, configurable: true });
    Object.defineProperty(firstScroll, 'clientHeight', { value: 400, configurable: true });
    firstScroll.scrollTop = 120;
    await act(async () => {
      firstScroll.dispatchEvent(new Event('scroll'));
    });

    // 直接点切共同群行：无需返回即可原地切换到共同群预览，默认携带「仅 TA 发言」过滤且预览头部显示局部范围切换
    await act(async () => rows[1]!.click());
    await tick();
    expect(rows[1]!.getAttribute('aria-current')).toBe('true');
    expect(host.querySelector('.weq-overview-calendar-preview')?.textContent).toContain(
      '共同群里仅 TA 发言',
    );
    expect(
      host.querySelector('.weq-overview-calendar-preview [aria-label="群消息范围"]'),
    ).not.toBeNull();

    // 切回私聊行：恢复上次记录的 scrollTop = 120，而非重置到底部
    await act(async () => rows[0]!.click());
    await tick();
    const restoredScroll = host.querySelector<HTMLDivElement>('.weq-private-preview-scroll')!;
    expect(restoredScroll.scrollTop).toBe(120);

    // 再次切回共同群并在预览头部切换「群全部消息」：仅重拉预览上下文，不重跑月历统计
    const startCallsBeforeToggle = fixture.start.mock.calls.length;
    await act(async () => rows[1]!.click());
    await tick();
    const allGroupOption = [
      ...host.querySelectorAll<HTMLButtonElement>(
        '.weq-overview-calendar-preview [aria-label="群消息范围"] [role="radio"]',
      ),
    ].find((button) => button.textContent === '群全部消息')!;
    await act(async () => allGroupOption.click());
    await tick();
    expect(fixture.start).toHaveBeenCalledTimes(startCallsBeforeToggle);
    expect(host.querySelector('.weq-overview-calendar-preview')?.textContent).toContain(
      '共同群全部消息',
    );
    expect(
      host.querySelector('.weq-overview-calendar-preview .weq-compose-sub')?.textContent,
    ).toContain('群全部消息');

    // 切回私聊再切回共同群：重置回「仅 TA 发言」以匹配会话列表的 TA 发言计数
    await act(async () => rows[0]!.click());
    await tick();
    await act(async () => rows[1]!.click());
    await tick();
    expect(host.querySelector('.weq-overview-calendar-preview')?.textContent).toContain(
      '共同群里仅 TA 发言',
    );

    // 点击「定位会话」才调用 locate 并关闭日历
    const jumpButton = host.querySelector<HTMLButtonElement>('.weq-calendar-preview-jump')!;
    await act(async () => jumpButton.click());
    await tick();
    expect(fixture.locate).toHaveBeenCalledTimes(1);
    expect(onLocate).toHaveBeenCalledWith(
      targets[1],
      { id: '201', seq: '21', time: anchorTime },
      undefined,
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  } finally {
    queryClient.clear();
    if (actualVirtualizer) vi.mocked(useVirtualizer).mockImplementation(actualVirtualizer);
    act(() => root.unmount());
    host.remove();
  }
});
