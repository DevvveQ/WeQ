import { accountGatewayPath } from './accountGateway';
import { client } from '../trpc/client';
import { IS_WEB } from './target.shared';
import { useViewState } from '../state/view';
import {
  BROWSER_FILE_CHUNK_BYTES,
  PICKED_BROWSER_FILE_MAX_BYTES,
  PICKED_FILE_UPLOAD_PREFIX,
} from '../../../shared/browser_file_upload';
import {
  forgetUpload,
  readUploadReceipt,
  rememberUpload,
  sameUploadFile,
  uploadPrefixHash,
} from './uploadContinuation';

export type AccountFileKind = 'image' | 'record' | 'video' | 'file';
type FileBinding = { expectedAccountUin: string; expectedAccountConfigId: string };

export function hasElectronBinaryUpload(): boolean {
  return (
    !IS_WEB &&
    typeof window !== 'undefined' &&
    typeof window.weq?.binaryUpload?.stagePickedChunk === 'function'
  );
}

export function chooseBrowserFile(accept = '', signal?: AbortSignal): Promise<File | null> {
  return chooseBrowserFiles(accept, false, signal).then((files) => files[0] ?? null);
}
export function chooseBrowserFiles(
  accept = '',
  multiple = true,
  signal?: AbortSignal,
): Promise<File[]> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.multiple = multiple;
    input.hidden = true;
    let settled = false;
    const cleanup = () => {
      signal?.removeEventListener('abort', abort);
      input.remove();
    };
    const abort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(signal?.reason ?? new DOMException('已取消选择文件', 'AbortError'));
    };
    const finish = (files: File[]) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(files);
    };
    signal?.addEventListener('abort', abort, { once: true });
    input.addEventListener('change', () => finish(Array.from(input.files ?? [])), { once: true });
    input.addEventListener('cancel', () => finish([]), { once: true });
    document.body.append(input);
    try {
      input.click();
    } catch (error) {
      settled = true;
      cleanup();
      reject(error);
    }
  });
}

/** File 按片读取，不将大文件整体装进 JS 内存。桌面保持原生文件框。 */
export async function pickAccountFile(
  kind: AccountFileKind,
  binding?: FileBinding,
  signal?: AbortSignal,
  onProgress?: (received: number, total: number) => void,
) {
  signal?.throwIfAborted();
  if (!IS_WEB) return client.account.pickSendFile.mutate({ kind });
  const uin = useViewState.getState().openedUin;
  const file = await chooseBrowserFile(
    kind === 'image'
      ? 'image/*'
      : kind === 'video'
        ? 'video/*'
        : kind === 'record'
          ? 'audio/*'
          : '',
    signal,
  );
  if (!file) return null;
  if (useViewState.getState().openedUin !== uin) throw new Error('账号已切换，请重新选择附件');
  return stageAccountFile(file, binding, signal, onProgress);
}

export async function stageAccountFile(
  file: File,
  expected?: FileBinding,
  signal?: AbortSignal,
  onProgress?: (received: number, total: number) => void,
  format?: 'silk',
) {
  signal?.throwIfAborted();
  if (!file.size || file.size > PICKED_BROWSER_FILE_MAX_BYTES)
    throw new Error('请选择小于 4 GiB 的非空文件');
  const config = expected
    ? { uin: expected.expectedAccountUin, configId: expected.expectedAccountConfigId }
    : await client.account.getAccountConfig.query();
  if (!config?.configId || !config.uin) throw new Error('请先打开账号');
  const binding = {
    expectedAccountUin: String(config.uin),
    expectedAccountConfigId: config.configId,
  };
  const check = () => {
    signal?.throwIfAborted();
    if (useViewState.getState().openedUin !== binding.expectedAccountUin)
      throw new Error('账号已切换，请重新选择附件');
  };
  check();
  const key = `weq-picked-file-transfer-v1:${JSON.stringify([binding.expectedAccountConfigId, file.name, format])}`;
  const saved = readUploadReceipt(key);
  let resumed: Awaited<ReturnType<typeof client.account.pickedFileResume.mutate>> = null;
  if (saved && sameUploadFile(saved, file)) {
    resumed = await client.account.pickedFileResume.mutate({ ...binding, uploadId: saved.id });
    if (
      resumed &&
      (resumed.size !== file.size ||
        resumed.prefixHash !== (await uploadPrefixHash(file, resumed.offset, check, signal)))
    ) {
      await client.account.pickedFileDiscard.mutate({ ...binding, uploadId: saved.id });
      resumed = null;
    }
  }
  check();
  const stage =
    resumed ??
    (await client.account.pickedFileStart.mutate({
      ...binding,
      size: file.size,
      name: file.name,
    }));
  const { id, binaryChunks } = stage;
  const canResume = rememberUpload(key, id, file);
  const electronBinaryStage =
    !IS_WEB && typeof window !== 'undefined'
      ? window.weq?.binaryUpload?.stagePickedChunk
      : undefined;
  let finishing = false;
  try {
    onProgress?.(resumed?.offset ?? 0, file.size);
    check();
    for (
      let offset = resumed?.offset ?? 0;
      offset < file.size;
      offset += BROWSER_FILE_CHUNK_BYTES
    ) {
      check();
      const part = file.slice(offset, offset + BROWSER_FILE_CHUNK_BYTES);
      const next = electronBinaryStage
        ? await stageElectronBinaryChunk(id, offset, part, binding, check, electronBinaryStage)
        : IS_WEB && binaryChunks
          ? await stageBinaryChunk(id, offset, part, binding, signal)
          : await stageLegacyChunk(id, offset, part, binding, check);
      if (next.offset !== offset + part.size) throw new Error('附件接收进度不匹配');
      check();
      onProgress?.(next.offset, file.size);
    }
    check();
    finishing = true;
    forgetUpload(key);
    const completed = await client.account.pickedFileFinish.mutate({
      ...binding,
      uploadId: id,
      ...(format ? { format } : {}),
    });
    check();
    return {
      ...completed,
      uploadId: id,
    };
  } catch (error) {
    if (finishing || !canResume || signal?.aborted) {
      forgetUpload(key);
      await client.account.pickedFileDiscard.mutate({ ...binding, uploadId: id }).catch(() => {});
    }
    throw error;
  }
}

