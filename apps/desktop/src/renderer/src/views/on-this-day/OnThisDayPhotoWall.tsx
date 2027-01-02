import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Eye, LocateFixed, X } from 'lucide-react';
import {
  isOfflineReasonRetryable,
  type MediaUnavailableState,
} from '../../../../shared/media_placeholder';
import { LoadingSpinner } from '../../components/LoadingIndicator';
import { MediaPlaceholderBody } from '../../components/MediaPlaceholder';
import { describeMediaPlaceholder } from '../../components/MediaPlaceholder.shared';
import { OverlayLayer } from '../../components/OverlayLayer';
import { fetchChatThumbnailWithMeta, isMediaUnavailableReply } from '../../lib/chatThumbnail';
import { topSurface } from '../../lib/surfaceEscape';
import {
  buildPhotoCandidates,
  type FeatureGapPreviewTarget,
  type FeatureMessageLocateTarget,
  type OnThisDayPhotoExt,
} from './types';

type PhotoLoadState =
  | { status: 'loading' }
  | { status: 'loaded'; src: string }
  | { status: 'unavailable'; unavailable: MediaUnavailableState };

function unavailablePriority(state: MediaUnavailableState['state']): number {
  switch (state) {
    case 'unsafe-preview':
      return 4;
    case 'deferred':
      return 3;
    case 'offline':
      return 2;
    case 'failed':
      return 1;
  }
}

function usePhotoBlob(
  photo: OnThisDayPhotoExt,
  variant: 'thumb' | 'original',
  retrySeq: number,
): PhotoLoadState {
  const candidates = useMemo(() => buildPhotoCandidates(photo, variant), [photo, variant]);
  const [state, setState] = useState<PhotoLoadState>(() =>
    photo.directUrl ? { status: 'loaded', src: photo.directUrl } : { status: 'loading' },
  );

  useEffect(() => {
    if (photo.directUrl) {
      setState({ status: 'loaded', src: photo.directUrl });
      return undefined;
    }
    if (candidates.length === 0) {
      setState({ status: 'unavailable', unavailable: { state: 'failed' } });
      return undefined;
    }

    const controller = new AbortController();
    let activeObjectUrl: string | null = null;
    setState({ status: 'loading' });

    void (async () => {
      let bestUnavailable: MediaUnavailableState | null = null;

      for (const candidate of candidates) {
        if (controller.signal.aborted) return;
        try {
          const reply = await fetchChatThumbnailWithMeta(candidate, controller.signal);
          if (controller.signal.aborted) return;

          if (reply && !isMediaUnavailableReply(reply)) {
            const url =
              typeof URL.createObjectURL === 'function'
                ? URL.createObjectURL(reply.blob)
                : candidate;
            if (controller.signal.aborted) {
              if (url !== candidate && typeof URL.revokeObjectURL === 'function') {
                URL.revokeObjectURL(url);
              }
              return;
            }
            activeObjectUrl = url !== candidate ? url : null;
            setState({ status: 'loaded', src: url });
            return;
          }

          if (reply && isMediaUnavailableReply(reply)) {
            if (reply.state === 'unsafe-preview') {
              setState({ status: 'unavailable', unavailable: reply });
              return;
            }
            if (
              !bestUnavailable ||
              unavailablePriority(reply.state) > unavailablePriority(bestUnavailable.state)
            ) {
              bestUnavailable = reply;
            }
          }
        } catch {
          if (controller.signal.aborted) return;
          if (typeof navigator !== 'undefined' && navigator.onLine === false) {
            if (
              !bestUnavailable ||
              unavailablePriority('offline') > unavailablePriority(bestUnavailable.state)
            ) {
              bestUnavailable = { state: 'offline', reason: 'network' };
            }
          }
        }
      }

      if (!controller.signal.aborted) {
        setState({
          status: 'unavailable',
          unavailable: bestUnavailable ?? { state: 'failed' },
        });
      }
    })();

    return () => {
      controller.abort();
      if (activeObjectUrl && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(activeObjectUrl);
      }
    };
  }, [candidates, retrySeq, photo.directUrl]);

  return state;
}

function isLikelyExpiredPhoto(sendTimeSec: number): boolean {
  return Date.now() / 1000 - sendTimeSec > 14 * 86_400;
}

