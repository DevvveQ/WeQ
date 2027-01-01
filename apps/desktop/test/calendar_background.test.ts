import { emitAccountClosing } from '../src/main/context/account_runtime';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  conversationCalendarRouter,
  restoreCalendarTasks,
  removeCalendarTask,
} from '../src/main/ipc/routers/conversation_calendar';
import { backgroundTasks } from '../src/main/background_tasks';
import { taskArchiveStore } from '../src/main/task_archive';
import { backgroundResult } from '../src/shared/task_archive';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { waitForCalendarWrites } from '@weq/service/conversation-calendar-store';

const fixture = vi.hoisted(() => ({
  session: {
    context: { uin: 'fixture' },
    selfUid: 'u_self',
    msgDbPath: '/fixture/messages.db',
    uidMap: {
      uidByUin: vi.fn<(uin: bigint) => string | undefined>(() => undefined),
      uinByUid: vi.fn<(uid: string) => bigint | undefined>(() => undefined),
      sortNoByUid: vi.fn<(uid: string) => bigint | undefined>(() => undefined),
    },
    groupMsgs: {
      listBySeqsInPartition: vi.fn(
        async () =>
          [] as Array<{
            msgId: bigint;
            msgSeq: bigint;
            sendTime: bigint;
            msgRandom: bigint;
            senderUid: string;
          }>,
      ),
    },
    c2cMsgs: {
      listBySeqsInPartition: vi.fn(
        async () =>
          [] as Array<{
            msgId: bigint;
            msgSeq: bigint;
            sendTime: bigint;
            msgRandom: bigint;
            senderUid: string;
          }>,
      ),
    },
    datalineMsgs: {
      listBySeqsInPartition: vi.fn(
        async () =>
          [] as Array<{
            msgId: bigint;
            msgSeq: bigint;
            sendTime: bigint;
            msgRandom: bigint;
            senderUid: string;
          }>,
      ),
    },
  },
  root: undefined as string | undefined,
  read: vi.fn(),
  browseDay: vi.fn(),
  recentContacts: vi.fn(
    async () =>
      [] as Array<{
        chatType: number;
        targetUid: string;
        targetRemark?: string;
        targetDisplayName?: string;
        targetGroupNick?: string;
      }>,
  ),
  hiddenSessions: vi.fn(
    async () =>
      [] as Array<{
        chatType: number;
        targetUid: string;
        targetUin?: string;
        resolvable: boolean;
      }>,
  ),
  deletedSessions: vi.fn(
    async () =>
      [] as Array<{
        chatType: number;
        targetUid: string;
        resolvable: boolean;
      }>,
  ),
  hasCalendarCache: vi.fn(() => false),
  calendarConversations: vi.fn(async () => [] as string[]),
  calendarPage: vi.fn(async () => [] as Array<Record<string, unknown>>),
  listOfficialDay: vi.fn(async () => ({ items: [], hasMore: false, nextCursor: null })),
  listGuildDay: vi.fn(async () => ({ items: [], hasMore: false, nextCursor: null })),
  listPersonaSessions: vi.fn(() => [] as Array<{ id: string }>),
  getPersonaConversation: vi.fn(
    () => [] as Array<{ id: string; role: 'user' | 'assistant'; text: string; ts: number }>,
  ),
  getPersonaSessionConversation: vi.fn(
    () => [] as Array<{ id: string; role: 'user' | 'assistant'; text: string; ts: number }>,
  ),
  listUserGroupCodes: vi.fn(async () => [] as string[]),
  listAllGroups: vi.fn(
    async () => [] as Array<{ groupCode: bigint; groupName: string; remark: string }>,
  ),
  calendarSenderGroups: vi.fn(async () => [] as string[]),
  commonRelationships: vi.fn(async () => ({
    groups: [] as Array<{ groupCode: string; name?: string }>,
  })),
}));
vi.mock('../src/main/context/app_context', () => ({
  accountRuntimeCacheRoot: () => fixture.root,
  getAppContext: () => ({
    account: fixture.session,
    services: {
      accountConfig: { getRecord: () => ({ configId: 'live' }) },
      recentContacts: { getRecentContact: fixture.recentContacts },
      hiddenSessions: { listHiddenSessions: fixture.hiddenSessions },
      deletedSessions: { listDeletedSessions: fixture.deletedSessions },
      msgs: {
        getHiddenDeletedMsgIds: () => [],
        getDeletedMsgIds: () => [],
        browseDay: fixture.browseDay,
      },
      officialAccount: {
        listAccounts: async () => [],
        listDayMessages: fixture.listOfficialDay,
      },
      serviceAccount: {
        listAccounts: async () => [],
        listDayMessages: fixture.listOfficialDay,
      },
      guildDirect: {
        listSessions: async () => [],
        listDayMessages: fixture.listGuildDay,
      },
      agentLab: {
        listPersonas: () => [],
        listGroups: () => [],
        listPersonaSessions: fixture.listPersonaSessions,
        getConversation: fixture.getPersonaConversation,
        getPersonaSessionConversation: fixture.getPersonaSessionConversation,
        listGroupSessions: () => [],
        getGroupMessages: () => [],
        getGroupSessionConversation: () => [],
      },
      assistant: {
        listSessions: () => [],
        getConversation: () => [],
      },
      groupInfo: {
        listUserGroupCodes: fixture.listUserGroupCodes,
        listAllGroups: fixture.listAllGroups,
      },
      gapHistory: {
        calendarSenderGroups: fixture.calendarSenderGroups,
        hasCalendarCache: fixture.hasCalendarCache,
        calendarConversations: fixture.calendarConversations,
        calendarPage: fixture.calendarPage,
      },
      accountWrite: {
        commonRelationships: fixture.commonRelationships,
      },
    },
    platform: {
      appDataRoot: () => fixture.root,
      native: { ntHelper: { executeSqlBudgeted: () => [] } },
    },
  }),
}));
vi.mock('@weq/service/conversation-calendar-sources', () => ({
  createCalendarSources: () => [{ kind: 'c2c', count: async () => 0, page: () => fixture.read() }],
  generatedMessages: () => [],
}));
const binding = { expectedAccountUin: 'fixture', expectedAccountConfigId: 'live' };
beforeEach(() => {
  vi.useFakeTimers();
  fixture.session = {
    ...fixture.session,
    uidMap: {
      uidByUin: vi.fn(() => undefined),
      uinByUid: vi.fn(() => undefined),
      sortNoByUid: vi.fn(() => undefined),
    },
  };
  fixture.session.groupMsgs.listBySeqsInPartition.mockReset().mockResolvedValue([]);
  fixture.session.c2cMsgs.listBySeqsInPartition.mockReset().mockResolvedValue([]);
  fixture.session.datalineMsgs.listBySeqsInPartition.mockReset().mockResolvedValue([]);
  fixture.read.mockReset();
  fixture.browseDay.mockReset().mockResolvedValue({ items: [], cursor: null, hasMore: false });
  fixture.recentContacts
    .mockReset()
    .mockResolvedValue([{ chatType: 1, targetUid: '42', targetDisplayName: '测试会话' }]);
  fixture.hiddenSessions.mockReset().mockResolvedValue([]);
  fixture.deletedSessions.mockReset().mockResolvedValue([]);
  fixture.hasCalendarCache.mockReset().mockReturnValue(false);
  fixture.calendarConversations.mockReset().mockResolvedValue([]);
  fixture.calendarPage.mockReset().mockResolvedValue([]);
  fixture.listOfficialDay
    .mockReset()
    .mockResolvedValue({ items: [], hasMore: false, nextCursor: null });
  fixture.listGuildDay
    .mockReset()
    .mockResolvedValue({ items: [], hasMore: false, nextCursor: null });
  fixture.listPersonaSessions.mockReset().mockReturnValue([]);
  fixture.getPersonaConversation.mockReset().mockReturnValue([]);
  fixture.getPersonaSessionConversation.mockReset().mockReturnValue([]);
  fixture.listUserGroupCodes.mockReset().mockResolvedValue([]);
  fixture.listAllGroups.mockReset().mockResolvedValue([]);
  fixture.calendarSenderGroups.mockReset().mockResolvedValue([]);
  fixture.commonRelationships.mockReset().mockResolvedValue({ groups: [] });
});

