import { Check, Images } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import type { MultiSelectionItemProps } from '../hooks/useMultiSelection';
import { useAlbumMediaLoadAction } from '../hooks/useMediaLoadAction';
import { ShimmerImage } from './ShimmerImage';
import { MediaLoadingRing } from './TransferRing';
import { MediaPlaceholderBody } from './MediaPlaceholder';
import '../styles/qzone-album-dialog.css';

export function QzoneAlbumTile({
  name,
  cover,
  coverAlt,
  videoPreviewSource,
  subtitle,
  indicator,
  sensitiveName,
  selected,
  onSelect,
  onOpen,
  selectionProps,
}: {
  name: string;
  cover: string;
  coverAlt: string;
  /** 独立视频网格在打开预览前先读封面，缺封面时原位准备第一帧。 */
  videoPreviewSource?: string;
  subtitle: ReactNode;
  indicator?: ReactNode;
  sensitiveName?: boolean;
  selected: boolean;
  onSelect?: () => void;
  onOpen?: () => void;
  selectionProps?: MultiSelectionItemProps;
}) {
  const [unusableCover, setUnusableCover] = useState<string>();
  const previewVideo = videoPreviewSource !== undefined;
  const prepareVideo = previewVideo && (!cover || cover === unusableCover);
  const media = useAlbumMediaLoadAction(prepareVideo ? videoPreviewSource : cover, coverAlt);
  return (
    <div className={`weq-qzal-album-card${selected ? ' is-checked' : ''}`} {...selectionProps}>
      {onSelect ? (
        <button
          type="button"
          className={`weq-qzal-media-check${selected ? ' is-on' : ''}`}
          aria-label={`选择${coverAlt} ${name}`}
          aria-pressed={selected}
          onClick={onSelect}
        >
          {selected ? <Check size={12} /> : null}
        </button>
      ) : null}
      <button
        type="button"
        className="weq-qzal-album-open"
        onClick={onOpen && (previewVideo ? () => media.activate(onOpen) : onOpen)}
        disabled={!onOpen}
        aria-busy={media.loading || undefined}
        aria-label={previewVideo ? `${media.label}：${name}` : undefined}
        title={previewVideo ? media.label : name}
      >
        <span className="weq-qzal-album-cover weq-media-frame">
          {prepareVideo && media.requested ? (
            <video
              key={media.src}
              src={media.src}
              preload="auto"
              muted
              playsInline
              onLoadedData={media.onLoad}
              onError={media.onError}
            />
          ) : !prepareVideo && cover ? (
            <ShimmerImage
              mediaLoading
              reuseRemoteCache
              src={media.src}
              alt={`${coverAlt}封面`}
              loading={media.loading ? 'eager' : 'lazy'}
              hint={previewVideo ? media.hint : undefined}
              placeholderState={previewVideo ? media.state : undefined}
              placeholderReason={previewVideo ? media.reason : undefined}
              referrerPolicy="no-referrer"
              onLoad={previewVideo ? media.onLoad : undefined}
              onError={
                previewVideo
                  ? () => {
                      media.onError();
                      if (media.requested && videoPreviewSource) setUnusableCover(cover);
                    }
                  : undefined
              }
            />
          ) : prepareVideo ? (
            <span
              className="weq-image-placeholder"
              data-placeholder-state={videoPreviewSource ? (media.state ?? 'deferred') : 'failed'}
              data-interactive={videoPreviewSource && onOpen && media.retryable ? '' : undefined}
            >
              <MediaPlaceholderBody
                state={videoPreviewSource ? (media.state ?? 'deferred') : 'failed'}
                reason={media.reason}
                label="视频"
                hint={videoPreviewSource ? (media.hint ?? '点击加载') : undefined}
                interactive={Boolean(videoPreviewSource && onOpen && media.retryable)}
              />
            </span>
          ) : (
            <span className="weq-qzal-album-cover-empty">
              <Images size={22} aria-hidden />
            </span>
          )}
          {prepareVideo && media.loading ? (
            <span className="weq-image-placeholder" data-pending="">
              <MediaLoadingRing label="正在加载视频" />
            </span>
          ) : null}
          {prepareVideo && media.requested && media.state ? (
            <span
              className="weq-image-placeholder"
              data-placeholder-state={media.state}
              data-interactive={onOpen && media.retryable ? '' : undefined}
            >
              <MediaPlaceholderBody
                state={media.state}
                reason={media.reason}
                label="视频"
                hint={media.hint}
                interactive={Boolean(onOpen && media.retryable)}
              />
            </span>
          ) : null}
          {indicator}
        </span>
        <span className="weq-qzal-album-meta">
          <strong data-privacy-sensitive={sensitiveName || undefined}>{name}</strong>
          <small>{subtitle}</small>
        </span>
      </button>
    </div>
  );
}
