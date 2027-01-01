// @vitest-environment node
/**
 * WeqBot daemon 的进程管理。
 *
 * 用**真的**控制通道 socket（假 daemon 在 `test/fixtures/fake-weqbot-daemon.mjs`），
 * 而不是 mock 掉 `connectControlSocket` —— 管理器最容易出错的地方恰恰是 socket 的
 * 时序：先试连、清理残留、spawn 后轮询。mock 掉传输层就把这些全绕过去了。
 *
 * 盯四件事：
 *   1. 账号打开 → spawn 进程、能 ping 通、能收发 `onebot.get` / `onebot.set`；
 *   2. 同 uin 再次 `ensure` 复用，不重复 spawn；
 *   3. `shutdown` 让 daemon 退出并释放 socket；
 *   4. `disconnectAll` 仅断开控制连接，daemon 继续活着、下一个 runtime 能直接接管；
 *   5. `shutdownAttached`（WeQ 退出）停止有头模式和空闲 daemon，保留独立上线（mode 2）daemon。
 */

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, readFileSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { connectControlSocket, listenControlSocket } from '@weqbot/control';
import { BotRuntime } from '../src/main/bot_runtime/manager';

const here = dirname(fileURLToPath(import.meta.url));
const FAKE_DAEMON = join(here, 'fixtures', 'fake-weqbot-daemon.mjs');

let dir: string;

function makeRuntime(): BotRuntime {
  return new BotRuntime({
    resolvePaths: ({ uin }) => ({
      node: process.execPath,
      // 假 daemon 直接 import `@weqbot/control`，而那个包导出的是 TS 源码
      // （workspace 包没有构建步骤），所以要走 tsx。
      nodeArgs: ['--import', 'tsx'],
      entry: FAKE_DAEMON,
      // 假 daemon 不加载 native，给个占位值即可。
      nativeDir: dir,
      socketPath: socketOf(uin),
    }),
    connectTimeoutMs: 15_000,
  });
}

function socketOf(uin: string): string {
  return process.platform === 'win32'
    ? `\\\\.\\pipe\\${basename(dir)}-${uin}`
    : join(dir, `control-${uin}.sock`);
}

let runtime: BotRuntime;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'weq-bot-runtime-'));
  runtime = makeRuntime();
});

afterEach(async () => {
  if (process.platform === 'win32' || existsSync(socketOf('10002'))) {
    const peer = await connectControlSocket({
      path: socketOf('10002'),
      connectTimeoutMs: 250,
    }).catch(() => null);
    if (peer) {
      await peer.request('shutdown', {}, { timeoutMs: 3_000 }).catch(() => {});
      peer.close();
    }
  }
  runtime.disconnectAll();
  if (process.platform !== 'win32')
    await waitFor(() => !existsSync(socketOf('10002')), 3_000).catch(() => {});
  await rm(dir, { recursive: true, force: true });
});

it('账号打开时拉起 daemon，并能收发 onebot 配置', async () => {
  expect(await runtime.inspectOneBot('10002')).toEqual({ state: 'stopped' });
  if (process.platform !== 'win32') expect(existsSync(socketOf('10002'))).toBe(false);
  const before = await runtime.getOneBot('10002');
  expect(before.configured).toBe(false);
  if (process.platform !== 'win32') expect(existsSync(socketOf('10002'))).toBe(true);

  const saved = await runtime.setOneBot('10002', {
    networks: {
      wsServers: [{ name: 'client', port: 16700, messageFormat: 'array', reportSelfMessage: true }],
      wsClients: [],
      httpServers: [],
      httpClients: [],
    },
  });
  expect(saved.configured).toBe(true);
  expect(saved.config?.networks.wsServers[0]?.port).toBe(16700);

  const readBack = await runtime.getOneBot('10002');
  expect(readBack.config?.networks.wsServers[0]?.name).toBe('client');
  expect(await runtime.inspectOneBot('10002')).toEqual({ state: 'connected', listeners: [] });
});

