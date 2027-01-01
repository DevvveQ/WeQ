import { classifyChatType, isDatalineUid } from '@weq/codec';
import {
  backgroundResult,
  isTaskArchived,
  observedBackgroundTask,
} from '../../../shared/task_archive';
import { taskArchiveStore } from '../../task_archive';
import { JsonStore, OperationError } from '@weq/service';
import { z } from 'zod/v3';
import {
  createCalendarSources,
  generatedMessages,
} from '@weq/service/conversation-calendar-sources';
import { createHash, randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { CalendarCheckpointStore } from '@weq/service/conversation-calendar-store';
import type { AccountSession } from '@weq/account';
import {
  type CalendarMetadataDb,
  matchesCalendarSender,
  normalizeCalendarSender,
  type CalendarSenderFilter,
  withDatabasePriority,
  withDatabaseReadBudget,
} from '@weq/db';
import {
  CALENDAR_CACHE_BYTES,
  ConversationCalendarJob,
  calendarMonthDays,
  calendarSenderFilterKey,
  calendarToday,
  calendarTargetKey,
  CALENDAR_SOURCE_ORDER,
  type CalendarTarget,
  type CalendarKind,
} from '@weq/service/conversation-calendar';
import {
  getAppContext,
  accountRuntimeCacheRoot,
  type AccountServices,
} from '../../context/app_context';
import { onAccountClosing } from '../../context/account_runtime';
import { procedure, router } from '../trpc';
import { exportAccountBindingInput } from './export_save';
import {
  c2cMsgToWire,
  groupMsgToWire,
  guildDirectMsgToWire,
  type ChatMsgWire,
  type GuildDirectMsgWire,
} from '../serde';
import { withMessageBubbles } from '../message_bubbles';
import { finalizeMessageWires } from '../message_wire_enrichment';
import { roamingMsgToWire } from '../roaming_message_wire';
import {
  mergeRoamingTimeline,
  timelineRowKey,
  type TimelineRow,
} from '@weq/service/roaming-timeline';
import { backgroundTasks } from '../../background_tasks';
import type { BackgroundTask, BackgroundTaskScope } from '../../../shared/background_task';

const calendarKindInput = z.enum([
  'c2c',
  'group',
  'dataline',
  'official',
  'service',
  'guild',
  'persona',
  'cloneGroup',
  'assistant',
]);
const targetRefInput = z.object({
  kind: calendarKindInput,
  conv: z.string().min(1).max(256),
  name: z.string().max(512).default(''),
  hiddenIds: z.record(z.string().max(256), z.array(z.string().max(256)).max(1000)).optional(),
});
const cloneHiddenIdsInput = z
  .record(
    z.string().max(256),
    z.record(z.string().max(256), z.array(z.string().max(256)).max(1000)),
  )
  .optional();
const requestInput = exportAccountBindingInput.extend({ id: z.string().uuid() });
const dayInput = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .optional();
const kindsInput = z.array(calendarKindInput).max(CALENDAR_SOURCE_ORDER.length).optional();
const senderFilterInput = z.object({
  uid: z.string().max(128).optional(),
  uin: z
    .string()
    .regex(/^[1-9]\d{0,19}$/)
    .optional(),
});
const calendarMonthInput = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);
const calendarOverviewStartInput = exportAccountBindingInput.extend({
  mode: z.literal('overview'),
  month: calendarMonthInput,
  day: dayInput,
  kinds: kindsInput,
  includeHidden: z.boolean().default(false),
  includeDeleted: z.boolean().default(false),
  cloneHiddenIds: cloneHiddenIdsInput,
  refresh: z.boolean().default(false),
});
const calendarPersonStartInput = exportAccountBindingInput.extend({
  mode: z.literal('person'),
  month: calendarMonthInput,
  day: dayInput,
  kinds: kindsInput,
  senderFilter: senderFilterInput,
  personName: z.string().max(256).optional(),
  knownGroupCodes: z.array(z.string().max(32)).max(256).optional(),
  allowOnlineCommon: z.boolean().default(false),
  refresh: z.boolean().default(false),
});
const calendarStartRequestInput = z.discriminatedUnion('mode', [
  calendarOverviewStartInput,
  calendarPersonStartInput,
]);
const calendarTaskStartInput = exportAccountBindingInput.extend({
  mode: z.literal('task'),
  taskId: z.string().uuid(),
});
const calendarReceipt = z.object({
  version: z.literal(2),
  id: z.string().uuid(),
  key: z.string(),
  request: calendarStartRequestInput,
  startedAt: z.number(),
  updatedAt: z.number(),
  status: z.enum(['running', 'paused', 'completed', 'cancelled']),
  progress: z.number().optional(),
  note: z.string().optional(),
});
type CalendarStartRequest = z.infer<typeof calendarStartRequestInput>;
type CalendarReceipt = z.infer<typeof calendarReceipt>;
type CalendarReceipts = JsonStore<CalendarReceipt[]>;
const receipts = new WeakMap<AccountSession, CalendarReceipts>();
const restoredSessions = new WeakSet<AccountSession>();
const RECEIPT_LIMIT = 24;
interface Entry {
  loaded: boolean;
  ready?: Promise<void>;
  store?: CalendarCheckpointStore;
  key: string;
  request: CalendarStartRequest;
  taskId?: string;
  day?: string;
  scopeLabel?: string;
  taskKinds?: CalendarKind[];
  senderFilter?: CalendarSenderFilter;
  senderKey?: string;
  retiring?: boolean;
  suppressAbortSync?: boolean;
  receiptStore?: CalendarReceipts;
  job: ConversationCalendarJob;
  session: AccountSession;
  services: AccountServices;
  readers: Map<CalendarKind, CalendarMetadataDb>;
  targets: CalendarTarget[];
}
const sessions = new WeakMap<AccountSession, Map<string, Entry>>();
export async function flushConversationCalendarResults(): Promise<void> {
  const session = getAppContext().account;
  if (!session) return;
  const values = [...(sessions.get(session)?.values() ?? [])];
  for (const value of values) {
    value.retiring = true;
    value.job.cancel();
  }
  await Promise.all(
    values.map(async (value) => {
      await value.ready;
      await value.store?.flush();
    }),
  );
}
function retire(value: Entry | undefined) {
  if (!value) return;
  value.retiring = true;
  value.job.cancel();
  if (value.loaded) void value.store?.flush().catch(() => {});
  else void value.ready?.then(() => value.store?.flush()).catch(() => {});
}
function runJob(value: Entry, day = value.day, retry = false) {
  withDatabasePriority(
    'background',
    () =>
      withDatabaseReadBudget(
        10,
        () => value.job.keepAlive(day, retry),
        (ms) => value.job.observeRead(ms),
        () => value.job.noteWaiting(),
        (state) => value.job.observeState(state),
      ),
    value.job.controller.signal,
  );
}
onAccountClosing((session: AccountSession | null) => {
  if (session) {
    for (const value of sessions.get(session)?.values() ?? []) {
      retire(value);
    }
    for (const record of receipts.get(session)?.data ?? []) backgroundTasks.remove(record.id);
  }
});

function linkedBackgroundTask(value: Pick<Entry, 'taskId'>): BackgroundTask | undefined {
  return value.taskId
    ? backgroundTasks.snapshot().find((task) => task.id === value.taskId)
    : undefined;
}

function isCalendarTaskArchived(
  services: AccountServices,
  task: BackgroundTask | undefined,
): boolean {
  const appDataRoot = getAppContext().platform?.appDataRoot?.();
  const configId = services.accountConfig.getRecord()?.configId;
  return Boolean(
    task &&
      appDataRoot &&
      configId &&
      isTaskArchived(
        taskArchiveStore(appDataRoot, configId).get(`background:host:${task.id}`),
        backgroundResult(task),
      ),
  );
}

function isActiveBackgroundTask(task: BackgroundTask | undefined): boolean {
  return task?.status === 'running' || task?.status === 'paused';
}

