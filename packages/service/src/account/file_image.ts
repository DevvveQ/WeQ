import { createHash } from 'node:crypto';
import { isChatImageFileCandidate } from './message_filter';

/** 不检查磁盘：调用方仍需校验文件存在且可解码，不能把候选当作已显示图片。 */
export function chatImageFileThumbnail(
  element: Parameters<typeof isChatImageFileCandidate>[0],
  privateFile = false,
):
  | {
      localPath?: string;
      cacheKey?: string;
    }
  | undefined {
  if (!isChatImageFileCandidate(element)) return undefined;
  const data = element.data as Record<string, unknown> | undefined;
  const rawPath = typeof data?.fileThumbLocalPath === 'string' ? data.fileThumbLocalPath : '';
  const localPath = rawPath.replace(/^::NTOSFull::/, '');
  const md5 = typeof data?.md5Bytes === 'string' ? data.md5Bytes : '';
  const token = typeof data?.fileToken === 'string' ? data.fileToken : '';
  const cacheKey = /^[a-f\d]{32}$/i.test(md5)
    ? md5.toLowerCase()
    : privateFile && token
      ? createHash('md5').update(token).digest('hex')
      : undefined;
  return { ...(localPath ? { localPath } : {}), ...(cacheKey ? { cacheKey } : {}) };
}
