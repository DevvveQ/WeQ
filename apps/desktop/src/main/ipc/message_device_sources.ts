import type { MessageDeviceSourceWire } from '../../shared/message_device_source';
import type { MessageDeviceSourceStore } from '../message_device_sources';

interface DeviceSourceCarrier {
  msgSeq?: string;
  sentFromWeq?: true;
  deviceSource?: MessageDeviceSourceWire;
  emptyKind?: string;
}

/** 仅在存在实时设备索引文件时批量补全，未开启或未捕获过时直接原样返回。 */
export function withMessageDeviceSources<T extends DeviceSourceCarrier>(
  kind: 'group' | 'c2c',
  conv: string,
  rows: T[],
  store: Pick<MessageDeviceSourceStore, 'lookupBatch'> | undefined,
): T[] {
  if (!store || !rows.length || !conv) return rows;
  const missingSeqs = rows
    .filter(
      (row) =>
        row.emptyKind !== 'syncPlaceholder' &&
        !row.deviceSource &&
        row.msgSeq &&
        row.msgSeq !== '0',
    )
    .map((row) => row.msgSeq!);
  if (!missingSeqs.length) return rows;
  const found = store.lookupBatch(kind, conv, missingSeqs);
  if (!found.size) return rows;
  return rows.map((row) => {
    if (row.emptyKind === 'syncPlaceholder' || row.deviceSource || !row.msgSeq) return row;
    const source = found.get(row.msgSeq);
    if (!source) return row;
    return source.sentFromWeq && !row.sentFromWeq
      ? Object.assign({}, row, { deviceSource: source, sentFromWeq: true as const })
      : Object.assign({}, row, { deviceSource: source });
  });
}
