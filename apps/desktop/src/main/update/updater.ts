/**
 * In-app updater orchestration (unified across Windows / macOS / Linux AppImage).
 *
 * Split of concerns:
 *   - CHECK  — read official signed release feed (fallback GitHub Releases API)
 *     and compare semver immediately. Zero mirror probing or bandwidth tests.
 *   - DOWNLOAD — only when the user actually downloads/retries: rank mirrors by
 *     bandwidth (skipped under data saver), check local baseline + blockmap,
 *     verify-copy local blocks, fetch merged single-range spans with resumable
 *     state (auto-fallback to resumable full download), verify official SHA-256
 *     on all three platforms.
 *   - INSTALL — platform native installer (Windows NSIS, macOS verified staging
 *     worker, Linux atomic AppImage replace), then promote the verified archive
 *     to the single local baseline after the new version finishes first load.
 */

import { app, autoUpdater as nativeAutoUpdater } from 'electron';
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import semver from 'semver';
import { z } from 'zod/v3';
import { TransferGate, shouldPauseTransfer } from '@weq/service/data-saver';
import { JsonStore } from '@weq/service/json-store';
import { transferBehavior } from '@weq/service/network-scope';
import {
  transferCanResume,
  transferOwner,
  transferRestricted,
  watchTransferPolicy,
} from '@weq/service/transfer-policy';
import { DEFAULT_UPDATE_CHECK_INTERVAL_MINUTES } from '@weq/service/update-settings';
import { archiveCompletedTask, backgroundTasks } from '../background_tasks';
import { hostDataSaver, refreshTransferPolicy } from '../data_saver';
import {
  downloadTaskReceipt,
  downloadTaskSnapshot,
  isPendingDownload,
} from '../download_task_receipt';
import { holdTaskOnPage } from '../task_page';
import { announceUpdateAvailableSafe } from '../weq_assistant/update_tweet';
import {
  ensureDiskSpace,
  locateBaseline,
  pendingDir,
  promotePendingBaseline,
  recordPendingBaseline,
  resolvePlatformAssetName,
  type BaselinePlatform,
} from './baseline';
import { buildDifferentialPlan, type BlockMap, type DifferentialPlan } from './blockmap';
import { installLinuxAppImage, launchWindowsInstaller } from './installers';
import {
  finishMacUpdate,
  installMacUpdate,
  prepareMacUpdate,
  usesMacVerifiedArchiveUpdater,
} from './mac';
import type { MacUpdatePlan } from './mac_install';
import { isPackageManaged, managedUpdateHint } from './managed';
import { manifestName, releaseDownloadBases, selectDownloadMirrors } from './mirrors';
import {
  fetchOfficialArchive,
  verifyOfficialArchive,
  type OfficialArchive,
} from './official_archive';
import { resolveUpdateRelease } from './releases';
import { UpdateCheckScheduler } from './scheduler';
import {
  getUpdateState,
  setUpdateActions,
  setUpdateState,
  updateBus,
  type UpdateDownloadTask,
  type UpdateEvent,
  type UpdateProgress,
  type UpdateState,
} from './state';
import {
  BaselineCorruptedError,
  RangeUnsupportedError,
  executeDifferentialDownload,
  executeFullDownload,
  fetchRemoteAppImageTail,
  fetchVerifiedBlockMap,
  type TransferProgressEvent,
} from './transfer';

let cancelActiveTransfer: (() => void) | undefined;
let updateSizePolicy: ((bytes: number) => void) | undefined;
let updatesDataRoot: string | undefined;

let lastCheckedAt = 0;
let speedTestedKey: string | undefined;
let cachedRankedMirrors: string[] = [];
const CHECK_TTL_MS = 5 * 60_000;
let preferences = { get: () => false, set: (_enabled: boolean): void => {} };
let preferenceRevision = 0;
const intervalPreferences = {
  getInterval: () => DEFAULT_UPDATE_CHECK_INTERVAL_MINUTES,
  setInterval: (_minutes: number): void => {},
};

function hasPausedOrFailedTask(): boolean {
  const saved = lastDownload;
  if (!saved) return false;
  const task = backgroundTasks.snapshot().find((item) => item.id === saved.id);
  return task?.status === 'paused' || task?.status === 'failed';
}

const updateScheduler = new UpdateCheckScheduler(async () => {
  // 下载中、已完成、安装中，或有待继续/待重试的失败任务时，不自动重查覆盖现场。
  if (downloading || downloaded || installing || hasPausedOrFailedTask()) return;
  try {
    await checkForUpdate(true);
  } catch (error) {
    updateBus.emit('event', { kind: 'check-failed' } satisfies UpdateEvent);
    throw error;
  }
});

export function startAutomaticUpdateChecks(): void {
  if (!app.isPackaged) return;
  updateScheduler.configure(intervalPreferences.getInterval(), true);
  app.once('will-quit', () => updateScheduler.stop());
}

export function setCheckPrerelease(enabled: boolean): void {
  if (downloading || installing) throw new Error('请等待当前更新完成后再切换测试版检查');
  preferences.set(enabled);
  preferenceRevision++;
  setUpdateState(null);
  speedTestedKey = undefined;
  cachedRankedMirrors = [];
  downloaded = false;
  downloadedArchive = null;
  macPlan = null;
  clearInstallTaskActions();
  restoreUpdateTask();
}

