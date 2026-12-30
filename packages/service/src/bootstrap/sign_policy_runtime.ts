/**
 * WeQ 侧动态签名策略运行时适配：把共享的 `SignPolicyRuntime` 接到
 * `@weqbot/protocol` 的进程级 `SignPolicyRegistry` / 默认策略上。
 *
 * 所有协议 transport 调用默认按 `sessionId`（在 WeQ 普通链路里就是 native
 * 的 PID）查当前绑定；群通话的 native sessionId 使用独立的 `group:<id>` 键和
 * 显式请求级 resolver，避免与 PID 数字空间撞号。
 */

import {
  SignPolicyRuntime,
  type ScanSignListFn,
  type SignPolicyRuntimeOptions,
  type SignRuntimeBindingData,
  type SignRuntimeRefreshOptions,
} from '@weqbot/common';
import {
  getBuiltinSignSnapshot,
  setDefaultSignPolicy,
  SignPolicyRegistry,
  signTargetForPlatform,
  type SignPolicyView,
  type SignResolver,
  type SignScanResult,
  type SignScanExpectations,
  type SignTarget,
} from '@weqbot/protocol';
import type { NtHelperBinding } from '@weq/native';
import type { Logger } from '../common/logger';
import { getLogger } from '../common/logger';
import { readJsonFile } from '../common/json_store';

export interface ConfigureSignPolicyRuntimeOptions {
  appDataRoot: string;
  target?: SignTarget;
  scanSignList?: ScanSignListFn;
  logger?: Logger;
  expectedScannerVersion?: string;
  retryBaseMs?: number;
  retryMaxMs?: number;
  lockStaleMs?: number;
  lockWaitMs?: number;
  scanTimeoutMs?: number;
}

export interface NativeSignScannerCapability {
  expectedScannerVersion?: string;
  scanSignList?: ScanSignListFn;
}

/**
 * 从 native 同步解析扫描能力：`scanSignList` 与 `signListScannerVersion` 必须
 * 同时存在且版本有效；绝不通过一次真实扫描探测版本。旧接口缺失任一项都按旧
 * native 处理，只回落同端内置完整表。
 */
export function resolveNativeSignScanner(
  nt: Pick<NtHelperBinding, 'scanSignList' | 'signListScannerVersion'>,
  onIssue?: (
    event: 'sign-list-scanner-version-missing' | 'sign-list-scanner-version-failed',
  ) => void,
): NativeSignScannerCapability {
  if (typeof nt.scanSignList !== 'function') return {};
  if (typeof nt.signListScannerVersion !== 'function') {
    onIssue?.('sign-list-scanner-version-missing');
    return {};
  }
  let version: unknown;
  try {
    version = nt.signListScannerVersion();
  } catch {
    onIssue?.('sign-list-scanner-version-failed');
    return {};
  }
  if (typeof version !== 'string' || version.trim() === '') {
    onIssue?.('sign-list-scanner-version-failed');
    return {};
  }
  return {
    expectedScannerVersion: version,
    scanSignList: (wrapperPath, target) => nt.scanSignList!(wrapperPath, target),
  };
}

export interface SignPolicyStatus {
  target: SignTarget;
  /** 当前会话/默认来源；没有绑定或扫描表时是 builtin。 */
  source: 'scan' | 'builtin';
  wrapperSha256: string | null;
  mode2Count: number;
  mode3Count: number;
  scannerVersion: string | null;
  /** 生产路径从 native 同步读取并用于校验缓存/新鲜结果的预期版本。 */
  expectedScannerVersion: string | null;
  elapsedMs: number | null;
  /** 运行时当前绑定状态（含 pending / builtin / scan / 失败信息）。 */
  binding: SignRuntimeBindingData | null;
  cacheFile: string;
  cacheEntries: number;
  cached: {
    wrapperSha256: string;
    scannerVersion: string;
    elapsedMs: number;
    scannedAt: number;
    mode2Count: number;
    mode3Count: number;
    wrapperPath: string;
  } | null;
  lastError: string | null;
  retryAt: number | null;
}

