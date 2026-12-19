// @vitest-environment node
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const f = vi.hoisted(() => ({
  helper: vi.fn(),
  openLongTerm: vi.fn(),
  password: vi.fn(),
  spawn: vi.fn(),
  readScope: vi.fn(),
  writeScope: vi.fn(),
  invisible: vi.fn(),
}));

vi.mock('@weq/native', () => ({
  linuxSudoErrorHint: (detail: string) => detail,
  readSipEnabled: () => false,
  readYamaPtraceScope: f.readScope,
  resolveNtHelperPath: () => '/synthetic/nt_helper.node',
  resolveSudoPath: () => '/usr/bin/sudo',
  writeYamaPtraceScope: f.writeScope,
}));
vi.mock('@weq/service', () => ({
  getLogger: () => ({ child: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn() }) }),
  runOwnedChild: vi.fn(),
}));
vi.mock('../src/main/attach_elevation', () => ({
  installInvisibleToRoot: f.invisible,
  SIP_ENABLED_MESSAGE: '创建并启动副本，无需关闭 SIP',
}));
vi.mock('../src/main/sudo_prompt', () => ({ requestSudoPassword: f.password }));
vi.mock('../src/main/authorization/client', () => ({
  tryLongTermKeyScan: f.helper,
  openLongTermAuthorization: f.openLongTerm,
}));
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  spawn: f.spawn,
}));

function fakeChild() {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    stderr: EventEmitter;
    stdin: EventEmitter & { write: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> };
    kill: ReturnType<typeof vi.fn>;
  };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = Object.assign(new EventEmitter(), { write: vi.fn(), end: vi.fn() });
  child.kill = vi.fn();
  return child;
}

const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');

beforeEach(() => {
  f.helper.mockReset().mockResolvedValue(null);
  f.openLongTerm.mockReset().mockRejectedValue(new Error('unavailable'));
  f.password.mockReset().mockResolvedValue('synthetic-password');
  f.spawn.mockReset();
  f.readScope.mockReset().mockReturnValue('1');
  f.writeScope.mockReset().mockResolvedValue(undefined);
  f.invisible.mockReset().mockReturnValue(false);
  Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
  vi.spyOn(process, 'geteuid').mockReturnValue(1000);
});

afterEach(() => {
  vi.restoreAllMocks();
  if (platformDescriptor) Object.defineProperty(process, 'platform', platformDescriptor);
});

describe('scanKeyElevated 协作取消', () => {
  it('已取消的信号直接返回，不弹密码框也不启动提权', async () => {
    const { scanKeyElevated } = await import('../src/main/key_scan_elevation');
    const controller = new AbortController();
    controller.abort();
    await expect(
      scanKeyElevated({
        dbPath: '/synthetic/nt_msg.db',
        pid: 42,
        runInProcess: vi.fn(),
        signal: controller.signal,
      }),
    ).resolves.toMatchObject({ success: false });
    expect(f.password).not.toHaveBeenCalled();
    expect(f.spawn).not.toHaveBeenCalled();
  });

  it('等待密码框时取消会把 signal 交给密码框，并不启动 worker', async () => {
    const { scanKeyElevated } = await import('../src/main/key_scan_elevation');
    f.spawn.mockImplementation((_command: string, args: string[]) => {
      const child = fakeChild();
      if (args.includes('-n')) queueMicrotask(() => child.emit('close', 1));
      return child;
    });
    let promptSignal: AbortSignal | undefined;
    f.password.mockImplementation((_title: string, _message: string, signal: AbortSignal) => {
      promptSignal = signal;
      return new Promise((resolve) => {
        signal.addEventListener('abort', () => resolve(null), { once: true });
      });
    });
    const controller = new AbortController();
    const pending = scanKeyElevated({
      dbPath: '/synthetic/nt_msg.db',
      pid: 42,
      runInProcess: vi.fn(),
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(promptSignal).toBeDefined());
    controller.abort();
    await expect(pending).resolves.toMatchObject({ success: false });
    expect(f.spawn).toHaveBeenCalledTimes(1);
    expect(f.spawn.mock.calls[0]?.[1]).toEqual(['-n', 'true']);
  });

  it('取消正在运行的提权 worker 时终止子进程并返回取消结果', async () => {
    const { scanKeyElevated } = await import('../src/main/key_scan_elevation');
    const worker = fakeChild();
    f.spawn.mockImplementation((_command: string, args: string[]) => {
      if (args.includes('-n')) {
        const probe = fakeChild();
        queueMicrotask(() => probe.emit('close', 0));
        return probe;
      }
      return worker;
    });
    const controller = new AbortController();
    const pending = scanKeyElevated({
      dbPath: '/synthetic/nt_msg.db',
      pid: 42,
      runInProcess: vi.fn(),
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(f.spawn).toHaveBeenCalledTimes(2));
    controller.abort();
    await expect(pending).resolves.toMatchObject({ success: false });
    expect(worker.kill).toHaveBeenCalledWith('SIGTERM');
    worker.emit('close', null);
  });

  it('FUSE 宿主取消后先恢复 ptrace_scope 再返回，且忽略迟到原生结果', async () => {
    const { scanKeyElevated } = await import('../src/main/key_scan_elevation');
    f.invisible.mockReturnValue(true);
    f.spawn.mockImplementation((_command: string, args: string[]) => {
      const probe = fakeChild();
      if (args.includes('-n')) queueMicrotask(() => probe.emit('close', 0));
      return probe;
    });
    const inProcess = Promise.withResolvers<{ success: boolean; key: string }>();
    const controller = new AbortController();
    const events: string[] = [];
    f.writeScope.mockImplementation(async (value: string) => {
      events.push(`write:${value}`);
    });
    const pending = scanKeyElevated({
      dbPath: '/synthetic/nt_msg.db',
      pid: 42,
      runInProcess: () => inProcess.promise,
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(f.writeScope).toHaveBeenCalledWith('0', expect.any(String)));
    controller.abort();
    await expect(pending).resolves.toMatchObject({ success: false });
    expect(events).toEqual(['write:0', 'write:1']);
    inProcess.resolve({ success: true, key: 'synthetic-late' });
    await Promise.resolve();
  });
});
