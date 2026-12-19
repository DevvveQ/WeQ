import { createHash } from 'node:crypto';
import { chatImageFileLocalPath, isChatImageFileCandidate } from './message_filter';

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
  const localPath = chatImageFileLocalPath(element);
  const md5 = typeof data?.md5Bytes === 'string' ? data.md5Bytes : '';
  const token = typeof data?.fileToken === 'string' ? data.fileToken : '';
  const cacheKey = /^[a-f\d]{32}$/i.test(md5)
    ? md5.toLowerCase()
    : privateFile && token
      ? createHash('md5').update(token).digest('hex')
      : undefined;
  return { ...(localPath ? { localPath } : {}), ...(cacheKey ? { cacheKey } : {}) };
}

/** 文件缩略图使用独立 64 位缓存身份，不冒充普通图片内容 MD5。 */
export function chatFileThumbnailCacheKey(
  accountUin: string,
  token: string,
  name: string,
  path = '',
): string {
  return createHash('sha256')
    .update(JSON.stringify(['weq-file-thumb', accountUin, token, name, token ? '' : path]))
    .digest('hex');
}

const THUMBNAIL_SIZES = new Set([64, 128, 256, 320, 384, 512, 750, 1024]);

/** 私聊与群文件的缩略图参数不同；保留已签名查询串的原始编码。 */
export function chatFileThumbnailUrl(original: string, scene: 'c2c' | 'group', size = 750): string {
  if (!THUMBNAIL_SIZES.has(size)) throw new Error('文件缩略图尺寸档位不支持');
  const hash = original.indexOf('#');
  const fragment = hash < 0 ? '' : original.slice(hash);
  const base = hash < 0 ? original : original.slice(0, hash);
  const question = base.indexOf('?');
  const path = question < 0 ? base : base.slice(0, question);
  const query = question < 0 ? '' : base.slice(question + 1);
  const parts = query.split('&').filter((part) => part && !/^(?:isthumb|size)=/i.test(part));
  if (scene === 'c2c') parts.push('isthumb=1');
  parts.push(`size=${size}*${size}`);
  return `${path}?${parts.join('&')}${fragment}`;
}