it('同 uin 并发及后续 ensure 复用同一个 daemon', async () => {
  const [first, second] = await Promise.all([runtime.ensure('10002'), runtime.ensure('10002')]);
  expect(second).toBe(first);
  expect(await runtime.ensure('10002')).toBe(first);
  expect(runtime.size).toBe(1);
});

it('能力查询将 OneBot 尚未就绪视为预期失败，保留其他控制错误', async () => {
  const list = (offset = 0) =>
    runtime.oneBotCapability('10002', 'onebot.mcpList', {
      allowWrites: false,
      offset,
      limit: 15,
    });
  await expect(list()).rejects.toMatchObject({ diagnostic: 'expected' });
  expect(runtime.size).toBe(0);

  await runtime.ensure('10002');
  try {
    await expect(list()).rejects.toMatchObject({
      diagnostic: 'expected',
      cause: { code: 'UNKNOWN' },
    });
    await expect(list(-1)).rejects.toMatchObject({ name: 'ControlRemoteError', code: 'UNKNOWN' });
  } finally {
    await runtime.shutdown('10002');
  }
});

it('shutdown 让 daemon 退出并释放 socket', async () => {
  const path = socketOf('10002');
  await runtime.getOneBot('10002');
  if (process.platform !== 'win32') expect(existsSync(path)).toBe(true);

  await runtime.shutdown('10002', 'test');
  expect(runtime.size).toBe(0);
  if (process.platform !== 'win32') expect(existsSync(path)).toBe(false);
});

it('disconnectAll（WeQ 退出）不杀 daemon：socket 仍在，可被重新接管', async () => {
  const path = socketOf('10002');
  await runtime.getOneBot('10002');
  if (process.platform !== 'win32') expect(existsSync(path)).toBe(true);

  runtime.disconnectAll();
  expect(runtime.size).toBe(0);

  // socket 还在 —— daemon 还活着。
  await new Promise((resolve) => setTimeout(resolve, 300));
  if (process.platform !== 'win32') expect(existsSync(path)).toBe(true);

  // 模拟 WeQ 重启：新的 runtime 直接接管，不重新 spawn（入口故意指向不存在的文件，
  // 一旦真的 spawn 就会立刻失败）。
  const next = new BotRuntime({
    resolvePaths: ({ uin }) => ({
      node: process.execPath,
      nodeArgs: ['--import', 'tsx'],
      entry: join(dir, 'never-spawned.mjs'),
      nativeDir: dir,
      socketPath: socketOf(uin),
    }),
    connectTimeoutMs: 5_000,
  });
  expect(await next.inspectOneBot('10002')).toEqual({ state: 'stopped' });
  expect(next.size).toBe(0);
  const state = await next.getOneBot('10002');
  expect(state.configured).toBe(false);
  // 接管之后再用 shutdown 收掉这个 daemon，别留给下一个测试。
  await next.shutdown('10002', 'cleanup');
});

it('宿主实际退出后 daemon 继续运行，断开日志不触发 EPIPE，重启可接管同一配置', async () => {
  const manager = new URL('../src/main/bot_runtime/manager.ts', import.meta.url).href;
  const service = new URL('../../../packages/service/src/index.ts', import.meta.url).href;
  // 宿主和 daemon 分别启动 Node/tsx；CI 还要与同片测试争用 worker。
  const host = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      `import { BotRuntime } from ${JSON.stringify(manager)};
       import { initLogger } from ${JSON.stringify(service)};
       initLogger(${JSON.stringify(dir)});
       const runtime = new BotRuntime({ resolvePaths: ({ uin }) => ({
         node: process.execPath, nodeArgs: ['--import', 'tsx'], entry: ${JSON.stringify(FAKE_DAEMON)},
         nativeDir: ${JSON.stringify(dir)}, socketPath: ${JSON.stringify(socketOf('10002'))},
       }), connectTimeoutMs: 10_000 });
       await runtime.setOneBot('10002', { networks: { wsServers: [], wsClients: [], httpServers: [], httpClients: [] } });
       process.stdout.write('ready');
       process.exit(0);`,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let output = '';
  host.stdout?.on('data', (chunk) => {
    output += chunk.toString();
  });
  host.stderr?.on('data', (chunk) => {
    output += chunk.toString();
  });
  try {
    const [code] = await once(host, 'close');
    expect(code, output).toBe(0);
    expect(output).toContain('ready');
    expect(await readdir(join(dir, 'logs'))).toContain('weqbot-daemon.log');
    const logPath = join(dir, 'logs', 'weqbot-daemon.log');
    await waitFor(() => {
      try {
        return readFileSync(logPath, 'utf8').includes('client disconnected');
      } catch {
        return false;
      }
    });
    const next = makeRuntime();
    expect(await next.getOneBot('10002')).toEqual({
      configured: true,
      config: { networks: { wsServers: [], wsClients: [], httpServers: [], httpClients: [] } },
      listeners: [],
    });
    if (process.platform !== 'win32') expect(existsSync(socketOf('10002'))).toBe(true);
    await next.shutdown('10002', 'test');
  } finally {
    if (host.exitCode === null && host.signalCode === null) host.kill();
  }
}, 20_000);

