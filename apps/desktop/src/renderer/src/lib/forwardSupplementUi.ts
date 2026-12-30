import type { QueryClient } from '@tanstack/react-query';
import {
  PLACEHOLDER_FORWARD_NICK,
  extractUsableForwardAvatarKey,
  isPlaceholderForwardAvatar,
  isPlaceholderForwardSender,
} from '@weq/codec';
import type {
  ForwardMissingLocalNode,
  ForwardSourceConvKind,
  ForwardSupplementMeta,
} from '@weq/service';

export const FORWARD_SUPPLEMENT_CHANGED_EVENT = 'weq:forward-supplement-changed';

export interface ForwardSupplementChangedDetail {
  kind?: 'group' | 'c2c';
  convId?: string;
  sourceForwardMsgId?: string;
}

export function notifyForwardSupplementChanged(detail: ForwardSupplementChangedDetail = {}): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(FORWARD_SUPPLEMENT_CHANGED_EVENT, { detail }));
}

export interface ForwardSupplementApplyItemPayload {
  msgSeq?: string;
  clientSeq?: string;
  sendTime: number;
  sanitizationLevel: ForwardMissingLocalNode['sanitizationLevel'];
  senderUid?: string;
  senderUin?: string;
  sendNick?: string;
  sendMemberName?: string;
  msgType?: number;
  record: {
    elements: unknown[];
    avatarEncryptedUin?: string;
    avatarUrl?: string;
  };
}

/** 将 `omittedSummary.missingLocalNodes` 转换为 `forwardSupplement.applySupplements` 入参条目。 */
export function buildForwardSupplementItems(
  nodes: readonly ForwardMissingLocalNode[],
): ForwardSupplementApplyItemPayload[] {
  return nodes.map((node) => ({
    ...(node.msgSeq && node.msgSeq !== '0' ? { msgSeq: node.msgSeq } : {}),
    ...(node.clientSeq && node.clientSeq !== '0' ? { clientSeq: node.clientSeq } : {}),
    sendTime: node.sendTime,
    sanitizationLevel: node.sanitizationLevel,
    ...(node.senderUid ? { senderUid: node.senderUid } : {}),
    ...(node.senderUin ? { senderUin: node.senderUin } : {}),
    ...(node.sendNick ? { sendNick: node.sendNick } : {}),
    ...(node.sendMemberName ? { sendMemberName: node.sendMemberName } : {}),
    msgType: node.msgType,
    record: {
      elements: node.elements,
      ...(node.avatarEncryptedUin ? { avatarEncryptedUin: node.avatarEncryptedUin } : {}),
      ...(node.avatarUrl ? { avatarUrl: node.avatarUrl } : {}),
    },
  }));
}

export function summarizeSupplementCandidates(nodes: readonly ForwardMissingLocalNode[]): {
  total: number;
  sanitizedCount: number;
  fullSanitizedCount: number;
} {
  let sanitizedCount = 0;
  let fullSanitizedCount = 0;
  for (const node of nodes) {
    if (node.sanitizationLevel !== 'none') sanitizedCount++;
    if (node.sanitizationLevel === 'full') fullSanitizedCount++;
  }
  return { total: nodes.length, sanitizedCount, fullSanitizedCount };
}

export function invalidateForwardSupplementQueries(
  queryClient: QueryClient | null | undefined,
): void {
  if (!queryClient) return;
  const targets = [
    ['account', 'listLatest'],
    ['account', 'listBefore'],
    ['account', 'listAfter'],
    ['forwardSupplement', 'list'],
    ['forwardSource', 'omittedSummary'],
    ['forwardSource', 'compareLocal'],
  ];
  for (const key of targets) {
    void queryClient.invalidateQueries({ queryKey: [key] });
  }
}

export function dispatchForwardSupplementChanged(detail: {
  kind: ForwardSourceConvKind;
  convId: string;
  sourceForwardMsgId: string;
}): void {
  notifyForwardSupplementChanged(detail);
}

export interface ForwardSupplementMessageLike {
  forwardSupplement?: ForwardSupplementMeta;
  senderName?: string;
  senderUid?: string;
  senderUin?: string;
  sender?: {
    uid?: string;
    uin?: string;
    identityLabel?: string;
    identityValue?: string;
  };
}

export function isForwardSupplementMessage(
  message: Pick<ForwardSupplementMessageLike, 'forwardSupplement'> | null | undefined,
): boolean {
  return Boolean(message?.forwardSupplement);
}

function normalizedUid(value?: string | null): string {
  const trimmed = value?.trim() ?? '';
  return trimmed && trimmed !== '0' ? trimmed : '';
}

function normalizedUin(value?: string | null): string {
  const trimmed = value?.trim() ?? '';
  return trimmed && trimmed !== '0' ? trimmed : '';
}

