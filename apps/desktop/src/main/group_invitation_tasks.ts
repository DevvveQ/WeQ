import { setImmediate } from 'node:timers/promises';
import type { AccountSession } from '@weq/account';
import { formatDate } from '@weq/time';
import type { BackgroundTaskScope } from '../shared/background_task';
import { backgroundTasks, taskError } from './background_tasks';
import { onAccountClosing } from './context/account_runtime';
import { getAppContext, type AccountServices } from './context/app_context';
import { forgetTaskOnPage, holdTaskOnPage } from './task_page';

export type GroupInvitationScanTaskStatus = 'idle' | 'running' | 'paused' | 'failed' | 'completed';

export interface GroupInvitationScanMeta {
  /** 整群历史灰条与入群通知是否都已完整扫描。 */
  complete: boolean;
  /** 当前后台扫描任务状态。 */
  taskStatus: GroupInvitationScanTaskStatus;
  /** 是否已切到任务中心后台运行。 */
  background: boolean;
  /** 是否为用户手动暂停。 */
  pausedByUser: boolean;
  /** 本次/累计扫描记录数（消息/通知条数）。 */
  scanned: number;
  /** 已入库的入群事件数。 */
  indexedEvents: number;
  /** 最近一次扫描推进到的消息/入群时间戳（秒）。 */
  scannedTime?: number;
  /** 索引最近更新时间（毫秒时间戳，0 表示尚未建索引）。 */
  updatedAt: number;
  /** 失败原因（仅 `taskStatus === 'failed'` 时）。 */
  error?: string;
}

export type GroupInvitationScanAction =
  | 'start'
  | 'pause'
  | 'resume'
  | 'restart'
  | 'background'
  | 'close'
  | 'status';

type ActiveStatus = Exclude<GroupInvitationScanTaskStatus, 'idle'>;

interface ScanJob {
  groupCode: string;
  groupName?: string;
  scope: BackgroundTaskScope;
  services: AccountServices;
  signal: AbortSignal;
  status: ActiveStatus;
  taskId?: string;
  pageId?: string;
  scanned: number;
  scannedTime?: number;
  pausedByUser?: boolean;
  error?: string;
  busy?: boolean;
  restart?: boolean;
}

const sessions = new WeakMap<
  AccountSession,
  {
    jobs: Map<string, ScanJob>;
    stop: AbortController;
  }
>();

function sessionJobs(session: AccountSession) {
  let state = sessions.get(session);
  if (!state) {
    state = { jobs: new Map<string, ScanJob>(), stop: new AbortController() };
    sessions.set(session, state);
  }
  return state;
}

function detachPage(job: ScanJob) {
  if (job.pageId) forgetTaskOnPage(`group-invitations:${job.pageId}:${job.groupCode}`);
  job.pageId = undefined;
}

function attachPage(job: ScanJob, pageId: string) {
  job.pageId = pageId;
  const held = holdTaskOnPage(pageId, `group-invitations:${pageId}:${job.groupCode}`, () =>
    pause(job),
  );
  if (!held) pause(job);
}

function indexedCount(services: AccountServices, groupCode: string): number {
  try {
    return services.groupInfo.getInvitationIndexStatus?.(BigInt(groupCode)).indexedEvents ?? 0;
  } catch {
    return 0;
  }
}

function progressText(job: ScanJob): string {
  const parts: string[] = [];
  if (job.status !== 'completed') {
    if (job.scannedTime) parts.push(`已扫到 ${formatDate(job.scannedTime * 1000)}`);
    else if (job.scanned > 0) parts.push(`已扫 ${job.scanned.toLocaleString('zh-CN')} 条`);
  }
  const found = indexedCount(job.services, job.groupCode);
  if (found > 0) parts.push(`已记录 ${found.toLocaleString('zh-CN')} 条入群线索`);
  if (parts.length) return parts.join('，');
  return job.status === 'paused' ? '继续时将从上次进度开始' : '正在扫描本地入群线索';
}