it('真正残留的 Unix socket 可以恢复，普通文件不会被清掉', async () => {
  if (process.platform === 'win32') return;
  const path = socketOf('10002');
  await writeFile(path, 'not a socket');
  await expect(runtime.ensure('10002')).rejects.toThrow(/不是 socket/);
  expect(await readFile(path, 'utf8')).toBe('not a socket');
  await rm(path);
  const { spawnSync } = await import('node:child_process');
  const stale = spawnSync(process.execPath, [
    '-e',
    `const net=require('node:net'); const s=net.createServer(); s.listen(process.argv[1],()=>process.kill(process.pid, 'SIGKILL'));`,
    path,
  ]);
  expect(stale.signal, stale.stderr.toString()).toBe('SIGKILL');
  expect(existsSync(path)).toBe(true);
  await runtime.getOneBot('10002');
  await runtime.shutdown('10002', 'test');
});

it('活着但 ping 超时的控制通道不会被删掉，失败的探测连接会关闭', async () => {
  const path = socketOf('10002');
  let closed = false;
  const server = await listenControlSocket({
    path,
    onPeer(peer) {
      peer.onClose(() => {
        closed = true;
      });
    },
  });
  try {
    await expect(runtime.ensure('10002')).rejects.toThrow(/控制通道请求超时/);
    await waitFor(() => closed, 1_000);
    if (process.platform !== 'win32') expect(existsSync(path)).toBe(true);
  } finally {
    await server.close();
  }
});

it('attach 成功后同一进程再 attach 返回错误', async () => {
  const params = {
    pid: 1234,
    uid: 'uid-1',
    guid: 'guid-1',
    a2: 'aa',
    d2: 'bb',
    d2Key: 'cc',
    subAppId: 537403759,
  };
  const first = await runtime.attach('10002', params);
  expect(first.state).toBe('online');
  await expect(runtime.attach('10002', params)).rejects.toThrow(/ALREADY_ONLINE/);
});

it('buildId 一致时复用 daemon，native 变更后自动重启旧 daemon', async () => {
  const nativeFile = join(dir, 'nt_helper.node');
  await writeFile(nativeFile, 'native-v1');
  const firstPeer = await runtime.ensure('10002');
  const firstPing = await firstPeer.peer.request('ping', {});
  expect(firstPing.buildId).toMatch(/^[a-f0-9]{64}$/);
  await runtime.attach('10002', {
    pid: 1234,
    uid: 'uid-1',
    guid: 'guid-1',
    a2: 'aa',
    d2: 'bb',
    d2Key: 'cc',
    subAppId: 537403759,
  });
  runtime.disconnectAll();

  const same = makeRuntime();
  const samePeer = await same.ensure('10002');
  expect((await samePeer.peer.request('ping', {})).pid).toBe(firstPing.pid);
  same.disconnectAll();

  await writeFile(nativeFile, 'native-v2');
  const next = makeRuntime();
  const replaced = await next.ensure('10002');
  const replacedPing = await replaced.peer.request('ping', {});
  expect(replacedPing.pid).not.toBe(firstPing.pid);
  expect(replacedPing.buildId).not.toBe(firstPing.buildId);
  await next.shutdown('10002', 'test');
});

