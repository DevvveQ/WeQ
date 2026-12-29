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
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { MediaCacheService } from '@weq/service';
import watchFaces from '../../../resources/emoji/watch_faces.json';
import {
  RESOURCE_PRIVILEGED_SCHEME,
  handleResourceRequest,
} from '../src/main/resource_protocol.ts';
import { handleRequest } from '../src/main/web/http.ts';

const onlineStatusMock = vi.hoisted(() => ({
  iconUrlFor: vi.fn(async () => ''),
  fetchMock: vi.fn(),
  bootstrap: undefined as { avatarCache: unknown } | undefined,
  services: undefined as
    | { onlineStatus?: { iconUrlFor: (...args: unknown[]) => Promise<string> } }
    | undefined,
}));
vi.mock('@weq/network', () => ({
  networkFetch: (...args: unknown[]) => onlineStatusMock.fetchMock(...args),
}));
vi.mock('../src/main/context/app_context', () => ({
  getAppContext: () => ({
    bootstrap: onlineStatusMock.bootstrap,
    ...(onlineStatusMock.services ? { services: onlineStatusMock.services } : {}),
  }),
}));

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
  for (const faceId of [
    '46',
    '53',
    '62',
    '72',
    '90',
    '91',
    '148',
    '443',
    '504',
    '516',
    '517',
    '520',
    '534',
  ]) {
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

test('随包补齐的手表 QQ 系统表情在 apng 与 png 路径均可离线返回 PNG', async () => {
  assert.equal(watchFaces.length, 37);
  for (const { id } of watchFaces) {
    for (const variant of ['apng', 'png'] as const) {
      const response = await handleResourceRequest(
        new Request(`weq-asset://emoji/${id}/${variant}/${id}.png`),
      );
      assert.equal(response.status, 200, `watch face ${id} (${variant})`);
      assert.equal(response.headers.get('cache-control'), 'public, max-age=86400');
      assert.match(response.headers.get('content-type') ?? '', /^image\/png/);
    }
  }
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

test('在线状态图标：随包图标直接返回，缺失图标按配置 URL 下载并写入缓存', async () => {
  const cacheRoot = mkdtempSync(join(tmpdir(), 'weq-online-status-cache-'));
  try {
    const cache = new MediaCacheService({
      cacheDir: (subdir: string) => {
        const dir = join(cacheRoot, subdir);
        mkdirSync(dir, { recursive: true });
        return dir;
      },
    } as never);
    onlineStatusMock.bootstrap = { avatarCache: cache };
    onlineStatusMock.services = {
      onlineStatus: { iconUrlFor: (...args: unknown[]) => onlineStatusMock.iconUrlFor(...args) },
    } as never;
    onlineStatusMock.iconUrlFor
      .mockReset()
      .mockImplementation(async (name: string) =>
        name === 'custom@2x.png'
          ? 'https://static-res.qq.com/static-res/online_status/custom@2x.png'
          : '',
      );
    onlineStatusMock.fetchMock.mockReset().mockResolvedValue(
      new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
        status: 200,
        headers: { 'content-type': 'image/png' },
      }),
    );

    const bundled = await handleResourceRequest(
      new Request('weq-asset://onlinestatus/study_3x.png'),
    );
    expect(bundled.status).toBe(200);
    expect(bundled.headers.get('content-type')).toMatch(/^image\/png/);
    expect(onlineStatusMock.fetchMock).not.toHaveBeenCalled();

    const downloaded = await handleResourceRequest(
      new Request('weq-asset://onlinestatus/custom@2x.png'),
    );
    expect(downloaded.status).toBe(200);
    expect(downloaded.headers.get('content-type')).toBe('image/png');
    expect(onlineStatusMock.fetchMock).toHaveBeenCalledWith(
      'https://static-res.qq.com/static-res/online_status/custom@2x.png',
      expect.any(Object),
    );
    const dir = join(cacheRoot, 'onlinestatus');
    const names = readdirSync(dir);
    expect(names.some((name) => /^[0-9a-f]{40}\.png$/.test(name))).toBe(true);
    expect(readFileSync(join(dir, names[0]!))[0]).toBe(0x89);

    onlineStatusMock.fetchMock.mockClear();
    const cached = await handleResourceRequest(
      new Request('weq-asset://onlinestatus/custom@2x.png'),
    );
    expect(cached.status).toBe(200);
    expect(onlineStatusMock.fetchMock).not.toHaveBeenCalled();
  } finally {
    onlineStatusMock.bootstrap = undefined;
    onlineStatusMock.services = undefined;
    rmSync(cacheRoot, { recursive: true, force: true });
  }
});

test('在线状态图标：未知文件名或非白名单域名返回 404', async () => {
  onlineStatusMock.bootstrap = {
    avatarCache: {
      cacheDir: () => '/tmp',
      getLocal: async () => null,
    },
  };
  onlineStatusMock.services = {
    onlineStatus: { iconUrlFor: (...args: unknown[]) => onlineStatusMock.iconUrlFor(...args) },
  } as never;
  onlineStatusMock.iconUrlFor.mockReset().mockResolvedValue('https://evil.example/x.png');
  try {
    const badHost = await handleResourceRequest(new Request('weq-asset://onlinestatus/evil.png'));
    expect(badHost.status).toBe(404);
    const unknown = await handleResourceRequest(
      new Request('weq-asset://onlinestatus/no-such-file.png'),
    );
    expect(unknown.status).toBe(404);
  } finally {
    onlineStatusMock.bootstrap = undefined;
    onlineStatusMock.services = undefined;
  }
});

test('群荣誉图标：走 MediaCacheService 磁盘缓存，离线回退本地旧图，非法或未知 ID 返回 404', async () => {
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  const getMock = vi.fn().mockResolvedValue({
    data: pngBytes,
    contentType: 'image/png',
    fromCache: false,
  });
  const getLocalMock = vi.fn().mockResolvedValue({
    data: pngBytes,
    contentType: 'image/png',
    fromCache: true,
  });
  onlineStatusMock.bootstrap = {
    avatarCache: {
      cacheDir: () => '/tmp',
      get: getMock,
      getLocal: getLocalMock,
    },
  };
  try {
    const ok = await handleResourceRequest(new Request('weq-asset://grouphonor/2.png'));
    expect(ok.status).toBe(200);
    expect(ok.headers.get('content-type')).toBe('image/png');
    expect(ok.headers.get('cache-control')).toBe('private, max-age=86400');
    const etag = ok.headers.get('etag');
    expect(etag).toBeTruthy();
    expect(getMock).toHaveBeenCalledWith(
      'https://qq-ecommerce.cdn-go.cn/url/latest/defaultmode/qqgroup/9165/qecommerce_group_groupflame1_0_small.png',
      'grouphonor',
    );
    expect(getLocalMock).not.toHaveBeenCalled();

    const notModified = await handleResourceRequest(
      new Request('weq-asset://grouphonor/2.png', { headers: { 'if-none-match': etag! } }),
    );
    expect(notModified.status).toBe(304);

    const head = await handleResourceRequest(
      new Request('weq-asset://grouphonor/2.png', { method: 'HEAD' }),
    );
    expect(head.status).toBe(200);
    expect(head.headers.get('content-length')).toBe(String(pngBytes.byteLength));
    expect(await head.text()).toBe('');

    // 上游失败（如离线）时自动回退本地缓存
    getMock.mockRejectedValueOnce(new Error('offline'));
    const offline = await handleResourceRequest(new Request('weq-asset://grouphonor/2.png'));
    expect(offline.status).toBe(200);
    expect(getLocalMock).toHaveBeenCalledWith(
      'https://qq-ecommerce.cdn-go.cn/url/latest/defaultmode/qqgroup/9165/qecommerce_group_groupflame1_0_small.png',
      'grouphonor',
    );

    const unknown = await handleResourceRequest(new Request('weq-asset://grouphonor/999.png'));
    expect(unknown.status).toBe(404);
    for (const invalid of [
      'weq-asset://grouphonor/..%2f2.png',
      'weq-asset://grouphonor/nested/2.png',
      'weq-asset://grouphonor/2.svg',
      'weq-asset://grouphonor/%E0%A4%A.png',
    ]) {
      const res = await handleResourceRequest(new Request(invalid));
      expect(res.status).toBe(404);
    }
  } finally {
    onlineStatusMock.bootstrap = undefined;
  }
});
