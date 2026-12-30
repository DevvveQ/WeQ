// @vitest-environment node
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import sharp from 'sharp';
import { chatpicRelPaths } from '@weq/service';
import { UNKNOWN_NETWORK } from '@weq/service/data-saver';
import { updateTransferPolicy } from '@weq/service/transfer-policy';
import { handleMediaRequest } from '../src/main/media_protocol';
import { setupImageWorker } from './support/image-worker';

setupImageWorker();
const state = vi.hoisted(() => ({
  services: {} as object,
  root: '',
  chatpicRoot: '',
  managed: vi.fn(),
}));
vi.mock('../src/main/context/app_context', () => ({
  getAppContext: () => ({
    services: state.services,
    bootstrap: {
      userConfig: {
        cacheDir: () => state.root,
        getSettings: () => ({ externalChatpic: { enabled: true, dir: state.chatpicRoot } }),
      },
    },
  }),
  requirePlatform: () => ({}),
}));
vi.mock('@weq/service', async (original) => ({
  ...(await original<typeof import('@weq/service')>()),
  downloadUrlToFile: async () => ({ ok: false, reason: 'synthetic' }),
  managedMediaDownload: state.managed,
}));
afterEach(() => {
  updateTransferPolicy('auto', UNKNOWN_NETWORK);
  if (state.root) rmSync(state.root, { recursive: true, force: true });
  state.chatpicRoot = '';
  state.managed.mockReset();
  if (vi.isMockFunction(console.error)) console.error.mockRestore();
});
it('保存读取缓存期间切换来源，后续元素查找不能进入新来源', async () => {
  state.root = mkdtempSync(join(tmpdir(), 'weq-protocol-binding-'));
  const lookup = vi.fn(async () => ({
    kind: 'group',
    elements: [{ kind: 'video', fileToken: 'other-source-token' }],
  }));
  const newer = { msgs: { getRawElements: lookup } };
  const resolve = vi.fn(async () => 'https://synthetic.invalid/video');
  const original = {
    fileSearch: {
      findFile: async () => {
        state.services = newer;
        return { source: null, thumb: null };
      },
    },
    mediaUrl: { resolveVideoUrl: resolve },
  };
  state.services = original;
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const response = await handleMediaRequest(
    new Request('weq-media://video?t=1&name=video.mp4&token=old-token&msgId=41&conv=123'),
    () => {
      if (state.services !== original) throw new Error('来源已切换');
    },
  );
  expect(response.ok).toBe(false);
  expect(lookup).not.toHaveBeenCalled();
  expect(resolve).not.toHaveBeenCalled();
});

it('图片协议将旧消息 MD5 交给文件查找，缩略图和原图分别返回', async () => {
  state.root = mkdtempSync(join(tmpdir(), 'weq-protocol-pic-'));
  const source = join(state.root, 'source.png');
  const thumb = join(state.root, 'thumb.jpg');
  writeFileSync(source, 'synthetic original');
  // 使用真实的合成 JPEG；缩略图安全策略不再把无法解码的文本原样返回。
  writeFileSync(
    thumb,
    await sharp({ create: { width: 40, height: 20, channels: 3, background: '#336699' } })
      .jpeg()
      .toBuffer(),
  );
  const findFile = vi.fn(async () => ({ source, thumb }));
  state.services = { fileSearch: { findFile } };
  const md5 = '1234567890abcdef1234567890abcdef';
  const url = `weq-media://pic?t=1692144000000&name=&md5=${md5}&lookup=2`;
  const thumbResponse = await handleMediaRequest(new Request(`${url}&v=thumb`));
  expect(thumbResponse.headers.get('content-type')).toBe('image/webp');
  const thumbnail = await sharp(Buffer.from(await thumbResponse.arrayBuffer())).metadata();
  expect(thumbnail).toMatchObject({ format: 'webp', width: 40, height: 20 });
  expect(await (await handleMediaRequest(new Request(url))).text()).toBe('synthetic original');
  expect(findFile.mock.calls).toEqual([
    [1692144000000, '', 'pic', md5],
    [1692144000000, '', 'pic', md5],
  ]);
});

it('添加表情的原图请求不上传普通缩略图，但保留接收表情原始字节', async () => {
  state.root = mkdtempSync(join(tmpdir(), 'weq-protocol-emoji-'));
  const thumb = join(state.root, 'received.gif');
  const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
  writeFileSync(thumb, gif);
  const download = vi.fn(async () => null);
  state.services = {
    fileSearch: { findFile: async () => ({ source: null, thumb }) },
    mediaDownload: { download, cachedFile: () => null },
  };
  const url = 'weq-media://pic?t=1&name=received.gif&token=token&v=original';
  expect((await handleMediaRequest(new Request(url))).status).toBe(404);
  expect(download).toHaveBeenCalledWith('token', {
    originalUrl: '',
    reportActivity: false,
    signal: expect.any(AbortSignal),
  });
  const response = await handleMediaRequest(new Request(`${url}&recv=1`));
  expect(Buffer.from(await response.arrayBuffer())).toEqual(gif);
  expect(download).toHaveBeenCalledOnce();
});

