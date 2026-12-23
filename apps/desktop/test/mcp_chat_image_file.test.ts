// @vitest-environment node
import { beforeEach, expect, it, vi } from 'vitest';

const { app, findFile, getGroupMessageById, resolve, resolveLocalFile, resolveThumbnail, managed } =
  vi.hoisted(() => {
    const findFile = vi.fn();
    const getGroupMessageById = vi.fn();
    const resolveLocalFile = vi.fn();
    const resolveThumbnail = vi.fn();
    const managed = vi.fn();
    return {
      app: {
        account: {},
        bootstrap: { userConfig: { cacheDir: () => '/synthetic/cache' } },
        services: {
          msgs: { getGroupMessageById },
          fileSearch: { findFile },
          fileResource: { resolveLocalFile },
          mediaUrl: { resolveFileThumbnailUrl: resolveThumbnail },
        },
      },
      findFile,
      getGroupMessageById,
      resolve: vi.fn(),
      resolveLocalFile,
      resolveThumbnail,
      managed,
    };
  });

vi.mock('../src/main/context/app_context', () => ({ getAppContext: () => app }));
vi.mock('../src/main/media_protocol', () => ({ resolveOcrChatImageFile: resolve }));
vi.mock('@weq/service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@weq/service')>()),
  managedMediaDownload: managed,
}));

import { chatImageFileForTool } from '../src/main/mcp/chat_image_file';

const target = { kind: 'group', conv: '123', msgId: '9007199254740993', imageIndex: 1 } as const;
const row = {
  targetGroupCode: '123',
  sendTime: 1792461600n,
  elements: [
    { type: 'text', data: { textContent: 'fixture' } },
    { type: 'pic', data: { subType: 1, fileName: 'emoji.png' } },
    { type: 'pic', data: { fileName: 'actual.png', fileToken: 'token' } },
  ],
};

beforeEach(() => {
  vi.resetAllMocks();
  getGroupMessageById.mockResolvedValue(row);
  resolveLocalFile.mockReset();
  resolveThumbnail.mockReset().mockResolvedValue('');
  managed.mockReset();
});

it('uses the existing original downloader for the requested image index without returning its token', async () => {
  resolve.mockResolvedValue({ path: '/fixture/actual.png', variant: 'downloaded' });
  const result = await chatImageFileForTool(target);
  expect(result).toEqual({
    ...target,
    found: true,
    localPath: '/fixture/actual.png',
    variant: 'original',
  });
  expect(getGroupMessageById).toHaveBeenCalledWith('123', 9007199254740993n);
  expect(resolve.mock.calls[0]?.[0].get('name')).toBe('actual.png');
  expect(resolve.mock.calls[0]?.[0].get('t')).toBe('1792461600000');
  expect(resolve.mock.calls[0]?.[1]).toBe(true);
  expect(findFile).not.toHaveBeenCalled();
});

it('keeps thumbnail provenance and does not resolve a row from another conversation', async () => {
  resolve.mockRejectedValue(new Error('original not available'));
  findFile.mockResolvedValue({ source: null, thumb: '/fixture/thumb.png' });
  expect(await chatImageFileForTool(target)).toMatchObject({ variant: 'thumbnail' });
  expect(findFile).toHaveBeenCalledWith(1792461600000, 'actual.png', 'pic', undefined);
  getGroupMessageById.mockResolvedValue({ ...row, targetGroupCode: '456' });
  resolve.mockClear();
  expect(await chatImageFileForTool(target)).toEqual({ ...target, found: false });
  expect(resolve).not.toHaveBeenCalled();
});

it('文件图片占用同一图片序号，只返回已验证的本机缩略图', async () => {
  const file = {
    type: 'file',
    data: {
      fileName: 'sample.png',
      fileToken: 'file-token',
      fileThumbLocalPath: '::NTOSFull::/synthetic/nt_data/File/Thumb/sample_750.jpg',
    },
  };
  getGroupMessageById.mockResolvedValue({ ...row, elements: [...row.elements, file] });
  resolveLocalFile.mockResolvedValue('/synthetic/nt_data/File/Thumb/sample_750.jpg');
  const target = { kind: 'group', conv: '123', msgId: '9007199254740993', imageIndex: 2 } as const;
  expect(await chatImageFileForTool(target)).toEqual({
    ...target,
    found: true,
    localPath: '/synthetic/nt_data/File/Thumb/sample_750.jpg',
    variant: 'thumbnail',
    sourceKind: 'file',
  });
  expect(resolveLocalFile).toHaveBeenCalledWith('/synthetic/nt_data/File/Thumb/sample_750.jpg');
  expect(resolve).not.toHaveBeenCalled();
  expect(findFile).not.toHaveBeenCalled();
  resolveLocalFile.mockResolvedValue(null);
  expect(await chatImageFileForTool(target)).toEqual({ ...target, found: false });
});
it('没有 QQ 缩略图路径的文件可按原文件场景取图，不走图片 CDN', async () => {
  getGroupMessageById.mockResolvedValue({
    ...row,
    elements: [
      ...row.elements,
      { type: 'file', data: { fileName: 'sample.png', fileToken: 'file-token' } },
    ],
  });
  resolveThumbnail.mockResolvedValue('https://fixture.test/thumb');
  managed.mockResolvedValue({ ok: true });
  const result = await chatImageFileForTool({ ...target, imageIndex: 2 });
  expect(result).toMatchObject({ found: true, variant: 'thumbnail', sourceKind: 'file' });
  expect(resolveThumbnail).toHaveBeenCalledWith(
    'group',
    123,
    expect.objectContaining({ fileToken: 'file-token' }),
    'sample.png',
  );
  expect(managed).toHaveBeenCalledOnce();
  expect(await chatImageFileForTool({ ...target, imageIndex: 3 })).toEqual({
    ...target,
    imageIndex: 3,
    found: false,
  });
  expect(resolveLocalFile).not.toHaveBeenCalled();
  expect(resolve).not.toHaveBeenCalled();
});

it('声明缩略图已失效时按原消息场景补取并校验图片', async () => {
  const file = {
    type: 'file',
    data: {
      fileName: 'sample.png',
      fileToken: 'file-token',
      transferFlag45504: 'fixture-hash',
      fileThumbLocalPath: '::NTOSFull::/synthetic/nt_data/File/Thumb/sample_750.jpg',
    },
  };
  getGroupMessageById.mockResolvedValue({ ...row, elements: [...row.elements, file] });
  resolveLocalFile.mockResolvedValue(null);
  resolveThumbnail.mockResolvedValue(
    'https://fixture.test/ftn_handler/ABC/?fname=sample.png&size=750*750',
  );
  managed.mockResolvedValue({ ok: true });
  const result = await chatImageFileForTool({ ...target, imageIndex: 2 });
  expect(result).toMatchObject({ found: true, variant: 'thumbnail', sourceKind: 'file' });
  expect(result.localPath).toContain('/synthetic/cache/file-thumb/');
  expect(String(result.localPath).split('/').at(-1)).toMatch(/^[a-f0-9]{64}[.]jpg$/);
  expect(resolveThumbnail).toHaveBeenCalledWith(
    'group',
    123,
    expect.objectContaining({ fileToken: 'file-token', transferFlag45504: 'fixture-hash' }),
    'sample.png',
  );
  expect(managed).toHaveBeenCalledWith(
    'https://fixture.test/ftn_handler/ABC/?fname=sample.png&size=750*750',
    result.localPath,
    expect.objectContaining({ expectedKind: 'image', attempts: 1, reportActivity: false }),
  );
  expect(resolve).not.toHaveBeenCalled();
});
