/**
 * WeqBot daemon 的进程管理。
 *
 * 一个账号一个 daemon 进程（`weqbot-daemon --serve --account <uin>`），通过 unix
 * socket / named pipe 上的控制通道交互。**不使用 sidecar（stdio）形态**：daemon
 * 的设计目标是「宿主退出后 bot 继续在线」，而 sidecar 会随 stdin 关闭退出。
 *
 * 三条生命周期规则：
 *
 *   1. 账号打开 → `ensure()` + `onebot.set` 下发该账号的网络配置；
 *   2. 账号关闭 / 切号 → `shutdown()`，daemon 下线后退出；
 *   3. WeQ 退出 → `shutdownAttached()`（带 `unlessMode: 'standalone'`），停止有头模式
 *      与尚未上线的 daemon 并释放端口和 native，保留独立上线（mode 2）daemon 在线；
 *      随后由 `disconnectAll()` 断开剩余连接。
 *
 * 残留 socket（上次崩溃）：`connectControlSocket` 连不上、但文件在 → 先探活，
 * 连不上才认为是尸体并清理。不盲删：两个 daemon 挂到同一个 uin 上比崩溃更难查。
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { weqAppDataRoot } from '@weq/platform';
import { getLogDir, getLogger, OperationError } from '@weq/service';
import {
  connectControlSocket,
  type ControlEnvelope,
  type ControlOneBotConfig,
  type ControlOneBotState,
  type ControlObservedMessage,
  type ControlParams,
  type ControlPeer,
  ControlRemoteError,
  type ControlResult,
  type ControlStatus,
} from '@weqbot/control';
import { resolveDaemonPaths, type DaemonPaths } from './paths';

const logger = getLogger().child({ scope: 'bot-runtime' });
const ONEBOT_NOT_READY = '当前账号的 OneBot 尚未上线或启用。';
const NATIVE_CANDIDATES = ['nt_helper.node', 'weqbot.node'] as const;

interface PingConnection {
  peer: ControlPeer;
  pong: ControlResult<'ping'>;
}

/** 一条 daemon 的连接。 */
interface DaemonHandle {
  uin: string;
  paths: DaemonPaths;
  peer: ControlPeer;
  child: ChildProcess | null;
  /** 最近一次 `status` 的结果（事件驱动的缓存）。 */
  status: ControlStatus | null;
}

export type OneBotEventListener = (uin: string, event: ControlEnvelope) => void;

export interface BotRuntimeOptions {
  /** 覆盖入口 / socket / native 目录（测试）。 */
  resolvePaths?: typeof resolveDaemonPaths;
  /** daemon 启动后多久内必须能 `ping` 通（默认 20s：要加载 native + 等 socket）。 */
  connectTimeoutMs?: number;
  /** 覆盖 daemon 日志目录（默认取全局日志目录）。 */
  logDir?: string;
  /** 事件订阅（宿主把它转成 IPC）。 */
  onEvent?: OneBotEventListener;
}

export interface OpenAttachParams {
  pid: number;
  uid: string;
  guid: string;
  a2: string;
  d2: string;
  d2Key: string;
  secToken?: string;
  subAppId: number;
  clientVersion?: string;
  qua?: string | null;
  wrapperPath?: string;
}

export class BotRuntime {
  private readonly daemons = new Map<string, DaemonHandle>();
  private readonly starting = new Map<string, Promise<DaemonHandle>>();
  private readonly stopping = new Map<string, Promise<void>>();
  private readonly listeners = new Set<OneBotEventListener>();
  private readonly resolvePaths: typeof resolveDaemonPaths;
  private readonly connectTimeoutMs: number;
  private readonly logDir?: string;

  constructor(options: BotRuntimeOptions = {}) {
    this.resolvePaths = options.resolvePaths ?? resolveDaemonPaths;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 20_000;
    this.logDir = options.logDir;
    if (options.onEvent) this.listeners.add(options.onEvent);
  }

  /** 当前连着的 daemon 数（诊断 / 关机时用）。 */
  get size(): number {
    return this.daemons.size;
  }