function syncTask(value: Entry, reopen = false) {
  if (!value.taskId || value.suppressAbortSync) return;
  const previous = backgroundTasks.snapshot().find((task) => task.id === value.taskId);
  if (!previous) return;
  const snapshot = value.job.snapshot(value.day, 0, true, 0);
  const { completedSources: done, totalSources: total, failedSources: failed } = snapshot.progress;
  const complete = done === total && snapshot.complete && !snapshot.hasPending;
  const status: CalendarReceipt['status'] = complete
    ? 'completed'
    : snapshot.cancelled
      ? value.retiring && value.receiptStore
        ? 'paused'
        : 'cancelled'
      : !snapshot.canRun || snapshot.controls.month.state === 'empty'
        ? 'paused'
        : 'running';
  if (
    !reopen &&
    (previous.status === 'completed' || previous.status === 'cancelled') &&
    status !== previous.status
  )
    return;
  const patch = {
    progress: total ? (done / total) * 100 : 0,
    note:
      snapshot.emptyReason ??
      `已完成 ${done}/${total} 个日期来源${failed ? `，${failed} 个暂停` : ''}`,
    logs: snapshot.logs,
    subtasks: [
      { label: '本月日期来源', done, total, failed },
      ...(snapshot.dayProgress
        ? [
            {
              label: `${value.day} 来源`,
              done: snapshot.dayProgress.completedSources,
              total: snapshot.dayProgress.totalSources,
              failed: 0,
            },
          ]
        : []),
    ],
  };
  let updatedAt = previous.updatedAt;
  if (
    status !== previous.status ||
    (status !== 'running' && patch.progress !== previous.progress)
  ) {
    updatedAt = Math.max(Date.now(), previous.updatedAt + 1);
    const scope = {
      uin: value.session.context.uin,
      configId: value.services.accountConfig.getRecord()?.configId,
    };
    backgroundTasks.project(
      {
        ...previous,
        ...patch,
        status,
        updatedAt,
        statusLabel: status === 'paused' ? '已暂停' : undefined,
      },
      calendarActions(value.session, scope, value.taskId, status),
    );
  } else if (status === 'running') {
    backgroundTasks.update(value.taskId, patch);
    if (!previous.actions.length && previous.scope)
      backgroundTasks.setActions(
        value.taskId,
        calendarActions(value.session, previous.scope, value.taskId, status),
      );
  }
  const record = value.receiptStore?.data.find((item) => item.id === value.taskId);
  if (record && (record.status !== status || value.retiring)) {
    const next = { ...record, status, updatedAt, progress: patch.progress, note: patch.note };
    try {
      value.receiptStore!.replace(
        value.receiptStore!.data.map((item) => (item === record ? next : item)),
        true,
      );
    } catch (error) {
      console.warn('[日历] 后台任务记录保存失败', error);
    }
  }
}

function runInBackground(value: Entry, reopen = false) {
  withDatabasePriority(
    'background',
    () =>
      withDatabaseReadBudget(
        10,
        () => value.job.continueInBackground(value.day),
        (ms) => value.job.observeRead(ms),
        () => value.job.noteWaiting(),
        (state) => value.job.observeState(state),
      ),
    value.job.controller.signal,
  );
  syncTask(value, reopen);
  void value.job.settled().then(() => syncTask(value));
}

function calendarActions(
  session: AccountSession,
  scope: BackgroundTaskScope,
  taskId: string,
  status: CalendarReceipt['status'],
) {
  const open = async () => {
    if (getAppContext().account !== session) throw new Error('请回到原账号继续统计');
    return (
      await openCalendarTask(taskId, {
        expectedAccountUin: scope.uin,
        expectedAccountConfigId: scope.configId,
      })
    )[1];
  };
  if (status === 'running')
    return [
      {
        id: 'pause',
        label: '暂停',
        run: async () => {
          const value = await open();
          value.job.suspend();
          syncTask(value);
          await value.job.settled();
          await value.store?.flush();
        },
      },
      { id: 'stop', label: '停止统计', run: async () => (await open()).job.cancel() },
    ];
  if (status === 'completed') return [];
  return [
    {
      id: status === 'paused' ? 'resume' : 'retry',
      label: status === 'paused' ? '继续' : '重试统计',
      run: async () => {
        const value = await open();
        await value.job.settled();
        if (getAppContext().account !== session) throw new Error('请回到原账号继续统计');
        if (value.job.controller.signal.aborted) {
          value.job.resume();
          value.job.controller.signal.addEventListener('abort', () => syncTask(value), {
            once: true,
          });
        }
        value.job.retryTimedOut();
        value.job.control('month', 'continue');
        runInBackground(value, true);
      },
    },
  ];
}

function current(input: { expectedAccountUin?: string; expectedAccountConfigId?: string }) {
  const ctx = getAppContext();
  if (!ctx.account || !ctx.services || !ctx.platform) throw new Error('账号尚未打开');
  if (
    (input.expectedAccountUin && input.expectedAccountUin !== ctx.account.context.uin) ||
    (input.expectedAccountConfigId &&
      input.expectedAccountConfigId !== ctx.services.accountConfig.getRecord()?.configId)
  )
    throw new Error('账号或数据源已切换');
  return { session: ctx.account, services: ctx.services, native: ctx.platform.native.ntHelper };
}
function calendarReceipts(session: AccountSession, scope: BackgroundTaskScope) {
  const cached = receipts.get(session);
  if (cached) return cached;
  const root = accountRuntimeCacheRoot(getAppContext());
  if (!root || !scope.configId) return undefined;
  const key = createHash('sha256')
    .update(JSON.stringify([scope.uin, scope.configId, resolve(session.msgDbPath)]))
    .digest('hex');
  const store = new JsonStore<CalendarReceipt[]>(
    join(root, 'conversation-calendar', `tasks-v2-${key}.json`),
    () => [],
    {
      normalize: (raw) => z.array(calendarReceipt).max(RECEIPT_LIMIT).parse(raw),
    },
  );
  receipts.set(session, store);
  return store;
}

export function restoreCalendarTasks(scope: BackgroundTaskScope) {
  const ctx = getAppContext();
  const { account: session, services } = ctx;
  if (
    !session ||
    !services ||
    session.context.uin !== scope.uin ||
    !scope.configId ||
    services.accountConfig.getRecord()?.configId !== scope.configId
  )
    return;
  if (restoredSessions.has(session)) return;
  const store = calendarReceipts(session, scope);
  if (!store) return;
  restoredSessions.add(session);
  for (const record of store.data) {
    if (backgroundTasks.snapshot().some((task) => task.id === record.id)) continue;
    const status = record.status === 'running' ? 'paused' : record.status;
    backgroundTasks.project(
      {
        id: record.id,
        kind: 'calendar',
        name: `会话日历 ${record.request.month}`,
        display: { action: '统计会话日历', subject: record.request.month, numericSubject: true },
        scope,
        status,
        statusLabel: status === 'paused' ? '等待继续' : undefined,
        progress: record.progress,
        note: record.note,
        startedAt: record.startedAt,
        updatedAt: record.updatedAt,
        actions: [],
      },
      calendarActions(session, scope, record.id, status),
    );
  }
}

export function removeCalendarTask(task: BackgroundTask) {
  const ctx = getAppContext();
  const scope = task.scope;
  if (
    !scope ||
    ctx.account?.context.uin !== scope.uin ||
    ctx.services?.accountConfig.getRecord()?.configId !== scope.configId
  )
    return false;
  const store = calendarReceipts(ctx.account, scope);
  if (store?.data.some((item) => item.id === task.id))
    store.replace(
      store.data.filter((item) => item.id !== task.id),
      true,
    );
  return true;
}

