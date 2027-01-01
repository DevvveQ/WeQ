import { useEffect, useState } from 'react';
import { mediaRetryUrl } from '../lib/mediaRetryUrl';
import { interactiveMediaUrl } from '../lib/resourceUrl';
import { useDataSaver } from '../lib/dataSaver';
import { notifyMediaCached, watchMediaCache } from '../lib/mediaCacheArrival';
import { useRenderDocument } from '../lib/renderDocument';
import {
  isOfflineReasonRetryable,
  type MediaOfflineReason,
  type MediaPlaceholderState,
  type MediaUnavailableState,
} from '../../../shared/media_placeholder';

/** 原位图片加载和预览共用同一个点击目标。 */
export function useMediaLoadAction(
  source: string,
  label: string,
  deferred: boolean,
  shareCache = false,
) {
  const [request, setRequest] = useState<{ source: string; attempt: number }>();
  const [revision, setRevision] = useState(0);
  const owner = useRenderDocument();
  const attempt = request?.source === source ? request.attempt : 0;
  const src =
    source && mediaRetryUrl(attempt ? interactiveMediaUrl(source) : source, attempt + revision);
  const [result, setResult] = useState<{
    src: string;
    attempt: number;
    ready: boolean;
    unavailable?: MediaUnavailableState;
  }>();
  const current = result?.src === src && result.attempt === attempt;
  const ready = current && result.ready;
  const failed = current && !result.ready;
  const loading = attempt > 0 && !ready && !failed;
  const retry = failed && (attempt > 0 || !deferred);
  const unavailable = failed ? result.unavailable : undefined;
  const state: MediaPlaceholderState | undefined = failed
    ? (unavailable?.state ?? (retry ? 'failed' : 'deferred'))
    : undefined;
  const reason: MediaOfflineReason | undefined =
    state === 'offline' ? unavailable?.reason : undefined;
  const retryable = state !== 'offline' || isOfflineReasonRetryable(reason);
  const hint = state === 'deferred' ? '点击加载' : state === 'failed' ? '点击重试' : undefined;
  const action = ready
    ? '查看'
    : loading
      ? '正在加载'
      : state === 'offline' && !retryable
        ? '无法获取'
        : state === 'offline'
          ? '重新检查'
          : state === 'failed'
            ? '重试加载'
            : '加载';
  useEffect(() => {
    if (ready || (!failed && !shareCache)) return;
    return watchMediaCache(owner, source, () => {
      setRequest(undefined);
      setRevision((value) => value + 1);
    });
  }, [failed, owner, ready, shareCache, source]);
  useEffect(() => {
    if (shareCache && ready) notifyMediaCached(owner, source);
  }, [owner, ready, shareCache, source]);

  return {
    src,
    ready,
    loading,
    requested: attempt > 0,
    state,
    reason,
    retryable,
    hint,
    label: `${action}${label}`,
    activate(onReady: () => void) {
      if (ready) onReady();
      else if (source && !loading && (!failed || retryable))
        setRequest({ source, attempt: attempt + 1 });
    },
    onLoad: () => setResult({ src, attempt, ready: true }),
    onError: () => setResult({ src, attempt, ready: false }),
    onUnavailable: (unavailableState: MediaUnavailableState) =>
      setResult({ src, attempt, ready: false, unavailable: unavailableState }),
  };
}

export function useAlbumMediaLoadAction(source: string, label: string) {
  const deferred = useDataSaver((state) => state.enabled && !state.behavior.dataSaverPrefetch);
  return useMediaLoadAction(source, label, deferred);
}