function PhotoTile({
  photo,
  highlighted,
  onOpenLightbox,
}: {
  photo: OnThisDayPhotoExt;
  highlighted?: boolean;
  onOpenLightbox: () => void;
}) {
  const [retrySeq, setRetrySeq] = useState(0);
  const loadState = usePhotoBlob(photo, 'thumb', retrySeq);
  const expired = isLikelyExpiredPhoto(photo.sendTime);

  if (loadState.status === 'unavailable') {
    const { unavailable } = loadState;
    const retryable =
      unavailable.state === 'deferred' ||
      unavailable.state === 'failed' ||
      (unavailable.state === 'offline' && isOfflineReasonRetryable(unavailable.reason));
    const opensLightbox = unavailable.state === 'unsafe-preview' || !retryable;
    const interactive = unavailable.state === 'unsafe-preview' || retryable;
    const copy = describeMediaPlaceholder({
      state: unavailable.state,
      reason: unavailable.reason,
      fileSize: photo.fileSize,
      expired,
      interactive,
    });

    return (
      <button
        type="button"
        className="weq-otd-photo-tile is-failed"
        title={copy.tooltip}
        aria-label={`${photo.convName} ${photo.timeText}，${copy.title}${copy.action ? `，${copy.action}` : ''}`}
        onClick={() => {
          if (opensLightbox) onOpenLightbox();
          else setRetrySeq((n) => n + 1);
        }}
      >
        <span
          className="weq-otd-photo-placeholder weq-image-placeholder"
          data-placeholder-state={unavailable.state}
          data-interactive={copy.interactive ? '' : undefined}
        >
          <MediaPlaceholderBody
            state={unavailable.state}
            reason={unavailable.reason}
            fileSize={photo.fileSize}
            expired={expired}
            interactive={interactive}
          />
        </span>
        <span className="weq-otd-photo-caption">
          <span className="weq-otd-photo-conv">{photo.convName}</span>
          <span className="weq-otd-photo-time">{photo.timeText}</span>
        </span>
      </button>
    );
  }

  return (
    <button
      type="button"
      data-anchor-id={photo.anchorId ?? photo.id}
      className={`weq-otd-photo-tile${loadState.status === 'loaded' ? ' is-loaded' : ' is-loading'}${highlighted ? ' is-anchor-pulse' : ''}`}
      onClick={onOpenLightbox}
    >
      {loadState.status === 'loaded' ? (
        <img
          src={loadState.src}
          alt={`${photo.convName} ${photo.timeText} 的照片`}
          loading="lazy"
          decoding="async"
          draggable={false}
        />
      ) : (
        <span className="weq-otd-photo-placeholder is-pending" aria-hidden>
          <LoadingSpinner size="sm" />
        </span>
      )}
      <span className="weq-otd-photo-caption">
        <span className="weq-otd-photo-conv">{photo.convName}</span>
        <span className="weq-otd-photo-time">{photo.timeText}</span>
      </span>
    </button>
  );
}

function LightboxImage({ photo }: { photo: OnThisDayPhotoExt }) {
  const [retrySeq, setRetrySeq] = useState(0);
  const loadState = usePhotoBlob(photo, 'original', retrySeq);
  const expired = isLikelyExpiredPhoto(photo.sendTime);

  useEffect(() => {
    setRetrySeq(0);
  }, [photo.id]);

  if (loadState.status === 'loading') {
    return (
      <div className="weq-otd-lightbox-loading" role="status" aria-live="polite">
        <LoadingSpinner size="lg" />
      </div>
    );
  }

  if (loadState.status === 'unavailable') {
    const { unavailable } = loadState;
    const retryable =
      unavailable.state === 'deferred' ||
      unavailable.state === 'failed' ||
      (unavailable.state === 'offline' && isOfflineReasonRetryable(unavailable.reason));
    const copy = describeMediaPlaceholder({
      state: unavailable.state,
      reason: unavailable.reason,
      fileSize: photo.fileSize,
      expired,
      interactive: retryable,
    });

    return (
      <button
        type="button"
        className="weq-otd-lightbox-fallback-btn"
        disabled={!retryable}
        title={copy.tooltip}
        onClick={() => {
          if (retryable) setRetrySeq((n) => n + 1);
        }}
      >
        <span
          className="weq-otd-lightbox-placeholder weq-image-placeholder"
          data-placeholder-state={unavailable.state}
          data-interactive={copy.interactive ? '' : undefined}
        >
          <MediaPlaceholderBody
            state={unavailable.state}
            reason={unavailable.reason}
            fileSize={photo.fileSize}
            expired={expired}
            interactive={retryable}
          />
        </span>
      </button>
    );
  }

  return (
    <img
      key={loadState.src}
      src={loadState.src}
      alt={`${photo.convName} 的照片`}
      className="weq-otd-lightbox-img"
      draggable={false}
    />
  );
}