async function openCalendarTask(
  taskId: string,
  input: { expectedAccountUin?: string; expectedAccountConfigId?: string },
): Promise<[string, Entry]> {
  const { session, services } = current(input);
  const scope = {
    uin: session.context.uin,
    configId: services.accountConfig.getRecord()?.configId,
  };
  restoreCalendarTasks(scope);
  if (
    !backgroundTasks
      .snapshot()
      .some(
        (task) =>
          task.id === taskId &&
          task.scope?.uin === scope.uin &&
          task.scope.configId === scope.configId,
      )
  )
    throw new Error('日历任务已结束');
  const existing = [...(sessions.get(session) ?? [])].find(([, value]) => value.taskId === taskId);
  if (existing) {
    await existing[1].ready;
    if (current(input).session !== session) throw new Error('账号或数据源已切换');
    return existing;
  }
  const record = calendarReceipts(session, scope)?.data.find((item) => item.id === taskId);
  if (!record) throw new Error('日历任务已结束');
  const { id } = await startCalendar(record.request, true, record);
  const value = entry({ ...input, id });
  if (!value.taskId) value.taskId = taskId;
  return [id, value];
}

function entry(input: z.infer<typeof requestInput>): Entry {
  const { session } = current(input);
  const value = sessions.get(session)?.get(input.id);
  if (!value) throw new Error('日历任务已结束，请重新打开日历');
  const cache = sessions.get(session)!;
  cache.delete(input.id);
  cache.set(input.id, value);
  while (
    cache.size > 1 &&
    [...cache.values()].reduce((sum, item) => sum + item.job.memoryBytes, 0) > CALENDAR_CACHE_BYTES
  ) {
    const first = cache.keys().next().value!;
    retire(cache.get(first));
    cache.delete(first);
  }
  return value;
}

async function safeDirectoryList<T>(loader: (() => Promise<T[]> | T[]) | undefined): Promise<T[]> {
  if (!loader) return [];
  try {
    return (await loader()) ?? [];
  } catch {
    return [];
  }
}

async function resolvePersonGroups(
  session: AccountSession,
  services: AccountServices,
  input: {
    expectedAccountUin?: string;
    expectedAccountConfigId?: string;
    uid?: string;
    uin?: string;
    allowOnlineCommon?: boolean;
    knownGroupCodes?: string[];
  },
): Promise<{
  uid: string;
  uin: string;
  groups: Array<{ groupCode: string; name?: string }>;
}> {
  let uid = input.uid?.trim() || '';
  let uin = input.uin?.trim() || '';
  if (!uid && uin === session.context.uin) uid = session.selfUid || '';
  if (!uid && uin && /^[1-9]\d{0,19}$/.test(uin)) uid = session.uidMap.uidByUin(BigInt(uin)) ?? '';
  if (uid && !uin) {
    if (uid === session.selfUid) uin = session.context.uin;
    else {
      const mapped = session.uidMap.uinByUid(uid);
      if (mapped && mapped > 0n) uin = String(mapped);
    }
  }
  if (!uid && !uin) return { uid: '', uin: '', groups: [] };
  const groupNames = new Map<string, string>();
  const [memberCodes, roamingCodes] = await Promise.all([
    services.groupInfo?.listUserGroupCodes
      ? services.groupInfo.listUserGroupCodes(uid, uin, true)
      : Promise.resolve([] as string[]),
    services.gapHistory?.calendarSenderGroups
      ? services.gapHistory.calendarSenderGroups(uid, uin).catch(() => [] as string[])
      : Promise.resolve([] as string[]),
  ]);
  if (current(input).session !== session) throw new Error('账号或数据源已切换');
  const codes = new Set<string>([
    ...memberCodes,
    ...roamingCodes,
    ...(input.knownGroupCodes ?? []).filter((code) => /^[1-9]\d{0,19}$/.test(code)),
  ]);
  if (input.allowOnlineCommon && uin && uin !== session.context.uin && services.accountWrite) {
    try {
      const online = await Promise.race([
        services.accountWrite.commonRelationships(uin, 0, 'attributes'),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 2500)),
      ]);
      if (current(input).session !== session) throw new Error('账号或数据源已切换');
      for (const group of online?.groups ?? []) {
        if (!group.groupCode) continue;
        codes.add(group.groupCode);
        if (group.name) groupNames.set(group.groupCode, group.name);
      }
    } catch (error) {
      if (String(error).includes('账号或数据源已切换')) throw error;
    }
  }
  const codeList = [...codes].filter((code) => /^[1-9]\d{0,19}$/.test(code));
  if (services.groupInfo?.listAllGroups) {
    for (let offset = 0; offset < codeList.length; offset += 500) {
      const chunk = codeList.slice(offset, offset + 500).map((code) => BigInt(code));
      const details = await services.groupInfo.listAllGroups(chunk.length, 0, chunk);
      for (const detail of details) {
        const code = detail.groupCode.toString();
        const label = detail.remark?.trim() || detail.groupName?.trim();
        if (label) groupNames.set(code, label);
      }
    }
  }
  if (current(input).session !== session) throw new Error('账号或数据源已切换');
  return {
    uid,
    uin,
    groups: codeList
      .sort((a, b) => a.localeCompare(b, 'en'))
      .map((groupCode) => ({ groupCode, name: groupNames.get(groupCode) })),
  };
}

function overviewScopeLabel(includeHidden: boolean, includeDeleted: boolean): string {
  if (includeHidden && includeDeleted) return '全会话（含隐藏与已删除）';
  if (includeHidden) return '全会话（含隐藏）';
  if (includeDeleted) return '全会话（含已删除）';
  return '全会话';
}

