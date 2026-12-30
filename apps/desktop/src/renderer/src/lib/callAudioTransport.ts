/**
 * 通话实时音频的渲染层传输适配（Electron 二进制 IPC + Web 二进制 WebSocket + tRPC 回退）。
 *
 * 与 `groupVideoTransport.ts` 对称：
 *   - Electron：直连 `window.weq.callAudio`（结构化克隆 + MessagePort），彻底绕开 tRPC + superjson；
 *   - Web：连 `/call-audio?kind=c2c` 或 `/call-audio?kind=group&id=<uuid>` 二进制 WebSocket；
 *   - 回退：旧服务端或单测环境无二进制通道时平滑回退到现有 tRPC 路由。
 */

import type { GroupAudioDelivery } from '../../../shared/call_audio_ipc';
import {
  CALL_AUDIO_WEB_PATH,
  decodeCallAudioDelivery,
  encodeC2cMicAudioFrame,
  encodeC2cSystemAudioFrame,
  encodeGroupMicAudioFrame,
} from '../../../shared/call_media_wire';
import { client } from '../trpc/client';
import { accountGatewayPath } from './accountGateway';

export interface C2cCallAudioTransport {
  pushAudio(pcm: Uint8Array<ArrayBuffer>, muted: boolean): void;
  pushSystemAudio(pcm: Uint8Array<ArrayBuffer>): void;
  subscribe(onFrame: (pcm: Uint8Array) => void, onError?: (error: unknown) => void): () => void;
}

export interface GroupCallAudioTransport {
  pushAudio(pcm: Uint8Array<ArrayBuffer>): void;
  subscribe(onFrame: (frame: GroupAudioDelivery) => void): () => void;
}

/** 供 `useCallRecorder` 复用当前 1:1 通话的 Web 二进制音频 WebSocket（如果已连接）。 */
let activeC2cWebSocket: WebSocket | undefined;

export function pushC2cSystemAudioBinary(
  pcm: Uint8Array<ArrayBuffer>,
  fallback: (input: { pcm: Uint8Array<ArrayBuffer> }) => void,
): void {
  const bridge = window.weq?.callAudio;
  if (bridge?.pushSystemAudio) {
    bridge.pushSystemAudio(pcm);
    return;
  }
  const ws = activeC2cWebSocket;
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(encodeC2cSystemAudioFrame(pcm));
    return;
  }
  fallback({ pcm });
}

function buildCallAudioWsUrl(query: Record<string, string>): URL | null {
  if (typeof WebSocket === 'undefined' || typeof location === 'undefined') return null;
  if (location.protocol !== 'http:' && location.protocol !== 'https:') return null;
  const url = new URL(accountGatewayPath(CALL_AUDIO_WEB_PATH), location.href);
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  return url;
}

export function createC2cCallAudioTransport(fallback?: {
  pushAudio?: (input: { pcm: Uint8Array<ArrayBuffer>; muted: boolean }) => void;
  pushSystemAudio?: (input: { pcm: Uint8Array<ArrayBuffer> }) => void;
  subscribe?: (
    onFrame: (pcm: Uint8Array) => void,
    onError?: (error: unknown) => void,
  ) => () => void;
}): C2cCallAudioTransport {
  const bridge = window.weq?.callAudio;
  if (bridge?.pushAudio && bridge.subscribeCallAudio) {
    return {
      pushAudio: (pcm, muted) => bridge.pushAudio({ pcm, muted }),
      pushSystemAudio: (pcm) => bridge.pushSystemAudio(pcm),
      subscribe: (onFrame) => bridge.subscribeCallAudio(onFrame),
    };
  }

  let connection: WebSocket | undefined;
  const sendFallbackAudio = (pcm: Uint8Array<ArrayBuffer>, muted: boolean) => {
    if (fallback?.pushAudio) {
      fallback.pushAudio({ pcm, muted });
      return;
    }
    void client.call?.pushAudio?.mutate({ pcm, muted }).catch(() => {});
  };
  const sendFallbackSystem = (pcm: Uint8Array<ArrayBuffer>) => {
    if (fallback?.pushSystemAudio) {
      fallback.pushSystemAudio({ pcm });
      return;
    }
    void client.call?.pushSystemAudio?.mutate({ pcm }).catch(() => {});
  };

  return {
    pushAudio(pcm, muted) {
      const ws = connection;
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(encodeC2cMicAudioFrame(pcm, muted));
        return;
      }
      sendFallbackAudio(pcm, muted);
    },
    pushSystemAudio(pcm) {
      const ws = connection;
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(encodeC2cSystemAudioFrame(pcm));
        return;
      }
      sendFallbackSystem(pcm);
    },
    subscribe(onFrame, onError) {
      let legacyUnsub: (() => void) | undefined;
      let closed = false;
      const startFallback = () => {
        if (closed || legacyUnsub) return;
        if (fallback?.subscribe) {
          legacyUnsub = fallback.subscribe(onFrame, onError);
          return;
        }
        const sub = client.call?.onCallAudio?.subscribe(undefined, {
          onData: (pcm) => onFrame(pcm as unknown as Uint8Array),
          onError: (err) => onError?.(err),
        });
        legacyUnsub = () => sub?.unsubscribe();
      };

      const url = buildCallAudioWsUrl({ kind: 'c2c' });
      if (!url) {
        startFallback();
        return () => {
          closed = true;
          legacyUnsub?.();
        };
      }

      let ws: WebSocket;
      try {
        ws = new WebSocket(url);
      } catch {
        startFallback();
        return () => {
          closed = true;
          legacyUnsub?.();
        };
      }

      connection = ws;
      activeC2cWebSocket = ws;
      ws.binaryType = 'arraybuffer';
      ws.onclose = (event) => {
        if (connection === ws) connection = undefined;
        if (activeC2cWebSocket === ws) activeC2cWebSocket = undefined;
        // 1000（正常结束通话）不再回退 tRPC，避免给已结束通话重新建立订阅。
        if (!closed && event.code !== 1000) startFallback();
      };
      ws.onmessage = ({ data }: MessageEvent<unknown>) => {
        if (connection !== ws || !(data instanceof ArrayBuffer)) return;
        const decoded = decodeCallAudioDelivery(new Uint8Array(data));
        if (decoded?.kind === 'c2c-peer') onFrame(decoded.pcm);
      };

      return () => {
        closed = true;
        if (connection === ws) connection = undefined;
        if (activeC2cWebSocket === ws) activeC2cWebSocket = undefined;
        ws.close();
        legacyUnsub?.();
      };
    },
  };
}