function isDev(): boolean {
  return !app.isPackaged;
}

function packageManaged(): boolean {
  return isPackageManaged({ env: process.env, execPath: process.execPath, exists: existsSync });
}

function isNewer(latest: string, current: string): boolean {
  const a = semver.valid(latest);
  const b = semver.valid(current);
  return a && b ? semver.gt(a, b) : false;
}

function updatesRootDir(): string {
  if (updatesDataRoot) return join(updatesDataRoot, 'updates');
  try {
    if (typeof app.getPath === 'function') return join(app.getPath('userData'), 'updates');
  } catch {
    /* 测试环境可能未 stub app.getPath */
  }
  return join(tmpdir(), 'weq-updates');
}

function fmtMiB(bytes: number): string {
  return (bytes / 1048576).toFixed(1);
}

/**
 * 纯版本检查：仅读取官方签名 release-feed（回退 GitHub Releases API），
 * 立即汇报是否存在新版本，不做任何下载加速站探活或带宽测速。
 */
export async function checkForUpdate(force = false): Promise<UpdateState> {
  const current = app.getVersion();
  const cached = getUpdateState();
  const includePrerelease = preferences.get();
  const revision = preferenceRevision;
  if (
    !force &&
    cached &&
    cached.includePrerelease === includePrerelease &&
    Date.now() - lastCheckedAt < CHECK_TTL_MS
  ) {
    return cached;
  }

  updateBus.emit('event', { kind: 'checking' } satisfies UpdateEvent);
  const release = await resolveUpdateRelease(includePrerelease, manifestName(), force);
  if (revision !== preferenceRevision) throw new Error('更新检查选项已改变，请重新检查');
  const hasUpdate = isNewer(release.version, current);
  const fileName =
    release.fileName ??
    (hasUpdate
      ? resolvePlatformAssetName(release.version, process.platform, process.arch)
      : undefined);

  const sameVersion = cached?.latest === release.version && cached?.channel === release.channel;
  const state: UpdateState = {
    includePrerelease,
    channel: release.channel,
    tag: release.tag,
    current,
    latest: release.version,
    hasUpdate,
    base: sameVersion ? cached.base : null,
    ranked: sameVersion ? cached.ranked : [],
    fileName,
    archive: release.archive,
    blockMapAsset: release.blockMapAsset,
    blockMapSizeHint: release.blockMapSizeHint,
    managed: packageManaged(),
  };
  if (!sameVersion) {
    speedTestedKey = undefined;
    cachedRankedMirrors = [];
  }
  setUpdateState(state);
  emitDownloadTask();
  lastCheckedAt = Date.now();

  updateBus.emit('event', {
    kind: 'chosen',
    base: state.base ?? '',
    ranked: state.ranked,
    latest: release.version,
    hasUpdate,
  } satisfies UpdateEvent);

  if (hasUpdate) {
    updateBus.emit('event', { kind: 'available', latest: release.version } satisfies UpdateEvent);
    announceUpdateAvailableSafe(release.version);
  }
  return state;
}

let downloaded = false;
let installing = false;
let downloading = false;
let downloadedArchive: { file: string; version: string; platform: BaselinePlatform } | null = null;
let macPlan: MacUpdatePlan | null = null;
let activeTaskId: string | undefined;
let latestTaskId: string | undefined;
let lastDownload: UpdateReceipt | undefined;
let lastProgress: UpdateProgress | undefined;
let lastDownloadEvent = 'null';

const updateReceipt = downloadTaskReceipt.extend({
  version: z
    .string()
    .refine((value) => !!semver.valid(value))
    .optional(),
  tag: z.string().optional(),
  channel: z.string().optional(),
  fileName: z.string().optional(),
  sha256: z.string().optional(),
  size: z.number().int().positive().optional(),
  blockMapName: z.string().optional(),
  blockMapSha256: z.string().optional(),
  blockMapSize: z.number().int().positive().optional(),
  blockMapSizeHint: z.number().int().positive().optional(),
  includePrerelease: z.boolean(),
});
type UpdateReceipt = z.infer<typeof updateReceipt>;
let downloadStore: JsonStore<{ current?: UpdateReceipt }> | undefined;

interface DownloadTarget {
  version: string;
  tag: string;
  channel: string;
  fileName: string;
  includePrerelease: boolean;
  archive?: OfficialArchive;
  blockMapAsset?: { name: string; sha256?: string; size?: number };
  blockMapSizeHint?: number;
}

function updatePresentation(version?: string) {
  return {
    kind: 'update' as const,
    name: '下载 WeQ 更新',
    display: { action: '下载 WeQ 更新', subject: version },
  };
}

function getDownloadTask(): UpdateDownloadTask | null {
  const saved = lastDownload;
  if (!saved) return null;
  const latest = getUpdateState()?.latest;
  if (!downloading && !downloaded && latest && saved.version && saved.version !== latest)
    return null;
  const task = backgroundTasks.snapshot().find((item) => item.id === saved.id);
  if (!task || task.status === 'cancelled' || (task.status === 'completed' && !downloaded))
    return null;
  const { id, status, statusLabel, actions, foreground, note } = task;
  return {
    id,
    status,
    statusLabel,
    actions,
    foreground,
    note,
    version: saved.version,
    progress: lastProgress,
  };
}

