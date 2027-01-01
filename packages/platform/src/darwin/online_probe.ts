import { spawn, type ChildProcess } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';

const TIMEOUT_MS = 5000;
const MAX_OUTPUT = 2 * 1024 * 1024;
const MAX_ACTIVE_PROBES = 8;

/** 同一账号的 `nt_msg.db` 同时被多个 QQ 进程打开（例如官网版与 App Store 版双开同一账号）。 */
export class QqMultiInstanceConflictError extends Error {
  readonly code = 'QQ_MULTI_INSTANCE_CONFLICT';
  readonly pids: number[];

  constructor(pids: readonly number[]) {
    super(
      `检测到多个 QQ 实例同时打开当前账号的数据（PID: ${pids.join(', ')}），请关闭多余的 QQ 实例后重试。`,
    );
    this.name = 'QqMultiInstanceConflictError';
    this.pids = [...pids];
  }
}

/** 提取持有目标账号数据库文件的全部 QQ 主进程 PID（升序去重）。 */
export function parseQqDbHolderPids(output: string, dbPath: string): number[] {
  let pid: number | null = null;
  let name = '';
  const holders = new Set<number>();
  for (const raw of output.split('\0')) {
    const field = raw.startsWith('\n') ? raw.slice(1) : raw;
    if (field.startsWith('p')) {
      const value = field.slice(1);
      pid = /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : null;
      name = '';
    } else if (field.startsWith('c')) name = field.slice(1);
    else if (
      field.startsWith('n') &&
      field.slice(1) === dbPath &&
      pid &&
      name.toLowerCase() === 'qq'
    )
      holders.add(pid);
  }
  return [...holders].sort((a, b) => a - b);
}

/** lsof 的 NUL 字段格式；只有进程名与账号数据库路径同时匹配且唯一才确认在线。 */
export function parseQqDbHolders(output: string, dbPath: string): number | null {
  const holders = parseQqDbHolderPids(output, dbPath);
  return holders.length === 1 ? holders[0]! : null;
}

type Spawn = (command: string, args: string[]) => ChildProcess;

/** 按账号合并探测，超时子进程真正退出前仍占用名额，避免堆积。失败抛错而非冒充离线。 */
export function createQqOnlineProbe(
  launch: Spawn = (command, args) => spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] }),
  canonical: (path: string) => string = realpathSync,
  timeoutMs = TIMEOUT_MS,
) {
  const active = new Map<string, { promise: Promise<number | null>; settled: boolean }>();
  return (dbPath: string): Promise<number | null> => {
    let target: string;
    try {
      target = canonical(dbPath);
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
        return Promise.resolve(null);
      return Promise.reject(new Error('QQ 在线探测无法解析数据库路径。'));
    }
    const existing = active.get(target);
    if (existing)
      return existing.settled
        ? Promise.reject(new Error('QQ 在线探测子进程尚未退出。'))
        : existing.promise;
    if (active.size >= MAX_ACTIVE_PROBES)
      return Promise.reject(new Error('QQ 在线探测繁忙，稍后重试。'));
    let finish: (pid: number | null) => void;
    let reject: (error: Error) => void;
    const promise = new Promise<number | null>((resolve, fail) => {
      finish = resolve;
      reject = fail;
    });
    const job = { promise, settled: false };
    active.set(target, job);
    let child: ChildProcess | null = null;
    let stage = 'pgrep';
    let settled = false;
    const settle = (pid: number | null) => {
      if (!settled) {
        settled = true;
        job.settled = true;
        finish(pid);
      }
    };
    const fail = (message: string, code?: string) => {
      if (!settled) {
        settled = true;
        job.settled = true;
        reject(Object.assign(new Error(message), code ? { code } : {}));
      }
    };
    const clear = () => {
      if (active.get(target) === job) active.delete(target);
    };
    const timer = setTimeout(() => {
      fail(
        `QQ 在线探测超时（${stage}，限时 ${timeoutMs}ms），尚未确认是否离线。`,
        'QQ_ONLINE_PROBE_TIMEOUT',
      );
      child?.kill('SIGKILL');
    }, timeoutMs);
    timer.unref();
    const run = (command: string, args: string[], done: (output: string) => void) => {
      stage = command.slice(command.lastIndexOf('/') + 1);
      let process: ChildProcess;
      try {
        process = launch(command, args);
        child = process;
      } catch {
        clearTimeout(timer);
        fail('QQ 在线探测启动失败。');
        clear();
        return;
      }
      let output = '',
        bytes = 0,
        failed = false,
        hasStderr = false;
      const decoder = new StringDecoder('utf8');
      process.stdout?.on('data', (data: Buffer) => {
        bytes += data.length;
        if (bytes > MAX_OUTPUT) {
          failed = true;
          fail('QQ 在线探测输出超出限制。');
          process.kill('SIGKILL');
          return;
        }
        output += decoder.write(data);
      });
      process.stderr?.on('data', (data: Buffer) => {
        if (data.length) hasStderr = true;
      });
      process.once('error', () => {
        failed = true;
        fail('QQ 在线探测子进程运行失败。');
      });
      process.once('close', (code) => {
        output += decoder.end();
        child = null;
        if (settled || failed) {
          clearTimeout(timer);
          clear();
          return;
        }
        if (code !== 0) {
          // pgrep/lsof 查无匹配均返回 1；只有无输出、无诊断时才视为确定未发现。
          // lsof 在多 PID 之一刚退出时会带有效输出且无 stderr 返回 1，继续按实测输出解析。
          if (code === 1 && !hasStderr) {
            if (!output) {
              clearTimeout(timer);
              settle(null);
              clear();
              return;
            }
            if (stage === 'lsof') {
              done(output);
              return;
            }
          }
          clearTimeout(timer);
          fail(`QQ 在线探测失败（${stage}，退出码 ${code}），尚未确认是否离线。`);
          clear();
          return;
        }
        done(output);
      });
    };
    run('/usr/bin/pgrep', ['-x', 'QQ'], (output) => {
      const pids = [
        ...new Set(
          output
            .trim()
            .split(/\s+/)
            .filter((pid) => /^[1-9]\d*$/.test(pid)),
        ),
      ];
      if (!pids.length || pids.length > 64) {
        clearTimeout(timer);
        fail('QQ 在线探测进程列表异常。');
        clear();
        return;
      }
      // -b/-w 跳过挂载表 stat/readlink 及每挂载一次的 fork 子进程（Electron 默认将
      // RLIMIT_NOFILE 抬到 1,048,575，高负载下多次 fork 极易超时），也避免被异常挂载阻塞；
      // 仅列出数值 fd，由 parseQqDbHolderPids 按规范路径精确匹配。
      run(
        '/usr/sbin/lsof',
        ['-b', '-w', '-nP', '-a', '-p', pids.join(','), '-d', '^txt,^cwd,^rtd', '-F0pcn'],
        (output) => {
          clearTimeout(timer);
          const holders = parseQqDbHolderPids(output, target);
          if (holders.length > 1) {
            if (!settled) {
              settled = true;
              job.settled = true;
              reject(new QqMultiInstanceConflictError(holders));
            }
          } else {
            settle(holders.length === 1 ? holders[0]! : null);
          }
          clear();
        },
      );
    });
    return promise;
  };
}