/**
 * 判断补全消息的发送者是否需要脱敏/名片防护：
 * - `sanitizationLevel !== 'none'`（原转发已脱敏）；
 * - 或 `senderUid`/`senderUin` 命中官方占位身份（`1094950020` / `u_B-xbHg...`）；
 * - 或缺少任何真实非空 `senderUid`/`senderUin`。
 */
export function isForwardSupplementSenderProtected(
  message: ForwardSupplementMessageLike | null | undefined,
): boolean {
  const meta = message?.forwardSupplement;
  if (!meta) return false;
  if (meta.sanitizationLevel !== 'none') return true;
  const uid = normalizedUid(message?.senderUid ?? message?.sender?.uid);
  const uin = normalizedUin(
    message?.senderUin ??
      message?.sender?.uin ??
      (message?.sender?.identityLabel === 'QQ' ||
      (message?.sender?.identityValue && /^\d+$/.test(message.sender.identityValue))
        ? message?.sender?.identityValue
        : ''),
  );
  if (isPlaceholderForwardSender(uid, uin)) return true;
  return !uid && !uin;
}

/** 补全消息的优先展示名：优先 `msg.senderName`，其次 `forwardSupplement` 快照称呼。 */
export function forwardSupplementSenderDisplayName(
  message:
    | Pick<ForwardSupplementMessageLike, 'forwardSupplement' | 'senderName'>
    | null
    | undefined,
): string {
  const meta = message?.forwardSupplement;
  if (!meta) return '';
  return (
    message?.senderName?.trim() ||
    meta.senderName?.trim() ||
    meta.sendNick?.trim() ||
    meta.sendMemberName?.trim() ||
    ''
  );
}

/** 脱敏补全消息的稳定合成发送者 ID（绝不碰撞真实用户或 `self`，且二级全脱敏逐条独立）。 */
export function forwardSupplementProtectedSenderId(
  meta: ForwardSupplementMeta,
  displayName: string,
): string {
  if (meta.sanitizationLevel === 'full') {
    return `supplement:full:${meta.supplementKey}`;
  }
  const avatarKey = extractUsableForwardAvatarKey(meta.avatarEncryptedUin);
  if (avatarKey) {
    return `supplement:avatar:${avatarKey}`;
  }
  const cleanName = displayName.trim();
  if (cleanName && cleanName !== PLACEHOLDER_FORWARD_NICK) {
    return `supplement:name:${cleanName}`;
  }
  return `supplement:record:${meta.supplementKey}`;
}

/** 脱敏补全消息头像 URL：命中官方占位头像时留空改用本地字母头像，不触发占位图下载。 */
export function forwardSupplementProtectedAvatarUrl(meta: ForwardSupplementMeta): string | null {
  if (isPlaceholderForwardAvatar(meta.avatarEncryptedUin, meta.avatarUrl)) return null;
  const url = meta.avatarUrl?.trim();
  return url || null;
}

export function forwardSupplementStatusLabel(): string {
  return '来自合并转发补全';
}

export function forwardSupplementStatusTitle(meta: ForwardSupplementMeta): string {
  const note = meta.sanitizationNote?.trim();
  if (meta.sanitizationLevel === 'full') {
    const base =
      '来自合并转发的本地只读补全（不写入 QQ 原库）。发送者信息已按原转发脱敏，无法区分具体发言人。';
    return note ? `${base} ${note}` : base;
  }
  if (meta.sanitizationLevel === 'identity') {
    const base =
      '来自合并转发的本地只读补全（不写入 QQ 原库）。发送者账号信息已按原转发脱敏，仅保留原转发中的称呼与头像。';
    return note ? `${base} ${note}` : base;
  }
  return '来自合并转发的本地只读补全，仅保存在 WeQ 独立补全层，不修改 QQ 原库。';
}

export function forwardSupplementRemoveParams(
  message: Pick<ForwardSupplementMessageLike, 'forwardSupplement'> | null | undefined,
  conversation:
    | {
        type: 'group';
        id: string;
        group?: { identityValue?: string };
      }
    | {
        type: 'direct';
        id: string;
        otherUser?: { id?: string };
      }
    | {
        type: string;
        id: string;
      }
    | null
    | undefined,
): {
  mode: 'single';
  kind: 'group' | 'c2c';
  convId: string;
  supplementKey: string;
} | null {
  const supplementKey = message?.forwardSupplement?.supplementKey?.trim();
  if (!supplementKey || !conversation) return null;
  if (conversation.type === 'group') {
    const convId =
      ('group' in conversation ? conversation.group?.identityValue : undefined)?.trim() ||
      conversation.id.trim();
    return convId ? { mode: 'single', kind: 'group', convId, supplementKey } : null;
  }
  if (conversation.type === 'direct') {
    const convId =
      ('otherUser' in conversation ? conversation.otherUser?.id : undefined)?.trim() ||
      conversation.id.trim();
    return convId ? { mode: 'single', kind: 'c2c', convId, supplementKey } : null;
  }
  return null;
}
