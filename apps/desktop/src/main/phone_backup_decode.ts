/**
 * 手机备份消息解码与附件匹配的共用工具。
 *
 * 查看页、导出源都从解密后的备份库读取 40900 扩展消息与 resfile 附件；
 * 这里只做纯数据解码/匹配，不依赖 app context 或账号在线状态。
 */

import { ProtoField, ProtoMsg, decodeElement } from '@weq/codec';
import { MsgCache } from '@weq/codec/proto/msg/40900';
import { toRenderElements, type RenderElement } from '@weq/service';
import type { SqlValue } from '@weq/native';

const extensionSchema = {
  row: ProtoField(5, () => MsgCache, { optional: true }),
} as const;
const extensionCodec = new ProtoMsg(extensionSchema as never);

export const BACKUP_IMAGE_EXT_RE = /\.(?:jpe?g|png|gif|webp|bmp|avif|heic|heif)$/i;
export const BACKUP_VIDEO_EXT_RE = /\.(?:mp4|m4v|mov|webm|mkv|avi)$/i;

export type PhoneBackupMediaKind = 'pic' | 'emoji' | 'ptt' | 'video' | 'file';

export interface PhoneBackupResourceRow {
  resId: string;
  msgType: number;
  msgSubType: number;
  fileSize: number;
}

export interface PhoneBackupMediaCandidate extends PhoneBackupResourceRow {
  path: string;
}

export function asBytes(value: SqlValue | undefined): Buffer | null {
  if (value instanceof Uint8Array)
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  if (Buffer.isBuffer(value)) return value;
  return null;
}

export function toRenderElementsSafe(elements: unknown[]): RenderElement[] {
  try {
    return toRenderElements(elements as never[]);
  } catch {
    return [];
  }
}

export function decodeExtension(blob: Uint8Array | Buffer | null): {
  row: Record<string, unknown> | null;
  elements: unknown[];
} {
  if (!blob || blob.length === 0) return { row: null, elements: [] };
  let decoded: { row?: Record<string, unknown> | null };
  try {
    decoded = extensionCodec.decode(blob as never) as { row?: Record<string, unknown> | null };
  } catch {
    return { row: null, elements: [] };
  }
  const row = decoded.row ?? null;
  const wires = Array.isArray(row?.elements) ? (row.elements as unknown[]) : [];
  const elements: unknown[] = [];
  for (const wire of wires) {
    try {
      elements.push(decodeElement(wire as never));
    } catch {
      elements.push({ kind: 'unknown', raw: wire });
    }
  }
  return { row, elements };
}

export function optionalNumeric(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'string' && /^\d+$/.test(value)) return Number(value);
  return undefined;
}

export function optionalString(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'bigint' || typeof value === 'number') return String(value);
  return '';
}

export function hexIdentityField(value: unknown, length: number): string {
  return typeof value === 'string' && value.length === length && /^[a-f0-9]+$/i.test(value)
    ? value.toLowerCase()
    : '';
}

export function mediaKindForRenderedElement(element: RenderElement): PhoneBackupMediaKind | null {
  const type = (element as { type?: string }).type;
  const data = ((element as unknown as { data?: Record<string, unknown> }).data ?? {}) as Record<
    string,
    unknown
  >;
  if (type === 'pic') return Number(data.subType) === 1 ? 'emoji' : 'pic';
  if (type === 'ptt') return 'ptt';
  if (type === 'video' || type === 'bubbleVideo') return 'video';
  if (type === 'file') return 'file';
  return null;
}

export function backupResourceTypesForMedia(kind: PhoneBackupMediaKind): number[] {
  switch (kind) {
    case 'pic':
    case 'emoji':
      return [1, 4];
    case 'ptt':
      return [3];
    case 'video':
      return [2, 7];
    case 'file':
      return [5];
  }
}

/**
 * 按元素类型从备份的 resfile 资源里挑出对应附件（大的优先；视频另取封面图）。
 * 命中后把 resId 记入 `usedResIds`，避免同一条消息里相邻媒体重复占用同一附件。
 */
export function selectBackupMediaForKind(
  kind: PhoneBackupMediaKind,
  rows: readonly PhoneBackupMediaCandidate[],
  usedResIds: Set<string>,
): { source?: PhoneBackupMediaCandidate; thumb?: PhoneBackupMediaCandidate } {
  const allowedTypes = backupResourceTypesForMedia(kind);
  const candidates = rows.filter(
    (row) => !usedResIds.has(row.resId) && allowedTypes.includes(row.msgType),
  );
  const takeLargest = (list: readonly PhoneBackupMediaCandidate[]) =>
    list.toSorted((a, b) => b.fileSize - a.fileSize)[0];

  let source: PhoneBackupMediaCandidate | undefined;
  let thumb: PhoneBackupMediaCandidate | undefined;
  if (kind === 'pic' || kind === 'emoji') {
    const image = takeLargest(candidates.filter((row) => BACKUP_IMAGE_EXT_RE.test(row.path)));
    if (image) {
      source = image;
      usedResIds.add(image.resId);
    }
  } else if (kind === 'ptt') {
    const voice = takeLargest(candidates);
    if (voice) {
      source = voice;
      usedResIds.add(voice.resId);
    }
  } else if (kind === 'video') {
    const video = takeLargest(candidates.filter((row) => BACKUP_VIDEO_EXT_RE.test(row.path)));
    if (video) {
      source = video;
      usedResIds.add(video.resId);
    }
    const cover = takeLargest(
      candidates.filter((row) => row.resId !== source?.resId && BACKUP_IMAGE_EXT_RE.test(row.path)),
    );
    if (cover) {
      thumb = cover;
      usedResIds.add(cover.resId);
    }
  } else if (kind === 'file') {
    const file = takeLargest(candidates);
    if (file) {
      source = file;
      usedResIds.add(file.resId);
    }
  }
  return { ...(source ? { source } : {}), ...(thumb ? { thumb } : {}) };
}