export function OnThisDayPhotoWall({
  year,
  dateKey,
  photos,
  expiredPhotoCount = 0,
  highlightAnchorId,
  onPreviewPhoto,
  onOpenGapPreview,
  onLocateMessage,
}: {
  year: number;
  dateKey: string;
  photos: readonly OnThisDayPhotoExt[];
  /** 未缓存的远端历史图片数量：用轻巧单行提示展示，不铺灰块占位。 */
  expiredPhotoCount?: number;
  highlightAnchorId?: string | null;
  onPreviewPhoto?: (photo: OnThisDayPhotoExt) => void;
  onOpenGapPreview?: (target: FeatureGapPreviewTarget) => void;
  onLocateMessage?: (target: FeatureMessageLocateTarget) => void;
}) {
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const lightboxRef = useRef<HTMLDivElement>(null);
  const activePhoto = activeIndex != null ? (photos[activeIndex] ?? null) : null;
  const closeLightbox = useCallback(() => setActiveIndex(null), []);

  useEffect(() => {
    if (activeIndex == null || photos.length <= 1) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      const layer = lightboxRef.current?.closest('.weq-overlay-layer');
      if (layer && topSurface(document) !== layer) return;
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        setActiveIndex((prev) =>
          prev == null ? null : (prev - 1 + photos.length) % photos.length,
        );
      } else {
        event.preventDefault();
        setActiveIndex((prev) => (prev == null ? null : (prev + 1) % photos.length));
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [activeIndex, photos.length]);

  if (photos.length === 0 && expiredPhotoCount <= 0) return null;

  return (
    <div className="weq-otd-block" data-memory-module="photos">
      <div className="weq-otd-block-head">
        <span className="weq-otd-block-label">实拍照片墙</span>
        <span className="weq-otd-block-meta">
          {photos.length > 0 ? `${photos.length} 张可预览` : '无本地缓存原图'}
        </span>
      </div>

      {photos.length > 0 ? (
        <div className="weq-otd-photo-grid">
          {photos.map((photo, index) => (
            <PhotoTile
              key={photo.id}
              photo={photo}
              highlighted={Boolean(
                highlightAnchorId &&
                  (photo.anchorId === highlightAnchorId || photo.id === highlightAnchorId),
              )}
              onOpenLightbox={() => setActiveIndex(index)}
            />
          ))}
        </div>
      ) : null}

      {expiredPhotoCount > 0 ? (
        <p className="weq-otd-expired-note">
          另有 {expiredPhotoCount} 张历史图片未在本地缓存，已略过空白占位。
        </p>
      ) : null}

      <OverlayLayer
        open={Boolean(activePhoto)}
        onClose={closeLightbox}
        className="weq-otd-lightbox-scrim"
        focusContainerOnOpen
      >
        {activePhoto ? (
          <div
            ref={lightboxRef}
            className="weq-otd-lightbox"
            role="dialog"
            aria-modal="true"
            aria-label={`${year} 年照片预览`}
          >
            <header className="weq-otd-lightbox-head">
              <div className="weq-otd-lightbox-meta">
                <strong>{activePhoto.convName}</strong>
                <div className="weq-otd-lightbox-sub">
                  <span>{activePhoto.senderName}</span>
                  <span>
                    {dateKey} {activePhoto.timeText}
                  </span>
                </div>
              </div>
              <div className="weq-otd-lightbox-actions">
                {activePhoto.source !== 'qzone' && (onPreviewPhoto || onOpenGapPreview) && (
                  <button
                    type="button"
                    className="weq-set-btn"
                    onClick={() => {
                      if (onPreviewPhoto) {
                        onPreviewPhoto(activePhoto);
                      } else {
                        onOpenGapPreview?.({
                          kind: activePhoto.kind,
                          conv: activePhoto.conv,
                          title: activePhoto.convName,
                          msgId: activePhoto.msgId,
                          msgSeq: activePhoto.msgSeq,
                          senderUid: activePhoto.senderUid,
                          senderUin: activePhoto.senderUin,
                        });
                      }
                      closeLightbox();
                    }}
                  >
                    <Eye size={14} aria-hidden />
                    <span>预览前后文</span>
                  </button>
                )}
                {activePhoto.source !== 'qzone' && onLocateMessage && (
                  <button
                    type="button"
                    className="weq-set-btn weq-set-btn-primary"
                    onClick={() => {
                      onLocateMessage({
                        kind: activePhoto.kind,
                        conv: activePhoto.conv,
                        msgId: activePhoto.msgId,
                        msgSeq: activePhoto.msgSeq,
                        sendTime: activePhoto.sendTime,
                      });
                      closeLightbox();
                    }}
                  >
                    <LocateFixed size={14} aria-hidden />
                    <span>定位原消息</span>
                  </button>
                )}
                <button
                  type="button"
                  className="weq-otd-icon-btn"
                  aria-label="关闭大图预览"
                  title="关闭"
                  onClick={closeLightbox}
                >
                  <X size={18} />
                </button>
              </div>
            </header>

            <div className="weq-otd-lightbox-stage">
              {photos.length > 1 && (
                <button
                  type="button"
                  className="weq-otd-lightbox-nav is-prev"
                  aria-label="上一张"
                  title="上一张"
                  onClick={() =>
                    setActiveIndex((prev) =>
                      prev == null ? 0 : (prev - 1 + photos.length) % photos.length,
                    )
                  }
                >
                  <ChevronLeft size={20} />
                </button>
              )}

              <LightboxImage photo={activePhoto} />

              {photos.length > 1 && (
                <button
                  type="button"
                  className="weq-otd-lightbox-nav is-next"
                  aria-label="下一张"
                  title="下一张"
                  onClick={() =>
                    setActiveIndex((prev) => (prev == null ? 0 : (prev + 1) % photos.length))
                  }
                >
                  <ChevronRight size={20} />
                </button>
              )}
            </div>

            {photos.length > 1 && (
              <footer className="weq-otd-lightbox-foot">
                <span>
                  {(activeIndex ?? 0) + 1} / {photos.length}
                </span>
              </footer>
            )}
          </div>
        ) : null}
      </OverlayLayer>
    </div>
  );
}