function emitDownloadTask() {
  const task = getDownloadTask();
  const key = JSON.stringify(
    task && [task.id, task.status, task.statusLabel, task.actions, task.foreground, task.version],
  );
  if (key === lastDownloadEvent) return;
  lastDownloadEvent = key;
  updateBus.emit('event', { kind: 'download-task', task } satisfies UpdateEvent);
}

function backgroundDownload(id: string) {
  const saved = lastDownload;
  const task = getDownloadTask();
  if (task?.id !== id || saved?.id !== id || !task.foreground || !isPendingDownload(task.status))
    return;
  const updated = { ...saved, foreground: false };
  try {
    downloadStore?.replace({ current: updated }, true);
  } catch (error) {
    console.warn('[更新] 任务记录保存失败', error);
  }
  lastDownload = updated;
  backgroundTasks.setForeground(id, false);
  emitDownloadTask();
}

function restoreUpdateTask(dataRoot?: string) {
  const saved = lastDownload;
  if (!saved) return;
  const { version, includePrerelease, ...rest } = saved;
  const task = {
    id: rest.id,
    status: rest.status,
    statusLabel: rest.statusLabel,
    foreground: rest.foreground,
    note: rest.note,
    progress: rest.progress,
    startedAt: rest.startedAt,
    updatedAt: rest.updatedAt,
  };
  latestTaskId = saved.id;
  const installed = version !== undefined && !isNewer(version, app.getVersion());
  const channelChanged = includePrerelease !== preferences.get();
  const managed = packageManaged();
  const matches = !installed && !channelChanged && !managed;
  const status = matches
    ? saved.status === 'failed'
      ? 'failed'
      : 'paused'
    : installed && saved.status === 'completed'
      ? 'completed'
      : 'cancelled';
  backgroundTasks.project(
    {
      ...task,
      ...updatePresentation(version),
      foreground: Boolean(saved.foreground) && !isPendingDownload(saved.status),
      status,
      statusLabel: status === 'paused' ? '等待继续' : undefined,
      note: installed
        ? '当前 WeQ 已达到该版本，无需继续下载。'
        : managed
          ? '当前由包管理器维护，请通过包管理器更新。'
          : channelChanged
            ? '更新渠道已变更，请在版本与更新中重新检查。'
            : status === 'paused'
              ? '继续下载将优先校验并断点续传已下载部分。'
              : saved.note,
      actions: [],
    },
    matches ? [retryUpdateAction(saved.id, status === 'failed' ? 'retry' : 'continue')] : [],
  );
  if (status === 'completed' && dataRoot) {
    app.once('browser-window-created', (_event, window) => {
      window.webContents.once('did-finish-load', () => archiveCompletedTask(dataRoot, task.id));
    });
  }
  emitDownloadTask();
}

function clearInstallTaskActions() {
  if (latestTaskId) backgroundTasks.setActions(latestTaskId, []);
}

function retryUpdateAction(id: string, action: 'retry' | 'continue') {
  return {
    id: action,
    label: action === 'retry' ? '重试下载' : '继续下载',
    run: () => {
      assertDownloadAvailable();
      if (lastDownload?.id !== id) throw new Error('更新任务已变更，请重新检查更新');
      void startDownload(id).catch(() => {});
    },
  };
}

function installFailed(error: unknown): void {
  installing = false;
  updateBus.emit('event', {
    kind: 'error',
    message: error instanceof Error ? error.message : String(error),
  } satisfies UpdateEvent);
}

function assertDownloadAvailable() {
  if (isDev()) throw new Error('开发模式不支持自更新，请使用打包后的安装版。');
  if (packageManaged()) throw new Error(managedUpdateHint(true) ?? '当前安装不支持自动更新。');
}

function resolveCurrentPlatform(): BaselinePlatform {
  if (
    process.platform === 'win32' ||
    process.platform === 'darwin' ||
    process.platform === 'linux'
  ) {
    return process.platform;
  }
  throw new Error(`当前平台不支持应用内更新：${process.platform}`);
}

