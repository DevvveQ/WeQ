// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BROWSER_FILE_CHUNK_BYTES } from '../src/shared/browser_file_upload';

const f = vi.hoisted(() => ({
  uin: '10001',
  config: vi.fn(),
  start: vi.fn(),
  chunk: vi.fn(),
  finish: vi.fn(),
  discard: vi.fn(),
}));
vi.mock('../src/renderer/src/lib/target', () => ({ IS_WEB: true }));
vi.mock('../src/renderer/src/lib/target.shared', () => ({ IS_WEB: true }));
vi.mock('../src/renderer/src/state/view', () => ({
  useViewState: { getState: () => ({ openedUin: f.uin }) },
}));
vi.mock('../src/renderer/src/trpc/client', () => ({
  client: {
    account: {
      getAccountConfig: { query: f.config },
      pickedFileStart: { mutate: f.start },
      pickedFileChunk: { mutate: f.chunk },
      pickedFileFinish: { mutate: f.finish },
      pickedFileDiscard: { mutate: f.discard },
    },
  },
}));
import {
  stageAccountFile,
  withStagedSendElements,
} from '../src/renderer/src/lib/accountFilePicker';

beforeEach(() => {
  vi.resetAllMocks();
  f.uin = '10001';
  f.config.mockResolvedValue({ uin: f.uin, configId: 'fixture' });
  f.start.mockResolvedValue({ id: 'upload' });
  f.chunk.mockImplementation(async ({ offset, base64 }: { offset: number; base64: string }) => ({
    offset: offset + Buffer.from(base64, 'base64').length,
  }));
  f.finish.mockResolvedValue({ path: '/fixture/file.zip', fileName: 'file.zip', size: 3 });
  f.discard.mockResolvedValue(undefined);
});
afterEach(() => vi.unstubAllGlobals());

it('支持二进制时直接提交 Blob 分段，保留偏移、账号来源与取消信号', async () => {
  f.start.mockResolvedValueOnce({ id: 'upload', binaryChunks: true });
  const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
    const headers = new Headers(init?.headers);
    const offset = Number(headers.get('X-WeQ-Upload-Offset'));
    const part = init?.body as Blob;
    expect(part).toBeInstanceOf(Blob);
    expect(headers.get('X-WeQ-Upload-Account')).toBe('10001');
    expect(headers.get('X-WeQ-Upload-Source')).toBe('fixture');
    return Response.json({ offset: offset + part.size });
  });
  vi.stubGlobal('fetch', fetcher);
  const controller = new AbortController();
  const file = new File([new Uint8Array(BROWSER_FILE_CHUNK_BYTES + 3)], 'file.zip');
  await expect(stageAccountFile(file, undefined, controller.signal)).resolves.toMatchObject({
    uploadId: 'upload',
  });
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(fetcher).toHaveBeenLastCalledWith(
    '/_picked-file/upload',
    expect.objectContaining({ method: 'PUT', signal: controller.signal }),
  );
  expect(f.chunk).not.toHaveBeenCalled();
});
it('按片读取设备文件，完成后保留草稿附件，不误删供后续使用的路径', async () => {
  const file = new File([new Uint8Array(BROWSER_FILE_CHUNK_BYTES + 3)], 'file.zip');
  const whole = vi.spyOn(file, 'arrayBuffer').mockRejectedValue(new Error('不应读取整个文件'));
  expect((await stageAccountFile(file)).fileName).toBe('file.zip');
  expect(f.chunk).toHaveBeenCalledTimes(2);
  expect(whole).not.toHaveBeenCalled();
  expect(f.finish).toHaveBeenCalledOnce();
  expect(f.discard).not.toHaveBeenCalled();
});
it('切号停止后续分片和发布；仅回收本轮暂存', async () => {
  f.chunk.mockImplementationOnce(async () => {
    f.uin = '20002';
    return { offset: 1 };
  });
  await expect(stageAccountFile(new File([new Uint8Array([1])], 'file.txt'))).rejects.toThrow(
    '切换',
  );
  expect(f.finish).not.toHaveBeenCalled();
  expect(f.discard).toHaveBeenCalledWith({
    expectedAccountUin: '10001',
    expectedAccountConfigId: 'fixture',
    uploadId: 'upload',
  });
});
it('错误进度不发布，清理失败不掩盖原错误', async () => {
  f.chunk.mockResolvedValueOnce({ offset: 0 });
  f.discard.mockRejectedValueOnce(new Error('cleanup'));
  await expect(stageAccountFile(new File(['x'], 'file.txt'))).rejects.toThrow('进度');
  expect(f.finish).not.toHaveBeenCalled();
});

