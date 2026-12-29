import { IS_ELECTRON } from './target.shared';
import type { AnimatedMediaTier } from './animatedMediaGovernance';

export interface ChatThumbnailResult {
  blob: Blob;
  animated?: AnimatedMediaTier;
}

function parseAnimatedTier(headers: Headers): AnimatedMediaTier | undefined {
  const tier = headers.get('X-WeQ-Animated-Tier');
  if (tier === 'direct' || tier === 'transcoded' || tier === 'stream') return tier;
  return headers.get('X-WeQ-Animated') === '1' ? 'direct' : undefined;
}

export async function fetchChatThumbnailWithMeta(
  src: string,
  signal: AbortSignal,
): Promise<ChatThumbnailResult | 'deferred' | null> {
  signal.throwIfAborted();
  const ipc =
    IS_ELECTRON &&
    src.startsWith('weq-media://pic?') &&
    new URL(src).searchParams.get('recv') !== '1'
      ? window.electron?.ipcRenderer
      : undefined;
  if (ipc) {
    const id = crypto.randomUUID();
    const cancel = () => ipc.send('media:cancel-thumbnail', id);
    signal.addEventListener('abort', cancel, { once: true });
    try {
      const reply:
        | { bytes: ArrayBuffer; type: string | null; animated?: AnimatedMediaTier }
        | 'deferred'
        | null = await ipc.invoke('media:thumbnail', id, src);
      if (signal.aborted) return null;
      return reply && reply !== 'deferred'
        ? {
            blob: new Blob([reply.bytes], { type: reply.type ?? '' }),
            ...(reply.animated ? { animated: reply.animated } : {}),
          }
        : reply;
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  }
  const response = await fetch(src, { signal });
  if (response.ok) {
    const animated = parseAnimatedTier(response.headers);
    const blob = await response.blob();
    return animated ? { blob, animated } : { blob };
  }
  await response.body?.cancel();
  return response.headers.get('X-WeQ-Media-State') === 'deferred' ? 'deferred' : null;
}

export async function fetchChatThumbnail(
  src: string,
  signal: AbortSignal,
): Promise<Blob | 'deferred' | null> {
  const result = await fetchChatThumbnailWithMeta(src, signal);
  if (!result || result === 'deferred') return result;
  return result.blob;
}
