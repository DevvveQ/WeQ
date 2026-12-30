import type { LocationShareEvent } from '@weqbot/protocol';
import { connect } from 'node:net';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { access, link, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { getLogger, updateRuntimeDiagnostics } from '@weq/service';
import { writeFileAtomic } from '@weq/service/atomic-write';
import { resolveChildWorkerPath } from '../worker_path';
import {
  DEFAULT_QQ_SYNC_PORT,
  QQ_SYNC_CONTROL_VERSION,
  readQqSyncBuildId,
  requestProxy,
  type SyncProxyConfig,
  type SyncProxyRequest,
  type SyncProxyStatus,
} from './ipc';

declare global {
  var __WEQ_QQ_SYNC_BUILD_ID__: string | undefined;
}

const starting = new Map<string, Promise<{ config: SyncProxyConfig; status: SyncProxyStatus }>>();
const controlOps = new Map<string, Promise<void>>();
const closingRoots = new Set<string>();
const disablingRoots = new Set<string>();
const enabledByRoot = new Map<string, { enabled: boolean; expiresAt: number }>();
const expectedBuildIds = new Map<string, string>();
const deferredUpgradeLogs = new Set<string>();
const deferredUpgradeRoots = new Set<string>();
const moduleDir = dirname(fileURLToPath(import.meta.url));
const runCommand = promisify(execFile);

/** 优先使用随当前主进程一起构建的 buildId；未打包环境仅首次从磁盘读取并缓存。 */
export function resolveExpectedQqSyncBuildId(entry: string): string | undefined {
  if (typeof globalThis.__WEQ_QQ_SYNC_BUILD_ID__ === 'string') {
    return globalThis.__WEQ_QQ_SYNC_BUILD_ID__;
  }
  const cached = expectedBuildIds.get(entry);
  if (cached) return cached;
  const buildId = readQqSyncBuildId(entry);
  if (buildId) expectedBuildIds.set(entry, buildId);
  return buildId;
}

function tryResolveExpectedQqSyncBuildId(): string | undefined {
  if (typeof globalThis.__WEQ_QQ_SYNC_BUILD_ID__ === 'string') {
    return globalThis.__WEQ_QQ_SYNC_BUILD_ID__;
  }
  try {
    return resolveExpectedQqSyncBuildId(resolveChildWorkerPath('qqSyncWorker.mjs', moduleDir));
  } catch {
    return undefined;
  }
}

export function markQqSyncClosing(root: string): void {
  closingRoots.add(root);
}

export function clearQqSyncClosing(root: string): void {
  closingRoots.delete(root);
}

export function isQqSyncProxyEnabled(root: string): boolean {
  if (disablingRoots.has(root)) return false;
  const now = Date.now();
  const cached = enabledByRoot.get(root);
  if (cached && cached.expiresAt > now) return cached.enabled;
  let enabled = false;
  try {
    const config: SyncProxyConfig = JSON.parse(
      readFileSync(join(root, 'qq-client-sync', 'config.json'), 'utf8'),
    );
    // 已配置旧版代理的宿主继续转发。首次使用需显式开启。
    enabled = config.enabled !== false;
  } catch {
    // 具体配置错误由状态查询和设置操作报告。
  }
  // 其他账号窗口也能修改同一配置，实时推送不必每帧同步读盘。
  enabledByRoot.set(root, { enabled, expiresAt: now + 1000 });
  return enabled;
}

async function loadConfig(root: string): Promise<SyncProxyConfig | undefined> {
  try {
    return JSON.parse(await readFile(join(root, 'qq-client-sync', 'config.json'), 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

async function ensureConfig(root: string): Promise<SyncProxyConfig> {
  const existing = await loadConfig(root);
  if (existing) return existing;
  const directory = join(root, 'qq-client-sync');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, 'config.json');
  const suffix = createHash('sha256').update(root).digest('hex').slice(0, 16);
  const config: SyncProxyConfig = {
    port: DEFAULT_QQ_SYNC_PORT,
    enabled: false,
    ...(root === process.env.WEQ_DEV_DATA_ROOT ? { portSelection: 'initial' } : {}),
    token: randomBytes(32).toString('hex'),
    socket:
      process.platform === 'win32'
        ? `\\\\.\\pipe\\weq-qq-sync-${suffix}`
        : join(tmpdir(), `weq-qq-sync-${suffix}.sock`),
  };
  const tmp = `${path}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(config), { flag: 'wx', mode: 0o600 });
    // 并发首次启动时仅发布一份完整配置，所有窗口复用同一个控制令牌。
    await link(tmp, path);
    return config;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    return JSON.parse(await readFile(path, 'utf8'));
  } finally {
    await unlink(tmp).catch(() => undefined);
  }
}

async function stopWindowsSupervisor(root: string, workerPid: number): Promise<void> {
  const directory = join(root, 'qq-client-sync');
  let supervisor: { pid: number };
  try {
    supervisor = JSON.parse(await readFile(join(directory, 'supervisor.json'), 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (!Number.isSafeInteger(supervisor.pid) || supervisor.pid <= 1)
    throw new Error('旧代理监护进程信息无效');
  const script =
    "$ErrorActionPreference='Stop';" +
    `$worker=Get-CimInstance Win32_Process -Filter 'ProcessId = ${workerPid}';` +
    `if ($null -eq $worker -or $worker.ParentProcessId -ne ${supervisor.pid}) { return };` +
    `$parent=Get-CimInstance Win32_Process -Filter 'ProcessId = ${supervisor.pid}';` +
    'if ($null -eq $parent) { return };' +
    "if ($parent.CommandLine -notmatch 'qqSyncWorker\\.mjs.*\\s--supervise\\s' -or " +
    '$parent.CommandLine.IndexOf($env:WEQ_QQ_SYNC_CONFIG_PATH, [StringComparison]::OrdinalIgnoreCase) -lt 0) ' +
    "{ throw '无法确认旧代理监护进程身份' };" +
    'Stop-Process -Id $parent.ProcessId -Force';
  await runCommand('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...process.env, WEQ_QQ_SYNC_CONFIG_PATH: join(directory, 'config.json') },
    timeout: 5000,
    windowsHide: true,
  });
  // Stop-Process -Force 会跳过监护的 finally 清理，确认已停后同步移除锁文件避免空转等待。
  await unlink(join(directory, 'supervisor.json')).catch(() => undefined);
}

function isUnreachableError(error: unknown): boolean {
  return ['ENOENT', 'ECONNREFUSED'].includes((error as NodeJS.ErrnoException)?.code ?? '');
}

function isDisconnectError(error: unknown): boolean {
  const err = error as NodeJS.ErrnoException | undefined;
  return (
    ['ENOENT', 'ECONNREFUSED', 'ECONNRESET', 'EPIPE'].includes(err?.code ?? '') ||
    err?.message === 'QQ 同步代理连接中断'
  );
}

function isStoppingError(error: unknown): boolean {
  return (error as Error | undefined)?.message === 'QQ 同步代理正在退出';
}

function withControlOp<T>(root: string, task: () => Promise<T>): Promise<T> {
  const prior = controlOps.get(root) ?? Promise.resolve();
  const next = prior.then(task);
  const marker = next.then(
    () => undefined,
    () => undefined,
  );
  controlOps.set(root, marker);
  return next.finally(() => {
    if (controlOps.get(root) === marker) controlOps.delete(root);
  });
}

async function readRunningStatus(
  config: SyncProxyConfig,
  timeoutMs = 1000,
): Promise<SyncProxyStatus | undefined> {
  try {
    return await requestProxy<SyncProxyStatus>(config, { op: 'status' }, timeoutMs);
  } catch (error) {
    if (isUnreachableError(error)) return undefined;
    throw error;
  }
}

async function waitForControllerExit(
  root: string,
  workerPid: number,
  attempts = 30,
): Promise<void> {
  // 旧监护进程在子进程正常退出后会删除 supervisor.json，等锁释放后再继续拉起或返回。
  const supervisorLock = join(root, 'qq-client-sync', 'supervisor.json');
  for (let attempt = 0; attempt < attempts; attempt++) {
    let workerAlive = Number.isSafeInteger(workerPid) && workerPid > 1;
    if (workerAlive) {
      try {
        process.kill(workerPid, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') workerAlive = false;
      }
    }
    const lockExists = await access(supervisorLock).then(
      () => true,
      () => false,
    );
    if (!workerAlive && !lockExists) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function stopController(root: string, workerPid: number, attempts = 30): Promise<void> {
  if (!Number.isSafeInteger(workerPid) || workerPid <= 1) throw new Error('旧代理进程信息无效');
  // Windows 的终止信号会直接结束子进程。先停止监护，避免它立即拉起旧版本。
  if (process.platform === 'win32') await stopWindowsSupervisor(root, workerPid);
  try {
    process.kill(workerPid, 'SIGTERM');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
  await waitForControllerExit(root, workerPid, attempts);
}

async function persistConfig(root: string, config: SyncProxyConfig): Promise<void> {
  await writeFileAtomic(join(root, 'qq-client-sync', 'config.json'), JSON.stringify(config));
}

async function ensureQqSyncController(
  root: string,
  deferListen = false,
  options?: { allowDisabled?: boolean; forceUpgrade?: boolean },
) {
  const allowDisabled = options?.allowDisabled === true;
  const forceUpgrade = options?.forceUpgrade === true;
  if (closingRoots.has(root)) throw new Error('QQ 同步代理正在退出');
  const prior = starting.get(root);
  if (prior) return prior;
  const promise = (async () => {
    const readFreshConfig = async (): Promise<SyncProxyConfig> => {
      if (closingRoots.has(root)) throw new Error('QQ 同步代理正在退出');
      if (!allowDisabled && disablingRoots.has(root)) throw new Error('QQ 代理已关闭');
      if (allowDisabled) return ensureConfig(root);
      const current = await loadConfig(root);
      if (!current || current.enabled === false) {
        enabledByRoot.set(root, { enabled: false, expiresAt: Date.now() + 1000 });
        throw new Error('QQ 代理已关闭');
      }
      return current;
    };
    let config = await readFreshConfig();
    const expectedBuildId = tryResolveExpectedQqSyncBuildId();
    const isCompatible = (candidate: SyncProxyStatus | undefined): candidate is SyncProxyStatus =>
      Boolean(candidate && (candidate.protocolVersion ?? 1) >= QQ_SYNC_CONTROL_VERSION);
    const isCurrent = (candidate: SyncProxyStatus | undefined): boolean =>
      isCompatible(candidate) && (!expectedBuildId || candidate.buildId === expectedBuildId);
    const readStatus = (target: SyncProxyConfig) =>
      requestProxy<SyncProxyStatus>(target, { op: 'status' }, 1000);
    const status = await readStatus(config).catch(() => undefined);
    if (status && isCurrent(status) && !status.stopping) {
      if (closingRoots.has(root)) throw new Error('QQ 同步代理正在退出');
      deferredUpgradeRoots.delete(root);
      return { config, status };
    }
    if (status && !status.stopping && !forceUpgrade && isCompatible(status) && status.tunnels > 0) {
      if (closingRoots.has(root)) throw new Error('QQ 同步代理正在退出');
      deferredUpgradeRoots.add(root);
      const deferKey = `${root}:${status.pid}:${status.buildId ?? ''}:${expectedBuildId ?? ''}`;
      if (!deferredUpgradeLogs.has(deferKey)) {
        deferredUpgradeLogs.add(deferKey);
        if (deferredUpgradeLogs.size > 32) {
          deferredUpgradeLogs.delete(deferredUpgradeLogs.values().next().value!);
        }
        getLogger().info('检测到新版 QQ 同步代理，因存在活跃连接暂缓升级', {
          scope: 'qq-sync',
          event: 'qq-proxy-upgrade-deferred',
          pid: status.pid,
          tunnels: status.tunnels,
          protocolVersion: status.protocolVersion ?? 1,
          fromBuildId: status.buildId?.slice(0, 12),
          toBuildId: expectedBuildId?.slice(0, 12),
        });
      }
      return { config, status };
    }
    // 先确认可执行的新 worker 存在，再停止运行中的旧代理，避免产物缺失时破坏性断连。
    const entry = resolveChildWorkerPath('qqSyncWorker.mjs', moduleDir);
    if (status?.stopping) {
      await waitForControllerExit(root, status.pid);
    } else if (status) {
      getLogger().info('升级 QQ 同步代理', {
        scope: 'qq-sync',
        event: 'qq-proxy-upgrade',
        pid: status.pid,
        tunnels: status.tunnels,
        forced: forceUpgrade,
        fromProtocol: status.protocolVersion ?? 1,
        toProtocol: QQ_SYNC_CONTROL_VERSION,
        fromBuildId: status.buildId?.slice(0, 12),
        toBuildId: expectedBuildId?.slice(0, 12),
      });
      await writeFile(
        join(root, 'qq-client-sync', 'status.json'),
        JSON.stringify({
          pid: status.pid,
          port: config.port,
          state: '维护中',
          reason: '升级 QQ 同步代理',
          updatedAt: Date.now(),
        }),
        { mode: 0o600 },
      );
      await stopController(root, status.pid);
    }
    // 等旧进程退出的窗口里可能已触发停用或应用退出，拉起新监护前复核最新状态。
    config = await readFreshConfig();
    const child = spawn(
      process.execPath,
      [
        entry,
        '--supervise',
        '--config',
        join(root, 'qq-client-sync', 'config.json'),
        ...(deferListen ? ['--defer-listen'] : []),
      ],
      {
        detached: true,
        stdio: 'ignore',
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      },
    );
    const launched = new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
    child.unref();
    await launched;
    for (let attempt = 0; attempt < 30; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      const current = await readStatus(config).catch(() => undefined);
      if (current && isCurrent(current)) {
        deferredUpgradeRoots.delete(root);
        return { config, status: current };
      }
    }
    throw new Error(status ? 'QQ 同步代理升级后未就绪' : 'QQ 同步代理控制进程未就绪');
  })();
  starting.set(root, promise);
  try {
    return await promise;
  } finally {
    starting.delete(root);
  }
}

export async function ensureQqSyncProxy(root: string): Promise<SyncProxyConfig> {
  if (closingRoots.has(root)) throw new Error('QQ 同步代理正在退出');
  if (!isQqSyncProxyEnabled(root)) throw new Error('QQ 代理已关闭');
  while (controlOps.has(root)) {
    await controlOps.get(root);
  }
  if (closingRoots.has(root)) throw new Error('QQ 同步代理正在退出');
  const { config, status } = await ensureQqSyncController(root);
  if (closingRoots.has(root)) throw new Error('QQ 同步代理正在退出');
  if (status.running) return { ...config, port: status.port ?? config.port };
  const { port } = await requestProxy<{ port: number }>(config, { op: 'listen' });
  return { ...config, port };
}

/** 主动重启并切换 QQ 同步代理到当前构建版本（即使仍存在活跃隧道）。 */
export async function upgradeQqSyncProxy(root: string): Promise<SyncProxyConfig> {
  if (closingRoots.has(root)) throw new Error('QQ 同步代理正在退出');
  if (!isQqSyncProxyEnabled(root)) throw new Error('QQ 代理已关闭');
  return withControlOp(root, async () => {
    if (closingRoots.has(root)) throw new Error('QQ 同步代理正在退出');
    if (!isQqSyncProxyEnabled(root)) throw new Error('QQ 代理已关闭');
    await starting.get(root)?.catch(() => undefined);
    const { config, status } = await ensureQqSyncController(root, false, { forceUpgrade: true });
    if (closingRoots.has(root)) throw new Error('QQ 同步代理正在退出');
    if (status.running) return { ...config, port: status.port ?? config.port };
    const { port } = await requestProxy<{ port: number }>(config, { op: 'listen' });
    return { ...config, port };
  });
}

/** 仅在存在暂缓升级且当前隧道已空闲时自动切换到新版代理，正常路径零开销。 */
export async function upgradeQqSyncProxyIfIdle(root: string): Promise<boolean> {
  if (
    !deferredUpgradeRoots.has(root) ||
    closingRoots.has(root) ||
    disablingRoots.has(root) ||
    controlOps.has(root) ||
    starting.has(root) ||
    !isQqSyncProxyEnabled(root)
  )
    return false;
  const config = await loadConfig(root).catch(() => undefined);
  if (!config || config.enabled === false) {
    deferredUpgradeRoots.delete(root);
    return false;
  }
  const status = await readRunningStatus(config).catch(() => undefined);
  if (!status || status.stopping) {
    deferredUpgradeRoots.delete(root);
    return false;
  }
  const expectedBuildId = tryResolveExpectedQqSyncBuildId();
  if (!expectedBuildId || status.buildId === expectedBuildId) {
    deferredUpgradeRoots.delete(root);
    return false;
  }
  if (status.tunnels > 0) return false;
  await ensureQqSyncProxy(root);
  return true;
}

export async function setQqSyncProxyEnabled(root: string, enabled: boolean): Promise<void> {
  return withControlOp(root, async () => {
    try {
      if (enabled) {
        await starting.get(root)?.catch(() => undefined);
        const { config } = await ensureQqSyncController(root, true, { allowDisabled: true });
        await requestProxy(config, { op: 'set-enabled', enabled: true });
        return;
      }
      // 停用期间立即封锁启用判断与在途拉起，避免并发请求或 1s 缓存过期后重新拉起代理。
      disablingRoots.add(root);
      enabledByRoot.delete(root);
      await starting.get(root)?.catch(() => undefined);
      const config = await loadConfig(root);
      if (!config) return;
      const status = await readRunningStatus(config);
      if (!status) {
        if (config.enabled !== false) await persistConfig(root, { ...config, enabled: false });
        return;
      }
      if (status.stopping) {
        await waitForControllerExit(root, status.pid);
        const latest = await loadConfig(root);
        if (latest && latest.enabled !== false)
          await persistConfig(root, { ...latest, enabled: false });
        return;
      }
      try {
        await requestProxy(config, { op: 'set-enabled', enabled: false });
      } catch (error) {
        if (isDisconnectError(error) || isStoppingError(error)) {
          await waitForControllerExit(root, status.pid);
          const latest = await loadConfig(root);
          if (latest && latest.enabled !== false)
            await persistConfig(root, { ...latest, enabled: false });
          return;
        }
        throw error;
      }
      if ((status.protocolVersion ?? 1) < QQ_SYNC_CONTROL_VERSION) {
        await stopController(root, status.pid);
      } else {
        await waitForControllerExit(root, status.pid);
      }
    } finally {
      disablingRoots.delete(root);
      enabledByRoot.delete(root);
      isQqSyncProxyEnabled(root);
    }
  });
}

export async function setQqSyncPort(root: string, port: number): Promise<{ port: number }> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('代理端口无效');
  return withControlOp(root, async () => {
    await starting.get(root)?.catch(() => undefined);
    let config = await ensureConfig(root);
    let status = await readRunningStatus(config);
    if (status?.stopping) {
      await waitForControllerExit(root, status.pid);
      config = await ensureConfig(root);
      status = await readRunningStatus(config);
    }
    if (status) return requestProxy(config, { op: 'listen', port });
    if (config.enabled === false) {
      const next: SyncProxyConfig = { ...config, port };
      delete next.portSelection;
      await persistConfig(root, next);
      return { port };
    }
    const { config: ready } = await ensureQqSyncController(root, true);
    return requestProxy(ready, { op: 'listen', port });
  });
}

/** 仅在没有活跃 QQ 隧道时停止监护与工作进程，保留 enabled 配置供下次启动恢复。 */
export async function shutdownQqSyncIfIdle(
  root: string,
  timeoutMs = 1500,
  options?: { closing?: boolean },
): Promise<{ stopped: boolean; tunnels: number }> {
  if (options?.closing) closingRoots.add(root);
  return withControlOp(root, async () => {
    await starting.get(root)?.catch(() => undefined);
    const config = await loadConfig(root);
    if (!config) return { stopped: false, tunnels: 0 };
    const status = await requestProxy<SyncProxyStatus>(
      config,
      { op: 'status' },
      Math.min(1000, timeoutMs),
    ).catch(() => undefined);
    if (!status) return { stopped: false, tunnels: 0 };
    const attempts = Math.max(10, Math.ceil(timeoutMs / 100));
    if (status.stopping) {
      await waitForControllerExit(root, status.pid, attempts);
      return { stopped: true, tunnels: 0 };
    }
    if (status.tunnels > 0) return { stopped: false, tunnels: status.tunnels };
    if ((status.protocolVersion ?? 1) < QQ_SYNC_CONTROL_VERSION) {
      await stopController(root, status.pid, attempts);
      return { stopped: true, tunnels: 0 };
    }
    let result: { stopped: boolean; tunnels: number };
    try {
      result = await requestProxy<{ stopped: boolean; tunnels: number }>(
        config,
        { op: 'shutdown', ifEmpty: true },
        timeoutMs,
      );
    } catch (error) {
      if (isDisconnectError(error) || isStoppingError(error)) {
        await waitForControllerExit(root, status.pid, attempts);
        return { stopped: true, tunnels: 0 };
      }
      throw error;
    }
    if (result.stopped) await waitForControllerExit(root, status.pid, attempts);
    return result;
  });
}

export async function qqSyncRequest<T>(root: string, request: SyncProxyRequest): Promise<T> {
  return requestProxy<T>(await ensureQqSyncProxy(root), request);
}

/** 仅在代理仍在运行且未进入退出阶段时发送控制指令，不触发按需拉起。 */
export async function qqSyncRequestIfRunning<T>(
  root: string,
  request: SyncProxyRequest,
): Promise<T | undefined> {
  const config = await loadConfig(root);
  if (!config) return undefined;
  const status = await readRunningStatus(config).catch(() => undefined);
  if (!status || status.stopping) return undefined;
  return requestProxy<T>(config, request);
}
/** Event-driven control socket. Returning closes it and lets the account loop reconnect. */
export async function subscribeQqLive(
  root: string,
  uin: string,
  generation: string,
  signal: AbortSignal,
  onPush: (body: Buffer) => void,
  onConnected?: () => void,
  onLocation?: (event: LocationShareEvent) => void,
): Promise<void> {
  if (signal.aborted) return;
  const config = await ensureQqSyncProxy(root);
  if (signal.aborted) return;
  await new Promise<void>((resolve) => {
    const socket = connect({ path: config.socket, signal });
    let pending = '';
    socket.on('error', () => socket.destroy());
    socket.once('close', resolve);
    socket.once('connect', () => {
      socket.write(`${JSON.stringify({ op: 'live', token: config.token, uin, generation })}\n`);
      onConnected?.();
    });
    socket.setEncoding('utf8');
    socket.on('data', (data: string) => {
      pending += data;
      if (pending.length > 1024 * 1024) return socket.destroy();
      let end = pending.indexOf('\n');
      while (end !== -1) {
        const line = pending.slice(0, end);
        pending = pending.slice(end + 1);
        try {
          const message = JSON.parse(line) as { body?: string; location?: LocationShareEvent };
          if (message.location) onLocation?.(message.location);
          else if (typeof message.body === 'string') onPush(Buffer.from(message.body, 'base64'));
          else return socket.destroy();
        } catch {
          return socket.destroy();
        }
        end = pending.indexOf('\n');
      }
    });
  });
}

export async function qqSyncStatus(root: string) {
  let port = DEFAULT_QQ_SYNC_PORT;
  let enabled = false;
  let error = '';
  try {
    const config = await loadConfig(root);
    if (config) {
      port = config.port;
      enabled = config.enabled !== false;
      const status = await requestProxy<SyncProxyStatus>(config, { op: 'status' }, 1000);
      const expectedBuildId = tryResolveExpectedQqSyncBuildId();
      const upgradePending = Boolean(
        status.running && !status.stopping && expectedBuildId && status.buildId !== expectedBuildId,
      );
      if (upgradePending) {
        deferredUpgradeRoots.add(root);
        if (status.tunnels === 0 && (status.enabled ?? enabled) && !closingRoots.has(root)) {
          void upgradeQqSyncProxyIfIdle(root).catch(() => undefined);
        }
      } else {
        deferredUpgradeRoots.delete(root);
      }
      return recordProxyStatus({
        ...status,
        enabled: status.enabled ?? enabled,
        port: status.port ?? port,
        error: status.error ?? '',
        upgradePending,
      });
    }
  } catch (cause) {
    const failure = cause as NodeJS.ErrnoException;
    const unavailable = isUnreachableError(failure);
    error = unavailable ? (enabled ? 'QQ 同步代理尚未启动' : '') : failure.message;
  }
  return recordProxyStatus({
    running: false,
    enabled,
    port,
    accounts: [] as string[],
    tunnels: 0,
    connecting: false,
    delivered: 0,
    pid: 0,
    error,
  });
}

function recordProxyStatus<T extends SyncProxyStatus>(status: T): T {
  const state = !status.running
    ? status.enabled === false && !status.error
      ? 'disabled'
      : 'unavailable'
    : status.accounts.length > 0
      ? 'connected'
      : status.connecting
        ? 'connecting'
        : 'listening';
  const details = {
    state,
    protocolVersion: status.protocolVersion,
    error: status.error || undefined,
  } as const;
  if (updateRuntimeDiagnostics('qqProxy', details)) {
    getLogger()[details.error ? 'warn' : 'info']('QQ 代理连接状态变化', {
      scope: 'qq-sync',
      event: 'qq-proxy-state',
      ...details,
    });
  }
  return status;
}