export async function startDownload(
  resumeId?: string,
  foreground?: boolean,
  pageId?: string,
): Promise<void> {
  assertDownloadAvailable();
  if (downloading || installing) return;
  const saved = lastDownload;
  const savedTask = saved && backgroundTasks.snapshot().find((task) => task.id === saved.id);
  const check = getUpdateState();
  const includePrerelease = preferences.get();
  let version = check?.hasUpdate ? (check.latest ?? undefined) : undefined;
  let channel = version ? (check?.channel ?? 'latest') : undefined;
  const reuse =
    savedTask &&
    saved &&
    savedTask.status !== 'cancelled' &&
    saved.includePrerelease === includePrerelease &&
    (resumeId === saved.id ||
      (savedTask.status !== 'completed' &&
        (!version ||
          !saved.version ||
          (saved.version === version && (!saved.channel || saved.channel === channel)))));
  if (resumeId && !reuse) throw new Error('更新任务已变更，请重新检查更新');
  if (reuse && saved.version) version = saved.version;
  if (reuse && saved.channel) channel = saved.channel;

  const expectedVersion = version;
  const expectedChannel = channel;
  let targetMeta: Partial<DownloadTarget> = reuse
    ? {
        version: saved.version,
        tag: saved.tag,
        channel: saved.channel,
        fileName: saved.fileName,
        archive:
          saved.sha256 && saved.size ? { sha256: saved.sha256, size: saved.size } : undefined,
        blockMapAsset: saved.blockMapName
          ? {
              name: saved.blockMapName,
              sha256: saved.blockMapSha256,
              size: saved.blockMapSize,
            }
          : undefined,
        blockMapSizeHint: saved.blockMapSizeHint,
      }
    : {};

  downloading = true;
  downloaded = false;
  downloadedArchive = null;
  macPlan = null;
  lastProgress = undefined;
  clearInstallTaskActions();
  if (pageId) {
    foreground =
      (!reuse || Boolean(savedTask.foreground)) &&
      holdTaskOnPage(pageId, 'software-update', () => backgroundDownload(taskId));
  }
  const taskId = reuse
    ? saved.id
    : backgroundTasks.start({ ...updatePresentation(version), foreground });
  if (reuse && foreground !== undefined) backgroundTasks.setForeground(taskId, foreground);
  latestTaskId = taskId;
  activeTaskId = taskId;
  backgroundTasks.resume(taskId);
  backgroundTasks.update(taskId, { progress: undefined, note: undefined, statusLabel: undefined });

  const persist = (forceWrite = false) => {
    const task = backgroundTasks.snapshot().find((item) => item.id === taskId);
    if (!task) return;
    lastDownload = {
      ...downloadTaskSnapshot(task),
      version,
      tag: targetMeta.tag,
      channel,
      fileName: targetMeta.fileName,
      sha256: targetMeta.archive?.sha256,
      size: targetMeta.archive?.size,
      blockMapName: targetMeta.blockMapAsset?.name,
      blockMapSha256: targetMeta.blockMapAsset?.sha256,
      blockMapSize: targetMeta.blockMapAsset?.size,
      blockMapSizeHint: targetMeta.blockMapSizeHint,
      includePrerelease,
    };
    emitDownloadTask();
    if (!downloadStore) return;
    const previous = downloadStore.data.current;
    if (
      !forceWrite &&
      previous?.id === taskId &&
      previous.status === task.status &&
      previous.foreground === task.foreground &&
      previous.version === version &&
      previous.channel === channel &&
      previous.statusLabel === task.statusLabel &&
      Math.floor((previous.progress ?? 0) / 10) === Math.floor((task.progress ?? 0) / 10)
    )
      return;
    try {
      downloadStore.replace({ current: lastDownload }, true);
    } catch (error) {
      console.warn('[更新] 任务记录保存失败', error);
    }
  };
  persist(true);

  const gate = new TransferGate();
  if (resumeId && savedTask?.status === 'paused') gate.continue();
  let owner = transferOwner();
  let total = 0;
  let received = 0;
  let policyPaused = false;
  let verifying = false;
  const updatePolicy = () => {
    if (verifying) return;
    const behavior = transferBehavior();
    const restricted = transferRestricted(owner) || (policyPaused && !transferCanResume(owner));
    policyPaused = restricted;
    const blocked = shouldPauseTransfer(restricted, false, total, received, behavior);
    if (!blocked && gate.pauseReasons.includes('network') && !behavior.dataSaverAutoResume)
      gate.restrict('resume-required', true);
    if (!blocked && behavior.dataSaverAutoResume) gate.restrict('resume-required', false);
    gate.restrict('network', blocked);
    if (gate.paused) {
      cancelActiveTransfer?.();
      backgroundTasks.finish(taskId, 'paused', {
        statusLabel: gate.pauseReasons.includes('user') ? '已暂停' : '省流量模式已暂停',
      });
      backgroundTasks.setActions(taskId, [
        {
          id: 'continue',
          label: '继续下载',
          run: () => {
            gate.continue();
            updatePolicy();
          },
        },
      ]);
    } else {
      backgroundTasks.resume(taskId);
      backgroundTasks.setActions(taskId, [
        {
          id: 'pause',
          label: '暂停',
          run: () => {
            gate.pause();
            updatePolicy();
          },
        },
      ]);
    }
    persist();
  };

  const emitProgress = (progress: UpdateProgress) => {
    lastProgress = progress;
    updateBus.emit('progress', progress);
    verifying = progress.phase === 'verifying';
    if (progress.phase === 'selecting') {
      backgroundTasks.update(taskId, { statusLabel: '正在选择加速站', progress: undefined });
      persist();
      return;
    }
    if (progress.phase === 'planning') {
      backgroundTasks.update(taskId, { statusLabel: '正在计算更新差异', progress: undefined });
      persist();
      return;
    }
    if (progress.phase === 'reusing') {
      backgroundTasks.update(taskId, {
        statusLabel: '正在复用本地文件',
        progress: undefined,
        note: `已复用本地 ${fmtMiB(progress.transferred)} / ${fmtMiB(progress.total)} MiB`,
      });
      persist();
      return;
    }
    if (progress.phase === 'verifying') {
      backgroundTasks.resume(taskId);
      backgroundTasks.update(taskId, { statusLabel: '正在校验更新包' });
      backgroundTasks.setActions(taskId, []);
      persist(true);
      return;
    }
    total = progress.total;
    received = progress.transferred;
    updatePolicy();
    const reusedSuffix =
      progress.mode === 'differential' && progress.reusedBytes
        ? `（增量，已复用 ${fmtMiB(progress.reusedBytes)} MiB）`
        : '';
    backgroundTasks.update(taskId, {
      statusLabel: progress.mode === 'differential' ? '增量下载中' : undefined,
      progress: total > 0 ? (received / total) * 100 : undefined,
      note: `${fmtMiB(received)} / ${total > 0 ? fmtMiB(total) : '未知'} MiB${reusedSuffix}`,
    });
    persist();
  };

  updateSizePolicy = (bytes) => {
    verifying = false;
    total = bytes;
    received = 0;
    updatePolicy();
  };

  let unwatch: (() => void) | undefined;
  try {
    await refreshTransferPolicy();
    owner = transferOwner();
    unwatch = watchTransferPolicy(updatePolicy);
    updatePolicy();

    await runDownloadPipeline({
      expectedVersion,
      expectedChannel,
      includePrerelease,
      persistedTarget: targetMeta,
      gate,
      onTargetResolved: (resolved) => {
        version = resolved.version;
        channel = resolved.channel;
        targetMeta = resolved;
        backgroundTasks.update(taskId, { display: updatePresentation(resolved.version).display });
        persist(true);
      },
      onProgress: emitProgress,
    });

    backgroundTasks.resume(taskId);
    backgroundTasks.finish(taskId, 'completed', { note: '更新包已下载，等待重启安装' });
    backgroundTasks.setActions(taskId, [
      {
        id: 'install',
        label: '重启并安装',
        run: () => {
          if (latestTaskId !== taskId) throw new Error('请选择当前已下载的更新');
          quitAndInstall();
        },
      },
    ]);
    persist(true);
  } catch (error) {
    backgroundTasks.resume(taskId);
    const message = error instanceof Error ? error.message : String(error);
    backgroundTasks.finish(taskId, 'failed', { note: message });
    backgroundTasks.setActions(taskId, [retryUpdateAction(taskId, 'retry')]);
    // 先广播带「重试下载」按钮的任务失败状态，再发 error 事件，避免 UI 闪回「检查更新」。
    persist(true);
    updateBus.emit('event', { kind: 'error', message } satisfies UpdateEvent);
    throw error;
  } finally {
    unwatch?.();
    cancelActiveTransfer = undefined;
    updateSizePolicy = undefined;
    activeTaskId = undefined;
    downloading = false;
    persist();
  }
}

