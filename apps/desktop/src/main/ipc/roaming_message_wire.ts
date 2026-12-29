import type { GapFetchedMessage } from '@weq/service';
import { sanitizeWireValue, type ChatMsgWire } from './serde';

export function roamingMsgToWire(row: GapFetchedMessage): ChatMsgWire {
  const { nativeRaw: _nativeRaw, protocolRaw: _protocolRaw, ...wire } = row;
  return sanitizeWireValue({
    ...wire,
    source: 'roaming',
    msgRandom: row.msgRandom ?? '',
  });
}
