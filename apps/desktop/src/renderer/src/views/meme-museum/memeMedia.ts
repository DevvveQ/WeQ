import type { MemeItemSummary } from '@weq/service';
import { mediaUrl } from '../../lib/resourceUrl';

/**
 * 为博物馆藏品构造本地优先的预览 URL（桌面走 `weq-media://`，Web 自动映射 `/_media/`）。
 */
export function buildMemeImageUrls(
  item: Pick<
    MemeItemSummary,
    | 'kind'
    | 'md5'
    | 'fileName'
    | 'fileToken'
    | 'originalUrl'
    | 'packId'
    | 'marketHash'
    | 'picSubType'
    | 'firstTime'
    | 'lastTime'
    | 'lastFileName'
    | 'lastFileToken'
    | 'lastOriginalUrl'
    | 'lastSendTimeMs'
  >,
  variant: 'thumb' | 'full' = 'thumb',
): string[] {
  if (item.kind === 'superface') return [];

  if (item.kind === 'mface') {
    if (!item.packId || !item.marketHash) return [];
    const primary = mediaUrl('mface', {
      pack: item.packId,
      hash: item.marketHash,
      ...(variant === 'full' ? { intent: 'interactive' } : {}),
    });
    const teaFallback = mediaUrl('mface', {
      pack: item.packId,
      hash: item.marketHash,
      enc: 'tea',
    });
    return primary === teaFallback ? [primary] : [primary, teaFallback];
  }

  const name = item.lastFileName || item.fileName || (item.md5 ? `${item.md5}.jpg` : '');
  const token = item.lastFileToken || item.fileToken || '';
  const orig = item.lastOriginalUrl || item.originalUrl || '';
  const timeMs =
    item.lastSendTimeMs > 0 ? item.lastSendTimeMs : (item.lastTime || item.firstTime) * 1000;

  const baseParams: Record<string, string | number> = {
    t: timeMs,
    name,
    ...(token ? { token } : {}),
    ...(item.md5 ? { md5: item.md5 } : {}),
    ...(orig ? { orig } : {}),
    recv: item.picSubType === 1 ? 1 : 0,
  };

  const urls: string[] = [];
  if (variant === 'thumb') {
    urls.push(mediaUrl('pic', { ...baseParams, v: 'thumb' }));
    urls.push(mediaUrl('pic', baseParams));
  } else {
    urls.push(mediaUrl('pic', { ...baseParams, intent: 'interactive' }));
    urls.push(mediaUrl('pic', { ...baseParams, v: 'thumb' }));
  }

  // 若首次发送时间与最近发送时间不在同月，补充首次时间的候选路径（避免最近月缓存未命中）。
  const firstMs = item.firstTime * 1000;
  if (firstMs > 0 && Math.abs(firstMs - timeMs) > 25 * 86400 * 1000) {
    urls.push(
      mediaUrl('pic', {
        ...baseParams,
        t: firstMs,
        name: item.fileName || name,
        ...(item.fileToken ? { token: item.fileToken } : {}),
      }),
    );
  }

  return [...new Set(urls)];
}
