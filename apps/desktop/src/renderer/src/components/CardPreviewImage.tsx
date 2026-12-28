import { useContext, useEffect, useLayoutEffect, useState, type ImgHTMLAttributes } from 'react';
import { Image as ImageIcon } from 'lucide-react';
import { useDataSaver } from '../lib/dataSaver';
import { inlineImageUrl, interactiveMediaUrl } from '../lib/resourceUrl';
import { CardImagePreviewContext } from './CardPreviewImage.shared';
import { openMediaPreview } from './mediaPreviewStore.shared';
import { useTabActive } from './RetainedTabs.shared';
import { ShimmerImage } from './ShimmerImage';

function CardImage(props: ImgHTMLAttributes<HTMLImageElement>) {
  const [image, setImage] = useState<HTMLImageElement | null>(null);
  const [ready, setReady] = useState(false);
  useLayoutEffect(() => {
    if (
      props.src &&
      image?.complete &&
      image.naturalWidth > 0 &&
      image.getAttribute('src') === props.src
    ) {
      setReady(true);
      return;
    }
    setReady(false);
  }, [image, props.src]);
  return (
    <img
      {...props}
      ref={setImage}
      style={ready ? props.style : { ...props.style, visibility: 'hidden' }}
      onLoad={(event) => {
        setReady(true);
        props.onLoad?.(event);
      }}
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
  previewable,
}: {
  src: string;
  className: string;
  label?: string;
  fallbackSrc?: string | readonly string[];
  /** 只有已退到此占位图时才重试主图。缩略图和本地封面加载成功时不重试。 */
  retryPlaceholder?: string | undefined;
  hideUnavailable?: boolean;
  mediaLoading?: boolean;
  /** 显式控制是否允许点击查看大图；缺省继承外层 CardImagePreviewContext。 */
  previewable?: boolean;
}) {
  const inheritedPreviewable = useContext(CardImagePreviewContext);
  const canPreview = previewable ?? inheritedPreviewable;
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
        title={label}
        aria-label={label}
        onKeyDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          setRequested(automatic);
          setFailure(undefined);
        }}
      >
        <ImageIcon className="weq-card-load-image-icon" size={22} strokeWidth={1.5} aria-hidden />
        <span className="weq-card-load-image-text">{label}</span>
      </button>
    );
  }
  const openPreview = (ownerDocument: Document) => {
    openMediaPreview({
      items: [{ key: url, kind: 'image', src: url }],
      initialKey: url,
      label: '图片预览',
      ownerDocument,
    });
  };
  const props: ImgHTMLAttributes<HTMLImageElement> = {
    className: canPreview ? `${className} weq-card-preview-zoomable` : className,
    src: url,
    alt: '',
    loading: requested === automatic ? ('eager' as const) : ('lazy' as const),
    onError: () => {
      setFailure({ primary, failed: [...failed, url] });
    },
    ...(canPreview
      ? {
          role: 'button',
          tabIndex: 0,
          title: '点击查看大图',
          'aria-label': '查看大图',
          onClick: (event) => {
            event.stopPropagation();
            openPreview(event.currentTarget.ownerDocument);
          },
          onKeyDown: (event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              event.stopPropagation();
              openPreview(event.currentTarget.ownerDocument);
            }
          },
        }
      : {}),
  };
  return mediaLoading ? (
    <ShimmerImage key={url} {...props} mediaLoading />
  ) : (
    <CardImage key={url} {...props} />
  );
}
