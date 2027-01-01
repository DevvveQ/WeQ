import { IS_ELECTRON } from './target.shared';
import type { AnimatedMediaTier } from './animatedMediaGovernance';
import {
  parseMediaUnavailableHeaders,
  type MediaUnavailableState,
} from '../../../shared/media_placeholder';

export interface ChatThumbnailResult {
  blob: Blob;
  animated?: AnimatedMediaTier;
}

export type ChatThumbnailReply = ChatThumbnailResult | MediaUnavailableState | null;

function parseAnimatedTier(headers: Headers): AnimatedMediaTier | undefined {
  const tier = headers.get('X-WeQ-Animated-Tier');
  if (tier === 'direct' || tier === 'transcoded' || tier === 'stream') return tier;
  return headers.get('X-WeQ-Animated') === '1' ? 'direct' : undefined;
}

function normalizeIpcUnavailable(value: unknown): MediaUnavailableState | null {
  if (value === 'deferred') return { state: 'deferred' };
  if (
    value &&
    typeof value === 'object' &&
    'state' in value &&
    typeof (value as { state?: unknown }).state === 'string'
  ) {
    const record = value as MediaUnavailableState;
    if (
      record.state === 'deferred' ||
      record.state === 'offline' ||
      record.state === 'failed' ||
      record.state === 'unsafe-preview'
    ) {
      return record;
    }
  }
  return null;
}

export function isMediaUnavailableReply(reply: ChatThumbnailReply): reply is MediaUnavailableState {
  return Boolean(reply && !('blob' in reply));
}

export async function fetchChatThumbnailWithMeta(
  src: string,
  signal: AbortSignal,
): Promise<ChatThumbnailReply> {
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
        | MediaUnavailableState
        | 'deferred'
        | null = await ipc.invoke('media:thumbnail', id, src);
      if (signal.aborted) return null;
      if (!reply) return null;
      const unavailable = normalizeIpcUnavailable(reply);
      if (unavailable) return unavailable;
      if (typeof reply === 'object' && 'bytes' in reply) {
        return {
          blob: new Blob([reply.bytes], { type: reply.type ?? '' }),
          ...(reply.animated ? { animated: reply.animated } : {}),
        };
      }
      return null;
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  }
  let response: Response;
  try {
    response = await fetch(src, { signal });
  } catch (error) {
    if (!signal.aborted && typeof navigator !== 'undefined' && navigator.onLine === false) {
      return { state: 'offline', reason: 'network' };
    }
    throw error;
  }
  const unavailable = parseMediaUnavailableHeaders(response.headers);
  if (response.ok) {
    if (unavailable?.state === 'unsafe-preview') {
      await response.body?.cancel();
      return unavailable;
    }
    const animated = parseAnimatedTier(response.headers);
    const blob = await response.blob();
    return animated ? { blob, animated } : { blob };
  }
  await response.body?.cancel();
  return unavailable ?? null;
}

export async function fetchChatThumbnail(
  src: string,
  signal: AbortSignal,
): Promise<Blob | MediaUnavailableState | null> {
  const result = await fetchChatThumbnailWithMeta(src, signal);
  if (!result || isMediaUnavailableReply(result)) return result;
  return result.blob;
}