/** 诊断页同步读取的命令表摘要（不触发哈希/扫描；缓存文件损坏按空处理）。 */
export interface SignPolicySyncSummary {
  target: SignTarget;
  source: 'scan' | 'builtin';
  state: 'scan' | 'builtin' | 'pending' | 'cached';
  unsupported: boolean;
  wrapperSha256: string | null;
  mode2Count: number;
  mode3Count: number;
  scannerVersion: string | null;
  expectedScannerVersion: string | null;
  elapsedMs: number | null;
  cachedEntries: number;
  lastError: string | null;
}

interface RuntimeState {
  appDataRoot: string;
  target: SignTarget;
  policy: SignPolicyRegistry;
  runtime: SignPolicyRuntime;
  scanSignList?: ScanSignListFn;
  expectedScannerVersion?: string;
  logger: Logger;
  configKey: string;
}

let current: RuntimeState | undefined;

export function signTargetForWeqRuntime(
  platformKind: 'win32' | 'darwin' | 'linux',
  arch: string = process.arch,
): SignTarget {
  return signTargetForPlatform(platformKind, arch);
}

function defaultRuntimeTarget(): SignTarget {
  return signTargetForPlatform(process.platform, process.arch);
}

function parseNumericKey(key: string, prefix: string): number | null {
  if (!key.startsWith(prefix)) return null;
  const raw = key.slice(prefix.length);
  if (!/^[1-9]\d*$/.test(raw)) return null;
  const id = Number(raw);
  return Number.isSafeInteger(id) ? id : null;
}

/** 配置进程级默认策略与后台扫描运行时；仅配置完全相容时复用旧 runtime。 */
export function configureSignPolicyRuntime(
  options: ConfigureSignPolicyRuntimeOptions,
): SignPolicyRegistry {
  const target = options.target ?? defaultRuntimeTarget();
  const logger = options.logger ?? getLogger().child({ scope: 'sign-policy-runtime' });
  const configKey = JSON.stringify([
    target,
    options.expectedScannerVersion ?? null,
    options.scanSignList ? 'scanner' : 'no-scanner',
    options.retryBaseMs ?? null,
    options.retryMaxMs ?? null,
    options.lockStaleMs ?? null,
    options.lockWaitMs ?? null,
    options.scanTimeoutMs ?? null,
  ]);
  if (
    current &&
    current.appDataRoot === options.appDataRoot &&
    current.target === target &&
    current.configKey === configKey &&
    current.expectedScannerVersion === options.expectedScannerVersion
  ) {
    // 语义配置相容时复用既有 runtime 与会话绑定（如多账号窗口各自调 initAppContext）；
    // resolveNativeSignScanner 每次会返回新闭包，不能按 scanSignList 函数引用判异。
    current.scanSignList = options.scanSignList;
    current.logger = logger;
    setDefaultSignPolicy(current.policy);
    return current.policy;
  }
  if (current) {
    current.runtime.dispose();
    current = undefined;
  }
  const policy = new SignPolicyRegistry();
  const runtimeOptions: SignPolicyRuntimeOptions = {
    cacheDir: options.appDataRoot,
    validateAndInstall: (result, expected) => {
      policy.installScanResult(result as SignScanResult, expected as SignScanExpectations);
    },
    onBindingChange: (key, binding) => {
      const pid = parseNumericKey(key, 'pid:');
      if (pid === null) return;
      if (!binding) {
        policy.unbindSession(pid);
        return;
      }
      policy.bindSession(pid, {
        target: binding.target as SignTarget,
        ...(binding.wrapperSha256 ? { wrapperSha256: binding.wrapperSha256 } : {}),
      });
    },
    log: (level, event, fields) => {
      const message = `[sign-policy-runtime] ${event}`;
      const context = { event, ...fields };
      if (level === 'warn') logger.warn(message, context);
      else if (level === 'info') logger.info(message, context);
      else logger.debug(message, context);
    },
    ...(options.expectedScannerVersion !== undefined
      ? { expectedScannerVersion: options.expectedScannerVersion }
      : {}),
    ...(options.retryBaseMs !== undefined ? { retryBaseMs: options.retryBaseMs } : {}),
    ...(options.retryMaxMs !== undefined ? { retryMaxMs: options.retryMaxMs } : {}),
    ...(options.lockStaleMs !== undefined ? { lockStaleMs: options.lockStaleMs } : {}),
    ...(options.lockWaitMs !== undefined ? { lockWaitMs: options.lockWaitMs } : {}),
    ...(options.scanTimeoutMs !== undefined ? { scanTimeoutMs: options.scanTimeoutMs } : {}),
  };
  const runtime = new SignPolicyRuntime(runtimeOptions);
  current = {
    appDataRoot: options.appDataRoot,
    target,
    policy,
    runtime,
    ...(options.scanSignList ? { scanSignList: options.scanSignList } : {}),
    ...(options.expectedScannerVersion !== undefined
      ? { expectedScannerVersion: options.expectedScannerVersion }
      : {}),
    logger,
    configKey,
  };
  setDefaultSignPolicy(policy);
  return policy;
}

