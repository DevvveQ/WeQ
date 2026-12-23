import { setImmediate } from 'node:timers/promises';
import type { AccountSession } from '@weq/account';
import { withDatabasePriority } from '@weq/db';
import { formatDate } from '@weq/time';
import type { BackgroundTask, BackgroundTaskScope } from '../shared/background_task';
import {
  historyTargetInput,
  type HistoryPoint,
  type HistoryScanProgress,
  type HistoryTarget,
} from '../shared/person_history';
import { recordAccountTask, restoreRecordedTasks } from './account_task_receipts';
import { backgroundTasks, taskError } from './background_tasks';
import { getAppContext, type AccountServices } from './context/app_context';
import { onAccountClosing } from './context/account_runtime';
import { scanHistoryBatch } from './person_history';
import { forgetTaskOnPage, holdTaskOnPage } from './task_page';

type Status = 'running' | 'paused' | 'failed' | 'completed';
type Job = {
  target: HistoryTarget;
  scope: BackgroundTaskScope;
  services: AccountServices;
  signal: AbortSignal;
  status: Status;
  taskId?: string;
  pageId?: string;
  count?: number;
  scanned?: Partial<Record<HistoryPoint['kind'], HistoryScanProgress>>;
  pausedByUser?: boolean;
  error?: string;
  busy?: boolean;
  restart?: boolean;
};

function sessionJobs(session: AccountSession) {
  let state = sessions.get(session);
  if (!state) {
    state = { jobs: new Map<string, Job>(), stop: new AbortController(), restored: false };
    sessions.set(session, state);
  }
  return state;
}

const sessions = new WeakMap<
  AccountSession,
  {
    jobs: Map<string, Job>;
    stop: AbortController;
    restored: boolean;
  }
>();

function key(target: HistoryTarget) {
  return JSON.stringify([target.uid, target.scope, target.scope === 'current' && target.groupCode]);
}

function actions(job: Job) {
  const control = (action: 'start' | 'pause') => {
    if (
      job.signal.aborted ||
      job.services.accountConfig.getRecord()?.configId !== job.scope.configId
    )
      throw new Error('请回到原账号和数据源继续扫描');
    manageHistoryTask(job.services, job.target, action);
  };
  switch (job.status) {
    case 'running':
      return [{ id: 'pause', label: '暂停', run: () => control('pause') }];
    case 'paused':
      return [{ id: 'resume', label: '继续', run: () => control('start') }];
    case 'failed':
      return [{ id: 'retry', label: '重试', run: () => control('start') }];
    case 'completed':
      return [];
  }
}

function scannedList(job: Job): HistoryScanProgress[] {
  return (['c2c', 'group'] as const).flatMap((kind) =>
    job.scanned?.[kind] ? [job.scanned[kind]!] : [],
  );
}

function progress(job: Job) {
  const list = scannedList(job);
  const parts: string[] = [];
  if (job.status !== 'completed') {
    const active = list.filter((item) => !item.done);
    const items = active.length ? active : list;
    const labelKinds = job.target.scope === 'all';
    for (const item of items) {
      const prefix = labelKinds ? (item.kind === 'c2c' ? '私聊' : '群聊') : '';
      if (item.scannedTime) parts.push(`${prefix}已扫到 ${formatDate(item.scannedTime * 1000)}`);
      else if (item.scanned > 0)
        parts.push(`${prefix}已扫 ${item.scanned.toLocaleString('zh-CN')} 条`);
    }
  }
  if (job.count !== undefined) parts.push(`找到 ${job.count.toLocaleString('zh-CN')} 条消息`);
  if (parts.length) return parts.join(' · ');
  return job.status === 'paused' ? '继续时将从上次进度开始' : '正在读取本地消息';
}

function detachPage(job: Job) {
  if (job.pageId) forgetTaskOnPage(`person-history:${job.pageId}:${key(job.target)}`);
  job.pageId = undefined;
}

function attachPage(job: Job, pageId: string) {
  job.pageId = pageId;
  const held = holdTaskOnPage(pageId, `person-history:${pageId}:${key(job.target)}`, () =>
    pause(job),
  );
  if (!held) pause(job);
}

function publish(job: Job) {
  detachPage(job);
  const id = job.taskId;
  if (!id) return;
  if (job.status === 'running') {
    backgroundTasks.resume(id);
    backgroundTasks.update(id, { note: progress(job) });
  } else backgroundTasks.finish(id, job.status, { note: job.error ?? progress(job) });
  backgroundTasks.setActions(id, actions(job));
  try {
    recordAccountTask(id, job.scope, job.target)();
  } catch (error) {
    console.warn('[聊天记录] 保存扫描任务失败', error);
  }
}

function pause(job: Job) {
  if (job.status !== 'running') return;
  job.status = 'paused';
  publish(job);
}

onAccountClosing((session) => {
  const state = session && sessions.get(session);
  if (!state) return;
  state.stop.abort();
  for (const job of state.jobs.values()) {
    pause(job);
    if (job.taskId) backgroundTasks.remove(job.taskId);
  }
  sessions.delete(session);
});

