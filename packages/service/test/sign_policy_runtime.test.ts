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
  describeSignPolicyStatus,
  getSignPolicyRegistry,
  getSignPolicyRuntime,
  resetSignPolicyRuntimeForTests,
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