/** 仅测试用：释放运行时并恢复协议层默认兼容查表。 */
export function resetSignPolicyRuntimeForTests(): void {
  if (current) {
    current.runtime.dispose();
    current = undefined;
  }
  setDefaultSignPolicy(null);
}

export function getSignPolicyRegistry(): SignPolicyRegistry | undefined {
  return current?.policy;
}

export function getSignPolicyRuntime(): SignPolicyRuntime | undefined {
  return current?.runtime;
}

export function configuredSignTarget(): SignTarget {
  return current?.target ?? defaultRuntimeTarget();
}

function scanner(): ScanSignListFn | undefined {
  const fn = current?.scanSignList;
  if (!fn) return undefined;
  return (wrapperPath, target) => fn(wrapperPath, target);
}

export function bindPidSignPolicy(
  pid: number,
  wrapperPath: string | null,
): SignRuntimeBindingData | undefined {
  if (!current || !Number.isInteger(pid) || pid <= 0) return undefined;
  return current.runtime.bind(`pid:${pid}`, {
    target: current.target,
    wrapperPath,
    ...(scanner() ? { scanner: scanner() } : {}),
  });
}

export function unbindPidSignPolicy(pid: number): boolean {
  if (!current || !Number.isInteger(pid) || pid <= 0) return false;
  return current.runtime.unbind(`pid:${pid}`);
}

/**
 * 绑定一个非 PID 命名空间的会话键（例如群通话的 `group:<nativeSessionId>`）。
 * 这些绑定不会进入协议的按 sessionId 全局表，只由调用方用显式 resolver 消费。
 */
export function bindSignPolicyKey(
  key: string,
  wrapperPath: string | null,
  options: { target?: SignTarget; scanner?: ScanSignListFn } = {},
): SignRuntimeBindingData | undefined {
  if (!current) return undefined;
  const scan = options.scanner ?? scanner();
  return current.runtime.bind(key, {
    target: options.target ?? current.target,
    wrapperPath,
    ...(scan ? { scanner: scan } : {}),
  });
}

export function unbindSignPolicyKey(key: string): boolean {
  return current?.runtime.unbind(key) ?? false;
}

export function getSignPolicyBinding(key: string): SignRuntimeBindingData | undefined {
  return current?.runtime.getBinding(key);
}

/** 捕获某个键当前绑定的策略视图（一次请求内固定同一份判定）。 */
export function viewForSignPolicyKey(key: string): SignPolicyView | undefined {
  if (!current) return undefined;
  const binding = current.runtime.getBinding(key);
  if (!binding) return undefined;
  return current.policy.viewFor({
    target: binding.target as SignTarget,
    ...(binding.wrapperSha256 ? { wrapperSha256: binding.wrapperSha256 } : {}),
  });
}

