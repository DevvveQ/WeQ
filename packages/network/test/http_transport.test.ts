import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import http2 from 'node:http2';
import net, { type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliCompressSync, deflateSync, gzipSync, zstdCompressSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createHttpTransport,
  HttpTransportError,
  UndiciHttpTransport,
} from '../src/http_transport';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createSelfSignedCert(): { key: string; cert: string } {
  const dir = mkdtempSync(join(tmpdir(), 'weq-h2-cert-'));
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

describe('UndiciHttpTransport', () => {
  it('默认启用 allowH2 并通过 ALPN 协商 HTTP/2（h2），原样保留多条 Set-Cookie', async () => {
    const { key, cert } = createSelfSignedCert();
    let seenHttpVersion = '';
    let seenUserAgent = '';
    const server = http2.createSecureServer({ key, cert, allowHTTP1: true }, (req, res) => {
      seenHttpVersion = req.httpVersion;
      seenUserAgent = String(req.headers['user-agent'] ?? '');
      res.writeHead(200, {
        'content-type': 'application/json',
        'set-cookie': [
          'sid=h2-sid-1; Domain=wx.mail.qq.com; Path=/; Secure; HttpOnly',
          'qm_device_id=h2-dev-1; Domain=mail.qq.com; Path=/; Secure',
        ],
      });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;

    const transport = new UndiciHttpTransport({
      allowH2: true,
      respectEnvProxy: false,
      connect: { rejectUnauthorized: false },
    });
    try {
      const response = await transport.request({
        url: `https://127.0.0.1:${port}/login/login`,
        method: 'POST',
        headers: { 'User-Agent': 'WeQ-H2-Test/1.0' },
        body: 'a=1',
      });
      expect(response.status).toBe(200);
      expect(seenHttpVersion).toBe('2.0');
      expect(seenUserAgent).toBe('WeQ-H2-Test/1.0');
      expect(response.setCookies).toEqual([
        'sid=h2-sid-1; Domain=wx.mail.qq.com; Path=/; Secure; HttpOnly',
        'qm_device_id=h2-dev-1; Domain=mail.qq.com; Path=/; Secure',
      ]);
      expect(JSON.parse(response.body.toString('utf8'))).toEqual({ ok: true });
    } finally {
      transport.dispose();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('不自动跟随 302 重定向，支持 gzip/deflate/br/zstd 解压并执行解压后大小上限', async () => {
    const payload = Buffer.from('hello-qq-mail-compression-check-'.repeat(20));
    const server = http.createServer((req, res) => {
      if (req.url === '/redirect') {
        res.writeHead(302, {
          location: 'https://wx.mail.qq.com/next',
          'set-cookie': 'step=1; Path=/; Secure; HttpOnly',
        });
        res.end();
        return;
      }
      if (req.url === '/gzip') {
        res.writeHead(200, { 'content-encoding': 'gzip' });
        res.end(gzipSync(payload));
        return;
      }
      if (req.url === '/deflate') {
        res.writeHead(200, { 'content-encoding': 'deflate' });
        res.end(deflateSync(payload));
        return;
      }
      if (req.url === '/br') {
        res.writeHead(200, { 'content-encoding': 'br' });
        res.end(brotliCompressSync(payload));
        return;
      }
      if (req.url === '/zstd') {
        res.writeHead(200, { 'content-encoding': 'zstd' });
        res.end(zstdCompressSync(payload));
        return;
      }
      if (req.url === '/bomb') {
        res.writeHead(200, { 'content-encoding': 'gzip' });
        res.end(gzipSync(Buffer.alloc(4096, 0x41)));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;

    const transport = createHttpTransport({ respectEnvProxy: false });
    try {
      const redirect = await transport.request({ url: `http://127.0.0.1:${port}/redirect` });
      expect(redirect.status).toBe(302);
      expect(redirect.location).toBe('https://wx.mail.qq.com/next');
      expect(redirect.setCookies).toEqual(['step=1; Path=/; Secure; HttpOnly']);

      for (const path of ['/gzip', '/deflate', '/br', '/zstd']) {
        const res = await transport.request({ url: `http://127.0.0.1:${port}${path}` });
        expect(res.status).toBe(200);
        expect(res.body.equals(payload)).toBe(true);
      }

      await expect(
        transport.request({
          url: `http://127.0.0.1:${port}/bomb`,
          maxResponseBytes: 512,
        }),
      ).rejects.toMatchObject({
        name: 'HttpTransportError',
        kind: 'response-too-large',
      });
    } finally {
      transport.dispose();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('配置 HTTPS_PROXY 时经 EnvHttpProxyAgent 仍透传 allowH2 与连接选项协商 HTTP/2', async () => {
    const { key, cert } = createSelfSignedCert();
    let seenHttpVersion = '';
    const upstream = http2.createSecureServer({ key, cert, allowHTTP1: true }, (req, res) => {
      seenHttpVersion = req.httpVersion;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ proxied: true }));
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const upstreamPort = (upstream.address() as AddressInfo).port;

    let tunnelCount = 0;
    const proxyServer = http.createServer();
    proxyServer.on('connect', (req, clientSocket, head) => {
      tunnelCount += 1;
      const [host, portStr] = String(req.url ?? '').split(':');
      const targetSocket = net.connect(Number(portStr), host || '127.0.0.1', () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length > 0) targetSocket.write(head);
        targetSocket.pipe(clientSocket);
        clientSocket.pipe(targetSocket);
      });
      targetSocket.on('error', () => clientSocket.destroy());
      clientSocket.on('error', () => targetSocket.destroy());
    });
    await new Promise<void>((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
    const proxyPort = (proxyServer.address() as AddressInfo).port;

    const prevHttpsProxy = process.env.HTTPS_PROXY;
    const prevLowerHttpsProxy = process.env.https_proxy;
    const prevNoProxy = process.env.NO_PROXY;
    const prevLowerNoProxy = process.env.no_proxy;
    process.env.HTTPS_PROXY = `http://127.0.0.1:${proxyPort}`;
    delete process.env.https_proxy;
    delete process.env.NO_PROXY;
    delete process.env.no_proxy;

    const transport = new UndiciHttpTransport({
      allowH2: true,
      respectEnvProxy: true,
      connect: { rejectUnauthorized: false },
    });
    try {
      const response = await transport.request({
        url: `https://127.0.0.1:${upstreamPort}/proxy-h2`,
        method: 'GET',
      });
      expect(response.status).toBe(200);
      expect(tunnelCount).toBe(1);
      expect(seenHttpVersion).toBe('2.0');
      expect(JSON.parse(response.body.toString('utf8'))).toEqual({ proxied: true });
    } finally {
      transport.dispose();
      if (prevHttpsProxy === undefined) delete process.env.HTTPS_PROXY;
      else process.env.HTTPS_PROXY = prevHttpsProxy;
      if (prevLowerHttpsProxy === undefined) delete process.env.https_proxy;
      else process.env.https_proxy = prevLowerHttpsProxy;
      if (prevNoProxy === undefined) delete process.env.NO_PROXY;
      else process.env.NO_PROXY = prevNoProxy;
      if (prevLowerNoProxy === undefined) delete process.env.no_proxy;
      else process.env.no_proxy = prevLowerNoProxy;
      proxyServer.closeAllConnections?.();
      await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  it('AbortSignal 与 dispose 会取消请求并抛出 cancelled 错误', async () => {
    const server = http.createServer((_req, _res) => {
      // 刻意挂起，验证取消行为。
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;

    const transport = createHttpTransport({ respectEnvProxy: false });
    try {
      const controller = new AbortController();
      const pending = transport.request({
        url: `http://127.0.0.1:${port}/hang`,
        signal: controller.signal,
      });
      controller.abort();
      await expect(pending).rejects.toBeInstanceOf(HttpTransportError);
      await expect(pending).rejects.toMatchObject({ kind: 'cancelled' });

      transport.dispose();
      await expect(
        transport.request({ url: `http://127.0.0.1:${port}/hang` }),
      ).rejects.toMatchObject({ kind: 'cancelled' });
    } finally {
      transport.dispose();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
