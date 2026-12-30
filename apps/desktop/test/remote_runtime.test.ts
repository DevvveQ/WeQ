// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import type { spawn, ChildProcessWithoutNullStreams } from 'node:child_process';
import { tokenHash } from '../src/main/remote/pairing';
import { RemoteRuntime } from '../src/main/remote/runtime';
import {
  normalizeTailscaleProxyUrl,
  parseChromiumProxyResult,
} from '../src/shared/remote_bootstrap';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

describe('远程服务的故障关闭', () => {
  it('恢复连接开关和模式逐项生效，配对与网络身份原样保留', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'weq-reset-remote-'));
    const claims = [
      {
        id: '11111111-1111-4111-8111-111111111111',
        name: '合成手机',
        tokenHash: 'a'.repeat(64),
        approvedAt: 1,
        lastSeenAt: 2,
        scope: 'web:access',
      },
    ];
    const path = join(dir, 'devices.json');
    writeFileSync(
      path,
      JSON.stringify({
        enabled: true,
        mode: 'tailscale',
        tailscaleEnabled: true,
        networkIdentity: 'network-123',
        claims,
      }),
    );
    const runtime = new RemoteRuntime();
    runtime.configure({ helper: process.execPath, stateDir: dir });
    try {
      await runtime.restorePreferences(['remoteMode']);
      expect(runtime.preferences()).toEqual({ enabled: true, mode: 'lan', tailscaleEnabled: true });
      await runtime.restorePreferences(['remoteEnabled', 'tailscaleEnabled']);
      expect(runtime.preferences()).toEqual({
        enabled: false,
        mode: 'lan',
        tailscaleEnabled: false,
      });
      expect(runtime.overviewStatus()).toEqual({
        state: 'off',
        pairedCount: 1,
        pendingCount: 0,
        lastSeenAt: 2,
      });
      expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({
        claims,
        networkIdentity: 'network-123',
      });
      await runtime.restorePreferences(['remoteAccess']);
      expect(runtime.overviewStatus().pairedCount).toBe(0);
      expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({
        enabled: false,
        mode: 'lan',
        tailscaleEnabled: false,
        defaultAccountConfigId: null,
        claims: [],
      });
    } finally {
      runtime.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('启动期间关闭 Remote，不再创建 Web 入口或启动网络助手', async () => {
    const launch = vi.fn();
    const web = vi.fn();
    const runtime = new RemoteRuntime(launch as typeof spawn);
    const dir = mkdtempSync(join(tmpdir(), 'weq-cancel-runtime-'));
    runtime.configure({ helper: process.execPath, stateDir: dir, web });
    try {
      const starting = runtime.start();
      runtime.stop(true);
      await starting;
      expect(web).not.toHaveBeenCalled();
      expect(launch).not.toHaveBeenCalled();
      expect(runtime.status().enabled).toBe(false);
      await runtime.resume();
      expect(web).not.toHaveBeenCalled();
    } finally {
      runtime.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('共享页面准备失败时不启动网络助手，失败后仍可重试', async () => {
    const launch = vi.fn();
    const web = vi.fn(() => {
      throw new Error('Web 页面尚未构建');
    });
    const runtime = new RemoteRuntime(launch as typeof spawn);
    const dir = mkdtempSync(join(tmpdir(), 'weq-missing-web-'));
    runtime.configure({ helper: process.execPath, stateDir: dir, web });
    try {
      await expect(runtime.start()).rejects.toThrow('Web 页面尚未构建');
      await expect(runtime.start()).rejects.toThrow('Web 页面尚未构建');
      expect(web).toHaveBeenCalledTimes(2);
      expect(launch).not.toHaveBeenCalled();
      expect(runtime.status().enabled).toBe(false);
    } finally {
      runtime.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('WeQ 专用 Tailscale 独立启停，局域网入口与已配对设备不被重启', async () => {
    const children: ChildProcessWithoutNullStreams[] = [];
    const launch = vi.fn(() => {
      const child = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        stdin: new PassThrough(),
        exitCode: null,
        kill: vi.fn(function (this: EventEmitter) {
          this.emit('exit', 0);
          return true;
        }),
      }) as unknown as ChildProcessWithoutNullStreams;
      children.push(child);
      return child;
    });
    const runtime = new RemoteRuntime(launch as typeof spawn);
    const dir = mkdtempSync(join(tmpdir(), 'weq-dual-runtime-'));
    runtime.configure({ helper: process.execPath, stateDir: dir });
    const send = async (child: ChildProcessWithoutNullStreams, event: object) => {
      child.stdout.emit('data', Buffer.from(`${JSON.stringify(event)}\n`));
      await setImmediate();
    };
    try {
      await runtime.start();
      await send(children[0], {
        state: 'online',
        addresses: ['https://192.168.1.8:7691', 'https://100.64.0.99:7691'],
        fingerprint: 'f'.repeat(64),
      });
      expect(runtime.status().network.addresses).toEqual([
        'https://192.168.1.8:7691',
        'https://100.64.0.99:7691',
      ]);
      await runtime.setTailscaleEnabled(true);
      expect(launch).toHaveBeenCalledTimes(2);
      expect(children[0].kill).not.toHaveBeenCalled();
      await send(children[1], { state: 'online', address: 'http://100.64.0.10:7691' });
      expect(runtime.status().network.addresses).toEqual([
        'https://192.168.1.8:7691',
        'https://100.64.0.10:7692',
        'https://100.64.0.99:7691',
      ]);
      const multi = new URL((await runtime.invite()).pairingURL);
      expect(multi.searchParams.get('v')).toBe('4');
      expect(multi.searchParams.getAll('endpoint')).toEqual([
        'https://192.168.1.8:7691',
        'https://100.64.0.10:7692',
        'https://100.64.0.99:7691',
        'http://100.64.0.10:7691',
      ]);
      expect(
        new URL(
          (await runtime.invite({ authKey: `tskey-auth-${'k'.repeat(40)}` })).pairingURL,
        ).searchParams.get('v'),
      ).toBe('4');
      const lanInvite = await runtime.invite({ endpoint: 'https://192.168.1.8:7691' });
      const lanSecret = new URL(lanInvite.pairingURL).searchParams.get('invitation')!;
      await runtime.setTailscaleEnabled(false);
      expect(runtime.status().invitationExpiresAt).toBe(lanInvite.expiresAt);
      const lanClaim = runtime.pairing.claim({
        invitation: lanSecret,
        name: '局域网手机',
        tokenHash: tokenHash('d'.repeat(64)),
      });
      expect(runtime.status().pending.some((row) => row.id === lanClaim.id)).toBe(true);
      expect(children[1].kill).toHaveBeenCalledOnce();
      expect(children[0].kill).not.toHaveBeenCalled();
      expect(runtime.status().enabled).toBe(true);
      expect(runtime.status().network.addresses).toEqual([
        'https://192.168.1.8:7691',
        'https://100.64.0.99:7691',
      ]);
      await expect(runtime.invite({ authKey: `tskey-auth-${'k'.repeat(40)}` })).rejects.toThrow(
        'Tailscale',
      );
    } finally {
      runtime.stop();
      for (const child of children) {
        child.stdout.destroy();
        child.stderr.destroy();
        child.stdin.destroy();
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('没有辅助程序时拒绝启动，不生成邀请或假报在线', async () => {
    const runtime = new RemoteRuntime();
    expect(runtime.status().available).toBe(false);
    await expect(runtime.start()).rejects.toThrow('尚未安装');
    await expect(runtime.invite()).rejects.toThrow('请先完成网络登录');
    expect(runtime.status().enabled).toBe(false);
    expect(runtime.status().network.state).toBe('offline');
    runtime.stop();
    runtime.stop();
    expect(runtime.status().devices).toEqual([]);
  });

  it('辅助程序异常退出会关闭监听，但保留长期设备授权', async () => {
    const events = new EventEmitter();
    const child = Object.assign(events, {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      stdin: new PassThrough(),
      kill: () => true,
    }) as unknown as ChildProcessWithoutNullStreams;
    const tailscaleChild = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      stdin: new PassThrough(),
      kill: () => true,
    }) as unknown as ChildProcessWithoutNullStreams;
    let launches = 0;
    let backend = '';
    const launch = ((_path: string, args: string[]) => {
      backend = args[args.indexOf('--backend') + 1]!;
      return launches++ === 0 ? child : tailscaleChild;
    }) as typeof spawn;
    const runtime = new RemoteRuntime(launch);
    const dir = mkdtempSync(join(tmpdir(), 'weq-runtime-'));
    runtime.configure({ helper: process.execPath, stateDir: dir });
    await runtime.setMode('tailscale');
    try {
      await runtime.start();
      expect(runtime.status().network.state).toBe('starting');
      child.stdout.emit(
        'data',
        Buffer.from(
          `${JSON.stringify({ state: 'online', addresses: ['https://192.168.1.8:7691', 'https://100.64.0.20:7691'], fingerprint: 'f'.repeat(64) })}\n`,
        ),
      );
      await setImmediate();
      tailscaleChild.stdout.emit(
        'data',
        Buffer.from(`${JSON.stringify({ state: 'online', address: 'http://100.64.0.10:7691' })}\n`),
      );
      await setImmediate();
      expect(runtime.status().network.state).toBe('online');
      const invite = await runtime.invite({
        authKey: `tskey-auth-${'j'.repeat(40)}`,
        singleUseConfirmed: true,
      });
      const pairingURL = new URL(invite.pairingURL);
      expect(pairingURL.protocol).toBe('weq-remote:');
      expect(pairingURL.searchParams.getAll('endpoint')).toContain('http://100.64.0.10:7691');
      expect(invite.qr).toMatch(/^data:image\/png;base64,/);
      const authKey = `tskey-auth-${'k'.repeat(40)}`;
      await expect(
        runtime.invite({ authKey: 'tskey-api-invalid', singleUseConfirmed: true }),
      ).rejects.toThrow();
      const local = new URL((await runtime.invite({ mode: 'lan' })).pairingURL);
      expect(local.searchParams.getAll('endpoint')).toEqual(['https://192.168.1.8:7691']);
      const existing = new URL((await runtime.invite({ mode: 'existing' })).pairingURL);
      const directAddresses = [
        'https://192.168.1.8:7691',
        'https://100.64.0.10:7692',
        'https://100.64.0.20:7691',
      ];
      expect(existing.searchParams.getAll('endpoint')).toEqual(directAddresses);
      expect(existing.searchParams.has('authKey')).toBe(false);
      const bootstrap = await runtime.invite({ mode: 'tailscale', authKey });
      const bootstrapURL = new URL(bootstrap.pairingURL);
      expect(bootstrapURL.searchParams.get('v')).toBe('4');
      expect(bootstrapURL.searchParams.getAll('endpoint')).toEqual([
        ...directAddresses,
        'http://100.64.0.10:7691',
      ]);
      expect(bootstrapURL.searchParams.get('authKey')).toBe(authKey);
      expect(bootstrapURL.searchParams.get('expiresAt')).toBe(String(bootstrap.expiresAt));
      expect(JSON.stringify(runtime.status())).not.toContain(authKey);
      expect(() =>
        runtime.pairing.claim({
          invitation: pairingURL.searchParams.get('invitation')!,
          name: '旧邀请',
          tokenHash: tokenHash('b'.repeat(64)),
        }),
      ).toThrow();
      const request = runtime.pairing.claim({
        invitation: bootstrapURL.searchParams.get('invitation')!,
        name: '手机',
        tokenHash: tokenHash('a'.repeat(64)),
        scope: 'web:access',
      });
      runtime.pairing.decide(request.id, true);
      expect(runtime.status().devices).toHaveLength(1);
      expect((await fetch(`${backend}/v1/status`)).status).toBe(401);
      const readStatus = () =>
        fetch(`${backend}/v1/status`, {
          headers: { Authorization: `Bearer ${'a'.repeat(64)}` },
        }).then((response) => response.json());
      expect(await readStatus()).toHaveProperty('connectionRoutes', {
        endpoints: [...directAddresses, 'http://100.64.0.10:7691'],
        fingerprint: 'f'.repeat(64),
      });
      child.stdout.write(
        `${JSON.stringify({ state: 'online', addresses: ['https://192.168.2.9:7691'], fingerprint: 'f'.repeat(64) })}\n`,
      );
      await setImmediate();
      expect(await readStatus()).toHaveProperty('connectionRoutes.endpoints', [
        'https://192.168.2.9:7691',
        'https://100.64.0.10:7692',
        'http://100.64.0.10:7691',
      ]);
      const disconnected = vi.fn();
      runtime.pairing.watchWeb('a'.repeat(64), disconnected);
      await runtime.setMode('existing');
      expect(disconnected).not.toHaveBeenCalled();
      const direct = new URL(
        (await runtime.invite({ endpoint: 'https://100.64.0.10:7692' })).pairingURL,
      );
      expect(direct.searchParams.get('v')).toBe('3');
      expect(direct.searchParams.get('fingerprint')).toBe('f'.repeat(64));
      expect(direct.searchParams.has('authKey')).toBe(false);
      child.emit('exit', 1);
      expect(runtime.status().enabled).toBe(false);
      expect(runtime.status().network.state).toBe('error');
      expect(runtime.status().devices).toHaveLength(1);
    } finally {
      runtime.stop();
      child.stdout.destroy();
      child.stderr.destroy();
      child.stdin.destroy();
      tailscaleChild.stdout.destroy();
      tailscaleChild.stderr.destroy();
      tailscaleChild.stdin.destroy();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('辅助程序未就绪时点击启动 Tailscale 必须报错，就绪后可重试', async () => {
    const children: ChildProcessWithoutNullStreams[] = [];
    const launch = vi.fn(() => {
      const child = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        stdin: new PassThrough(),
        exitCode: null,
        kill: vi.fn(function (this: EventEmitter) {
          this.emit('exit', 0);
          return true;
        }),
      }) as unknown as ChildProcessWithoutNullStreams;
      children.push(child);
      return child;
    });
    const runtime = new RemoteRuntime(launch as typeof spawn);
    const dir = mkdtempSync(join(tmpdir(), 'weq-tailscale-error-'));
    runtime.configure({ helper: process.execPath, stateDir: dir });
    const send = async (child: ChildProcessWithoutNullStreams, event: object) => {
      child.stdout.emit('data', Buffer.from(`${JSON.stringify(event)}\n`));
      await setImmediate();
    };
    try {
      await runtime.start();
      await send(children[0], { state: 'login' });
      await expect(runtime.setTailscaleEnabled(true)).rejects.toThrow('尚未就绪');
      expect(launch).toHaveBeenCalledTimes(1);
      // fingerprint 未上报时状态继续展示局域网侧，不假报 Tailscale 已启动。
      expect(runtime.status().network.state).toBe('login');
      await send(children[0], {
        state: 'online',
        addresses: ['https://192.168.1.8:7691'],
        fingerprint: 'f'.repeat(64),
      });
      await runtime.setTailscaleEnabled(true);
      expect(launch).toHaveBeenCalledTimes(2);
    } finally {
      runtime.stop();
      for (const child of children) {
        child.stdout.destroy();
        child.stderr.destroy();
        child.stdin.destroy();
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('透传系统代理、自定义代理与首选 DERP 区域，且仅重启 Tailscale 辅助进程', async () => {
    expect(parseChromiumProxyResult('PROXY 127.0.0.1:7890; DIRECT')).toBe('http://127.0.0.1:7890');
    expect(parseChromiumProxyResult('HTTPS proxy.example:8443')).toBe('https://proxy.example:8443');
    expect(parseChromiumProxyResult('DIRECT')).toBeUndefined();
    expect(parseChromiumProxyResult('DIRECT; PROXY 127.0.0.1:7890')).toBeUndefined();
    expect(parseChromiumProxyResult('SOCKS5 127.0.0.1:1080')).toBeUndefined();
    expect(() => normalizeTailscaleProxyUrl('socks5://127.0.0.1:1080')).toThrow();
    expect(() => normalizeTailscaleProxyUrl('http://user:pass@127.0.0.1:7890')).toThrow();

    const children: ChildProcessWithoutNullStreams[] = [];
    const launch = vi.fn(() => {
      const child = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        stdin: new PassThrough(),
        exitCode: null,
        kill: vi.fn(function (this: EventEmitter) {
          this.emit('exit', 0);
          return true;
        }),
      }) as unknown as ChildProcessWithoutNullStreams;
      children.push(child);
      return child;
    });
    const resolveSystemProxy = vi.fn(async () => 'PROXY 127.0.0.1:7890; DIRECT');
    const runtime = new RemoteRuntime(launch as typeof spawn);
    const dir = mkdtempSync(join(tmpdir(), 'weq-tailscale-options-'));
    runtime.configure({ helper: process.execPath, stateDir: dir, resolveSystemProxy });
    try {
      await runtime.start();
      children[0].stdout.emit(
        'data',
        Buffer.from(
          `${JSON.stringify({
            state: 'online',
            addresses: ['https://192.168.1.8:7691'],
            fingerprint: 'f'.repeat(64),
          })}\n`,
        ),
      );
      await setImmediate();
      await runtime.setTailscaleEnabled(true);
      expect(resolveSystemProxy).toHaveBeenCalledTimes(1);
      expect(launch.mock.calls[1]?.[1]).toEqual(
        expect.arrayContaining([
          '--proxy-mode',
          'system',
          '--system-proxy',
          'http://127.0.0.1:7890',
        ]),
      );

      await runtime.setTailscaleOptions({
        proxyMode: 'custom',
        proxyUrl: 'http://127.0.0.1:17890/',
        preferredDerp: 20,
      });
      expect(launch).toHaveBeenCalledTimes(3);
      expect(children[0].kill).not.toHaveBeenCalled();
      expect(children[1].kill).toHaveBeenCalledTimes(1);
      expect(launch.mock.calls[2]?.[1]).toEqual(
        expect.arrayContaining([
          '--proxy-mode',
          'custom',
          '--proxy-url',
          'http://127.0.0.1:17890',
          '--prefer-derp',
          '20',
        ]),
      );

      children[2].stdout.emit(
        'data',
        Buffer.from(
          `${JSON.stringify({
            state: 'online',
            address: 'http://100.79.178.98:7691',
            relay: 'hkg',
            proxyMode: 'custom',
            proxyTarget: '127.0.0.1:17890',
            preferredDerp: 20,
            derpRegions: [{ id: 20, code: 'hkg', name: 'Hong Kong' }],
          })}\n`,
        ),
      );
      await setImmediate();
      expect(runtime.status()).toMatchObject({
        tailscaleProxyMode: 'custom',
        tailscaleProxyUrl: 'http://127.0.0.1:17890',
        tailscalePreferredDerp: 20,
        network: {
          relay: 'hkg',
          proxyMode: 'custom',
          proxyTarget: '127.0.0.1:17890',
          preferredDerp: 20,
          derpRegions: [{ id: 20, code: 'hkg', name: 'Hong Kong' }],
        },
      });

      // 辅助进程退出前上报的具体错误消息不应被通用停止文案覆写。
      children[2].stdout.emit(
        'data',
        Buffer.from(`${JSON.stringify({ state: 'error', error: '代理地址无效。' })}\n`),
      );
      await setImmediate();
      children[2].emit('exit', 1);
      children[2].emit('close', 1);
      expect(runtime.status().network).toMatchObject({ state: 'error', error: '代理地址无效。' });
    } finally {
      runtime.stop();
      for (const child of children) {
        child.stdout.destroy();
        child.stderr.destroy();
        child.stdin.destroy();
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('系统代理异步解析期间修改选项不会用旧快照拉起辅助进程', async () => {
    const children: ChildProcessWithoutNullStreams[] = [];
    const launch = vi.fn(() => {
      const child = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        stdin: new PassThrough(),
        exitCode: null,
        kill: vi.fn(function (this: EventEmitter) {
          this.emit('exit', 0);
          return true;
        }),
      }) as unknown as ChildProcessWithoutNullStreams;
      children.push(child);
      return child;
    });
    let releaseProxy!: (value: string) => void;
    const resolveSystemProxy = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          releaseProxy = resolve;
        }),
    );
    const runtime = new RemoteRuntime(launch as typeof spawn);
    const dir = mkdtempSync(join(tmpdir(), 'weq-tailscale-race-'));
    runtime.configure({ helper: process.execPath, stateDir: dir, resolveSystemProxy });
    try {
      await runtime.start();
      children[0].stdout.emit(
        'data',
        Buffer.from(
          `${JSON.stringify({
            state: 'online',
            addresses: ['https://192.168.1.8:7691'],
            fingerprint: 'f'.repeat(64),
          })}\n`,
        ),
      );
      await setImmediate();
      const enabling = runtime.setTailscaleEnabled(true);
      await setImmediate();
      await runtime.setTailscaleOptions({ proxyMode: 'off', preferredDerp: 7 });
      releaseProxy('PROXY 127.0.0.1:7890');
      await enabling;
      expect(launch).toHaveBeenCalledTimes(2);
      expect(launch.mock.calls[1]?.[1]).toEqual(
        expect.arrayContaining(['--proxy-mode', 'off', '--prefer-derp', '7']),
      );
    } finally {
      runtime.stop();
      for (const child of children) {
        child.stdout.destroy();
        child.stderr.destroy();
        child.stdin.destroy();
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('修改局域网端口会等待新监听就绪；端口占用失败时回滚并恢复原端口，不中断 Tailscale', async () => {
    const children: ChildProcessWithoutNullStreams[] = [];
    const launch = vi.fn(() => {
      const child = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        stdin: new PassThrough(),
        exitCode: null,
        kill: vi.fn(function (this: EventEmitter) {
          this.emit('exit', 0);
          return true;
        }),
      }) as unknown as ChildProcessWithoutNullStreams;
      children.push(child);
      return child;
    });
    const runtime = new RemoteRuntime(launch as typeof spawn);
    const dir = mkdtempSync(join(tmpdir(), 'weq-lan-port-'));
    runtime.configure({ helper: process.execPath, stateDir: dir });
    const send = async (child: ChildProcessWithoutNullStreams, event: object) => {
      child.stdout.emit('data', Buffer.from(`${JSON.stringify(event)}\n`));
      await setImmediate();
    };
    try {
      expect(runtime.status().lanPort).toBe(7691);
      await runtime.setLanPort(8691);
      expect(runtime.status().lanPort).toBe(8691);
      expect(JSON.parse(readFileSync(join(dir, 'devices.json'), 'utf8'))).toMatchObject({
        lanPort: 8691,
      });
      await runtime.start();
      expect(launch.mock.calls[0]?.[1]).toEqual(expect.arrayContaining(['--lan-port', '8691']));
      await send(children[0], {
        state: 'online',
        addresses: ['https://192.168.1.8:8691'],
        fingerprint: 'f'.repeat(64),
      });
      await runtime.setTailscaleEnabled(true);
      expect(launch).toHaveBeenCalledTimes(2);
      const oldInvite = await runtime.invite({ mode: 'lan' });
      expect(runtime.status().invitationExpiresAt).toBe(oldInvite.expiresAt);

      // 场景 1：切换到占用端口 9691，辅助进程退出后才冲刷错误行 -> setLanPort 抛具体错误，自动回滚并重启原端口 8691，Remote 与 Tailscale 均保持在线。
      const failingChange = runtime.setLanPort(9691).then(
        () => null,
        (err: unknown) => err,
      );
      await setImmediate();
      expect(runtime.status().invitationExpiresAt).toBeNull();
      expect(launch).toHaveBeenCalledTimes(3);
      expect(children[0].kill).toHaveBeenCalledOnce();
      expect(children[1].kill).not.toHaveBeenCalled();
      expect(launch.mock.calls[2]?.[1]).toEqual(expect.arrayContaining(['--lan-port', '9691']));
      children[2].emit('exit', 1);
      await send(children[2], {
        state: 'error',
        error: '端口 9691 无法监听，可能已被占用或没有权限。',
      });
      await setImmediate();
      expect(launch).toHaveBeenCalledTimes(4);
      expect(launch.mock.calls[3]?.[1]).toEqual(expect.arrayContaining(['--lan-port', '8691']));
      await send(children[3], {
        state: 'online',
        addresses: ['https://192.168.1.8:8691'],
        fingerprint: 'f'.repeat(64),
      });
      const failure = await failingChange;
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toBe('端口 9691 无法监听，可能已被占用或没有权限。');
      expect(runtime.status().enabled).toBe(true);
      expect(runtime.status().lanPort).toBe(8691);
      expect(children[1].kill).not.toHaveBeenCalled();
      expect(JSON.parse(readFileSync(join(dir, 'devices.json'), 'utf8'))).toMatchObject({
        lanPort: 8691,
      });
      expect(runtime.status().network.addresses).toEqual(['https://192.168.1.8:8691']);

      // 场景 2：切换到可用端口 9692，等新 helper 上报 online 后才 resolve。
      let resolved = false;
      const succeedingChange = runtime.setLanPort(9692).then(() => {
        resolved = true;
      });
      await setImmediate();
      expect(resolved).toBe(false);
      expect(launch).toHaveBeenCalledTimes(5);
      expect(launch.mock.calls[4]?.[1]).toEqual(expect.arrayContaining(['--lan-port', '9692']));
      await send(children[4], {
        state: 'online',
        addresses: ['https://192.168.1.8:9692'],
        fingerprint: 'f'.repeat(64),
      });
      await succeedingChange;
      expect(resolved).toBe(true);
      expect(runtime.status().lanPort).toBe(9692);
      expect(runtime.status().network.addresses).toEqual(['https://192.168.1.8:9692']);
      expect(children[1].kill).not.toHaveBeenCalled();
    } finally {
      runtime.stop();
      for (const child of children) {
        child.stdout.destroy();
        child.stderr.destroy();
        child.stdin.destroy();
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Windows 上先关闭 stdin 留出优雅退出窗口，再在超时后强杀辅助进程', async () => {
    const platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    const children: ChildProcessWithoutNullStreams[] = [];
    let autoExitOnStdinEnd = true;
    const launch = vi.fn(() => {
      const stdin = new PassThrough();
      const child = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        stdin,
        exitCode: null as number | null,
        kill: vi.fn(function (this: EventEmitter & { exitCode: number | null }) {
          this.exitCode = 0;
          this.emit('exit', 0);
          return true;
        }),
      }) as unknown as ChildProcessWithoutNullStreams;
      if (autoExitOnStdinEnd) {
        stdin.once('finish', () => {
          setTimeout(() => {
            (child as unknown as { exitCode: number | null }).exitCode = 0;
            child.emit('exit', 0);
          }, 15);
        });
      }
      children.push(child);
      return child;
    });
    const runtime = new RemoteRuntime(launch as typeof spawn);
    const dir = mkdtempSync(join(tmpdir(), 'weq-win32-graceful-'));
    runtime.configure({ helper: process.execPath, stateDir: dir });
    try {
      // 场景 1：辅助进程在收到 stdin EOF 后于宽限期内自行退出，不触发强杀。
      await runtime.start();
      await runtime.shutdown();
      expect(children[0].kill).not.toHaveBeenCalled();

      // 场景 2：辅助进程忽略 stdin EOF 时，300ms 宽限期后兜底调用 kill() 结束进程。
      autoExitOnStdinEnd = false;
      await runtime.start();
      await runtime.shutdown();
      expect(children[1].kill).toHaveBeenCalledOnce();
    } finally {
      platformSpy.mockRestore();
      runtime.stop();
      for (const child of children) {
        child.stdout.destroy();
        child.stderr.destroy();
        child.stdin.destroy();
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