  onEvent(listener: OneBotEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * 确保该账号的 daemon 在跑并已连上。
   *
   * 已经连上就复用；socket 上有一个活着的 daemon（WeQ 重启过）也直接接管，
   * 不重新 spawn —— 那会把正在线的 bot 踢掉。
   */
  async ensure(uin: string): Promise<DaemonHandle> {
    const stopping = this.stopping.get(uin);
    if (stopping) await stopping;
    const existing = this.daemons.get(uin);
    if (existing && !existing.peer.closed) return existing;
    if (existing) this.daemons.delete(uin);
    const pending = this.starting.get(uin);
    if (pending) return pending;

    const start = this.connect(uin);
    this.starting.set(uin, start);
    try {
      return await start;
    } finally {
      this.starting.delete(uin);
    }
  }

  private async connect(uin: string): Promise<DaemonHandle> {
    const paths = this.resolvePaths({ uin });
    const expectedBuildId = readExpectedDaemonBuildId(paths);

    // 先试连接：WeQ 重启后 socket 上可能还挂着一个活着的 daemon。
    const adopted = await this.tryConnect(paths);
    if (adopted) {
      const peer = await this.ensureCurrentOrReplace(uin, paths, adopted, expectedBuildId);
      if (peer) return this.track(uin, paths, peer, null);
    }

    // 只有确认被拒绝的 Unix socket 才清理；活着但暂时不应答的 daemon 不能删。
    const reconnected = await this.removeStaleSocket(paths.socketPath, uin);
    if (reconnected) {
      const peer = await this.ensureCurrentOrReplace(uin, paths, reconnected, expectedBuildId);
      if (peer) return this.track(uin, paths, peer, null);
    }
    const { child, logPath, logOffset } = this.spawnDaemon(paths, uin);
    const { peer } = await this.connectWithRetry(paths, child, logPath, logOffset);
    return this.track(uin, paths, peer, child);
  }

  private async ensureCurrentOrReplace(
    uin: string,
    paths: DaemonPaths,
    connection: PingConnection,
    expectedBuildId: string | undefined,
  ): Promise<ControlPeer | null> {
    const { peer, pong } = connection;
    if (!expectedBuildId || pong.buildId === expectedBuildId) {
      logger.info('接管已在运行的 daemon', { uin, socket: paths.socketPath });
      return peer;
    }
    // 仅对不带 buildId 的旧版 daemon 做前置查询；新版由 daemon 在 shutdown 内原子判定。
    if (!pong.buildId) {
      let status: ControlStatus;
      try {
        status = await peer.request('status', {}, { timeoutMs: 3_000 });
      } catch (cause) {
        peer.close();
        throw new Error('检测旧版 weqbot daemon 状态失败，未继续使用旧构建', { cause });
      }
      if (status.mode === 'standalone') {
        logger.warn('检测到旧版 weqbot daemon 正在以独立模式运行，未自动重启以免断开在线会话', {
          uin,
          pid: pong.pid,
          actualBuildId: undefined,
          expectedBuildId: expectedBuildId.slice(0, 12),
        });
        return peer;
      }
    }
    logger.info('检测到旧版 weqbot daemon，正在重启以加载最新构建', {
      uin,
      pid: pong.pid,
      actualBuildId: pong.buildId?.slice(0, 12),
      expectedBuildId: expectedBuildId.slice(0, 12),
    });
    const outcome = await this.shutdownPeer(peer, paths.socketPath, uin, 'daemon-outdated', {
      swallowError: false,
      unlessMode: 'standalone',
      pid: pong.pid,
    });
    if (outcome === 'skipped-standalone') {
      logger.warn('检测到旧版 weqbot daemon 正在以独立模式运行，未自动重启以免断开在线会话', {
        uin,
        pid: pong.pid,
        actualBuildId: pong.buildId?.slice(0, 12),
        expectedBuildId: expectedBuildId.slice(0, 12),
      });
      return peer;
    }
    return null;
  }

  /** 用 a1 走 mode 2（QQ 必须离线）。 */
  async login(
    uin: string,
    params: { a1: string; guid: string; uid?: string; qqDbPath?: string },
  ): Promise<ControlStatus> {
    const handle = await this.ensure(uin);
    return handle.peer.request('login', params);
  }

  /** 有头模式借运行中 QQ 的会话，不申请 QQ 服务端推送。 */
  async attach(uin: string, params: OpenAttachParams): Promise<ControlStatus> {
    const handle = await this.ensure(uin);
    return handle.peer.request('attach', { ...params, uin });
  }

  async getOneBot(uin: string): Promise<ControlOneBotState> {
    const handle = await this.ensure(uin);
    return handle.peer.request('onebot.get', {});
  }

  /** 读取总览状态时只访问现有控制连接，不接管或启动 daemon。 */
  async inspectOneBot(
    uin: string,
  ): Promise<
    | { state: 'starting' | 'stopped' }
    | { state: 'connected'; listeners: ControlOneBotState['listeners'] }
  > {
    const handle = this.daemons.get(uin);
    if (!handle || handle.peer.closed)
      return { state: this.starting.has(uin) ? 'starting' : 'stopped' };
    const { listeners } = await handle.peer.request('onebot.get', {}, { timeoutMs: 750 });
    return { state: 'connected', listeners };
  }

  async setOneBot(uin: string, config: ControlOneBotConfig | null): Promise<ControlOneBotState> {
    const handle = await this.ensure(uin);
    return handle.peer.request('onebot.set', { config });
  }

  async status(uin: string): Promise<ControlStatus> {
    const handle = await this.ensure(uin);
    return handle.peer.request('status', {});
  }

  /** 读取能力和调用操作只使用已经连接的 daemon。 */
  async oneBotCapability<M extends 'onebot.mcpList' | 'onebot.mcpDescribe' | 'onebot.mcpCall'>(
    uin: string,
    method: M,
    params: ControlParams<M>,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ) {
    const handle = this.daemons.get(uin);
    if (!handle || handle.peer.closed) throw new OperationError(ONEBOT_NOT_READY, 'expected');
    options?.signal?.throwIfAborted();
    const defaultTimeout = method === 'onebot.mcpCall' ? 120_000 : 15_000;
    const timeoutMs =
      typeof options?.timeoutMs === 'number' && Number.isFinite(options.timeoutMs)
        ? Math.min(300_000, Math.max(1_000, Math.floor(options.timeoutMs)))
        : defaultTimeout;
    try {
      const requestPromise = handle.peer.request(method, params, { timeoutMs });
      if (!options?.signal) return await requestPromise;
      const signal = options.signal;
      let onAbort: (() => void) | undefined;
      const abortPromise = new Promise<never>((_resolve, reject) => {
        onAbort = () =>
          reject(signal.reason ?? new DOMException('OneBot 操作已取消', 'AbortError'));
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      });
      try {
        return await Promise.race([requestPromise, abortPromise]);
      } finally {
        if (onAbort) signal.removeEventListener('abort', onAbort);
        // 避免取消后底层迟到的 rejection 触发 unhandledRejection
        requestPromise.catch(() => {});
      }
    } catch (error) {
      // 现有 daemon 对尚未上线或启用只返回 UNKNOWN 和固定文案。
      if (
        error instanceof ControlRemoteError &&
        error.code === 'UNKNOWN' &&
        error.message === ONEBOT_NOT_READY
      )
        throw new OperationError(ONEBOT_NOT_READY, 'expected', { cause: error });
      throw error;
    }
  }

  async observeMessage(uin: string, sessionId: number, message: ControlObservedMessage) {
    const handle = this.daemons.get(uin);
    if (!handle) return false;
    return (await handle.peer.request('onebot.observeMessage', { sessionId, message })).accepted;
  }

  /**
   * 关账号：让 daemon 优雅下线（发 `UnRegister`）并退出。
   *
   * 与 {@link disconnectAll} 的区别是**它会杀掉 bot**；那个只是断开 WeQ 这边的
   * 连接，bot 继续在线。
   */
  async shutdown(uin: string, reason?: string): Promise<void> {
    const pending = this.stopping.get(uin);
    if (pending) return pending;
    const stopping = this.stop(uin, reason);
    this.stopping.set(uin, stopping);
    try {
      await stopping;
    } finally {
      this.stopping.delete(uin);
    }
  }

  private async stop(uin: string, reason?: string): Promise<void> {
    const handle = this.daemons.get(uin) ?? (await this.starting.get(uin)?.catch(() => undefined));
    this.daemons.delete(uin);
    if (!handle) return;
    await this.shutdownPeer(handle.peer, handle.paths.socketPath, uin, reason, {
      swallowError: true,
    });
  }

  private async shutdownPeer(
    peer: ControlPeer,
    socketPath: string,
    uin: string,
    reason: string | undefined,
    options: {
      swallowError: boolean;
      unlessMode?: 'standalone';
      pid?: number;
      timeoutMs?: number;
    },
  ): Promise<'stopped' | 'skipped-standalone'> {
    let keepOpen = false;
    const timeoutMs = options.timeoutMs ?? 10_000;
    try {
      const params = {
        ...(reason ? { reason } : {}),
        ...(options.unlessMode ? { unlessMode: options.unlessMode } : {}),
      };
      await peer.request('shutdown', params, { timeoutMs });
      // ack 先到，退出时才关闭监听；Windows 没有 socket 文件，额外等旧进程退出避免命名管道竞态。
      const deadline = Date.now() + timeoutMs;
      while (
        !peer.closed ||
        (process.platform !== 'win32' && existsSync(socketPath)) ||
        (options.pid !== undefined && options.pid > 1 && isProcessAlive(options.pid))
      ) {
        if (Date.now() >= deadline) throw new Error('等待 OneBot daemon 退出超时');
        await delay(25);
      }
      return 'stopped';
    } catch (cause) {
      if (
        options.unlessMode === 'standalone' &&
        cause instanceof ControlRemoteError &&
        cause.code === 'ALREADY_ONLINE'
      ) {
        keepOpen = true;
        return 'skipped-standalone';
      }
      if (!options.swallowError)
        throw new Error('重启旧版 weqbot daemon 失败，未继续使用旧构建', { cause });
      logger.warn('daemon shutdown 请求失败，直接断开', { uin, cause });
      return 'stopped';
    } finally {
      if (!keepOpen) peer.close();
    }
  }

  /**
   * WeQ 退出：停止非独立模式（有头模式或尚未上线）的 daemon，独立上线模式（mode 2）保留在线。
   */
  async shutdownAttached(reason = 'app-quit', timeoutMs = 3_000): Promise<void> {
    const uins = new Set([
      ...this.daemons.keys(),
      ...this.starting.keys(),
      ...this.stopping.keys(),
    ]);
    await Promise.all(
      [...uins].map(async (uin) => {
        const pendingStop = this.stopping.get(uin);
        if (pendingStop) {
          await pendingStop;
          return;
        }
        const stopping = (async () => {
          const handle =
            this.daemons.get(uin) ?? (await this.starting.get(uin)?.catch(() => undefined));
          if (!handle) return;
          if (handle.peer.closed) {
            if (this.daemons.get(uin) === handle) this.daemons.delete(uin);
            return;
          }
          const outcome = await this.shutdownPeer(
            handle.peer,
            handle.paths.socketPath,
            uin,
            reason,
            {
              swallowError: true,
              unlessMode: 'standalone',
              timeoutMs,
              ...(handle.child?.pid ? { pid: handle.child.pid } : {}),
            },
          );
          if (outcome === 'stopped' && this.daemons.get(uin) === handle) {
            this.daemons.delete(uin);
          }
        })();
        this.stopping.set(uin, stopping);
        try {
          await stopping;
        } finally {
          if (this.stopping.get(uin) === stopping) this.stopping.delete(uin);
        }
      }),
    );
  }

  /**
   * 仅断开当前控制连接，**不杀 daemon**（保留独立上线模式或在 `shutdownAttached` 后收尾）。
   */
  disconnectAll(): void {
    for (const handle of this.daemons.values()) handle.peer.close();
    this.daemons.clear();
  }

  // ── 内部 ──────────────────────────────────────────────────────────────

  private track(
    uin: string,
    paths: DaemonPaths,
    peer: ControlPeer,
    child: ChildProcess | null,
  ): DaemonHandle {
    const handle: DaemonHandle = { uin, paths, peer, child, status: null };
    this.daemons.set(uin, handle);
    peer.on((envelope) => {
      if (envelope.kind !== 'event') return;
      for (const listener of this.listeners) listener(uin, envelope);
    });
    child?.once('exit', (code, signal) => {
      if (!this.stopping.has(uin)) logger.warn('daemon 进程退出', { uin, code, signal });
      // 不是我们主动 shutdown 的：把连接从表里摘掉，下次 ensure 会重连 / 重拉。
      if (this.daemons.get(uin)?.child === child) this.daemons.delete(uin);
    });
    return handle;
  }

  private spawnDaemon(
    paths: DaemonPaths,
    uin: string,
  ): { child: ChildProcess; logPath?: string; logOffset: number } {
    const logPath = daemonLogPath(this.logDir);
    const output = logPath ? daemonLogFd(logPath) : undefined;
    let logOffset = 0;
    if (output !== undefined) {
      try {
        logOffset = fstatSync(output).size;
      } catch {
        logOffset = 0;
      }
    }
    const args = paths.fixedHost
      ? ['--serve', '--account', uin, '--socket', paths.socketPath]
      : [...paths.nodeArgs, paths.entry, '--serve', '--account', uin, '--socket', paths.socketPath];
    const cacheDir = paths.cacheDir ?? weqAppDataRoot();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      WEQBOT_NATIVE_DIR: paths.nativeDir,
      // 与 WeQ 动态签名策略 runtime 的 appDataRoot 共用 sign-policy-cache.json；
      // 独立安装直接运行时仍由 WeqBot 使用自己的 ~/.weqbot/cache 默认值。
      WEQBOT_CACHE_DIR: cacheDir,
      // Electron 里 `process.execPath` 是 GUI 程序；daemon 要当 Node 跑。
      // 固定宿主自身校验证明并设置 native 目录，不继承父进程环境覆盖。
      ELECTRON_RUN_AS_NODE: '1',
    };
    if (paths.fixedHost) {
      for (const key of [
        'ELECTRON_RUN_AS_NODE',
        'NODE_OPTIONS',
        'NODE_PATH',
        'WEQ_NATIVE_DIR',
        'WEQBOT_NATIVE_DIR',
        'NINEBIRD_ROOT_PUBKEY_HEX',
        'NINEBIRD_DEV_LEASE',
      ]) {
        delete env[key];
      }
    }
    logger.info('拉起 weqbot daemon', {
      uin,
      entry: paths.fixedHost ? paths.node : paths.entry,
      socket: paths.socketPath,
      nativeDir: paths.nativeDir,
      ...(paths.fixedHost ? { fixedHost: true } : {}),
      ...(cacheDir ? { cacheDir } : {}),
      ...(logPath && output !== undefined ? { logPath } : {}),
    });
    let child: ChildProcess;
    try {
      child = spawn(paths.node, args, {
        detached: true,
        windowsHide: true,
        // 宿主退出后不能留下只连到宿主的 stdout/stderr 管道：daemon 日志写入会触发 EPIPE。
        stdio: ['ignore', output ?? 'ignore', output ?? 'ignore'],
        env,
      });
    } finally {
      if (output !== undefined) closeSync(output);
    }
    child.unref();
    child.once('error', (cause) => {
      logger.error('daemon 启动失败', { uin, cause });
    });
    return { child, logPath: output !== undefined ? logPath : undefined, logOffset };
  }