export function restoreHistoryTask(task: BackgroundTask, raw: unknown) {
  const { account, services } = getAppContext();
  const target = historyTargetInput.safeParse(raw).data;
  if (!account || !services || !task.scope || !target) return;
  const state = sessionJobs(account);
  const status = task.status === 'running' || task.status === 'cancelled' ? 'paused' : task.status;
  const job: Job = {
    services,
    signal: state.stop.signal,
    target,
    scope: task.scope,
    taskId: task.id,
    status,
    error: status === 'failed' ? task.note : undefined,
  };
  state.jobs.set(key(target), job);
  backgroundTasks.project(
    {
      ...task,
      status,
      personHistory: target,
      note: task.status === 'running' ? '上次扫描已中断，可以从上次进度继续。' : task.note,
    },
    actions(job),
  );
}

// 暂停后立刻继续时，已经发出的那一批仍是唯一的写入者。
async function run(job: Job) {
  if (job.busy) return;
  job.busy = true;
  let updatedAt = 0;
  try {
    while (job.status === 'running' && !job.signal.aborted) {
      const restart = Boolean(job.restart);
      const skipKinds = restart
        ? undefined
        : new Set((['c2c', 'group'] as const).filter((kind) => Boolean(job.scanned?.[kind]?.done)));
      const result = await withDatabasePriority(
        'background',
        () => scanHistoryBatch(job.services, job.target, restart, skipKinds),
        job.signal,
      );
      job.restart = false;
      if (job.signal.aborted) return;
      job.count = result.count;
      if (result.scanned?.length) {
        const next = { ...job.scanned };
        for (const item of result.scanned) {
          const prev = next[item.kind];
          next[item.kind] = {
            kind: item.kind,
            scanned: (prev?.scanned ?? 0) + item.scanned,
            scannedTime: item.scannedTime ?? prev?.scannedTime,
            done: item.done,
          };
        }
        job.scanned = next;
      }
      if (result.done) {
        job.status = 'completed';
        job.pausedByUser = false;
        publish(job);
        return;
      }
      if (job.status !== 'running') {
        if (job.taskId) backgroundTasks.update(job.taskId, { note: progress(job) });
        return;
      }
      if (job.taskId && Date.now() - updatedAt >= 500) {
        backgroundTasks.update(job.taskId, { note: progress(job) });
        updatedAt = Date.now();
      }
      await setImmediate();
    }
  } catch (error) {
    if (job.signal.aborted || job.status !== 'running') return;
    job.status = 'failed';
    job.error = taskError(error);
    publish(job);
  } finally {
    job.busy = false;
  }
}

export function manageHistoryTask(
  services: AccountServices,
  target: HistoryTarget,
  action: 'start' | 'restart' | 'pause' | 'background' | 'close' | 'status',
  pageId?: string,
): {
  status: Status | 'idle';
  background: boolean;
  pausedByUser: boolean;
  error?: string;
  scanned: HistoryScanProgress[];
} {
  const ctx = getAppContext();
  const record = services.accountConfig.getRecord();
  if (
    !ctx.account ||
    ctx.services !== services ||
    !record?.configId ||
    record.uin !== ctx.account.context.uin
  )
    throw new Error('账号或数据源已切换');
  const scope = { uin: record.uin, configId: record.configId };
  const state = sessionJobs(ctx.account);
  if (!state.restored) {
    restoreRecordedTasks(scope, { restoreHistory: restoreHistoryTask }, 'person-history');
    state.restored = true;
  }
  const id = key(target);
  let job = state.jobs.get(id);
  if (job && (job.services !== services || job.scope.configId !== scope.configId))
    throw new Error('账号或数据源已切换');
  if (job?.taskId && !backgroundTasks.snapshot().some((task) => task.id === job?.taskId))
    job.taskId = undefined;
  if (
    action === 'restart' &&
    [...state.jobs.values()].some(
      (active) =>
        active.target.uid === target.uid &&
        (active.busy || active.status === 'running' || active.status === 'paused'),
    )
  )
    throw new Error('请先完成这个人的扫描任务');
  if ((action === 'start' || action === 'restart') && job?.status !== 'running') {
    if (!job || job.status === 'completed') {
      job = { services, scope, target, signal: state.stop.signal, status: 'running' };
      state.jobs.set(id, job);
      if (state.jobs.size > 100) {
        for (const [k, old] of state.jobs) {
          if (old.busy || old.status === 'running' || (old.taskId && old.status !== 'completed'))
            continue;
          state.jobs.delete(k);
          if (state.jobs.size <= 100) break;
        }
      }
    } else {
      job.status = 'running';
      job.pausedByUser = false;
      job.error = undefined;
      publish(job);
    }
    if (action === 'restart') {
      job.restart = true;
      job.scanned = undefined;
    }
    if (!job.taskId && pageId) attachPage(job, pageId);
    void run(job);
  }
  if (!job) return { status: 'idle', background: false, pausedByUser: false, scanned: [] };
  if (action === 'pause') {
    job.pausedByUser = true;
    pause(job);
  } else if (action === 'close' && !job.taskId && (!job.pageId || job.pageId === pageId))
    pause(job);
  if (action === 'background' && !job.taskId && job.status === 'running') {
    job.target = target;
    const context = {
      all: '全部会话',
      c2c: '私聊',
      group: '群聊',
      current: target.groupName || target.groupCode || '本群',
    }[target.scope];
    job.taskId = backgroundTasks.start({
      name: target.name,
      display: { action: '扫描聊天记录', subject: target.name, context },
      kind: 'person-history',
      personHistory: target,
      scope,
      note: progress(job),
    });
    publish(job);
  }
  return {
    status: job.status,
    background: Boolean(job.taskId),
    pausedByUser: Boolean(job.pausedByUser),
    error: job.error,
    scanned: scannedList(job),
  };
}