it('shutdownAttached 停止有头模式和空闲 daemon 并释放 socket', async () => {
  const path = socketOf('10002');
  await runtime.getOneBot('10002');
  await runtime.shutdownAttached('app-quit');
  expect(runtime.size).toBe(0);
  if (process.platform !== 'win32') expect(existsSync(path)).toBe(false);

  await runtime.attach('10002', {
    pid: 1234,
    uid: 'uid-1',
    guid: 'guid-1',
    a2: 'aa',
    d2: 'bb',
    d2Key: 'cc',
    subAppId: 537403759,
  });
  if (process.platform !== 'win32') expect(existsSync(path)).toBe(true);
  await runtime.shutdownAttached('app-quit');
  expect(runtime.size).toBe(0);
  if (process.platform !== 'win32') expect(existsSync(path)).toBe(false);
});

it('shutdownAttached 保留独立模式 daemon，disconnectAll 后仍可重新接管', async () => {
  const path = socketOf('10002');
  const standalone = spawn(
    process.execPath,
    ['--import', 'tsx', FAKE_DAEMON, '--account', '10002', '--socket', path],
    {
      stdio: 'ignore',
      env: { ...process.env, FAKE_DAEMON_MODE: 'standalone' },
    },
  );
  try {
    await waitFor(() => existsSync(path));
    await runtime.ensure('10002');
    await runtime.shutdownAttached('app-quit');
    runtime.disconnectAll();
    expect(runtime.size).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(standalone.exitCode).toBeNull();
    if (process.platform !== 'win32') expect(existsSync(path)).toBe(true);

    const next = makeRuntime();
    const adopted = await next.ensure('10002');
    expect((await adopted.peer.request('ping', {})).pid).toBe(standalone.pid);
    await next.shutdown('10002', 'cleanup');
  } finally {
    if (standalone.exitCode === null && standalone.signalCode === null) standalone.kill();
  }
});

it('独立模式旧 daemon 不自动重启，保留在线会话', async () => {
  const nativeFile = join(dir, 'nt_helper.node');
  await writeFile(nativeFile, 'native-v2');
  const old = spawn(
    process.execPath,
    ['--import', 'tsx', FAKE_DAEMON, '--account', '10002', '--socket', socketOf('10002')],
    {
      stdio: 'ignore',
      env: { ...process.env, FAKE_DAEMON_BUILD_ID: 'old-build', FAKE_DAEMON_MODE: 'standalone' },
    },
  );
  try {
    await waitFor(() => existsSync(socketOf('10002')));
    const adopted = await runtime.ensure('10002');
    const ping = await adopted.peer.request('ping', {});
    expect(ping.pid).toBe(old.pid);
    expect(ping.buildId).toBe('old-build');
    await runtime.shutdown('10002', 'test');
  } finally {
    if (old.exitCode === null && old.signalCode === null) old.kill();
  }
});

