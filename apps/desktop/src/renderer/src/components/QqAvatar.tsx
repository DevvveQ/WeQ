/**
 * QQ avatar with graceful fallback to a user glyph. Resolves the public CDN
 * URL from a uin when no explicit URL is given.
 */

import { useEffect, useLayoutEffect, useState, type ReactElement } from 'react';
import { UserRound } from 'lucide-react';
import { useAvatarUrl } from '../hooks/useAvatarUrl';
import { useAvatarImage } from '../hooks/useAvatarImage';
import { useDebouncedLoading } from '../hooks/useDebouncedLoading';
import { useRenderDocument, resourceForRenderDocument } from '../lib/renderDocument';
import { qqAvatarUrl } from './QqAvatar.shared';

export function QqAvatar({
  uin,
  url,
  size = 40,
  className = '',
}: {
  uin?: string | null;
  url?: string | null;
  size?: number;
  className?: string;
}): ReactElement {
  const ownerDocument = useRenderDocument();
  const baseUrl = url || (uin ? qqAvatarUrl(uin) : null);
  const raw = useAvatarUrl(baseUrl, true, size <= 64 ? 'small' : 'big', uin);
  const resolved = raw ? resourceForRenderDocument(raw, ownerDocument) : raw;
  const image = useAvatarImage(resolved, { uin });
  const identity = baseUrl || '';
  const [retained, setRetained] = useState<{ identity: string; src: string } | null>(null);
  const [preloadedSrc, setPreloadedSrc] = useState<string | null>(null);

  useLayoutEffect(() => {
    const loadedSrc = image.src;
    if (identity && image.loaded && !image.failed && loadedSrc) {
      setRetained((current) =>
        current && current.identity === identity && current.src === loadedSrc
          ? current
          : { identity, src: loadedSrc },
      );
    }
  }, [identity, image.loaded, image.failed, image.src]);

  // 同身份头像被动后台复核（无 _weq_avatar_remote=1）期间保持当前 <img> 展示旧图，
  // 离屏预热新图就绪后再无缝替换，不闪 is-pending；显式换头像强制回源或新图已就绪时直接更新。
  const isForcedRemoteRefresh = Boolean(
    image.src && /[?&]_weq_avatar_remote=1(?:&|$)/.test(image.src),
  );
  const previousSrc =
    !isForcedRemoteRefresh &&
    identity &&
    retained?.identity === identity &&
    retained.src !== image.src
      ? retained.src
      : undefined;
  const revalidating = Boolean(
    previousSrc && image.src && !image.loaded && preloadedSrc !== image.src,
  );
  useEffect(() => {
    if (!revalidating || !image.src) return;
    const view = ownerDocument?.defaultView ?? window;
    const probe = new view.Image();
    let cancelled = false;
    const commit = () => {
      if (!cancelled) setPreloadedSrc(image.src!);
    };
    probe.onload = () => {
      if (typeof probe.decode === 'function') {
        void probe.decode().then(commit, commit);
      } else {
        commit();
      }
    };
    probe.onerror = () => {};
    probe.src = image.src;
    if (probe.complete && probe.naturalWidth > 0) commit();
    return () => {
      cancelled = true;
      probe.onload = null;
      probe.onerror = null;
      probe.removeAttribute('src');
    };
  }, [revalidating, image.src, ownerDocument]);

  const keepPrevious = Boolean(previousSrc && (revalidating || image.failed));
  const activeSrc = keepPrevious ? previousSrc : image.src;
  const showPending = useDebouncedLoading(
    !keepPrevious && Boolean(resolved) && !image.failed && !image.loaded,
    120,
  );
  if ((!resolved || image.failed) && !keepPrevious) {
    return (
      <span
        ref={image.observeRef}
        className={`weq-avatar-fallback ${className}`}
        style={{ width: size, height: size }}
        aria-hidden
      >
        <UserRound size={Math.round(size * 0.5)} strokeWidth={1.75} />
      </span>
    );
  }

  return (
    <img
      key={keepPrevious ? undefined : image.retryKey}
      ref={keepPrevious ? image.observeRef : image.ref}
      src={activeSrc}
      alt=""
      width={size}
      height={size}
      className={`weq-avatar-img ${className}${showPending ? ' is-pending' : ''}`}
      style={{ width: size, height: size }}
      onLoad={keepPrevious ? undefined : image.onLoad}
      onError={keepPrevious ? undefined : image.onError}
    />
  );
}
