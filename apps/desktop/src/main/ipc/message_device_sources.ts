import type { MessageDeviceSourceWire } from '../../shared/message_device_source';
import type { MessageDeviceSourceStore } from '../message_device_sources';

interface DeviceSourceCarrier {
  msgSeq?: string;
  deviceSource?: MessageDeviceSourceWire;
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
    .filter((row) => !row.deviceSource && row.msgSeq && row.msgSeq !== '0')
    .map((row) => row.msgSeq!);
  if (!missingSeqs.length) return rows;
  const found = store.lookupBatch(kind, conv, missingSeqs);
  if (!found.size) return rows;
  return rows.map((row) => {
    if (row.deviceSource || !row.msgSeq) return row;
    const source = found.get(row.msgSeq);
    return source ? Object.assign({}, row, { deviceSource: source }) : row;
  });
}
