// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BROWSER_FILE_CHUNK_BYTES } from '../src/shared/browser_file_upload';
import { handleBinaryUploadChunk } from '../src/main/binary_upload_chunk';

const f = vi.hoisted(() => ({
  uin: '10001',
  config: vi.fn(),
  start: vi.fn(),
  chunk: vi.fn(),
  finish: vi.fn(),
  discard: vi.fn(),
  guildUploadImage: vi.fn(),
}));
vi.mock('../src/renderer/src/lib/target', () => ({ IS_WEB: false }));
vi.mock('../src/renderer/src/lib/target.shared', () => ({ IS_WEB: false }));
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
      guild: {
        uploadImage: { mutate: f.guildUploadImage },
      },
    },
  },
}));

import { withStagedSendElements } from '../src/renderer/src/lib/accountFilePicker';
import { uploadGuildImages } from '../src/renderer/src/lib/guildUpload';

const binding = { expectedAccountUin: '10001', expectedAccountConfigId: 'fixture' };
const validUuid = '123e4567-e89b-42d3-a456-426614174000';

beforeEach(() => {
  vi.resetAllMocks();
  f.uin = '10001';
  f.config.mockResolvedValue({ uin: f.uin, configId: 'fixture' });
  f.start.mockResolvedValue({ id: validUuid, binaryChunks: true });
  f.finish.mockResolvedValue({ path: '/staged/clip.png', fileName: 'clip.png', size: 8 });
  f.discard.mockResolvedValue(undefined);
  f.guildUploadImage.mockResolvedValue({
    taskId: '1',
    url: 'https://example.test/img.png',
    width: 10,
    height: 10,
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Electron 原生二进制 IPC 分段暂存', () => {
  it('handleBinaryUploadChunk 直接写入原始 Buffer 并拦截非法参数与超限分段', async () => {
    const owner = { tag: 'owner-a' };
    const written: Array<{ uploadId: string; offset: number; buf: Buffer }> = [];
    const staging = {
      checkAppend: vi.fn(),
      append: vi.fn(async (_o, uploadId: string, offset: number, buf: Buffer) => {
        written.push({ uploadId, offset, buf });
        return { offset: offset + buf.length };
      }),
    };
    const deps = {
      requireOwner: vi.fn(() => owner as never),
      assertOwner: vi.fn(),
      runOperation: async <T>(fn: () => Promise<T>) => fn(),
    };

    const payload = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
    const res = await handleBinaryUploadChunk(
      staging,
      { ...binding, uploadId: validUuid, offset: 0, bytes: payload },
      'account.pickedFileChunk',
      deps,
    );
    expect(res).toEqual({ offset: 8 });
    expect(written).toHaveLength(1);
    expect(written[0]!.buf).toEqual(Buffer.from(payload));

    await expect(
      handleBinaryUploadChunk(
        staging,
        { ...binding, uploadId: 'not-a-uuid', offset: 0, bytes: payload },
        'account.pickedFileChunk',
        deps,
      ),
    ).rejects.toThrow('参数无效');

    await expect(
      handleBinaryUploadChunk(
        staging,
        { ...binding, uploadId: validUuid, offset: 0, bytes: new Uint8Array(0) },
        'account.pickedFileChunk',
        deps,
      ),
    ).rejects.toThrow('为空');

    await expect(
      handleBinaryUploadChunk(
        staging,
        {
          ...binding,
          uploadId: validUuid,
          offset: 0,
          bytes: new Uint8Array(BROWSER_FILE_CHUNK_BYTES + 1),
        },
        'account.pickedFileChunk',
        deps,
      ),
    ).rejects.toThrow('1 MiB');
  });

  it('Electron 下 withStagedSendElements 将无路径 Uint8Array / File 经原生二进制 IPC 暂存，不走 base64', async () => {
    const chunks: Uint8Array[] = [];
    const stagePickedChunk = vi.fn(async (req: { offset: number; bytes: Uint8Array }) => {
      chunks.push(new Uint8Array(req.bytes));
      return { offset: req.offset + req.bytes.byteLength };
    });
    vi.stubGlobal('window', { weq: { binaryUpload: { stagePickedChunk } } });

    const clipboardImage = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const result = await withStagedSendElements(
      [
        { kind: 'text', textContent: 'hi' },
        { kind: 'image', source: clipboardImage, fileName: 'paste.png' },
      ],
      binding,
      {},
      async (elements) => {
        expect(elements).toEqual([
          { kind: 'text', textContent: 'hi' },
          { kind: 'image', source: '/staged/clip.png', fileName: 'paste.png' },
        ]);
        return 'sent';
      },
    );

    expect(result).toBe('sent');
    expect(stagePickedChunk).toHaveBeenCalledTimes(1);
    expect(f.chunk).not.toHaveBeenCalled();
    expect(Buffer.concat(chunks.map((c) => Buffer.from(c)))).toEqual(Buffer.from(clipboardImage));
    expect(f.discard).toHaveBeenCalledWith({ ...binding, uploadId: validUuid });
  });

  it('Electron 下 uploadGuildImages 走二进制暂存并传 uploadId 而非 base64', async () => {
    const stagePickedChunk = vi.fn(async (req: { offset: number; bytes: Uint8Array }) => ({
      offset: req.offset + req.bytes.byteLength,
    }));
    vi.stubGlobal('window', { weq: { binaryUpload: { stagePickedChunk } } });

    const png = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a])], 'photo.png', {
      type: 'image/png',
    });
    const uploaded = await uploadGuildImages({
      binding,
      guildId: '12345',
      files: [png],
    });
    expect(uploaded).toHaveLength(1);
    expect(stagePickedChunk).toHaveBeenCalledTimes(1);
    expect(f.guildUploadImage).toHaveBeenCalledWith({
      ...binding,
      guild: '12345',
      uploadId: validUuid,
    });
    expect(f.chunk).not.toHaveBeenCalled();
    expect(f.discard).toHaveBeenCalledWith({ ...binding, uploadId: validUuid });
  });
});