export function createGroupCallAudioTransport(
  id: string,
  fallback?: {
    pushAudio?: (input: { id: string; pcm: Uint8Array<ArrayBuffer> }) => Promise<unknown>;
    subscribe?: (onFrame: (frame: GroupAudioDelivery) => void) => () => void;
  },
): GroupCallAudioTransport {
  const bridge = window.weq?.callAudio;
  if (bridge?.pushGroupAudio && bridge.subscribeGroupAudio) {
    return {
      pushAudio: (pcm) => bridge.pushGroupAudio({ id, pcm }),
      subscribe: (onFrame) => bridge.subscribeGroupAudio(id, onFrame),
    };
  }

  let connection: WebSocket | undefined;
  let fallbackPending = false;

  return {
    pushAudio(pcm) {
      const ws = connection;
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(encodeGroupMicAudioFrame(pcm));
        return;
      }
      if (fallbackPending) return;
      fallbackPending = true;
      const run = fallback?.pushAudio
        ? fallback.pushAudio({ id, pcm })
        : client.groupCall?.pushAudio?.mutate({ id, pcm });
      void Promise.resolve(run)
        .catch(() => {})
        .finally(() => {
          fallbackPending = false;
        });
    },
    subscribe(onFrame) {
      let legacyUnsub: (() => void) | undefined;
      let closed = false;
      const startFallback = () => {
        if (closed || legacyUnsub) return;
        if (fallback?.subscribe) {
          legacyUnsub = fallback.subscribe(onFrame);
          return;
        }
        const sub = client.groupCall?.audio?.subscribe(
          { id },
          { onData: ({ pcm, uin }) => onFrame({ uin, pcm }) },
        );
        legacyUnsub = () => sub?.unsubscribe();
      };

      const url = buildCallAudioWsUrl({ kind: 'group', id });
      if (!url) {
        startFallback();
        return () => {
          closed = true;
          legacyUnsub?.();
        };
      }

      let ws: WebSocket;
      try {
        ws = new WebSocket(url);
      } catch {
        startFallback();
        return () => {
          closed = true;
          legacyUnsub?.();
        };
      }

      connection = ws;
      ws.binaryType = 'arraybuffer';
      ws.onclose = (event) => {
        if (connection === ws) connection = undefined;
        if (!closed && event.code !== 1000) startFallback();
      };
      ws.onmessage = ({ data }: MessageEvent<unknown>) => {
        if (connection !== ws || !(data instanceof ArrayBuffer)) return;
        const decoded = decodeCallAudioDelivery(new Uint8Array(data));
        if (decoded?.kind === 'group-member') onFrame({ uin: decoded.uin, pcm: decoded.pcm });
      };

      return () => {
        closed = true;
        if (connection === ws) connection = undefined;
        ws.close();
        legacyUnsub?.();
      };
    },
  };
}