async function resolveDownloadTarget(options: {
  expectedVersion?: string;
  expectedChannel?: string;
  includePrerelease: boolean;
  persistedTarget: Partial<DownloadTarget>;
  platform: BaselinePlatform;
}): Promise<DownloadTarget> {
  let state = getUpdateState();
  const hasPersistedVersion = Boolean(options.persistedTarget.version);

  // 只有在内存中无可用更新、且持久化重试记录里也没有目标版本时，才补做一次版本检查。
  if (!state?.hasUpdate && !hasPersistedVersion) {
    state = await checkForUpdate(true);
  }

  if (state?.hasUpdate && state.latest) {
    if (options.expectedVersion && state.latest !== options.expectedVersion) {
      throw new Error(
        `原任务是 ${options.expectedVersion}，当前可用版本为 ${state.latest}；请在版本与更新中明确发起新下载。`,
      );
    }
    const stateChannel = state.channel ?? 'latest';
    if (options.expectedChannel && stateChannel !== options.expectedChannel) {
      throw new Error('原任务的更新渠道已变更，请在版本与更新中明确发起新下载。');
    }
    const version = state.latest;
    if (!semver.valid(version) || !isNewer(version, app.getVersion())) {
      throw new Error('当前已是最新版本或更新版本无效。');
    }
    const fileName =
      state.fileName ?? resolvePlatformAssetName(version, options.platform, process.arch);
    return {
      version,
      tag: state.tag ?? `v${version}`,
      channel: stateChannel,
      fileName,
      includePrerelease: options.includePrerelease,
      archive: state.archive,
      blockMapAsset: state.blockMapAsset,
      blockMapSizeHint: state.blockMapSizeHint,
    };
  }

  // 下载失败/重启后的重试直接复用已持久化目标信息，不再重复触发检查更新。
  if (hasPersistedVersion && options.persistedTarget.version) {
    const version = options.persistedTarget.version;
    if (!semver.valid(version) || !isNewer(version, app.getVersion())) {
      throw new Error('当前 WeQ 已达到该版本，无需继续下载。');
    }
    const fileName =
      options.persistedTarget.fileName ??
      resolvePlatformAssetName(version, options.platform, process.arch);
    return {
      version,
      tag: options.persistedTarget.tag ?? `v${version}`,
      channel: options.persistedTarget.channel ?? 'latest',
      fileName,
      includePrerelease: options.includePrerelease,
      archive: options.persistedTarget.archive,
      blockMapAsset: options.persistedTarget.blockMapAsset,
      blockMapSizeHint: options.persistedTarget.blockMapSizeHint,
    };
  }

  throw new Error('当前已是最新版本或没有可用的更新源。');
}