it('严格原图请求不从安卓备份的 chatimg/chatthumb 降级，仍可使用 chatraw', async () => {
  state.root = state.chatpicRoot = mkdtempSync(join(tmpdir(), 'weq-protocol-chatraw-'));
  const md5 = '1234567890abcdef1234567890abcdef';
  const paths = chatpicRelPaths(md5);
  for (const kind of ['chatimg', 'chatthumb'] as const) {
    const path = join(state.root, paths[kind]);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, 'synthetic preview');
  }
  state.services = {
    fileSearch: { findFile: async () => ({ source: null, thumb: null }) },
    mediaDownload: { download: async () => null, cachedFile: () => null },
  };
  const url = `weq-media://pic?md5=${md5}&v=original`;
  expect((await handleMediaRequest(new Request(url))).status).toBe(404);
  const raw = join(state.root, paths.chatraw);
  mkdirSync(dirname(raw), { recursive: true });
  writeFileSync(raw, 'synthetic original');
  expect(await (await handleMediaRequest(new Request(url))).text()).toBe('synthetic original');
});

it('灯箱先查已下载原图，只有缩略图时等到明确请求再下载原图', async () => {
  state.root = mkdtempSync(join(tmpdir(), 'weq-protocol-original-'));
  const original = join(state.root, 'original.png');
  const thumb = join(state.root, 'thumb.png');
  writeFileSync(original, 'synthetic original');
  writeFileSync(
    thumb,
    await sharp({ create: { width: 40, height: 20, channels: 3, background: '#336699' } })
      .png()
      .toBuffer(),
  );
  const cachedFile = vi.fn<() => string | null>(() => original);
  const download = vi.fn(async () => original);
  const thumbnail = vi.fn(async () => thumb);
  const findFile = vi.fn<() => Promise<{ source: string | null; thumb: string | null }>>(
    async () => ({ source: null, thumb }),
  );
  state.services = { fileSearch: { findFile }, mediaDownload: { cachedFile, download, thumbnail } };
  const url = 'weq-media://pic?token=fixture&intent=interactive';
  const request = (query: string) => handleMediaRequest(new Request(`${url}&${query}`));
  expect(await (await request('v=original&localOnly=1')).text()).toBe('synthetic original');
  cachedFile.mockReturnValue(null);
  expect((await request('v=original&localOnly=1')).status).toBe(404);
  expect((await request('v=thumb&preview=1')).headers.get('content-type')).toBe('image/webp');
  findFile.mockResolvedValue({ source: null, thumb: null });
  expect((await request('v=thumb&preview=1')).status).toBe(404);
  expect(thumbnail).not.toHaveBeenCalled();
  const small = '/download?spec=198';
  expect((await request(`v=thumb&preview=1&small=${encodeURIComponent(small)}`)).ok).toBe(true);
  expect(thumbnail).toHaveBeenCalledWith(small, false, expect.any(AbortSignal));
  expect(download).not.toHaveBeenCalled();
  expect(await (await request('v=original')).text()).toBe('synthetic original');
  expect(download).toHaveBeenCalledOnce();
});

it('文件图片缺失缩略图按原消息场景补取、校验图片并复用本机缓存', async () => {
  state.root = mkdtempSync(join(tmpdir(), 'weq-file-thumb-'));
  const bytes = await sharp({ create: { width: 8, height: 6, channels: 3, background: '#336699' } })
    .jpeg()
    .toBuffer();
  const sign = vi.fn(async () => 'https://fixture.invalid/thumb?size=750*750');
  state.services = {
    msgs: {
      getRawElements: async () => ({
        kind: 'group',
        elements: [{ kind: 'file', fileName: 'sample.png', fileToken: 'file-token' }],
      }),
    },
    mediaUrl: { resolveFileThumbnailUrl: sign },
  };
  state.managed.mockImplementation(async (_url: string, dest: string) => {
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, bytes);
    return { ok: true };
  });
  const url = 'weq-media://filethumb?msgId=41&name=sample.png&token=file-token&conv=123';
  const response = await handleMediaRequest(new Request(url));
  expect(response.status).toBe(200);
  expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
  expect(sign).toHaveBeenCalledWith(
    'group',
    123,
    expect.objectContaining({ fileToken: 'file-token' }),
    'sample.png',
  );
  expect(state.managed).toHaveBeenCalledOnce();
  const expectedKey = createHash('sha256')
    .update(JSON.stringify(['', '41', 'file-token', 'sample.png']))
    .digest('hex');
  expect(state.managed.mock.calls[0]?.[1]).toBe(
    join(state.root, 'file-thumb', `${expectedKey}.jpg`),
  );
  expect((await handleMediaRequest(new Request(url))).status).toBe(200);
  expect(state.managed).toHaveBeenCalledOnce();
  expect((await handleMediaRequest(new Request(url.replace('file-token', 'wrong')))).status).toBe(
    404,
  );
  expect(state.managed).toHaveBeenCalledOnce();
});

