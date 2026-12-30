import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { connect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  createHttpTransport,
  networkFetch,
  clearSourceHealth,
  downloadSources,
  orderSources,
  recordSourceHealth,
  setNetworkTransport,
  withNetworkTransport,
  resolveDownloadSources,
} from '../src/index';

const tempDirs: string[] = [];

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  setNetworkTransport();
  clearSourceHealth();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createSelfSignedCert(): { key: string; cert: string } {
  const dir = mkdtempSync(join(tmpdir(), 'weq-net-cert-'));
  tempDirs.push(dir);
  const keyPath = join(dir, 'key.pem');
  const certPath = join(dir, 'cert.pem');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-keyout',
      keyPath,
      '-out',
      certPath,
      '-days',
      '1',
      '-subj',
      '/CN=127.0.0.1',
    ],
    { stdio: 'ignore' },
  );
  return {
    key: readFileSync(keyPath, 'utf8'),
    cert: readFileSync(certPath, 'utf8'),
  };
}
it('宿主与请求作用域注入保留完整请求参数', async () => {
  const transport = vi.fn<typeof fetch>(async () => new Response('host'));
  setNetworkTransport(transport);
  const init = {
    method: 'POST',
    body: new Uint8Array([1, 2]),
    headers: { Cookie: 'fixture', Range: 'bytes=2-' },
  };
  await networkFetch('https://fixture.invalid', init);
  expect(transport).toHaveBeenCalledWith('https://fixture.invalid', init);
  const other = vi.fn<typeof fetch>(async () => new Response('scoped'));
  expect(
    await withNetworkTransport(other, async () =>
      (await networkFetch('https://fixture.invalid')).text(),
    ),
  ).toBe('scoped');
  expect(await (await networkFetch('https://fixture.invalid')).text()).toBe('host');
});
it('只为明确 GitHub Release 资产扩展镜像，不代理业务接口', () => {
  expect(
    downloadSources('https://github.com/weq-devs/WeQ/releases/download/v2.7.2/file').length,
  ).toBeGreaterThan(3);
  expect(downloadSources('https://api.github.com/repos/weq-devs/WeQ/releases')).toHaveLength(1);
  expect(downloadSources('https://modelscope.cn/file')).toHaveLength(1);
  recordSourceHealth('https://second.invalid/file', true);
  expect(orderSources(['https://first.invalid/file', 'https://second.invalid/file'])[0]).toContain(
    'second',
  );
});
it('冷启动仅探测三个源，取消其余响应并复用成功源', async () => {
  const transport = vi.fn<typeof fetch>(async () => new Response('data'));
  setNetworkTransport(transport);
  const sources = ['a', 'b', 'c', 'd'].map((host) => `https://${host}.invalid/file`);
  await resolveDownloadSources(sources);
  expect(transport).toHaveBeenCalledTimes(3);
  await resolveDownloadSources(sources);
  expect(transport).toHaveBeenCalledTimes(3);
});
it('环境代理与 NO_PROXY 通过实际 HTTP 隧道验证', async () => {
  let tunnels = 0;
  const origin = createServer(async (request, response) => {
    if (request.method !== 'POST') {
      response.end('origin');
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    response.setHeader('content-type', 'application/json');
    response.end(
      JSON.stringify({
        body: Buffer.concat(chunks).toString('hex'),
        cookie: request.headers.cookie,
        authorization: request.headers.authorization,
      }),
    );
  });
  const proxy = createServer((clientReq, clientRes) => {
    tunnels++;
    const target = new URL(clientReq.url!);
    const upstreamReq = httpRequest(
      {
        hostname: target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        method: clientReq.method,
        headers: clientReq.headers,
      },
      (upstreamRes) => {
        clientRes.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(clientRes);
      },
    );
    upstreamReq.on('error', () => clientRes.destroy());
    clientReq.pipe(upstreamReq);
  });
  proxy.on('connect', (request, socket, head) => {
    tunnels++;
    const [host, port] = request.url!.split(':');
    const upstream = connect(Number(port), host, () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      socket.pipe(upstream);
      upstream.pipe(socket);
    });
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
    socket.on('close', () => upstream.destroy());
  });
  await new Promise<void>((resolve) => origin.listen(0, '127.0.0.1', resolve));
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const originPort = (origin.address() as import('node:net').AddressInfo).port;
  const proxyPort = (proxy.address() as import('node:net').AddressInfo).port;
  try {
    vi.stubEnv('HTTP_PROXY', `http://127.0.0.1:${proxyPort}`);
    vi.stubEnv('http_proxy', undefined);
    vi.stubEnv('https_proxy', undefined);
    vi.stubEnv('no_proxy', undefined);
    vi.stubEnv('NO_PROXY', 'localhost');
    expect(await (await networkFetch(`http://127.0.0.1:${originPort}`)).text()).toBe('origin');
    expect(tunnels).toBe(1);
    expect(
      await (
        await networkFetch(`http://127.0.0.1:${originPort}`, {
          method: 'POST',
          headers: { Cookie: 'fixture=1', Authorization: 'Bearer fixture', 'Content-Length': '3' },
          body: new Uint8Array([0, 1, 255]),
        })
      ).json(),
    ).toEqual({ body: '0001ff', cookie: 'fixture=1', authorization: 'Bearer fixture' });
    const beforeBypass = tunnels;
    expect(await (await networkFetch(`http://localhost:${originPort}`)).text()).toBe('origin');
    expect(tunnels).toBe(beforeBypass);
  } finally {
    origin.closeAllConnections();
    proxy.closeAllConnections();
    origin.close();
    proxy.close();
  }
});
it('NO_PROXY 在 undici@8 中区分通配子域与顶域，支持端口规则并随环境变量刷新', async () => {
  let proxied = 0;
  const origin = createServer((_request, response) => {
    response.end('origin');
  });
  const proxy = createServer((clientReq, clientRes) => {
    proxied += 1;
    const target = new URL(clientReq.url!);
    const upstreamReq = httpRequest(
      {
        hostname: target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        method: clientReq.method,
        headers: clientReq.headers,
      },
      (upstreamRes) => {
        clientRes.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(clientRes);
      },
    );
    upstreamReq.on('error', () => clientRes.destroy());
    clientReq.pipe(upstreamReq);
  });
  await new Promise<void>((resolve) => origin.listen(0, '127.0.0.1', resolve));
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const originPort = (origin.address() as AddressInfo).port;
  const proxyPort = (proxy.address() as AddressInfo).port;
  const otherPort = originPort === 65535 ? 65534 : originPort + 1;
  try {
    vi.stubEnv('HTTP_PROXY', `http://127.0.0.1:${proxyPort}`);
    vi.stubEnv('http_proxy', undefined);
    vi.stubEnv('https_proxy', undefined);
    vi.stubEnv('no_proxy', undefined);

    // undici@8：`*.localhost` 仅匹配子域、不匹配顶域 `localhost`。
    vi.stubEnv('NO_PROXY', '*.localhost');
    expect(await (await networkFetch(`http://localhost:${originPort}`)).text()).toBe('origin');
    expect(proxied).toBe(1);

    // `.localhost` 匹配顶域与子域，且修改 NO_PROXY 后会刷新缓存代理。
    vi.stubEnv('NO_PROXY', '.localhost');
    expect(await (await networkFetch(`http://localhost:${originPort}`)).text()).toBe('origin');
    expect(proxied).toBe(1);

    // `host:port` 仅对指定端口直连，其他端口继续走代理。
    vi.stubEnv('NO_PROXY', `127.0.0.1:${originPort}`);
    expect(await (await networkFetch(`http://127.0.0.1:${originPort}`)).text()).toBe('origin');
    expect(proxied).toBe(1);

    vi.stubEnv('NO_PROXY', `127.0.0.1:${otherPort}`);
    expect(await (await networkFetch(`http://127.0.0.1:${originPort}`)).text()).toBe('origin');
    expect(proxied).toBe(2);
  } finally {
    origin.closeAllConnections();
    proxy.closeAllConnections();
    origin.close();
    proxy.close();
  }
});
it('UndiciHttpTransport 在 allowH2 启用时经 HTTPS_PROXY 透明回退 HTTP/1.1 并遵循 NO_PROXY 直连', async () => {
  const { key, cert } = createSelfSignedCert();
  const seenVersions: string[] = [];
  const origin = createHttpsServer({ key, cert }, (req, res) => {
    seenVersions.push(req.httpVersion);
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(req.url ?? '');
  });
  let tunnels = 0;
  const proxy = createServer();
  proxy.on('connect', (request, socket, head) => {
    tunnels += 1;
    const [host, port] = String(request.url ?? '').split(':');
    const upstream = connect(Number(port), host || '127.0.0.1', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      socket.pipe(upstream);
      upstream.pipe(socket);
    });
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
    socket.on('close', () => upstream.destroy());
  });
  await new Promise<void>((resolve) => origin.listen(0, '127.0.0.1', resolve));
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const originPort = (origin.address() as AddressInfo).port;
  const proxyPort = (proxy.address() as AddressInfo).port;
  const transport = createHttpTransport({
    allowH2: true,
    respectEnvProxy: true,
    connect: { rejectUnauthorized: false },
  });
  try {
    vi.stubEnv('HTTPS_PROXY', `http://127.0.0.1:${proxyPort}`);
    vi.stubEnv('https_proxy', undefined);
    vi.stubEnv('no_proxy', undefined);
    vi.stubEnv('NO_PROXY', undefined);

    const proxiedRes = await transport.request({
      url: `https://127.0.0.1:${originPort}/via-proxy`,
    });
    expect(proxiedRes.status).toBe(200);
    expect(proxiedRes.body.toString('utf8')).toBe('/via-proxy');
    expect(tunnels).toBe(1);

    vi.stubEnv('NO_PROXY', '127.0.0.1');
    const directRes = await transport.request({
      url: `https://127.0.0.1:${originPort}/direct`,
    });
    expect(directRes.status).toBe(200);
    expect(directRes.body.toString('utf8')).toBe('/direct');
    expect(tunnels).toBe(1);
    expect(seenVersions).toEqual(['1.1', '1.1']);
  } finally {
    transport.dispose();
    origin.closeAllConnections();
    proxy.closeAllConnections();
    origin.close();
    proxy.close();
  }
});
