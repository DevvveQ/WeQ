// @vitest-environment node
import { beforeEach, expect, it, vi } from 'vitest';

const { app, findFile, getGroupMessageById, resolve, resolveLocalFile } = vi.hoisted(() => {
  const findFile = vi.fn();
  const getGroupMessageById = vi.fn();
  const resolveLocalFile = vi.fn();
  return {
    app: {
      account: {},
      services: {
        msgs: { getGroupMessageById },
        fileSearch: { findFile },
        fileResource: { resolveLocalFile },
      },
    },
    findFile,
    getGroupMessageById,
    resolve: vi.fn(),
    resolveLocalFile,
  };
});

vi.mock('../src/main/context/app_context', () => ({ getAppContext: () => app }));
vi.mock('../src/main/media_protocol', () => ({ resolveOcrChatImageFile: resolve }));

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
  expect(resolve.mock.calls[0]?.[1]).toBe(true);
  expect(findFile).not.toHaveBeenCalled();
});

it('keeps thumbnail provenance and does not resolve a row from another conversation', async () => {
  resolve.mockRejectedValue(new Error('original not available'));
  findFile.mockResolvedValue({ source: null, thumb: '/fixture/thumb.png' });
  expect(await chatImageFileForTool(target)).toMatchObject({ variant: 'thumbnail' });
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
it('没有 QQ 缩略图路径的文件不占图片序号或走图片 CDN', async () => {
  getGroupMessageById.mockResolvedValue({
    ...row,
    elements: [
      ...row.elements,
      { type: 'file', data: { fileName: 'sample.png', fileToken: 'file-token' } },
    ],
  });
  expect(await chatImageFileForTool({ ...target, imageIndex: 3 })).toEqual({
    ...target,
    imageIndex: 3,
    found: false,
  });
  expect(resolveLocalFile).not.toHaveBeenCalled();
  expect(resolve).not.toHaveBeenCalled();
});