function taskActions(job: ScanJob) {
  const control = (action: 'start' | 'pause') => {
    if (
      job.signal.aborted ||
      job.services.accountConfig.getRecord()?.configId !== job.scope.configId
    )
      throw new Error('请回到原账号和数据源继续扫描');
    manageGroupInvitationTask(job.services, {
      groupCode: job.groupCode,
      groupName: job.groupName,
      action,
    });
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

function publish(job: ScanJob) {
  detachPage(job);
  const id = job.taskId;
  if (!id) return;
  if (job.status === 'running') {
    backgroundTasks.resume(id);
    backgroundTasks.update(id, { note: progressText(job) });
  } else {
    backgroundTasks.finish(id, job.status, { note: job.error ?? progressText(job) });
  }
  backgroundTasks.setActions(id, taskActions(job));
}

function pause(job: ScanJob) {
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

async function runJob(job: ScanJob) {
  if (job.busy) return;
  job.busy = true;
  let updatedAt = 0;
  try {
    const groupCode = BigInt(job.groupCode);
    while (job.status === 'running' && !job.signal.aborted) {
      const restart = Boolean(job.restart);
      const progress = await job.services.groupInfo.scanGroupInvitationsBatch(groupCode, {
        signal: job.signal,
        restart,
        priority: 'background',
      });
      job.restart = false;
      if (job.signal.aborted) return;
      job.scanned += progress.scanned;
      if (progress.scannedTime !== undefined) job.scannedTime = progress.scannedTime;
      if (progress.done) {
        job.status = 'completed';
        job.pausedByUser = false;
        publish(job);
        return;
      }
      if (job.status !== 'running') {
        if (job.taskId) backgroundTasks.update(job.taskId, { note: progressText(job) });
        return;
      }
      if (job.taskId && Date.now() - updatedAt >= 500) {
        backgroundTasks.update(job.taskId, { note: progressText(job) });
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

function buildMeta(
  services: AccountServices,
  groupCode: string,
  job?: ScanJob,
  extra?: { scanned?: number; scannedTime?: number },
): GroupInvitationScanMeta {
  const indexStatus = services.groupInfo.getInvitationIndexStatus?.(BigInt(groupCode)) ?? {
    hasStore: false,
    complete: true,
    indexedEvents: 0,
    updatedAt: 0,
  };
  const complete = indexStatus.complete || job?.status === 'completed';
  const taskStatus: GroupInvitationScanTaskStatus = job
    ? job.status
    : complete && indexStatus.updatedAt > 0
      ? 'completed'
      : 'idle';
  const scannedTime = job?.scannedTime ?? extra?.scannedTime ?? indexStatus.scannedTime;
  return {
    complete,
    taskStatus,
    background: Boolean(job?.taskId),
    pausedByUser: Boolean(job?.pausedByUser),
    scanned: (job?.scanned ?? 0) + (extra?.scanned ?? 0),
    indexedEvents: indexStatus.indexedEvents,
    ...(scannedTime !== undefined ? { scannedTime } : {}),
    updatedAt: indexStatus.updatedAt,
    ...(job?.error ? { error: job.error } : {}),
  };
}

/** 读取指定群当前的群邀请扫描状态元数据（纯同步读取索引状态与后台任务态）。 */
export function groupInvitationScanStatus(
  services: AccountServices,
  groupCode: string,
  extra?: { scanned?: number; scannedTime?: number },
): GroupInvitationScanMeta {
  const ctx = getAppContext();
  const job =
    ctx.account && ctx.services === services
      ? sessions.get(ctx.account)?.jobs.get(groupCode)
      : undefined;
  return buildMeta(services, groupCode, job, extra);
}

/** 控制指定群的群邀请后台分批扫描任务（启动 / 暂停 / 继续 / 重扫 / 转后台 / 状态）。 */
export function manageGroupInvitationTask(
  services: AccountServices,
  input: {
    groupCode: string;
    groupName?: string;
    action: GroupInvitationScanAction;
    pageId?: string;
  },
): GroupInvitationScanMeta {
  const ctx = getAppContext();
  const record = services.accountConfig.getRecord();
  if (
    !ctx.account ||
    ctx.services !== services ||
    !record?.configId ||
    String(record.uin) !== String(ctx.account.context.uin)
  ) {
    throw new Error('账号或数据源已切换');
  }
  const scope: BackgroundTaskScope = { uin: String(record.uin), configId: record.configId };
  const state = sessionJobs(ctx.account);
  const { groupCode, groupName, pageId } = input;
  const action = input.action === 'resume' ? 'start' : input.action;

  let job = state.jobs.get(groupCode);
  if (job && (job.services !== services || job.scope.configId !== scope.configId)) {
    throw new Error('账号或数据源已切换');
  }
  if (job?.taskId && !backgroundTasks.snapshot().some((task) => task.id === job?.taskId)) {
    job.taskId = undefined;
  }

  if (action === 'restart' && job?.busy) {
    throw new Error('当前群扫描批次正在结束，请稍后重试');
  }

  if ((action === 'start' || action === 'restart') && job?.status !== 'running') {
    if (!job || job.status === 'completed') {
      job = {
        groupCode,
        groupName,
        scope,
        services,
        signal: state.stop.signal,
        status: 'running',
        scanned: 0,
      };
      state.jobs.set(groupCode, job);
      if (state.jobs.size > 100) {
        for (const [k, old] of state.jobs) {
          if (old.busy || old.status === 'running' || (old.taskId && old.status !== 'completed'))
            continue;
          state.jobs.delete(k);
          if (state.jobs.size <= 100) break;
        }
      }
    } else {
      if (groupName) job.groupName = groupName;
      job.status = 'running';
      job.pausedByUser = false;
      job.error = undefined;
      publish(job);
    }
    if (action === 'restart') {
      services.groupInfo.resetGroupInvitationIndex?.(BigInt(groupCode));
      job.restart = true;
      job.scanned = 0;
      job.scannedTime = undefined;
    }
    if (!job.taskId && pageId) attachPage(job, pageId);
    void runJob(job);
  }

  if (!job) return buildMeta(services, groupCode);

  if (action === 'pause') {
    job.pausedByUser = true;
    pause(job);
  } else if (action === 'close' && !job.taskId && (!job.pageId || job.pageId === pageId)) {
    pause(job);
  }

  if (action === 'background' && !job.taskId && job.status === 'running') {
    if (groupName) job.groupName = groupName;
    const subject = job.groupName || job.groupCode;
    job.taskId = backgroundTasks.start({
      name: subject,
      display: { action: '扫描群邀请记录', subject },
      kind: 'contacts',
      scope,
      note: progressText(job),
    });
    publish(job);
  }

  return buildMeta(services, groupCode, job);
}
