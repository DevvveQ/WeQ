// @vitest-environment node
/**
 * `weq-asset://` 的 CORS 回归测试。
 *
 * dev 模式下渲染页是 `http://localhost:5173`，浮屏挂件的 `fullscreen.json`
 * 通过 CORS-mode 的 fetch 读取。协议既要在特权声明里开启 `corsEnabled`，
 * 也要在响应里带回 `Access-Control-Allow-Origin`，否则 Chromium 会未等请求
 * 落到 handler 就报 "blocked by CORS policy"。
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import { gunzipSync } from 'node:zlib';
import { test, vi } from 'vitest';
import {
  RESOURCE_PRIVILEGED_SCHEME,
  handleResourceRequest,
} from '../src/main/resource_protocol.ts';
import { handleRequest } from '../src/main/web/http.ts';

vi.mock('../src/main/context/app_context', () => ({ getAppContext: () => ({}) }));

test('资源协议被注册为支持 CORS 的特权协议', () => {
  assert.equal(RESOURCE_PRIVILEGED_SCHEME.privileges.corsEnabled, true);
});

test('浮屏挂件 JSON 经协议读取时带跨源头', async () => {
  const response = await handleResourceRequest(
    new Request('weq-asset://dress/screen/11/fullscreen.json'),
  );

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('access-control-allow-origin'), '*');
  assert.equal(response.headers.get('cache-control'), 'no-cache');
  assert.match(response.headers.get('content-type') ?? '', /^application\/json/);
  assert.ok((await response.json()) as object);
});

test('资源 404 同样带跨源头', async () => {
  const response = await handleResourceRequest(new Request('weq-asset://missing/file.json'));

  assert.equal(response.status, 404);
  assert.equal(response.headers.get('access-control-allow-origin'), '*');
});

test('缺少按账号资源时，补回的经典表情仍返回 PNG', async () => {
  const response = await handleResourceRequest(new Request('weq-asset://emoji/54/apng/54.png'));
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /^image\/png/);
});

test('随包补齐的 QFace 与手Q 表情静态图可按同一路径返回', async () => {
  for (const faceId of ['62', '72', '90', '91', '148', '443', '504', '517', '520', '534']) {
    const response = await handleResourceRequest(
      new Request(`weq-asset://emoji/${faceId}/apng/${faceId}.png`),
    );
    assert.equal(response.status, 200, `face ${faceId}`);
    assert.match(response.headers.get('content-type') ?? '', /^image\/png/);
  }
});

test('静态表情资源返回强缓存头并支持 ETag 304 复验', async () => {
  const first = await handleResourceRequest(new Request('weq-asset://emoji/54/apng/54.png'));
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('cache-control'), 'public, max-age=86400');
  const etag = first.headers.get('etag');
  assert.ok(etag);

  const revalidated = await handleResourceRequest(
    new Request('weq-asset://emoji/54/apng/54.png', {
      headers: { 'if-none-match': etag },
    }),
  );
  assert.equal(revalidated.status, 304);
  assert.equal(revalidated.headers.get('cache-control'), 'public, max-age=86400');
});

test('静态轻图路径 emoji/<id>/png/<id>.png 自动回退随包经典图并保留强缓存', async () => {
  const response = await handleResourceRequest(new Request('weq-asset://emoji/54/png/54.png'));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'public, max-age=86400');
  assert.match(response.headers.get('content-type') ?? '', /^image\/png/);
});

test('Web 端 /_asset JSON 资源在客户端支持 gzip 时透明压缩返回', async () => {
  const rawRes = await handleResourceRequest(
    new Request('weq-asset://dress/screen/11/fullscreen.json'),
  );
  const rawBytes = Buffer.from(await rawRes.arrayBuffer());
  assert.ok(rawBytes.byteLength >= 1024);

  const server = http.createServer((req, res) => {
    void handleRequest(req, res, {
      publicDir: process.cwd(),
      auth: {
        login: async () => true,
        logout: () => {},
        isAuthed: () => true,
      },
      trpc: (_req, r) => r.end(),
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const res = await new Promise<{
      status: number;
      headers: http.IncomingHttpHeaders;
      body: Buffer;
    }>((resolve, reject) => {
      const req = http.get(
        `http://127.0.0.1:${addr.port}/_asset/dress/screen/11/fullscreen.json`,
        { headers: { 'accept-encoding': 'gzip' } },
        (incoming) => {
          const chunks: Buffer[] = [];
          incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
          incoming.on('end', () =>
            resolve({
              status: incoming.statusCode ?? 0,
              headers: incoming.headers,
              body: Buffer.concat(chunks),
            }),
          );
        },
      );
      req.on('error', reject);
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers['content-encoding'], 'gzip');
    assert.match(String(res.headers.vary ?? ''), /Accept-Encoding/i);
    assert.ok(res.body.byteLength < rawBytes.byteLength);
    assert.deepEqual(gunzipSync(res.body), rawBytes);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