async function runDownloadPipeline(options: {
  expectedVersion?: string;
  expectedChannel?: string;
  includePrerelease: boolean;
  persistedTarget: Partial<DownloadTarget>;
  gate: TransferGate;
  onTargetResolved: (target: DownloadTarget) => void;
  onProgress: (progress: UpdateProgress) => void;
}): Promise<void> {
  const platform = resolveCurrentPlatform();
  const target = await resolveDownloadTarget({
    expectedVersion: options.expectedVersion,
    expectedChannel: options.expectedChannel,
    includePrerelease: options.includePrerelease,
    persistedTarget: options.persistedTarget,
    platform,
  });

  // 1. 三端统一锚定官方 SHA-256 与精确字节大小。
  const official: OfficialArchive =
    target.archive ??
    (await fetchOfficialArchive(target.version, target.fileName, target.includePrerelease));
  target.archive = official;
  options.onTargetResolved(target);

  // 2. 准备落盘目录；若上次已完整下好且通过官方 SHA-256 核验，直接复用。
  const updatesRoot = updatesRootDir();
  const pendingRoot = pendingDir(updatesRoot);
  await mkdir(pendingRoot, { recursive: true });
  const targetPath = join(pendingRoot, target.fileName);
  const savedBlockMapPath =
    platform === 'linux' ? undefined : join(pendingRoot, `${target.fileName}.blockmap`);

  let alreadyVerified = false;
  try {
    await verifyOfficialArchive(targetPath, official);
    alreadyVerified = true;
  } catch {
    alreadyVerified = false;
  }

  let rankedBases: string[] = [];
  if (!alreadyVerified) {
    await options.gate.wait();
    // 3. 真正下载时才选源与带宽测速（同版本/同文件测过则直接复用）。
    const state = getUpdateState();
    const initialBases =
      state?.latest === target.version && state.ranked.length > 0
        ? state.ranked
        : cachedRankedMirrors.length > 0 &&
            speedTestedKey === `${target.version}:${target.fileName}`
          ? cachedRankedMirrors
          : releaseDownloadBases(target.tag);

    const speedKey = `${target.version}:${target.fileName}`;
    const shouldSample =
      speedTestedKey !== speedKey &&
      initialBases.length > 1 &&
      !options.gate.paused &&
      !(await hostDataSaver());

    if (shouldSample) {
      options.onProgress({
        phase: 'selecting',
        mode: 'full',
        percent: 0,
        transferred: 0,
        total: 0,
        bytesPerSecond: 0,
      });
      rankedBases = await selectDownloadMirrors({
        tag: target.tag,
        fileName: target.fileName,
        sampleBandwidth: true,
        bases: initialBases,
      });
      speedTestedKey = speedKey;
      cachedRankedMirrors = rankedBases;
    } else {
      rankedBases = initialBases;
    }

    if (rankedBases.length === 0) {
      throw new Error('没有可用的更新下载源');
    }

    const activeBase = rankedBases[0]!;
    if (state && state.latest === target.version) {
      setUpdateState({ ...state, base: activeBase, ranked: rankedBases });
    }
    updateBus.emit('event', {
      kind: 'chosen',
      base: activeBase,
      ranked: rankedBases,
      latest: target.version,
      hasUpdate: true,
    } satisfies UpdateEvent);

    // 4. 磁盘空间预检（macOS 解压与原子替换需要更高余量）。
    await options.gate.wait();
    await ensureDiskSpace(pendingRoot, official.size * (platform === 'darwin' ? 3 : 2));

    // 5. 尝试构建三端统一 blockmap 差分计划；任一步不满足条件则无感退回整包。
    options.onProgress({
      phase: 'planning',
      mode: 'differential',
      percent: 0,
      transferred: 0,
      total: 0,
      bytesPerSecond: 0,
    });

    let plan: DifferentialPlan | null = null;
    let baselineFilePath: string | null = null;
    let savedNewBlockMap = false;

    try {
      const baseline = await locateBaseline({
        updatesRoot,
        currentVersion: app.getVersion(),
        platform,
        arch: process.arch,
      });

      if (platform === 'linux') {
        if (baseline?.kind === 'appimage') {
          const remoteTail = await fetchRemoteAppImageTail({
            bases: rankedBases.slice(0, 6),
            fileName: target.fileName,
            totalSize: official.size,
            blockMapSizeHint: target.blockMapSizeHint,
          });
          plan = buildDifferentialPlan(baseline.blockMap, remoteTail.blockMap, official.size, {
            tailBytes: remoteTail.tailBytes,
          });
          if (plan) baselineFilePath = baseline.filePath;
        }
      } else {
        const bmFileName = target.blockMapAsset?.name ?? `${target.fileName}.blockmap`;
        const expectedBm =
          target.blockMapAsset?.sha256 && target.blockMapAsset?.size
            ? { sha256: target.blockMapAsset.sha256, size: target.blockMapAsset.size }
            : undefined;
        let newBlockMap: BlockMap | undefined;
        try {
          const fetched = await fetchVerifiedBlockMap({
            bases: rankedBases.slice(0, 6),
            fileName: bmFileName,
            expected: expectedBm,
          });
          newBlockMap = fetched.blockMap;
          if (savedBlockMapPath) {
            await writeFile(savedBlockMapPath, fetched.rawBytes);
            savedNewBlockMap = true;
          }
        } catch {
          newBlockMap = undefined;
        }

        if (baseline && newBlockMap) {
          let oldBlockMap: BlockMap | undefined = baseline.blockMap;
          if (!oldBlockMap && baseline.kind === 'legacy-win') {
            try {
              const oldBases = releaseDownloadBases(`v${app.getVersion()}`);
              const fetchedOld = await fetchVerifiedBlockMap({
                bases: oldBases.slice(0, 4),
                fileName: baseline.blockMapFileName,
              });
              oldBlockMap = fetchedOld.blockMap;
            } catch {
              oldBlockMap = undefined;
            }
          }
          if (oldBlockMap) {
            plan = buildDifferentialPlan(oldBlockMap, newBlockMap, official.size);
            if (plan) baselineFilePath = baseline.filePath;
          }
        }
      }
    } catch {
      plan = null;
    }

    const reportActiveBase = (base: string) => {
      const currentState = getUpdateState();
      if (currentState && currentState.latest === target.version && currentState.base !== base) {
        setUpdateState({ ...currentState, base });
      }
      updateBus.emit('event', {
        kind: 'chosen',
        base,
        ranked: rankedBases,
        latest: target.version,
        hasUpdate: true,
      } satisfies UpdateEvent);
    };

    const forwardTransferProgress = (event: TransferProgressEvent) => {
      options.onProgress({
        phase: event.phase,
        mode: event.mode,
        percent: event.percent,
        transferred: event.transferred,
        total: event.total,
        bytesPerSecond: event.bytesPerSecond,
        reusedBytes: event.reusedBytes,
      });
    };

    // 6. 执行差分传输；旧块损坏或全部镜像不支持 206 时，重新过省流量门控并切回整包。
    let usedDifferential = false;
    if (plan && baselineFilePath) {
      updateSizePolicy?.(plan.downloadBytes);
      try {
        await executeDifferentialDownload({
          bases: rankedBases,
          fileName: target.fileName,
          version: target.version,
          sha256: official.sha256,
          oldFilePath: baselineFilePath,
          targetPath,
          plan,
          gate: options.gate,
          onActiveBase: reportActiveBase,
          onProgress: forwardTransferProgress,
          onControllerChange: (cancel) => {
            cancelActiveTransfer = cancel;
          },
        });
        usedDifferential = true;
      } catch (error) {
        if (
          !(error instanceof BaselineCorruptedError) &&
          !(error instanceof RangeUnsupportedError)
        ) {
          throw error;
        }
        await rm(`${targetPath}.resume.json`, { force: true }).catch(() => {});
      }
    }

    if (!usedDifferential) {
      updateSizePolicy?.(official.size);
      await executeFullDownload({
        bases: rankedBases,
        fileName: target.fileName,
        version: target.version,
        sha256: official.sha256,
        totalSize: official.size,
        targetPath,
        gate: options.gate,
        onActiveBase: reportActiveBase,
        onProgress: forwardTransferProgress,
        onControllerChange: (cancel) => {
          cancelActiveTransfer = cancel;
        },
      });
    }

    // 7. 三端统一核验官方 SHA-256；若差分产物罕见校验失败，清理后自动回退整包重试一次。
    options.onProgress({
      phase: 'verifying',
      mode: usedDifferential ? 'differential' : 'full',
      percent: 100,
      transferred: official.size,
      total: official.size,
      bytesPerSecond: 0,
    });
    try {
      await verifyOfficialArchive(targetPath, official);
    } catch (verifyError) {
      if (!usedDifferential) throw verifyError;
      await rm(targetPath, { force: true }).catch(() => {});
      await rm(`${targetPath}.resume.json`, { force: true }).catch(() => {});
      updateSizePolicy?.(official.size);
      await executeFullDownload({
        bases: rankedBases,
        fileName: target.fileName,
        version: target.version,
        sha256: official.sha256,
        totalSize: official.size,
        targetPath,
        gate: options.gate,
        onActiveBase: reportActiveBase,
        onProgress: forwardTransferProgress,
        onControllerChange: (cancel) => {
          cancelActiveTransfer = cancel;
        },
      });
      options.onProgress({
        phase: 'verifying',
        mode: 'full',
        percent: 100,
        transferred: official.size,
        total: official.size,
        bytesPerSecond: 0,
      });
      await verifyOfficialArchive(targetPath, official);
    }

    // 首次走整包时也尽量顺手存下 ~200KB 的新 blockmap，让下一次更新立刻享受增量。
    if (savedBlockMapPath && !savedNewBlockMap) {
      const bmFileName = target.blockMapAsset?.name ?? `${target.fileName}.blockmap`;
      const expectedBm =
        target.blockMapAsset?.sha256 && target.blockMapAsset?.size
          ? { sha256: target.blockMapAsset.sha256, size: target.blockMapAsset.size }
          : undefined;
      try {
        const fetched = await fetchVerifiedBlockMap({
          bases: rankedBases.slice(0, 4),
          fileName: bmFileName,
          expected: expectedBm,
        });
        await writeFile(savedBlockMapPath, fetched.rawBytes);
      } catch {
        /* 仅影响下次是否能差分，不阻塞本次安装。 */
      }
    }
  } else {
    options.onProgress({
      phase: 'verifying',
      mode: 'full',
      percent: 100,
      transferred: official.size,
      total: official.size,
      bytesPerSecond: 0,
    });
  }

  // 8. macOS 额外执行官方归档解压 + 固定证书深度验签 + 同卷 staging 准备。
  if (usesMacVerifiedArchiveUpdater()) {
    macPlan = await prepareMacUpdate(targetPath, target.version, target.includePrerelease);
  }

  await recordPendingBaseline(updatesRoot, {
    version: target.version,
    fileName: target.fileName,
    sha256: official.sha256,
    size: official.size,
    platform,
    arch: process.arch,
    archivePath: targetPath,
    ...(savedBlockMapPath && existsSync(savedBlockMapPath)
      ? { blockMapPath: savedBlockMapPath }
      : {}),
  });

  downloadedArchive = { file: targetPath, version: target.version, platform };
  downloaded = true;
  updateBus.emit('event', { kind: 'downloaded', latest: target.version } satisfies UpdateEvent);
}