export function viewForPidSignPolicy(pid: number): SignPolicyView | undefined {
  return viewForSignPolicyKey(`pid:${pid}`);
}

/** 基于当前绑定生成 resolver；未绑定时退回同端内置表，避免请求崩溃。 */
export function resolverForSignPolicyKey(key: string, fallbackTarget?: SignTarget): SignResolver {
  const view = viewForSignPolicyKey(key);
  if (view) return view;
  const target = fallbackTarget ?? configuredSignTarget();
  const snapshot = getBuiltinSignSnapshot(target);
  return Object.freeze({ resolve: (command: string) => snapshot.resolve(command) });
}

/** 以当前绑定的显式视图作为一次请求的 resolver（未初始化为 undefined）。 */
export function resolverForPidSignPolicy(pid: number): SignResolver | undefined {
  return viewForPidSignPolicy(pid);
}

export function prefetchSignPolicy(
  wrapperPath: string | null | undefined,
  target?: SignTarget,
): void {
  if (!current || !wrapperPath) return;
  current.runtime.prefetch(wrapperPath, target ?? current.target, scanner());
}

export function refreshSignPolicyPath(
  wrapperPath: string,
  options: SignRuntimeRefreshOptions & { target?: SignTarget } = {},
): Promise<void> {
  if (!current) return Promise.resolve();
  return current.runtime.refreshPath(
    options.target ?? current.target,
    wrapperPath,
    scanner(),
    options,
  );
}

export function refreshPidSignPolicy(
  pid: number,
  wrapperPath: string | null,
  options: SignRuntimeRefreshOptions = {},
): void {
  if (!current || !Number.isInteger(pid) || pid <= 0) return;
  if (wrapperPath) bindPidSignPolicy(pid, wrapperPath);
  void current.runtime.refreshKey(`pid:${pid}`, options).catch(() => undefined);
}

