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
import { Image as ImageIcon } from 'lucide-react';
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
import { fetchChatThumbnailWithMeta, isMediaUnavailableReply } from '../lib/chatThumbnail';
import {
  isOfflineReasonRetryable,
  type MediaOfflineReason,
  type MediaPlaceholderState,
  type MediaUnavailableState,
} from '../../../shared/media_placeholder';
import { MediaPlaceholderBody } from './MediaPlaceholder';
import {
  captureStaticPoster,
  getAnimatedMediaGovernor,
  getCachedPoster,
  isHighCostAnimation,
  lookupAnimatedSource,
  posterUrlForChatThumb,
  rememberAnimatedSource,
  sniffAnimatedBlob,
  type AnimatedMediaTier,
} from '../lib/animatedMediaGovernance';
import { MessageImageContext } from '../lib/messageImageContext';
import { isRemoteClient } from '../lib/remoteClient';

const noSubscription = () => () => {};
const noBudget = () => 0;
const noReducedMotion = () => false;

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
  animatedTier: explicitAnimatedTier,
  hint,
  placeholderState,
  placeholderReason,
  placeholderLabel,
  placeholderInteractive,
  ...rest
}: ImgHTMLAttributes<HTMLImageElement> & {
  suspendOffscreen?: boolean;
  mediaLoading?: boolean;
  remoteImageSrc?: string | null;
  abortableThumbnail?: boolean;
  onThumbnailError?: (state: MediaUnavailableState) => void;
  reuseRemoteCache?: boolean;
  animatedTier?: AnimatedMediaTier;
  hint?: string;
  placeholderState?: MediaPlaceholderState;
  placeholderReason?: MediaOfflineReason;
  placeholderLabel?: string;
  placeholderInteractive?: boolean;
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
  const [animationAllowed, setAnimationAllowed] = useState(true);
  const [posterState, setPosterState] = useState<{ key: string; url: string }>();
  const governReduced = suspendOffscreen && !messageImage;
  const subscribeReduced = useCallback(
    (listener: () => void) =>
      governReduced
        ? getAnimatedMediaGovernor(ownerDocument).subscribeReducedMotion(listener)
        : noSubscription(),
    [governReduced, ownerDocument],
  );
  const reducedMotion = useSyncExternalStore(
    subscribeReduced,
    governReduced
      ? () => getAnimatedMediaGovernor(ownerDocument).getReducedMotion()
      : noReducedMotion,
  );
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
  const baseProxyUrl = abortableThumbnail && !rest.srcSet ? transportSrc : undefined;
  const [preferInitialPoster, setPreferInitialPoster] = useState(
    () => governReduced && reducedMotion,
  );
  useEffect(() => {
    if (!reducedMotion && preferInitialPoster) setPreferInitialPoster(false);
  }, [reducedMotion, preferInitialPoster]);
  const reducedPosterProxy =
    governReduced && reducedMotion && preferInitialPoster && baseProxyUrl
      ? posterUrlForChatThumb(baseProxyUrl)
      : null;
  const proxyUrl = reducedPosterProxy ?? baseProxyUrl;
  const cache = useContext(ChatImageCacheContext);
  const cacheKey = reducedPosterProxy
    ? JSON.stringify([src, rest.srcSet, 'poster'])
    : JSON.stringify([src, rest.srcSet]);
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
  const directUrl = limited || reducedPosterProxy ? null : remoteImageSrc;
  const managed = Boolean(directUrl || proxyUrl || readLocal);
  const requestKey = JSON.stringify([cacheKey, directUrl, proxyUrl, readLocal]);
  const cachedSource = managed ? retainedSource : undefined;
  const [fetched, setFetched] = useState<{
    key: string;
    blob: Blob | null;
    source?: 'local' | 'proxy' | 'error';
    animatedTier?: AnimatedMediaTier;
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
    if (result?.animatedTier) {
      rememberAnimatedSource(asset.src, { tier: result.animatedTier, blobBytes: blob.size });
    }
    setDirectImage({ blob, asset });
    return release;
  }, [blob, result?.animatedTier]);
  const displayedSrc = managed
    ? result
      ? blob
        ? asset?.src
        : result.source === 'error'
          ? undefined
          : transportSrc
      : cachedSource
    : transportSrc;
  const rememberedAnimated = lookupAnimatedSource(displayedSrc);
  const servedStaticPoster = Boolean(reducedPosterProxy && result?.source === 'proxy');
  const animatedMeta =
    governReduced && !servedStaticPoster
      ? result?.animatedTier
        ? { tier: result.animatedTier, blobBytes: blob?.size }
        : rememberedAnimated
          ? rememberedAnimated
          : explicitAnimatedTier
            ? { tier: explicitAnimatedTier }
            : undefined
      : undefined;
  const isAnimated = Boolean(animatedMeta && displayedSrc);
  const highCostAnimation = Boolean(
    animatedMeta &&
      isHighCostAnimation({
        tier: animatedMeta.tier,
        blobBytes: animatedMeta.blobBytes,
        width: dimensions?.width ?? (typeof rest.width === 'number' ? rest.width : undefined),
        height: dimensions?.height ?? (typeof rest.height === 'number' ? rest.height : undefined),
      }),
  );
  const posterKey = displayedSrc ?? cacheKey;
  const cachedPoster =
    isAnimated && posterState?.key === posterKey
      ? posterState.url
      : isAnimated
        ? getCachedPoster(posterKey)
        : undefined;
  const fallbackPosterSrc = isAnimated ? posterUrlForChatThumb(transportSrc) : null;
  const resolvedPosterSrc = cachedPoster ?? fallbackPosterSrc ?? undefined;
  const shouldPlayAnimation = !isAnimated || (tabActive && animationAllowed);
  const showingPoster = Boolean(isAnimated && !shouldPlayAnimation && resolvedPosterSrc);
  const renderedSrc = showingPoster ? resolvedPosterSrc : displayedSrc;
  const showingBlob = Boolean(
    managed &&
      displayedSrc &&
      displayedSrc !== transportSrc &&
      (displayedSrc.startsWith('blob:') || displayedSrc.startsWith('data:')),
  );
  // 仅在是否走直链/回退通道发生变化（非托管 ↔ 托管、或 blob 失败回退 transportSrc）时重建 <img>
  // 隔离旧请求事件；托管首次等待 → 取得 blob 期间保持同一节点，避免重挂与重启 IntersectionObserver。
  const usingTransport = Boolean(!managed || (result && !blob && result.source !== 'error'));
  const reportThumbnailError = useEffectEvent((state: MediaUnavailableState) => {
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
        const animated = direct && governReduced && (await sniffAnimatedBlob(direct));
        if (signal.aborted) return;
        setFetched({
          key: requestKey,
          blob: direct,
          source: local ? 'local' : undefined,
          ...(animated ? { animatedTier: 'direct' as const } : {}),
        });
        return;
      }
      try {
        // Safari 移除图片节点后仍可继续读原响应，显式取消 fetch 才会释放电脑端队列。
        const reply = await fetchChatThumbnailWithMeta(proxyUrl, signal);
        if (signal.aborted) return;
        if (!reply || isMediaUnavailableReply(reply)) {
          setFetched({ key: requestKey, blob: null, source: 'error' });
          reportThumbnailError(reply ?? { state: 'failed' });
          return;
        }
        const animatedTier =
          !reducedPosterProxy && governReduced
            ? (reply.animated ?? ((await sniffAnimatedBlob(reply.blob)) ? 'direct' : undefined))
            : undefined;
        if (signal.aborted) return;
        setFetched({
          key: requestKey,
          blob: reply.blob,
          source: 'proxy',
          ...(animatedTier ? { animatedTier } : {}),
        });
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
    governReduced,
    reducedPosterProxy,
  ]);
  const showRing =
    mediaLoading &&
    tabActive &&
    ((!suspendOffscreen && !observeLoading) || active) &&
    enabled &&
    Boolean(src) &&
    !failed &&
    !hint &&
    !placeholderState;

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
      !showingPoster &&
      image?.complete &&
      image.naturalWidth > 0
    )
      cache?.remember(cacheKey, image, asset);
  }, [
    cache,
    cacheKey,
    budget,
    suspendOffscreen,
    active,
    showingPoster,
    image,
    asset,
    messageImage,
  ]);

  const governorHandleRef = useRef<{
    update(options: { highCost: boolean; prioritized: boolean }): void;
    dispose(): void;
  } | null>(null);
  const highCostRef = useRef(highCostAnimation);
  highCostRef.current = highCostAnimation;
  const resolvedPosterRef = useRef(resolvedPosterSrc);
  resolvedPosterRef.current = resolvedPosterSrc;
  const capturePosterForPause = useEffectEvent(() => {
    if (!image || !displayedSrc || showingPoster) return;
    if (image.complete && image.naturalWidth > 0 && image.getAttribute('src') === displayedSrc) {
      const captured = captureStaticPoster(posterKey, image);
      if (captured) setPosterState({ key: posterKey, url: captured });
    }
  });

  useEffect(() => {
    if (!isAnimated || !enabled || !image) {
      governorHandleRef.current?.dispose();
      governorHandleRef.current = null;
      setAnimationAllowed(true);
      return;
    }
    const governor = getAnimatedMediaGovernor(image.ownerDocument);
    const handle = governor.observe(
      image,
      { highCost: highCostRef.current, prioritized: false },
      (allow) => {
        if (!allow) capturePosterForPause();
        setAnimationAllowed(allow);
      },
    );
    governorHandleRef.current = handle;
    return () => {
      handle.dispose();
      if (governorHandleRef.current === handle) governorHandleRef.current = null;
    };
  }, [isAnimated, enabled, image]);

  useEffect(() => {
    governorHandleRef.current?.update({ highCost: highCostAnimation, prioritized: false });
  }, [highCostAnimation]);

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
  // 同一张动图在播放态与静态封面间切换时不重置 loaded，防止离屏/失焦/快滚切换闪灰框。
  useLayoutEffect(() => {
    decodeToken.current += 1;
    if (
      displayedSrc &&
      image?.complete &&
      image.naturalWidth > 0 &&
      (image.getAttribute('src') === displayedSrc ||
        image.getAttribute('src') === resolvedPosterRef.current)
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

  const pendingPlaceholder = Boolean(
    (enabled || probingVisibility) && src && !failed && !hint && !placeholderState,
  );
  const resolvedPlaceholderInteractive = Boolean(
    placeholderState &&
      (placeholderInteractive ?? true) &&
      (placeholderState !== 'offline' || isOfflineReasonRetryable(placeholderReason)),
  );

  return (
    <>
      {!enabled || !loaded ? (
        <span
          className="weq-image-placeholder"
          data-pending={pendingPlaceholder ? '' : undefined}
          data-placeholder-state={!showRing ? placeholderState : undefined}
          data-interactive={!showRing && resolvedPlaceholderInteractive ? '' : undefined}
          role={showRing ? undefined : 'img'}
          aria-label={failed ? `${alt || '图片'}未加载` : alt || '图片'}
        >
          {showRing ? (
            <MediaLoadingRing label="正在加载图片" />
          ) : placeholderState ? (
            <MediaPlaceholderBody
              state={placeholderState}
              reason={placeholderReason}
              label={placeholderLabel || alt || '图片'}
              hint={hint}
              interactive={resolvedPlaceholderInteractive}
            />
          ) : (
            <>
              {enabled && src && !failed && !mediaLoading && !hint ? (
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
      <img
        // 暂停和换源使用独立节点，旧请求（含移除 src）的迟到事件不能触发当前回退。
        key={JSON.stringify(enabled ? [src, rest.srcSet, request.policyKey, usingTransport] : null)}
        ref={setImage}
        className={className}
        alt={alt}
        aria-hidden={!enabled || !loaded ? true : undefined}
        data-weq-animated-state={
          isAnimated ? (shouldPlayAnimation ? 'playing' : 'paused') : undefined
        }
        data-weq-animated-tier={animatedMeta?.tier}
        onLoad={(event) => {
          if (!enabled) return;
          const current = event.currentTarget;
          // 保留固有比例，移除 src 后未知尺寸的图片也不能压塌时间线。
          if (suspendOffscreen && current.naturalWidth && current.naturalHeight)
            setDimensions({ width: current.naturalWidth, height: current.naturalHeight });
          if (suspendOffscreen && !messageImage && !showingPoster) {
            cache?.remember(cacheKey, current, asset);
          }
          // 高耗动图首次加载完成时预先截取一份轻量静态首帧，失焦或快滚时可零延迟切换。
          if (
            isAnimated &&
            !showingPoster &&
            highCostAnimation &&
            current.naturalWidth > 0 &&
            current.naturalHeight > 0 &&
            !cachedPoster
          ) {
            const captured = captureStaticPoster(posterKey, current);
            if (captured) setPosterState({ key: posterKey, url: captured });
          }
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
          if (showingPoster) {
            // 静态封面回退 URL 加载失败时不再把整张已加载的动图判成坏图。
            return;
          }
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
        src={enabled ? renderedSrc : undefined}
        srcSet={enabled && !showingPoster ? rest.srcSet : undefined}
      />
    </>
  );
}
