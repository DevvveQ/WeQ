/**
 * 群聊事件真实配图的渲染端 URL 解析与容错图片组件。
 * 复用 WeQ 既有 `localFileUrl` / `mediaUrl('pic', ...)` 链路，桌面端与 Web 端统一工作。
 */
import { useEffect, useMemo, useState, type CSSProperties } from 'react';
import type { GroupEventPhoto } from '@weq/service';
import { cn } from '../../im-template/template/classNames';
import { MediaPlaceholderBody } from '../MediaPlaceholder';
import { buildGroupEventPhotoCandidates } from './photoUrl.shared';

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
        className={cn('weq-ge-photo-fallback', className)}
        style={style}
        role="img"
        aria-label={alt}
      >
        <span className="weq-image-placeholder" data-placeholder-state="failed">
          <MediaPlaceholderBody state="failed" label="图片" interactive={false} />
        </span>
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
