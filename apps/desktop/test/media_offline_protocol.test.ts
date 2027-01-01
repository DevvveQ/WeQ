// @vitest-environment node
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import {
  MediaDownloadService,
  type AccountConfigService,
  type ExternalRkeySource,
} from '@weq/service';
import { handleMediaRequest } from '../src/main/media_protocol';
import { chatImageResponse } from '../src/main/chat_image_response';
import { MEDIA_REASON_HEADER, MEDIA_STATE_HEADER } from '../src/shared/media_placeholder';
import { setupImageWorker } from './support/image-worker';

setupImageWorker();

const state = vi.hoisted(() => ({
  accountIsStatic: false,
  mediaDownload: undefined as MediaDownloadService | undefined,
}));

vi.mock('../src/main/context/app_context', () => ({
  getAppContext: () => ({
    accountIsStatic: state.accountIsStatic,
    services: {
      fileSearch: { findFile: async () => ({ source: null, thumb: null }) },
      mediaDownload: state.mediaDownload,
    },
    bootstrap: {
      userConfig: {
        getSharedPreference: () => ({ dataSaverMode: 'never' }),
        getSettings: () => ({}),
      },
    },
  }),
}));

const roots: string[] = [];
afterEach(async () => {
  state.accountIsStatic = false;
  state.mediaDownload = undefined;
  vi.unstubAllGlobals();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

it('未启用 QQ 在线能力时返回 offline + online-disabled，省流量模式也不误导点击加载', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weq-offline-disabled-'));
  roots.push(root);
  state.mediaDownload = new MediaDownloadService(
    { getRecord: () => null } as unknown as AccountConfigService,
    root,
    undefined,
    () => false,
  );
  const res = await handleMediaRequest(
    new Request('weq-media://pic?t=1&name=x.jpg&token=tok1&v=thumb&ds=1'),
  );
  expect(res.status).toBe(404);
  expect(res.headers.get(MEDIA_STATE_HEADER)).toBe('offline');
  expect(res.headers.get(MEDIA_REASON_HEADER)).toBe('online-disabled');
});

it('静态备份账号无本地缓存且无外部 rkey 时返回 offline + static', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weq-offline-static-'));
  roots.push(root);
  state.accountIsStatic = true;
  const disabledExternal: ExternalRkeySource = {
    resolveRkeys: async () => [],
    isEnabled: () => false,
  };
  state.mediaDownload = new MediaDownloadService(
    { getRecord: () => null } as unknown as AccountConfigService,
    root,
    disabledExternal,
    () => true,
  );
  const res = await handleMediaRequest(
    new Request('weq-media://pic?t=1&name=x.jpg&token=tok-static&v=thumb'),
  );
  expect(res.status).toBe(404);
  expect(res.headers.get(MEDIA_STATE_HEADER)).toBe('offline');
  expect(res.headers.get(MEDIA_REASON_HEADER)).toBe('static');
});

it('在线模式但无本机有效 rkey 且未启用外部 rkey 时返回 offline + no-rkey', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weq-offline-norkey-'));
  roots.push(root);
  const disabledExternal: ExternalRkeySource = {
    resolveRkeys: async () => [],
    isEnabled: () => false,
  };
  state.mediaDownload = new MediaDownloadService(
    { getRecord: () => ({ rkeys: [] }) } as unknown as AccountConfigService,
    root,
    disabledExternal,
    () => true,
  );
  const res = await handleMediaRequest(
    new Request('weq-media://pic?t=1&name=x.jpg&token=tok-norkey&v=thumb'),
  );
  expect(res.status).toBe(404);
  expect(res.headers.get(MEDIA_STATE_HEADER)).toBe('offline');
  expect(res.headers.get(MEDIA_REASON_HEADER)).toBe('no-rkey');
});

it('拥有有效 rkey 且实际联网下载失败时返回普通 404（不误标为 offline）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weq-online-failed-'));
  roots.push(root);
  const futureSec = Math.floor(Date.now() / 1000) + 3600;
  state.mediaDownload = new MediaDownloadService(
    {
      getRecord: () => ({
        rkeys: [{ type: 20, rkey: '&rkey=valid', createTime: futureSec - 60, ttlSeconds: 7200 }],
      }),
    } as unknown as AccountConfigService,
    root,
    undefined,
    () => true,
  );
  const fetchMock = vi.fn(async () => new Response(null, { status: 404 }));
  vi.stubGlobal('fetch', fetchMock);
  const res = await handleMediaRequest(
    new Request('weq-media://pic?t=1&name=x.jpg&token=tok-fail&scene=group&v=thumb'),
  );
  expect(res.status).toBe(404);
  expect(res.headers.has(MEDIA_STATE_HEADER)).toBe(false);
  expect(fetchMock).toHaveBeenCalled();
});

it('静态备份账号即使同时开启省流量模式也直接返回 offline + static，不误导点击加载', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weq-offline-static-ds-'));
  roots.push(root);
  state.accountIsStatic = true;
  const disabledExternal: ExternalRkeySource = {
    resolveRkeys: async () => [],
    isEnabled: () => false,
  };
  state.mediaDownload = new MediaDownloadService(
    { getRecord: () => null } as unknown as AccountConfigService,
    root,
    disabledExternal,
    () => true,
  );
  const res = await handleMediaRequest(
    new Request('weq-media://pic?t=1&name=x.jpg&token=tok-static-ds&v=thumb&ds=1'),
  );
  expect(res.status).toBe(404);
  expect(res.headers.get(MEDIA_STATE_HEADER)).toBe('offline');
  expect(res.headers.get(MEDIA_REASON_HEADER)).toBe('static');
});

it('chatImageResponse 无法安全预览时返回 unsafe-preview 响应头与支持深色模式的矢量回退图', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weq-unsafe-preview-'));
  roots.push(root);
  const broken = join(root, 'broken.png');
  await writeFile(broken, Buffer.from('not-an-image'));
  const res = await chatImageResponse(broken);
  expect(res.status).toBe(200);
  expect(res.headers.get('Content-Type')).toContain('image/svg+xml');
  expect(res.headers.get(MEDIA_STATE_HEADER)).toBe('unsafe-preview');
  const svg = await res.text();
  expect(svg).toContain('prefers-color-scheme: dark');
  expect(svg).toContain('图片无法安全预览');
});
