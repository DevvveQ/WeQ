// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { createServer, connect, type Socket, type Server } from 'node:net';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encode } from '@weqbot/protocol';
import { decodePushEnvelope } from '../../../vendor/weqbot/packages/protocol/src/push/decode';
import { PUSH_MSG_BODY } from '../../../vendor/weqbot/packages/protocol/src/msg/schemas';
import {
  FRIEND_RECALL,
  GROUP_NOTIFY_BODY,
} from '../../../vendor/weqbot/packages/protocol/src/push/schemas';
import { RecallJournal } from '../src/main/qq_sync/recall_journal';
import { FrameBuffer, QqSyncProxy } from '../src/main/qq_sync/proxy';
import {
  extractDatalineTextEcho,
  filterDatalineEchoPush,
  hashDatalineText,
} from '../src/main/qq_sync/dataline_echo';
import {
  QQ_SYNC_CONTROL_VERSION,
  readQqSyncBuildId,
  requestProxy,
  type SyncProxyConfig,
  type SyncProxyStatus,
} from '../src/main/qq_sync/ipc';
import {
  QQ_SYNC_BUILD_ID_PLACEHOLDER,
  computeQqSyncBuildId,
  type QqSyncModuleInfo,
} from '../src/main/qq_sync/build_id';
import {
  encodeDatalineFile,
  encodeDatalineText,
} from '../../../vendor/weqbot/packages/protocol/src/msg/dataline';
import {
  ensureQqSyncProxy,
  isQqSyncProxyEnabled,
  qqSyncRequestIfRunning,
  qqSyncStatus,
  resolveExpectedQqSyncBuildId,
  setQqSyncPort,
  setQqSyncProxyEnabled,
  shutdownQqSyncIfIdle,
  upgradeQqSyncProxy,
  upgradeQqSyncProxyIfIdle,
} from '../src/main/qq_sync/runtime';
import {
  buildServerFrame,
  buildServerPlain,
  parseServerFrame,
  parseServerPlain,
  buildClientReadNotify,
  clientReadTargets,
  inspectRecallPush,
  wrapClientMessage,
} from '@weqbot/protocol/qq-sync';

const proxies: QqSyncProxy[] = [];
const servers: Server[] = [];
const sockets: Socket[] = [];
const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const socket of sockets.splice(0)) socket.destroy();
  for (const proxy of proxies.splice(0)) await proxy.close();
  await Promise.all(
    servers
      .splice(0)
      .map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function frame(
  body = Buffer.from([8, 1]),
  {
    uin = '10001',
    key = 7,
    command = 'trpc.msg.olpush.OlPushService.MsgPush',
    encryption = 1,
    cookies = Buffer.alloc(0),
    reserved = Buffer.alloc(0),
    headTail = Buffer.alloc(0),
  } = {},
) {
  return buildServerFrame({
    uin,
    key: Buffer.alloc(16, key),
    encryption,
    plain: buildServerPlain({
      sequence: 0x90000001,
      command,
      body,
      cookies,
      reserved,
      headTail,
    }),
  });
}
function reader(socket: Socket) {
  let buffer: Buffer = Buffer.alloc(0);
  socket.on('data', (data) => {
    buffer = Buffer.concat([buffer, data]);
  });
  return async (size: number) => {
    await new Promise<void>((resolve, reject) => {
      const limit = setTimeout(() => {
        clearInterval(timer);
        reject(Error('read timeout'));
      }, 2000);
      const timer = setInterval(() => {
        if (buffer.length >= size) {
          clearTimeout(limit);
          clearInterval(timer);
          resolve();
        }
      }, 5);
    });
    const result = buffer.subarray(0, size);
    buffer = buffer.subarray(size);
    return result;
  };
}
it('切换端口保留已建立的隧道，端口占用或保存失败时保留原监听', async () => {
  const remote = createServer((socket) => {
    sockets.push(socket);
    socket.pipe(socket);
  });
  servers.push(remote);
  remote.listen(0, '127.0.0.1');
  await once(remote, 'listening');
  const remotePort = (remote.address() as { port: number }).port;
  const proxy = new QqSyncProxy();
  proxies.push(proxy);
  const originalPort = await proxy.start(0);
  expect(proxy.status().connecting).toBe(false);

  async function tunnel(port: number) {
    const client = connect(port, '127.0.0.1');
    sockets.push(client);
    const take = reader(client);
    await once(client, 'connect');
    client.write(`CONNECT 127.0.0.1:${remotePort} HTTP/1.1\r\n\r\n`);
    const reply = 'HTTP/1.1 200 Connection Established\r\n\r\n';
    expect((await take(Buffer.byteLength(reply))).toString()).toBe(reply);
    return { client, take };
  }

  const persist = vi.fn(async () => {});
  await expect(proxy.start(remotePort, persist)).rejects.toMatchObject({ code: 'EADDRINUSE' });
  expect(persist).not.toHaveBeenCalled();
  await expect(
    proxy.start(0, async () => {
      throw new Error('配置写入失败');
    }),
  ).rejects.toThrow('配置写入失败');
  const original = await tunnel(originalPort);
  expect(proxy.status().connecting).toBe(true);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16_000);
  expect(proxy.status().connecting).toBe(false);
  clock.mockRestore();

  const nextPort = await proxy.start(0, persist);
  expect(persist).toHaveBeenCalledOnce();
  const fresh = await tunnel(nextPort);
  original.client.write('old connection');
  fresh.client.write('new connection');
  expect((await original.take(14)).toString()).toBe('old connection');
  expect((await fresh.take(14)).toString()).toBe('new connection');
  const rejected = connect(originalPort, '127.0.0.1');
  sockets.push(rejected);
  await expect(once(rejected, 'connect')).rejects.toMatchObject({ code: 'ECONNREFUSED' });
});

async function occupyPort() {
  const server = createServer();
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, port: (server.address() as { port: number }).port };
}

function workerFixture(port: number, temporary = false, supervised = temporary) {
  const root = mkdtempSync(join(tmpdir(), 'wq-'));
  roots.push(root);
  const config: SyncProxyConfig = {
    port,
    enabled: false,
    ...(temporary ? { portSelection: 'initial' } : {}),
    socket:
      process.platform === 'win32' ? `\\\\.\\pipe\\weq-test-${randomUUID()}` : join(root, 'c.sock'),
    token: 'test-token',
  };
  const directory = join(root, 'qq-client-sync');
  mkdirSync(directory);
  const configPath = join(directory, 'config.json');
  const supervisorPath = join(directory, 'supervisor.json');
  const workerPath = fileURLToPath(new URL('../src/main/qq_sync/worker.ts', import.meta.url));
  writeFileSync(configPath, JSON.stringify(config));
  const request = <T>(input: Parameters<typeof requestProxy>[1]) =>
    requestProxy<T>(config, input, 1000);
  const status = () => request<SyncProxyStatus>({ op: 'status' });
  let worker: ReturnType<typeof spawn> | undefined;
  async function stopWorker() {
    if (!worker || worker.exitCode !== null || worker.signalCode !== null) return;
    const exited = once(worker, 'exit');
    if (temporary) rmSync(configPath, { force: true });
    else worker.kill();
    await exited;
  }
  async function startWorker() {
    worker = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        workerPath,
        '--config',
        configPath,
        ...(supervised ? ['--supervise'] : []),
      ],
      {
        stdio: 'ignore',
        env: temporary ? { ...process.env, WEQ_DEV_DATA_ROOT: root } : process.env,
      },
    );
    await vi.waitFor(status, { timeout: 5000 });
    return worker;
  }
  return { root, config, configPath, supervisorPath, request, status, stopWorker, startWorker };
}

it('代理关闭后断开连接、释放端口并直接退出，关闭期间改端口不拉起后台进程', async () => {
  const { server: occupied, port } = await occupyPort();
  const { root, configPath, request, status, stopWorker, startWorker } = workerFixture(port);
  try {
    const firstWorker = await startWorker();
    await expect(request({ op: 'set-enabled', enabled: true })).rejects.toThrow('已被占用');
    expect(await status()).toMatchObject({ enabled: false, running: false });
    await new Promise<void>((resolve) => occupied.close(() => resolve()));

    await request({ op: 'set-enabled', enabled: true });
    expect(await status()).toMatchObject({ enabled: true, running: true, port });
    const client = connect(port, '127.0.0.1');
    sockets.push(client);
    await once(client, 'connect');
    const disconnected = once(client, 'close');
    const exited = once(firstWorker, 'exit');
    await expect(request({ op: 'set-enabled', enabled: false })).resolves.toMatchObject({
      port,
      stopped: true,
    });
    await disconnected;
    expect((await exited)[0]).toBe(0);
    expect(JSON.parse(readFileSync(configPath, 'utf8'))).toMatchObject({
      enabled: false,
      port,
    });
    const rejected = connect(port, '127.0.0.1');
    sockets.push(rejected);
    await expect(once(rejected, 'connect')).rejects.toMatchObject({ code: 'ECONNREFUSED' });

    const nextPort = port === 65535 ? port - 1 : port + 1;
    await expect(setQqSyncPort(root, nextPort)).resolves.toEqual({ port: nextPort });
    expect(JSON.parse(readFileSync(configPath, 'utf8'))).toMatchObject({
      enabled: false,
      port: nextPort,
    });
    await expect(status()).rejects.toThrow();

    // 已处于关闭状态的 worker 收到停用指令也应直接退出。
    const disabledWorker = await startWorker();
    expect(await status()).toMatchObject({ enabled: false, running: false, port: nextPort });
    const disabledExit = once(disabledWorker, 'exit');
    await expect(request({ op: 'set-enabled', enabled: false })).resolves.toMatchObject({
      port: nextPort,
      stopped: true,
    });
    expect((await disabledExit)[0]).toBe(0);
  } finally {
    await stopWorker();
  }
}, 15000);

