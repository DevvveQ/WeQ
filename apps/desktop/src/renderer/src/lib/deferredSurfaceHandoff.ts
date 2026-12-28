import { useLayoutEffect, useRef } from 'react';

export type SurfaceHandoffBucket = 'modal' | 'popover' | 'window' | 'lightbox';

const activePlaceholders = new WeakMap<Document, Map<SurfaceHandoffBucket, number>>();

export function surfaceHandoffBucketForPresentation(
  presentation?: 'modal' | 'panel' | 'popover' | 'page' | 'sidecar' | 'floating' | 'anchored',
): SurfaceHandoffBucket | null {
  switch (presentation) {
    case 'page':
    case 'sidecar':
      return null;
    case 'popover':
      return 'popover';
    case 'floating':
    case 'anchored':
      return 'window';
    default:
      return 'modal';
  }
}

export function registerDeferredSurface(
  ownerDocument: Document | null | undefined,
  bucket: SurfaceHandoffBucket,
): () => void {
  if (!ownerDocument) return () => {};
  let counts = activePlaceholders.get(ownerDocument);
  if (!counts) {
    counts = new Map();
    activePlaceholders.set(ownerDocument, counts);
  }
  counts.set(bucket, (counts.get(bucket) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const current = counts.get(bucket) ?? 0;
    if (current <= 1) counts.delete(bucket);
    else counts.set(bucket, current - 1);
    if (counts.size === 0) activePlaceholders.delete(ownerDocument);
  };
}

export function hasActiveDeferredSurface(
  ownerDocument: Document | null | undefined,
  bucket: SurfaceHandoffBucket | null,
): boolean {
  if (!ownerDocument || !bucket) return false;
  return (activePlaceholders.get(ownerDocument)?.get(bucket) ?? 0) > 0;
}

/** 懒加载占位外壳在场时登记；真实组件在同一 React 提交的 render 阶段可直接探测并跳过二次入场动效。 */
export function useDeferredSurfaceRegistration(
  ownerDocument: Document | null | undefined,
  bucket: SurfaceHandoffBucket | null,
  active: boolean,
): void {
  useLayoutEffect(() => {
    if (!active || !ownerDocument || !bucket) return;
    return registerDeferredSurface(ownerDocument, bucket);
  }, [ownerDocument, bucket, active]);
}

/**
 * 首次活跃挂载若正在承接同桶加载占位，或当前实例自身由 `deferredPlaceholder: true -> false`
 * 过渡而来，均跳过二次入场动效；热打开时正常播放入场。
 */
export function useDeferredSurfaceHandoff(
  ownerDocument: Document | null | undefined,
  bucket: SurfaceHandoffBucket | null,
  active: boolean,
  deferredPlaceholder = false,
): boolean {
  const state = useRef<{ wasPlaceholder: boolean; wasActive: boolean; handedOff: boolean } | null>(
    null,
  );
  if (state.current === null) {
    state.current = {
      wasPlaceholder: active && deferredPlaceholder,
      wasActive: active && !deferredPlaceholder,
      handedOff: active && !deferredPlaceholder && hasActiveDeferredSurface(ownerDocument, bucket),
    };
  } else if (!active) {
    state.current.wasPlaceholder = false;
    state.current.wasActive = false;
    state.current.handedOff = false;
  } else if (deferredPlaceholder) {
    state.current.wasPlaceholder = true;
    state.current.wasActive = false;
    state.current.handedOff = false;
  } else if (state.current.wasPlaceholder) {
    state.current.wasPlaceholder = false;
    state.current.wasActive = true;
    state.current.handedOff = true;
  } else if (!state.current.wasActive) {
    state.current.wasActive = true;
    state.current.handedOff = hasActiveDeferredSurface(ownerDocument, bucket);
  }
  return state.current.handedOff;
}
