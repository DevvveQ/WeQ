import { useEffect, useMemo, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  ImageOff,
  LocateFixed,
  MessageSquareText,
  X,
} from 'lucide-react';
import type { OnThisDayPhoto } from '@weq/service/on-this-day';
import {
  buildPhotoCandidates,
  type FeatureGapPreviewTarget,
  type FeatureMessageLocateTarget,
} from './types';

function PhotoTile({ photo, onClick }: { photo: OnThisDayPhoto; onClick: () => void }) {
  const candidates = useMemo(() => buildPhotoCandidates(photo, 'thumb'), [photo]);
  const [srcIndex, setSrcIndex] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setSrcIndex(0);
    setLoaded(false);
    setFailed(false);
  }, [candidates]);

  const currentSrc = candidates[srcIndex];

  return (
    <button
      type="button"
      className={`weq-otd-photo-tile${loaded ? ' is-loaded' : ''}${failed ? ' is-failed' : ''}`}
      onClick={onClick}
    >
      {!failed && currentSrc ? (
        <img
          src={currentSrc}
          alt={`${photo.convName} ${photo.timeText} 的照片`}
          loading="lazy"
          decoding="async"
          draggable={false}
          onLoad={() => setLoaded(true)}
          onError={() => {
            if (srcIndex + 1 < candidates.length) setSrcIndex((prev) => prev + 1);
            else setFailed(true);
          }}
        />
      ) : (
        <div className="weq-otd-photo-fallback" aria-hidden>
          <ImageOff size={18} />
          <span>图片暂不可用</span>
        </div>
      )}
      <span className="weq-otd-photo-caption">
        <span className="weq-otd-photo-conv">{photo.convName}</span>
        <span className="weq-otd-photo-time">{photo.timeText}</span>
      </span>
    </button>
  );
}

function LightboxImage({ photo }: { photo: OnThisDayPhoto }) {
  const candidates = useMemo(() => buildPhotoCandidates(photo, 'original'), [photo]);
  const [srcIndex, setSrcIndex] = useState(0);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setSrcIndex(0);
    setFailed(false);
  }, [candidates]);

  const src = candidates[srcIndex];
  if (failed || !src) {
    return (
      <div className="weq-otd-lightbox-fallback">
        <ImageOff size={32} />
        <p>本地缓存未找到这张原图，可直接打开前后文查看或触发回源</p>
      </div>
    );
  }
  return (
    <img
      key={src}
      src={src}
      alt={`${photo.convName} 的照片`}
      className="weq-otd-lightbox-img"
      draggable={false}
      onError={() => {
        if (srcIndex + 1 < candidates.length) setSrcIndex((prev) => prev + 1);
        else setFailed(true);
      }}
    />
  );
}

export function OnThisDayPhotoWall({
  year,
  dateKey,
  photos,
  onOpenGapPreview,
  onLocateMessage,
}: {
  year: number;
  dateKey: string;
  photos: readonly OnThisDayPhoto[];
  onOpenGapPreview?: (target: FeatureGapPreviewTarget) => void;
  onLocateMessage?: (target: FeatureMessageLocateTarget) => void;
}) {
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const activePhoto = activeIndex != null ? (photos[activeIndex] ?? null) : null;

  useEffect(() => {
    if (activeIndex == null) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setActiveIndex(null);
      else if (event.key === 'ArrowLeft') {
        setActiveIndex((prev) =>
          prev == null ? null : (prev - 1 + photos.length) % photos.length,
        );
      } else if (event.key === 'ArrowRight') {
        setActiveIndex((prev) => (prev == null ? null : (prev + 1) % photos.length));
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeIndex, photos.length]);

  if (photos.length === 0) return null;

  return (
    <div className="weq-otd-block">
      <div className="weq-otd-block-head">
        <span className="weq-otd-block-label">当日图片</span>
        <span className="weq-otd-block-meta">{photos.length} 张</span>
      </div>

      <div className="weq-otd-photo-grid">
        {photos.map((photo, index) => (
          <PhotoTile key={photo.id} photo={photo} onClick={() => setActiveIndex(index)} />
        ))}
      </div>

      {activePhoto && (
        <div
          className="weq-otd-lightbox-scrim"
          role="dialog"
          aria-modal="true"
          aria-label={`${year} 年照片预览`}
          onClick={() => setActiveIndex(null)}
        >
          <div className="weq-otd-lightbox" onClick={(event) => event.stopPropagation()}>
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
                {onOpenGapPreview && (
                  <button
                    type="button"
                    className="weq-otd-btn weq-otd-btn-ghost"
                    onClick={() => {
                      onOpenGapPreview({
                        kind: activePhoto.kind,
                        conv: activePhoto.conv,
                        title: activePhoto.convName,
                        msgId: activePhoto.msgId,
                        msgSeq: activePhoto.msgSeq,
                        senderUid: activePhoto.senderUid,
                        senderUin: activePhoto.senderUin,
                      });
                      setActiveIndex(null);
                    }}
                  >
                    <MessageSquareText size={14} aria-hidden />
                    <span>预览前后文</span>
                  </button>
                )}
                {onLocateMessage && (
                  <button
                    type="button"
                    className="weq-otd-btn weq-otd-btn-accent"
                    onClick={() => {
                      onLocateMessage({
                        kind: activePhoto.kind,
                        conv: activePhoto.conv,
                        msgId: activePhoto.msgId,
                        msgSeq: activePhoto.msgSeq,
                        sendTime: activePhoto.sendTime,
                      });
                      setActiveIndex(null);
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
                  onClick={() => setActiveIndex(null)}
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
        </div>
      )}
    </div>
  );
}
