// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { BROWSER_FILE_CHUNK_BYTES } from '../src/shared/browser_file_upload';

vi.mock('../src/renderer/src/lib/target.shared', () => ({ IS_WEB: true }));

import { withBrowserFile } from '../src/renderer/src/lib/browserFileUpload';

afterEach(() => {
  vi.unstubAllGlobals();
});

it('Web 下支持 binaryChunks 时走二进制 HTTP PUT /_browser-file/<id>，不经 base64', async () => {
  const binding = { expectedAccountUin: '10001', expectedAccountConfigId: 'fixture' };
  const received: Buffer[] = [];
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    expect(String(url)).toBe('/_browser-file/upload-web');
    expect(init?.method).toBe('PUT');
    const headers = new Headers(init?.headers);
    const offset = Number(headers.get('X-WeQ-Upload-Offset'));
    const part = init?.body as Blob;
    expect(part).toBeInstanceOf(Blob);
    expect(headers.get('Content-Type')).toBe('application/octet-stream');
    expect(headers.get('X-WeQ-Upload-Account')).toBe('10001');
    expect(headers.get('X-WeQ-Upload-Source')).toBe('fixture');
    const chunkBuf = Buffer.from(await part.arrayBuffer());
    received.push(chunkBuf);
    return Response.json({ offset: offset + chunkBuf.length });
  });
  vi.stubGlobal('fetch', fetcher);

  const api = {
    browserFileStart: { mutate: vi.fn(async () => ({ id: 'upload-web', binaryChunks: true })) },
    browserFileChunk: { mutate: vi.fn() },
    browserFileDiscard: { mutate: vi.fn(async () => {}) },
  };
  const bytes = new Uint8Array(BROWSER_FILE_CHUNK_BYTES + 11).fill(91);
  const send = vi.fn(async () => 'sent-web');
  const controller = new AbortController();

  const res = await withBrowserFile(
    api,
    binding,
    bytes,
    () => true,
    send,
    undefined,
    undefined,
    undefined,
    controller.signal,
  );
  expect(res).toBe('sent-web');
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(api.browserFileChunk.mutate).not.toHaveBeenCalled();
  expect(Buffer.concat(received)).toEqual(Buffer.from(bytes));
  expect(send).toHaveBeenCalledWith('upload-web');
  expect(api.browserFileDiscard.mutate).toHaveBeenCalledWith({
    ...binding,
    uploadId: 'upload-web',
  });
});
