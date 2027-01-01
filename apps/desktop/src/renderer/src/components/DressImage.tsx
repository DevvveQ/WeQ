import { useContext, useEffect, useEffectEvent, type ImgHTMLAttributes } from 'react';
import { Image as ImageIcon } from 'lucide-react';
import { useAvatarImage } from '../hooks/useAvatarImage';
import { CdnContext } from '../lib/cdn';
import { useDataSaver } from '../lib/dataSaver';
import { observePlaceholderAnimation } from '../lib/placeholderAnimation';
import { publicDressImage } from '../lib/remoteImage';
import { dressUrl, thumbnailPolicyRequest } from '../lib/resourceUrl';
import { ShimmerImage } from './ShimmerImage';
import { MediaLoadingRing } from './TransferRing';
import { MediaPlaceholderBody } from './MediaPlaceholder';
import {
  isOfflineReasonRetryable,
  type MediaOfflineReason,
  type MediaPlaceholderState,
} from '../../../shared/media_placeholder';

type Props = ImgHTMLAttributes<HTMLImageElement> & {
  src: string;
  placeholder?: boolean;
  mediaLoading?: boolean;
  hint?: string;
  placeholderState?: MediaPlaceholderState;
  placeholderReason?: MediaOfflineReason;
  placeholderLabel?: string;
  placeholderInteractive?: boolean;
  onUnavailable?: () => void;
  onLoadFailed?: () => void;
  reuseRemoteCache?: boolean;
};

/** 名片和挂件沿用原电脑地址；只有新版 Remote 将公开图片变成缓存优先的请求。 */
export function DressImage({
  src,
  placeholder,
  mediaLoading,
  hint,
  placeholderState,
  placeholderReason,
  placeholderLabel,
  placeholderInteractive,
  onUnavailable,
  onLoadFailed,
  reuseRemoteCache,
  onError,
  ...rest
}: Props) {
  const { remote, remoteDress } = useContext(CdnContext);
  const candidate = remote && src.startsWith('https://tianquan.gtimg.cn/') ? dressUrl(src) : src;
  const proxy =
    remote && candidate.startsWith('/_media/dress?')
      ? new URL(candidate, 'https://weq.invalid')
      : null;
  const publicImage = proxy && publicDressImage(proxy);
  const fallback = publicImage ? candidate : src;
  if (remoteDress && publicImage && proxy.searchParams.get('intent') !== 'interactive')
    return (
      <CachedDressImage
        src={fallback}
        placeholder={placeholder}
        mediaLoading={mediaLoading}
        hint={hint}
        placeholderState={placeholderState}
        placeholderReason={placeholderReason}
        placeholderLabel={placeholderLabel}
        placeholderInteractive={placeholderInteractive}
        onUnavailable={onUnavailable}
        onLoadFailed={onLoadFailed}
        onError={onError}
        {...rest}
      />
    );
  const failed: Props['onError'] = (event) => {
    onError?.(event);
    onLoadFailed?.();
  };
  if (placeholder)
    return (
      <ShimmerImage
        src={fallback}
        mediaLoading={mediaLoading}
        hint={hint}
        placeholderState={placeholderState}
        placeholderReason={placeholderReason}
        placeholderLabel={placeholderLabel}
        placeholderInteractive={placeholderInteractive}
        reuseRemoteCache={reuseRemoteCache}
        onError={failed}
        {...rest}
      />
    );
  return <img src={fallback} onError={failed} {...rest} alt={rest.alt ?? ''} />;
}

function CachedDressImage({
  src,
  placeholder,
  mediaLoading = false,
  hint,
  placeholderState,
  placeholderReason,
  placeholderLabel,
  placeholderInteractive,
  onError,
  onLoad,
  onUnavailable,
  onLoadFailed,
  ...rest
}: Props) {
  const allowed = useDataSaver((state) => !state.enabled || state.behavior.dataSaverDress);
  const source = `${thumbnailPolicyRequest(src).src}&_weq_dress_direct=${allowed ? '1' : '0'}`;
  const image = useAvatarImage(source);
  const reportFailure = useEffectEvent(() => {
    onLoadFailed?.();
    if (allowed) onUnavailable?.();
  });
  useEffect(() => {
    if (image.failed) reportFailure();
  }, [image.failed, allowed, source]);
  const ready = Boolean(image.loaded && !image.failed && image.src);
  const pending = Boolean(source) && !image.failed && !hint && !placeholderState;
  const showRing = Boolean(mediaLoading && pending);
  const resolvedPlaceholderInteractive = Boolean(
    placeholderState &&
      (placeholderInteractive ?? true) &&
      (placeholderState !== 'offline' || isOfflineReasonRetryable(placeholderReason)),
  );
  const img = (
    <img
      {...rest}
      key={image.src}
      ref={image.ref}
      src={image.src}
      alt={rest.alt ?? ''}
      aria-hidden={placeholder && !ready ? true : undefined}
      style={placeholder ? { ...rest.style, opacity: ready ? rest.style?.opacity : 0 } : rest.style}
      onLoad={(event) => {
        image.onLoad();
        onLoad?.(event);
      }}
      onError={(event) => {
        image.onError();
        onError?.(event);
      }}
    />
  );
  if (!placeholder) return img;
  return (
    <>
      {!ready ? (
        <span
          className="weq-image-placeholder"
          data-pending={pending ? '' : undefined}
          data-placeholder-state={!showRing ? placeholderState : undefined}
          data-interactive={!showRing && resolvedPlaceholderInteractive ? '' : undefined}
          role={showRing ? undefined : 'img'}
          aria-label={image.failed ? `${rest.alt || '图片'}未加载` : rest.alt || '图片'}
        >
          {showRing ? (
            <MediaLoadingRing label="正在加载图片" />
          ) : placeholderState ? (
            <MediaPlaceholderBody
              state={placeholderState}
              reason={placeholderReason}
              label={placeholderLabel || rest.alt || '图片'}
              hint={hint}
              interactive={resolvedPlaceholderInteractive}
            />
          ) : (
            <>
              {pending && !mediaLoading ? (
                <span ref={observePlaceholderAnimation} className="weq-shimmer-block" aria-hidden />
              ) : null}
              <ImageIcon size={28} strokeWidth={1.5} aria-hidden />
              {hint ? (
                <span className="weq-image-placeholder-hint" aria-hidden>
                  {hint}
                </span>
              ) : null}
            </>
          )}
        </span>
      ) : null}
      {img}
    </>
  );
}
