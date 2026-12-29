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
  } | null>(null);
  const measured = dimensions?.src === originalSrc ? dimensions : null;
  const src = visible ? collectionImageUrl(originalSrc, true) : undefined;
  useLayoutEffect(() => {
    setReady(Boolean(src && ref.current?.complete && ref.current.naturalWidth));
  }, [src]);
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
  const resolvedWidth = measured?.width ?? (hasPropDimensions ? Math.round(propWidth) : undefined);
  const resolvedHeight =
    measured?.height ?? (hasPropDimensions ? Math.round(propHeight) : undefined);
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
        if (image.naturalWidth && image.naturalHeight)
          setDimensions({
            src: originalSrc,
            width: image.naturalWidth,
            height: image.naturalHeight,
          });
        onLoad?.(event);
      }}
    />
  );
}
