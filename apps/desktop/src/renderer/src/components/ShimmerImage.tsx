/**
 * 图片未就绪时隐藏浏览器的 alt 文字，显示带 shimmer 的图形占位。
 *
 * 渲染为「占位图形 + <img>」两个同级元素，不改动调用方的布局结构——只需
 * 保证父容器 `position: relative`（绝大多数缩略图 / 封面容器已具备，见各 CSS）。
 * `src` 变化（含失败回退换源）时会重置 shimmer；`onLoad` / `onError` 与调用方
 * 的处理器合并执行，失败时撤掉 shimmer 避免一直闪烁（调用方通常随后换源或
 * 显示兜底图标）。
 */

import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useContext,
  useRef,
  useState,
  useSyncExternalStore,
  type ImgHTMLAttributes,
  type ReactElement,
} from 'react';
import { Image as ImageIcon, ImageOff } from 'lucide-react';
import { useRenderDocument, resourceForRenderDocument } from '../lib/renderDocument';
import { useAvatarUrl } from '../hooks/useAvatarUrl';
import { observePlaceholderAnimation } from '../lib/placeholderAnimation';
import { useTabActive } from './RetainedTabs.shared';
import { ChatImageCacheContext } from './ChatImageCacheProvider.shared';
import '../styles/chat-image-preview.css';
import { useDataSaver } from '../lib/dataSaver';
import { thumbnailPolicyRequest } from '../lib/resourceUrl';
import { MediaLoadingRing } from './TransferRing';
import { requestRemoteImage } from '../lib/remoteImage';
import { createChatImageUrl } from '../lib/chatImageCache';
import {
  putRemoteCachedMedia,
  readRemoteCachedMedia,
  remoteCachedResource,
  remoteDataCacheStatus,
} from '../lib/remoteDataCache';
import { fetchChatThumbnail } from '../lib/chatThumbnail';
import { MessageImageContext } from '../lib/messageImageContext';
import { isRemoteClient } from '../lib/remoteClient';

const noSubscription = () => () => {};
const noBudget = () => 0;