afterEach(async () => {
  emitAccountClosing(fixture.session as never);
  await waitForCalendarWrites();
  if (fixture.root) await rm(fixture.root, { recursive: true, force: true });
  fixture.root = undefined;
  for (const task of backgroundTasks.snapshot()) {
    backgroundTasks.finish(task.id, 'cancelled');
    backgroundTasks.remove(task.id);
  }
  vi.useRealTimers();
});

it('后台任务重开先恢复原任务，打开详情不扫描，继续后才读取；移除不会重新出现', async () => {
  fixture.root = await mkdtemp(join(tmpdir(), 'weq-calendar-background-'));
  const firstRead = Promise.withResolvers<{ rows: never[]; done: boolean }>();
  fixture.read.mockReturnValueOnce(firstRead.promise).mockResolvedValue({ rows: [], done: true });
  const caller = conversationCalendarRouter.createCaller({});
  const scope = { uin: binding.expectedAccountUin, configId: binding.expectedAccountConfigId };
  const { id } = await caller.start({
    ...binding,
    mode: 'overview',
    month: '2026-10',
    day: '2026-10-10',
    kinds: ['c2c'],
  });
  const { taskId } = await caller.background({ ...binding, id });
  await vi.advanceTimersByTimeAsync(100);
  expect(fixture.read).toHaveBeenCalledOnce();

  // v2 回执只保存瘦意图，不含 targets / avatar
  const files = await readdir(join(fixture.root, 'conversation-calendar'));
  const receiptFile = files.find((name) => name.startsWith('tasks-v2-'))!;
  expect(receiptFile).toBeTruthy();
  const receiptRaw = await readFile(
    join(fixture.root, 'conversation-calendar', receiptFile),
    'utf8',
  );
  expect(receiptRaw).not.toContain('"targets"');
  expect(receiptRaw).not.toContain('"avatar"');

  emitAccountClosing(fixture.session as never);
  firstRead.resolve({ rows: [], done: true });
  await waitForCalendarWrites();
  fixture.session = { ...fixture.session };

  restoreCalendarTasks(scope);
  expect(backgroundTasks.snapshot().find((task) => task.id === taskId)).toMatchObject({
    status: 'paused',
  });
  const taskInput = { ...binding, taskId: taskId! };
  const detail = await caller.task({ ...taskInput, limit: 0 });
  expect(detail.snapshot.controls.month.state).toBe('paused');
  await expect(caller.openTask(taskInput)).resolves.toEqual({
    mode: 'overview',
    month: '2026-10',
    day: '2026-10-10',
    kinds: ['c2c'],
    includeHidden: false,
    includeDeleted: false,
    scopeLabel: '全会话',
  });
  await expect(caller.start({ ...taskInput, mode: 'task' })).resolves.toEqual({
    id: detail.id,
    day: '2026-10-10',
    background: true,
  });
  expect(fixture.read).toHaveBeenCalledOnce();
  await backgroundTasks.act(taskId!, 'resume');
  await vi.runAllTimersAsync();
  expect(fixture.read).toHaveBeenCalledTimes(2);
  const finished = backgroundTasks.snapshot().find((task) => task.id === taskId)!;
  expect(finished.status).toBe('completed');
  expect(removeCalendarTask(finished)).toBe(true);
  expect(backgroundTasks.remove(finished.id)).toBe(true);
  restoreCalendarTasks(scope);
  expect(backgroundTasks.snapshot().some((task) => task.id === taskId)).toBe(false);
});

