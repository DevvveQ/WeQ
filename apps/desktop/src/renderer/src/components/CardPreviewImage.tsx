import { useEffect, useState, type ImgHTMLAttributes } from 'react';
import { useDataSaver } from '../lib/dataSaver';
import { inlineImageUrl, interactiveMediaUrl } from '../lib/resourceUrl';
import { useTabActive } from './RetainedTabs.shared';
import { ShimmerImage } from './ShimmerImage';

function CardImage(props: ImgHTMLAttributes<HTMLImageElement>) {
  const [ready, setReady] = useState(false);
  return (
    <img
      {...props}
      style={ready ? undefined : { visibility: 'hidden' }}
      onLoad={() => setReady(true)}
    />
  );
}

export function CardPreviewImage({
  src,
  className,
  label = '加载配图',
  fallbackSrc,
  retryPlaceholder,
  hideUnavailable,
  mediaLoading,
}: {
  src: string;
  className: string;
  label?: string;
  fallbackSrc?: string | readonly string[];
  /** 只有已退到此占位图时才重试主图。缩略图和本地封面加载成功时不重试。 */
  retryPlaceholder?: string | undefined;
  hideUnavailable?: boolean;
  mediaLoading?: boolean;
}) {
  const limited = useDataSaver((state) => state.enabled && !state.behavior.dataSaverLinkPreviews);
  const automatic = inlineImageUrl(src, 'link-preview');
  const [requested, setRequested] = useState('');
  const [failure, setFailure] = useState<{ primary: string; failed: string[] }>();
  const interactive = requested === automatic;
  const primary = interactive ? interactiveMediaUrl(automatic) : automatic;
  const failed = failure?.primary === primary ? failure.failed : [];
  const fallbacks = typeof fallbackSrc === 'string' ? [fallbackSrc] : (fallbackSrc ?? []);
  const url = !failed.includes(primary)
    ? primary
    : fallbacks
        .map((source) => inlineImageUrl(source, 'link-preview'))
        .map((source) => (interactive ? interactiveMediaUrl(source) : source))
        .find((source) => source && !failed.includes(source));
  const active = useTabActive();
  const retry =
    active &&
    !limited &&
    !interactive &&
    retryPlaceholder &&
    primary !== url &&
    url === inlineImageUrl(retryPlaceholder, 'link-preview');
  useEffect(() => {
    if (!retry) return;
    // 封面可能晚于卡片可读。后台重试期间保留占位图，成功后再切换，避免反复闪烁。
    const delays = [10_000, 40_000, 120_000];
    const probe = new Image();
    let timer: number;
    let attempt = 0;
    const schedule = () => {
      const delay = delays[attempt++];
      if (delay === undefined) return;
      timer = window.setTimeout(() => {
        probe.src = primary;
      }, delay);
    };
    probe.onload = () => setFailure(undefined);
    probe.onerror = schedule;
    schedule();
    return () => {
      window.clearTimeout(timer);
      probe.onload = probe.onerror = null;
      probe.removeAttribute('src');
    };
  }, [primary, retry]);
  if (!url) {
    if (!limited && hideUnavailable) return null;
    return (
      <button
        type="button"
        className={`${className} weq-card-load-image`}
        onKeyDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          setRequested(automatic);
          setFailure(undefined);
        }}
      >
        {label}
      </button>
    );
  }
  const props = {
    className,
    src: url,
    alt: '',
    loading: requested === automatic ? ('eager' as const) : ('lazy' as const),
    onError: () => {
      setFailure({ primary, failed: [...failed, url] });
    },
  };
  return mediaLoading ? (
    <ShimmerImage key={url} {...props} mediaLoading />
  ) : (
    <CardImage key={url} {...props} />
  );
}
