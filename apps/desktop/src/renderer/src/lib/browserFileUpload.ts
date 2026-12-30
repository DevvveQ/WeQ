import {
  BROWSER_FILE_CHUNK_BYTES,
  BROWSER_FILE_MAX_BYTES,
  BROWSER_FILE_UPLOAD_PREFIX,
} from '../../../shared/browser_file_upload';
import { accountGatewayPath } from './accountGateway';
import { IS_WEB } from './target.shared';
import {
  forgetUpload,
  hashUploadSource,
  readUploadReceipt,
  rememberUpload,
} from './uploadContinuation';

type Binding = { expectedAccountUin: string; expectedAccountConfigId: string };
type UploadApi = {
  browserFileStart: {
    mutate: (input: Binding & { size: number }) => Promise<{ id: string; binaryChunks?: boolean }>;
  };
  browserFileResume?: {
    mutate: (input: Binding & { uploadId: string }) => Promise<{
      id: string;
      size: number;
      offset: number;
      prefixHash: string;
      binaryChunks?: boolean;
    } | null>;
  };
  browserFileChunk: {
    mutate: (
      input: Binding & { uploadId: string; offset: number; base64: string },
    ) => Promise<{ offset: number }>;
  };
  browserFileDiscard: { mutate: (input: Binding & { uploadId: string }) => Promise<unknown> };
};

async function stageBinaryBrowserChunk(
  id: string,
  offset: number,
  chunk: Uint8Array,
  binding: Binding,
  signal?: AbortSignal,
): Promise<{ offset: number }> {
  const part = new Blob([
    chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength) as ArrayBuffer,
  ]);
  const response = await fetch(
    accountGatewayPath(BROWSER_FILE_UPLOAD_PREFIX + encodeURIComponent(id)),
    {
      method: 'PUT',
      body: part,
      signal,
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-WeQ-Upload-Offset': String(offset),
        'X-WeQ-Upload-Account': encodeURIComponent(binding.expectedAccountUin),
        'X-WeQ-Upload-Source': encodeURIComponent(binding.expectedAccountConfigId),
      },
    },
  );
  const data = await response.json().catch(() => undefined);
  if (!response.ok) throw new Error(data?.error ?? `附件分段上传失败（HTTP ${response.status}）`);
  return { offset: data?.offset };
}

/** 可以续传到宿主的分片。交给 QQ 发送后保留原消息的回执处理。 */
export async function withBrowserFile<T>(
  api: UploadApi,
  binding: Binding,
  bytes: Uint8Array,
  isCurrent: () => boolean,
  send: (uploadId: string) => Promise<T>,
  onProgress?: (received: number, total: number) => void,
  resumeTarget?: string,
  retainRejected?: (result: T) => boolean,
  signal?: AbortSignal,
): Promise<T> {
  if (!bytes.length || bytes.length > BROWSER_FILE_MAX_BYTES)
    throw new Error('请选择 100 MB 以内的非空文件');
  const check = () => {
    signal?.throwIfAborted();
    if (!isCurrent()) throw new Error('账号或会话已切换，未发送文件');
  };
  check();
  const key =
    api.browserFileResume && resumeTarget
      ? `weq-outgoing-file-transfer-v1:${JSON.stringify([binding.expectedAccountConfigId, resumeTarget])}`
      : undefined;
  const digest = key
    ? await hashUploadSource(bytes, bytes.length, { current: check, signal })
    : undefined;
  const saved = key ? readUploadReceipt(key) : undefined;
  let resumed =
    saved?.name === digest && saved
      ? await api.browserFileResume!.mutate({ ...binding, uploadId: saved.id })
      : null;
  if (
    resumed &&
    (resumed.size !== bytes.length ||
      resumed.prefixHash !==
        (await hashUploadSource(bytes, resumed.offset, { current: check, signal })))
  ) {
    await api.browserFileDiscard.mutate({ ...binding, uploadId: resumed.id });
    resumed = null;
  }
  check();
  const stage = resumed ?? (await api.browserFileStart.mutate({ ...binding, size: bytes.length }));
  const { id, binaryChunks } = stage;
  let submitted = false;
  const remember = () =>
    key && digest
      ? rememberUpload(key, id, { name: digest, size: bytes.length, lastModified: 0 })
      : false;
  const canResume = remember();
  const electronBinaryUpload =
    !IS_WEB && typeof window !== 'undefined'
      ? window.weq?.binaryUpload?.stageBrowserFileChunk
      : undefined;
  try {
    onProgress?.(resumed?.offset ?? 0, bytes.length);
    for (
      let offset = resumed?.offset ?? 0;
      offset < bytes.length;
      offset += BROWSER_FILE_CHUNK_BYTES
    ) {
      check();
      const chunk = bytes.subarray(offset, offset + BROWSER_FILE_CHUNK_BYTES);
      let next: { offset: number };
      if (electronBinaryUpload) {
        next = await electronBinaryUpload({
          ...binding,
          uploadId: id,
          offset,
          bytes: chunk,
        });
      } else if (IS_WEB && binaryChunks) {
        next = await stageBinaryBrowserChunk(id, offset, chunk, binding, signal);
      } else {
        let binary = '';
        for (let i = 0; i < chunk.length; i += 8192)
          binary += String.fromCharCode(...chunk.subarray(i, i + 8192));
        next = await api.browserFileChunk.mutate({
          ...binding,
          uploadId: id,
          offset,
          base64: btoa(binary),
        });
      }
      if (next.offset !== offset + chunk.length) throw new Error('附件接收进度不匹配，请重新选择');
      check();
      onProgress?.(next.offset, bytes.length);
    }
    check();
    submitted = true;
    if (key) forgetUpload(key);
    const result = await send(id);
    if (canResume && retainRejected?.(result)) submitted = false;
    return result;
  } finally {
    if (submitted || !canResume)
      await api.browserFileDiscard.mutate({ ...binding, uploadId: id }).catch(() => {});
    else remember();
  }
}
