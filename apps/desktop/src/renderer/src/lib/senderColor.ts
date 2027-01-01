import { isPlaceholderForwardSender } from '@weq/codec';

/** 8 组高可读性、色相均衡的发送者配色槽位（实际深浅色值由 bubble-layout.css 按主题定义）。 */
export const SENDER_COLOR_COUNT = 8;

export interface SenderColorIdentityInput {
  uid?: string | null;
  uin?: string | number | null;
  senderId?: string | null;
  name?: string | null;
}

function normalizeId(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return '';
  const text = String(value).trim();
  if (!text || text === '0') return '';
  return text;
}

/**
 * 解析用于稳定哈希着色的发送者身份键。
 *
 * 优先级：`uid` > 正数 `uin` > `senderId` > 非占位 `name`。
 * 气泡发送者与引用块被引用者共用同一套优先级，保证同一群成员在昵称与引用竖条上同色。
 */
export function resolveSenderColorKey(input: SenderColorIdentityInput): string | null {
  const uid = normalizeId(input.uid);
  if (uid && !isPlaceholderForwardSender(uid, undefined)) {
    return `uid:${uid}`;
  }

  const uin = normalizeId(input.uin);
  if (uin && /^[1-9]\d*$/.test(uin) && !isPlaceholderForwardSender(undefined, uin)) {
    return `uin:${uin}`;
  }

  const senderId = normalizeId(input.senderId);
  if (senderId && !isPlaceholderForwardSender(senderId, senderId)) {
    if (/^[1-9]\d*$/.test(senderId)) return `uin:${senderId}`;
    return `uid:${senderId}`;
  }

  const name = normalizeId(input.name);
  if (name && !isPlaceholderForwardSender(name, name)) {
    return `name:${name}`;
  }

  return null;
}

/**
 * 确定性 FNV-1a 32 位哈希，将身份键稳定映射到 `[0, paletteSize - 1]`。
 */
export function hashSenderColorIndex(key: string, paletteSize = SENDER_COLOR_COUNT): number {
  const size = Math.max(1, Math.floor(paletteSize));
  let hash = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % size;
}

export function resolveSenderColorIndex(
  input: SenderColorIdentityInput,
  paletteSize = SENDER_COLOR_COUNT,
): number | null {
  const key = resolveSenderColorKey(input);
  if (!key) return null;
  return hashSenderColorIndex(key, paletteSize);
}