it('常驻监护进程仅在无活跃隧道时随退出清理，停用后与工作进程一并退出', async () => {
  const { server: placeholder, port } = await occupyPort();
  await new Promise<void>((resolve) => placeholder.close(() => resolve()));
  const { root, configPath, supervisorPath, request, status, stopWorker, startWorker } =
    workerFixture(port, false, true);
  try {
    // 关闭状态时重复停用不应拉起监护进程。
    await setQqSyncProxyEnabled(root, false);
    expect(existsSync(supervisorPath)).toBe(false);

    const firstSupervisor = await startWorker();
    await request({ op: 'set-enabled', enabled: true });
    expect(existsSync(supervisorPath)).toBe(true);
    expect(await status()).toMatchObject({ enabled: true, running: true, port });

    // 有活跃连接时退出清理保留监护与工作进程。
    const client = connect(port, '127.0.0.1');
    sockets.push(client);
    await once(client, 'connect');
    await vi.waitFor(async () => expect((await status()).tunnels).toBe(1), { timeout: 2000 });
    await expect(shutdownQqSyncIfIdle(root)).resolves.toEqual({ stopped: false, tunnels: 1 });
    expect(firstSupervisor.exitCode).toBeNull();
    expect(existsSync(supervisorPath)).toBe(true);

    // 隧道断开后退出清理同时结束工作与监护进程，并保留 enabled=true。
    const closed = once(client, 'close');
    client.destroy();
    await closed;
    await vi.waitFor(async () => expect((await status()).tunnels).toBe(0), { timeout: 2000 });
    const idleExit = once(firstSupervisor, 'exit');
    await expect(shutdownQqSyncIfIdle(root)).resolves.toEqual({ stopped: true, tunnels: 0 });
    expect((await idleExit)[0]).toBe(0);
    expect(existsSync(supervisorPath)).toBe(false);
    expect(JSON.parse(readFileSync(configPath, 'utf8'))).toMatchObject({
      enabled: true,
      port,
    });
    const rejectedAfterIdle = connect(port, '127.0.0.1');
    sockets.push(rejectedAfterIdle);
    await expect(once(rejectedAfterIdle, 'connect')).rejects.toMatchObject({
      code: 'ECONNREFUSED',
    });

    // 重启后自动恢复监听；停用后立即改端口不会与旧监护锁冲突或重新拉起后台进程。
    const secondSupervisor = await startWorker();
    await vi.waitFor(async () => expect(await status()).toMatchObject({ running: true, port }), {
      timeout: 5000,
    });
    const nextPort = port === 65535 ? port - 1 : port + 1;
    const disableExit = once(secondSupervisor, 'exit');
    await setQqSyncProxyEnabled(root, false);
    await setQqSyncPort(root, nextPort);
    expect((await disableExit)[0]).toBe(0);
    expect(existsSync(supervisorPath)).toBe(false);
    expect(JSON.parse(readFileSync(configPath, 'utf8'))).toMatchObject({
      enabled: false,
      port: nextPort,
    });
    // 停用与空闲退出并发执行时，仍应落盘 enabled=false 且不报错。
    const thirdSupervisor = await startWorker();
    await request({ op: 'set-enabled', enabled: true });
    const concurrentExit = once(thirdSupervisor, 'exit');
    await Promise.all([shutdownQqSyncIfIdle(root), setQqSyncProxyEnabled(root, false)]);
    expect((await concurrentExit)[0]).toBe(0);
    expect(existsSync(supervisorPath)).toBe(false);
    expect(JSON.parse(readFileSync(configPath, 'utf8'))).toMatchObject({
      enabled: false,
      port: nextPort,
    });
    await expect(status()).rejects.toThrow();

    // 启用失败触发重试监听（retryListen）时停用，也应直接退出工作与监护进程。
    const { server: blocker, port: blockedPort } = await occupyPort();
    const blocked = workerFixture(blockedPort, false, true);
    try {
      writeFileSync(blocked.configPath, JSON.stringify({ ...blocked.config, enabled: true }));
      const blockedSupervisor = await blocked.startWorker();
      await vi.waitFor(
        async () => expect(await blocked.status()).toMatchObject({ enabled: true, running: false }),
        { timeout: 2000 },
      );
      const blockedExit = once(blockedSupervisor, 'exit');
      await setQqSyncProxyEnabled(blocked.root, false);
      expect((await blockedExit)[0]).toBe(0);
      expect(existsSync(blocked.supervisorPath)).toBe(false);
      expect(JSON.parse(readFileSync(blocked.configPath, 'utf8'))).toMatchObject({
        enabled: false,
        port: blockedPort,
      });
      expect(blocker.listening).toBe(true);
    } finally {
      await blocked.stopWorker();
    }
  } finally {
    await stopWorker();
  }
}, 25000);