async function resolveCalendarTargets(
  session: AccountSession,
  services: AccountServices,
  input: CalendarStartRequest,
): Promise<{
  targets: CalendarTarget[];
  senderFilter?: CalendarSenderFilter;
  scopeLabel: string;
}> {
  if (input.mode === 'person') {
    const resolved = await resolvePersonGroups(session, services, {
      expectedAccountUin: input.expectedAccountUin,
      expectedAccountConfigId: input.expectedAccountConfigId,
      uid: input.senderFilter.uid,
      uin: input.senderFilter.uin,
      allowOnlineCommon: input.allowOnlineCommon,
      knownGroupCodes: input.knownGroupCodes,
    });
    const targets: CalendarTarget[] = [];
    const personLabel = input.personName?.trim() || resolved.uin || resolved.uid || '指定联系人';
    if (resolved.uid) {
      targets.push({
        kind: isDatalineUid(resolved.uid) ? 'dataline' : 'c2c',
        conv: resolved.uid,
        name: personLabel,
        avatar: null,
        ancestors: [],
      });
    }
    for (const group of resolved.groups) {
      targets.push({
        kind: 'group',
        conv: group.groupCode,
        name: group.name?.trim() || group.groupCode,
        avatar: null,
        ancestors: [],
      });
    }
    const senderFilter = normalizeCalendarSender({
      uid: resolved.uid || input.senderFilter.uid,
      uin: resolved.uin || input.senderFilter.uin,
    });
    return {
      targets,
      senderFilter,
      scopeLabel: `${personLabel}，私聊与共同群`,
    };
  }

  const [
    recentRows,
    hiddenRows,
    deletedRows,
    officialRows,
    serviceRows,
    guildRows,
    personas,
    cloneGroups,
    assistantSessions,
  ] = await Promise.all([
    safeDirectoryList(
      services.recentContacts?.getRecentContact
        ? () =>
            services.recentContacts.getRecentContact(-1, 0, {
              summaryOnly: true,
              excludeChatTypes: [103, 118],
            })
        : undefined,
    ),
    safeDirectoryList(
      services.hiddenSessions?.listHiddenSessions
        ? () => services.hiddenSessions.listHiddenSessions()
        : undefined,
    ),
    safeDirectoryList(
      services.deletedSessions?.listDeletedSessions
        ? () => services.deletedSessions.listDeletedSessions()
        : undefined,
    ),
    safeDirectoryList(
      services.officialAccount?.listAccounts
        ? () => services.officialAccount.listAccounts()
        : undefined,
    ),
    safeDirectoryList(
      services.serviceAccount?.listAccounts
        ? () => services.serviceAccount.listAccounts()
        : undefined,
    ),
    safeDirectoryList(
      services.guildDirect?.listSessions ? () => services.guildDirect.listSessions() : undefined,
    ),
    safeDirectoryList(
      services.agentLab?.listPersonas ? () => services.agentLab.listPersonas() : undefined,
    ),
    safeDirectoryList(
      services.agentLab?.listGroups ? () => services.agentLab.listGroups() : undefined,
    ),
    safeDirectoryList(
      services.assistant?.listSessions ? () => services.assistant.listSessions() : undefined,
    ),
  ]);
  if (current(input).session !== session) throw new Error('账号或数据源已切换');

  const hiddenKeys = new Set<string>();
  for (const row of hiddenRows) {
    if (!row.targetUid || !row.resolvable) continue;
    const kind = classifyChatType(row.chatType) === 'group' ? 'group' : 'c2c';
    hiddenKeys.add(`${kind}:${row.targetUid}`);
  }
  const deletedKeys = new Set<string>();
  for (const row of deletedRows) {
    if (!row.targetUid || !row.resolvable) continue;
    const kind = classifyChatType(row.chatType) === 'group' ? 'group' : 'c2c';
    deletedKeys.add(`${kind}:${row.targetUid}`);
  }

  const byKey = new Map<string, CalendarTarget>();
  const addTarget = (target: CalendarTarget) => {
    const key = calendarTargetKey(target);
    if (!byKey.has(key)) byKey.set(key, target);
  };

  for (const row of recentRows) {
    if (!row.targetUid) continue;
    const classified = classifyChatType(row.chatType);
    const kind: CalendarKind | null =
      classified === 'direct'
        ? 'c2c'
        : classified === 'group'
          ? 'group'
          : classified === 'dataline'
            ? 'dataline'
            : null;
    if (!kind) continue;
    const key = `${kind}:${row.targetUid}`;
    if (!input.includeHidden && hiddenKeys.has(key)) continue;
    if (!input.includeDeleted && deletedKeys.has(key)) continue;
    addTarget({
      kind,
      conv: row.targetUid,
      name:
        row.targetRemark?.trim() ||
        row.targetDisplayName?.trim() ||
        row.targetGroupNick?.trim() ||
        row.targetUid,
      avatar: null,
      ancestors: [],
    });
  }

  if (input.includeHidden) {
    for (const row of hiddenRows) {
      if (!row.targetUid || !row.resolvable) continue;
      const kind: CalendarKind = classifyChatType(row.chatType) === 'group' ? 'group' : 'c2c';
      addTarget({
        kind,
        conv: row.targetUid,
        name: row.targetUin || row.targetUid,
        avatar: null,
        ancestors: [],
      });
    }
  }

  if (input.includeDeleted) {
    for (const row of deletedRows) {
      if (!row.targetUid || !row.resolvable) continue;
      const kind: CalendarKind = classifyChatType(row.chatType) === 'group' ? 'group' : 'c2c';
      addTarget({
        kind,
        conv: row.targetUid,
        name: row.targetUid,
        avatar: null,
        ancestors: [],
      });
    }
  }

  for (const row of officialRows) {
    if (!row.peerUid) continue;
    addTarget({
      kind: 'official',
      conv: row.peerUid,
      name: row.displayName?.trim() || row.peerUid,
      avatar: null,
      ancestors: [],
    });
  }
  for (const row of serviceRows) {
    if (!row.appId) continue;
    addTarget({
      kind: 'service',
      conv: row.appId,
      name: row.displayName?.trim() || row.appId,
      avatar: null,
      ancestors: [],
    });
  }
  for (const row of guildRows) {
    if (!row.nodeId) continue;
    addTarget({
      kind: 'guild',
      conv: row.nodeId,
      name: row.peerNick?.trim() || row.guildName?.trim() || row.nodeId,
      avatar: null,
      ancestors: [],
    });
  }
  for (const persona of personas) {
    if (!persona.id) continue;
    const hiddenIds = input.cloneHiddenIds?.[`persona:${persona.id}`];
    addTarget({
      kind: 'persona',
      conv: persona.id,
      name: persona.name?.trim() || persona.id,
      avatar: null,
      ancestors: [],
      ...(hiddenIds ? { hiddenIds } : {}),
    });
  }
  for (const group of cloneGroups) {
    if (!group.id) continue;
    const hiddenIds = input.cloneHiddenIds?.[`group:${group.id}`];
    addTarget({
      kind: 'cloneGroup',
      conv: group.id,
      name: group.name?.trim() || group.id,
      avatar: null,
      ancestors: [],
      ...(hiddenIds ? { hiddenIds } : {}),
    });
  }
  for (const item of assistantSessions) {
    if (!item.id) continue;
    addTarget({
      kind: 'assistant',
      conv: item.id,
      name: item.title?.trim() || 'WeQ 助手',
      avatar: null,
      ancestors: [],
    });
  }

  return {
    targets: [...byKey.values()],
    scopeLabel: overviewScopeLabel(input.includeHidden, input.includeDeleted),
  };
}