it('filethumb 的 localOnly 只读已有缓存，不发起签名下载', async () => {
  state.root = mkdtempSync(join(tmpdir(), 'weq-protocol-filethumb-local-'));
  const bytes = await sharp({
    create: { width: 8, height: 8, channels: 3, background: '#114477' },
  })
    .png()
    .toBuffer();
  const sign = vi.fn(async () => 'https://synthetic.invalid/thumb');
  state.services = {
    msgs: {
      getRawElements: async () => ({
        kind: 'group',
        elements: [{ kind: 'file', fileName: 'sample.png', fileToken: 'file-token' }],
      }),
    },
    mediaUrl: { resolveFileThumbnailUrl: sign },
  };
  const url = 'weq-media://filethumb?msgId=41&name=sample.png&token=file-token&conv=123';
  expect((await handleMediaRequest(new Request(`${url}&localOnly=1`))).status).toBe(404);
  expect(sign).not.toHaveBeenCalled();
  expect(state.managed).not.toHaveBeenCalled();

  const key = createHash('sha256')
    .update(JSON.stringify(['', '41', 'file-token', 'sample.png']))
    .digest('hex');
  const cachedPath = join(state.root, 'file-thumb', `${key}.jpg`);
  mkdirSync(dirname(cachedPath), { recursive: true });
  writeFileSync(cachedPath, bytes);
  const response = await handleMediaRequest(new Request(`${url}&localOnly=1`));
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toBe('image/png');
  expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
  expect(sign).not.toHaveBeenCalled();
  expect(state.managed).not.toHaveBeenCalled();
});

it('文件图片原图预览支持缓存、防伪头校验和省流量暂缓', async () => {
  state.root = mkdtempSync(join(tmpdir(), 'weq-protocol-file-orig-'));
  const png = await sharp({
    create: { width: 12, height: 8, channels: 3, background: '#336699' },
  })
    .png()
    .toBuffer();
  const resolveFileUrl = vi.fn(async () => 'https://synthetic.invalid/original.png');
  state.services = {
    accountConfig: { getRecord: () => ({ configId: 'cfg-1' }) },
    fileResource: {
      resolveSentFile: async () => null,
      resolveLocalFile: async () => null,
    },
    fileAssistant: { getFileInfoByMsgId: async () => null },
    exportManager: { listTasks: () => [] },
    msgs: {
      getRawElements: async () => ({
        kind: 'group',
        elements: [
          { kind: 'file', fileName: 'sample.png', fileToken: 'file-token', fileSize: png.length },
        ],
      }),
    },
    mediaUrl: { resolveFileUrl },
  };
  const url = 'weq-media://file?msgId=41&name=sample.png&token=file-token&conv=123';
  expect((await handleMediaRequest(new Request(`${url}&localOnly=1`))).status).toBe(404);
  expect(resolveFileUrl).not.toHaveBeenCalled();
  updateTransferPolicy('always', UNKNOWN_NETWORK, {
    dataSaverPreviewOriginal: false,
    dataSaverPreviewOriginalMaxMiB: 0.5,
  });
  expect((await handleMediaRequest(new Request(`${url}&autoOriginal=1&ds=1`))).status).toBe(409);
  expect(resolveFileUrl).not.toHaveBeenCalled();

  updateTransferPolicy('always', UNKNOWN_NETWORK);
  state.managed.mockImplementationOnce(async (_url: string, dest: string) => {
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, png);
    return { ok: true };
  });
  const allowedInDataSaver = await handleMediaRequest(new Request(`${url}&autoOriginal=1&ds=1`));
  expect(allowedInDataSaver.status).toBe(200);
  expect(state.managed).toHaveBeenCalledWith(
    'https://synthetic.invalid/original.png',
    expect.any(String),
    expect.objectContaining({ maxBytes: 512 * 1024 }),
  );
  // 清理缓存后测试原有手动预览失败与成功回退
  rmSync(state.root, { recursive: true, force: true });
  state.root = mkdtempSync(join(tmpdir(), 'weq-file-image-original-manual-'));
  updateTransferPolicy('auto', UNKNOWN_NETWORK);
  resolveFileUrl.mockClear();

  state.managed.mockImplementationOnce(async (_url: string, dest: string) => {
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, Buffer.from('<html>not an image</html>'));
    return { ok: true };
  });
  expect((await handleMediaRequest(new Request(url))).status).toBe(404);

  state.managed.mockImplementationOnce(async (_url: string, dest: string) => {
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, png);
    return { ok: true };
  });
  const ok = await handleMediaRequest(new Request(url));
  expect(ok.status).toBe(200);
  expect(ok.headers.get('content-type')).toBe('image/png');
  expect(ok.headers.get('x-content-type-options')).toBe('nosniff');
  expect(ok.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
  expect(Buffer.from(await ok.arrayBuffer())).toEqual(png);
  expect(resolveFileUrl).toHaveBeenCalledTimes(2);
  expect((await handleMediaRequest(new Request(`${url}&localOnly=1`))).status).toBe(200);
  expect(resolveFileUrl).toHaveBeenCalledTimes(2);
});
