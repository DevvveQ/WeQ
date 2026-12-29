/**
 * 零依赖最小 Protobuf wire 编码器，用于在大库造数工厂中高速构造真实 QQ NT BLOB 列。
 *
 * 刻意不依赖 `@weq/codec`（`@weq/codec` 与 `@weq/db` 均 devDepend on `@weq/testkit`），
 * 避免工作区循环依赖，同时在大规模造数时省去反射开销。所有 tag 编号均与
 * `packages/codec/src/proto/*` 保持逐字节一致。
 */

const encoder = new TextEncoder();

function encodeVarint(value: number | bigint): Uint8Array {
  let v = typeof value === 'bigint' ? value : BigInt(value >>> 0);
  const bytes: number[] = [];
  while (v >= 0x80n) {
    bytes.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  bytes.push(Number(v));
  return Uint8Array.from(bytes);
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function fieldVarint(tag: number, value: number | bigint): Uint8Array {
  return concatBytes([encodeVarint((BigInt(tag) << 3n) | 0n), encodeVarint(value)]);
}

function fieldBytes(tag: number, payload: Uint8Array): Uint8Array {
  return concatBytes([
    encodeVarint((BigInt(tag) << 3n) | 2n),
    encodeVarint(payload.byteLength),
    payload,
  ]);
}

function fieldString(tag: number, text: string): Uint8Array {
  return fieldBytes(tag, encoder.encode(text));
}

function swapFontBytes(itemId: number): number {
  return ((itemId & 0xff) << 8) | ((itemId >>> 8) & 0xff);
}

/** 编码 `40800` 纯文本消息体（`MsgBody` → `ElementWire`：`elementType=1, textContent`）。 */
export function encodeTextMsgBody(text: string): Uint8Array {
  const element = concatBytes([fieldVarint(45002, 1), fieldString(45101, text)]);
  return fieldBytes(40800, element);
}

/** 编码 `40800` 文件消息体（`MsgBody` → `ElementWire`：`elementType=3, fileName, fileSize`）。 */
export function encodeFileMsgBody(fileName: string, fileSize: number): Uint8Array {
  const element = concatBytes([
    fieldVarint(45002, 3),
    fieldString(45402, fileName),
    fieldVarint(45405, fileSize),
  ]);
  return fieldBytes(40800, element);
}

export interface DressBlobInput {
  bubbleId?: number;
  fontId?: number;
  widgetId?: number;
  botType?: number;
}

/** 编码 `40801` 消息装扮列（`MsgDressBody` → `MsgDressWire`）。 */
export function encodeMsgDress(input: DressBlobInput): Uint8Array {
  const fields: Uint8Array[] = [];
  if (input.bubbleId && input.bubbleId > 0) fields.push(fieldVarint(41510, input.bubbleId));
  if (input.fontId && input.fontId > 0) {
    fields.push(fieldVarint(41525, input.fontId));
    fields.push(fieldVarint(41531, (1 << 16) | swapFontBytes(input.fontId)));
  }
  if (input.widgetId && input.widgetId > 0) fields.push(fieldVarint(41528, input.widgetId));
  if (input.botType && input.botType > 0) {
    fields.push(fieldBytes(52346, fieldVarint(29101, input.botType)));
  }
  return fieldBytes(40801, concatBytes(fields));
}

export interface EmojiStickerInput {
  emojiId: string;
  emojiNum: number;
  isSelfSet?: boolean;
  setFlag?: number;
}

/** 编码 `40062` 群消息贴表情列（`MsgEmoji` → repeated `EmojiSticker`）。 */
export function encodeMsgEmojiStickers(stickers: readonly EmojiStickerInput[]): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const s of stickers) {
    const inner = concatBytes([
      fieldString(48301, s.emojiId),
      fieldVarint(48302, s.setFlag ?? 1),
      fieldVarint(48303, s.emojiNum),
      fieldVarint(48304, s.isSelfSet ? 1 : 0),
    ]);
    parts.push(fieldBytes(40062, inner));
  }
  return concatBytes(parts);
}

/** 编码 `40051` 会话列表最新消息预览（`RecentContactBody` → `PreviewElementWire`）。 */
export function encodeRecentPreview(text: string): Uint8Array {
  const element = concatBytes([
    fieldVarint(45002, 1),
    fieldString(45101, text),
    fieldString(49093, text),
  ]);
  return fieldBytes(40051, element);
}

export interface CategoryInput {
  id: number;
  name: string;
  buddyCount: number;
  sortOrder?: number;
}

/** 编码 `category_list_v2.25011` 好友分组定义列表（`CategoryListBody`）。 */
export function encodeCategoryList(categories: readonly CategoryInput[]): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const cat of categories) {
    const item = concatBytes([
      fieldVarint(25007, cat.id),
      fieldString(25008, cat.name),
      fieldVarint(25009, cat.sortOrder ?? cat.id),
      fieldVarint(25010, cat.buddyCount),
    ]);
    parts.push(fieldBytes(25011, item));
  }
  return concatBytes(parts);
}

export interface ProfileExtInput {
  school?: string;
  province?: string;
  city?: string;
  constellation?: number;
  botType?: number;
}

/** 编码 `profile_info_v6.21000` 扩展资料列（`ProfileExtBody`）。 */
export function encodeProfileExt(input: ProfileExtInput): Uint8Array {
  const inner: Uint8Array[] = [];
  const extFields: Uint8Array[] = [];
  if (input.constellation) extFields.push(fieldVarint(20018, input.constellation));
  if (input.school) extFields.push(fieldString(20026, input.school));
  if (input.province) extFields.push(fieldString(20028, input.province));
  if (input.city) extFields.push(fieldString(20036, input.city));
  if (extFields.length > 0) inner.push(fieldBytes(22005, concatBytes(extFields)));

  if (input.botType && input.botType > 0) {
    const botMark = fieldVarint(29101, input.botType);
    const miscFlags = fieldBytes(29100, botMark);
    inner.push(fieldBytes(22007, miscFlags));
  }
  return fieldBytes(21000, concatBytes(inner));
}

/** 编码 `group_member3.64004` 群荣誉 ID 列表（`tag 1` repeated uint32）。 */
export function encodeMemberHonor(honorIds: readonly number[]): Uint8Array {
  return concatBytes(honorIds.map((id) => fieldVarint(1, id)));
}
