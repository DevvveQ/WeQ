/**
 * Web 端通话实时媒体的二进制传输服务端：
 *   - WebSocket `/call-audio`：双向 640 字节 PCM（支持 1:1 通话与群通话）；
 *   - HTTP `POST /call-video-frame`：1:1 通话 HEVC I420 二进制上传。
 *
 * 授权与同源校验对齐 `main/web/group_video.ts` 与 `picked_file_upload.ts`。
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import type { GroupCallSession } from '@weq/service';
import { WebSocket, WebSocketServer } from 'ws';
import {
  CALL_AUDIO_WEB_MAX_INBOUND,
  CALL_AUDIO_WEB_PATH,
  CALL_VIDEO_I420_MAX_BYTES,
  decodeCallAudioUpload,
  decodeCallVideoI420Wire,
  encodeC2cPeerAudioDelivery,
  encodeGroupMemberAudioDelivery,
} from '../../shared/call_media_wire';
import type { CallEvent, CallManager } from '../call';
import type { AuthGate } from './auth';

export type CallAudioManager = Pick<
  CallManager,
  'on' | 'off' | 'pushAudio' | 'pushSystemAudio' | 'pushVideoFrame'
>;
export type GroupAudioSession = Pick<GroupCallSession, 'onAudio' | 'onUpdate' | 'pushAudio'>;

export interface CallMediaResolvers {
  c2cManager: () => CallAudioManager | null | undefined;
  groupSession?: (id: string) => GroupAudioSession | null | undefined;
}

function isSameOrigin(req: IncomingMessage): boolean {
  const host = req.headers.host;
  const origin = req.headers.origin;
  if (!host) return false;
  if (!origin) return true;
  return origin === `http://${host}` || origin === `https://${host}`;
}

export function createCallAudioWebUpgrade(
  auth: Pick<AuthGate, 'isAuthed' | 'watchSession'>,
  resolvers: CallMediaResolvers,
) {
  const sockets = new WebSocketServer({
    noServer: true,
    maxPayload: CALL_AUDIO_WEB_MAX_INBOUND,
    perMessageDeflate: false,
  });

  return {
    upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
      const [path, query] = (req.url ?? '').split('?', 2);
      if (path !== CALL_AUDIO_WEB_PATH) return false;

      const reject = (status: string) =>
        socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
      if (!isSameOrigin(req) || !auth.isAuthed(req)) {
        reject('401 Unauthorized');
        return true;
      }

      const params = new URLSearchParams(query);
      const kind = params.get('kind') ?? 'c2c';
      if (kind !== 'c2c' && kind !== 'group') {
        reject('400 Bad Request');
        return true;
      }

      if (sockets.clients.size >= 16) {
        reject('503 Service Unavailable');
        return true;
      }

      if (kind === 'group') {
        const id = params.get('id') ?? '';
        const session = resolvers.groupSession?.(id);
        if (!session) {
          reject('404 Not Found');
          return true;
        }
        sockets.handleUpgrade(req, socket, head, (ws) => {
          const terminate = () => ws.terminate();
          ws.on('error', terminate);
          const unwatch = auth.watchSession(req, terminate);
          let nextAuthCheck = Date.now() + 5000;
          let pushing = false;
          const unbindAudio = session.onAudio((pcm, uin) => {
            if (ws.readyState !== WebSocket.OPEN) return;
            try {
              ws.send(encodeGroupMemberAudioDelivery({ uin, pcm }));
            } catch {
              /* 忽略尺寸异常帧 */
            }
          });
          const unbindState = session.onUpdate(({ state }) => {
            if (state === 'ended' || state === 'failed') ws.close(1000, 'call-ended');
          });
          ws.once('close', () => {
            unwatch();
            unbindAudio();
            unbindState();
          });
          ws.on('message', (data, binary) => {
            if (!binary || !Buffer.isBuffer(data)) {
              terminate();
              return;
            }
            const now = Date.now();
            if (now >= nextAuthCheck) {
              if (!auth.isAuthed(req) || resolvers.groupSession?.(id) !== session) {
                terminate();
                return;
              }
              nextAuthCheck = now + 5000;
            }
            const decoded = decodeCallAudioUpload(data);
            if (decoded?.kind !== 'group-mic') {
              terminate();
              return;
            }
            if (pushing) return;
            pushing = true;
            void session
              .pushAudio(decoded.pcm)
              .catch(() => {})
              .finally(() => {
                pushing = false;
              });
          });
        });
        return true;
      }

      // kind === 'c2c'
      const manager = resolvers.c2cManager();
      if (!manager) {
        reject('404 Not Found');
        return true;
      }
      sockets.handleUpgrade(req, socket, head, (ws) => {
        const terminate = () => ws.terminate();
        ws.on('error', terminate);
        const unwatch = auth.watchSession(req, terminate);
        let nextAuthCheck = Date.now() + 5000;
        const onEvent = (event: CallEvent) => {
          if (ws.readyState !== WebSocket.OPEN) return;
          if (event.type === 'audio') {
            try {
              ws.send(encodeC2cPeerAudioDelivery(event.pcm));
            } catch {
              /* 忽略异常帧 */
            }
          } else if (
            event.type === 'state' &&
            (!event.call || event.call.state === 'ended' || event.call.state === 'failed')
          ) {
            ws.close(1000, 'call-ended');
          }
        };
        manager.on('event', onEvent);
        ws.once('close', () => {
          unwatch();
          manager.off('event', onEvent);
        });
        ws.on('message', (data, binary) => {
          if (!binary || !Buffer.isBuffer(data)) {
            terminate();
            return;
          }
          const now = Date.now();
          if (now >= nextAuthCheck) {
            if (!auth.isAuthed(req) || resolvers.c2cManager() !== manager) {
              terminate();
              return;
            }
            nextAuthCheck = now + 5000;
          }
          const decoded = decodeCallAudioUpload(data);
          if (!decoded || decoded.kind === 'group-mic') {
            terminate();
            return;
          }
          if (decoded.kind === 'c2c-mic') {
            manager.pushAudio(decoded.pcm, decoded.muted);
          } else {
            manager.pushSystemAudio(decoded.pcm);
          }
        });
      });
      return true;
    },
    close() {
      for (const ws of sockets.clients) ws.terminate();
      sockets.close();
    },
  };
}