async function startCalendar(
  input: CalendarStartRequest,
  inspectOnly = false,
  restoredReceipt?: CalendarReceipt,
) {
  const { session, services, native } = current(input);
  const scope = {
    uin: session.context.uin,
    configId: services.accountConfig.getRecord()?.configId,
  };
  restoreCalendarTasks(scope);
  const receiptStore = calendarReceipts(session, scope);
  if (input.day && !calendarMonthDays(input.month).some((value) => value.day === input.day))
    throw new OperationError('日期不属于当前月份', 'expected');
  let cache = sessions.get(session);
  if (!cache) {
    cache = new Map();
    sessions.set(session, cache);
  }
  const resolved = await resolveCalendarTargets(session, services, input);
  const unique = resolved.targets;
  const visibility = (target: CalendarTarget) =>
    Object.entries(target.hiddenIds ?? {})
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, ids]) => [key, [...ids].sort()]);
  const senderFilter = resolved.senderFilter;
  const senderKey = calendarSenderFilterKey(senderFilter);
  const key = JSON.stringify([
    input.mode,
    input.month,
    ...(input.mode === 'overview' ? [input.includeHidden, input.includeDeleted] : []),
    unique
      .map((target) => [calendarTargetKey(target), visibility(target)])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    ...(senderKey ? [senderKey] : []),
  ]);
  const receiptKey = createHash('sha256').update(key).digest('hex');
  const receipt = restoredReceipt ?? receiptStore?.data.find((item) => item.key === receiptKey);
  const receiptTask = receipt
    ? backgroundTasks.snapshot().find((task) => task.id === receipt.id)
    : undefined;
  const receiptArchived = isCalendarTaskArchived(services, receiptTask);
  const attachReceipt = Boolean(
    receipt &&
      (inspectOnly || (receiptTask && !receiptArchived && receiptTask.status !== 'cancelled')),
  );
  const existing = [...cache].find(([, value]) => value.key === key);
  if (existing) {
    const [id, value] = existing;
    await value.ready;
    if (current(input).session !== session) throw new Error('账号或数据源已切换');
    const task = linkedBackgroundTask(value);
    const archived = isCalendarTaskArchived(value.services, task);
    if (!inspectOnly && (!task || archived || task.status === 'cancelled')) {
      value.taskId = undefined;
      value.job.leaveBackground();
    }
    const activeTask =
      !inspectOnly && Boolean(value.taskId) && !archived && isActiveBackgroundTask(task);
    const status = value.taskId ? task?.status : undefined;
    if (!value.taskId) {
      value.scopeLabel = resolved.scopeLabel;
      value.request = input;
    }
    if (inspectOnly || (!input.refresh && status === 'paused')) {
      if (!inspectOnly && input.kinds) value.job.setKinds(input.kinds);
      return { id, day: value.day, background: value.job.inBackground || activeTask };
    }
    if (input.refresh) {
      value.suppressAbortSync = true;
      try {
        value.job.cancel();
      } finally {
        value.suppressAbortSync = false;
      }
    }
    if (value.job.controller.signal.aborted) {
      await value.job.settled();
      current(input);
      value.job.resume();
      value.job.controller.signal.addEventListener('abort', () => syncTask(value), {
        once: true,
      });
    }
    if (input.refresh) value.job.invalidate();
    value.job.retryTimedOut();
    value.job.setKinds(input.kinds ?? [...CALENDAR_SOURCE_ORDER]);
    runJob(value, value.day);
    syncTask(value);
    return { id, day: value.day, background: value.job.inBackground || activeTask };
  }
  if (
    unique.some(
      (target) =>
        target.kind !== 'persona' && target.kind !== 'cloneGroup' && target.kind !== 'assistant',
    ) &&
    !native.executeSqlBudgeted
  )
    throw new OperationError(
      '会话日历需要支持短预算读取的原生组件，请更新原生组件后重试',
      'expected',
    );
  const value = {
    session,
    services,
    targets: unique,
    readers: new Map<CalendarKind, CalendarMetadataDb>(),
    sender: senderFilter,
  };
  let tracked: Entry | undefined;
  const sources = createCalendarSources(value, native, () => {
    tracked?.job.controller.signal.throwIfAborted();
    if (getAppContext().account !== value.session)
      throw new DOMException('账号已切换', 'AbortError');
  });
  const id = randomUUID();
  const pool = cache;
  const reserve = (bytes: number) => {
    while (
      [...pool.values()].reduce((sum, item) => sum + item.job.memoryBytes, 0) + bytes >
      CALENDAR_CACHE_BYTES
    ) {
      const victim = [...pool.keys()].find((key) => key !== id);
      if (!victim) return false;
      retire(pool.get(victim));
      pool.delete(victim);
    }
    return true;
  };
  let lastSync = 0;
  const coverage = new Map(
    unique.map((target) => {
      const kind = target.kind;
      const hidden =
        kind === 'c2c' || kind === 'group' || kind === 'dataline'
          ? [
              ...services.msgs.getHiddenDeletedMsgIds(
                kind === 'group' ? 'group' : 'c2c',
                target.conv,
              ),
            ].sort()
          : [];
      const fingerprint = createHash('sha256')
        .update(JSON.stringify([visibility(target), hidden]))
        .digest('hex');
      return [calendarTargetKey(target), fingerprint];
    }),
  );
  const job = new ConversationCalendarJob(
    input.month,
    unique,
    sources,
    reserve,
    () => {
      if (!tracked?.loaded) return;
      tracked.store?.schedule();
      if (tracked.taskId && Date.now() - lastSync >= 500) {
        lastSync = Date.now();
        syncTask(tracked);
      }
    },
    coverage,
    senderKey,
  );
  tracked = {
    ...value,
    key,
    request: input,
    job,
    day: input.day,
    scopeLabel: resolved.scopeLabel,
    taskKinds: attachReceipt ? receipt?.request.kinds : undefined,
    senderFilter,
    senderKey,
    loaded: true,
    taskId: attachReceipt ? receipt?.id : undefined,
    receiptStore,
  };
  cache.set(id, tracked);
  const entry = tracked;
  const root = accountRuntimeCacheRoot(getAppContext());
  if (root) {
    entry.loaded = false;
    const sourceScope = [session.context.uin, scope.configId, resolve(session.msgDbPath)];
    const store = new CalendarCheckpointStore(
      root,
      JSON.stringify([...sourceScope, key]),
      () => job.checkpoint(),
      (message) => {
        job.persistenceError = message;
      },
      JSON.stringify([...sourceScope, input.month, ...(senderKey ? [senderKey] : [])]),
    );
    entry.store = store;
    entry.ready = (async () => {
      const saved = await store.load();
      if (saved !== undefined) {
        if (!job.restore(saved)) store.block('统计结果格式无效，原文件已保留');
      }
      const restoredWithDrift = Boolean(restoredReceipt && restoredReceipt.key !== receiptKey);
      if (
        !input.refresh &&
        (!inspectOnly || restoredWithDrift) &&
        !job.persistenceError &&
        job.canReuseCompleted
      ) {
        for (const other of [...pool.values()].reverse()) {
          if (!job.canReuseCompleted) break;
          if (
            other !== entry &&
            other.loaded &&
            other.job.month === input.month &&
            other.senderKey === senderKey
          )
            job.reuseCompleted(other.job.checkpoint());
        }
        if (job.canReuseCompleted)
          for await (const related of store.loadRelated()) {
            job.reuseCompleted(related);
            if (!job.canReuseCompleted) break;
          }
      }
      entry.day = job.day ?? input.day;
      if (attachReceipt && receipt) {
        if (entry.taskKinds) job.setKinds(entry.taskKinds);
        else entry.taskKinds = job.snapshot(undefined, 0, false, 0).enabledKinds;
        if (receipt.status !== 'completed') job.suspend();
      }
      entry.loaded = true;
    })();
    await entry.ready;
    if (current(input).session !== session) throw new Error('账号或数据源已切换');
    if (cache.get(id) !== entry) throw new Error('日历缓存已变更，请重新打开');
  }
  job.controller.signal.addEventListener(
    'abort',
    () => {
      syncTask(entry);
    },
    { once: true },
  );
  while (cache.size > 12) {
    const first = cache.keys().next().value!;
    retire(cache.get(first));
    cache.delete(first);
  }
  if (!inspectOnly && (!attachReceipt || input.refresh || receipt?.status === 'completed')) {
    if (attachReceipt && receipt && input.refresh) job.invalidate();
    job.retryTimedOut();
    job.setKinds(input.kinds ?? [...CALENDAR_SOURCE_ORDER]);
    runJob(tracked);
    entry.store?.schedule();
  }
  return {
    id,
    day: tracked.day,
    background: Boolean(attachReceipt && !receiptArchived && isActiveBackgroundTask(receiptTask)),
  };
}

const calendarTaskInput = exportAccountBindingInput.extend({ taskId: z.string().uuid() });
const dayPreviewCursorInput = z.object({
  local: z.object({ time: z.number().int(), rowId: z.string().regex(/^-?\d+$/) }).optional(),
  localDone: z.boolean().optional(),
  roamingOffset: z.number().int().nonnegative().optional(),
  guild: z
    .object({
      time: z.string().regex(/^-?\d+$/),
      id: z.string().regex(/^-?\d+$/),
    })
    .optional(),
  offset: z.number().int().nonnegative().optional(),
});
type DayPreviewCursor = z.infer<typeof dayPreviewCursorInput>;

function wireLocalCursor(cursor: { time: number | bigint; rowId: string | bigint }) {
  return { time: Number(cursor.time), rowId: String(cursor.rowId) };
}

function beijingDayBounds(day: string): { start: number; end: number; exclusiveEnd: number } {
  const start = Math.floor(Date.parse(`${day}T00:00:00+08:00`) / 1000);
  return { start, end: start + 86399, exclusiveEnd: start + 86400 };
}

function compareDayPreviewOrder(
  a: { sendTime: string; msgSeq: string; msgId: string },
  b: { sendTime: string; msgSeq: string; msgId: string },
): number {
  const timeDiff = Number(a.sendTime) - Number(b.sendTime);
  if (timeDiff !== 0) return timeDiff;
  const seqA = /^\d+$/.test(a.msgSeq) ? BigInt(a.msgSeq) : 0n;
  const seqB = /^\d+$/.test(b.msgSeq) ? BigInt(b.msgSeq) : 0n;
  if (seqA !== seqB) return seqA < seqB ? -1 : 1;
  return a.msgId.localeCompare(b.msgId);
}