it('后端目录解析默认排除隐藏与已删除会话，显式勾选开关后才纳入统计范围', async () => {
  const date = '2026-10-08';
  const time = Date.parse(`${date}T12:00:00+08:00`) / 1000;
  fixture.recentContacts.mockResolvedValue([
    { chatType: 1, targetUid: 'u_normal', targetDisplayName: '正常好友' },
    { chatType: 1, targetUid: 'u_resurrected', targetDisplayName: '复活好友' },
    { chatType: 45, targetUid: 'u_ai_bot', targetDisplayName: '小Q助手' },
    { chatType: 1, targetUid: 'u_hidden', targetDisplayName: '隐藏好友' },
    { chatType: 1, targetUid: 'u_deleted', targetDisplayName: '已删好友' },
  ]);
  fixture.hiddenSessions.mockResolvedValue([
    { chatType: 1, targetUid: 'u_hidden', targetUin: '888', resolvable: true },
  ]);
  fixture.deletedSessions.mockResolvedValue([
    { chatType: 1, targetUid: 'u_deleted', resolvable: true },
    { chatType: 1, targetUid: 'u_resurrected', resolvable: false },
  ]);
  fixture.read.mockResolvedValue({
    rows: [
      { conv: 'u_normal', time, anchor: { id: '1', seq: '1', time } },
      { conv: 'u_resurrected', time, anchor: { id: '4', seq: '4', time } },
      { conv: 'u_ai_bot', time, anchor: { id: '5', seq: '5', time } },
      { conv: 'u_hidden', time, anchor: { id: '2', seq: '2', time } },
      { conv: 'u_deleted', time, anchor: { id: '3', seq: '3', time } },
    ],
    done: true,
  });

  const caller = conversationCalendarRouter.createCaller({});
  const normal = await caller.start({ ...binding, mode: 'overview', month: '2026-10', day: date });
  await vi.runAllTimersAsync();
  const normalPoll = await caller.poll({ ...binding, id: normal.id, day: date });
  expect(normalPoll.rows.map((r) => r.target.conv).sort()).toEqual(['u_normal', 'u_resurrected']);

  const withHidden = await caller.start({
    ...binding,
    mode: 'overview',
    month: '2026-10',
    day: date,
    includeHidden: true,
  });
  await vi.runAllTimersAsync();
  const hiddenPoll = await caller.poll({ ...binding, id: withHidden.id, day: date });
  expect(hiddenPoll.rows.map((r) => r.target.conv).sort()).toEqual([
    'u_hidden',
    'u_normal',
    'u_resurrected',
  ]);

  const withAll = await caller.start({
    ...binding,
    mode: 'overview',
    month: '2026-10',
    day: date,
    includeHidden: true,
    includeDeleted: true,
  });
  await vi.runAllTimersAsync();
  const allPoll = await caller.poll({ ...binding, id: withAll.id, day: date });
  expect(allPoll.rows.map((r) => r.target.conv).sort()).toEqual([
    'u_deleted',
    'u_hidden',
    'u_normal',
    'u_resurrected',
  ]);
});

