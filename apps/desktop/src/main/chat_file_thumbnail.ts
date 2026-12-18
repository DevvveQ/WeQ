import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { managedMediaDownload } from '@weq/service';

/** 只缓存验证过的图片缩略图；不写回 QQ 的 `fileThumbLocalPath`。 */
export async function cachedChatFileThumbnail(input: {
  cacheDir: string;
  identity: readonly unknown[];
  resolveUrl: () => Promise<string>;
  signal: AbortSignal;
  check: () => void;
}): Promise<string | null> {
  const key = createHash('sha256').update(JSON.stringify(input.identity)).digest('hex');
  const path = join(input.cacheDir, 'file-thumb', `${key}.jpg`);
  input.check();
  try {
    const stat = await lstat(path);
    if (stat.isFile() && !stat.isSymbolicLink()) return path;
  } catch {
    /* cache miss */
  }
  const url = await input.resolveUrl().catch(() => '');
  input.check();
  if (!url) return null;
  const result = await managedMediaDownload(url, path, {
    signal: input.signal,
    expectedKind: 'image',
    maxBytes: 8 * 1024 * 1024,
    attempts: 1,
    reportActivity: false,
  });
  input.check();
  return result.ok ? path : null;
}