/** 安装已获用户确认，退出时不再重复询问普通助手依赖。 */
export function isInstallingUpdate(): boolean {
  return installing;
}

function quitAfterNativeInstallStart(): void {
  setImmediate(() => {
    try {
      nativeAutoUpdater?.emit?.('before-quit-for-update');
    } catch {
      /* 测试环境可能未提供原生 autoUpdater */
    }
    app.quit();
  });
}

/** 下载验证完成后退出、安装并重新打开应用。 */
export function quitAndInstall(): void {
  if (isDev()) throw new Error('开发模式不支持自更新。');
  if (packageManaged()) throw new Error(managedUpdateHint(true) ?? '当前安装不支持自动更新。');
  if (!downloaded || (!macPlan && !downloadedArchive)) {
    throw new Error('更新尚未下载完成，请先下载更新。');
  }
  if (installing) return;
  installing = true;
  updateBus.emit('event', { kind: 'installing' } satisfies UpdateEvent);

  const runInstall = async (): Promise<void> => {
    if (macPlan) {
      await installMacUpdate(macPlan);
      return;
    }
    if (!downloadedArchive) throw new Error('更新包文件缺失，请重新下载。');
    if (downloadedArchive.platform === 'win32') {
      await launchWindowsInstaller({
        installerPath: downloadedArchive.file,
        resourcesPath: process.resourcesPath,
      });
      quitAfterNativeInstallStart();
      return;
    }
    if (downloadedArchive.platform === 'linux') {
      const appImagePath = process.env.APPIMAGE?.trim();
      if (!appImagePath) {
        throw new Error('未检测到当前 AppImage 路径，请手动替换更新。');
      }
      await installLinuxAppImage({
        downloadedFile: downloadedArchive.file,
        appImagePath,
      });
      quitAfterNativeInstallStart();
      return;
    }
    throw new Error(`当前平台不支持自动安装：${downloadedArchive.platform}`);
  };

  void runInstall().catch(installFailed);
}