async function readDayRoamingOnly(
  session: AccountSession,
  services: AccountServices,
  target: CalendarTarget,
  range: { start: number; exclusiveEnd: number },
  groupSender: CalendarSenderFilter | undefined,
  hiddenSet: ReadonlySet<string>,
): Promise<ChatMsgWire[]> {
  if (
    (target.kind !== 'c2c' && target.kind !== 'group' && target.kind !== 'dataline') ||
    !services.gapHistory.hasCalendarCache?.()
  )
    return [];
  const chatKind = target.kind === 'group' ? 'group' : 'c2c';
  const cachedConvs = await services.gapHistory
    .calendarConversations(chatKind, [target.conv])
    .catch(() => [] as string[]);
  if (!cachedConvs.includes(target.conv)) return [];
  const matched: Awaited<ReturnType<AccountServices['gapHistory']['calendarPage']>> = [];
  let cursor: { msgSeq: number; sendTime: number; msgId: string } | undefined;
  let filterDates = true;
  let scanned = 0;
  while (scanned < 5000) {
    const page = await services.gapHistory
      .calendarPage(
        chatKind,
        target.conv,
        256,
        cursor,
        filterDates ? { start: range.start, end: range.exclusiveEnd } : undefined,
      )
      .catch((error: unknown) => {
        if (!filterDates || !String(error).includes('database_query_execution_timeout'))
          throw error;
        filterDates = false;
        return services.gapHistory.calendarPage(chatKind, target.conv, 256, cursor);
      });
    if (!page.length) break;
    scanned += page.length;
    for (const row of page) {
      const time = Number(row.sendTime);
      if (time < range.start || time >= range.exclusiveEnd) continue;
      if (hiddenSet.has(row.msgId) || hiddenSet.has(timelineRowKey({ ...row, source: 'roaming' })))
        continue;
      if (
        groupSender &&
        !matchesCalendarSender(row.senderUid ?? '', row.senderUin ?? '', groupSender)
      )
        continue;
      matched.push(row);
    }
    const last = page.at(-1);
    if (page.length < 256 || !last) break;
    cursor = {
      msgSeq: Number(last.msgSeq),
      sendTime: Number(last.sendTime),
      msgId: last.msgId,
    };
  }
  if (!matched.length) return [];
  const seqs = [
    ...new Set(
      matched
        .map((row) => (/^[1-9]\d*$/.test(row.msgSeq) ? BigInt(row.msgSeq) : 0n))
        .filter((seq) => seq > 0n),
    ),
  ];
  const localRows: Array<{
    msgId: string;
    msgSeq: string;
    sendTime: string;
    msgRandom?: string;
    senderUid?: string;
  }> = [];
  if (seqs.length) {
    const sortNo = target.kind === 'c2c' ? session.uidMap.sortNoByUid(target.conv) : undefined;
    const c2cPart = sortNo !== undefined ? { sortNo } : { uid: target.conv };
    for (let index = 0; index < seqs.length; index += 256) {
      const chunk = seqs.slice(index, index + 256);
      const found =
        chatKind === 'group'
          ? await session.groupMsgs.listBySeqsInPartition(target.conv, chunk)
          : await (target.kind === 'dataline'
              ? session.datalineMsgs
              : session.c2cMsgs
            ).listBySeqsInPartition(c2cPart, chunk);
      for (const row of found) {
        localRows.push({
          msgId: String(row.msgId),
          msgSeq: String(row.msgSeq),
          sendTime: String(row.sendTime),
          msgRandom: String(row.msgRandom ?? ''),
          senderUid: row.senderUid,
        });
      }
    }
  }
  const identity = (row: { msgSeq: string; msgRandom?: string; senderUid?: string }) =>
    row.msgRandom && row.msgRandom !== '0' && row.senderUid
      ? `${row.msgSeq}:${row.msgRandom}:${row.senderUid}`
      : '';
  const localIds = new Set(localRows.map((row) => row.msgId));
  const localIdentities = new Set(localRows.map(identity).filter(Boolean));
  const merged = mergeRoamingTimeline<TimelineRow & { senderUin?: string }>(
    chatKind,
    localRows,
    matched.map((row) => ({ ...row, source: 'roaming' as const })),
    { allowZeroSeq: target.kind === 'dataline' },
  ).filter(
    (row) =>
      row.source === 'roaming' && !localIds.has(row.msgId) && !localIdentities.has(identity(row)),
  );
  const byKey = new Map(matched.map((row) => [timelineRowKey({ ...row, source: 'roaming' }), row]));
  return merged
    .map((row) => byKey.get(timelineRowKey(row)))
    .filter((row): row is (typeof matched)[number] => Boolean(row))
    .map(roamingMsgToWire)
    .sort((a, b) => compareDayPreviewOrder(b, a));
}