it('重启后从后台任务详情继续，关闭详情后仍完成余下统计', async () => {
  vi.setSystemTime(new Date('2026-11-09T12:00:00+08:00'));
  fixture.root = await mkdtemp(join(tmpdir(), 'weq-calendar-background-resume-'));
  const firstRead = Promise.withResolvers<{ rows: never[]; done: boolean }>();
  const resumedRead = Promise.withResolvers<{ rows: never[]; done: boolean }>();
  fixture.read
    .mockReturnValueOnce(firstRead.promise)
    .mockReturnValueOnce(resumedRead.promise)
    .mockResolvedValue({ rows: [], done: true });
  const caller = conversationCalendarRouter.createCaller({});
  const initial = await caller.start({
    ...binding,
    mode: 'overview',
    month: '2026-11',
    day: '2026-11-08',
  });
  const { taskId } = await caller.background({ ...binding, id: initial.id });
  await vi.advanceTimersByTimeAsync(100);
  emitAccountClosing(fixture.session as never);
  firstRead.resolve({ rows: [], done: true });
  await waitForCalendarWrites();
  fixture.session = { ...fixture.session };
  const restored = await caller.task({ ...binding, taskId, day: '2026-11-07' });
  await caller.control({ ...binding, id: restored.id, scope: 'month', action: 'continue' });
  await vi.advanceTimersByTimeAsync(6000);
  expect(backgroundTasks.snapshot().find((task) => task.id === taskId)?.status).toBe('running');
  resumedRead.resolve({ rows: [], done: true });
  await vi.runAllTimersAsync();
  expect(backgroundTasks.snapshot().find((task) => task.id === taskId)?.status).toBe('completed');
});

it('账号关闭保存后，新账号实例打开同一来源恢复结果，不再调用已完成来源；进度按钮也沿用句柄', async () => {
  fixture.root = await mkdtemp(join(tmpdir(), 'weq-calendar-router-'));
  const date = '2026-10-08',
    time = Date.parse(`${date}T00:00:00+08:00`) / 1000;
  fixture.recentContacts.mockResolvedValue([
    { chatType: 1, targetUid: 'peer', targetDisplayName: '测试' },
    { chatType: 1, targetUid: 'another-peer', targetDisplayName: '另一会话' },
  ]);
  fixture.read.mockResolvedValue({
    rows: [{ conv: 'peer', time, anchor: { id: '1', seq: '1', time } }],
    done: true,
  });
  const caller = conversationCalendarRouter.createCaller({});
  const input = { ...binding, mode: 'overview' as const, month: '2026-10', day: date };
  const first = await caller.start(input);
  await vi.runAllTimersAsync();
  await caller.stop({ ...binding, id: first.id });
  emitAccountClosing(fixture.session as never);
  await waitForCalendarWrites();
  fixture.session = { ...fixture.session };
  const next = await caller.start(input);
  const restored = await caller.poll({ ...binding, id: next.id, day: date });
  expect(restored.rows[0]?.count).toBe(1);
  expect(fixture.read).toHaveBeenCalledTimes(1);
  const retried = await caller.control({
    ...binding,
    id: next.id,
    scope: 'day',
    action: 'retry',
    day: date,
  });
  expect(retried.rows[0]?.count).toBe(1);
  expect((await caller.start(input)).id).toBe(next.id);
  await vi.runAllTimersAsync();
  expect(fixture.read).toHaveBeenCalledTimes(2);
  await caller.stop({ ...binding, id: next.id });
});

