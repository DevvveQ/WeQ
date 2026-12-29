import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ImgHTMLAttributes,
} from 'react';
import { collectionImageUrl } from '../lib/resourceUrl';
import { useDataSaver } from '../lib/dataSaver';

const MAX_DIMENSION_CACHE = 500;
const cachedImageDimensions = new Map<string, { width: number; height: number }>();

function rememberImageDimensions(src: string, width: number, height: number): void {
  if (!width || !height) return;
  if (cachedImageDimensions.has(src)) cachedImageDimensions.delete(src);
  cachedImageDimensions.set(src, { width, height });
  if (cachedImageDimensions.size > MAX_DIMENSION_CACHE) {
    const oldest = cachedImageDimensions.keys().next().value;
    if (oldest !== undefined) cachedImageDimensions.delete(oldest);
  }
}

/** 离屏移除 src；列表和正文只解码小图，原图由灯箱单独取得。 */
export function CollectionImage({
  originalSrc,
  onLoad,
  style,
  ...props
}: Omit<ImgHTMLAttributes<HTMLImageElement>, 'src'> & { originalSrc: string }) {
  const ref = useRef<HTMLImageElement>(null);
  const [visible, setVisible] = useState(false);
  const [ready, setReady] = useState(false);
  useDataSaver((state) => (state.enabled ? state.behavior.dataSaverImageLoading : null));
  const [dimensions, setDimensions] = useState<{
    src: string;
    width: number;
    height: number;
  } | null>(() => {
    const known = cachedImageDimensions.get(originalSrc);
    return known ? { src: originalSrc, ...known } : null;
  });
  const effectiveDimensions =
    dimensions?.src === originalSrc ? dimensions : (cachedImageDimensions.get(originalSrc) ?? null);
  const src = visible ? collectionImageUrl(originalSrc, true) : undefined;
  useLayoutEffect(() => {
    const image = ref.current;
    const isComplete = Boolean(src && image?.complete && image.naturalWidth);
    setReady(isComplete);
    if (isComplete && image?.naturalWidth && image.naturalHeight) {
      rememberImageDimensions(originalSrc, image.naturalWidth, image.naturalHeight);
      setDimensions({ src: originalSrc, width: image.naturalWidth, height: image.naturalHeight });
    }
  }, [src, originalSrc]);
  useEffect(() => {
    const image = ref.current;
    if (!image) return;
    const view = image.ownerDocument.defaultView;
    const Observer = view?.IntersectionObserver;
    if (!Observer) {
      setVisible(true);
      return;
    }
    let intersecting = false;
    const update = () =>
      setVisible(intersecting && image.ownerDocument.visibilityState !== 'hidden');
    const observer = new Observer(
      (entries) => {
        intersecting = entries.some((entry) => entry.isIntersecting);
        update();
      },
      { rootMargin: '200px' },
    );
    observer.observe(image);
    image.ownerDocument.addEventListener('visibilitychange', update);
    return () => {
      observer.disconnect();
      image.ownerDocument.removeEventListener('visibilitychange', update);
    };
  }, []);
  const propWidth = Number(props.width);
  const propHeight = Number(props.height);
  const hasPropDimensions =
    Number.isFinite(propWidth) && propWidth > 0 && Number.isFinite(propHeight) && propHeight > 0;
  const resolvedWidth =
    effectiveDimensions?.width ?? (hasPropDimensions ? Math.round(propWidth) : undefined);
  const resolvedHeight =
    effectiveDimensions?.height ?? (hasPropDimensions ? Math.round(propHeight) : undefined);
  const dimensionStyle =
    resolvedWidth && resolvedHeight
      ? ({
          '--weq-col-img-w': String(resolvedWidth),
          '--weq-col-img-h': String(resolvedHeight),
        } as CSSProperties)
      : undefined;
  const mergedStyle =
    ready && !dimensionStyle
      ? style
      : {
          ...dimensionStyle,
          ...style,
          ...(ready ? undefined : { visibility: 'hidden' as const }),
        };
  const loadingClass = ready
    ? props.className
    : [props.className, 'is-loading'].filter(Boolean).join(' ');
  return (
    <img
      {...props}
      className={loadingClass || undefined}
      ref={ref}
      width={resolvedWidth}
      height={resolvedHeight}
      src={src}
      loading="lazy"
      decoding="async"
      style={mergedStyle}
      onLoad={(event) => {
        const image = event.currentTarget;
        if (src) setReady(true);
        if (image.naturalWidth && image.naturalHeight) {
          rememberImageDimensions(originalSrc, image.naturalWidth, image.naturalHeight);
          setDimensions({
            src: originalSrc,
            width: image.naturalWidth,
            height: image.naturalHeight,
          });
        }
        onLoad?.(event);
      }}
    />
  );
}