export const conversationCalendarRouter = router({
  start: procedure
    .input(
      z.discriminatedUnion('mode', [
        calendarTaskStartInput,
        calendarOverviewStartInput,
        calendarPersonStartInput,
      ]),
    )
    .mutation(async ({ input }) => {
      if (input.mode !== 'task') return startCalendar(input);
      const [id, value] = await openCalendarTask(input.taskId, input);
      value.job.setKinds(value.taskKinds ?? [...CALENDAR_SOURCE_ORDER]);
      return { id, day: value.day, background: true };
    }),
  openTask: procedure.input(calendarTaskInput).query(async ({ input }) => {
    const [, value] = await openCalendarTask(input.taskId, input);
    return {
      mode: value.request.mode,
      month: value.job.month,
      day: value.day,
      scopeLabel: value.scopeLabel,
      kinds: value.taskKinds ?? [...CALENDAR_SOURCE_ORDER],
      includeHidden: value.request.mode === 'overview' ? value.request.includeHidden : false,
      includeDeleted: value.request.mode === 'overview' ? value.request.includeDeleted : false,
      ...(value.senderFilter ? { senderFilter: value.senderFilter } : {}),
      ...(value.request.mode === 'person' && value.request.personName
        ? { personName: value.request.personName }
        : {}),
    };
  }),
  personTargets: procedure
    .input(
      exportAccountBindingInput.extend({
        uid: z.string().max(128).optional(),
        uin: z
          .string()
          .regex(/^[1-9]\d{0,19}$/)
          .optional(),
        allowOnlineCommon: z.boolean().default(false),
        knownGroupCodes: z.array(z.string().max(32)).max(64).optional(),
      }),
    )
    .query(async ({ input }) => {
      const { session, services } = current(input);
      return resolvePersonGroups(session, services, input);
    }),
  background: procedure.input(requestInput).mutation(({ input }) => {
    const value = entry(input);
    if (value.job.controller.signal.aborted) throw new Error('日历任务已停止，请重新打开日历');
    const existingTask = value.taskId
      ? backgroundTasks.snapshot().find((task) => task.id === value.taskId)
      : undefined;
    const appDataRoot = getAppContext().platform?.appDataRoot?.();
    const configId = value.services.accountConfig.getRecord()?.configId;
    const existingArchived = Boolean(
      existingTask &&
        appDataRoot &&
        configId &&
        isTaskArchived(
          taskArchiveStore(appDataRoot, configId).get(`background:host:${existingTask.id}`),
          backgroundResult(existingTask),
        ),
    );
    if (!existingTask || existingArchived) {
      value.taskId = backgroundTasks.start({
        name: `会话日历 ${value.job.month}`,
        display: { action: '统计会话日历', subject: value.job.month, numericSubject: true },
        kind: 'calendar',
        scope: {
          uin: value.session.context.uin,
          configId,
        },
      });
      value.taskKinds = value.job.snapshot(undefined, 0, false, 0).enabledKinds;
      const store = value.receiptStore;
      if (store) {
        const id = value.taskId;
        const key = createHash('sha256').update(value.key).digest('hex');
        const saved = store.data.filter((item) => item.key !== key);
        const discard =
          saved.length >= RECEIPT_LIMIT
            ? saved.findIndex((item) => item.status === 'completed' || item.status === 'cancelled')
            : -1;
        const now = Date.now();
        const record: CalendarReceipt = {
          version: 2,
          id,
          key,
          status: 'running',
          startedAt: now,
          updatedAt: now,
          request: {
            ...value.request,
            expectedAccountUin: value.session.context.uin,
            expectedAccountConfigId: configId,
            day: value.day,
            kinds: value.taskKinds,
            refresh: false,
          },
        };
        try {
          if (discard >= 0) saved.splice(discard, 1);
          if (saved.length >= RECEIPT_LIMIT) throw new Error('请先移除不再需要的日历任务');
          saved.push(record);
          if (Buffer.byteLength(JSON.stringify(saved)) > 8 * 1024 * 1024)
            throw new Error('日历任务记录超过保存上限，请缩小范围');
          store.replace(saved, true);
          value.store?.schedule();
        } catch (error) {
          backgroundTasks.finish(id, 'cancelled');
          backgroundTasks.remove(id);
          value.taskId = undefined;
          throw error;
        }
      }
    }
    runInBackground(value, existingTask?.status !== 'completed');
    return { taskId: value.taskId };
  }),
  poll: procedure
    .input(
      requestInput.extend({
        day: dayInput,
        offset: z.number().int().min(0).default(0),
        limit: z.number().int().min(1).max(12000).default(50),
        retry: z.boolean().default(false),
        includeLogs: z.boolean().default(false),
        kinds: kindsInput,
      }),
    )
    .query(({ input }) => {
      const value = entry(input);
      if (input.day && !input.day.startsWith(`${value.job.month}-`))
        throw new OperationError('日期不属于当前月份', 'expected');
      const changed = value.day !== input.day || input.retry;
      value.day = input.day;
      if (input.kinds) value.job.setKinds(input.kinds);
      runJob(value, input.day, input.retry);
      syncTask(value);
      if (changed) void value.job.settled().then(() => syncTask(value));
      const snapshot = value.job.snapshot(input.day, input.offset, input.includeLogs, input.limit);
      const task = value.taskId
        ? backgroundTasks.snapshot().find((item) => item.id === value.taskId)
        : undefined;
      return { ...snapshot, archiveRef: observedBackgroundTask(task) };
    }),
  task: procedure
    .input(
      calendarTaskInput.extend({
        day: dayInput,
        kinds: kindsInput,
        limit: z.number().int().min(0).max(12000).default(50),
        includeLogs: z.boolean().default(false),
      }),
    )
    .query(async ({ input }) => {
      const [id, value] = await openCalendarTask(input.taskId, input);
      if (input.limit > 0) {
        if (input.day && !calendarMonthDays(value.job.month).some(({ day }) => day === input.day))
          throw new OperationError('日期不属于当前月份', 'expected');
        value.day =
          input.day ??
          value.day ??
          (value.job.month === calendarToday().slice(0, 7)
            ? calendarToday()
            : `${value.job.month}-01`);
        const status = backgroundTasks.snapshot().find((task) => task.id === input.taskId)?.status;
        if (status === 'running' || (status === 'completed' && input.day)) {
          if (input.kinds) value.job.setKinds(input.kinds);
          runJob(value);
          syncTask(value);
        }
      }
      return {
        id,
        month: value.job.month,
        day: value.day,
        snapshot: value.job.snapshot(value.day, 0, input.includeLogs, input.limit),
      };
    }),
  stop: procedure.input(requestInput).mutation(({ input }) => {
    const value = entry(input);
    const task = linkedBackgroundTask(value);
    if (
      value.job.inBackground ||
      (task && !isCalendarTaskArchived(value.services, task) && isActiveBackgroundTask(task))
    )
      return value.store?.flush().then(() => true) ?? true;
    value.job.cancel();
    return value.store?.flush().then(() => true) ?? true;
  }),
  control: procedure
    .input(
      requestInput.extend({
        scope: z.enum(['month', 'day']),
        action: z.enum(['pause', 'continue', 'retry']),
        day: dayInput,
      }),
    )
    .mutation(async ({ input }) => {
      const value = entry(input);
      if (value.job.controller.signal.aborted && input.action !== 'pause') {
        await value.job.settled();
        if (current(input).session !== value.session) throw new Error('账号或数据源已切换');
        value.job.resume();
        value.job.controller.signal.addEventListener('abort', () => syncTask(value), {
          once: true,
        });
      }
      const reopen =
        input.action === 'retry' ||
        (input.action === 'continue' && linkedBackgroundTask(value)?.status !== 'completed');
      value.job.control(input.scope, input.action, input.day);
      if (
        input.action !== 'pause' &&
        value.taskId &&
        backgroundTasks.snapshot().some((task) => task.id === value.taskId)
      ) {
        runInBackground(value, reopen);
      } else {
        runJob(value);
        syncTask(value, reopen);
        void value.job.settled().then(() => syncTask(value));
      }
      await value.store?.flush();
      return value.job.snapshot(value.day);
    }),
  locate: procedure
    .input(
      requestInput.extend({
        target: targetRefInput,
        anchor: z.object({
          id: z.string().min(1).max(256),
          seq: z.string().max(64),
          time: z.number(),
          sessionId: z.string().nullable().optional(),
        }),
      }),
    )
    .mutation(async ({ input }) => {
      const value = entry(input);
      const target = value.targets.find(
        (candidate) => calendarTargetKey(candidate) === calendarTargetKey(input.target),
      );
      if (!target) throw new Error('该会话已不在日历范围内');
      const anchor = value.job.anchor(target, input.anchor.id);
      if (!anchor) throw new Error('该消息不是当前日历的定位目标，请刷新当天统计');
      const cachedMessage =
        anchor.id.startsWith('roaming:') &&
        (target.kind === 'c2c' || target.kind === 'group' || target.kind === 'dataline')
          ? (
              await value.services.gapHistory.cachedTimeline(
                target.kind === 'group' ? 'group' : 'c2c',
                target.conv,
                Number(anchor.seq),
                Number(anchor.seq),
                256,
                false,
              )
            ).find((message) => timelineRowKey({ ...message, source: 'roaming' }) === anchor.id)
          : undefined;
      const exists =
        target.kind === 'persona' || target.kind === 'cloneGroup' || target.kind === 'assistant'
          ? generatedMessages(value.services, target, anchor.sessionId ?? null).some(
              (message) => message.id === anchor.id && message.ts / 1000 === anchor.time,
            )
          : anchor.id.startsWith('roaming:') &&
              (target.kind === 'c2c' || target.kind === 'group' || target.kind === 'dataline')
            ? Boolean(cachedMessage)
            : await withDatabasePriority('interactive', () =>
                withDatabaseReadBudget(10, () =>
                  value.readers.get(target.kind)!.exists(anchor.id, target.conv, anchor.time),
                ),
              );
      current(input);
      if (!exists) throw new Error('该消息已不存在，请刷新当天统计');
      if (
        (target.kind === 'c2c' || target.kind === 'group' || target.kind === 'dataline') &&
        value.services.msgs
          .getHiddenDeletedMsgIds(target.kind === 'group' ? 'group' : 'c2c', target.conv)
          .includes(anchor.id)
      )
        throw new Error('该消息已隐藏，请刷新当天统计');
      let record: ChatMsgWire | undefined = cachedMessage
        ? roamingMsgToWire(cachedMessage)
        : undefined;
      if (target.kind === 'group' && !anchor.id.startsWith('roaming:')) {
        const message = await value.services.msgs.getGroupMessageById(
          target.conv,
          BigInt(anchor.id),
        );
        if (!message) throw new Error('该消息已不存在，请刷新当天统计');
        record = groupMsgToWire(message);
      } else if (
        (target.kind === 'c2c' || target.kind === 'dataline') &&
        !anchor.id.startsWith('roaming:')
      ) {
        const message = await value.services.msgs.getC2cMessageById(target.conv, BigInt(anchor.id));
        if (!message) throw new Error('该消息已不存在，请刷新当天统计');
        record = c2cMsgToWire(message);
      }
      current(input);
      return { target, anchor, record };
    }),
  dayPreview: procedure
    .input(
      exportAccountBindingInput.extend({
        target: targetRefInput,
        day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        senderFilter: senderFilterInput.optional(),
        cursor: dayPreviewCursorInput.optional(),
        limit: z.number().int().min(1).max(200).default(50),
      }),
    )
    .query(async ({ input }) => {
      const { session, services } = current(input);
      const target: CalendarTarget = { ...input.target, avatar: null, ancestors: [] };
      const { day, cursor, limit } = input;
      const bounds = beijingDayBounds(day);
      const startMs = bounds.start * 1000;
      const endMs = bounds.exclusiveEnd * 1000;

      if (target.kind === 'assistant') {
        const offset = cursor?.offset ?? 0;
        const rows = (services.assistant?.getConversation(target.conv) ?? [])
          .filter((row) => row.status !== 'running' && row.ts >= startMs && row.ts < endMs)
          .sort((a, b) => b.ts - a.ts || (b.id ?? '').localeCompare(a.id ?? ''));
        const descItems = rows.slice(offset, offset + limit);
        const nextOffset = offset + descItems.length;
        const hasMore = nextOffset < rows.length;
        return {
          mode: 'assistant' as const,
          items: descItems.reverse(),
          hasMore,
          nextCursor: hasMore ? ({ offset: nextOffset } satisfies DayPreviewCursor) : null,
        };
      }

      if (target.kind === 'persona') {
        const offset = cursor?.offset ?? 0;
        const sessionIds: Array<string | null> = [
          null,
          ...services.agentLab.listPersonaSessions(target.conv).map((item) => item.id),
        ];
        const rows = sessionIds
          .flatMap((sessionId) => {
            const hidden = new Set(target.hiddenIds?.[sessionId ?? 'draft']);
            const list =
              sessionId === null
                ? services.agentLab.getConversation(target.conv)
                : services.agentLab.getPersonaSessionConversation(target.conv, sessionId);
            return list
              .filter(
                (row) => (!row.id || !hidden.has(row.id)) && row.ts >= startMs && row.ts < endMs,
              )
              .map((row) => ({ ...row, sessionId }));
          })
          .sort((a, b) => b.ts - a.ts || (b.id ?? '').localeCompare(a.id ?? ''));
        const descItems = rows.slice(offset, offset + limit);
        const nextOffset = offset + descItems.length;
        const hasMore = nextOffset < rows.length;
        return {
          mode: 'persona' as const,
          items: descItems.reverse(),
          hasMore,
          nextCursor: hasMore ? ({ offset: nextOffset } satisfies DayPreviewCursor) : null,
        };
      }

      if (target.kind === 'cloneGroup') {
        const offset = cursor?.offset ?? 0;
        const sessionIds: Array<string | null> = [
          null,
          ...services.agentLab.listGroupSessions(target.conv).map((item) => item.id),
        ];
        const rows = sessionIds
          .flatMap((sessionId) => {
            const hidden = new Set(target.hiddenIds?.[sessionId ?? 'draft']);
            const list =
              sessionId === null
                ? services.agentLab.getGroupMessages(target.conv)
                : services.agentLab.getGroupSessionConversation(target.conv, sessionId);
            return list
              .filter(
                (row) => (!row.id || !hidden.has(row.id)) && row.ts >= startMs && row.ts < endMs,
              )
              .map((row) => ({ ...row, sessionId }));
          })
          .sort((a, b) => b.ts - a.ts || (b.id ?? '').localeCompare(a.id ?? ''));
        const descItems = rows.slice(offset, offset + limit);
        const nextOffset = offset + descItems.length;
        const hasMore = nextOffset < rows.length;
        return {
          mode: 'cloneGroup' as const,
          items: descItems.reverse(),
          hasMore,
          nextCursor: hasMore ? ({ offset: nextOffset } satisfies DayPreviewCursor) : null,
        };
      }

      if (target.kind === 'official' || target.kind === 'service') {
        const page =
          target.kind === 'official'
            ? await services.officialAccount.listDayMessages(
                target.conv,
                { start: bounds.start, end: bounds.end },
                cursor?.local,
                limit,
              )
            : await services.serviceAccount.listDayMessages(
                target.conv,
                { start: bounds.start, end: bounds.end },
                cursor?.local,
                limit,
              );
        current(input);
        return {
          mode: 'readonly' as const,
          items: withMessageBubbles<ChatMsgWire | GuildDirectMsgWire>(
            page.items.map(c2cMsgToWire),
            services.dressInstall,
          ),
          hasMore: page.hasMore,
          nextCursor:
            page.hasMore && page.nextCursor
              ? ({ local: wireLocalCursor(page.nextCursor) } satisfies DayPreviewCursor)
              : null,
        };
      }

      if (target.kind === 'guild') {
        const page = await services.guildDirect.listDayMessages(
          target.conv,
          { start: bounds.start, end: bounds.end },
          cursor?.guild,
          limit,
        );
        current(input);
        return {
          mode: 'readonly' as const,
          items: withMessageBubbles<ChatMsgWire | GuildDirectMsgWire>(
            page.items.map(guildDirectMsgToWire),
            services.dressInstall,
          ),
          hasMore: page.hasMore,
          nextCursor:
            page.hasMore && page.nextCursor
              ? ({ guild: page.nextCursor } satisfies DayPreviewCursor)
              : null,
        };
      }

      const chatKind = target.kind === 'group' ? 'group' : 'c2c';
      const groupSender =
        target.kind === 'group' ? normalizeCalendarSender(input.senderFilter) : undefined;
      const hiddenIds = services.msgs.getHiddenDeletedMsgIds(chatKind, target.conv);
      const deletedIds = services.msgs.getDeletedMsgIds(chatKind, target.conv);
      const hiddenSet = new Set(hiddenIds);
      const [localPage, roamingOnly] = await Promise.all([
        cursor?.localDone
          ? Promise.resolve({ items: [], cursor: null, hasMore: false })
          : services.msgs.browseDay(
              chatKind,
              target.conv,
              { start: bounds.start, end: bounds.end },
              { sender: groupSender, cursor: cursor?.local, limit },
            ),
        readDayRoamingOnly(session, services, target, bounds, groupSender, hiddenSet),
      ]);
      current(input);

      const localWire = localPage.items.map((entry) => ({
        wire:
          chatKind === 'group'
            ? groupMsgToWire(entry.message as Parameters<typeof groupMsgToWire>[0])
            : c2cMsgToWire(entry.message as Parameters<typeof c2cMsgToWire>[0]),
        rowId: entry.rowId,
        time: entry.time,
      }));

      if (!roamingOnly.length) {
        return {
          mode: 'qq' as const,
          items: await finalizeMessageWires(
            services,
            chatKind,
            target.conv,
            localWire.map((entry) => entry.wire).reverse(),
          ),
          deletedIds,
          hiddenIds,
          hasMore: localPage.hasMore,
          nextCursor:
            localPage.hasMore && localPage.cursor
              ? ({ local: wireLocalCursor(localPage.cursor) } satisfies DayPreviewCursor)
              : null,
        };
      }

      const roamingOffset = cursor?.roamingOffset ?? 0;
      const roamingSlice = roamingOnly.slice(roamingOffset, roamingOffset + limit);
      const mergedDesc: ChatMsgWire[] = [];
      let localIndex = 0;
      let roamingIndex = 0;
      while (
        mergedDesc.length < limit &&
        (localIndex < localWire.length || roamingIndex < roamingSlice.length)
      ) {
        const localItem = localWire[localIndex];
        const roamingItem = roamingSlice[roamingIndex];
        if (
          !roamingItem ||
          (localItem && compareDayPreviewOrder(localItem.wire, roamingItem) >= 0)
        ) {
          mergedDesc.push(localItem!.wire);
          localIndex++;
        } else {
          mergedDesc.push(roamingItem);
          roamingIndex++;
        }
      }
      const nextLocalDone =
        Boolean(cursor?.localDone) || (!localPage.hasMore && localIndex === localWire.length);
      const nextLocalCursor =
        localIndex > 0
          ? { time: localWire[localIndex - 1]!.time, rowId: localWire[localIndex - 1]!.rowId }
          : localPage.items.length === 0 && localPage.cursor
            ? wireLocalCursor(localPage.cursor)
            : cursor?.local;
      const nextRoamingOffset = roamingOffset + roamingIndex;
      const hasMore = !nextLocalDone || nextRoamingOffset < roamingOnly.length;
      return {
        mode: 'qq' as const,
        items: await finalizeMessageWires(services, chatKind, target.conv, mergedDesc.reverse()),
        deletedIds,
        hiddenIds,
        hasMore,
        nextCursor: hasMore
          ? ({
              ...(nextLocalCursor ? { local: nextLocalCursor } : {}),
              ...(nextLocalDone ? { localDone: true } : {}),
              roamingOffset: nextRoamingOffset,
            } satisfies DayPreviewCursor)
          : null,
      };
    }),
});