it('同月同范围重开复用原统计和后台任务；切换来源选择不创建新任务', async () => {
  fixture.read.mockResolvedValue({ rows: [], done: true });
  const caller = conversationCalendarRouter.createCaller({});
  const input = { ...binding, mode: 'overview' as const, month: '2027-01', day: '2027-01-10' };
  const first = await caller.start(input);
  const task = await caller.background({ ...binding, id: first.id });
  const second = await caller.start({ ...input, day: '2027-01-01', kinds: [] });
  expect(second).toMatchObject({ id: first.id, day: input.day, background: true });
  expect(await caller.background({ ...binding, id: second.id })).toEqual(task);
  expect(backgroundTasks.snapshot()).toHaveLength(1);
  const detail = await caller.task({ ...binding, taskId: task.taskId, includeLogs: true });
  expect(detail).toMatchObject({
    id: first.id,
    month: input.month,
    day: input.day,
    snapshot: { enabledKinds: [], totalRows: 0 },
  });
  expect(detail.snapshot.logs?.length).toBeGreaterThan(0);
});

it('普通关闭再打开仍复用原句柄；账号与月份不混用', async () => {
  fixture.read.mockResolvedValue({ rows: [], done: true });
  const caller = conversationCalendarRouter.createCaller({});
  const input = { ...binding, mode: 'overview' as const, month: '2027-02', day: '2027-02-10' };
  const first = await caller.start(input);
  await caller.stop({ ...binding, id: first.id });
  await vi.runAllTimersAsync();
  const reopened = await caller.start(input);
  expect(reopened.id).toBe(first.id);
  expect((await caller.poll({ ...binding, id: first.id, day: input.day })).cancelled).toBe(false);
  expect((await caller.start({ ...input, month: '2027-03', day: '2027-03-10' })).id).not.toBe(
    first.id,
  );
  await expect(
    caller.task({ ...binding, expectedAccountConfigId: 'other', taskId: crypto.randomUUID() }),
  ).rejects.toThrow('切换');
});

