import { act, createElement } from 'react';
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
  tabActive: true,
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
vi.mock('../src/renderer/src/components/RetainedTabs', () => ({
  useTabActive: () => fixture.tabActive,
}));
vi.mock('../src/renderer/src/components/RetainedTabs.shared', () => ({
  useTabActive: () => fixture.tabActive,
}));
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
  fixture.tabActive = true;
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

function mount(initialTargets = defaultTargets, task?: CalendarTaskOpening) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const render = (sourceRevision: string, knownTargets = initialTargets) =>
    act(() =>
      root.render(
        createElement(ConversationOverviewCalendar, {
          task,
          knownTargets,
          binding: { expectedAccountUin: 'fixture', expectedAccountConfigId: 'fixture' },
          sourceRevision,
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

function prevMonth(host: HTMLElement) {
  act(() => host.querySelector<HTMLButtonElement>('[aria-label="上个月"]')!.click());
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it('全会话日历采用后端瘦契约启动，不传 targets/avatar，且默认排除隐藏与已删并可就地勾选切换', async () => {
  const view = mount();
  try {
    await tick();
    const firstArg = fixture.start.mock.lastCall?.[0];
    expect(firstArg).toMatchObject({
      mode: 'overview',
      month: '2026-11',
      day: '2026-11-10',
      includeHidden: false,
      includeDeleted: false,
      kinds: CALENDAR_SOURCE_ORDER,
    });
    expect(firstArg.targets).toBeUndefined();
    expect(fixture.poll.mock.lastCall?.[0].includeLogs).toBe(false);

    const checkboxes = view.host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    expect(checkboxes).toHaveLength(2);
    act(() => checkboxes[0]!.click());
    await tick();
    expect(fixture.start.mock.lastCall?.[0]).toMatchObject({
      mode: 'overview',
      includeHidden: true,
      includeDeleted: false,
    });
  } finally {
    view.close();
  }
});

it('启动失败时日历格、进度条和右栏全部退出加载态，展示可读错误、折叠技术详情与一键重试', async () => {
  const validationErr = Object.assign(new Error('请求参数校验未通过，请重试或更新应用后再试。'), {
    data: {
      technicalDetails: {
        kind: 'validation' as const,
        code: 'BAD_REQUEST',
        summary: '字段：month · 原因：Invalid',
        raw: '[{"code":"invalid_string"}]',
      },
    },
  });
  fixture.start.mockRejectedValueOnce(validationErr);
  const view = mount();
  try {
    await tick();
    expect(view.host.textContent).toContain('统计失败');
    expect(view.host.textContent).toContain('请求参数校验未通过');
    expect(view.host.textContent).not.toContain('正在统计当天会话');
    expect(view.host.textContent).not.toContain('准备中');
    expect(view.host.querySelector('.weq-task-progress-track.is-failed')).not.toBeNull();
    // 11-10 格子不再卡在省略号
    const todayCell = view.host.querySelector<HTMLButtonElement>('[aria-label^="2026-11-10"]');
    expect(todayCell?.querySelector('small')?.textContent).toBe('');
    // 技术详情默认折叠，点击展开
    expect(view.host.querySelector('pre')).toBeNull();
    const toggle = view.host.querySelector<HTMLButtonElement>('.weq-inline-alert-tech-toggle')!;
    act(() => toggle.click());
    expect(view.host.querySelector('pre')?.textContent).toContain('invalid_string');

    // 点击重试按钮可重新发起 start 并恢复正常状态
    const retryBtn = view.host.querySelector<HTMLButtonElement>(
      '.weq-error-state .weq-inline-alert-btn',
    )!;
    act(() => retryBtn.click());
    await tick();
    expect(fixture.start).toHaveBeenCalledTimes(2);
    expect(view.host.textContent).not.toContain('请求参数校验未通过');
  } finally {
    view.close();
  }
});

it('年份范围收紧至 1999~今年、当月禁用下个月按钮，且月初（1~3 日）提供查看上个月快捷入口', async () => {
  vi.setSystemTime(new Date('2027-01-01T12:00:00+08:00'));
  state = snapshot(true, '2027-01');
  const view = mount();
  try {
    await tick();
    const nextBtn = view.host.querySelector<HTMLButtonElement>('[aria-label="下个月"]')!;
    expect(nextBtn.disabled).toBe(true);
    // 年份下拉不包含未来年 2028
    expect(view.host.textContent).not.toContain('2028');
    // 月初 1 月 1 日提供「查看上个月」按钮，点击切到 2026-12
    const prevShortcut = [...view.host.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('查看上个月'),
    )!;
    expect(prevShortcut).toBeTruthy();
    state = snapshot(true, '2026-12');
    act(() => prevShortcut.click());
    await tick();
    expect(fixture.start.mock.lastCall?.[0]).toMatchObject({ month: '2026-12', day: '2026-12-01' });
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
    fixture.tabActive = true;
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

it('切换会话来源复用月度任务，迟到的旧筛选结果不会覆盖当前计数', async () => {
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
    expect(fixture.poll.mock.lastCall?.[0]).toMatchObject({
      id: 'job-1',
      kinds: ['c2c', 'dataline'],
    });
    expect(showsCount(7)).toBe(true);

    await act(async () => finishFirstPoll(snapshot(true)));
    expect(showsCount(7)).toBe(true);
    expect(showsCount(42)).toBe(false);

    pick('群聊');
    await tick();
    expect(showsCount(35)).toBe(true);
    pick('全部');
    await tick();
    expect(showsCount(42)).toBe(true);
    expect(fixture.start).toHaveBeenCalledOnce();
    expect(fixture.stop).not.toHaveBeenCalled();
  } finally {
    view.close();
  }
});

it('保留标签页切换失活（active: true -> false）时自动转后台，而不是调用 stop 取消扫描', async () => {
  const view = mount();
  try {
    await tick();
    fixture.tabActive = false;
    view.render('a');
    await tick();
    expect(fixture.background).toHaveBeenCalledWith(expect.objectContaining({ id: 'job-1' }));
    expect(fixture.stop).not.toHaveBeenCalled();
  } finally {
    view.close();
  }
});

it('主屏不显示任务日志和手动后台进行按钮；扫描中离开页面自动转入后台，完成后离开直接收尾', async () => {
  const view = mount();
  await tick();
  expect(view.host.querySelector('.weq-task-log-disclosure')).toBeNull();
  expect(view.host.textContent).not.toContain('后台进行');
  view.close();
  await tick();
  expect(fixture.background).toHaveBeenCalledWith(expect.objectContaining({ id: 'job-1' }));
  expect(fixture.stop).not.toHaveBeenCalled();

  fixture.background.mockClear();
  fixture.stop.mockClear();
  state = snapshot(true);
  const completedView = mount();
  await tick();
  completedView.close();
  await tick();
  expect(fixture.background).not.toHaveBeenCalled();
  expect(fixture.stop).toHaveBeenCalledTimes(1);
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

it('扫描状态连续更新时复用会话数据，不重新渲染列表或改写月历节点', async () => {
  let processed = 0;
  fixture.poll.mockImplementation(async () => ({
    ...structuredClone(state),
    activeScan: {
      day: '2026-11-01',
      kind: 'group',
      progress: { phase: '本地元数据', processed: ++processed, unit: '条元数据' },
    },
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
    expect(view.host.textContent).toContain(`已处理 ${processed} 条元数据`);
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

it('从任务打开保存的月份、日期和类型，切月沿用原筛选', async () => {
  const task: CalendarTaskOpening = {
    mode: 'overview',
    taskId: 'old-task',
    month: '2026-10',
    day: '2026-10-22',
    kinds: ['c2c'],
    includeHidden: true,
    includeDeleted: false,
    scopeLabel: '全会话（含隐藏）',
  };
  fixture.start.mockResolvedValueOnce({ id: 'existing', background: true, day: task.day });
  fixture.poll.mockResolvedValue(snapshot(true, task.month));
  const view = mount(defaultTargets, task);
  try {
    await tick();
    expect(view.host.textContent).toContain('任务范围：全会话（含隐藏）');
    expect(fixture.start.mock.lastCall?.[0]).toMatchObject({ mode: 'task', taskId: task.taskId });
    expect(fixture.poll.mock.lastCall?.[0]).toMatchObject({
      id: 'existing',
      day: task.day,
      kinds: task.kinds,
    });
    prevMonth(view.host);
    await tick();
    expect(fixture.start.mock.lastCall?.[0]).toMatchObject({
      mode: 'overview',
      month: '2026-09',
      kinds: task.kinds,
      includeHidden: true,
    });
    expect(fixture.stop).not.toHaveBeenCalled();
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

it('前端 knownTargets 重排或头像变化不会触发后端重开任务', async () => {
  const a = defaultTargets[0]!,
    b = { ...a, conv: '43', name: 'second' };
  const view = mount([a, b]);
  try {
    await tick();
    view.render('b', [
      b,
      { ...a, name: 'renamed', avatar: 'data:image/svg+xml,' + 'a'.repeat(3500) },
    ]);
    await tick(1000);
    expect(fixture.start).toHaveBeenCalledTimes(1);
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
    fixture.tabActive = true;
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

it('切月创建任务期间不把新月份日期发给旧任务，快速切月丢弃迟到任务', async () => {
  const oct = deferred<{ id: string }>(),
    sep = deferred<{ id: string }>();
  const months = new Map([
    ['job-nov', '2026-11'],
    ['job-oct', '2026-10'],
    ['job-sep', '2026-09'],
  ]);
  fixture.start.mockImplementation((input: { month: string }) =>
    input.month === '2026-11'
      ? Promise.resolve({ id: 'job-nov' })
      : input.month === '2026-10'
        ? oct.promise
        : sep.promise,
  );
  fixture.poll.mockImplementation(async (input: { id: string; day?: string }) => {
    const taskMonth = months.get(input.id)!;
    if (input.day && !input.day.startsWith(`${taskMonth}-`)) throw new Error('日期不属于当前月份');
    return snapshot(false, taskMonth);
  });
  const view = mount();
  try {
    await tick();
    prevMonth(view.host);
    await tick();
    prevMonth(view.host);
    await tick();
    sep.resolve({ id: 'job-sep' });
    await tick();
    oct.resolve({ id: 'job-oct' });
    await tick();
    expect(fixture.stop).toHaveBeenCalledWith(expect.objectContaining({ id: 'job-oct' }));
    expect(
      fixture.poll.mock.calls.every(
        ([input]) => !input.day || input.day.startsWith(`${months.get(input.id)}-`),
      ),
    ).toBe(true);
    expect(fixture.poll.mock.lastCall?.[0]).toMatchObject({ id: 'job-sep', day: '2026-09-01' });
  } finally {
    view.close();
  }
});

it('会话列表行显示当日最后消息时间与条数，并本地补全数据线与小Q助手头像', async () => {
  const firstAnchorTime = Date.parse('2026-11-10T08:05:00+08:00') / 1000;
  const firstLastTime = Date.parse('2026-11-10T21:43:12+08:00') / 1000;
  const rows: CalendarRow[] = [
    {
      target: { kind: 'dataline', conv: 'u_phone', name: '我的手机', avatar: null, ancestors: [] },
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
          targets: new Map(),
          onLocate,
          onLoadMore: () => {},
        }),
      ),
    );
    const row = host.querySelector<HTMLButtonElement>('.weq-overview-calendar-row')!;
    const img = row.querySelector<HTMLImageElement>('img');
    expect(img?.getAttribute('src')).toMatch(/^data:image\/svg\+xml,/);
    const timeEl = row.querySelector('time.weq-overview-calendar-time')!;
    expect(timeEl.textContent).toBe('21:43:12');
    expect(row.querySelector('.weq-overview-calendar-count')?.textContent).toBe('15 条');
    await act(async () => row.click());
    expect(onLocate).toHaveBeenCalledWith(rows[0]!.target, rows[0]!.anchor);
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
  try {
    await act(async () =>
      root.render(
        createElement(ConversationOverviewCalendar, {
          person,
          binding: { expectedAccountUin: 'fixture', expectedAccountConfigId: 'fixture' },
          onLocate: () => {},
        }),
      ),
    );
    await tick();
    expect(host.textContent).toContain('林同学，私聊与共同群');
    expect(fixture.start).toHaveBeenCalledTimes(1);
    expect(fixture.start.mock.lastCall?.[0]).toMatchObject({
      mode: 'person',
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
    async (input: { target: { kind: string; conv: string }; senderFilter?: { uid?: string } }) => ({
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
      target: { kind: CalendarTarget['kind']; conv: string; name: string };
      anchor: { id: string; seq: string; time: number };
    }) => ({
      target: { ...input.target, avatar: null, ancestors: [] },
      anchor: input.anchor,
      record: undefined,
    }),
  );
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
            knownTargets: targets,
            binding: { expectedAccountUin: 'fixture', expectedAccountConfigId: 'fixture' },
            preview: previewContext,
            onLocate,
          }),
        ),
      ),
    );
    await tick();
    const rows = host.querySelectorAll<HTMLButtonElement>('.weq-overview-calendar-row');
    expect(rows).toHaveLength(2);
    expect(host.querySelector('.weq-overview-calendar-preview')).toBeNull();

    await act(async () => rows[0]!.click());
    await tick();
    expect(onLocate).not.toHaveBeenCalled();
    expect(host.querySelector('.weq-overview-calendar.is-preview-open')).not.toBeNull();
    expect(
      host.querySelector('.weq-overview-calendar-preview [aria-label="群消息范围"]'),
    ).toBeNull();
    expect(rows[0]!.getAttribute('aria-current')).toBe('true');
    expect(host.querySelector('.weq-overview-calendar-preview')?.textContent).toContain(
      '私聊当天消息',
    );

    const firstScroll = host.querySelector<HTMLDivElement>('.weq-private-preview-scroll')!;
    Object.defineProperty(firstScroll, 'scrollHeight', { value: 1000, configurable: true });
    Object.defineProperty(firstScroll, 'clientHeight', { value: 400, configurable: true });
    firstScroll.scrollTop = 120;
    await act(async () => {
      firstScroll.dispatchEvent(new Event('scroll'));
    });

    await act(async () => rows[1]!.click());
    await tick();
    expect(rows[1]!.getAttribute('aria-current')).toBe('true');
    expect(host.querySelector('.weq-overview-calendar-preview')?.textContent).toContain(
      '共同群里仅 TA 发言',
    );
    expect(
      host.querySelector('.weq-overview-calendar-preview [aria-label="群消息范围"]'),
    ).not.toBeNull();

    await act(async () => rows[0]!.click());
    await tick();
    const restoredScroll = host.querySelector<HTMLDivElement>('.weq-private-preview-scroll')!;
    expect(restoredScroll.scrollTop).toBe(120);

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

    await act(async () => rows[0]!.click());
    await tick();
    await act(async () => rows[1]!.click());
    await tick();
    const jumpButton = host.querySelector<HTMLButtonElement>('.weq-calendar-preview-jump')!;
    await act(async () => jumpButton.click());
    await tick();
    expect(fixture.locate).toHaveBeenCalledTimes(1);
    expect(onLocate).toHaveBeenCalledWith(
      targets[1],
      { id: '201', seq: '21', time: anchorTime },
      undefined,
    );
  } finally {
    queryClient.clear();
    if (actualVirtualizer) vi.mocked(useVirtualizer).mockImplementation(actualVirtualizer);
    act(() => root.unmount());
    host.remove();
  }
});
