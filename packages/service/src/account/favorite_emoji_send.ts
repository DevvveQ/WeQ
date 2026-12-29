import { open } from 'node:fs/promises';
import { detectImageFormat } from '@weqbot/protocol';
import { previewFromPath, type EmojiPreviewAddress } from './export/emoji_export';
import {
  favoriteEmojiOriginalUrl,
  fetchVerifiedFavoriteEmojiBytes,
  type FavoriteEmojiCache,
} from './favorite_emoji_cache';

export const FAVORITE_EMOJI_MAX_BYTES = 20 * 1024 * 1024;
const MAX_TOTAL_BYTES = 40 * 1024 * 1024;

interface FavoriteRow {
  hash: string;
  oriPath: string;
  thumbPath: string;
  remoteUrl: string;
}
interface FavoriteSendDeps {
  listRows(): Promise<FavoriteRow[]>;
  resolveFile(
    scope: 'personal' | 'recv',
    bucket: string,
    variant: 'ori' | 'thumb',
    file: string,
  ): Promise<string | null>;
  checkCurrent(): void;
  resolveCachedFavorite?(file: string): string | null;
  resolveCachedFavoriteByHash?(hash: string): string | null;
  ensureCachedFavoriteByHash?(hash: string): Promise<string | null>;
  /** 可选：统一远端下载通过 MD5 校验后同步落盘缓存。 */
  cache?: FavoriteEmojiCache;
  /** 仅测试注入远端字节读取实现；缺省走统一 `fetchVerifiedFavoriteEmojiBytes`。 */
  readRemote?: (url: string, signal?: AbortSignal) => Promise<Uint8Array | null>;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : null;
}
function address(value: Record<string, unknown>): Omit<EmojiPreviewAddress, 'scope'> & {
  scope: EmojiPreviewAddress['scope'] | 'favorite' | 'favorite-remote';
} {
  const { scope, bucket, variant, file } = value;
  if (
    (scope !== 'personal' &&
      scope !== 'recv' &&
      scope !== 'favorite' &&
      scope !== 'favorite-remote') ||
    typeof bucket !== 'string' ||
    (scope === 'recv' ? !/^\d{4}-\d{2}$/.test(bucket) : bucket !== '') ||
    (variant !== 'ori' && variant !== 'thumb') ||
    typeof file !== 'string' ||
    (scope === 'favorite-remote'
      ? !/^[0-9a-f]{32}$/i.test(file)
      : !/^[0-9a-f]{6,}[^/\\]*$/i.test(file)) ||
    file.includes('..')
  )
    throw new Error('收藏表情资源地址无效');
  return { scope, bucket, variant, file };
}
function sameAddress(a: EmojiPreviewAddress | undefined, b: ReturnType<typeof address>): boolean {
  return (
    !!a &&
    a.scope === b.scope &&
    a.bucket === b.bucket &&
    a.variant === b.variant &&
    a.file === b.file
  );
}

/** 有界读取原图；不转码、不改写 QQ 缓存，也不把文件增长读成无限内存。 */
async function readOriginal(path: string): Promise<Buffer> {
  const handle = await open(path, 'r');
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.size <= 0 || st.size > FAVORITE_EMOJI_MAX_BYTES) {
      throw new Error('收藏表情原图为空或超过 20 MiB');
    }
    const buffer = Buffer.alloc(st.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, null);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== st.size) throw new Error('收藏表情原图尚未写入完成，请稍后重试');
    return buffer.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