it('兼容旧版控制协议：空闲退出与停用都会终止旧 worker', async () => {
  const root = mkdtempSync(join(tmpdir(), 'legacy-qq-proxy-'));
  roots.push(root);
  const directory = join(root, 'qq-client-sync');
  mkdirSync(directory);
  const socketPath =
    process.platform === 'win32' ? `\\\\.\\pipe\\weq-legacy-${randomUUID()}` : join(root, 'c.sock');
  const config: SyncProxyConfig = { port: 19081, enabled: true, socket: socketPath, token: 'tok' };
  writeFileSync(join(directory, 'config.json'), JSON.stringify(config));

  const dummy = spawn(
    process.execPath,
    ['-e', 'process.on("SIGTERM", () => process.exit(0)); setInterval(() => {}, 1000);'],
    { stdio: 'ignore' },
  );
  let tunnels = 1;
  let disabled = false;
  const control = createServer((socket) => {
    sockets.push(socket);
    let buf = '';
    socket.on('data', (chunk) => {
      buf += chunk.toString();
      if (!buf.includes('\n')) return;
      const req = JSON.parse(buf.slice(0, buf.indexOf('\n')));
      if (req.op === 'status') {
        socket.end(
          `${JSON.stringify({
            ok: true,
            result: {
              running: !disabled,
              enabled: !disabled,
              tunnels,
              accounts: [],
              delivered: 0,
              pid: dummy.pid,
              port: 19081,
              protocolVersion: 7,
            },
          })}\n`,
        );
      } else if (req.op === 'set-enabled') {
        disabled = !req.enabled;
        socket.end(`${JSON.stringify({ ok: true, result: { port: 19081 } })}\n`);
      }
    });
  });
  servers.push(control);
  control.listen(socketPath);
  await once(control, 'listening');

  let dummy2: ReturnType<typeof spawn> | undefined;
  try {
    await expect(shutdownQqSyncIfIdle(root)).resolves.toEqual({ stopped: false, tunnels: 1 });
    expect(dummy.exitCode).toBeNull();
    tunnels = 0;
    const exitedIdle = once(dummy, 'exit');
    await expect(shutdownQqSyncIfIdle(root)).resolves.toEqual({ stopped: true, tunnels: 0 });
    await exitedIdle;

    dummy2 = spawn(
      process.execPath,
      ['-e', 'process.on("SIGTERM", () => process.exit(0)); setInterval(() => {}, 1000);'],
      { stdio: 'ignore' },
    );
    const control2Socket =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\weq-legacy2-${randomUUID()}`
        : join(root, 'c2.sock');
    const config2: SyncProxyConfig = {
      port: 19081,
      enabled: true,
      socket: control2Socket,
      token: 'tok',
    };
    writeFileSync(join(directory, 'config.json'), JSON.stringify(config2));
    const control2 = createServer((socket) => {
      sockets.push(socket);
      let buf = '';
      socket.on('data', (chunk) => {
        buf += chunk.toString();
        if (!buf.includes('\n')) return;
        const req = JSON.parse(buf.slice(0, buf.indexOf('\n')));
        if (req.op === 'status') {
          socket.end(
            `${JSON.stringify({
              ok: true,
              result: {
                running: true,
                enabled: true,
                tunnels: 1,
                accounts: [],
                delivered: 0,
                pid: dummy2!.pid,
                port: 19081,
                protocolVersion: 7,
              },
            })}\n`,
          );
        } else if (req.op === 'set-enabled') {
          socket.end(`${JSON.stringify({ ok: true, result: { port: 19081 } })}\n`);
        }
      });
    });
    servers.push(control2);
    control2.listen(control2Socket);
    await once(control2, 'listening');
    const exitedDisable = once(dummy2, 'exit');
    await setQqSyncProxyEnabled(root, false);
    await exitedDisable;
  } finally {
    if (dummy.exitCode === null) dummy.kill();
    if (dummy2 && dummy2.exitCode === null) dummy2.kill();
  }
}, 15000);

it('临时代理仅在初次冲突时自动绑定端口，保留原监听并随临时配置退出', async () => {
  const { server: occupied, port } = await occupyPort();
  const { root, configPath, request, status, stopWorker, startWorker } = workerFixture(port, true);
  try {
    await startWorker();
    const selected = await request<{ port: number }>({ op: 'set-enabled', enabled: true });
    expect(selected.port).toBeGreaterThan(0);
    expect(selected.port).not.toBe(port);
    expect(await status()).toMatchObject({ running: true, usingFallbackPort: true, ...selected });
    const savedConfig = readFileSync(configPath, 'utf8');
    expect(JSON.parse(savedConfig)).toMatchObject({ enabled: true, ...selected });
    expect(occupied.listening).toBe(true);

    await stopWorker();
    writeFileSync(configPath, savedConfig);
    const restarted = await startWorker();
    expect(await status()).toMatchObject({ running: true, usingFallbackPort: true, ...selected });
    const exited = once(restarted, 'exit');
    rmSync(root, { recursive: true, force: true });
    await exited;
    expect(occupied.listening).toBe(true);
    const rejected = connect(selected.port, '127.0.0.1');
    sockets.push(rejected);
    await expect(once(rejected, 'connect')).rejects.toMatchObject({ code: 'ECONNREFUSED' });
  } finally {
    await stopWorker();
  }
}, 15000);

it('临时配置手动指定默认端口后遇到占用也不自动换端口', async () => {
  const { port } = await occupyPort();
  const { configPath, request, status, stopWorker, startWorker } = workerFixture(port, true);
  try {
    await startWorker();
    await request({ op: 'listen', port });
    expect(JSON.parse(readFileSync(configPath, 'utf8'))).not.toHaveProperty('portSelection');
    await expect(request({ op: 'set-enabled', enabled: true })).rejects.toThrow('已被占用');
    expect(await status()).toMatchObject({ enabled: false, running: false, port });
  } finally {
    await stopWorker();
  }
}, 15000);

it('账号窗口会重新读取其他窗口修改的宿主代理开关', () => {
  const root = mkdtempSync(join(tmpdir(), 'shared-qq-proxy-'));
  roots.push(root);
  const directory = join(root, 'qq-client-sync');
  mkdirSync(directory);
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  const config = join(directory, 'config.json');
  writeFileSync(config, JSON.stringify({ enabled: false }));
  expect(isQqSyncProxyEnabled(root)).toBe(false);
  writeFileSync(config, JSON.stringify({ enabled: true }));
  clock.mockReturnValue(now + 2000);
  expect(isQqSyncProxyEnabled(root)).toBe(true);
  writeFileSync(config, JSON.stringify({ enabled: false }));
  clock.mockReturnValue(now + 4000);
  expect(isQqSyncProxyEnabled(root)).toBe(false);
});

it('同一端口分别确认两个账号，并将推送发给各自的订阅', async () => {
  const upstreams: Socket[] = [];
  const remote = createServer((socket) => {
    sockets.push(socket);
    upstreams.push(socket);
  });
  servers.push(remote);
  remote.listen(0, '127.0.0.1');
  await once(remote, 'listening');
  const { port: remotePort } = remote.address() as { port: number };
  const proxy = new QqSyncProxy();
  proxies.push(proxy);
  const port = await proxy.start(0);

  async function openAccount(uin: string, key: number) {
    proxy.setCredential({ uin, key: Buffer.alloc(16, key).toString('hex'), generation: uin });
    const write = vi.fn();
    proxy.subscribeLive(uin, uin, {
      write,
      destroy: vi.fn(),
      once: vi.fn(),
      writableLength: 0,
    } as unknown as Socket);
    const client = connect(port, '127.0.0.1');
    sockets.push(client);
    const take = reader(client);
    await once(client, 'connect');
    client.write(`CONNECT 127.0.0.1:${remotePort} HTTP/1.1\r\n\r\n`);
    await take(Buffer.byteLength('HTTP/1.1 200 Connection Established\r\n\r\n'));
    const upstream = upstreams.at(-1)!;
    return {
      write,
      take,
      async receive(body: Buffer, command?: string, encryption = 1) {
        const packet = frame(body, { uin, key, command, encryption });
        upstream.write(packet);
        expect(await take(packet.length)).toEqual(packet);
      },
    };
  }

  const first = await openAccount('10001', 7);
  await first.receive(Buffer.from([8, 1]));
  const second = await openAccount('10002', 8);
  expect(proxy.status()).toMatchObject({ accounts: ['10001'], connectingAccounts: [] });
  // 登录握手的零密钥帧（encryption=2）仅标记确认中，不提前视为已连接。
  await second.receive(Buffer.from([8, 2]), 'wtlogin.login', 2);
  expect(proxy.status()).toMatchObject({ accounts: ['10001'], connectingAccounts: ['10002'] });
  expect(second.write).not.toHaveBeenCalled();
  // 任意使用当前会话 d2Key 解密成功的 encryption=1 服务端帧（如心跳）即立即确认连接，无需干等 MsgPush。
  await second.receive(Buffer.from([8, 2]), 'Heartbeat.Alive');
  expect(proxy.status()).toMatchObject({ accounts: ['10001', '10002'], connectingAccounts: [] });
  expect(second.write).not.toHaveBeenCalled();
  // 即使尚未收到真实 MsgPush，也能立即补投合法的 MsgPush 帧且不因 15 秒超时回退。
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
  expect(proxy.status()).toMatchObject({ accounts: ['10001', '10002'], connectingAccounts: [] });
  clock.mockRestore();
  await expect(
    proxy.deliver('10002', '10002', 'read:before-push', Buffer.from([8, 9])),
  ).resolves.toEqual({ delivered: true, duplicate: false });
  const injectedLen = (await second.take(4)).readUInt32BE();
  const injectedRaw = Buffer.alloc(injectedLen);
  injectedRaw.writeUInt32BE(injectedLen);
  (await second.take(injectedLen - 4)).copy(injectedRaw, 4);
  const injectedPlain = parseServerPlain(parseServerFrame(injectedRaw, Buffer.alloc(16, 8)).plain);
  expect(injectedPlain.command).toBe('trpc.msg.olpush.OlPushService.MsgPush');
  expect(injectedPlain.body).toEqual(Buffer.from([8, 9]));
  await second.receive(Buffer.from([8, 2]));
  expect(proxy.status()).toMatchObject({ accounts: ['10001', '10002'], connectingAccounts: [] });
  expect(first.write.mock.calls).toEqual([[`${JSON.stringify({ body: 'CAE=' })}\n`]]);
  expect(second.write.mock.calls).toEqual([[`${JSON.stringify({ body: 'CAI=' })}\n`]]);
  proxy.forget('10001');
  expect(proxy.status()).toMatchObject({ accounts: ['10002'], connectingAccounts: [] });
});

it('QQ 先于凭据就绪经代理收发加密帧时，补推凭据可立即复核并确认连接', async () => {
  let upstream!: Socket;
  const remote = createServer((socket) => {
    upstream = socket;
    sockets.push(socket);
  });
  servers.push(remote);
  remote.listen(0, '127.0.0.1');
  await once(remote, 'listening');
  const { port: remotePort } = remote.address() as { port: number };
  const proxy = new QqSyncProxy();
  proxies.push(proxy);
  const port = await proxy.start(0);

  const client = connect(port, '127.0.0.1');
  sockets.push(client);
  const take = reader(client);
  await once(client, 'connect');
  client.write(`CONNECT 127.0.0.1:${remotePort} HTTP/1.1\r\n\r\n`);
  await take(Buffer.byteLength('HTTP/1.1 200 Connection Established\r\n\r\n'));

  // 凭据尚未下发前，QQ 经代理收到加密心跳帧：进入 connectingAccounts 并缓存待复核帧。
  const heartbeat = frame(Buffer.from([8, 3]), {
    uin: '10001',
    key: 7,
    command: 'Heartbeat.Alive',
    reserved: Buffer.from([1, 2, 3, 4, 5, 6]),
    headTail: Buffer.from([0, 0, 0, 0]),
  });
  upstream.write(heartbeat);
  expect(await take(heartbeat.length)).toEqual(heartbeat);
  expect(proxy.status()).toMatchObject({ accounts: [], connectingAccounts: ['10001'] });

  // 即使超过 15 秒后才下发凭据，setCredential 仍通过缓存帧零延迟确认连接且不误触发历史推送。
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 30_000);
  expect(proxy.status()).toMatchObject({ accounts: [], connectingAccounts: ['10001'] });
  proxy.setCredential({
    uin: '10001',
    key: Buffer.alloc(16, 7).toString('hex'),
    generation: 'gen-1',
  });
  expect(proxy.status()).toMatchObject({ accounts: ['10001'], connectingAccounts: [] });
  clock.mockRestore();

  // 切换为不匹配的新密钥时，旧缓存帧复核失败会被清理，不会伪造连接中或已连接状态。
  proxy.setCredential({
    uin: '10001',
    key: Buffer.alloc(16, 9).toString('hex'),
    generation: 'gen-2',
  });
  expect(proxy.status()).toMatchObject({ accounts: [], connectingAccounts: [] });
});

it('重复推送相同旧凭据不会冲掉新会话缓存帧，非 MsgPush 降级模板会清理 RPC 元数据并优先真实 MsgPush 隧道', async () => {
  const upstreams: Socket[] = [];
  const remote = createServer((socket) => {
    sockets.push(socket);
    upstreams.push(socket);
  });
  servers.push(remote);
  remote.listen(0, '127.0.0.1');
  await once(remote, 'listening');
  const { port: remotePort } = remote.address() as { port: number };
  const proxy = new QqSyncProxy();
  proxies.push(proxy);
  const port = await proxy.start(0);

  async function openTunnel() {
    const client = connect(port, '127.0.0.1');
    sockets.push(client);
    const take = reader(client);
    await once(client, 'connect');
    client.write(`CONNECT 127.0.0.1:${remotePort} HTTP/1.1\r\n\r\n`);
    await take(Buffer.byteLength('HTTP/1.1 200 Connection Established\r\n\r\n'));
    return { client, take, upstream: upstreams.at(-1)! };
  }

  // 场景 A：凭据前收到 encryption=2 登录帧（无缓存加密帧），超过 15 秒应退出 connectingAccounts，且不触发通用 connecting。
  const loginOnly = await openTunnel();
  const loginPacket = frame(Buffer.from([8, 1]), {
    uin: '20001',
    key: 1,
    command: 'wtlogin.login',
    encryption: 2,
  });
  loginOnly.upstream.write(loginPacket);
  expect(await loginOnly.take(loginPacket.length)).toEqual(loginPacket);
  expect(proxy.status()).toMatchObject({
    connecting: false,
    accounts: [],
    connectingAccounts: ['20001'],
  });
  const loginExpired = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 20_000);
  expect(proxy.status()).toMatchObject({ accounts: [], connectingAccounts: [] });
  loginExpired.mockRestore();
  loginOnly.client.destroy();
  await vi.waitFor(() => expect(proxy.status().tunnels).toBe(0), { timeout: 2000 });

  // 场景 B：QQ 重启换成新密钥 K2 并发帧，期间 WeQ 周期重复推送旧密钥 K1，不得清空 K2 缓存帧。
  const restartTunnel = await openTunnel();
  proxy.setCredential({
    uin: '10001',
    key: Buffer.alloc(16, 1).toString('hex'),
    generation: 'gen-old',
  });
  const rpcWithMeta = buildServerFrame({
    uin: '10001',
    key: Buffer.alloc(16, 2),
    flag: 1,
    plain: buildServerPlain({
      sequence: 0x90000002,
      retCode: -100,
      extra: Buffer.from('rpc-error'),
      command: 'OidbSvcTrpcTcp.0xfe1_2',
      cookies: Buffer.from([1, 2, 3, 4]),
      reserved: Buffer.from([0x12, 0x02, 0x08, 0x01]),
      headTail: Buffer.from([0, 0, 0, 0]),
      body: Buffer.from([8, 5]),
    }),
  });
  restartTunnel.upstream.write(rpcWithMeta);
  expect(await restartTunnel.take(rpcWithMeta.length)).toEqual(rpcWithMeta);
  // 重复推送相同旧凭据：不清除 K2 缓存帧。
  proxy.setCredential({
    uin: '10001',
    key: Buffer.alloc(16, 1).toString('hex'),
    generation: 'gen-old',
  });
  expect(proxy.status()).toMatchObject({ accounts: [] });
  // 推送新凭据 K2：零延迟验签成功，且补投的 MsgPush 已清理 RPC 的 extra/cookies/reserved/flag。
  proxy.setCredential({
    uin: '10001',
    key: Buffer.alloc(16, 2).toString('hex'),
    generation: 'gen-new',
  });
  expect(proxy.status()).toMatchObject({ accounts: ['10001'], connectingAccounts: [] });
  await expect(
    proxy.deliver('10001', 'gen-new', 'fallback:sanitized', Buffer.from([8, 6])),
  ).resolves.toEqual({ delivered: true, duplicate: false });
  const fallbackLen = (await restartTunnel.take(4)).readUInt32BE();
  const fallbackRaw = Buffer.alloc(fallbackLen);
  fallbackRaw.writeUInt32BE(fallbackLen);
  (await restartTunnel.take(fallbackLen - 4)).copy(fallbackRaw, 4);
  const fallbackOuter = parseServerFrame(fallbackRaw, Buffer.alloc(16, 2));
  const fallbackInner = parseServerPlain(fallbackOuter.plain);
  expect(fallbackOuter.flag).toBe(0);
  expect(fallbackInner.command).toBe('trpc.msg.olpush.OlPushService.MsgPush');
  expect(fallbackInner.retCode).toBe(0);
  expect(fallbackInner.extra.length).toBe(0);
  expect(fallbackInner.cookies.length).toBe(0);
  expect(fallbackInner.reserved.length).toBe(0);
  expect(fallbackInner.headTail).toEqual(Buffer.from([0, 0, 0, 0]));

  // 场景 C：真实 MsgPush 升级隧道后，即使另有更新的非 MsgPush 隧道，deliver 仍优先发往真实 MsgPush 隧道。
  const realPush = frame(Buffer.from([8, 7]), {
    uin: '10001',
    key: 2,
    reserved: Buffer.from([0x08, 0x01, 0x10, 0x02, 0x18, 0x03]),
    headTail: Buffer.from([0, 0, 0, 0]),
  });
  restartTunnel.upstream.write(realPush);
  expect(await restartTunnel.take(realPush.length)).toEqual(realPush);

  const auxTunnel = await openTunnel();
  const auxHeartbeat = frame(Buffer.from([8, 8]), {
    uin: '10001',
    key: 2,
    command: 'Heartbeat.Alive',
  });
  auxTunnel.upstream.write(auxHeartbeat);
  expect(await auxTunnel.take(auxHeartbeat.length)).toEqual(auxHeartbeat);

  await expect(
    proxy.deliver('10001', 'gen-new', 'prefer:real-push', Buffer.from([8, 9])),
  ).resolves.toEqual({ delivered: true, duplicate: false });
  const preferredLen = (await restartTunnel.take(4)).readUInt32BE();
  const preferredRaw = Buffer.alloc(preferredLen);
  preferredRaw.writeUInt32BE(preferredLen);
  (await restartTunnel.take(preferredLen - 4)).copy(preferredRaw, 4);
  const preferredInner = parseServerPlain(
    parseServerFrame(preferredRaw, Buffer.alloc(16, 2)).plain,
  );
  expect(preferredInner.reserved).toEqual(Buffer.from([0x08, 0x01, 0x10, 0x02, 0x18, 0x03]));
  expect(preferredInner.body).toEqual(Buffer.from([8, 9]));
});

it('分片、连续帧与前导登录数据保持完整边界', () => {
  const f = frame();
  const observer = new FrameBuffer();
  expect(observer.feed(Buffer.concat([Buffer.from('login'), f.subarray(0, 9)]))).toEqual([]);
  expect(observer.atBoundary).toBe(false);
  expect(observer.feed(Buffer.concat([f.subarray(9), f]))).toEqual([f, f]);
  expect(observer.atBoundary).toBe(true);
});
it('已读通知按真实样本字段构造，支持群和普通私聊', () => {
  const targets = [
    { kind: 'group', groupUin: 55555, sequence: 90 },
    { kind: 'c2c', targetUid: 'u_peer', sequence: 91, timestamp: 1700000000 },
  ] as const;
  for (const target of targets)
    expect(
      clientReadTargets(buildClientReadNotify({ uin: '10001', uid: 'u_self' }, target)),
    ).toEqual([target]);
});
it('公众号已读通知保留手机样本中的时间和显式零值字段', () => {
  const target = {
    kind: 'official',
    targetUid: 'u_peer',
    timestamp: 1700000000,
    sequence: 0,
  } as const;
  const body = buildClientReadNotify({ uin: '10001', uid: 'u_self' }, target);
  const message = decodePushEnvelope(body).messages[0]!;
  expect(message.contentHead).toMatchObject({ msgType: 528, subType: 8, c2cCmd: 8 });
  expect(Buffer.from(message.body!.msgContent!).toString('hex')).toBe(
    '0a180a06755f706565721080e2cfaa0648005800a00100a80100',
  );
  expect(clientReadTargets(body)).toEqual([target]);
});
it('补投等待完整帧，按业务身份去重，并拒绝旧会话', async () => {
  let upstream: Socket | undefined;
  const remote = createServer((socket) => {
    upstream = socket;
    sockets.push(socket);
  });
  servers.push(remote);
  remote.listen(0, '127.0.0.1');
  await once(remote, 'listening');
  const remotePort = (remote.address() as { port: number }).port;
  const proxy = new QqSyncProxy();
  proxies.push(proxy);
  await proxy.start(0);
  // 使用真实临时监听端口，绕过固定端口依赖。
  const proxyPort = (proxy as unknown as { server: Server }).server.address() as { port: number };
  proxy.setCredential({
    uin: '10001',
    key: Buffer.alloc(16, 7).toString('hex'),
    generation: 'first',
  });
  const client = connect(proxyPort.port, '127.0.0.1');
  sockets.push(client);
  const take = reader(client);
  await once(client, 'connect');
  client.write(`CONNECT 127.0.0.1:${remotePort} HTTP/1.1\r\n\r\n`);
  await take(Buffer.byteLength('HTTP/1.1 200 Connection Established\r\n\r\n'));
  const write = vi.fn();
  const destroy = vi.fn();
  const subscription = { write, destroy, once: vi.fn(), writableLength: 0 } as unknown as Socket;
  expect(() => proxy.subscribeLive('10001', 'old', subscription)).toThrow('QQ 会话已变化');
  proxy.subscribeLive('10001', 'first', subscription);
  const original = frame();
  upstream!.write(original);
  expect(await take(original.length)).toEqual(original);
  expect(write).toHaveBeenCalledWith(JSON.stringify({ body: 'CAE=' }) + '\n');
  expect(proxy.status().queuedLiveFrames).toBe(1);
  upstream!.write(original.subarray(0, 17));
  await take(17);
  const body = Buffer.from([8, 2]);
  let done = false;
  const delivery = proxy.deliver('10001', 'first', 'message:one', body).then((result) => {
    done = true;
    return result;
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(done).toBe(false);
  upstream!.write(original.subarray(17));
  expect(await take(original.length - 17)).toEqual(original.subarray(17));
  expect(await delivery).toEqual({ delivered: true, duplicate: false });
  const length = (await take(4)).readUInt32BE();
  const packet = Buffer.alloc(length);
  packet.writeUInt32BE(length);
  (await take(length - 4)).copy(packet, 4);
  expect(parseServerPlain(parseServerFrame(packet, Buffer.alloc(16, 7)).plain).body).toEqual(body);
  expect(await proxy.deliver('10001', 'first', 'message:one', body)).toEqual({
    delivered: true,
    duplicate: true,
  });
  proxy.setCredential({
    uin: '10001',
    key: Buffer.alloc(16, 8).toString('hex'),
    generation: 'second',
  });
  expect(destroy).toHaveBeenCalledOnce();
  await expect(proxy.deliver('10001', 'first', 'message:two', body)).rejects.toThrow();
});

function privateRecall() {
  return wrapClientMessage(
    encode(PUSH_MSG_BODY, {
      responseHead: { fromUid: 'u_peer', toUid: 'u_self' },
      contentHead: { msgType: 528, subType: 138 },
      body: {
        msgContent: encode(FRIEND_RECALL, {
          info: {
            fromUid: 'u_peer',
            toUid: 'u_self',
            clientSequence: 8,
            time: 1700000000,
            newId: 72057594037927937n,
          },
        }),
      },
    }),
  );
}
it('撤回与其他事件同包时仅移除撤回子消息，未知字段和未保护会话逐字保留', () => {
  const normal = wrapClientMessage(encode(PUSH_MSG_BODY, { contentHead: { msgType: 82 } }));
  const unknown = Buffer.from([0x98, 0x06, 0x01]);
  const body = Buffer.concat([privateRecall(), normal, unknown]);
  const blocked = inspectRecallPush(body, 'u_self', () => true, true);
  expect(blocked.body).toEqual(Buffer.concat([normal, unknown]));
  expect(blocked.removed).toBe(1);
  expect(blocked.observed[0]?.recalls[0]).toMatchObject({
    kind: 'c2c',
    conv: 'u_peer',
    clientSequence: 8,
    timestamp: 1700000000,
  });
  expect(inspectRecallPush(body, 'u_self', () => false, true).body).toEqual(body);
  expect(inspectRecallPush(body, 'u_other_account', () => true, true).body).toEqual(body);
});
it('群管理员一次撤回多条时完整提取每条身份，包体不完整时透传', () => {
  const payload = encode(GROUP_NOTIFY_BODY, {
    groupUin: 20002,
    recall: {
      operatorUid: 'u_admin',
      recallMessages: [
        { sequence: 10, time: 1700000000, authorUid: 'u_a' },
        { sequence: 11, time: 1700000001, authorUid: 'u_b' },
      ],
    },
  });
  const prefix = Buffer.alloc(7);
  prefix.writeUInt16BE(payload.length, 5);
  const body = wrapClientMessage(
    encode(PUSH_MSG_BODY, {
      contentHead: { msgType: 732, subType: 17 },
      body: { msgContent: Buffer.concat([prefix, payload]) },
    }),
  );
  const filtered = inspectRecallPush(body, 'u_self', () => true, true);
  expect(filtered.observed[0]?.recalls.map((row) => row.sequence)).toEqual([10, 11]);
  expect(filtered.removed).toBe(1);
  const broken = wrapClientMessage(
    encode(PUSH_MSG_BODY, {
      contentHead: { msgType: 732, subType: 17 },
      body: { msgContent: Buffer.from([1, 2, 3]) },
    }),
  );
  expect(inspectRecallPush(broken, 'u_self', () => true, true).body).toEqual(broken);
});
it('实际代理对分片撤回重新封装，落盘后过滤、确认后删除，停用后透传', async () => {
  const root = mkdtempSync(join(tmpdir(), 'recall-proxy-'));
  roots.push(root);
  const journal = new RecallJournal(root);
  const proxy = new QqSyncProxy(journal);
  proxies.push(proxy);
  let upstream!: Socket;
  const remote = createServer((socket) => {
    upstream = socket;
    sockets.push(socket);
  });
  servers.push(remote);
  remote.listen(0, '127.0.0.1');
  await once(remote, 'listening');
  await proxy.start(0);
  const port = ((proxy as unknown as { server: Server }).server.address() as { port: number }).port;
  proxy.setCredential({
    uin: '10001',
    selfUid: 'u_self',
    key: Buffer.alloc(16, 7).toString('hex'),
    generation: 'first',
  });
  const policy = { owner: 'source-a', enabled: true, block: true, all: true, targets: [] };
  proxy.setRecallPolicy('10001', 'first', policy);
  const client = connect(port, '127.0.0.1');
  sockets.push(client);
  const take = reader(client);
  await once(client, 'connect');
  client.write(`CONNECT 127.0.0.1:${(remote.address() as { port: number }).port} HTTP/1.1\r\n\r\n`);
  await take(Buffer.byteLength('HTTP/1.1 200 Connection Established\r\n\r\n'));
  // 第一帧建立账号与帧边界，后续帧才进入完整帧过滤。
  const template = frame();
  upstream.write(template);
  expect(await take(template.length)).toEqual(template);
  const original = frame(privateRecall());
  upstream.write(original.subarray(0, 17));
  upstream.write(original.subarray(17));
  const header = await take(4);
  const received = Buffer.concat([header, await take(header.readUInt32BE() - 4)]);
  const decoded = parseServerPlain(parseServerFrame(received, Buffer.alloc(16, 7)).plain);
  expect(decoded.sequence).toBe(0x90000001);
  expect(decoded.body.length).toBe(0);
  const pending = new RecallJournal(root).take('source-a');
  expect(pending).toHaveLength(1);
  expect(pending[0]?.events[0]?.recalls[0]?.conv).toBe('u_peer');
  expect(journal.take('source-b')).toEqual([]);
  expect(
    proxy.takeRecallEvents(
      '10001',
      'first',
      pending.map((entry) => entry.id),
    ),
  ).toEqual([]);
  proxy.setRecallPolicy('10001', 'first', { ...policy, enabled: false });
  upstream.write(original);
  expect(await take(original.length)).toEqual(original);
  proxy.setRecallPolicy('10001', 'first', policy);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 11000);
  upstream.write(original);
  expect(await take(original.length)).toEqual(original);
  clock.mockRestore();
  proxy.setRecallPolicy('10001', 'first', policy);
  vi.spyOn(journal, 'append').mockImplementation(() => {
    throw new Error('留存写入失败');
  });
  upstream.write(original);
  expect(await take(original.length)).toEqual(original);
  expect(proxy.status().recallError).toBe('留存写入失败');
});

function datalineTextPush(text: string, terminalType: 1 | 2 | 3 = 2) {
  return encode(PUSH_MSG_BODY, {
    responseHead: { fromUin: 10001, fromUid: 'u_self', toUin: 10001, toUid: 'u_self' },
    contentHead: { msgType: 529, subType: 7 },
    body: {
      msgContent: encodeDatalineText(
        {
          selfUin: 10001,
          selfUid: 'u_self',
          deviceUid: 'u_Wcc5rknRRqRO8y5gxMD6sA',
          terminalType,
        },
        text,
      ),
    },
  });
}

it('设备文本回声过滤器只匹配电脑发往设备的 529/7 文本，不误伤手机入站或文件通知', () => {
  const text = '【狐獴提醒·HIGH】测试消息';
  const pcToPhone = datalineTextPush(text, 2);
  expect(extractDatalineTextEcho(pcToPhone)).toEqual({
    dstTerType: 2,
    textHash: hashDatalineText(text),
  });
  // 手机发往电脑（srcTerType=2, dstTerType=1）：改写 header 中 tag 9=2, tag 10=1，不能命中。
  const phoneToPcContent = encodeDatalineText(
    { selfUin: 10001, selfUid: 'u_self', deviceUid: 'u_Wcc5rknRRqRO8y5gxMD6sA', terminalType: 2 },
    text,
  );
  const patched = Buffer.from(phoneToPcContent);
  const srcTagIndex = patched.indexOf(Buffer.from([0x48, 0x01, 0x50, 0x02]));
  expect(srcTagIndex).toBeGreaterThan(-1);
  patched[srcTagIndex + 1] = 2;
  patched[srcTagIndex + 3] = 1;
  const phoneToPc = encode(PUSH_MSG_BODY, {
    contentHead: { msgType: 529, subType: 7 },
    body: { msgContent: patched },
  });
  expect(extractDatalineTextEcho(phoneToPc)).toBeNull();

  // 设备文件通知（subCmd=1）不命中。
  const filePush = encode(PUSH_MSG_BODY, {
    contentHead: { msgType: 529, subType: 7 },
    body: {
      msgContent: encodeDatalineFile(
        {
          selfUin: 10001,
          selfUid: 'u_self',
          deviceUid: 'u_Wcc5rknRRqRO8y5gxMD6sA',
          terminalType: 2,
        },
        {
          fileId: '/00000000-0000-0000-0000-000000000001',
          fileName: 'a.txt',
          fileSize: 12,
          headMd5: Buffer.alloc(16, 1),
          originType: 0,
          sessionId: 1n,
          batchId: 1,
        },
      ),
    },
  });
  expect(extractDatalineTextEcho(filePush)).toBeNull();

  const normal = wrapClientMessage(encode(PUSH_MSG_BODY, { contentHead: { msgType: 82 } }));
  const unknown = Buffer.from([0x98, 0x06, 0x01]);
  const combined = Buffer.concat([wrapClientMessage(pcToPhone), normal, unknown]);
  const filtered = filterDatalineEchoPush(
    combined,
    (echo) => echo.dstTerType === 2 && echo.textHash === hashDatalineText(text),
  );
  expect(filtered.removed).toBe(1);
  expect(filtered.body).toEqual(Buffer.concat([normal, unknown]));
});

it('代理在无防撤回策略时按需拦截已登记的设备文本回声，消费一次、支持取消与过期透传', async () => {
  const proxy = new QqSyncProxy();
  proxies.push(proxy);
  let upstream!: Socket;
  const remote = createServer((socket) => {
    upstream = socket;
    sockets.push(socket);
  });
  servers.push(remote);
  remote.listen(0, '127.0.0.1');
  await once(remote, 'listening');
  const port = await proxy.start(0);
  proxy.setCredential({
    uin: '10001',
    selfUid: 'u_self',
    key: Buffer.alloc(16, 7).toString('hex'),
    generation: 'first',
  });
  const client = connect(port, '127.0.0.1');
  sockets.push(client);
  const take = reader(client);
  await once(client, 'connect');
  client.write(`CONNECT 127.0.0.1:${(remote.address() as { port: number }).port} HTTP/1.1\r\n\r\n`);
  await take(Buffer.byteLength('HTTP/1.1 200 Connection Established\r\n\r\n'));

  // 心跳帧仅建立 pendingAccount，尚未收到 MsgPush 时登记拦截仍应命中首条 529/7。
  const heartbeat = frame(Buffer.from([8, 1]), { command: 'Heartbeat.Alive' });
  upstream.write(heartbeat);
  expect(await take(heartbeat.length)).toEqual(heartbeat);

  const text = '【狐獴提醒·URGENT】请查收';
  const textHash = hashDatalineText(text);
  proxy.suppressDatalineEcho('10001', 'first', {
    id: 'echo-1',
    dstTerType: 2,
    textHash,
    ttlMs: 30_000,
  });
  const normal = wrapClientMessage(encode(PUSH_MSG_BODY, { contentHead: { msgType: 82 } }));
  const bundled = frame(Buffer.concat([wrapClientMessage(datalineTextPush(text, 2)), normal]));
  upstream.write(bundled.subarray(0, 19));
  upstream.write(bundled.subarray(19));
  const header = await take(4);
  const received = Buffer.concat([header, await take(header.readUInt32BE() - 4)]);
  const decoded = parseServerPlain(parseServerFrame(received, Buffer.alloc(16, 7)).plain);
  expect(decoded.body).toEqual(normal);
  expect(proxy.status().filteredDatalineEchoes).toBe(1);

  // 同文本未再登记时应正常透传。
  const echoOnly = frame(wrapClientMessage(datalineTextPush(text, 2)));
  upstream.write(echoOnly);
  expect(await take(echoOnly.length)).toEqual(echoOnly);

  // 取消后应正常透传。
  proxy.suppressDatalineEcho('10001', 'first', { id: 'echo-2', dstTerType: 2, textHash });
  proxy.cancelDatalineEcho('10001', 'first', 'echo-2');
  upstream.write(echoOnly);
  expect(await take(echoOnly.length)).toEqual(echoOnly);

  // 过期后应正常透传。
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  proxy.suppressDatalineEcho('10001', 'first', {
    id: 'echo-3',
    dstTerType: 2,
    textHash,
    ttlMs: 5000,
  });
  clock.mockReturnValue(now + 6000);
  upstream.write(echoOnly);
  expect(await take(echoOnly.length)).toEqual(echoOnly);
  clock.mockRestore();
});

it('qqSyncWorker buildId 仅依赖可达模块内容，不受无关模块或插入顺序影响', () => {
  const root = mkdtempSync(join(tmpdir(), 'qq-sync-build-id-'));
  roots.push(root);
  const entry = join(root, 'worker.ts');
  const helper = join(root, 'proxy.ts');
  const unrelated = join(root, 'app_context.ts');
  const virtualId = '\0virtual:helper';
  writeFileSync(entry, 'import "./proxy"; import "node:net";');
  writeFileSync(helper, 'export const version = 1;');
  writeFileSync(unrelated, 'export const noise = "first";');

  const graph = new Map<string, QqSyncModuleInfo>([
    [entry, { importedIds: [helper, 'node:net', virtualId] }],
    [helper, { importedIds: [] }],
    ['node:net', { isExternal: true }],
    [virtualId, { code: 'export const v = 1;' }],
    [unrelated, { importedIds: [] }],
  ]);
  const first = computeQqSyncBuildId(root, entry, (id) => graph.get(id) ?? null);
  expect(first).toMatch(/^[a-f0-9]{64}$/);

  // 修改无关模块或调换依赖顺序不应改变 buildId。
  writeFileSync(unrelated, 'export const noise = "second";');
  const reordered = new Map<string, QqSyncModuleInfo>([
    [virtualId, { code: 'export const v = 1;' }],
    [helper, { importedIds: [] }],
    [entry, { importedIds: [virtualId, 'node:net', helper] }],
  ]);
  expect(computeQqSyncBuildId(root, entry, (id) => reordered.get(id) ?? null)).toBe(first);

  // 修改可达依赖或虚拟模块内容时必须生成新 buildId。
  writeFileSync(helper, 'export const version = 2;');
  const changedHelper = computeQqSyncBuildId(root, entry, (id) => graph.get(id) ?? null);
  expect(changedHelper).not.toBe(first);

  writeFileSync(helper, 'export const version = 1;');
  graph.set(virtualId, { code: 'export const v = 2;' });
  expect(computeQqSyncBuildId(root, entry, (id) => graph.get(id) ?? null)).not.toBe(first);

  // 入口缺失时显式报错，不生成空哈希。
  expect(() => computeQqSyncBuildId(root, entry, () => null)).toThrow('无法读取 qqSyncWorker');
});

it('readQqSyncBuildId 兼容 sha256 与旧 UUID，忽略占位符，expectedBuildId 在进程内固定', () => {
  const root = mkdtempSync(join(tmpdir(), 'qq-sync-expected-id-'));
  roots.push(root);
  const entry = join(root, 'qqSyncWorker.mjs');
  expect(readQqSyncBuildId(entry)).toBeUndefined();

  const sha = 'a'.repeat(64);
  writeFileSync(entry, `const __WEQ_QQ_SYNC_BUILD_ID__ = "${sha}";\nexport {};\n`);
  expect(readQqSyncBuildId(entry)).toBe(sha);

  const uuid = randomUUID();
  writeFileSync(entry, `const __WEQ_QQ_SYNC_BUILD_ID__ = "${uuid}";\nexport {};\n`);
  expect(readQqSyncBuildId(entry)).toBe(uuid);

  const placeholderContent = `const __WEQ_QQ_SYNC_BUILD_ID__ = "${QQ_SYNC_BUILD_ID_PLACEHOLDER}";\nexport {};\n`;
  writeFileSync(entry, placeholderContent);
  expect(readQqSyncBuildId(entry)).not.toBe(QQ_SYNC_BUILD_ID_PLACEHOLDER);
  expect(readQqSyncBuildId(entry)).toMatch(/^[a-f0-9]{64}$/);

  const previousGlobal = globalThis.__WEQ_QQ_SYNC_BUILD_ID__;
  try {
    // 优先使用主进程内置 buildId，不读取磁盘上被 watch 改写的新文件。
    globalThis.__WEQ_QQ_SYNC_BUILD_ID__ = 'b'.repeat(64);
    expect(resolveExpectedQqSyncBuildId(entry)).toBe('b'.repeat(64));

    // 未注入全局标识时仅首次读盘并缓存，后续磁盘覆写不改变期望值。
    delete globalThis.__WEQ_QQ_SYNC_BUILD_ID__;
    writeFileSync(entry, `const __WEQ_QQ_SYNC_BUILD_ID__ = "${sha}";\nexport {};\n`);
    expect(resolveExpectedQqSyncBuildId(entry)).toBe(sha);
    writeFileSync(entry, `const __WEQ_QQ_SYNC_BUILD_ID__ = "${'c'.repeat(64)}";\nexport {};\n`);
    expect(resolveExpectedQqSyncBuildId(entry)).toBe(sha);
  } finally {
    if (previousGlobal === undefined) delete globalThis.__WEQ_QQ_SYNC_BUILD_ID__;
    else globalThis.__WEQ_QQ_SYNC_BUILD_ID__ = previousGlobal;
  }
});

it('停用或应用退出关闭期间，并发 ensureQqSyncProxy 与 qqSyncRequestIfRunning 不会重新拉起孤儿代理', async () => {
  const { server: placeholder, port } = await occupyPort();
  await new Promise<void>((resolve) => placeholder.close(() => resolve()));
  const { root, configPath, supervisorPath, request, status, stopWorker, startWorker } =
    workerFixture(port, false, true);
  try {
    const firstSupervisor = await startWorker();
    await request({ op: 'set-enabled', enabled: true });
    expect(isQqSyncProxyEnabled(root)).toBe(true);

    // 停用与并发 ensureQqSyncProxy 同时发生时，等待控制操作落盘并拒绝，不拉起新进程。
    const disableExit = once(firstSupervisor, 'exit');
    const disablePromise = setQqSyncProxyEnabled(root, false);
    const ensureDuringDisable = ensureQqSyncProxy(root);
    await disablePromise;
    await expect(ensureDuringDisable).rejects.toThrow('QQ 代理已关闭');
    expect((await disableExit)[0]).toBe(0);
    expect(existsSync(supervisorPath)).toBe(false);
    expect(JSON.parse(readFileSync(configPath, 'utf8'))).toMatchObject({ enabled: false, port });
    await expect(status()).rejects.toThrow();

    // 代理未运行时 qqSyncRequestIfRunning 直接返回 undefined，不拉起后台进程。
    await expect(qqSyncRequestIfRunning(root, { op: 'status' })).resolves.toBeUndefined();
    expect(existsSync(supervisorPath)).toBe(false);

    // 模拟应用退出阶段 closing=true：关闭空闲代理后，即使 enabled 仍为 true 也不再自动拉起。
    const closing = workerFixture(port, false, true);
    try {
      const secondSupervisor = await closing.startWorker();
      await closing.request({ op: 'set-enabled', enabled: true });
      expect(isQqSyncProxyEnabled(closing.root)).toBe(true);
      const closingExit = once(secondSupervisor, 'exit');
      await expect(shutdownQqSyncIfIdle(closing.root, 1500, { closing: true })).resolves.toEqual({
        stopped: true,
        tunnels: 0,
      });
      expect((await closingExit)[0]).toBe(0);
      expect(existsSync(closing.supervisorPath)).toBe(false);
      await expect(ensureQqSyncProxy(closing.root)).rejects.toThrow('QQ 同步代理正在退出');
      expect(existsSync(closing.supervisorPath)).toBe(false);
    } finally {
      await closing.stopWorker();
    }
  } finally {
    await stopWorker();
  }
}, 20000);

it('慢分片超时先透传前段、尾段抵达后无重复且仍完成观察并恢复下一帧拦截', async () => {
  const root = mkdtempSync(join(tmpdir(), 'recall-fragment-timeout-'));
  roots.push(root);
  const journal = new RecallJournal(root);
  const proxy = new QqSyncProxy(journal, 40);
  proxies.push(proxy);
  let upstream!: Socket;
  const remote = createServer((socket) => {
    upstream = socket;
    sockets.push(socket);
  });
  servers.push(remote);
  remote.listen(0, '127.0.0.1');
  await once(remote, 'listening');
  await proxy.start(0);
  const port = ((proxy as unknown as { server: Server }).server.address() as { port: number }).port;
  proxy.setCredential({
    uin: '10001',
    selfUid: 'u_self',
    key: Buffer.alloc(16, 7).toString('hex'),
    generation: 'first',
  });
  const policy = { owner: 'source-timeout', enabled: true, block: true, all: true, targets: [] };
  proxy.setRecallPolicy('10001', 'first', policy);

  const client = connect(port, '127.0.0.1');
  sockets.push(client);
  const take = reader(client);
  await once(client, 'connect');
  client.write(`CONNECT 127.0.0.1:${(remote.address() as { port: number }).port} HTTP/1.1\r\n\r\n`);
  await take(Buffer.byteLength('HTTP/1.1 200 Connection Established\r\n\r\n'));

  const template = frame();
  upstream.write(template);
  expect(await take(template.length)).toEqual(template);

  // 发送慢分片前段，等待超时触发透传
  const slowRecall = frame(privateRecall());
  const head = slowRecall.subarray(0, 17);
  const tail = slowRecall.subarray(17);
  upstream.write(head);
  expect(await take(head.length)).toEqual(head);
  expect(proxy.status().recallError).toBe('推送分片等待超时，本帧已正常转发');

  // 尾段到达后走直通无重复，且 framer 保留缓冲仍能完成整帧观察与边界对齐
  upstream.write(tail);
  expect(await take(tail.length)).toEqual(tail);
  await vi.waitFor(() => {
    expect(new RecallJournal(root).take('source-timeout')).toHaveLength(1);
  });

  // 边界恢复后，下一条撤回帧重新回到完整帧拦截模式
  const nextRecall = frame(privateRecall());
  upstream.write(nextRecall);
  const lenHeader = await take(4);
  const filtered = Buffer.concat([lenHeader, await take(lenHeader.readUInt32BE() - 4)]);
  const decoded = parseServerPlain(parseServerFrame(filtered, Buffer.alloc(16, 7)).plain);
  expect(decoded.body.length).toBe(0);
});

it('上游半关闭在分片超时前清理定时器，超时后半关闭也不重复刷出缓冲', async () => {
  const root = mkdtempSync(join(tmpdir(), 'recall-fragment-end-'));
  roots.push(root);
  const journal = new RecallJournal(root);
  const proxy = new QqSyncProxy(journal, 50);
  proxies.push(proxy);
  const upstreams: Socket[] = [];
  const remote = createServer((socket) => {
    upstreams.push(socket);
    sockets.push(socket);
  });
  servers.push(remote);
  remote.listen(0, '127.0.0.1');
  await once(remote, 'listening');
  await proxy.start(0);
  const port = ((proxy as unknown as { server: Server }).server.address() as { port: number }).port;
  proxy.setCredential({
    uin: '10001',
    selfUid: 'u_self',
    key: Buffer.alloc(16, 7).toString('hex'),
    generation: 'first',
  });
  const policy = { owner: 'source-end', enabled: true, block: true, all: true, targets: [] };
  proxy.setRecallPolicy('10001', 'first', policy);

  async function openTunnel() {
    const client = connect(port, '127.0.0.1', { allowHalfOpen: true });
    sockets.push(client);
    const chunks: Buffer[] = [];
    client.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    await once(client, 'connect');
    const prevCount = upstreams.length;
    client.write(
      `CONNECT 127.0.0.1:${(remote.address() as { port: number }).port} HTTP/1.1\r\n\r\n`,
    );
    await vi.waitFor(() => expect(upstreams.length).toBeGreaterThan(prevCount));
    const upstream = upstreams[upstreams.length - 1]!;
    const reply = Buffer.from('HTTP/1.1 200 Connection Established\r\n\r\n');
    await vi.waitFor(() =>
      expect(Buffer.concat(chunks).length).toBeGreaterThanOrEqual(reply.length),
    );
    const template = frame();
    upstream.write(template);
    await vi.waitFor(() =>
      expect(Buffer.concat(chunks).length).toBeGreaterThanOrEqual(reply.length + template.length),
    );
    return { client, upstream, chunks, baseLen: reply.length + template.length };
  }

  // 场景 1：分片未超时前上游半关闭 -> 仅刷出一次，且后续不再触发分片超时写入已关闭连接
  const partial = frame(privateRecall()).subarray(0, 17);
  const c1 = await openTunnel();
  const c1Ended = once(c1.client, 'end');
  c1.upstream.write(partial);
  c1.upstream.end();
  await c1Ended;
  await new Promise((resolve) => setTimeout(resolve, 90));
  expect(Buffer.concat(c1.chunks).subarray(c1.baseLen)).toEqual(partial);
  expect(proxy.status().recallError).toBe('');

  // 场景 2：分片先超时透传，随后上游半关闭 -> 不重复写出同一批缓冲字节
  const c2 = await openTunnel();
  c2.upstream.write(partial);
  await vi.waitFor(() =>
    expect(Buffer.concat(c2.chunks).length).toBeGreaterThanOrEqual(c2.baseLen + partial.length),
  );
  expect(proxy.status().recallError).toBe('推送分片等待超时，本帧已正常转发');
  const c2Ended = once(c2.client, 'end');
  c2.upstream.end();
  await c2Ended;
  expect(Buffer.concat(c2.chunks).subarray(c2.baseLen)).toEqual(partial);
});

it('qqSyncWorker 静态依赖图不引入 @weq/db 桶、@weq/codec 或完整协议解码树', () => {
  const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
  const entry = fileURLToPath(new URL('../src/main/qq_sync/worker.ts', import.meta.url));
  const workspaceExports: Record<string, string> = {
    '@weq/service/atomic-write': join(repoRoot, 'packages/service/src/common/atomic_write.ts'),
    '@weq/db/qq-files': join(repoRoot, 'packages/db/src/qq_files.ts'),
    '@weqbot/protocol/qq-sync/proxy': join(
      repoRoot,
      'vendor/weqbot/packages/protocol/src/qq-sync/proxy.ts',
    ),
    '@weqbot/protocol/protobuf': join(repoRoot, 'vendor/weqbot/packages/protocol/src/protobuf.ts'),
  };
  const forbiddenSpecifiers = new Set([
    '@weq/db',
    '@weq/codec',
    '@weqbot/protocol',
    '@weqbot/protocol/qq-sync',
  ]);
  const visited = new Set<string>();
  const stack = [entry];
  const importPattern = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g;
  while (stack.length > 0) {
    const file = stack.pop()!;
    if (visited.has(file)) continue;
    visited.add(file);
    const source = readFileSync(file, 'utf8');
    for (const match of source.matchAll(importPattern)) {
      const spec = match[1]!;
      expect(forbiddenSpecifiers.has(spec), `${file} 不应引入宽桶 ${spec}`).toBe(false);
      if (spec.startsWith('node:') || spec === 'zod/v3') continue;
      if (workspaceExports[spec]) {
        stack.push(workspaceExports[spec]!);
        continue;
      }
      if (spec.startsWith('.')) {
        const base = resolve(dirname(file), spec);
        const target = existsSync(`${base}.ts`)
          ? `${base}.ts`
          : existsSync(join(base, 'index.ts'))
            ? join(base, 'index.ts')
            : base;
        stack.push(target);
      } else {
        throw new Error(`${file} 引入了未登记的外部依赖 ${spec}，请确认是否会污染代理 buildId`);
      }
    }
  }
  const normalized = [...visited].map((file) => file.replaceAll('\\', '/'));
  for (const path of normalized) {
    expect(path).not.toMatch(/packages\/db\/src\/index\.ts$/);
    expect(path).not.toMatch(/packages\/codec\//);
    expect(path).not.toMatch(/packages\/protocol\/src\/(push|msg|oidb|highway)\//);
  }
});

it('兼容版本存在活跃隧道时暂缓升级，空闲自动切换，强制升级与协议不兼容立即切换', async () => {
  const previousGlobal = globalThis.__WEQ_QQ_SYNC_BUILD_ID__;
  const proc = process as NodeJS.Process & { resourcesPath?: string };
  const previousResourcesPath = proc.resourcesPath;
  const fakeResources = mkdtempSync(join(tmpdir(), 'qq-sync-res-'));
  roots.push(fakeResources);
  const newBuildId = 'e'.repeat(64);
  const oldBuildId = 'a'.repeat(64);
  const stubDir = join(fakeResources, 'out', 'main');
  mkdirSync(stubDir, { recursive: true });
  // 最小桩 worker：支持 status/listen/SIGTERM，用于离线验证升级切换状态机。
  writeFileSync(
    join(stubDir, 'qqSyncWorker.mjs'),
    `const __WEQ_QQ_SYNC_BUILD_ID__ = "${newBuildId}";
import { createServer } from 'node:net';
import { readFileSync, unlinkSync } from 'node:fs';
const cfgPath = process.argv[process.argv.indexOf('--config') + 1];
const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
if (process.platform !== 'win32') { try { unlinkSync(cfg.socket); } catch {} }
const server = createServer((socket) => {
  let buf = '';
  socket.on('data', (chunk) => {
    buf += chunk.toString();
    if (!buf.includes('\\n')) return;
    const req = JSON.parse(buf.slice(0, buf.indexOf('\\n')));
    if (req.op === 'status') {
      socket.end(JSON.stringify({ ok: true, result: { running: true, enabled: true, tunnels: 0, accounts: [], delivered: 0, pid: process.pid, port: cfg.port, protocolVersion: ${QQ_SYNC_CONTROL_VERSION}, buildId: __WEQ_QQ_SYNC_BUILD_ID__ } }) + '\\n');
    } else if (req.op === 'listen') {
      socket.end(JSON.stringify({ ok: true, result: { port: cfg.port } }) + '\\n');
    } else {
      socket.end(JSON.stringify({ ok: true, result: true }) + '\\n');
    }
  });
});
server.listen(cfg.socket);
const stop = () => { server.close(() => { if (process.platform !== 'win32') { try { unlinkSync(cfg.socket); } catch {} } process.exit(0); }); };
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
`,
  );

  async function spawnOldStub(
    root: string,
    port: number,
    options: { protocolVersion: number; tunnels: number },
  ) {
    const dir = join(root, 'qq-client-sync');
    mkdirSync(dir, { recursive: true });
    const socket =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\weq-test-upgrade-${randomUUID()}`
        : join(root, 'c.sock');
    const config: SyncProxyConfig = { port, enabled: true, socket, token: 'test-token' };
    writeFileSync(join(dir, 'config.json'), JSON.stringify(config));
    const script = join(root, 'old-worker.mjs');
    const stateFile = join(root, 'tunnels.json');
    writeFileSync(stateFile, JSON.stringify({ tunnels: options.tunnels }));
    writeFileSync(
      script,
      `import { createServer } from 'node:net';
import { readFileSync, unlinkSync } from 'node:fs';
const cfg = ${JSON.stringify(config)};
const stateFile = ${JSON.stringify(stateFile)};
if (process.platform !== 'win32') { try { unlinkSync(cfg.socket); } catch {} }
const server = createServer((socket) => {
  let buf = '';
  socket.on('data', (chunk) => {
    buf += chunk.toString();
    if (!buf.includes('\\n')) return;
    const req = JSON.parse(buf.slice(0, buf.indexOf('\\n')));
    const { tunnels } = JSON.parse(readFileSync(stateFile, 'utf8'));
    if (req.op === 'status') {
      socket.end(JSON.stringify({ ok: true, result: { running: true, enabled: true, tunnels, accounts: tunnels > 0 ? ['10001'] : [], delivered: 0, pid: process.pid, port: cfg.port, protocolVersion: ${options.protocolVersion}, buildId: "${oldBuildId}" } }) + '\\n');
    } else {
      socket.end(JSON.stringify({ ok: true, result: { port: cfg.port } }) + '\\n');
    }
  });
});
server.listen(cfg.socket);
const stop = () => { server.close(() => { if (process.platform !== 'win32') { try { unlinkSync(cfg.socket); } catch {} } process.exit(0); }); };
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
`,
    );
    const child = spawn(process.execPath, [script], { stdio: 'ignore' });
    await vi.waitFor(() => requestProxy<SyncProxyStatus>(config, { op: 'status' }, 500), {
      timeout: 5000,
    });
    return {
      child,
      config,
      setTunnels: (t: number) => writeFileSync(stateFile, JSON.stringify({ tunnels: t })),
    };
  }

  const cleanupPids = new Set<number>();
  try {
    globalThis.__WEQ_QQ_SYNC_BUILD_ID__ = newBuildId;
    proc.resourcesPath = fakeResources;

    // 1) 协议兼容 + 存在活跃隧道：暂缓升级，复用旧进程，状态报告 upgradePending=true
    const root1 = mkdtempSync(join(tmpdir(), 'wq-defer-'));
    roots.push(root1);
    const old1 = await spawnOldStub(root1, 19081, {
      protocolVersion: QQ_SYNC_CONTROL_VERSION,
      tunnels: 1,
    });
    cleanupPids.add(old1.child.pid!);
    await ensureQqSyncProxy(root1);
    const deferredStatus = await qqSyncStatus(root1);
    expect(deferredStatus.pid).toBe(old1.child.pid);
    expect(deferredStatus.buildId).toBe(oldBuildId);
    expect(deferredStatus.upgradePending).toBe(true);

    // 2) 强制升级：即使仍有活跃隧道也立刻切换到新 buildId
    const old1Exit = once(old1.child, 'exit');
    await upgradeQqSyncProxy(root1);
    await old1Exit;
    const upgraded1 = await qqSyncStatus(root1);
    cleanupPids.add(upgraded1.pid);
    expect(upgraded1.pid).not.toBe(old1.child.pid);
    expect(upgraded1.buildId).toBe(newBuildId);
    expect(upgraded1.upgradePending).toBe(false);

    // 3) 兼容版本先暂缓，隧道归零后通过 upgradeQqSyncProxyIfIdle 自动升级（覆盖 QQ 退出离线窗口）
    const root2 = mkdtempSync(join(tmpdir(), 'wq-idle-'));
    roots.push(root2);
    const old2 = await spawnOldStub(root2, 19082, {
      protocolVersion: QQ_SYNC_CONTROL_VERSION,
      tunnels: 2,
    });
    cleanupPids.add(old2.child.pid!);
    await ensureQqSyncProxy(root2);
    expect((await qqSyncStatus(root2)).pid).toBe(old2.child.pid);
    await expect(upgradeQqSyncProxyIfIdle(root2)).resolves.toBe(false);

    old2.setTunnels(0);
    const old2Exit = once(old2.child, 'exit');
    await expect(upgradeQqSyncProxyIfIdle(root2)).resolves.toBe(true);
    await old2Exit;
    const upgraded2 = await qqSyncStatus(root2);
    cleanupPids.add(upgraded2.pid);
    expect(upgraded2.pid).not.toBe(old2.child.pid);
    expect(upgraded2.buildId).toBe(newBuildId);
    expect(upgraded2.upgradePending).toBe(false);
    // 已切换为最新版本后再次检查直接返回 false
    await expect(upgradeQqSyncProxyIfIdle(root2)).resolves.toBe(false);

    // 4) 协议不兼容：即使有活跃隧道也立刻升级
    const root3 = mkdtempSync(join(tmpdir(), 'wq-incompat-'));
    roots.push(root3);
    const old3 = await spawnOldStub(root3, 19083, {
      protocolVersion: QQ_SYNC_CONTROL_VERSION - 1,
      tunnels: 1,
    });
    cleanupPids.add(old3.child.pid!);
    const old3Exit = once(old3.child, 'exit');
    await ensureQqSyncProxy(root3);
    await old3Exit;
    const upgraded3 = await qqSyncStatus(root3);
    cleanupPids.add(upgraded3.pid);
    expect(upgraded3.pid).not.toBe(old3.child.pid);
    expect(upgraded3.buildId).toBe(newBuildId);
    expect(upgraded3.upgradePending).toBe(false);

    // 5) 缺少可执行新 worker 时强制升级直接报错，不杀掉正在运行的旧代理
    const root4 = mkdtempSync(join(tmpdir(), 'wq-missing-worker-'));
    roots.push(root4);
    const old4 = await spawnOldStub(root4, 19084, {
      protocolVersion: QQ_SYNC_CONTROL_VERSION,
      tunnels: 1,
    });
    cleanupPids.add(old4.child.pid!);
    const missingResources = mkdtempSync(join(tmpdir(), 'qq-sync-empty-res-'));
    roots.push(missingResources);
    proc.resourcesPath = missingResources;
    await expect(upgradeQqSyncProxy(root4)).rejects.toThrow('缺少可执行的 qqSyncWorker.mjs');
    const stillAlive = await requestProxy<SyncProxyStatus>(old4.config, { op: 'status' }, 500);
    expect(stillAlive.pid).toBe(old4.child.pid);
    expect(stillAlive.running).toBe(true);
  } finally {
    for (const pid of cleanupPids) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        /* 已退出 */
      }
    }
    if (previousGlobal === undefined) delete globalThis.__WEQ_QQ_SYNC_BUILD_ID__;
    else globalThis.__WEQ_QQ_SYNC_BUILD_ID__ = previousGlobal;
    proc.resourcesPath = previousResourcesPath;
  }
}, 20000);