  private async tryConnect(paths: Pick<DaemonPaths, 'socketPath'>): Promise<PingConnection | null> {
    if (process.platform !== 'win32') {
      const stat = lstatSync(paths.socketPath, { throwIfNoEntry: false });
      if (!stat) return null;
      if (!stat.isSocket()) throw new Error(`OneBot 控制通道路径不是 socket：${paths.socketPath}`);
    }
    try {
      return await this.connectAndPing(paths, 2_000, 3_000);
    } catch (cause) {
      if (cause instanceof ControlRemoteError) throw cause;
      const code = (cause as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || (process.platform !== 'win32' && code === 'ECONNREFUSED'))
        return null;
      throw cause;
    }
  }

  private async connectAndPing(
    paths: Pick<DaemonPaths, 'socketPath'>,
    connectTimeoutMs: number,
    pingTimeoutMs: number,
  ): Promise<PingConnection> {
    const peer = await connectControlSocket({ path: paths.socketPath, connectTimeoutMs });
    try {
      const pong = await peer.request('ping', {}, { timeoutMs: pingTimeoutMs });
      return { peer, pong };
    } catch (cause) {
      peer.close();
      throw cause;
    }
  }

  private async removeStaleSocket(socketPath: string, uin: string): Promise<PingConnection | null> {
    if (process.platform === 'win32') return null;
    const stat = lstatSync(socketPath, { throwIfNoEntry: false });
    if (!stat) return null;
    if (!stat.isSocket()) throw new Error(`OneBot 控制通道路径不是 socket：${socketPath}`);
    // 再探测一次，避免其他宿主在前次探测和清理之间已经接管同一路径。
    try {
      return await this.connectAndPing({ socketPath }, 2_000, 3_000);
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return null;
      if (code !== 'ECONNREFUSED') throw cause;
      const current = lstatSync(socketPath, { throwIfNoEntry: false });
      if (!current) return null;
      if (current.dev !== stat.dev || current.ino !== stat.ino) {
        return this.tryConnect({ socketPath });
      }
      logger.warn('清理残留的控制通道 socket（上次异常退出）', { uin, socket: socketPath });
      await rm(socketPath, { force: true });
      return null;
    }
  }