export function ShimmerImage({
  className,
  alt = '',
  onLoad,
  onError,
  suspendOffscreen = false,
  mediaLoading = false,
  remoteImageSrc,
  abortableThumbnail = false,
  onThumbnailError,
  reuseRemoteCache = false,
  hint,
  placeholderState,
  ...rest
}: ImgHTMLAttributes<HTMLImageElement> & {
  suspendOffscreen?: boolean;
  mediaLoading?: boolean;
  remoteImageSrc?: string | null;
  abortableThumbnail?: boolean;
  onThumbnailError?: (state: 'deferred' | 'failed') => void;
  reuseRemoteCache?: boolean;
  hint?: string;
  placeholderState?: 'deferred' | 'failed';
}): ReactElement {
  const [loaded, setLoaded] = useState(false);
  const limited = useDataSaver((state) => state.enabled);
  useDataSaver((state) => (state.enabled ? state.behavior : null));
  const noPrefetch = useDataSaver((state) => state.enabled && !state.behavior.dataSaverPrefetch);
  const [failed, setFailed] = useState(false);
  const [image, setImage] = useState<HTMLImageElement | null>(null);
  const ownerDocument = useRenderDocument();
  const messageImage = useContext(MessageImageContext);
  const tabActive = useTabActive();
  const [visible, setVisible] = useState(false);
  const [observed, setObserved] = useState(false);
  const decodeToken = useRef(0);
  const [dimensions, setDimensions] = useState<{ width: number; height: number } | null>(null);
  const avatarSrc = useAvatarUrl(rest.src, false);
  const source = avatarSrc ?? rest.src;
  const request = source ? thumbnailPolicyRequest(source) : { src: source, policyKey: '' };
  const src = request.src
    ? resourceForRenderDocument(remoteCachedResource(request.src), ownerDocument)
    : request.src;
  const remoteLocal = reuseRemoteCache && isRemoteClient() && request.src?.startsWith('/_media/');
  let cacheSource = request.src;
  if (remoteLocal && cacheSource?.includes('_weq_retry=')) {
    const url = new URL(cacheSource, location.origin);
    url.searchParams.delete('_weq_retry');
    cacheSource = url.pathname + url.search;
  }
  // Remote 的旧壳会把刷新戳当作新文件。节点和请求状态用原戳，媒体传输用稳定地址。
  const transportSrc =
    cacheSource !== request.src && cacheSource
      ? resourceForRenderDocument(remoteCachedResource(cacheSource), ownerDocument)
      : src;
  const cache = useContext(ChatImageCacheContext);
  const cacheKey = JSON.stringify([src, rest.srcSet]);
  const imageCache = suspendOffscreen ? cache : null;
  const subscribeImage = useCallback(
    (listener: () => void) => imageCache?.subscribe(cacheKey, listener) ?? noSubscription(),
    [imageCache, cacheKey],
  );
  const retainedSource = useSyncExternalStore(subscribeImage, () => imageCache?.source(cacheKey));
  const budget = useSyncExternalStore(
    imageCache?.subscribeBudget ?? noSubscription,
    imageCache?.getBudget ?? noBudget,
  );
  const readLocal = limited && Boolean(remoteLocal);
  const observeLoading = (mediaLoading || readLocal) && rest.loading === 'lazy';
  const active = messageImage || (tabActive && ((!suspendOffscreen && !observeLoading) || visible));
  const enabled = !suspendOffscreen || active || retainedSource !== undefined;
  // 首次相交探测尚未回调前保持延迟占位，避免离屏暂停图第 1 帧先闪灰框、第 2 帧再瞬间变透明。
  const probingVisibility =
    suspendOffscreen && tabActive && !observed && retainedSource === undefined && !messageImage;
  const directUrl = limited ? null : remoteImageSrc;
  const proxyUrl = abortableThumbnail && !rest.srcSet ? transportSrc : undefined;
  const managed = Boolean(directUrl || proxyUrl || readLocal);
  const requestKey = JSON.stringify([cacheKey, directUrl, proxyUrl, readLocal]);
  const cachedSource = managed ? retainedSource : undefined;
  const [fetched, setFetched] = useState<{
    key: string;
    blob: Blob | null;
    source?: 'local' | 'proxy' | 'error';
  }>();
  const result = fetched?.key === requestKey ? fetched : undefined;
  const blob = result?.blob;
  const [directImage, setDirectImage] = useState<{
    blob: Blob;
    asset: ReturnType<typeof createChatImageUrl>;
  }>();
  const asset = directImage && directImage.blob === blob ? directImage.asset : undefined;
  useLayoutEffect(() => {
    if (!blob) {
      setDirectImage(undefined);
      return;
    }
    const asset = createChatImageUrl(blob);
    const release = asset.retain();
    setDirectImage({ blob, asset });
    return release;
  }, [blob]);
  const displayedSrc = managed
    ? result
      ? blob
        ? asset?.src
        : result.source === 'error'
          ? undefined
          : transportSrc
      : cachedSource
    : transportSrc;
  const showingBlob = Boolean(
    managed &&
      displayedSrc &&
      displayedSrc !== transportSrc &&
      (displayedSrc.startsWith('blob:') || displayedSrc.startsWith('data:')),
  );
  // 仅在是否走直链/回退通道发生变化（非托管 ↔ 托管、或 blob 失败回退 transportSrc）时重建 <img>
  // 隔离旧请求事件；托管首次等待 → 取得 blob 期间保持同一节点，避免重挂与重启 IntersectionObserver。
  const usingTransport = Boolean(!managed || (result && !blob && result.source !== 'error'));
  const reportThumbnailError = useEffectEvent((state: 'deferred' | 'failed') => {
    setFailed(true);
    onThumbnailError?.(state);
  });
  useEffect(() => {
    if (!enabled) {
      setFetched(undefined);
      return;
    }
    if (!active || !managed || cachedSource || result) return;
    const controller = new AbortController();
    const { signal } = controller;
    void (async () => {
      const source = cacheSource;
      const status = directUrl && source ? await remoteDataCacheStatus() : undefined;
      const local =
        (status || readLocal) && source
          ? await readRemoteCachedMedia(source, signal, readLocal)
          : undefined;
      if (signal.aborted) return;
      const direct =
        local?.blob ?? (directUrl ? await requestRemoteImage(directUrl, signal) : null);
      if (!local && direct && source && status && !signal.aborted)
        void putRemoteCachedMedia(source, direct, status);
      if (signal.aborted) return;
      if (direct || !proxyUrl) {
        setFetched({ key: requestKey, blob: direct, source: local ? 'local' : undefined });
        return;
      }
      try {
        // Safari 移除图片节点后仍可继续读原响应，显式取消 fetch 才会释放电脑端队列。
        const blob = await fetchChatThumbnail(proxyUrl, signal);
        if (signal.aborted) return;
        if (!blob || blob === 'deferred') {
          setFetched({ key: requestKey, blob: null, source: 'error' });
          reportThumbnailError(blob === 'deferred' ? 'deferred' : 'failed');
          return;
        }
        setFetched({ key: requestKey, blob, source: 'proxy' });
      } catch {
        if (!signal.aborted) setFetched({ key: requestKey, blob: null });
      }
    })();
    return () => controller.abort();
  }, [
    active,
    directUrl,
    proxyUrl,
    readLocal,
    managed,
    requestKey,
    cacheSource,
    cachedSource,
    enabled,
    result,
  ]);
  const showRing =
    mediaLoading &&
    tabActive &&
    ((!suspendOffscreen && !observeLoading) || active) &&
    enabled &&
    Boolean(src) &&
    !failed &&
    !hint;
  const PlaceholderIcon = placeholderState === 'failed' ? ImageOff : ImageIcon;

  useEffect(() => {
    if (suspendOffscreen && active) return cache?.activate(cacheKey);
  }, [cache, cacheKey, suspendOffscreen, active]);

  // 调大预算时，当前已加载的图片也能加入缓存，不必等一次新的 load。
  useLayoutEffect(() => {
    if (
      !messageImage &&
      budget > 0 &&
      suspendOffscreen &&
      active &&
      image?.complete &&
      image.naturalWidth > 0
    )
      cache?.remember(cacheKey, image, asset);
  }, [cache, cacheKey, budget, suspendOffscreen, active, image, asset, messageImage]);

  useEffect(() => {
    if (messageImage || (!suspendOffscreen && !observeLoading) || !image) return;
    if (!tabActive) {
      setVisible(false);
      setObserved(false);
      return;
    }
    const doc = image.ownerDocument;
    const Observer = doc.defaultView?.IntersectionObserver;
    let intersecting = !Observer;
    let disposed = false;
    const update = () => {
      if (!disposed) {
        setVisible(intersecting && doc.visibilityState !== 'hidden');
        setObserved(true);
      }
    };
    // 更换加载节点时保留可见性，等新节点的观察结果；不能先置 false 造成反复挂载。
    if (!Observer || doc.visibilityState === 'hidden') update();
    const observer = Observer
      ? new Observer(
          (entries) => {
            intersecting = entries.some((entry) => entry.isIntersecting);
            update();
          },
          { rootMargin: noPrefetch || !suspendOffscreen ? '0px' : '200px' },
        )
      : null;
    observer?.observe(image);
    doc.addEventListener('visibilitychange', update);
    return () => {
      disposed = true;
      observer?.disconnect();
      doc.removeEventListener('visibilitychange', update);
    };
  }, [suspendOffscreen, observeLoading, tabActive, ownerDocument, image, noPrefetch, messageImage]);

  // src 变化（首次挂载 / 失败回退换源）时重置；已缓存完成的直接显示，避免闪一下。
  useLayoutEffect(() => {
    decodeToken.current += 1;
    if (
      displayedSrc &&
      image?.complete &&
      image.naturalWidth > 0 &&
      image.getAttribute('src') === displayedSrc
    ) {
      setLoaded(true);
      setFailed(false);
      return;
    }
    setLoaded(false);
    setFailed(false);
  }, [displayedSrc, image, rest.srcSet]);

  useEffect(
    () => () => {
      decodeToken.current += 1;
    },
    [],
  );

  const pendingPlaceholder = Boolean((enabled || probingVisibility) && src && !failed && !hint);

  return (
    <>
      {!enabled || !loaded ? (
        <span
          className="weq-image-placeholder"
          data-pending={pendingPlaceholder ? '' : undefined}
          role={showRing ? undefined : 'img'}
          aria-label={failed ? `${alt || '图片'}未加载` : alt || '图片'}
        >
          {showRing ? (
            <MediaLoadingRing label="正在加载图片" />
          ) : (
            <>
              {enabled && src && !failed && !mediaLoading && !hint ? (
                <span ref={observePlaceholderAnimation} className="weq-shimmer-block" aria-hidden />
              ) : null}
              <PlaceholderIcon size={28} strokeWidth={1.5} aria-hidden />
              {hint ? (
                <span className="weq-image-placeholder-hint" aria-hidden>
                  {hint}
                </span>
              ) : null}
            </>
          )}
        </span>
      ) : null}
      <img
        // 暂停和换源使用独立节点，旧请求（含移除 src）的迟到事件不能触发当前回退。
        key={JSON.stringify(enabled ? [src, rest.srcSet, request.policyKey, usingTransport] : null)}
        ref={setImage}
        className={className}
        alt={alt}
        aria-hidden={!enabled || !loaded ? true : undefined}
        onLoad={(event) => {
          if (!enabled) return;
          const current = event.currentTarget;
          // 保留固有比例，移除 src 后未知尺寸的图片也不能压塌时间线。
          if (suspendOffscreen && current.naturalWidth && current.naturalHeight)
            setDimensions({ width: current.naturalWidth, height: current.naturalHeight });
          if (suspendOffscreen && !messageImage) cache?.remember(cacheKey, current, asset);
          onLoad?.(event);
          // decoding="async" 在 load 触发时像素可能尚未栅格化，等 decode 完成再撤占位避免闪白帧。
          if (rest.decoding === 'async' && typeof current.decode === 'function') {
            const token = ++decodeToken.current;
            void current.decode().then(
              () => {
                if (decodeToken.current === token) setLoaded(true);
              },
              () => {
                if (decodeToken.current === token) setLoaded(true);
              },
            );
          } else {
            setLoaded(true);
          }
        }}
        onError={(event) => {
          if (!enabled) return;
          if (
            showingBlob &&
            (result?.source === 'local' || (directUrl && result?.source !== 'proxy'))
          ) {
            setFetched({ key: requestKey, blob: null });
            return;
          }
          setLoaded(false);
          setFailed(true);
          onError?.(event);
        }}
        {...rest}
        loading={messageImage ? 'eager' : rest.loading}
        data-weq-message-image-pending={
          (messageImage && Boolean(src) && !loaded && !failed) || undefined
        }
        style={{ ...rest.style, opacity: enabled && loaded ? rest.style?.opacity : 0 }}
        // 仅在离屏移除 src 时回填 120×96 兜底固有尺寸，已解码过的尺寸回屏时继续保留以防重排；
        // 初次在屏加载时不写死 120×96，避免 height:auto 容器在 onLoad 切到真实比例时重排。
        width={rest.width ?? dimensions?.width ?? (suspendOffscreen && !enabled ? 120 : undefined)}
        height={
          rest.height ?? dimensions?.height ?? (suspendOffscreen && !enabled ? 96 : undefined)
        }
        src={enabled ? displayedSrc : undefined}
        srcSet={enabled ? rest.srcSet : undefined}
      />
    </>
  );
}