export function describeSignPolicyCacheSync(options: {
  appDataRoot: string;
  wrapperPath: string | null;
  target?: SignTarget;
}): SignPolicySyncSummary {
  const target =
    options.target ??
    (current?.appDataRoot === options.appDataRoot ? current.target : configuredSignTarget());
  const raw = readJsonFile(`${options.appDataRoot}/sign-policy-cache.json`) as {
    entries?: Record<
      string,
      {
        target?: unknown;
        wrapperSha256?: unknown;
        result?: unknown;
        provenance?: Record<string, unknown>;
      }
    >;
  } | null;
  const entries =
    raw && typeof raw === 'object' && raw.entries && typeof raw.entries === 'object'
      ? Object.values(raw.entries)
      : [];
  const expectedScannerVersion =
    current && current.appDataRoot === options.appDataRoot
      ? current.expectedScannerVersion
      : undefined;
  let cached = null as {
    wrapperSha256: string;
    scannerVersion: string;
    elapsedMs: number;
    scannedAt: number;
    mode2: string[];
    mode3: string[];
  } | null;
  if (options.wrapperPath) {
    for (const entry of entries) {
      if (!entry || entry.target !== target || !entry.provenance) continue;
      if (entry.provenance.wrapperPath !== options.wrapperPath) continue;
      if (typeof entry.wrapperSha256 !== 'string') continue;
      const result = entry.result as Record<string, unknown> | null;
      if (!result || !Array.isArray(result.mode2) || !Array.isArray(result.mode3)) continue;
      if (result.schemaVersion !== 1) continue;
      const resultVersion =
        typeof result.scannerVersion === 'string' && result.scannerVersion.trim() !== ''
          ? result.scannerVersion
          : undefined;
      const provenanceVersion =
        typeof entry.provenance.scannerVersion === 'string'
          ? entry.provenance.scannerVersion
          : undefined;
      if (!resultVersion || resultVersion !== provenanceVersion) continue;
      if (expectedScannerVersion !== undefined && resultVersion !== expectedScannerVersion) {
        continue;
      }
      const scannedAt =
        typeof entry.provenance.scannedAt === 'number' ? entry.provenance.scannedAt : 0;
      if (cached && cached.scannedAt >= scannedAt) continue;
      cached = {
        wrapperSha256: entry.wrapperSha256,
        scannerVersion: resultVersion,
        elapsedMs: typeof entry.provenance.elapsedMs === 'number' ? entry.provenance.elapsedMs : 0,
        scannedAt,
        mode2: result.mode2 as string[],
        mode3: result.mode3 as string[],
      };
    }
  }
  const binding = current?.runtime
    .listBindings()
    .find(
      (item) =>
        item.target === target &&
        options.wrapperPath !== null &&
        item.wrapperPath === options.wrapperPath,
    );
  const policy = current?.policy;
  const snapshot =
    binding?.wrapperSha256 && policy
      ? policy.getSnapshot(target, binding.wrapperSha256)
      : undefined;
  const source = snapshot ? 'scan' : 'builtin';
  const bindingState =
    binding?.state === 'scan' || binding?.state === 'pending' ? binding.state : 'builtin';
  return {
    target,
    source,
    state: binding ? bindingState : cached ? 'cached' : 'builtin',
    unsupported: binding?.unsupported ?? !current?.scanSignList,
    wrapperSha256:
      snapshot?.wrapperSha256 ?? binding?.wrapperSha256 ?? cached?.wrapperSha256 ?? null,
    mode2Count: snapshot?.mode2.length ?? cached?.mode2.length ?? 0,
    mode3Count: snapshot?.mode3.length ?? cached?.mode3.length ?? 0,
    scannerVersion:
      (snapshot && typeof snapshot.metadata.scannerVersion === 'string'
        ? snapshot.metadata.scannerVersion
        : null) ??
      binding?.scannerVersion ??
      cached?.scannerVersion ??
      null,
    expectedScannerVersion: expectedScannerVersion ?? null,
    elapsedMs:
      (snapshot && typeof snapshot.metadata.elapsedMs === 'number'
        ? snapshot.metadata.elapsedMs
        : null) ??
      binding?.elapsedMs ??
      cached?.elapsedMs ??
      null,
    cachedEntries: entries.length,
    lastError: binding?.lastError ?? null,
  };
}

export async function describeSignPolicyStatus(
  options: { wrapperPath?: string | null; pid?: number | null; key?: string | null } = {},
): Promise<SignPolicyStatus | undefined> {
  if (!current) return undefined;
  const wrapperPath = options.wrapperPath ?? null;
  const described = await current.runtime.describe(current.target, wrapperPath);
  const key =
    options.key ??
    (options.pid !== undefined && options.pid !== null ? `pid:${options.pid}` : undefined);
  const binding = key ? current.runtime.getBinding(key) : undefined;
  const view = binding
    ? current.policy.viewFor({
        target: binding.target as SignTarget,
        ...(binding.wrapperSha256 ? { wrapperSha256: binding.wrapperSha256 } : {}),
      })
    : undefined;
  const snapshot = view?.snapshot;
  const scannerVersion =
    snapshot && typeof snapshot.metadata.scannerVersion === 'string'
      ? snapshot.metadata.scannerVersion
      : (binding?.scannerVersion ?? null);
  const elapsedMs =
    snapshot && typeof snapshot.metadata.elapsedMs === 'number'
      ? snapshot.metadata.elapsedMs
      : (binding?.elapsedMs ?? null);
  return {
    target: current.target,
    source: view?.source ?? 'builtin',
    wrapperSha256: view?.wrapperSha256 ?? null,
    mode2Count: snapshot?.mode2.length ?? 0,
    mode3Count: snapshot?.mode3.length ?? 0,
    scannerVersion,
    expectedScannerVersion: current.expectedScannerVersion ?? null,
    elapsedMs,
    binding: described.binding,
    cacheFile: described.cacheFile,
    cacheEntries: described.cacheEntries,
    cached: described.cached,
    lastError: described.lastError,
    retryAt: described.retryAt,
  };
}
