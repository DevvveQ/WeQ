/**
 * 动态签名策略运行时（D）验收测试：
 *
 *   - 首包同步用同端内置表，不等待哈希/扫描；扫描成功后下一包立即生效；
 *   - 同进程并发只扫一次，重启/跨运行时命中缓存零扫描；
 *   - A→B 逆序完成、旧任务晚到、解绑/关闭后旧任务完成不污染新绑定；
 *   - 同路径同大小换包（含保留 mtime）不会误命中旧缓存/旧结果；
 *   - 两个账号与两个运行时（模拟两个进程）竞争只扫一次且各自策略正确；
 *   - 未注册命令持久化读回；坏缓存、只读目录、残锁、失败退避不风暴；
 *   - 调试工具预览与实际发包共享当前策略视图，区分已注册与命中表。
 */
import { createHash } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SignPolicyRuntime, type ScanSignListFn } from '@weqbot/common';
import {
  sendPacket,
  SignPolicyRegistry,
  type SignScanResult,
  type SignTarget,
} from '@weqbot/protocol';
import {
  bindPidSignPolicy,
  bindSignPolicyKey,
  configureSignPolicyRuntime,
  describeSignPolicyCacheSync,
  describeSignPolicyStatus,
  getSignPolicyRegistry,
  getSignPolicyRuntime,
  prefetchSignPolicy,
  refreshPidSignPolicy,
  refreshSignPolicyPath,
  resetSignPolicyRuntimeForTests,
  resolveNativeSignScanner,
  unbindPidSignPolicy,
  unbindSignPolicyKey,
  viewForPidSignPolicy,
  viewForSignPolicyKey,
} from '../src/bootstrap/sign_policy_runtime';
import { describeDebugPacketSign, sendDebugPacket } from '../src/common/debug_packet_gate';
import { parseDebugPacketCommand } from '../src/common/debug_packet';
import { registerSsoSession } from '../src/account/sso_session';

const TARGET: SignTarget = 'win32-x64';
const DYNAMIC_CMD = 'Synthetic.DynamicModeTwo';
const UNSIGNED_CMD = 'Synthetic.UnsignedDynamic';
const BUILTIN_SINGED = 'MessageSvc.PbSendMsg';

const roots: string[] = [];

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'weq-sign-runtime-'));
  roots.push(root);
  return root;
}

function writeWrapper(path: string, content: Buffer | string): Buffer {
  const bytes = typeof content === 'string' ? Buffer.from(content) : content;
  writeFileSync(path, bytes);
  return bytes;
}

function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
}

function scanResult(
  wrapperPath: string,
  options: {
    target?: SignTarget;
    mode2?: string[];
    mode3?: string[];
    overrides?: Partial<SignScanResult>;
  } = {},
): SignScanResult {
  const target = options.target ?? TARGET;
  return {
    schemaVersion: 1,
    target,
    wrapperSha256: sha256File(wrapperPath),
    mode2: sortedUnique(options.mode2 ?? [DYNAMIC_CMD]),
    mode3: sortedUnique(options.mode3 ?? [UNSIGNED_CMD]),
    scannerVersion: 'test-1',
    selfCheck: true,
    elapsedMs: 1.5,
    ...options.overrides,
  };
}

interface ScannerCall {
  wrapperPath: string;
  target: string;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
}

function pausableScanner() {
  const calls: ScannerCall[] = [];
  const scan = vi.fn((wrapperPath: string, target: string) => {
    return new Promise<unknown>((resolve, reject) => {
      calls.push({ wrapperPath, target, resolve, reject });
    });
  });
  return { scan: scan as ScanSignListFn, spy: scan, calls };
}

function immediateScanner(resultFor: (wrapperPath: string, target: string) => unknown): {
  scan: ScanSignListFn;
  spy: ReturnType<typeof vi.fn>;
} {
  const spy = vi.fn(async (wrapperPath: string, target: string) => resultFor(wrapperPath, target));
  return { scan: spy as unknown as ScanSignListFn, spy };
}

