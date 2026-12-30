/**
 * Decode the 40900 message-cache column.
 *
 * The 40900 BLOB is a REPEATED MsgCache (see proto/msg/40900.ts). This mirrors
 * `decodeBody` for the 40800 column: sanitize conflicting wire types, decode,
 * and hand back the raw MsgCache records. Each record may itself nest a 40900
 * list (forward / reply cache) — that recursion is preserved as-is.
 */

import { ProtoMsg, type ProtoDecodeStructType } from '../../core';
import { type MsgCache, MsgCacheBody } from '../../proto/msg/40900';
import { sanitizeBytes } from '../../raw';

/** One decoded 40900 entry (full message snapshot). */
export type MsgCacheRecord = ProtoDecodeStructType<typeof MsgCache>;

const cacheCodec = new ProtoMsg(MsgCacheBody);

/**
 * 判断一条 40900 解码记录是否为本机自发（`sendType=5`）附带的 0 字节空壳占位：
 * `msgId/msgType/sender/elements/subMsgs` 等全部有效字段为空。
 */
function isEmptyMsgCacheShell(record: MsgCacheRecord): boolean {
  if (record.msgId !== undefined && record.msgId !== 0n) return false;
  if (record.msgType !== undefined && record.msgType !== 0) return false;
  if (record.chatType !== undefined && record.chatType !== 0) return false;
  if (record.msgSeq !== undefined && record.msgSeq !== 0) return false;
  if (record.flag40005 !== undefined && record.flag40005 !== 0) return false;
  if (record.sendTime !== undefined && record.sendTime !== 0) return false;
  if (record.senderUin !== undefined && record.senderUin !== 0) return false;
  if (record.targetUin !== undefined && record.targetUin !== 0) return false;
  if (record.senderUid && record.senderUid.trim() !== '') return false;
  if (record.peerUid && record.peerUid.trim() !== '') return false;
  if (record.sendNick && record.sendNick.trim() !== '') return false;
  if (record.sendMemberName && record.sendMemberName.trim() !== '') return false;
  if (record.peerName && record.peerName.trim() !== '') return false;
  if (record.senderInfo?.avatar?.encryptedUin?.trim()) return false;
  if (record.senderInfo?.avatar?.avatarUrl?.trim()) return false;
  if (Array.isArray(record.elements) && record.elements.length > 0) return false;
  if (Array.isArray(record.subMsgs) && record.subMsgs.length > 0) return false;
  return true;
}

function pruneEmptyMsgCacheRecords(records: MsgCacheRecord[], depth = 0): MsgCacheRecord[] {
  if (depth > 32 || !Array.isArray(records)) return [];
  const out: MsgCacheRecord[] = [];
  for (const record of records) {
    if (!record || typeof record !== 'object') continue;
    const prunedSubMsgs = Array.isArray(record.subMsgs)
      ? pruneEmptyMsgCacheRecords(record.subMsgs as MsgCacheRecord[], depth + 1)
      : undefined;
    const normalized =
      prunedSubMsgs !== undefined
        ? ({ ...record, subMsgs: prunedSubMsgs } as MsgCacheRecord)
        : record;
    if (!isEmptyMsgCacheShell(normalized)) {
      out.push(normalized);
    }
  }
  return out;
}

export function decodeMsgCacheColumn(blob: unknown): MsgCacheRecord[] {
  if (!(blob instanceof Uint8Array)) return [];
  try {
    const decoded = cacheCodec.decode(sanitizeBytes(blob, MsgCacheBody));
    return pruneEmptyMsgCacheRecords((decoded.msgs ?? []) as MsgCacheRecord[]);
  } catch {
    return [];
  }
}
