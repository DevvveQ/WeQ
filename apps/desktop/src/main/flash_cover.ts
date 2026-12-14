import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { networkFetch } from '@weq/network';
import { type FlashTransferClient, mediaSignature } from '@weq/service';
import { writeFileAtomic } from '@weq/service/atomic-write';
import { scopedNetworkAllowed } from '@weq/service/network-scope';
import { FLASH_PREVIEW_MAX_BYTES, isFlashPreviewImage } from '../shared/flash_transfer';
import { readResponseBytes } from './bounded_response';
import { imagePreview } from './image_preview';

function coverPath(root: string, account: string, id: string) {
  const hash = createHash('sha256')
    .update(JSON.stringify([account, id]))
    .digest('hex');
  return join(root, 'flash-covers', `${hash}.webp`);
}

/** 只缓存按账号、文件集隔离的缩图。同名、同大小的两条闪传也可能属于不同文件。 */
export async function saveFlashCover(
  root: string,
  account: string,
  id: string,
  bytes: Buffer,
  signal?: AbortSignal,
) {
  const preview = await imagePreview(async () => bytes, signal);
  await writeFileAtomic(coverPath(root, account, id), preview).catch(() => {});
  return preview;
}

export async function flashCoverResponse(
  client: Pick<FlashTransferClient, 'singleFile' | 'getDownloadUrl'>,
  root: string,
  account: string,
  request: Request,
  check: () => void,
): Promise<Response> {
  const q = new URL(request.url).searchParams;
  const id = q.get('id');
  const size = Number(q.get('size'));
  const missing = () => new Response(null, { status: 404 });
  if (!account || !id || id.length > 256) return missing();
  const response = (preview: Buffer) => {
    check();
    return new Response(new Uint8Array(preview), {
      headers: {
        'Content-Type': 'image/webp',
        'Cache-Control': 'private, no-store',
      },
    });
  };
  try {
    const local = await readFile(coverPath(root, account, id)).catch(() => null);
    if (local?.length) return response(local);
    // 省流量下原件和链接预览都允许自动加载时才联网。缓存始终可读。
    if (
      !Number.isSafeInteger(size) ||
      size <= 0 ||
      size > FLASH_PREVIEW_MAX_BYTES ||
      !scopedNetworkAllowed('inline-image') ||
      !scopedNetworkAllowed('link-preview')
    )
      return missing();

    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(12_000)]);
    check();
    const file = await client.singleFile(id, signal);
    if (!file || file.fileSize !== size || !isFlashPreviewImage(file.name)) return missing();
    check();
    // 只使用服务端针对该文件集签发的地址，消息正文不能传入原件链接或本地路径。
    const url = new URL(await client.getDownloadUrl(file.physicalId, signal));
    if (url.protocol !== 'https:' || !/(^|\.)qfile\.qq\.com$/i.test(url.hostname) || url.port)
      return missing();
    check();
    const res = await networkFetch(url, { signal, redirect: 'error', credentials: 'omit' });
    if (!res.ok) {
      await res.body?.cancel();
      return missing();
    }
    const bytes = await readResponseBytes(res, size, signal, check);
    if (bytes.length !== size || !mediaSignature(bytes, 'image')) return missing();
    check();
    return response(await saveFlashCover(root, account, id, bytes, signal));
  } catch {
    return missing();
  }
}
