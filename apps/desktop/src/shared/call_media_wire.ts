/**
 * Web 端通话实时媒体的二进制线协议（音频 WebSocket + HEVC I420 视频 HTTP POST）。
 *
 * 与 `group_video_wire.ts` 一致：在浏览器侧避开 tRPC + superjson 对 `Uint8Array` 的
 * JSON 展开开销，纯二进制收发。
 */

import { CALL_AUDIO_FRAME_BYTES, type GroupAudioDelivery } from './call_audio_ipc';

/** Web 端通话音频 WebSocket 路径（`?kind=c2c` 或 `?kind=group&id=<uuid>`）。 */
export const CALL_AUDIO_WEB_PATH = '/call-audio';
/** Web 端 1:1 通话 HEVC I420 帧二进制 HTTP POST 路径。 */
export const CALL_VIDEO_FRAME_WEB_PATH = '/call-video-frame';

/** 单帧音频二进制入站上限（足够容纳 642 字节 C2C 音频帧）。 */
export const CALL_AUDIO_WEB_MAX_INBOUND = CALL_AUDIO_FRAME_BYTES + 16;
/** 单帧 I420 二进制上传上限（4 MiB，足以容纳 1080p I420 ≈ 3.1 MiB + captureId）。 */
export const CALL_VIDEO_I420_MAX_BYTES = 4 * 1024 * 1024;

const OP_C2C_MIC_UPLOAD = 0x01;
const OP_C2C_SYSTEM_UPLOAD = 0x02;
const OP_GROUP_MIC_UPLOAD = 0x03;
const OP_C2C_PEER_DELIVERY = 0x11;
const OP_GROUP_MEMBER_DELIVERY = 0x12;