/** 将收藏草稿的逻辑地址还原为普通图片元素；发送与回执仍交给原有发送链路。 */
export async function prepareFavoriteEmojiElements(
  elements: unknown[],
  deps: FavoriteSendDeps,
): Promise<unknown[]> {
  let rows: FavoriteRow[] | undefined;
  const resolved = new Map<string, Record<string, unknown>>();
  let totalBytes = 0;
  const output: unknown[] = [];
  for (const element of elements) {
    const el = record(element);
    const source = record(el?.source);
    if (source?.kind !== 'favoriteEmoji') {
      output.push(element);
      continue;
    }
    if (el?.kind !== 'image') throw new Error('收藏表情只能作为图片发送');
    const ref = address(source);
    const key = JSON.stringify(ref);
    const cached = resolved.get(key);
    if (cached) {
      output.push(cached);
      continue;
    }
    deps.checkCurrent();
    let bytes: Buffer;
    let hash: string;
    if (ref.scope === 'favorite') {
      const path = ref.variant === 'ori' ? deps.resolveCachedFavorite?.(ref.file) : null;
      if (!path) throw new Error('收藏表情原图缓存已移除，请重新选择');
      bytes = await readOriginal(path);
      hash = ref.file.slice(0, 32);
    } else if (ref.scope === 'favorite-remote') {
      const lowerHash = ref.file.toLowerCase();
      const path =
        ref.variant === 'ori'
          ? (deps.resolveCachedFavoriteByHash?.(lowerHash) ??
            (await deps.ensureCachedFavoriteByHash?.(lowerHash)) ??
            null)
          : null;
      deps.checkCurrent();
      if (!path) throw new Error('收藏表情原图尚未下载成功，请稍后重试');
      bytes = await readOriginal(path);
      hash = lowerHash;
    } else {
      rows ??= await deps.listRows();
      deps.checkCurrent();
      // 旧草稿同样按真实收藏记录查原图，绝不信任渲染进程传来的本机路径或下载地址。
      const matches = rows.filter(
        (row) =>
          sameAddress(previewFromPath(row.oriPath), ref) ||
          sameAddress(previewFromPath(row.thumbPath), ref),
      );
      const row = matches[0];
      if (
        !row ||
        matches.some((other) => other.oriPath !== row.oriPath || other.remoteUrl !== row.remoteUrl)
      ) {
        throw new Error('收藏表情已移除或资源身份不明确，请重新选择');
      }
      const original = previewFromPath(row.oriPath);
      const path =
        original?.variant === 'ori'
          ? await deps.resolveFile(original.scope, original.bucket, 'ori', original.file)
          : null;
      deps.checkCurrent();
      if (path) {
        bytes = await readOriginal(path);
      } else {
        const lowerHash = row.hash.toLowerCase();
        const cachedPath =
          deps.resolveCachedFavoriteByHash?.(lowerHash) ??
          (await deps.ensureCachedFavoriteByHash?.(lowerHash)) ??
          null;
        deps.checkCurrent();
        if (cachedPath) {
          bytes = await readOriginal(cachedPath);
        } else {
          const safeUrl = favoriteEmojiOriginalUrl(row.remoteUrl);
          if (!safeUrl) throw new Error('收藏表情原图不存在，且没有可用的在线原图');
          const downloaded = await fetchVerifiedFavoriteEmojiBytes(safeUrl, {
            expectedMd5: /^[0-9a-f]{32}$/.test(lowerHash) ? lowerHash : undefined,
            maxBytes: FAVORITE_EMOJI_MAX_BYTES,
            timeoutMs: 30_000,
            cache: deps.cache,
            readRemote: deps.readRemote,
          });
          deps.checkCurrent();
          if (!downloaded) throw new Error('收藏表情原图下载或校验失败');
          bytes = Buffer.from(downloaded);
        }
      }
      hash = row.hash;
    }
    deps.checkCurrent();
    const image = detectImageFormat(bytes);
    if (!image.width || !image.height) throw new Error('收藏表情原图损坏或格式不支持');
    totalBytes += bytes.length;
    if (totalBytes > MAX_TOTAL_BYTES)
      throw new Error('本条消息收藏表情原图合计超过 40 MiB，请分开发送');
    const extension = (
      { 1000: 'jpg', 1001: 'png', 1002: 'webp', 1005: 'bmp', 2000: 'gif' } as Record<number, string>
    )[image.format];
    const name = /^[0-9a-f]+$/i.test(hash) ? hash : 'emoji';
    const imageElement = {
      kind: 'image',
      source: bytes,
      fileName: `${name}.${extension}`,
      subType: 1,
      summary: '[表情]',
      width: image.width,
      height: image.height,
      picFormat: image.format,
    };
    resolved.set(key, imageElement);
    output.push(imageElement);
  }
  deps.checkCurrent();
  return output;
}
