import type { GroupEventPhoto } from '@weq/service';
import { localFileUrl, mediaUrl } from '../../lib/resourceUrl';

export function buildGroupEventPhotoCandidates(photo: GroupEventPhoto): string[] {
  const candidates: string[] = [];
  if (photo.localPath) {
    const local = localFileUrl(photo.localPath);
    if (local) candidates.push(local);
  }
  const params: Record<string, string | number> = {
    t: photo.sendTime * 1000,
    name: photo.fileName,
    token: photo.fileToken,
    lookup: 2,
    scene: 'group',
    intent: 'interactive',
  };
  if (photo.md5) params.md5 = photo.md5;
  if (photo.originalUrl) params.orig = photo.originalUrl;
  if (photo.thumbnailUrl) params.small = photo.thumbnailUrl;

  if (photo.fileName || photo.fileToken || photo.md5 || photo.originalUrl) {
    candidates.push(mediaUrl('pic', params));
    candidates.push(mediaUrl('pic', { ...params, v: 'thumb' }));
  }
  if (/^https?:\/\//i.test(photo.originalUrl) && !candidates.includes(photo.originalUrl)) {
    candidates.push(photo.originalUrl);
  }
  return candidates;
}
