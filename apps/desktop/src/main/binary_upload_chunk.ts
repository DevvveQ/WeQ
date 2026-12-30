import type { BinaryUploadChunkRequest } from '../shared/binary_upload_ipc';
import { BROWSER_FILE_CHUNK_BYTES } from '../shared/browser_file_upload';

const UUID_RE = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

function asBytes(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) return value;
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return null;
}

export interface BinaryUploadStagingTarget<TOwner extends object = object> {
  checkAppend(owner: TOwner, uploadId: string, offset: number): void;
  append(
    owner: TOwner,
    uploadId: string,
    offset: number,
    bytes: Buffer,
    signal?: AbortSignal,
    verify?: () => void,
  ): Promise<{ offset: number }>;
}

export interface BinaryUploadDeps<TOwner extends object = object> {
  requireOwner: (binding: {
    expectedAccountUin: string;
    expectedAccountConfigId: string;
  }) => TOwner;
  assertOwner: (
    owner: TOwner,
    binding: { expectedAccountUin: string; expectedAccountConfigId: string },
  ) => void;
  runOperation: <T>(fn: () => Promise<T>, name: string) => Promise<T>;
}

/**
 * 校验并写入单个原生二进制 IPC 附件分片（无 Electron 依赖，便于离线单测）。
 */
export async function handleBinaryUploadChunk<TOwner extends object>(
  staging: BinaryUploadStagingTarget<TOwner>,
  raw: unknown,
  opName: string,
  deps: BinaryUploadDeps<TOwner>,
): Promise<{ offset: number }> {
  if (!raw || typeof raw !== 'object') throw new Error('附件分段参数无效。');
  const req = raw as Partial<BinaryUploadChunkRequest>;
  const bytes = asBytes(req.bytes);
  const expectedAccountUin = req.expectedAccountUin;
  const expectedAccountConfigId = req.expectedAccountConfigId;
  const uploadId = req.uploadId;
  const offset = req.offset;
  if (
    typeof expectedAccountUin !== 'string' ||
    !expectedAccountUin ||
    typeof expectedAccountConfigId !== 'string' ||
    !expectedAccountConfigId ||
    typeof uploadId !== 'string' ||
    !UUID_RE.test(uploadId) ||
    typeof offset !== 'number' ||
    !Number.isSafeInteger(offset) ||
    offset < 0
  ) {
    throw new Error('附件分段参数无效。');
  }
  if (!bytes || bytes.byteLength < 1 || bytes.byteLength > BROWSER_FILE_CHUNK_BYTES) {
    throw new Error('附件分段超过 1 MiB 或为空。');
  }
  const binding = { expectedAccountUin, expectedAccountConfigId };
  const owner = deps.requireOwner(binding);
  staging.checkAppend(owner, uploadId, offset);
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const result = await deps.runOperation(
    () =>
      staging.append(owner, uploadId, offset, buffer, undefined, () => {
        deps.assertOwner(owner, binding);
      }),
    opName,
  );
  deps.assertOwner(owner, binding);
  return result;
}