it('固定宿主模式直接执行宿主且不继承 Node/native 覆盖环境，并传递共享缓存目录', async () => {
  if (process.platform === 'win32') return;
  const launcher = join(dir, 'weq-bot');
  const envLog = join(dir, 'fixed-host-env.json');
  const cacheDir = join(dir, 'WeQ Cache With Spaces');
  await writeFile(
    launcher,
    `#!/bin/sh\n` +
      `${JSON.stringify(process.execPath)} --import tsx -e ` +
      `"require('node:fs').writeFileSync(process.argv[1], JSON.stringify({args:process.argv.slice(2),native:process.env.WEQBOT_NATIVE_DIR||null,electron:process.env.ELECTRON_RUN_AS_NODE||null,nodeOptions:process.env.NODE_OPTIONS||null,cache:process.env.WEQBOT_CACHE_DIR||null}))" ` +
      `${JSON.stringify(envLog)} "$@"\n` +
      `exec ${JSON.stringify(process.execPath)} --import tsx ${JSON.stringify(FAKE_DAEMON)} "$@"\n`,
  );
  chmodSync(launcher, 0o755);
  const dummyEntry = join(dir, 'daemon.mjs');
  await writeFile(dummyEntry, 'export {};\n');
  const fixed = new BotRuntime({
    resolvePaths: ({ uin }) => ({
      node: launcher,
      nodeArgs: [],
      entry: dummyEntry,
      nativeDir: dir,
      cacheDir,
      socketPath: socketOf(uin),
      fixedHost: true,
    }),
    connectTimeoutMs: 15_000,
  });
  try {
    const handle = await fixed.ensure('10002');
    expect(handle.paths.fixedHost).toBe(true);
    const logged = JSON.parse(await readFile(envLog, 'utf8'));
    expect(logged.args).toEqual(['--serve', '--account', '10002', '--socket', socketOf('10002')]);
    expect(logged.native).toBeNull();
    expect(logged.electron).toBeNull();
    expect(logged.nodeOptions).toBeNull();
    expect(logged.cache).toBe(cacheDir);
    await fixed.shutdown('10002', 'test');
  } finally {
    fixed.disconnectAll();
  }
});

it('dev 入口同样显式传递 WEQBOT_CACHE_DIR 并保留原 Node 环境', async () => {
  const entry = join(dir, 'dev-env-entry.mjs');
  const envLog = join(dir, 'dev-env.json');
  const cacheDir = join(dir, 'Dev Cache With Spaces');
  const fakeUrl = new URL('./fixtures/fake-weqbot-daemon.mjs', import.meta.url).href;
  await writeFile(
    entry,
    `import { writeFileSync } from 'node:fs';\n` +
      `writeFileSync(${JSON.stringify(envLog)}, JSON.stringify({cache:process.env.WEQBOT_CACHE_DIR||null,native:process.env.WEQBOT_NATIVE_DIR||null,electron:process.env.ELECTRON_RUN_AS_NODE||null,nodeOptions:process.env.NODE_OPTIONS||null}));\n` +
      `await import(${JSON.stringify(fakeUrl)});\n`,
  );
  const dev = new BotRuntime({
    resolvePaths: ({ uin }) => ({
      node: process.execPath,
      nodeArgs: ['--import', 'tsx'],
      entry,
      nativeDir: dir,
      cacheDir,
      socketPath: socketOf(uin),
    }),
    connectTimeoutMs: 15_000,
  });
  try {
    await dev.ensure('10002');
    const logged = JSON.parse(await readFile(envLog, 'utf8'));
    expect(logged.cache).toBe(cacheDir);
    expect(logged.native).toBe(dir);
    expect(logged.electron).toBe('1');
    await dev.shutdown('10002', 'test');
  } finally {
    dev.disconnectAll();
  }
});

it('daemon 启动后立即崩溃退出时快速失败并带上崩溃摘要与日志路径，不干等连接超时', async () => {
  const crashingEntry = join(dir, 'crash-daemon.mjs');
  await writeFile(
    crashingEntry,
    `throw new Error('nt_helper initialization failed: [-201] fixture crash');\n`,
  );
  // 预先写入旧日志，验证只摘要本次运行新追加的崩溃行。
  await writeFile(join(dir, 'weqbot-daemon.log'), 'Error: stale error from earlier run\n');
  const crashing = new BotRuntime({
    resolvePaths: ({ uin }) => ({
      node: process.execPath,
      nodeArgs: [],
      entry: crashingEntry,
      nativeDir: dir,
      socketPath: socketOf(uin),
    }),
    logDir: dir,
    connectTimeoutMs: 15_000,
  });
  const startedAt = Date.now();
  await expect(crashing.ensure('10002')).rejects.toThrow(
    /启动后立即退出（退出码 1）：Error: nt_helper initialization failed: \[-201\] fixture crash（日志：.*weqbot-daemon\.log）/,
  );
  expect(Date.now() - startedAt).toBeLessThan(5_000);
});

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('等待超时');
}