function sendJson(res: ServerResponse, status: number, body: object, close = false): void {
  if (res.destroyed) return;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...(close ? { Connection: 'close' } : {}),
  });
  res.end(JSON.stringify(body));
}

export async function handleCallVideoFrameUpload(
  req: IncomingMessage,
  res: ServerResponse,
  resolveManager: () => Pick<CallManager, 'pushVideoFrame'> | null | undefined,
  isAuthed: (req: IncomingMessage) => boolean,
): Promise<void> {
  if (!isAuthed(req)) return sendJson(res, 401, { ok: false, error: 'unauthorized' }, true);
  if (req.method !== 'POST')
    return sendJson(res, 405, { ok: false, error: 'method not allowed' }, true);
  if (req.headers['content-type'] !== 'application/octet-stream') {
    return sendJson(res, 415, { ok: false, error: 'unsupported media type' }, true);
  }
  if (!isSameOrigin(req)) {
    return sendJson(res, 403, { ok: false, error: 'forbidden origin' }, true);
  }
  const declaredLen =
    req.headers['content-length'] === undefined ? undefined : Number(req.headers['content-length']);
  if (
    declaredLen !== undefined &&
    (!Number.isSafeInteger(declaredLen) ||
      declaredLen < 1 ||
      declaredLen > CALL_VIDEO_I420_MAX_BYTES)
  ) {
    return sendJson(res, 413, { ok: false, error: 'frame too large' }, true);
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      const buf = chunk as Buffer;
      bytes += buf.byteLength;
      if (bytes > CALL_VIDEO_I420_MAX_BYTES) {
        return sendJson(res, 413, { ok: false, error: 'frame too large' }, true);
      }
      chunks.push(buf);
    }
  } catch {
    return;
  }
  if (res.destroyed) return;
  if (!isAuthed(req)) return sendJson(res, 401, { ok: false, error: 'unauthorized' }, true);
  const decoded = decodeCallVideoI420Wire(Buffer.concat(chunks, bytes));
  if (!decoded) {
    return sendJson(res, 400, { ok: false, error: 'invalid video frame' });
  }
  const manager = resolveManager();
  if (!manager) {
    return sendJson(res, 200, { ok: false });
  }
  const ok = manager.pushVideoFrame(decoded.y, decoded.u, decoded.v, decoded.captureId);
  sendJson(res, 200, { ok });
}