it('Web 发送视频和大图字节改为分段暂存路径，上报总进度并在结束后回收', async () => {
  f.start
    .mockResolvedValueOnce({ id: 'vid-1', binaryChunks: true })
    .mockResolvedValueOnce({ id: 'img-1', binaryChunks: true });
  f.finish
    .mockResolvedValueOnce({
      path: '/staged/IMG_2060.mov',
      fileName: 'IMG_2060.mov',
      size: BROWSER_FILE_CHUNK_BYTES + 2,
    })
    .mockResolvedValueOnce({
      path: '/staged/image.png',
      fileName: 'image.png',
      size: BROWSER_FILE_CHUNK_BYTES + 1,
    });
  const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
    const headers = new Headers(init?.headers);
    const part = init?.body as Blob;
    return Response.json({ offset: Number(headers.get('X-WeQ-Upload-Offset')) + part.size });
  });
  vi.stubGlobal('fetch', fetcher);
  const video = new File([new Uint8Array(BROWSER_FILE_CHUNK_BYTES + 2)], 'IMG_2060.mov', {
    type: 'video/quicktime',
  });
  const whole = vi.spyOn(video, 'arrayBuffer').mockRejectedValue(new Error('不应整段读取视频'));
  const bigImage = new Uint8Array(BROWSER_FILE_CHUNK_BYTES + 1);
  const progress: Array<[number, number]> = [];
  const binding = { expectedAccountUin: '10001', expectedAccountConfigId: 'fixture' };
  const result = await withStagedSendElements(
    [
      { kind: 'text', textContent: 'hello' },
      { kind: 'video', source: video, fileName: 'IMG_2060.mov' },
      { kind: 'image', source: bigImage },
    ],
    binding,
    { onProgress: (received, total) => progress.push([received, total]) },
    async (elements) => {
      expect(elements).toEqual([
        { kind: 'text', textContent: 'hello' },
        { kind: 'video', source: '/staged/IMG_2060.mov', fileName: 'IMG_2060.mov' },
        { kind: 'image', source: '/staged/image.png' },
      ]);
      return 'sent';
    },
  );
  expect(result).toBe('sent');
  expect(whole).not.toHaveBeenCalled();
  expect(progress.at(-1)).toEqual([
    2 * BROWSER_FILE_CHUNK_BYTES + 3,
    2 * BROWSER_FILE_CHUNK_BYTES + 3,
  ]);
  expect(f.discard).toHaveBeenCalledWith({ ...binding, uploadId: 'vid-1' });
  expect(f.discard).toHaveBeenCalledWith({ ...binding, uploadId: 'img-1' });
});

it('Web 发送小字节或纯文本跳过暂存；发送失败或后续暂存失败均回收已暂存文件', async () => {
  const binding = { expectedAccountUin: '10001', expectedAccountConfigId: 'fixture' };
  const small = new Uint8Array([1, 2, 3]);
  await withStagedSendElements([{ kind: 'image', source: small }], undefined, {}, async (els) => {
    expect(els).toEqual([{ kind: 'image', source: small }]);
  });
  expect(f.start).not.toHaveBeenCalled();

  f.start
    .mockResolvedValueOnce({ id: 'first', binaryChunks: true })
    .mockRejectedValueOnce(new Error('第二项失败'));
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof fetch>(async (_url, init) => {
      const part = init?.body as Blob;
      return Response.json({ offset: part.size });
    }),
  );
  const badNameFile = new File(['abc'], '../clip:1.mov', { type: 'video/quicktime' });
  const secondFile = new File(['def'], 'second.mp4', { type: 'video/mp4' });
  await expect(
    withStagedSendElements(
      [
        { kind: 'video', source: badNameFile },
        { kind: 'bubbleVideo', source: secondFile },
      ],
      binding,
      {},
      async () => 'never',
    ),
  ).rejects.toThrow('第二项失败');
  expect(f.start).toHaveBeenNthCalledWith(1, expect.objectContaining({ name: '.._clip_1.mov' }));
  expect(f.discard).toHaveBeenCalledWith({ ...binding, uploadId: 'first' });

  f.start.mockResolvedValueOnce({ id: 'flash-1', binaryChunks: true });
  await expect(
    withStagedSendElements(
      [{ kind: 'flashPhoto', source: new File(['img'], 'flash.jpg') }],
      binding,
      {},
      async () => {
        throw new Error('发送被拒');
      },
    ),
  ).rejects.toThrow('发送被拒');
  expect(f.discard).toHaveBeenCalledWith({ ...binding, uploadId: 'flash-1' });
});
