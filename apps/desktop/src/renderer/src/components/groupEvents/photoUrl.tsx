/**
 * 群聊事件真实配图的渲染端 URL 解析与容错图片组件。
 * 复用 WeQ 既有 `localFileUrl` / `mediaUrl('pic', ...)` 链路，桌面端与 Web 端统一工作。
 */
import { useEffect, useMemo, useState, type CSSProperties } from 'react';
import { ImageOff } from 'lucide-react';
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

export function GroupEventPhotoImg({
  photo,
  alt,
  className,
  style,
}: {
  photo: GroupEventPhoto;
  alt: string;
  className?: string;
  style?: CSSProperties;
}) {
  const candidates = useMemo(() => buildGroupEventPhotoCandidates(photo), [photo]);
  const [idx, setIdx] = useState(0);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setIdx(0);
    setFailed(false);
  }, [photo.id]);

  const src = candidates[idx];
  if (failed || !src) {
    return (
      <div
        className={`weq-ge-photo-fallback ${className ?? ''}`}
        style={style}
        role="img"
        aria-label={alt}
      >
        <ImageOff size={18} aria-hidden />
        <span>图片暂未缓存</span>
      </div>
    );
  }

  return (
    <img
      src={src}
      alt={alt}
      className={className}
      style={style}
      loading="lazy"
      decoding="async"
      onError={() => {
        if (idx + 1 < candidates.length) setIdx(idx + 1);
        else setFailed(true);
      }}
    />
  );
}