const I420_HEADER_BYTES = 14; // captureIdLen(u16) + yLen(u32) + uLen(u32) + vLen(u32)
const MAX_CAPTURE_ID_BYTES = 256;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function dataView(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

// ─────────────────────────── 通话音频 WS 帧 ───────────────────────────

export function encodeC2cMicAudioFrame(pcm: Uint8Array, muted: boolean): Uint8Array<ArrayBuffer> {
  if (pcm.byteLength !== CALL_AUDIO_FRAME_BYTES) {
    throw new RangeError(`PCM 帧长度必须是 ${CALL_AUDIO_FRAME_BYTES} 字节`);
  }
  const out = new Uint8Array(2 + CALL_AUDIO_FRAME_BYTES);
  out[0] = OP_C2C_MIC_UPLOAD;
  out[1] = muted ? 1 : 0;
  out.set(pcm, 2);
  return out;
}

export function encodeC2cSystemAudioFrame(pcm: Uint8Array): Uint8Array<ArrayBuffer> {
  if (pcm.byteLength !== CALL_AUDIO_FRAME_BYTES) {
    throw new RangeError(`PCM 帧长度必须是 ${CALL_AUDIO_FRAME_BYTES} 字节`);
  }
  const out = new Uint8Array(1 + CALL_AUDIO_FRAME_BYTES);
  out[0] = OP_C2C_SYSTEM_UPLOAD;
  out.set(pcm, 1);
  return out;
}

export function encodeGroupMicAudioFrame(pcm: Uint8Array): Uint8Array<ArrayBuffer> {
  if (pcm.byteLength !== CALL_AUDIO_FRAME_BYTES) {
    throw new RangeError(`PCM 帧长度必须是 ${CALL_AUDIO_FRAME_BYTES} 字节`);
  }
  const out = new Uint8Array(1 + CALL_AUDIO_FRAME_BYTES);
  out[0] = OP_GROUP_MIC_UPLOAD;
  out.set(pcm, 1);
  return out;
}

export type DecodedCallAudioUpload =
  | { kind: 'c2c-mic'; pcm: Uint8Array; muted: boolean }
  | { kind: 'c2c-system'; pcm: Uint8Array }
  | { kind: 'group-mic'; pcm: Uint8Array };

export function decodeCallAudioUpload(bytes: Uint8Array): DecodedCallAudioUpload | undefined {
  if (bytes.byteLength < 1 + CALL_AUDIO_FRAME_BYTES) return undefined;
  const op = bytes[0];
  if (op === OP_C2C_MIC_UPLOAD) {
    if (bytes.byteLength !== 2 + CALL_AUDIO_FRAME_BYTES || bytes[1]! > 1) return undefined;
    return { kind: 'c2c-mic', muted: bytes[1] === 1, pcm: bytes.subarray(2) };
  }
  if (op === OP_C2C_SYSTEM_UPLOAD) {
    if (bytes.byteLength !== 1 + CALL_AUDIO_FRAME_BYTES) return undefined;
    return { kind: 'c2c-system', pcm: bytes.subarray(1) };
  }
  if (op === OP_GROUP_MIC_UPLOAD) {
    if (bytes.byteLength !== 1 + CALL_AUDIO_FRAME_BYTES) return undefined;
    return { kind: 'group-mic', pcm: bytes.subarray(1) };
  }
  return undefined;
}

export function encodeC2cPeerAudioDelivery(pcm: Uint8Array): Uint8Array<ArrayBuffer> {
  if (pcm.byteLength !== CALL_AUDIO_FRAME_BYTES) {
    throw new RangeError(`PCM 帧长度必须是 ${CALL_AUDIO_FRAME_BYTES} 字节`);
  }
  const out = new Uint8Array(1 + CALL_AUDIO_FRAME_BYTES);
  out[0] = OP_C2C_PEER_DELIVERY;
  out.set(pcm, 1);
  return out;
}

export function encodeGroupMemberAudioDelivery(frame: GroupAudioDelivery): Uint8Array<ArrayBuffer> {
  if (frame.pcm.byteLength !== CALL_AUDIO_FRAME_BYTES) {
    throw new RangeError(`PCM 帧长度必须是 ${CALL_AUDIO_FRAME_BYTES} 字节`);
  }
  const out = new Uint8Array(5 + CALL_AUDIO_FRAME_BYTES);
  out[0] = OP_GROUP_MEMBER_DELIVERY;
  dataView(out).setUint32(1, frame.uin >>> 0);
  out.set(frame.pcm, 5);
  return out;
}

export type DecodedCallAudioDelivery =
  | { kind: 'c2c-peer'; pcm: Uint8Array }
  | { kind: 'group-member'; uin: number; pcm: Uint8Array };

export function decodeCallAudioDelivery(bytes: Uint8Array): DecodedCallAudioDelivery | undefined {
  if (bytes.byteLength < 1 + CALL_AUDIO_FRAME_BYTES) return undefined;
  const op = bytes[0];
  if (op === OP_C2C_PEER_DELIVERY) {
    if (bytes.byteLength !== 1 + CALL_AUDIO_FRAME_BYTES) return undefined;
    return { kind: 'c2c-peer', pcm: bytes.subarray(1) };
  }
  if (op === OP_GROUP_MEMBER_DELIVERY) {
    if (bytes.byteLength !== 5 + CALL_AUDIO_FRAME_BYTES) return undefined;
    return { kind: 'group-member', uin: dataView(bytes).getUint32(1), pcm: bytes.subarray(5) };
  }
  return undefined;
}

// ─────────────────────────── I420 视频 HTTP POST 帧 ───────────────────────────

export interface EncodedI420FrameInput {
  captureId: string;
  y: Uint8Array;
  u: Uint8Array;
  v: Uint8Array;
}

export function encodeCallVideoI420Wire(frame: EncodedI420FrameInput): Uint8Array<ArrayBuffer> {
  const idBytes = textEncoder.encode(frame.captureId);
  if (idBytes.byteLength > MAX_CAPTURE_ID_BYTES) {
    throw new RangeError('captureId 过长');
  }
  const total =
    I420_HEADER_BYTES +
    idBytes.byteLength +
    frame.y.byteLength +
    frame.u.byteLength +
    frame.v.byteLength;
  if (total > CALL_VIDEO_I420_MAX_BYTES) {
    throw new RangeError('I420 视频帧超出上限');
  }
  const out = new Uint8Array(total);
  const view = dataView(out);
  view.setUint16(0, idBytes.byteLength);
  view.setUint32(2, frame.y.byteLength);
  view.setUint32(6, frame.u.byteLength);
  view.setUint32(10, frame.v.byteLength);
  let offset = I420_HEADER_BYTES;
  out.set(idBytes, offset);
  offset += idBytes.byteLength;
  out.set(frame.y, offset);
  offset += frame.y.byteLength;
  out.set(frame.u, offset);
  offset += frame.u.byteLength;
  out.set(frame.v, offset);
  return out;
}

export function decodeCallVideoI420Wire(bytes: Uint8Array): EncodedI420FrameInput | undefined {
  if (bytes.byteLength < I420_HEADER_BYTES || bytes.byteLength > CALL_VIDEO_I420_MAX_BYTES) {
    return undefined;
  }
  const view = dataView(bytes);
  const idLen = view.getUint16(0);
  const yLen = view.getUint32(2);
  const uLen = view.getUint32(6);
  const vLen = view.getUint32(10);
  if (idLen > MAX_CAPTURE_ID_BYTES || yLen === 0 || uLen === 0 || vLen === 0) return undefined;
  const expected = I420_HEADER_BYTES + idLen + yLen + uLen + vLen;
  if (expected !== bytes.byteLength) return undefined;
  let offset = I420_HEADER_BYTES;
  const captureId = textDecoder.decode(bytes.subarray(offset, offset + idLen));
  offset += idLen;
  const y = bytes.subarray(offset, offset + yLen);
  offset += yLen;
  const u = bytes.subarray(offset, offset + uLen);
  offset += uLen;
  const v = bytes.subarray(offset, offset + vLen);
  return { captureId, y, u, v };
}