  /** spawn 之后等 socket 出现并 ping 通；子进程提前退出或拉起失败时立即返回原因。 */
  private async connectWithRetry(
    paths: DaemonPaths,
    child: ChildProcess,
    logPath?: string,
    logOffset = 0,
  ): Promise<PingConnection> {
    const deadline = Date.now() + this.connectTimeoutMs;
    let lastError: unknown;
    const state: {
      spawnError?: Error;
      exited?: { code: number | null; signal: NodeJS.Signals | null };
    } = {
      exited:
        child.exitCode !== null || child.signalCode !== null
          ? { code: child.exitCode, signal: child.signalCode }
          : undefined,
    };
    let notifyTerminated: (() => void) | undefined;
    const terminated = new Promise<void>((resolve) => {
      notifyTerminated = resolve;
    });
    if (state.exited) notifyTerminated?.();
    const onError = (error: Error) => {
      state.spawnError = error;
      notifyTerminated?.();
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      state.exited = { code, signal };
      notifyTerminated?.();
    };
    const checkTerminated = async (): Promise<PingConnection | undefined> => {
      if (state.spawnError) {
        throw new Error(`weqbot daemon 启动失败：${state.spawnError.message}`, {
          cause: state.spawnError,
        });
      }
      if (!state.exited) return undefined;
      // 进程退出后再探一次，防止外部包装脚本已把 socket 移交给真正监听进程。
      try {
        return await this.connectAndPing(paths, 300, 1_000);
      } catch {
        throw new Error(formatEarlyDaemonExit(state.exited, logPath, logOffset), {
          cause: lastError,
        });
      }
    };
    child.once('error', onError);
    child.once('exit', onExit);
    try {
      while (Date.now() < deadline) {
        if (state.spawnError) {
          throw new Error(`weqbot daemon 启动失败：${state.spawnError.message}`, {
            cause: state.spawnError,
          });
        }
        try {
          return await this.connectAndPing(paths, 1_000, 2_000);
        } catch (cause) {
          lastError = cause;
        }
        const handedOff = await checkTerminated();
        if (handedOff) return handedOff;
        await Promise.race([delay(150), terminated]);
      }
      const handedOff = await checkTerminated();
      if (handedOff) return handedOff;
    } finally {
      child.off('error', onError);
      child.off('exit', onExit);
    }
    throw new Error(
      `weqbot daemon 未在 ${this.connectTimeoutMs}ms 内就绪（socket ${paths.socketPath}）：` +
        `${lastError instanceof Error ? lastError.message : String(lastError)}`,
    );
  }
}

