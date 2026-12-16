/**
 * 无正文消息的分类工具。
 *
 * 仅在消息 `elements` 为空（或群聊观察表空槽）时调用，不影响正常有正文消息的热路径。
 */

export type EmptyMessageKind =
  | 'placeholder'
  | 'syncPlaceholder'
  | 'recalled'
  | 'deleted'
  | 'unsupported';

interface RawField {
  tag: number;
  wireType: number;
  varint?: number;
  bytes?: Uint8Array;
}

function readWireFields(buf: Uint8Array): RawField[] {
  const fields: RawField[] = [];
  let i = 0;
  const len = buf.length;
  while (i < len) {
    let key = 0;
    let shift = 0;
    while (i < len) {
      const b = buf[i++]!;
      key += (b & 0x7f) * 2 ** shift;
      if ((b & 0x80) === 0) break;
      shift += 7;
      if (shift > 53) return fields;
    }
    const tag = Math.floor(key / 8);
    const wireType = key & 7;
    if (wireType === 0) {
      let val = 0;
      let vshift = 0;
      while (i < len) {
        const b = buf[i++]!;
        if (vshift <= 49) val += (b & 0x7f) * 2 ** vshift;
        if ((b & 0x80) === 0) break;
        vshift += 7;
      }
      fields.push({ tag, wireType, varint: val });
    } else if (wireType === 1) {
      if (i + 8 > len) break;
      fields.push({ tag, wireType, bytes: buf.subarray(i, i + 8) });
      i += 8;
    } else if (wireType === 2) {
      let n = 0;
      let lshift = 0;
      while (i < len) {
        const b = buf[i++]!;
        n += (b & 0x7f) * 2 ** lshift;
        if ((b & 0x80) === 0) break;
        lshift += 7;
        if (lshift > 35) return fields;
      }
      if (i + n > len) break;
      fields.push({ tag, wireType, bytes: buf.subarray(i, i + n) });
      i += n;
    } else if (wireType === 5) {
      if (i + 4 > len) break;
      fields.push({ tag, wireType, bytes: buf.subarray(i, i + 4) });
      i += 4;
    } else {
      break;
    }
  }
  return fields;
}

/**
 * 区分协议原始包解码后 `elements` 为空的原因：
 * - 无 tag 3 (`body`) → `'placeholder'`（如私聊通话/控制信令占用的空壳，`contentHead.tag13 = 4`）
 * - 有 `body` 但 `richText`（tag 1）为空且 `contentHead.tag13 === 1` → `'recalled'`（私聊已撤回空壳）
 * - 有 `body` 但 `richText` 为空且其它情况 → `'placeholder'`
 * - 有非空 `richText` 却未解出任何可渲染元素 → `'unsupported'`
 */
export function classifyEmptyProtocolRaw(
  raw: Uint8Array,
): 'placeholder' | 'recalled' | 'unsupported' {
  const top = readWireFields(raw);
  const body = top.find((f) => f.tag === 3 && f.wireType === 2 && f.bytes);
  if (!body?.bytes || body.bytes.length === 0) return 'placeholder';
  const bodyFields = readWireFields(body.bytes);
  const richText = bodyFields.find((f) => f.tag === 1 && f.wireType === 2 && f.bytes);
  if (!richText?.bytes || richText.bytes.length === 0) {
    const contentHead = top.find((f) => f.tag === 2 && f.wireType === 2 && f.bytes);
    if (contentHead?.bytes) {
      const chFields = readWireFields(contentHead.bytes);
      const tag13 = chFields.find((f) => f.tag === 13 && f.wireType === 0)?.varint;
      if (tag13 === 1) return 'recalled';
    }
    return 'placeholder';
  }
  return 'unsupported';
}

const DELETED_SLOT_BYTES = Buffer.from('[已删除]', 'utf8');

/** 判断群聊 `missing_message_identity` 观察包是否为服务端 `[已删除]` 占位空槽。 */
export function isDeletedGroupObservationRaw(raw: Uint8Array): boolean {
  const top = readWireFields(raw);
  const body = top.find((f) => f.tag === 3 && f.wireType === 2 && f.bytes);
  if (!body?.bytes) return false;
  return Buffer.from(body.bytes).includes(DELETED_SLOT_BYTES);
}

/** 区分本地库 `elements` 为空的消息行：`total_seq` 同步空壳归为 `syncPlaceholder`，其余 `40011=1, 40012∈{0,1}` 为 `placeholder`。 */
export function classifyLocalEmptyMessage(
  msgType?: bigint,
  subType?: bigint,
  syncPlaceholder?: boolean,
): 'placeholder' | 'syncPlaceholder' | 'unsupported' {
  if (syncPlaceholder) return 'syncPlaceholder';
  return msgType === 1n && (subType === 0n || subType === 1n) ? 'placeholder' : 'unsupported';
}
