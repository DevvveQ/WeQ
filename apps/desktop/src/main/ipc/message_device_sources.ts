import type { MessageDeviceSourceWire } from '../../shared/message_device_source';
import {
  matchesDeviceSourceIdentity,
  type MessageDeviceSourceIdentity,
  type StoredDeviceSourceEntry,
} from '../message_device_sources';

interface DeviceSourceCarrier {
  msgSeq?: string;
  msgRandom?: string;
  clientSeq?: string;
  sendType?: string;
  elements?: unknown[];
  sentFromWeq?: true;
  deviceSource?: MessageDeviceSourceWire;
  emptyKind?: string;
  forwardSupplement?: unknown;
  senderUid?: string;
  senderUin?: string;
  sendTime?: string;
}

export type DeviceSourceLookupStore = {
  lookupBatch(
    kind: 'group' | 'c2c',
    conv: string,
    seqs: readonly string[],
  ): Map<string, MessageDeviceSourceWire> | Promise<Map<string, MessageDeviceSourceWire>>;
  lookupBatchEntries?: (
    kind: 'group' | 'c2c',
    conv: string,
    seqs: readonly string[],
  ) => Map<string, StoredDeviceSourceEntry> | Promise<Map<string, StoredDeviceSourceEntry>>;
};

function hasValidUnixSeconds(value: string | undefined): boolean {
  if (!value) return false;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0;
}

function isPureCallElements(elements: unknown[] | undefined): boolean {
  return (
    Array.isArray(elements) &&
    elements.length > 0 &&
    elements.every(
      (el) => el !== null && typeof el === 'object' && (el as { type?: unknown }).type === 'call',
    )
  );
}

/** 提取用于与实时来源索引交叉核验的最小身份字段，防止同 `msgSeq` 串号贴标。 */
export function deviceSourceIdentityOfRow(row: DeviceSourceCarrier): MessageDeviceSourceIdentity {
  return {
    ...(row.msgRandom !== undefined ? { msgRandom: row.msgRandom } : {}),
    ...(row.clientSeq !== undefined ? { clientSeq: row.clientSeq } : {}),
    ...(row.sendType !== undefined ? { sendType: row.sendType } : {}),
  };
}

/**
 * 同步水位空壳、已删除空槽、本地灰条/系统提示（40013=3）、无独立 clientSeq 的私聊本地通话记录，
 * 以及无发送者且无有效时间的空占位不按 seq 富化，防止共享 seq 串号贴标。
 */
export function canAttachDeviceSource(
  row: DeviceSourceCarrier,
  kind?: 'group' | 'c2c',
  conv?: string,
): boolean {
  if (!row.msgSeq || row.msgSeq === '0' || row.deviceSource || row.forwardSupplement) return false;
  if (row.sendType === '3') return false;
  if (kind === 'c2c' && !row.clientSeq && isPureCallElements(row.elements)) return false;
  if (row.emptyKind === 'syncPlaceholder' || row.emptyKind === 'deleted') return false;
  if (row.emptyKind === 'placeholder' && !hasValidUnixSeconds(row.sendTime)) {
    const rawUid = row.senderUid?.trim() || '';
    const rawUin = row.senderUin?.trim() || '';
    const groupCode = kind === 'group' ? conv?.trim() || '' : '';
    const hasPersonalUid = Boolean(rawUid && (!groupCode || rawUid !== groupCode));
    const hasPersonalUin = Boolean(
      rawUin && rawUin !== '0' && (!groupCode || rawUin !== groupCode),
    );
    if (!hasPersonalUid && !hasPersonalUin) return false;
  }
  return true;
}

/** 仅在存在实时设备索引文件时批量补全，未开启或未捕获过时直接原样返回。 */
export async function withMessageDeviceSources<T extends DeviceSourceCarrier>(
  kind: 'group' | 'c2c',
  conv: string,
  rows: T[],
  store: DeviceSourceLookupStore | undefined,
): Promise<T[]> {
  if (!store || !rows.length || !conv) return rows;
  const missingSeqs = rows
    .filter((row) => canAttachDeviceSource(row, kind, conv))
    .map((row) => row.msgSeq!);
  if (!missingSeqs.length) return rows;
  const entries: Map<string, StoredDeviceSourceEntry> = store.lookupBatchEntries
    ? await store.lookupBatchEntries(kind, conv, missingSeqs)
    : new Map(
        Array.from(await store.lookupBatch(kind, conv, missingSeqs), ([seq, source]) => [
          seq,
          { source, ...(source.sentFromWeq ? { isSelf: true } : {}) },
        ]),
      );
  if (!entries.size) return rows;
  return rows.map((row) => {
    if (!canAttachDeviceSource(row, kind, conv)) return row;
    const entry = entries.get(row.msgSeq!);
    if (!entry) return row;
    if (!matchesDeviceSourceIdentity(kind, entry, deviceSourceIdentityOfRow(row))) return row;
    const { source } = entry;
    return source.sentFromWeq && !row.sentFromWeq
      ? Object.assign({}, row, { deviceSource: source, sentFromWeq: true as const })
      : Object.assign({}, row, { deviceSource: source });
  });
}
