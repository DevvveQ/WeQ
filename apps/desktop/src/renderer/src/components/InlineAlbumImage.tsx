import type { ReactElement } from 'react';
import { useAlbumMediaLoadAction } from '../hooks/useMediaLoadAction';
import { albumMediaUrl } from '../lib/resourceUrl';
import { openMediaPreview } from './mediaPreviewStore.shared';
import { ShimmerImage } from './ShimmerImage';

/** 行内相册/远端图片：省流量或失败时支持点击原位加载，就绪后点击打开预览。 */
export function InlineAlbumImage({
  src,
  alt,
  className,
}: {
  src: string;
  alt: string;
  className?: string;
}): ReactElement {
  const label = alt || '图片';
  const media = useAlbumMediaLoadAction(albumMediaUrl(src), label);
  return (
    <button
      type="button"
      className="weq-media-inline"
      aria-label={media.label}
      title={media.label}
      aria-busy={media.loading || undefined}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') event.stopPropagation();
      }}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        const ownerDocument = event.currentTarget.ownerDocument;
        media.activate(() =>
          openMediaPreview({
            items: [{ key: media.src, kind: 'image', src: media.src, title: label }],
            ownerDocument,
          }),
        );
      }}
    >
      <ShimmerImage
        src={media.src}
        alt={alt}
        className={className}
        loading={media.loading ? 'eager' : 'lazy'}
        mediaLoading
        reuseRemoteCache
        hint={media.hint}
        placeholderState={media.state}
        onLoad={media.onLoad}
        onError={media.onError}
      />
    </button>
  );
}