it('打开日历不注册任务，明确后台进行才注册一次；无需续租，切账号立即取消', async () => {
  let release!: (value: { rows: never[]; done: boolean }) => void;
  fixture.read.mockImplementation(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  const caller = conversationCalendarRouter.createCaller({});
  const { id } = await caller.start({
    ...binding,
    mode: 'overview',
    month: '2026-11',
    day: '2026-11-10',
  });
  expect(backgroundTasks.snapshot()).toHaveLength(0);
  const first = await caller.background({ ...binding, id });
  expect(await caller.background({ ...binding, id })).toEqual(first);
  expect(backgroundTasks.snapshot()).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(6000);
  expect(backgroundTasks.snapshot()[0]?.status).toBe('running');
  emitAccountClosing(fixture.session as never);
  expect(backgroundTasks.snapshot()[0]?.status).toBe('cancelled');
  release({ rows: [], done: true });
  await vi.runAllTimersAsync();
  expect(fixture.read).toHaveBeenCalledTimes(1);
  await expect(caller.background({ ...binding, id })).rejects.toThrow('已停止');
  expect(backgroundTasks.snapshot()).toHaveLength(1);
});

it('直接关闭仍取消读取，不生成任务记录', async () => {
  let release!: (value: { rows: never[]; done: boolean }) => void;
  fixture.read.mockImplementation(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  const caller = conversationCalendarRouter.createCaller({});
  const { id } = await caller.start({
    ...binding,
    mode: 'overview',
    month: '2026-11',
    day: '2026-11-10',
  });
  await caller.stop({ ...binding, id });
  release({ rows: [], done: true });
  await vi.runAllTimersAsync();
  expect(backgroundTasks.snapshot()).toHaveLength(0);
  expect(fixture.read).toHaveBeenCalledTimes(1);
});

it('后台统计取消后提供重试，沿用同一任务且拒绝旧账号动作', async () => {
  let release!: (value: { rows: never[]; done: boolean }) => void;
  fixture.read.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  fixture.read.mockResolvedValue({ rows: [], done: true });
  const caller = conversationCalendarRouter.createCaller({});
  const { id } = await caller.start({
    ...binding,
    mode: 'overview',
    month: '2026-04',
    day: '2026-04-10',
  });
  const { taskId } = await caller.background({ ...binding, id });
  await vi.advanceTimersByTimeAsync(100);
  expect(release).toBeDefined();
  await backgroundTasks.act(taskId!, 'stop');
  expect(backgroundTasks.snapshot()[0]?.actions).toContainEqual({ id: 'retry', label: '重试统计' });
  release({ rows: [], done: true });
  await vi.runAllTimersAsync();
  const session = fixture.session;
  fixture.session = { ...session };
  await expect(backgroundTasks.act(taskId!, 'retry')).rejects.toThrow('原账号');
  fixture.session = session;
  await backgroundTasks.act(taskId!, 'retry');
  await vi.runAllTimersAsync();
  expect(backgroundTasks.snapshot()).toHaveLength(1);
  expect(backgroundTasks.snapshot()[0]?.status).toBe('completed');
});

it('已归档的日历任务再次后台进行会注册新任务到当前列表', async () => {
  vi.setSystemTime(new Date('2026-11-09T12:00:00+08:00'));
  fixture.root = await mkdtemp(join(tmpdir(), 'weq-calendar-archived-rebackground-'));
  fixture.read.mockResolvedValue({ rows: [], done: true });
  const caller = conversationCalendarRouter.createCaller({});
  const input = { ...binding, mode: 'overview' as const, month: '2026-11', day: '2026-11-08' };
  const first = await caller.start(input);
  const { taskId: firstTaskId } = await caller.background({ ...binding, id: first.id });
  await vi.runAllTimersAsync();
  const completed = backgroundTasks.snapshot().find((task) => task.id === firstTaskId)!;
  expect(completed.status).toBe('completed');
  taskArchiveStore(fixture.root, 'live').update({
    [`background:host:${firstTaskId}`]: {
      result: backgroundResult(completed),
      archivedAt: Date.now(),
      seen: true,
    },
  });
  const reopened = await caller.start(input);
  const { taskId: secondTaskId } = await caller.background({ ...binding, id: reopened.id });
  await vi.runAllTimersAsync();
  expect(secondTaskId).toBeTruthy();
  expect(secondTaskId).not.toBe(firstTaskId);
  expect(backgroundTasks.snapshot().find((task) => task.id === secondTaskId)?.status).toBe(
    'completed',
  );
});

it('重启恢复后普通打开日历再切月（stop），不会把暂停或已完成的后台任务误标记为已停止', async () => {
  vi.setSystemTime(new Date('2026-11-09T12:00:00+08:00'));
  fixture.root = await mkdtemp(join(tmpdir(), 'weq-calendar-month-switch-stop-'));
  const firstRead = Promise.withResolvers<{ rows: never[]; done: boolean }>();
  fixture.read.mockReturnValueOnce(firstRead.promise).mockResolvedValue({ rows: [], done: true });
  const caller = conversationCalendarRouter.createCaller({});
  const scope = { uin: binding.expectedAccountUin, configId: binding.expectedAccountConfigId };
  const input = { ...binding, mode: 'overview' as const, month: '2026-11', day: '2026-11-08' };

  const first = await caller.start(input);
  const { taskId: pausedTaskId } = await caller.background({ ...binding, id: first.id });
  await vi.advanceTimersByTimeAsync(100);
  emitAccountClosing(fixture.session as never);
  firstRead.resolve({ rows: [], done: true });
  await waitForCalendarWrites();
  fixture.session = { ...fixture.session };
  restoreCalendarTasks(scope);
  expect(backgroundTasks.snapshot().find((task) => task.id === pausedTaskId)?.status).toBe(
    'paused',
  );

  const reopenedPaused = await caller.start(input);
  expect(reopenedPaused.background).toBe(true);
  await caller.stop({ ...binding, id: reopenedPaused.id });
  expect(backgroundTasks.snapshot().find((task) => task.id === pausedTaskId)?.status).toBe(
    'paused',
  );

  await backgroundTasks.act(pausedTaskId!, 'resume');
  await vi.runAllTimersAsync();
  expect(backgroundTasks.snapshot().find((task) => task.id === pausedTaskId)?.status).toBe(
    'completed',
  );
  emitAccountClosing(fixture.session as never);
  await waitForCalendarWrites();
  fixture.session = { ...fixture.session };
  restoreCalendarTasks(scope);

  const dayRead = Promise.withResolvers<{ rows: never[]; done: boolean }>();
  fixture.read.mockReturnValueOnce(dayRead.promise);
  const reopenedCompleted = await caller.start({ ...input, day: '2026-11-09' });
  await caller.poll({ ...binding, id: reopenedCompleted.id, day: '2026-11-09' });
  await caller.stop({ ...binding, id: reopenedCompleted.id });
  dayRead.resolve({ rows: [], done: true });
  await vi.runAllTimersAsync();
  expect(backgroundTasks.snapshot().find((task) => task.id === pausedTaskId)?.status).toBe(
    'completed',
  );
});

it('取消或已归档的后台任务所在月份再次打开并切月时，不触发状态翻转或重新取消', async () => {
  vi.setSystemTime(new Date('2026-11-09T12:00:00+08:00'));
  fixture.root = await mkdtemp(join(tmpdir(), 'weq-calendar-cancelled-month-switch-'));
  const firstRead = Promise.withResolvers<{ rows: never[]; done: boolean }>();
  fixture.read.mockReturnValueOnce(firstRead.promise).mockResolvedValue({ rows: [], done: true });
  const caller = conversationCalendarRouter.createCaller({});
  const scope = { uin: binding.expectedAccountUin, configId: binding.expectedAccountConfigId };
  const input = { ...binding, mode: 'overview' as const, month: '2026-11', day: '2026-11-08' };

  const first = await caller.start(input);
  const { taskId } = await caller.background({ ...binding, id: first.id });
  await vi.advanceTimersByTimeAsync(100);
  await backgroundTasks.act(taskId!, 'stop');
  firstRead.resolve({ rows: [], done: true });
  await vi.runAllTimersAsync();
  expect(backgroundTasks.snapshot().find((task) => task.id === taskId)?.status).toBe('cancelled');

  emitAccountClosing(fixture.session as never);
  await waitForCalendarWrites();
  fixture.session = { ...fixture.session };
  restoreCalendarTasks(scope);
  const observedStatuses: string[] = [];
  const unsubscribe = backgroundTasks.subscribe(() => {
    const current = backgroundTasks.snapshot().find((task) => task.id === taskId);
    if (current) observedStatuses.push(current.status);
  });
  try {
    const reopened = await caller.start(input);
    expect(reopened.background).toBe(false);
    await caller.poll({ ...binding, id: reopened.id, day: '2026-11-09' });
    await caller.stop({ ...binding, id: reopened.id });
    expect(observedStatuses).toEqual([]);
    expect(backgroundTasks.snapshot().find((task) => task.id === taskId)?.status).toBe('cancelled');
  } finally {
    unsubscribe();
  }
});

it('personTargets 合并本地成员、漫游缓存与在线共同群，且带 senderFilter 的日历与全量缓存隔离', async () => {
  fixture.root = await mkdtemp(join(tmpdir(), 'weq-calendar-person-'));
  fixture.session.uidMap.uidByUin.mockImplementation((uin) =>
    uin === 10002n ? 'u_peer' : undefined,
  );
  fixture.recentContacts.mockResolvedValue([
    { chatType: 1, targetUid: 'u_peer', targetDisplayName: '林同学' },
  ]);
  fixture.listUserGroupCodes.mockResolvedValue(['101']);
  fixture.calendarSenderGroups.mockResolvedValue(['102']);
  fixture.listAllGroups.mockResolvedValue([
    { groupCode: 101n, groupName: '本地群', remark: '' },
    { groupCode: 102n, groupName: '', remark: '备注群名' },
  ]);
  fixture.commonRelationships.mockRejectedValue(new Error('offline'));
  const caller = conversationCalendarRouter.createCaller({});
  const resolved = await caller.personTargets({
    ...binding,
    uin: '10002',
    allowOnlineCommon: true,
    knownGroupCodes: ['103'],
  });
  expect(resolved).toEqual({
    uid: 'u_peer',
    uin: '10002',
    groups: [
      { groupCode: '101', name: '本地群' },
      { groupCode: '102', name: '备注群名' },
      { groupCode: '103', name: undefined },
    ],
  });
  expect(fixture.listUserGroupCodes).toHaveBeenCalledWith('u_peer', '10002', true);
  fixture.commonRelationships.mockClear();
  await caller.personTargets({ ...binding, uid: 'u_bot', uin: '20002', allowOnlineCommon: false });
  expect(fixture.commonRelationships).not.toHaveBeenCalled();

  const date = '2026-10-08';
  const time = Date.parse(`${date}T12:00:00+08:00`) / 1000;
  fixture.read.mockResolvedValueOnce({
    rows: [{ conv: 'u_peer', time, anchor: { id: '1', seq: '1', time } }],
    done: true,
  });
  const unfiltered = await caller.start({
    ...binding,
    mode: 'overview',
    month: '2026-10',
    day: date,
  });
  await vi.runAllTimersAsync();
  expect((await caller.poll({ ...binding, id: unfiltered.id, day: date })).rows[0]?.count).toBe(1);

  fixture.read.mockResolvedValueOnce({ rows: [], done: true });
  const filtered = await caller.start({
    ...binding,
    mode: 'person',
    month: '2026-10',
    day: date,
    personName: '林同学',
    senderFilter: { uid: 'u_peer', uin: '10002' },
  });
  expect(filtered.id).not.toBe(unfiltered.id);
  const { taskId } = await caller.background({ ...binding, id: filtered.id });
  await vi.runAllTimersAsync();
  expect(await caller.openTask({ ...binding, taskId: taskId! })).toMatchObject({
    mode: 'person',
    scopeLabel: '林同学，私聊与共同群',
    senderFilter: { uid: 'u_peer', uin: '10002' },
  });
  expect((await caller.poll({ ...binding, id: filtered.id, day: date })).rows).toEqual([]);
});

it('dayPreview 支持群聊本地与漫游缓存从当日最晚向上分页归并，并过滤发言人与多会话克隆记录', async () => {
  const day = '2026-10-08';
  const start = Math.floor(Date.parse(`${day}T00:00:00+08:00`) / 1000);
  const groupTarget = {
    kind: 'group' as const,
    conv: '42',
    name: '共同群',
  };
  const makeLocalGroup = (id: bigint, seq: bigint, sendTime: bigint) => ({
    message: {
      msgId: id,
      msgSeq: seq,
      msgRandom: 0n,
      groupCode: 42n,
      senderUid: 'u_peer',
      senderUin: 10002n,
      sendTime,
      sendType: 0n,
      msgType: 2n,
      subType: 0n,
      elements: [{ type: 'text', data: { textContent: `local-${seq}` } }],
    },
    rowId: String(id),
    time: Number(sendTime),
  });
  fixture.hasCalendarCache.mockReturnValue(true);
  fixture.calendarConversations.mockResolvedValue(['42']);
  fixture.calendarPage.mockResolvedValue([
    {
      msgId: '900',
      msgSeq: '2',
      msgRandom: '11',
      senderUid: 'u_peer',
      senderUin: '10002',
      sendTime: String(start + 120),
      elements: [{ type: 'text', data: { textContent: 'roaming-2' } }],
    },
    {
      msgId: '901',
      msgSeq: '3',
      msgRandom: '12',
      senderUid: 'u_other',
      senderUin: '99999',
      sendTime: String(start + 150),
      elements: [{ type: 'text', data: { textContent: 'other-sender' } }],
    },
  ]);
  fixture.browseDay
    .mockResolvedValueOnce({
      items: [
        makeLocalGroup(200n, 4n, BigInt(start + 180)),
        makeLocalGroup(100n, 1n, BigInt(start + 60)),
      ],
      cursor: { time: start + 60, rowId: '100' },
      hasMore: false,
    })
    .mockResolvedValueOnce({
      items: [makeLocalGroup(100n, 1n, BigInt(start + 60))],
      cursor: { time: start + 60, rowId: '100' },
      hasMore: false,
    });

  const caller = conversationCalendarRouter.createCaller({});
  const first = await caller.dayPreview({
    ...binding,
    target: groupTarget,
    day,
    senderFilter: { uid: 'u_peer', uin: '10002' },
    limit: 2,
  });
  expect(first.mode).toBe('qq');
  if (first.mode === 'qq') {
    expect(first.items.map((item) => item.msgSeq)).toEqual(['2', '4']);
    expect(first.hasMore).toBe(true);
    expect(first.nextCursor).toEqual({
      local: { time: start + 180, rowId: '200' },
      roamingOffset: 1,
    });
  }
  const second = await caller.dayPreview({
    ...binding,
    target: groupTarget,
    day,
    senderFilter: { uid: 'u_peer', uin: '10002' },
    cursor: first.nextCursor ?? undefined,
    limit: 2,
  });
  expect(second.mode).toBe('qq');
  if (second.mode === 'qq') {
    expect(second.items.map((item) => item.msgSeq)).toEqual(['1']);
    expect(second.hasMore).toBe(false);
  }

  fixture.listPersonaSessions.mockReturnValue([{ id: 's1' }]);
  fixture.getPersonaConversation.mockReturnValue([
    { id: 'draft-1', role: 'user', text: '草稿消息', ts: (start + 300) * 1000 },
    { id: 'draft-hidden', role: 'assistant', text: '已隐藏', ts: (start + 310) * 1000 },
  ]);
  fixture.getPersonaSessionConversation.mockReturnValue([
    { id: 's1-1', role: 'assistant', text: '会话消息', ts: (start + 100) * 1000 },
    { id: 'next-day', role: 'user', text: '次日消息', ts: (start + 90_000) * 1000 },
  ]);
  const personaPage = await caller.dayPreview({
    ...binding,
    target: {
      kind: 'persona',
      conv: 'p1',
      name: '克隆体',
      hiddenIds: { draft: ['draft-hidden'] },
    },
    day,
    limit: 10,
  });
  expect(personaPage.mode).toBe('persona');
  if (personaPage.mode === 'persona') {
    expect(personaPage.items.map((item) => [item.id, item.sessionId])).toEqual([
      ['s1-1', 's1'],
      ['draft-1', null],
    ]);
    expect(personaPage.hasMore).toBe(false);
  }
});