function fakePacketNative() {
  const calls: Array<{
    sessionId: number;
    cmd: string;
    needSign: boolean | undefined;
    mode: number | undefined;
  }> = [];
  const native = {
    sendPacket: async (
      sessionId: number,
      cmd: string,
      _body: Uint8Array,
      needSign?: boolean | null,
      mode?: number | null,
    ): Promise<Uint8Array> => {
      calls.push({
        sessionId,
        cmd,
        needSign: needSign ?? undefined,
        mode: mode ?? undefined,
      });
      return new Uint8Array(0);
    },
    sendOidbPacket: async () => new Uint8Array(0),
  };
  return { native, calls };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('等待条件超时');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

afterEach(() => {
  resetSignPolicyRuntimeForTests();
  for (const root of roots.splice(0)) {
    try {
      chmodSync(root, 0o700);
    } catch {
      /* ignore */
    }
    rmSync(root, { recursive: true, force: true });
  }
});

describe('SignPolicyRuntime core', () => {
  it('两个运行时（模拟两个进程）竞争同一 wrapper 只扫描一次，各自策略独立生效', async () => {
    const root = makeRoot();
    const wrapper = join(root, 'wrapper.node');
    writeWrapper(wrapper, 'shared wrapper content');
    const scanner = pausableScanner();
    const policyA = new SignPolicyRegistry();
    const policyB = new SignPolicyRegistry();
    const runtimeA = new SignPolicyRuntime({
      cacheDir: root,
      validateAndInstall: (result, expected) =>
        policyA.installScanResult(result, expected as never),
      onBindingChange: (key, binding) => {
        if (!key.startsWith('pid:')) return;
        const id = Number(key.slice(4));
        if (binding) {
          policyA.bindSession(id, {
            target: binding.target as SignTarget,
            ...(binding.wrapperSha256 ? { wrapperSha256: binding.wrapperSha256 } : {}),
          });
        } else policyA.unbindSession(id);
      },
      lockWaitMs: 5_000,
    });
    const runtimeB = new SignPolicyRuntime({
      cacheDir: root,
      validateAndInstall: (result, expected) =>
        policyB.installScanResult(result, expected as never),
      onBindingChange: (key, binding) => {
        if (!key.startsWith('pid:')) return;
        const id = Number(key.slice(4));
        if (binding) {
          policyB.bindSession(id, {
            target: binding.target as SignTarget,
            ...(binding.wrapperSha256 ? { wrapperSha256: binding.wrapperSha256 } : {}),
          });
        } else policyB.unbindSession(id);
      },
      lockWaitMs: 5_000,
    });
    runtimeA.bind('pid:101', { target: TARGET, wrapperPath: wrapper, scanner: scanner.scan });
    await waitFor(() => scanner.calls.length === 1);
    runtimeB.bind('pid:202', { target: TARGET, wrapperPath: wrapper, scanner: scanner.scan });
    // 给进程 B 时间完成哈希并进入跨进程锁等待
    await new Promise((resolve) => setTimeout(resolve, 80));
    const result = scanResult(wrapper);
    scanner.calls[0]!.resolve(result);
    await runtimeA.whenIdle();
    await runtimeB.whenIdle();
    expect(scanner.spy).toHaveBeenCalledTimes(1);
    expect(runtimeA.getBinding('pid:101')?.wrapperSha256).toBe(result.wrapperSha256);
    expect(runtimeB.getBinding('pid:202')?.wrapperSha256).toBe(result.wrapperSha256);
    expect(policyA.resolveForSession(101, DYNAMIC_CMD)).toEqual({ needSign: true, mode: 2 });
    expect(policyB.resolveForSession(202, DYNAMIC_CMD)).toEqual({ needSign: true, mode: 2 });
    runtimeA.dispose();
    runtimeB.dispose();
  });

  it('残锁（死 PID）会被清理并继续扫描；坏缓存被忽略后用新结果覆盖', async () => {
    const root = makeRoot();
    const wrapper = join(root, 'wrapper.node');
    const bytes = writeWrapper(wrapper, 'stale lock wrapper');
    const sha = createHash('sha256').update(bytes).digest('hex');
    const lockDir = join(root, '.locks');
    mkdirSync(lockDir, { recursive: true });
    const lockName = createHash('sha256').update(`${TARGET}:${sha}`).digest('hex').slice(0, 32);
    writeFileSync(
      join(lockDir, `${lockName}.lock`),
      JSON.stringify({
        schemaVersion: 1,
        pid: 2_147_483_600,
        startedAt: 1,
        token: 'stale-owner',
      }),
    );
    writeFileSync(join(root, 'sign-policy-cache.json'), '{broken json');
    const scanner = immediateScanner((path) => scanResult(path));
    configureSignPolicyRuntime({
      appDataRoot: root,
      target: TARGET,
      expectedScannerVersion: 'test-1',
      scanSignList: scanner.scan,
    });
    bindPidSignPolicy(1, wrapper);
    await getSignPolicyRuntime()!.whenIdle();
    await waitFor(() => getSignPolicyRuntime()!.getBinding('pid:1')?.state === 'scan');
    expect(scanner.spy).toHaveBeenCalledTimes(1);
    expect(viewForPidSignPolicy(1)?.source).toBe('scan');
    expect(JSON.parse(readFileSync(join(root, 'sign-policy-cache.json'), 'utf8'))).toMatchObject({
      schemaVersion: 1,
    });
  });

  it('只读缓存目录时仍可完成内存扫描并生效（不因落盘失败阻断）', async () => {
    const root = makeRoot();
    const wrapper = join(root, 'wrapper.node');
    writeWrapper(wrapper, 'readonly cache dir');
    const scanner = immediateScanner((path) => scanResult(path));
    configureSignPolicyRuntime({
      appDataRoot: root,
      target: TARGET,
      expectedScannerVersion: 'test-1',
      scanSignList: scanner.scan,
      retryBaseMs: 20,
    });
    chmodSync(root, 0o500);
    try {
      bindPidSignPolicy(1, wrapper);
      await getSignPolicyRuntime()!.whenIdle();
      await waitFor(() => getSignPolicyRuntime()!.getBinding('pid:1')?.state === 'scan');
      expect(viewForPidSignPolicy(1)?.source).toBe('scan');
      expect(viewForPidSignPolicy(1)?.resolve(DYNAMIC_CMD)).toEqual({
        needSign: true,
        mode: 2,
      });
    } finally {
      chmodSync(root, 0o700);
    }
  });
});

describe('SignPolicyRuntime via WeQ adapter and protocol transport', () => {
  it('首包不等待扫描，扫描成功后下一包立即生效，100 个并发请求只扫描一次', async () => {
    const root = makeRoot();
    const wrapper = join(root, 'wrapper.node');
    writeWrapper(wrapper, 'first packet wrapper');
    const scanner = pausableScanner();
    configureSignPolicyRuntime({
      appDataRoot: root,
      target: TARGET,
      expectedScannerVersion: 'test-1',
      scanSignList: scanner.scan,
    });
    const fake = fakePacketNative();
    const binding = bindPidSignPolicy(77, wrapper);
    expect(binding?.state).toBe('pending');
    expect(binding?.wrapperSha256).toBeUndefined();

    // 首包立即使用同端内置表，不等 scanner promise（此时还没有 scanner 调用结果）。
    await sendPacket(fake.native, 77, BUILTIN_SINGED, new Uint8Array());
    await sendPacket(fake.native, 77, DYNAMIC_CMD, new Uint8Array());
    expect(fake.calls[0]).toMatchObject({ needSign: true, mode: 2 });
    expect(fake.calls[1]).toMatchObject({ needSign: false, mode: 3 });
    await waitFor(() => scanner.calls.length === 1);
    expect(scanner.spy).toHaveBeenCalledTimes(1);

    // 100 个并发绑定/请求（同 wrapper）只触发一次扫描。
    for (let i = 0; i < 100; i += 1) bindPidSignPolicy(1000 + i, wrapper);
    await Promise.all(
      Array.from({ length: 100 }, (_, i) =>
        sendPacket(fake.native, 1000 + i, BUILTIN_SINGED, new Uint8Array()),
      ),
    );
    expect(scanner.spy).toHaveBeenCalledTimes(1);

    scanner.calls[0]!.resolve(
      scanResult(wrapper, {
        mode2: [DYNAMIC_CMD],
        mode3: [UNSIGNED_CMD],
      }),
    );
    await getSignPolicyRuntime()!.whenIdle();
    await waitFor(() => viewForPidSignPolicy(77)?.source === 'scan');

    fake.calls.length = 0;
    await sendPacket(fake.native, 77, DYNAMIC_CMD, new Uint8Array());
    await sendPacket(fake.native, 77, BUILTIN_SINGED, new Uint8Array());
    expect(fake.calls[0]).toMatchObject({ needSign: true, mode: 2 });
    // 动态表删掉的命令不得回退内置表。
    expect(fake.calls[1]).toMatchObject({ needSign: false, mode: 3 });
    expect(scanner.spy).toHaveBeenCalledTimes(1);
  });

  it('重启/新运行时命中缓存零扫描；未注册命令随快照持久化读回', async () => {
    const root = makeRoot();
    const wrapper = join(root, 'wrapper.node');
    writeWrapper(wrapper, 'cache restart wrapper');
    const first = immediateScanner((path) =>
      scanResult(path, {
        mode2: [DYNAMIC_CMD],
        // 未注册但出现在完整快照中的命令也应命中并随缓存保留。
        mode3: ['Synthetic.UnregisteredButSigned', UNSIGNED_CMD],
      }),
    );
    configureSignPolicyRuntime({
      appDataRoot: root,
      target: TARGET,
      expectedScannerVersion: 'test-1',
      scanSignList: first.scan,
    });
    bindPidSignPolicy(88, wrapper);
    await getSignPolicyRuntime()!.whenIdle();
    await waitFor(() => viewForPidSignPolicy(88)?.source === 'scan');
    expect(first.spy).toHaveBeenCalledTimes(1);

    resetSignPolicyRuntimeForTests();
    const second = immediateScanner(() => {
      throw new Error('缓存命中不应扫描');
    });
    configureSignPolicyRuntime({
      appDataRoot: root,
      target: TARGET,
      expectedScannerVersion: 'test-1',
      scanSignList: second.scan,
    });
    const fake = fakePacketNative();
    bindPidSignPolicy(99, wrapper);
    await getSignPolicyRuntime()!.whenIdle();
    await waitFor(() => viewForPidSignPolicy(99)?.source === 'scan');
    expect(second.spy).not.toHaveBeenCalled();
    await sendPacket(fake.native, 99, 'Synthetic.UnregisteredButSigned', new Uint8Array());
    expect(fake.calls[0]).toMatchObject({ needSign: true, mode: 3 });
    const cached = JSON.parse(readFileSync(join(root, 'sign-policy-cache.json'), 'utf8'));
    expect(JSON.stringify(cached)).toContain('Synthetic.UnregisteredButSigned');
    expect(JSON.stringify(cached)).toContain('test-1');
  });

  it('A→B 逆序完成时旧结果不覆盖换包后的会话；解绑后晚到任务不复活', async () => {
    const root = makeRoot();
    const wrapperA = join(root, 'wrapper-a.node');
    const wrapperB = join(root, 'wrapper-b.node');
    writeWrapper(wrapperA, 'wrapper A content');
    writeWrapper(wrapperB, 'wrapper B content');
    const scanner = pausableScanner();
    configureSignPolicyRuntime({
      appDataRoot: root,
      target: TARGET,
      expectedScannerVersion: 'test-1',
      scanSignList: scanner.scan,
    });
    bindPidSignPolicy(5, wrapperA);
    await waitFor(() => scanner.calls.length === 1);
    bindPidSignPolicy(5, wrapperB);
    await waitFor(() => scanner.calls.length === 2);
    const callA = scanner.calls.find((call) => call.wrapperPath === wrapperA)!;
    const callB = scanner.calls.find((call) => call.wrapperPath === wrapperB)!;
    const resultA = scanResult(wrapperA, { mode2: ['Synthetic.OnlyA'] });
    const resultB = scanResult(wrapperB, { mode2: ['Synthetic.OnlyB'] });
    callB.resolve(resultB);
    await waitFor(() => viewForPidSignPolicy(5)?.source === 'scan');
    expect(viewForPidSignPolicy(5)?.wrapperSha256).toBe(resultB.wrapperSha256);
    callA.resolve(resultA);
    await getSignPolicyRuntime()!.whenIdle();
    expect(viewForPidSignPolicy(5)?.wrapperSha256).toBe(resultB.wrapperSha256);
    expect(viewForPidSignPolicy(5)?.resolve('Synthetic.OnlyB')).toEqual({
      needSign: true,
      mode: 2,
    });
    expect(viewForPidSignPolicy(5)?.resolve('Synthetic.OnlyA')).toEqual({
      needSign: false,
      mode: 3,
    });

    // 解绑后旧任务完成，不重新绑定该编号。
    unbindPidSignPolicy(5);
    expect(viewForPidSignPolicy(5)).toBeUndefined();
    const root2 = makeRoot();
    const wrapperC = join(root2, 'wrapper.node');
    writeWrapper(wrapperC, 'wrapper C content');
    const scanner2 = pausableScanner();
    resetSignPolicyRuntimeForTests();
    configureSignPolicyRuntime({
      appDataRoot: root2,
      target: TARGET,
      expectedScannerVersion: 'test-1',
      scanSignList: scanner2.scan,
    });
    bindPidSignPolicy(5, wrapperC);
    await waitFor(() => scanner2.calls.length === 1);
    unbindPidSignPolicy(5);
    scanner2.calls[0]!.resolve(scanResult(wrapperC));
    await getSignPolicyRuntime()!.whenIdle();
    expect(viewForPidSignPolicy(5)).toBeUndefined();
    expect(() => getSignPolicyRegistry()?.resolveForSession(5, DYNAMIC_CMD)).toThrow(
      '尚未绑定签名策略',
    );
  });

  it('同路径同大小换包（保留 mtime）不会被旧扫描/旧缓存误命中', async () => {
    const root = makeRoot();
    const wrapper = join(root, 'wrapper.node');
    const original = writeWrapper(wrapper, Buffer.from('AAAA-same-size'));
    const originalStat = statSync(wrapper);
    const scanner = pausableScanner();
    configureSignPolicyRuntime({
      appDataRoot: root,
      target: TARGET,
      expectedScannerVersion: 'test-1',
      scanSignList: scanner.scan,
      retryBaseMs: 10,
      retryMaxMs: 20,
    });
    bindPidSignPolicy(9, wrapper);
    await waitFor(() => scanner.calls.length === 1);
    const oldResult = scanResult(wrapper, { mode2: ['Synthetic.OldContent'] });

    // 同尺寸替换并恢复 mtime；ctime/ino 变化应使旧结果被拒绝，重新扫新内容。
    writeFileSync(wrapper, Buffer.from('BBBB-different'));
    utimesSync(wrapper, originalStat.atime, originalStat.mtime);
    expect(statSync(wrapper).size).toBe(original.length);
    scanner.calls[0]!.resolve(oldResult);
    await waitFor(() => scanner.calls.length === 2);
    const newResult = scanResult(wrapper, { mode2: ['Synthetic.NewContent'] });
    expect(newResult.wrapperSha256).not.toBe(oldResult.wrapperSha256);
    scanner.calls[1]!.resolve(newResult);
    await getSignPolicyRuntime()!.whenIdle();
    await waitFor(() => viewForPidSignPolicy(9)?.source === 'scan');
    expect(viewForPidSignPolicy(9)?.wrapperSha256).toBe(newResult.wrapperSha256);
    expect(viewForPidSignPolicy(9)?.resolve('Synthetic.NewContent')).toEqual({
      needSign: true,
      mode: 2,
    });
    expect(viewForPidSignPolicy(9)?.resolve('Synthetic.OldContent')).toEqual({
      needSign: false,
      mode: 3,
    });

    // 重新起运行时：同路径同大小同 mtime 换包后不得从缓存读旧摘要。
    resetSignPolicyRuntimeForTests();
    writeFileSync(wrapper, Buffer.from('CCCC-same-size'));
    utimesSync(wrapper, originalStat.atime, originalStat.mtime);
    const scanner2 = pausableScanner();
    configureSignPolicyRuntime({
      appDataRoot: root,
      target: TARGET,
      expectedScannerVersion: 'test-1',
      scanSignList: scanner2.scan,
    });
    bindPidSignPolicy(10, wrapper);
    await waitFor(() => scanner2.calls.length === 1);
    const finalResult = scanResult(wrapper, { mode2: ['Synthetic.FinalContent'] });
    scanner2.calls[0]!.resolve(finalResult);
    await getSignPolicyRuntime()!.whenIdle();
    await waitFor(() => viewForPidSignPolicy(10)?.source === 'scan');
    expect(viewForPidSignPolicy(10)?.resolve('Synthetic.FinalContent')).toEqual({
      needSign: true,
      mode: 2,
    });
  });

  it('错误重试按退避收敛，不随请求风暴重复扫描，恢复后自动生效', async () => {
    const root = makeRoot();
    const wrapper = join(root, 'wrapper.node');
    writeWrapper(wrapper, 'retry wrapper');
    let attempts = 0;
    const scan: ScanSignListFn = vi.fn(async (path) => {
      attempts += 1;
      if (attempts < 3) throw new Error('[SELF_CHECK_FAILED] synthetic failure');
      return scanResult(path, { mode2: ['Synthetic.AfterRetry'] });
    });
    configureSignPolicyRuntime({
      appDataRoot: root,
      target: TARGET,
      expectedScannerVersion: 'test-1',
      scanSignList: scan,
      retryBaseMs: 30,
      retryMaxMs: 60,
    });
    bindPidSignPolicy(12, wrapper);
    await getSignPolicyRuntime()!.whenIdle();
    await waitFor(() => attempts >= 1);
    // 大量重复请求/绑定不得触发密集重扫。
    for (let i = 0; i < 100; i += 1) bindPidSignPolicy(12, wrapper);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(attempts).toBe(1);
    await waitFor(() => viewForPidSignPolicy(12)?.source === 'scan');
    expect(attempts).toBe(3);
    expect(viewForPidSignPolicy(12)?.resolve('Synthetic.AfterRetry')).toEqual({
      needSign: true,
      mode: 2,
    });
  });

  it('接受坏结果（selfCheck=false/错摘要/错目标）不覆盖内置表；缓存恢复同样严格校验', async () => {
    const root = makeRoot();
    const wrapper = join(root, 'wrapper.node');
    writeWrapper(wrapper, 'strict validation wrapper');
    const scanner = immediateScanner((path) =>
      scanResult(path, { overrides: { selfCheck: false as never } }),
    );
    configureSignPolicyRuntime({
      appDataRoot: root,
      target: TARGET,
      expectedScannerVersion: 'test-1',
      scanSignList: scanner.scan,
      retryBaseMs: 1_000,
    });
    const fake = fakePacketNative();
    bindPidSignPolicy(21, wrapper);
    await getSignPolicyRuntime()!.whenIdle();
    expect(viewForPidSignPolicy(21)?.source).toBe('builtin');
    await sendPacket(fake.native, 21, BUILTIN_SINGED, new Uint8Array());
    expect(fake.calls[0]).toMatchObject({ needSign: true, mode: 2 });

    // 伪造缓存条目：恢复时必须拒绝并改走扫描。
    resetSignPolicyRuntimeForTests();
    const good = scanResult(wrapper);
    writeFileSync(
      join(root, 'sign-policy-cache.json'),
      JSON.stringify({
        schemaVersion: 1,
        entries: {
          [`${TARGET}:${good.wrapperSha256}`]: {
            schemaVersion: 1,
            target: TARGET,
            wrapperSha256: good.wrapperSha256,
            result: { ...good, selfCheck: false },
            provenance: {
              wrapperPath: wrapper,
              target: TARGET,
              wrapperSha256: good.wrapperSha256,
              scannerVersion: 'test-1',
              elapsedMs: 1,
              scannedAt: 1,
              stamp: null,
            },
          },
        },
      }),
    );
    const next = pausableScanner();
    configureSignPolicyRuntime({
      appDataRoot: root,
      target: TARGET,
      expectedScannerVersion: 'test-1',
      scanSignList: next.scan,
    });
    bindPidSignPolicy(22, wrapper);
    await waitFor(() => next.calls.length === 1);
    expect(viewForPidSignPolicy(22)?.source).toBe('builtin');
    next.calls[0]!.resolve(scanResult(wrapper));
    await getSignPolicyRuntime()!.whenIdle();
    await waitFor(() => viewForPidSignPolicy(22)?.source === 'scan');
  });

  it('PID 与群通话 sessionId 同号时互不污染，显式视图和诊断计数正确', async () => {
    const root = makeRoot();
    const wrapperPid = join(root, 'pid-wrapper.node');
    const wrapperGroup = join(root, 'group-wrapper.node');
    writeWrapper(wrapperPid, 'pid wrapper content');
    writeWrapper(wrapperGroup, 'group wrapper content');
    const scanner = immediateScanner((path, _target) => {
      if (path === wrapperPid) {
        return scanResult(path, { mode2: ['Synthetic.PidOnly'] });
      }
      return scanResult(path, { mode2: ['Synthetic.GroupOnly'] });
    });
    configureSignPolicyRuntime({
      appDataRoot: root,
      target: TARGET,
      expectedScannerVersion: 'test-1',
      scanSignList: scanner.scan,
    });
    bindPidSignPolicy(7, wrapperPid);
    bindSignPolicyKey('group:7', wrapperGroup);
    await getSignPolicyRuntime()!.whenIdle();
    await waitFor(
      () =>
        viewForPidSignPolicy(7)?.source === 'scan' &&
        viewForSignPolicyKey('group:7')?.source === 'scan',
    );
    expect(viewForSignPolicyKey('group:7')?.resolve('Synthetic.GroupOnly')).toEqual({
      needSign: true,
      mode: 2,
    });
    expect(viewForSignPolicyKey('group:7')?.resolve('Synthetic.PidOnly')).toEqual({
      needSign: false,
      mode: 3,
    });
    expect(viewForPidSignPolicy(7)?.resolve('Synthetic.PidOnly')).toEqual({
      needSign: true,
      mode: 2,
    });
    // 显式群组键不进入协议的按数字 sessionId 注册表。
    expect(() => getSignPolicyRegistry()?.resolveForSession(7, 'Synthetic.PidOnly')).not.toThrow();
    expect(getSignPolicyRegistry()?.resolveForSession(7, 'Synthetic.PidOnly')).toEqual({
      needSign: true,
      mode: 2,
    });
    const status = await describeSignPolicyStatus({
      wrapperPath: wrapperPid,
      pid: 7,
    });
    expect(status).toMatchObject({
      source: 'scan',
      mode2Count: 1,
      mode3Count: 1,
      scannerVersion: 'test-1',
    });
    expect(status?.wrapperSha256).toBe(scanResult(wrapperPid).wrapperSha256);
    unbindSignPolicyKey('group:7');
    expect(viewForSignPolicyKey('group:7')).toBeUndefined();
    expect(viewForPidSignPolicy(7)).toBeDefined();
  });

  it('sso_session 登记同步绑定 PID 内置表，扫描成功后首包立即切换，解绑后编号释放', async () => {
    const root = makeRoot();
    const wrapper = join(root, 'wrapper.node');
    writeWrapper(wrapper, 'sso session wrapper');
    const scanner = pausableScanner();
    configureSignPolicyRuntime({
      appDataRoot: root,
      target: TARGET,
      expectedScannerVersion: 'test-1',
      scanSignList: scanner.scan,
    });
    const setSsoSession = vi.fn(async () => {});
    const nt = {
      setSsoSession,
      resolveAppidFromMajor: () => ({ appid: '537382819' }),
    };
    const platform = {
      qqWrapperNodePath: () => wrapper,
      qqMajorNodePath: () => join(root, 'major.node'),
    };
    expect(
      await registerSsoSession(
        nt as never,
        platform as never,
        4242,
        { uin: '10001', uid: 'u_fixture', guid: 'ab'.repeat(16) },
        { a2: 'aa'.repeat(4), d2: 'bb'.repeat(4), d2Key: 'cc'.repeat(16) },
      ),
    ).toBe(true);
    expect(setSsoSession).toHaveBeenCalledOnce();
    expect(viewForPidSignPolicy(4242)?.source).toBe('builtin');
    const fake = fakePacketNative();
    await sendPacket(fake.native, 4242, BUILTIN_SINGED, new Uint8Array());
    expect(fake.calls[0]).toMatchObject({ needSign: true, mode: 2 });

    await waitFor(() => scanner.calls.length === 1);
    scanner.calls[0]!.resolve(scanResult(wrapper, { mode2: [DYNAMIC_CMD], mode3: [] }));
    await getSignPolicyRuntime()!.whenIdle();
    await waitFor(() => viewForPidSignPolicy(4242)?.source === 'scan');
    fake.calls.length = 0;
    await sendPacket(fake.native, 4242, DYNAMIC_CMD, new Uint8Array());
    expect(fake.calls[0]).toMatchObject({ needSign: true, mode: 2 });

    unbindPidSignPolicy(4242);
    await expect(sendPacket(fake.native, 4242, DYNAMIC_CMD, new Uint8Array())).rejects.toThrow(
      '尚未绑定签名策略',
    );
  });

  it('调试闸门预览与实际发包共享当前策略，区分已注册与命中表', async () => {
    const root = makeRoot();
    const wrapper = join(root, 'wrapper.node');
    writeWrapper(wrapper, 'debug gate wrapper');
    const scanner = pausableScanner();
    configureSignPolicyRuntime({
      appDataRoot: root,
      target: TARGET,
      expectedScannerVersion: 'test-1',
      scanSignList: scanner.scan,
    });
    bindPidSignPolicy(42, wrapper);
    const fake = fakePacketNative();
    const cmd = parseDebugPacketCommand(BUILTIN_SINGED);

    const builtinPreview = describeDebugPacketSign(cmd, {
      view: viewForPidSignPolicy(42),
      platform: 'win32',
    });
    expect(builtinPreview).toMatchObject({
      needSign: true,
      mode: 2,
      policySource: 'builtin',
      registered: true,
      matched: true,
    });

    const first = await sendDebugPacket({
      nt: fake.native,
      pid: 42,
      cmd: BUILTIN_SINGED,
      body: '',
    });
    expect(first.sign).toMatchObject({
      needSign: true,
      mode: 2,
      policySource: 'builtin',
      registered: true,
      matched: true,
    });
    expect(fake.calls[0]).toMatchObject({ needSign: true, mode: 2 });

    await waitFor(() => scanner.calls.length === 1);
    scanner.calls[0]!.resolve(
      scanResult(wrapper, {
        mode2: [DYNAMIC_CMD],
        mode3: [UNSIGNED_CMD],
      }),
    );
    await getSignPolicyRuntime()!.whenIdle();
    await waitFor(() => viewForPidSignPolicy(42)?.source === 'scan');

    fake.calls.length = 0;
    const second = await sendDebugPacket({
      nt: fake.native,
      pid: 42,
      cmd: BUILTIN_SINGED,
      body: '',
    });
    expect(second.sign).toMatchObject({
      needSign: false,
      mode: 3,
      policySource: 'scan',
      registered: true,
      matched: false,
    });
    expect(fake.calls[0]).toMatchObject({ needSign: false, mode: 3 });

    const dynamic = await sendDebugPacket({
      nt: fake.native,
      pid: 42,
      cmd: DYNAMIC_CMD,
      body: '',
    });
    expect(dynamic.sign).toMatchObject({
      needSign: true,
      mode: 2,
      policySource: 'scan',
      registered: false,
      matched: true,
    });
    expect(fake.calls[1]).toMatchObject({ needSign: true, mode: 2 });

    const overridden = await sendDebugPacket({
      nt: fake.native,
      pid: 42,
      cmd: BUILTIN_SINGED,
      body: '',
      signMode: 'sign',
      vmMode: 2,
    });
    const expectedOverrideMode = process.platform === 'linux' ? 3 : 2;
    expect(overridden.sign).toMatchObject({
      needSign: true,
      mode: expectedOverrideMode,
      overridden: true,
      policySource: 'scan',
      matched: false,
    });
    expect(fake.calls[2]).toMatchObject({ needSign: true, mode: expectedOverrideMode });
  });
});

describe('sign policy cache compatibility', () => {
  it('旧版 signer-cache 条目（只有 size/mtime）仍可迁移并核对摘要', async () => {
    const { warmupSigner, readSignerCache } = await import('../src/bootstrap/signer_cache');
    const root = makeRoot();
    const wrapper = join(root, 'wrapper.node');
    const bytes = writeWrapper(wrapper, 'legacy vm cache');
    const stat = statSync(wrapper, { bigint: true });
    const sha = createHash('sha256').update(bytes).digest('hex').toUpperCase();
    writeFileSync(
      join(root, 'signer-cache.json'),
      JSON.stringify({
        entries: {
          [wrapper]: {
            version: null,
            wrapperPath: wrapper,
            sha256: sha,
            stamp: { size: Number(stat.size), mtimeNs: stat.mtimeNs.toString() },
            signCoreRva: 0x100,
            vmRva: 0x200,
            vmKind: 'linux-vm-entry',
            verifiedAt: 1,
            pathUsed: 'vm',
          },
        },
      }),
    );
    const warmup = vi.fn(async () => true);
    const result = await warmupSigner(
      {
        warmupSigner: warmup,
        checkSigner: () => {
          throw new Error('legacy hit 不应重新完整扫描');
        },
        signerRvas: () => ({ signCoreRva: 0x100, vmRva: 0x200 }),
      },
      root,
      wrapper,
      null,
    );
    expect(result.outcome).toBe('cache-hit');
    expect(warmup).toHaveBeenCalledOnce();
    const migrated = readSignerCache(root).entries[wrapper];
    expect(migrated?.stamp.dev).toBeDefined();
    expect(migrated?.stamp.ctimeNs).toBeDefined();
  });

  it('预热不在调用同步阶段阻塞，且新指纹能识别同大小同 mtime 换包', async () => {
    const { describeSignerCache, warmupSigner } = await import('../src/bootstrap/signer_cache');
    const root = makeRoot();
    const wrapper = join(root, 'wrapper.node');
    writeWrapper(wrapper, 'AAAA-vm-warmup');
    const stat = statSync(wrapper, { bigint: true });
    const check = vi.fn(() => ({
      describe: 'ELF64 (little-endian, x86-64)',
      signCoreRva: 0x100,
      signCoreMs: 1,
      vmRva: 0x200,
      vmKind: 'linux-vm-entry',
      vmMs: 0,
      pathUsed: 'vm',
      signLengths: [48],
      sampleSign: 'AA',
      failures: 0,
    }));
    const pending = warmupSigner({ checkSigner: check }, root, wrapper, null);
    expect(check).not.toHaveBeenCalled();
    expect((await pending).outcome).toBe('scanned');
    expect(check).toHaveBeenCalledOnce();

    writeFileSync(wrapper, 'BBBB-vm-warmup');
    utimesSync(wrapper, Number(stat.atimeNs) / 1e9, Number(stat.mtimeNs) / 1e9);
    expect(statSync(wrapper).size).toBe(Number(stat.size));
    expect(describeSignerCache(root, wrapper, null).state).toBe('stale');
  });

  it('旧缓存里同大小同 mtime 的换包不会误命中（升级后校验摘要）', async () => {
    const { warmupSigner } = await import('../src/bootstrap/signer_cache');
    const root = makeRoot();
    const wrapper = join(root, 'wrapper.node');
    const original = writeWrapper(wrapper, 'AAAA-legacy');
    const stat = statSync(wrapper, { bigint: true });
    const oldSha = createHash('sha256').update(original).digest('hex').toUpperCase();
    writeFileSync(
      join(root, 'signer-cache.json'),
      JSON.stringify({
        entries: {
          [wrapper]: {
            version: null,
            wrapperPath: wrapper,
            sha256: oldSha,
            stamp: { size: Number(stat.size), mtimeNs: stat.mtimeNs.toString() },
            signCoreRva: 0x100,
            vmRva: 0x200,
            vmKind: 'linux-vm-entry',
            verifiedAt: 1,
            pathUsed: 'vm',
          },
        },
      }),
    );
    writeFileSync(wrapper, 'BBBB-legacy');
    utimesSync(wrapper, stat.atime, stat.mtime);
    const check = vi.fn(() => ({
      describe: 'ELF64 (little-endian, x86-64)',
      signCoreRva: 0x300,
      signCoreMs: 1,
      vmRva: 0x400,
      vmKind: 'linux-vm-entry',
      vmMs: 0,
      pathUsed: 'vm',
      signLengths: [48],
      sampleSign: 'AA',
      failures: 0,
    }));
    const result = await warmupSigner({ checkSigner: check }, root, wrapper, null);
    expect(result.outcome).toBe('scanned');
    expect(check).toHaveBeenCalledOnce();
  });
});

describe('D-fix 换包身份、任务代次与扫描器版本', () => {
  it('同路径换包时所有活跃绑定一致回落内置表；失败不保留旧表；相同内容刷新不闪回', async () => {
    const root = makeRoot();
    const wrapper = join(root, 'wrapper.node');
    const contentA = writeWrapper(wrapper, 'aaaa-content');
    const statA = statSync(wrapper);
    let nextImpl: ScanSignListFn = async (path, target) =>
      scanResult(path, { target, mode2: [DYNAMIC_CMD], mode3: [] });
    configureSignPolicyRuntime({
      appDataRoot: root,
      target: TARGET,
      expectedScannerVersion: 'test-1',
      scanSignList: (path, target) => nextImpl(path, target),
      retryBaseMs: 60_000,
    });
    bindPidSignPolicy(31, wrapper);
    bindPidSignPolicy(32, wrapper);
    await getSignPolicyRuntime()!.whenIdle();
    await waitFor(
      () =>
        viewForPidSignPolicy(31)?.source === 'scan' && viewForPidSignPolicy(32)?.source === 'scan',
    );
    const fake = fakePacketNative();
    await sendPacket(fake.native, 31, DYNAMIC_CMD, new Uint8Array());
    expect(fake.calls.at(-1)).toMatchObject({ needSign: true, mode: 2 });

    const replacement = pausableScanner();
    nextImpl = replacement.scan;
    const contentB = writeWrapper(wrapper, 'bbbb-content');
    expect(contentB.length).toBe(contentA.length);
    utimesSync(wrapper, statA.atime, statA.mtime);
    prefetchSignPolicy(wrapper);
    await waitFor(() => replacement.calls.length === 1);

    // 摘要变化已知后，所有相关绑定先回落内置表（不保留旧 a 表）。
    expect(viewForPidSignPolicy(31)?.source).toBe('builtin');
    expect(viewForPidSignPolicy(32)?.source).toBe('builtin');
    expect(getSignPolicyRuntime()!.getBinding('pid:31')?.wrapperSha256).toBeUndefined();
    expect(getSignPolicyRuntime()!.getBinding('pid:32')?.wrapperSha256).toBeUndefined();
    fake.calls.length = 0;
    await sendPacket(fake.native, 31, BUILTIN_SINGED, new Uint8Array());
    await sendPacket(fake.native, 31, DYNAMIC_CMD, new Uint8Array());
    expect(fake.calls[0]).toMatchObject({ needSign: true, mode: 2 });
    expect(fake.calls[1]).toMatchObject({ needSign: false, mode: 3 });

    replacement.calls[0]!.reject(new Error('fixture scan failed'));
    await getSignPolicyRuntime()!.whenIdle();
    expect(viewForPidSignPolicy(31)?.source).toBe('builtin');
    expect(viewForPidSignPolicy(32)?.source).toBe('builtin');
    expect(getSignPolicyRuntime()!.getBinding('31')).toBeUndefined();
    expect(getSignPolicyRuntime()!.getBinding('pid:31')?.wrapperSha256).toBeUndefined();
    expect(getSignPolicyRuntime()!.getBinding('pid:31')?.lastError).toContain(
      'fixture scan failed',
    );

    // 恢复正常扫描新内容 b。
    const successB = pausableScanner();
    nextImpl = successB.scan;
    const refreshB = refreshSignPolicyPath(wrapper, { force: true });
    await waitFor(() => successB.calls.length === 1);
    const resultB = scanResult(wrapper, { mode2: ['Synthetic.B'], mode3: [] });
    successB.calls[0]!.resolve(resultB);
    await refreshB;
    await getSignPolicyRuntime()!.whenIdle();
    await waitFor(() => viewForPidSignPolicy(31)?.source === 'scan');
    expect(viewForPidSignPolicy(31)?.wrapperSha256).toBe(resultB.wrapperSha256);
    expect(getSignPolicyRuntime()!.getBinding('pid:32')?.wrapperSha256).toBe(resultB.wrapperSha256);

    // 相同内容的正常刷新：等待期间不闪回内置表（删缓存迫使真正进入扫描等待）。
    rmSync(join(root, 'sign-policy-cache.json'), { force: true });
    const samePending = pausableScanner();
    nextImpl = samePending.scan;
    const sameRefresh = refreshSignPolicyPath(wrapper, { force: true });
    await waitFor(() => samePending.calls.length === 1);
    expect(viewForPidSignPolicy(31)?.source).toBe('scan');
    expect(viewForPidSignPolicy(32)?.source).toBe('scan');
    expect(viewForPidSignPolicy(31)?.wrapperSha256).toBe(resultB.wrapperSha256);
    samePending.calls[0]!.resolve(resultB);
    await sameRefresh;
    await getSignPolicyRuntime()!.whenIdle();
    expect(viewForPidSignPolicy(31)?.source).toBe('scan');

    // 同一有效版本的暂时失败保留当前 scan 表。
    rmSync(join(root, 'sign-policy-cache.json'), { force: true });
    const sameFailure = pausableScanner();
    nextImpl = sameFailure.scan;
    const sameFailedRefresh = refreshSignPolicyPath(wrapper, { force: true });
    await waitFor(() => sameFailure.calls.length === 1);
    sameFailure.calls[0]!.reject(new Error('transient same content failure'));
    await sameFailedRefresh;
    await getSignPolicyRuntime()!.whenIdle();
    expect(viewForPidSignPolicy(31)?.source).toBe('scan');
    expect(viewForPidSignPolicy(31)?.wrapperSha256).toBe(resultB.wrapperSha256);
    expect(getSignPolicyRuntime()!.getBinding('pid:31')?.lastError).toContain(
      'transient same content failure',
    );
  });

  it('persistCache 后交付前原地换包并重绑同一编号：旧任务不覆盖、不吞新任务、自动扫最新版本', async () => {
    const root = makeRoot();
    const wrapper = join(root, 'wrapper.node');
    writeWrapper(wrapper, 'dddd-dddd');
    const originalStat = statSync(wrapper);
    const scanner = pausableScanner();
    configureSignPolicyRuntime({
      appDataRoot: root,
      target: TARGET,
      expectedScannerVersion: 'test-1',
      scanSignList: scanner.scan,
      retryBaseMs: 60_000,
    });
    const runtime = getSignPolicyRuntime()!;
    const mutable = runtime as unknown as {
      persistCache: (...args: unknown[]) => Promise<void>;
    };
    const originalPersist = mutable.persistCache.bind(runtime);
    let armed = true;
    mutable.persistCache = async (...args: unknown[]) => {
      await originalPersist(...args);
      if (!armed) return;
      armed = false;
      writeWrapper(wrapper, 'eeee-eeee');
      utimesSync(wrapper, originalStat.atime, originalStat.mtime);
      bindPidSignPolicy(41, wrapper);
    };
    bindPidSignPolicy(41, wrapper);
    bindPidSignPolicy(42, wrapper);
    const hashD = sha256File(wrapper);
    await waitFor(() => scanner.calls.length === 1);
    scanner.calls[0]!.resolve(scanResult(wrapper, { mode2: ['Synthetic.OldD'], mode3: [] }));
    await waitFor(() => scanner.calls.length === 2);
    expect(statSync(wrapper).size).toBe(9);
    expect(viewForPidSignPolicy(41)?.source).toBe('builtin');
    expect(viewForPidSignPolicy(42)?.source).toBe('builtin');
    const resultE = scanResult(wrapper, { mode2: ['Synthetic.NewE'], mode3: [] });
    scanner.calls[1]!.resolve(resultE);
    await runtime.whenIdle();
    await waitFor(
      () =>
        viewForPidSignPolicy(41)?.source === 'scan' && viewForPidSignPolicy(42)?.source === 'scan',
    );
    const binding41 = runtime.getBinding('pid:41');
    const binding42 = runtime.getBinding('pid:42');
    expect(binding41?.wrapperSha256).toBe(resultE.wrapperSha256);
    expect(binding42?.wrapperSha256).toBe(resultE.wrapperSha256);
    expect(binding41?.wrapperSha256).not.toBe(hashD);
    const fake = fakePacketNative();
    await sendPacket(fake.native, 41, 'Synthetic.OldD', new Uint8Array());
    await sendPacket(fake.native, 41, 'Synthetic.NewE', new Uint8Array());
    expect(fake.calls[0]).toMatchObject({ needSign: false, mode: 3 });
    expect(fake.calls[1]).toMatchObject({ needSign: true, mode: 2 });
  });

  it('被替换的旧任务失败不写新绑定错误、不触发退避，并自动扫描最新版本', async () => {
    const root = makeRoot();
    const wrapper = join(root, 'wrapper.node');
    writeWrapper(wrapper, 'old-task-d');
    const scanner = pausableScanner();
    configureSignPolicyRuntime({
      appDataRoot: root,
      target: TARGET,
      expectedScannerVersion: 'test-1',
      scanSignList: scanner.scan,
      retryBaseMs: 60_000,
    });
    bindPidSignPolicy(81, wrapper);
    await waitFor(() => scanner.calls.length === 1);
    writeWrapper(wrapper, 'new-task-e');
    bindPidSignPolicy(81, wrapper);
    scanner.calls[0]!.reject(new Error('old task failed after replacement'));
    await waitFor(() => scanner.calls.length === 2);
    expect(getSignPolicyRuntime()!.getBinding('pid:81')?.lastError).toBeUndefined();
    expect(getSignPolicyRuntime()!.getBinding('pid:81')?.retryAt).toBeUndefined();
    const resultE = scanResult(wrapper, { mode2: ['Synthetic.AfterOldFailure'], mode3: [] });
    scanner.calls[1]!.resolve(resultE);
    await getSignPolicyRuntime()!.whenIdle();
    await waitFor(() => viewForPidSignPolicy(81)?.source === 'scan');
    expect(getSignPolicyRuntime()!.getBinding('pid:81')?.wrapperSha256).toBe(resultE.wrapperSha256);
    const fake = fakePacketNative();
    await sendPacket(fake.native, 81, 'Synthetic.AfterOldFailure', new Uint8Array());
    expect(fake.calls[0]).toMatchObject({ needSign: true, mode: 2 });
  });

  it('扫描锁等待期间换包：旧任务结果作废并自动追最新版本', async () => {
    const root = makeRoot();
    const wrapper = join(root, 'wrapper.node');
    writeWrapper(wrapper, 'lock-dddd');
    const scanner = pausableScanner();
    configureSignPolicyRuntime({
      appDataRoot: root,
      target: TARGET,
      expectedScannerVersion: 'test-1',
      scanSignList: scanner.scan,
      retryBaseMs: 60_000,
    });
    const runtime = getSignPolicyRuntime()!;
    writeFileSync(
      join(root, 'sign-policy-cache.json.lock'),
      JSON.stringify({
        schemaVersion: 1,
        pid: process.pid,
        startedAt: Date.now(),
        token: 'held-by-fixture',
      }),
    );
    bindPidSignPolicy(51, wrapper);
    await waitFor(() => scanner.calls.length === 1);
    scanner.calls[0]!.resolve(scanResult(wrapper, { mode2: ['Synthetic.DuringLockD'], mode3: [] }));
    await new Promise((resolve) => setTimeout(resolve, 80));
    writeWrapper(wrapper, 'lock-eeee');
    bindPidSignPolicy(51, wrapper);
    rmSync(join(root, 'sign-policy-cache.json.lock'), { force: true });
    await waitFor(() => scanner.calls.length === 2);
    const resultE = scanResult(wrapper, { mode2: ['Synthetic.DuringLockE'], mode3: [] });
    scanner.calls[1]!.resolve(resultE);
    await runtime.whenIdle();
    await waitFor(() => viewForPidSignPolicy(51)?.source === 'scan');
    expect(runtime.getBinding('pid:51')?.wrapperSha256).toBe(resultE.wrapperSha256);
    const fake = fakePacketNative();
    await sendPacket(fake.native, 51, 'Synthetic.DuringLockD', new Uint8Array());
    await sendPacket(fake.native, 51, 'Synthetic.DuringLockE', new Uint8Array());
    expect(fake.calls[0]).toMatchObject({ needSign: false, mode: 3 });
    expect(fake.calls[1]).toMatchObject({ needSign: true, mode: 2 });
  });

  it('版本升级/重启零扫描/版本错配拒绝/旧缓存兼容/同根重配置不误复用', async () => {
    const root = makeRoot();
    const wrapper = join(root, 'wrapper.node');
    writeWrapper(wrapper, 'versioned-wrapper');
    const sha = sha256File(wrapper);
    const scannerV1 = vi.fn(async (path: string, target: string) =>
      scanResult(path, { target, overrides: { scannerVersion: '1' } }),
    );
    configureSignPolicyRuntime({
      appDataRoot: root,
      target: TARGET,
      expectedScannerVersion: '1',
      scanSignList: scannerV1 as unknown as ScanSignListFn,
      retryBaseMs: 60_000,
    });
    bindPidSignPolicy(61, wrapper);
    await getSignPolicyRuntime()!.whenIdle();
    await waitFor(() => viewForPidSignPolicy(61)?.source === 'scan');
    expect(scannerV1).toHaveBeenCalledTimes(1);
    expect(getSignPolicyRuntime()!.getBinding('pid:61')?.scannerVersion).toBe('1');

    // 同一根目录重配置 v2：不得误复用旧 runtime/旧预期版本。
    const scannerV2 = vi.fn(async (path: string, target: string) =>
      scanResult(path, { target, overrides: { scannerVersion: '2' } }),
    );
    configureSignPolicyRuntime({
      appDataRoot: root,
      target: TARGET,
      expectedScannerVersion: '2',
      scanSignList: scannerV2 as unknown as ScanSignListFn,
      retryBaseMs: 60_000,
    });
    const runtimeV2 = getSignPolicyRuntime()!;
    bindPidSignPolicy(62, wrapper);
    await runtimeV2.whenIdle();
    await waitFor(() => viewForPidSignPolicy(62)?.source === 'scan');
    expect(scannerV2).toHaveBeenCalledTimes(1);
    expect(runtimeV2.getBinding('pid:62')?.scannerVersion).toBe('2');
    const cache = JSON.parse(readFileSync(join(root, 'sign-policy-cache.json'), 'utf8')) as {
      entries: Record<string, unknown>;
    };
    const keys = Object.keys(cache.entries);
    expect(keys.some((key) => key.endsWith(':1'))).toBe(true);
    expect(keys.some((key) => key.endsWith(':2'))).toBe(true);
    expect(keys.filter((key) => key.includes(`${TARGET}:${sha}:`))).toHaveLength(2);

    // 重启 v2：零扫描恢复 v2 缓存。
    resetSignPolicyRuntimeForTests();
    const restartScanner = vi.fn(async () => {
      throw new Error('v2 cache should restore without scan');
    });
    configureSignPolicyRuntime({
      appDataRoot: root,
      target: TARGET,
      expectedScannerVersion: '2',
      scanSignList: restartScanner as unknown as ScanSignListFn,
    });
    bindPidSignPolicy(63, wrapper);
    await getSignPolicyRuntime()!.whenIdle();
    await waitFor(() => viewForPidSignPolicy(63)?.source === 'scan');
    expect(restartScanner).not.toHaveBeenCalled();
    expect(getSignPolicyRuntime()!.getBinding('pid:63')?.scannerVersion).toBe('2');
    const status = await describeSignPolicyStatus({ wrapperPath: wrapper, pid: 63 });
    expect(status).toMatchObject({
      source: 'scan',
      scannerVersion: '2',
      expectedScannerVersion: '2',
    });
    const sync = describeSignPolicyCacheSync({ appDataRoot: root, wrapperPath: wrapper });
    expect(sync).toMatchObject({
      scannerVersion: '2',
      expectedScannerVersion: '2',
      source: 'scan',
    });

    // 同一根目录同配置复用旧 runtime。
    const sameRuntime = getSignPolicyRuntime();
    const sameRegistry = getSignPolicyRegistry();
    configureSignPolicyRuntime({
      appDataRoot: root,
      target: TARGET,
      expectedScannerVersion: '2',
      scanSignList: restartScanner as unknown as ScanSignListFn,
    });
    expect(getSignPolicyRuntime()).toBe(sameRuntime);
    expect(getSignPolicyRegistry()).toBe(sameRegistry);
  });

  it('多窗口重复通过 resolveNativeSignScanner 初始化时复用 runtime，不丢失既有会话绑定', async () => {
    const root = makeRoot();
    const wrapper = join(root, 'wrapper.node');
    writeWrapper(wrapper, 'multi-window-wrapper');
    const scanSignList = vi.fn(async (path: string, target: string) =>
      scanResult(path, {
        target: target as SignTarget,
        mode2: [DYNAMIC_CMD],
        overrides: { scannerVersion: '1' },
      }),
    );
    const nt = {
      scanSignList,
      signListScannerVersion: () => '1',
    };

    const firstCapability = resolveNativeSignScanner(nt as never);
    configureSignPolicyRuntime({
      appDataRoot: root,
      target: TARGET,
      ...firstCapability,
    });
    const firstRuntime = getSignPolicyRuntime();
    const firstRegistry = getSignPolicyRegistry();

    bindPidSignPolicy(97547, wrapper);
    await firstRuntime!.whenIdle();
    await waitFor(() => viewForPidSignPolicy(97547)?.source === 'scan');

    // 模拟第二个账号窗口再次调用 initAppContext -> resolveNativeSignScanner（新闭包引用）
    const secondCapability = resolveNativeSignScanner(nt as never);
    expect(secondCapability.scanSignList).not.toBe(firstCapability.scanSignList);
    configureSignPolicyRuntime({
      appDataRoot: root,
      target: TARGET,
      ...secondCapability,
    });

    expect(getSignPolicyRuntime()).toBe(firstRuntime);
    expect(getSignPolicyRegistry()).toBe(firstRegistry);
    expect(viewForPidSignPolicy(97547)?.source).toBe('scan');

    const fake = fakePacketNative();
    await sendPacket(fake.native, 97547, DYNAMIC_CMD, new Uint8Array());
    expect(fake.calls[0]).toMatchObject({ sessionId: 97547, needSign: true, mode: 2 });
    expect(scanSignList).toHaveBeenCalledTimes(1);
  });

  it('版本错配同时校验缓存 provenance/result 与新鲜扫描结果；旧版键按版本兼容读取', async () => {
    const root = makeRoot();
    const wrapper = join(root, 'wrapper.node');
    writeWrapper(wrapper, 'mismatch-wrapper');
    const sha = sha256File(wrapper);
    const wrongResult = scanResult(wrapper, {
      overrides: { scannerVersion: '1' },
      mode2: [DYNAMIC_CMD],
    });
    writeFileSync(
      join(root, 'sign-policy-cache.json'),
      JSON.stringify({
        schemaVersion: 1,
        entries: {
          [`1:${TARGET}:${sha}:2`]: {
            schemaVersion: 1,
            target: TARGET,
            wrapperSha256: sha,
            result: wrongResult,
            provenance: {
              wrapperPath: wrapper,
              target: TARGET,
              wrapperSha256: sha,
              scannerVersion: '2',
              elapsedMs: 1,
              scannedAt: 1,
              stamp: null,
            },
          },
        },
      }),
    );
    const freshWrong = vi.fn(async (path: string, target: string) =>
      scanResult(path, { target, overrides: { scannerVersion: '1' } }),
    );
    configureSignPolicyRuntime({
      appDataRoot: root,
      target: TARGET,
      expectedScannerVersion: '2',
      scanSignList: freshWrong as unknown as ScanSignListFn,
      retryBaseMs: 60_000,
    });
    bindPidSignPolicy(71, wrapper);
    await getSignPolicyRuntime()!.whenIdle();
    expect(freshWrong).toHaveBeenCalledTimes(1);
    expect(viewForPidSignPolicy(71)?.source).toBe('builtin');
    expect(getSignPolicyRuntime()!.getBinding('pid:71')?.wrapperSha256).toBeUndefined();
    expect(getSignPolicyRuntime()!.getBinding('pid:71')?.lastError).toContain('版本不一致');
    expect(getSignPolicyRegistry()!.getSnapshot(TARGET, sha)).toBeUndefined();

    // 旧版缓存键 target:sha 在版本匹配时可以兼容读取。
    const legacyRoot = makeRoot();
    const legacyWrapper = join(legacyRoot, 'wrapper.node');
    writeWrapper(legacyWrapper, 'legacy-wrapper');
    const legacySha = sha256File(legacyWrapper);
    const legacyResult = scanResult(legacyWrapper, {
      overrides: { scannerVersion: '1' },
      mode2: [DYNAMIC_CMD],
    });
    writeFileSync(
      join(legacyRoot, 'sign-policy-cache.json'),
      JSON.stringify({
        schemaVersion: 1,
        entries: {
          [`${TARGET}:${legacySha}`]: {
            schemaVersion: 1,
            target: TARGET,
            wrapperSha256: legacySha,
            result: legacyResult,
            provenance: {
              wrapperPath: legacyWrapper,
              target: TARGET,
              wrapperSha256: legacySha,
              scannerVersion: '1',
              elapsedMs: 1,
              scannedAt: 1,
              stamp: null,
            },
          },
        },
      }),
    );
    const shouldNotScan = vi.fn(async () => {
      throw new Error('legacy v1 cache should hit');
    });
    configureSignPolicyRuntime({
      appDataRoot: legacyRoot,
      target: TARGET,
      expectedScannerVersion: '1',
      scanSignList: shouldNotScan as unknown as ScanSignListFn,
    });
    bindPidSignPolicy(72, legacyWrapper);
    await getSignPolicyRuntime()!.whenIdle();
    await waitFor(() => viewForPidSignPolicy(72)?.source === 'scan');
    expect(shouldNotScan).not.toHaveBeenCalled();

    resetSignPolicyRuntimeForTests();
    const scannerV2 = vi.fn(async (path: string, target: string) =>
      scanResult(path, { target, overrides: { scannerVersion: '2' } }),
    );
    configureSignPolicyRuntime({
      appDataRoot: legacyRoot,
      target: TARGET,
      expectedScannerVersion: '2',
      scanSignList: scannerV2 as unknown as ScanSignListFn,
    });
    bindPidSignPolicy(73, legacyWrapper);
    await getSignPolicyRuntime()!.whenIdle();
    await waitFor(() => viewForPidSignPolicy(73)?.source === 'scan');
    expect(scannerV2).toHaveBeenCalledTimes(1);
    expect(getSignPolicyRuntime()!.getBinding('pid:73')?.scannerVersion).toBe('2');
  });

  it('native 能力解析：缺少版本接口/版本异常时不扫描，不通过真实扫描读版本', async () => {
    const issues: string[] = [];
    expect(resolveNativeSignScanner({} as never, (event) => issues.push(event))).toEqual({});
    expect(issues).toEqual([]);

    const bareScan = vi.fn(async () =>
      scanResult('/tmp/x', { overrides: { scannerVersion: '1' } }),
    );
    expect(
      resolveNativeSignScanner({ scanSignList: bareScan } as never, (event) => issues.push(event)),
    ).toEqual({});
    expect(bareScan).not.toHaveBeenCalled();
    expect(issues).toContain('sign-list-scanner-version-missing');

    const throwing = resolveNativeSignScanner(
      {
        scanSignList: bareScan,
        signListScannerVersion: () => {
          throw new Error('missing symbol');
        },
      } as never,
      (event) => issues.push(event),
    );
    expect(throwing).toEqual({});
    expect(issues).toContain('sign-list-scanner-version-failed');

    const empty = resolveNativeSignScanner({
      scanSignList: bareScan,
      signListScannerVersion: () => '   ',
    } as never);
    expect(empty).toEqual({});

    const valid = resolveNativeSignScanner({
      scanSignList: bareScan,
      signListScannerVersion: () => '7',
    } as never);
    expect(valid.expectedScannerVersion).toBe('7');
    expect(typeof valid.scanSignList).toBe('function');
    expect(bareScan).not.toHaveBeenCalled();
  });
});

describe('D2 换包首包、退避隔离与共享在途任务', () => {
  const OLD_CMD = 'Synthetic.Previous';
  const NEW_CMD = 'Synthetic.D2Next';

  function coreRuntime(
    root: string,
    options: { retryBaseMs?: number; log?: (level: string, event: string) => void } = {},
  ) {
    const policy = new SignPolicyRegistry();
    const runtime = new SignPolicyRuntime({
      cacheDir: root,
      expectedScannerVersion: 'test-1',
      validateAndInstall: (result, expected) =>
        policy.installScanResult(result as never, expected as never),
      onBindingChange: (key, binding) => {
        const id = Number(key);
        if (binding) {
          policy.bindSession(id, {
            target: binding.target as SignTarget,
            ...(binding.wrapperSha256 ? { wrapperSha256: binding.wrapperSha256 } : {}),
          });
        } else policy.unbindSession(id);
      },
      ...(options.retryBaseMs !== undefined ? { retryBaseMs: options.retryBaseMs } : {}),
      ...(options.log ? { log: (_level, event) => options.log!(_level, event) } : {}),
    });
    return { runtime, policy };
  }

  it('bind 同键/新键、prefetch、refreshKey/refreshPath、缺失路径收到通知后同步回落内置并保留旧 view', async () => {
    for (const action of [
      'rebind',
      'newkey',
      'prefetch',
      'refreshKey',
      'refresh',
      'missing',
    ] as const) {
      resetSignPolicyRuntimeForTests();
      const root = makeRoot();
      const wrapper = join(root, 'wrapper.node');
      writeWrapper(wrapper, Buffer.from('AAAA-d2-wrapper'));
      const initialStat = statSync(wrapper);
      let nextImpl: ScanSignListFn = async (path, target) =>
        scanResult(path, { target, mode2: [OLD_CMD], mode3: [] });
      configureSignPolicyRuntime({
        appDataRoot: root,
        target: TARGET,
        expectedScannerVersion: 'test-1',
        scanSignList: (path, target) => nextImpl(path, target),
        retryBaseMs: 60_000,
      });
      bindPidSignPolicy(1, wrapper);
      bindPidSignPolicy(2, wrapper);
      await getSignPolicyRuntime()!.whenIdle();
      await waitFor(
        () =>
          viewForPidSignPolicy(1)?.source === 'scan' && viewForPidSignPolicy(2)?.source === 'scan',
      );
      const frozenView = viewForPidSignPolicy(1)!;
      const paused = pausableScanner();
      nextImpl = paused.scan;

      if (action === 'missing') {
        rmSync(wrapper);
      } else {
        writeWrapper(`${wrapper}.new`, Buffer.from('BBBB-d2-wrapper'));
        utimesSync(`${wrapper}.new`, initialStat.atime, initialStat.mtime);
        renameSync(`${wrapper}.new`, wrapper);
      }
      if (action === 'rebind') bindPidSignPolicy(1, wrapper);
      else if (action === 'newkey') bindPidSignPolicy(3, wrapper);
      else if (action === 'prefetch') prefetchSignPolicy(wrapper);
      else if (action === 'refreshKey') refreshPidSignPolicy(1, null);
      else if (action === 'refresh') void refreshSignPolicyPath(wrapper);
      else bindPidSignPolicy(1, wrapper);

      // 通知返回后不经任何 await：只剩下一个微任务前的同步状态也必须已回落。
      expect(frozenView.resolve(OLD_CMD)).toEqual({ needSign: true, mode: 2 });
      expect(viewForPidSignPolicy(1)?.source).toBe('builtin');
      expect(viewForPidSignPolicy(2)?.source).toBe('builtin');
      if (action === 'newkey') expect(viewForPidSignPolicy(3)?.source).toBe('builtin');
      const fake = fakePacketNative();
      await sendPacket(fake.native, 1, OLD_CMD, new Uint8Array());
      await sendPacket(fake.native, 1, BUILTIN_SINGED, new Uint8Array());
      expect(fake.calls[0]).toMatchObject({ needSign: false, mode: 3 });
      expect(fake.calls[1]).toMatchObject({ needSign: true, mode: 2 });

      if (action === 'missing') {
        await getSignPolicyRuntime()!.whenIdle();
        expect(paused.calls).toHaveLength(0);
        expect(viewForPidSignPolicy(1)?.source).toBe('builtin');
        expect(getSignPolicyRuntime()!.getBinding('pid:1')?.lastError).toContain('不存在或不可读');
        continue;
      }
      await waitFor(() => paused.calls.length === 1);
      paused.calls[0]!.resolve(scanResult(wrapper, { mode2: [NEW_CMD], mode3: [] }));
      await getSignPolicyRuntime()!.whenIdle();
      await waitFor(() => viewForPidSignPolicy(1)?.source === 'scan');
      if (action === 'newkey') {
        expect(viewForPidSignPolicy(3)?.source).toBe('scan');
      }
      fake.calls.length = 0;
      await sendPacket(fake.native, 1, NEW_CMD, new Uint8Array());
      await sendPacket(fake.native, 1, OLD_CMD, new Uint8Array());
      await sendPacket(fake.native, 1, BUILTIN_SINGED, new Uint8Array());
      expect(fake.calls[0]).toMatchObject({ needSign: true, mode: 2 });
      expect(fake.calls[1]).toMatchObject({ needSign: false, mode: 3 });
      expect(fake.calls[2]).toMatchObject({ needSign: false, mode: 3 });
    }
  });

  it('旧文件失败退避不串到换包后的新文件；B 原生 [FILE_CHANGED] 自动追稳定新文件', async () => {
    const root = makeRoot();
    const wrapper = join(root, 'wrapper.node');
    writeWrapper(wrapper, 'AAAA-retry-d2');
    const initialStat = statSync(wrapper);
    let nextImpl: ScanSignListFn = async (path, target) =>
      scanResult(path, { target, mode2: [OLD_CMD], mode3: [] });
    configureSignPolicyRuntime({
      appDataRoot: root,
      target: TARGET,
      expectedScannerVersion: 'test-1',
      scanSignList: (path, target) => nextImpl(path, target),
      retryBaseMs: 60_000,
    });
    bindPidSignPolicy(11, wrapper);
    await getSignPolicyRuntime()!.whenIdle();
    await waitFor(() => viewForPidSignPolicy(11)?.source === 'scan');
    rmSync(join(root, 'sign-policy-cache.json'), { force: true });
    nextImpl = async () => {
      throw new Error('transient same stable file failure');
    };
    await refreshSignPolicyPath(wrapper, { force: true });
    await getSignPolicyRuntime()!.whenIdle();
    expect(getSignPolicyRuntime()!.getBinding('pid:11')?.retryAt).toBeGreaterThan(Date.now());
    expect(getSignPolicyRuntime()!.getBinding('pid:11')?.lastError).toContain('transient');

    const replacement = pausableScanner();
    nextImpl = replacement.scan;
    writeWrapper(`${wrapper}.new`, Buffer.from('BBBB-retry-d2'));
    utimesSync(`${wrapper}.new`, initialStat.atime, initialStat.mtime);
    renameSync(`${wrapper}.new`, wrapper);
    bindPidSignPolicy(11, wrapper);
    expect(viewForPidSignPolicy(11)?.source).toBe('builtin');
    // 不等待旧 60 秒退避，通知后立即进入新文件后台处理。
    await waitFor(() => replacement.calls.length === 1, 1_500);
    const resultB = scanResult(wrapper, { mode2: [NEW_CMD], mode3: [] });
    replacement.calls[0]!.resolve(resultB);
    await getSignPolicyRuntime()!.whenIdle();
    await waitFor(() => viewForPidSignPolicy(11)?.source === 'scan');
    expect(getSignPolicyRuntime()!.getBinding('pid:11')?.lastError).toBeUndefined();
    expect(getSignPolicyRuntime()!.getBinding('pid:11')?.retryAt).toBeUndefined();
    expect(viewForPidSignPolicy(11)?.resolve(NEW_CMD)).toEqual({ needSign: true, mode: 2 });
    expect(viewForPidSignPolicy(11)?.resolve(OLD_CMD)).toEqual({ needSign: false, mode: 3 });

    // B N-API 风格 [FILE_CHANGED] 普通 Error 也按换包处理，自动追到稳定文件。
    resetSignPolicyRuntimeForTests();
    const fileChangeRoot = makeRoot();
    const fileChangeWrapper = join(fileChangeRoot, 'wrapper.node');
    writeWrapper(fileChangeWrapper, 'AAAA-native-change');
    let attempts = 0;
    const nativeStyleScanner: ScanSignListFn = async (path, target) => {
      attempts += 1;
      if (attempts === 1) {
        writeWrapper(fileChangeWrapper, 'BBBB-native-change');
        throw new Error('[FILE_CHANGED] 扫描过程中文件元数据或身份发生变化');
      }
      return scanResult(path, { target, mode2: [NEW_CMD], mode3: [] });
    };
    configureSignPolicyRuntime({
      appDataRoot: fileChangeRoot,
      target: TARGET,
      expectedScannerVersion: 'test-1',
      scanSignList: nativeStyleScanner,
      retryBaseMs: 60_000,
    });
    bindPidSignPolicy(12, fileChangeWrapper);
    await getSignPolicyRuntime()!.whenIdle();
    await waitFor(() => viewForPidSignPolicy(12)?.source === 'scan');
    expect(attempts).toBe(2);
    expect(getSignPolicyRuntime()!.getBinding('pid:12')?.lastError).toBeUndefined();
    expect(getSignPolicyRuntime()!.getBinding('pid:12')?.retryAt).toBeUndefined();
    expect(viewForPidSignPolicy(12)?.resolve(NEW_CMD)).toEqual({ needSign: true, mode: 2 });

    // 持续变化（含普通 Error 但文件指纹已变）：递增有界延迟，不忙循环，稳定后自动落地。
    resetSignPolicyRuntimeForTests();
    const burstRoot = makeRoot();
    const burstWrapper = join(burstRoot, 'wrapper.node');
    writeWrapper(burstWrapper, 'burst-start');
    const callTimes: number[] = [];
    let burstCalls = 0;
    const changingScanner: ScanSignListFn = async (path, target) => {
      callTimes.push(Date.now());
      burstCalls += 1;
      if (burstCalls <= 4) {
        writeWrapper(path, `burst-change-${burstCalls}`);
        throw new Error('wrapper metadata changed during scan');
      }
      return scanResult(path, { target, mode2: [NEW_CMD], mode3: [] });
    };
    configureSignPolicyRuntime({
      appDataRoot: burstRoot,
      target: TARGET,
      expectedScannerVersion: 'test-1',
      scanSignList: changingScanner,
      retryBaseMs: 60_000,
    });
    bindPidSignPolicy(13, burstWrapper);
    await getSignPolicyRuntime()!.whenIdle();
    await waitFor(() => viewForPidSignPolicy(13)?.source === 'scan');
    expect(burstCalls).toBe(5);
    // 连续变化延迟序列 0/10/20/40ms，至少能观察到后段退让。
    expect(callTimes[4]! - callTimes[0]!).toBeGreaterThanOrEqual(60);
    expect(getSignPolicyRuntime()!.getBinding('pid:13')?.lastError).toBeUndefined();
    expect(viewForPidSignPolicy(13)?.resolve(NEW_CMD)).toEqual({ needSign: true, mode: 2 });
  });

  it('同文件在途任务共享：100 绑定/预取绑定只哈希一次只扫一次；追加消费者失败进入退避', async () => {
    const target: SignTarget = 'win32-x64';
    const wrapperContent = 'shared-inflight-wrapper';

    // 可写目录：100 个绑定共享同一在途结果。
    {
      const root = makeRoot();
      const wrapper = join(root, 'wrapper.node');
      writeWrapper(wrapper, wrapperContent);
      const paused = pausableScanner();
      let digestEvents = 0;
      const { runtime, policy } = coreRuntime(root, {
        retryBaseMs: 60_000,
        log: (_level, event) => {
          if (event === 'sign-policy-observed-digest') digestEvents += 1;
        },
      });
      try {
        for (let i = 1; i <= 100; i += 1) {
          runtime.bind(String(i), { target, wrapperPath: wrapper, scanner: paused.scan });
        }
        await waitFor(() => paused.calls.length === 1);
        expect(digestEvents).toBe(1);
        paused.calls[0]!.resolve(scanResult(wrapper, { target, mode2: [DYNAMIC_CMD], mode3: [] }));
        await runtime.whenIdle();
        expect(paused.spy).toHaveBeenCalledTimes(1);
        expect(digestEvents).toBe(1);
        for (let i = 1; i <= 100; i += 1) {
          expect(policy.viewForSession(i).source).toBe('scan');
        }
      } finally {
        runtime.dispose();
      }
    }

    // 只读缓存目录（真实落盘/锁不可用）：仍共享内存结果，只扫一次。
    {
      const root = makeRoot();
      const wrapper = join(root, 'wrapper.node');
      writeWrapper(wrapper, wrapperContent);
      const paused = pausableScanner();
      let digestEvents = 0;
      const { runtime, policy } = coreRuntime(root, {
        retryBaseMs: 60_000,
        log: (_level, event) => {
          if (event === 'sign-policy-observed-digest') digestEvents += 1;
        },
      });
      chmodSync(root, 0o500);
      try {
        for (let i = 1; i <= 100; i += 1) {
          runtime.bind(String(i), { target, wrapperPath: wrapper, scanner: paused.scan });
        }
        await waitFor(() => paused.calls.length === 1);
        paused.calls[0]!.resolve(scanResult(wrapper, { target, mode2: [DYNAMIC_CMD], mode3: [] }));
        await runtime.whenIdle();
        expect(paused.spy).toHaveBeenCalledTimes(1);
        expect(digestEvents).toBe(1);
        for (let i = 1; i <= 100; i += 1) {
          expect(policy.viewForSession(i).source).toBe('scan');
        }
      } finally {
        chmodSync(root, 0o700);
        runtime.dispose();
      }
    }

    // 模拟缓存写入失败：仍共享内存结果，只扫一次。
    {
      const root = makeRoot();
      const wrapper = join(root, 'wrapper.node');
      writeWrapper(wrapper, wrapperContent);
      const paused = pausableScanner();
      let digestEvents = 0;
      const { runtime, policy } = coreRuntime(root, {
        retryBaseMs: 60_000,
        log: (_level, event) => {
          if (event === 'sign-policy-observed-digest') digestEvents += 1;
        },
      });
      (runtime as unknown as { persistCache: () => Promise<void> }).persistCache = async () => {
        throw new Error('synthetic cache write failure');
      };
      try {
        for (let i = 1; i <= 100; i += 1) {
          runtime.bind(String(i), { target, wrapperPath: wrapper, scanner: paused.scan });
        }
        await waitFor(() => paused.calls.length === 1);
        paused.calls[0]!.resolve(scanResult(wrapper, { target, mode2: [DYNAMIC_CMD], mode3: [] }));
        await runtime.whenIdle();
        expect(paused.spy).toHaveBeenCalledTimes(1);
        expect(digestEvents).toBe(1);
        for (let i = 1; i <= 100; i += 1) {
          expect(policy.viewForSession(i).source).toBe('scan');
        }
      } finally {
        runtime.dispose();
      }
    }

    // prefetch 后立即 bind 共享在途任务。
    {
      const root = makeRoot();
      const wrapper = join(root, 'wrapper.node');
      writeWrapper(wrapper, wrapperContent);
      const paused = pausableScanner();
      let digestEvents = 0;
      const { runtime, policy } = coreRuntime(root, {
        retryBaseMs: 60_000,
        log: (_level, event) => {
          if (event === 'sign-policy-observed-digest') digestEvents += 1;
        },
      });
      try {
        runtime.prefetch(wrapper, target, paused.scan);
        runtime.bind('1', { target, wrapperPath: wrapper, scanner: paused.scan });
        await waitFor(() => paused.calls.length === 1);
        paused.calls[0]!.resolve(scanResult(wrapper, { target, mode2: [DYNAMIC_CMD], mode3: [] }));
        await runtime.whenIdle();
        expect(paused.spy).toHaveBeenCalledTimes(1);
        expect(digestEvents).toBe(1);
        expect(policy.viewForSession(1).source).toBe('scan');
      } finally {
        runtime.dispose();
      }
    }

    // 连续追加消费者时同一稳定文件失败只进入一次退避，后续绑定不强制重跑。
    {
      const root = makeRoot();
      const wrapper = join(root, 'wrapper.node');
      writeWrapper(wrapper, wrapperContent);
      const paused = pausableScanner();
      let digestEvents = 0;
      const { runtime, policy } = coreRuntime(root, {
        retryBaseMs: 60_000,
        log: (_level, event) => {
          if (event === 'sign-policy-observed-digest') digestEvents += 1;
        },
      });
      try {
        runtime.bind('1', { target, wrapperPath: wrapper, scanner: paused.scan });
        await waitFor(() => paused.calls.length === 1);
        for (let i = 2; i <= 20; i += 1) {
          runtime.bind(String(i), { target, wrapperPath: wrapper, scanner: paused.scan });
        }
        expect(paused.calls).toHaveLength(1);
        expect(digestEvents).toBe(1);
        paused.calls[0]!.reject(new Error('stable target failure'));
        await runtime.whenIdle();
        expect(paused.calls).toHaveLength(1);
        expect(digestEvents).toBe(1);
        const retryAt = runtime.getBinding('1')?.retryAt;
        expect(retryAt).toBeGreaterThan(Date.now());
        expect(policy.viewForSession(1).source).toBe('builtin');
        for (let i = 21; i <= 30; i += 1) {
          runtime.bind(String(i), { target, wrapperPath: wrapper, scanner: paused.scan });
        }
        await runtime.whenIdle();
        expect(paused.calls).toHaveLength(1);
        expect(digestEvents).toBe(1);
        expect(runtime.getBinding('1')?.retryAt).toBe(retryAt);
      } finally {
        runtime.dispose();
      }
    }
  });
});
