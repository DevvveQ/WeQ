/**
 * Web 端 1:1 通话 HEVC I420 视频帧的二进制 HTTP 上传。
 *
 * 替代 `client.call.pushVideoFrame.mutate`（tRPC + superjson 会把 345 KB Uint8Array
 * 展开成 >1 MB JSON 数组）；仅在二进制端点不可用时回退到 tRPC。
 */

import type { CallVideoFrame } from '../../../shared/call_video_ipc';
import {
  CALL_VIDEO_FRAME_WEB_PATH,
  encodeCallVideoI420Wire,
} from '../../../shared/call_media_wire';
import { client } from '../trpc/client';
import { accountGatewayPath } from './accountGateway';

export async function pushWebCallVideoFrame(frame: CallVideoFrame): Promise<boolean> {
  if (typeof fetch === 'function' && typeof location !== 'undefined') {
    try {
      const url = new URL(accountGatewayPath(CALL_VIDEO_FRAME_WEB_PATH), location.href);
      const body = encodeCallVideoI420Wire(frame);
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body,
        credentials: 'same-origin',
      });
      if (response.ok) {
        const json = (await response.json().catch(() => ({ ok: true }))) as { ok?: boolean };
        return json.ok !== false;
      }
      // 404 / 405 说明服务端早于二进制端点，退回 tRPC；其余错误直接透传失败。
      if (response.status !== 404 && response.status !== 405) {
        throw new Error(`视频帧上传失败（HTTP ${response.status}）`);
      }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('视频帧上传失败')) throw error;
    }
  }
  const result = await client.call.pushVideoFrame.mutate({
    captureId: frame.captureId,
    y: new Uint8Array(frame.y),
    u: new Uint8Array(frame.u),
    v: new Uint8Array(frame.v),
  });
  return result.ok;
}