function daemonLogPath(overrideDir?: string): string | undefined {
  const dir = overrideDir ?? getLogDir();
  return dir ? join(dir, 'weqbot-daemon.log') : undefined;
}

function daemonLogFd(path: string): number | undefined {
  try {
    return openSync(path, 'a', 0o600);
  } catch (cause) {
    logger.warn('无法打开 daemon 日志，继续启动并忽略标准输出', { path, cause });
    return undefined;
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return false;
    if (code === 'EPERM') return process.platform !== 'win32';
    throw error;
  }
}

function readExpectedDaemonBuildId(
  paths: Pick<DaemonPaths, 'entry' | 'nativeDir'>,
): string | undefined {
  const nativePath = NATIVE_CANDIDATES.map((name) => join(paths.nativeDir, name)).find((path) =>
    existsSync(path),
  );
  if (!nativePath) return undefined;
  let entryBytes: Buffer;
  let nativeBytes: Buffer;
  try {
    entryBytes = readFileSync(paths.entry);
    nativeBytes = readFileSync(nativePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  const bundleMatch = /^globalThis\.__WEQBOT_BUNDLE_ID__ = "([a-f0-9]{64})";/.exec(
    entryBytes.subarray(0, 128).toString('utf8'),
  );
  return createHash('sha256')
    .update(bundleMatch ? bundleMatch[1]! : entryBytes)
    .update('\0')
    .update(nativeBytes)
    .digest('hex');
}

function formatEarlyDaemonExit(
  exited: { code: number | null; signal: NodeJS.Signals | null },
  logPath: string | undefined,
  logOffset: number,
): string {
  const status = exited.signal ? `信号 ${exited.signal}` : `退出码 ${exited.code ?? '未知'}`;
  const detail = logPath ? readDaemonCrashSummary(logPath, logOffset) : undefined;
  if (detail && logPath) {
    return `weqbot daemon 启动后立即退出（${status}）：${detail}（日志：${logPath}）`;
  }
  if (logPath) {
    return `weqbot daemon 启动后立即退出（${status}），详见日志：${logPath}`;
  }
  return `weqbot daemon 启动后立即退出（${status}）`;
}

function readDaemonCrashSummary(logPath: string, logOffset: number): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(logPath, 'r');
    const size = fstatSync(fd).size;
    if (size === 0 || size === logOffset) return undefined;
    const start = size > logOffset ? Math.max(logOffset, size - 4096) : Math.max(0, size - 4096);
    const length = size - start;
    if (length <= 0) return undefined;
    const buf = Buffer.allocUnsafe(length);
    const read = readSync(fd, buf, 0, length, start);
    const lines = buf
      .subarray(0, read)
      .toString('utf8')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const errorLine = [...lines]
      .reverse()
      .find((line) => /^(?:\w*Error|DOMException): .+/.test(line));
    const fallbackLine = [...lines]
      .reverse()
      .find(
        (line) =>
          !/^at\s+/.test(line) &&
          !/^Node\.js v\d/.test(line) &&
          !/^\^+$/.test(line) &&
          !/^file:\/\/\S+:\d+$/.test(line) &&
          !/^\d{2}:\d{2}:\d{2}\s+(?:INFO|DEBUG)\s+\[/.test(line),
      );
    const picked = errorLine ?? fallbackLine;
    return picked ? picked.slice(0, 240) : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