async function stageElectronBinaryChunk(
  id: string,
  offset: number,
  part: Blob,
  binding: FileBinding,
  check: () => void,
  stagePickedChunk: NonNullable<Window['weq']['binaryUpload']>['stagePickedChunk'],
) {
  const bytes = new Uint8Array(await part.arrayBuffer());
  check();
  return stagePickedChunk({
    ...binding,
    uploadId: id,
    offset,
    bytes,
  });
}

async function stageBinaryChunk(
  id: string,
  offset: number,
  part: Blob,
  binding: FileBinding,
  signal?: AbortSignal,
) {
  const response = await fetch(
    accountGatewayPath(PICKED_FILE_UPLOAD_PREFIX + encodeURIComponent(id)),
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

async function stageLegacyChunk(
  id: string,
  offset: number,
  part: Blob,
  binding: FileBinding,
  check: () => void,
) {
  const bytes = new Uint8Array(await part.arrayBuffer());
  check();
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192)
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return client.account.pickedFileChunk.mutate({
    ...binding,
    uploadId: id,
    offset,
    base64: btoa(binary),
  });
}

const STAGED_SEND_MEDIA_KINDS = new Set(['image', 'video', 'bubbleVideo', 'flashPhoto']);

function safeUploadName(raw: string, kind: string): string {
  const fallback = kind === 'video' || kind === 'bubbleVideo' ? 'video.mp4' : 'image.png';
  const cleaned = Array.from(raw.replaceAll(/[\\/:]/g, '_'), (char) =>
    char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127 ? '' : char,
  )
    .join('')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') return fallback;
  if (cleaned.length <= 255) return cleaned;
  const dot = cleaned.lastIndexOf('.');
  const ext = dot > 0 && cleaned.length - dot <= 16 ? cleaned.slice(dot) : '';
  return `${cleaned.slice(0, 255 - ext.length)}${ext}`;
}

function fileToStage(element: Record<string, unknown>, hasBinding: boolean): File | null {
  const kind = String(element.kind ?? '');
  if (!STAGED_SEND_MEDIA_KINDS.has(kind)) return null;
  const electronBinary = hasElectronBinaryUpload();
  if (!IS_WEB && !electronBinary) return null;
  const source = element.source;
  if (source instanceof File) {
    if (!IS_WEB && !hasBinding) return null;
    const safe = safeUploadName(source.name || String(element.fileName ?? ''), kind);
    return source.name === safe
      ? source
      : new File([source], safe, { type: source.type, lastModified: source.lastModified });
  }
  if (source instanceof Uint8Array && source.byteLength > 0) {
    if (IS_WEB) {
      if (source.byteLength <= BROWSER_FILE_CHUNK_BYTES) return null;
    } else if (!hasBinding) {
      return null;
    }
    const safe = safeUploadName(String(element.fileName ?? ''), kind);
    return new File([new Uint8Array(source)], safe);
  }
  return null;
}

/**
 * 将发送元素中的无路径媒体（Web 的 File / >1 MiB 字节，以及 Electron 原生二进制 IPC 下
 * 的全部 File / Uint8Array 字节）改为分段暂存路径，消除 tRPC+superjson 十进制数组展开，
 * 并在调用结束后回收。
 */
export async function withStagedSendElements<T>(
  elements: readonly unknown[],
  binding: FileBinding | undefined,
  options: {
    signal?: AbortSignal;
    onProgress?: (received: number, total: number) => void;
  },
  run: (elements: unknown[]) => Promise<T>,
): Promise<T> {
  const hasBinding = Boolean(binding?.expectedAccountUin && binding?.expectedAccountConfigId);
  const targets = elements.map((raw) =>
    raw && typeof raw === 'object' ? fileToStage(raw as Record<string, unknown>, hasBinding) : null,
  );
  if (!targets.some(Boolean)) return run([...elements]);
  if (!binding?.expectedAccountUin || !binding.expectedAccountConfigId)
    throw new Error('账号来源未就绪，请重新打开会话');
  const totalBytes = targets.reduce((sum, file) => sum + (file?.size ?? 0), 0);
  const stagedIds: string[] = [];
  const next = [...elements];
  let completedBytes = 0;
  try {
    for (let i = 0; i < targets.length; i++) {
      const file = targets[i];
      if (!file) continue;
      options.signal?.throwIfAborted();
      const staged = await stageAccountFile(file, binding, options.signal, (received) =>
        options.onProgress?.(completedBytes + received, totalBytes),
      );
      stagedIds.push(staged.uploadId);
      completedBytes += file.size;
      next[i] = { ...(next[i] as Record<string, unknown>), source: staged.path };
    }
    return await run(next);
  } finally {
    for (const uploadId of stagedIds) {
      void client.account.pickedFileDiscard.mutate({ ...binding, uploadId }).catch(() => {});
    }
  }
}
