/**
 * 双人电台音频处理与导出工具：
 * - base64 音频转 Blob / ObjectURL；
 * - 异构多段音频通过 WebAudio 解码拼接为标准 16-bit PCM WAV；
 * - 触发音频文件、.lrc、.srt 下载保存。
 */
import type { RadioAudioSegment } from '@weq/service';

export function base64ToUint8Array(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64);
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function base64ToBlobUrl(b64: string, mimeType: string): string {
  const blob = new Blob([base64ToUint8Array(b64)], { type: mimeType });
  return URL.createObjectURL(blob);
}

export function triggerDownloadBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export function triggerDownloadText(
  content: string,
  fileName: string,
  mimeType = 'text/plain;charset=utf-8',
): void {
  triggerDownloadBlob(new Blob([content], { type: mimeType }), fileName);
}

export function safeFileStem(name: string, fallback = 'group_radio'): string {
  const cleaned = name
    .replace(/[\\/:*?"<>|\r\n]+/g, '_')
    .trim()
    .slice(0, 48);
  return cleaned || fallback;
}

function encodeMonoWav(samples: Float32Array, sampleRate: number): Blob {
  const numSamples = samples.length;
  const dataSize = numSamples * 2;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);
  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
  };
  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, 'data');
  view.setUint32(40, dataSize, true);
  let offset = 44;
  for (let i = 0; i < numSamples; i += 1) {
    const s = Math.max(-1, Math.min(1, samples[i] ?? 0));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    offset += 2;
  }
  return new Blob([buffer], { type: 'audio/wav' });
}

/**
 * 将多段异构格式音频通过 WebAudio 解码后统一重采样拼接为标准 WAV Blob。
 */
export async function mergeSegmentsToWavBlob(
  segments: readonly RadioAudioSegment[],
  gapMs = 260,
): Promise<Blob> {
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) throw new Error('当前浏览器不支持 WebAudio 音频合并');
  const ctx = new AudioCtx();
  try {
    const decoded: AudioBuffer[] = [];
    for (const seg of segments) {
      const raw = base64ToUint8Array(seg.audioBase64);
      const copy = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
      decoded.push(await ctx.decodeAudioData(copy));
    }
    const sampleRate = decoded[0]?.sampleRate ?? 24_000;
    const gapSamples = Math.round((sampleRate * gapMs) / 1000);
    const totalSamples =
      decoded.reduce((acc, b) => acc + b.length, 0) + Math.max(0, decoded.length - 1) * gapSamples;
    const out = new Float32Array(totalSamples);
    let cursor = 0;
    decoded.forEach((buf, idx) => {
      const ch0 = buf.getChannelData(0);
      out.set(ch0, cursor);
      cursor += ch0.length;
      if (idx < decoded.length - 1) cursor += gapSamples;
    });
    return encodeMonoWav(out, sampleRate);
  } finally {
    await ctx.close().catch(() => {});
  }
}

export function formatRadioClock(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}