/** 新版本启动首屏完成后清理旧现场并晋升本地增量基准。 */
export async function finishAppUpdate(): Promise<void> {
  if (!app.isPackaged) return;
  if (process.platform === 'darwin') {
    await finishMacUpdate();
  }
  await promotePendingBaseline({
    updatesRoot: updatesRootDir(),
    runningVersion: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
  }).catch((error) => {
    console.warn('[update] 增量基准晋升失败', error);
  });
}

/** Wire this Electron implementation into the shell-agnostic update router. */
export function installUpdateActions(
  options?: typeof preferences & Partial<typeof intervalPreferences> & { dataRoot?: string },
): void {
  if (options) preferences = options;
  if (options?.getInterval) intervalPreferences.getInterval = options.getInterval;
  if (options?.setInterval) intervalPreferences.setInterval = options.setInterval;
  if (options?.dataRoot) updatesDataRoot = options.dataRoot;
  if (options?.dataRoot && !isDev()) {
    downloadStore = new JsonStore(
      join(options.dataRoot, `app-update-task-${process.platform}-${process.arch}.json`),
      () => ({}),
      {
        normalize: (value) => z.object({ current: updateReceipt.optional() }).parse(value),
      },
    );
    lastDownload = downloadStore.data.current;
    restoreUpdateTask(options.dataRoot);
  }
  if (app.isPackaged) {
    // 等新版本真正完成首个页面加载，再清理回退副本并晋升增量基准。
    app.once('browser-window-created', (_event, window) => {
      window.webContents.once('did-finish-load', () => {
        void finishAppUpdate();
      });
    });
  }
  setUpdateActions({
    getInterval: () => intervalPreferences.getInterval(),
    setInterval: (minutes) => {
      intervalPreferences.setInterval(minutes);
      if (app.isPackaged) updateScheduler.configure(minutes);
    },
    getPrerelease: () => preferences.get(),
    setPrerelease: setCheckPrerelease,
    supported: true,
    check: checkForUpdate,
    assertDownloadAvailable,
    startDownload: (foreground, pageId) => startDownload(undefined, foreground, pageId),
    getDownloadTask,
    backgroundDownload,
    forgetDownloadTask,
    quitAndInstall,
  });
}

function forgetDownloadTask(id: string) {
  if (activeTaskId === id) return false;
  if (downloadStore?.data.current?.id === id) downloadStore.replace({}, true);
  if (lastDownload?.id === id) lastDownload = undefined;
  emitDownloadTask();
  return true;
}
