/**
 * 合并转发（40900）官方发送者脱敏判定与离线纯清洗模块（单源实现）。
 *
 * 覆盖规则：
 * - 官方占位发送者：`1094950020` / `u_B-xbHgFtPzMTjvfvZNVuqw`
 * - 官方占位来源对端：群聊 `284840486`、私聊 `u_B-xbHgFtPzMTjvfvZNVuqw` / `1094950020`
 * - 官方占位头像：权威判据为 `encryptedUin === 'PScGc+Mu/Qsz7inQduNGlGz/wMxXIwG+fI6VSqk5Bkw='`
 *   （不单凭 `s=40` 判占位，严禁从 `avatarUrl` 的 `dst_uin=` 反解真实发送者身份）
 * - Rule 1（官方占位发送者或占位头像）：递归剥离全部层级中的 `senderUid` / `senderUin`
 * - Rule 2（同级兄弟数组聚类剥离）：
 *   - 2a：同共享身份下存在多个不同的非占位 `encryptedUin`
 *   - 2b：同共享身份下存在占位头像，且配多真名或全员「QQ用户」
 *   - 2c：同共享身份下无头像且存在多个真名，且无有效 UID 或等于 `selfUin` / `selfUid`
 *   严格限定在同级兄弟数组内聚类，绝不跨 `subMsgs` 压平并查集误伤嵌套引用快照，
 *   同时保留「同好友单非占位头像多历史昵称不剥离」语义。
 */

export const PLACEHOLDER_FORWARD_SENDER_UIN = '1094950020';
export const PLACEHOLDER_FORWARD_SENDER_UID = 'u_B-xbHgFtPzMTjvfvZNVuqw';
export const PLACEHOLDER_FORWARD_GROUP_PEER = '284840486';
export const PLACEHOLDER_FORWARD_AVATAR_ENCRYPTED_UIN =
  'PScGc+Mu/Qsz7inQduNGlGz/wMxXIwG+fI6VSqk5Bkw=';
export const PLACEHOLDER_FORWARD_NICK = 'QQ用户';

/**
 * 合并转发子消息发送者脱敏等级：
 * - `'identity'`：发送者 QQ / UID 已被剥离，但仍保留真名或非占位加密头像（可区分发言人）；
 * - `'full'`：发送者 QQ / UID 已被剥离，且无真实昵称（空或「QQ用户」）且无非占位加密头像（不可区分发言人）。
 */
export type ForwardSenderSanitization = 'identity' | 'full';

export interface ForwardDisplayNameInput {
  sendNick?: string | null;
  sendMemberName?: string | null;
}

export interface SanitizableForwardRecord {
  senderUid?: string;
  senderUin?: string | number | bigint;
  sendNick?: string;
  sendMemberName?: string;
  senderInfo?: {
    avatar?: {
      encryptedUin?: string;
      avatarUrl?: string;
    };
  };
  senderSanitization?: ForwardSenderSanitization;
  senderAvatarKey?: string;
  subMsgs?: readonly unknown[];
}

export interface SanitizeForwardOptions {
  selfUin?: string | number | bigint | null;
  selfUid?: string | null;
}

function normalizeText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizePositiveUin(value: string | number | bigint | null | undefined): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number' && !Number.isFinite(value)) return '';
  const text = String(value).trim();
  return /^[1-9]\d*$/.test(text) ? text : '';
}

function normalizeValidUid(value: string | null | undefined): string {
  const text = normalizeText(value);
  return text && /^u_[A-Za-z0-9_-]+$/.test(text) ? text : '';
}

/** 是否命中官方合并转发占位发送者（`1094950020` / `u_B-xbHgFtPzMTjvfvZNVuqw`）。 */
export function isPlaceholderForwardSender(
  uid?: string | null,
  uin?: string | number | bigint | null,
): boolean {
  const cleanUid = normalizeText(uid);
  if (cleanUid === PLACEHOLDER_FORWARD_SENDER_UID || cleanUid === PLACEHOLDER_FORWARD_SENDER_UIN) {
    return true;
  }
  return normalizePositiveUin(uin) === PLACEHOLDER_FORWARD_SENDER_UIN;
}

/** 是否命中官方合并转发占位对端（群 `284840486`、私聊 `u_B-xbHg...` / `1094950020`）。 */
export function isPlaceholderForwardPeer(
  peerUid?: string | null,
  targetUin?: string | number | bigint | null,
): boolean {
  const cleanPeer = normalizeText(peerUid);
  if (
    cleanPeer === PLACEHOLDER_FORWARD_GROUP_PEER ||
    cleanPeer === PLACEHOLDER_FORWARD_SENDER_UID ||
    cleanPeer === PLACEHOLDER_FORWARD_SENDER_UIN
  ) {
    return true;
  }
  const cleanTarget = normalizePositiveUin(targetUin);
  return (
    cleanTarget === PLACEHOLDER_FORWARD_GROUP_PEER || cleanTarget === PLACEHOLDER_FORWARD_SENDER_UIN
  );
}

/**
 * 是否为官方合并转发占位头像。
 * 以 `encryptedUin === PLACEHOLDER_FORWARD_AVATAR_ENCRYPTED_UIN` 为唯一权威判据，
 * 不凭 `avatarUrl` 的 `s=40` 误伤真人默认头像，也绝不解析 `dst_uin=`。
 */
export function isPlaceholderForwardAvatar(
  encryptedUin?: string | null,
  _avatarUrl?: string | null,
): boolean {
  return normalizeText(encryptedUin) === PLACEHOLDER_FORWARD_AVATAR_ENCRYPTED_UIN;
}

/** 提取可用于区分发言人的非占位加密头像键；占位头像或空值返回 `undefined`。 */
export function extractUsableForwardAvatarKey(encryptedUin?: string | null): string | undefined {
  const key = normalizeText(encryptedUin);
  if (!key || isPlaceholderForwardAvatar(key)) return undefined;
  return key;
}

/**
 * 检测 `avatarUrl` 是否带有第三方机器人合成转发常用的 `dst_uin=` 头像参数。
 * 仅供 Q4 来源识别跳过无意义本地回查使用，严禁据此反解真实发送者身份。
 */
export function hasSyntheticDstUinAvatar(avatarUrl?: string | null): boolean {
  const url = normalizeText(avatarUrl);
  if (!url) return false;
  return /(?:^|\/\/)[^/?#]*qlogo\.cn\//i.test(url) && /[?&]dst_uin=[1-9]\d*(?:&|$)/i.test(url);
}

/**
 * 读取合并转发单条记录的有效展示名：`sendNick?.trim() || sendMemberName?.trim() || ''`。
 * 若候选值本身就是官方占位号字符串，不回退为展示名。
 */
export function recordDisplayName(row: ForwardDisplayNameInput): string {
  const nick = normalizeText(row.sendNick);
  if (nick && !isPlaceholderForwardSender(nick, nick)) return nick;
  const memberName = normalizeText(row.sendMemberName);
  if (memberName && !isPlaceholderForwardSender(memberName, memberName)) return memberName;
  return '';
}

function classifySanitization(
  displayName: string,
  usableAvatarKey: string | undefined,
): ForwardSenderSanitization {
  const hasRealName = Boolean(displayName && displayName !== PLACEHOLDER_FORWARD_NICK);
  return !hasRealName && !usableAvatarKey ? 'full' : 'identity';
}

function sanitizeSiblingLevel<T extends SanitizableForwardRecord>(
  records: readonly T[],
  selfUin: string,
  selfUid: string,
  depth: number,
): T[] {
  if (depth > 32 || !Array.isArray(records) || records.length === 0) {
    return [];
  }

  interface Meta {
    rawUid: string;
    validUid: string;
    uin: string;
    encryptedUin: string;
    usableAvatarKey: string | undefined;
    hasPlaceholderAvatar: boolean;
    displayName: string;
    isRealName: boolean;
    strip: boolean;
  }

  const metas: Meta[] = records.map((row) => {
    const rawUid = normalizeText(row.senderUid);
    const validUid = normalizeValidUid(row.senderUid);
    const uin = normalizePositiveUin(row.senderUin);
    const encryptedUin = normalizeText(row.senderInfo?.avatar?.encryptedUin);
    const avatarUrl = normalizeText(row.senderInfo?.avatar?.avatarUrl);
    const usableAvatarKey =
      extractUsableForwardAvatarKey(encryptedUin) ??
      extractUsableForwardAvatarKey(row.senderAvatarKey);
    const hasPlaceholderAvatar = isPlaceholderForwardAvatar(encryptedUin, avatarUrl);
    const displayName = recordDisplayName(row);
    const isRealName = Boolean(displayName && displayName !== PLACEHOLDER_FORWARD_NICK);
    // Rule 1：已知官方占位发送者、官方占位头像，或上游已标记脱敏的记录。
    const hitRule1 =
      Boolean(row.senderSanitization) ||
      isPlaceholderForwardSender(rawUid, uin) ||
      hasPlaceholderAvatar;
    return {
      rawUid,
      validUid,
      uin,
      encryptedUin,
      usableAvatarKey,
      hasPlaceholderAvatar,
      displayName,
      isRealName,
      strip: hitRule1,
    };
  });

  // Rule 2：严格限定在当前同级兄弟数组内做并查集聚类，绝不跨 subMsgs 压平。
  const parent = records.map((_, index) => index);
  const find = (index: number): number => {
    while (parent[index] !== index) {
      parent[index] = parent[parent[index]!]!;
      index = parent[index]!;
    }
    return index;
  };
  const union = (a: number, b: number) => {
    const rootA = find(a);
    const rootB = find(b);
    if (rootA !== rootB) parent[rootB] = rootA;
  };

  const firstByUid = new Map<string, number>();
  const firstByUin = new Map<string, number>();
  for (let index = 0; index < metas.length; index++) {
    const meta = metas[index]!;
    if (meta.validUid) {
      const first = firstByUid.get(meta.validUid);
      if (first === undefined) firstByUid.set(meta.validUid, index);
      else union(first, index);
    }
    if (meta.uin) {
      const first = firstByUin.get(meta.uin);
      if (first === undefined) firstByUin.set(meta.uin, index);
      else union(first, index);
    }
  }

  const clusters = new Map<number, number[]>();
  for (let index = 0; index < metas.length; index++) {
    const meta = metas[index]!;
    if (!meta.validUid && !meta.uin) continue;
    const root = find(index);
    const group = clusters.get(root);
    if (group) group.push(index);
    else clusters.set(root, [index]);
  }

  for (const indices of clusters.values()) {
    if (indices.length < 2) continue;
    const usableAvatars = new Set<string>();
    const distinctRealNames = new Set<string>();
    let hasAnyPlaceholderAvatar = false;
    let hasAnyAvatar = false;
    let allPlaceholderNick = true;
    let hasAnyValidUid = false;
    let matchesSelf = false;

    for (const index of indices) {
      const meta = metas[index]!;
      if (meta.usableAvatarKey) {
        usableAvatars.add(meta.usableAvatarKey);
        hasAnyAvatar = true;
      }
      if (meta.hasPlaceholderAvatar) {
        hasAnyPlaceholderAvatar = true;
        hasAnyAvatar = true;
      }
      if (meta.isRealName) {
        distinctRealNames.add(meta.displayName);
      }
      if (meta.displayName !== PLACEHOLDER_FORWARD_NICK) {
        allPlaceholderNick = false;
      }
      if (meta.validUid) {
        hasAnyValidUid = true;
      }
      if ((selfUin && meta.uin === selfUin) || (selfUid && meta.validUid === selfUid)) {
        matchesSelf = true;
      }
    }

    const hitRule2a = usableAvatars.size > 1;
    const hitRule2b = hasAnyPlaceholderAvatar && (distinctRealNames.size > 1 || allPlaceholderNick);
    const hitRule2c =
      !hasAnyAvatar && distinctRealNames.size > 1 && (!hasAnyValidUid || matchesSelf);

    if (hitRule2a || hitRule2b || hitRule2c) {
      for (const index of indices) {
        metas[index]!.strip = true;
      }
    }
  }

  return records.map((row, index) => {
    const meta = metas[index]!;
    const next: SanitizableForwardRecord = { ...row };
    if (Array.isArray(row.subMsgs)) {
      next.subMsgs = sanitizeSiblingLevel(
        row.subMsgs as readonly SanitizableForwardRecord[],
        selfUin,
        selfUid,
        depth + 1,
      );
    }
    if (meta.usableAvatarKey) {
      next.senderAvatarKey = meta.usableAvatarKey;
    } else {
      delete next.senderAvatarKey;
    }
    if (meta.strip) {
      delete next.senderUid;
      delete next.senderUin;
      next.senderSanitization = classifySanitization(meta.displayName, meta.usableAvatarKey);
    } else {
      delete next.senderSanitization;
    }
    return next as T;
  });
}

/**
 * 纯函数清洗合并转发记录树：剥离官方占位与不可信聚类身份，标注
 * `senderSanitization` 与非占位 `senderAvatarKey`。不修改入参对象。
 */
export function sanitizeForwardRecords<T extends SanitizableForwardRecord>(
  records: readonly T[],
  opts?: SanitizeForwardOptions,
): T[] {
  if (!Array.isArray(records) || records.length === 0) return [];
  const selfUin = normalizePositiveUin(opts?.selfUin);
  const selfUid = normalizeValidUid(opts?.selfUid);
  return sanitizeSiblingLevel(records, selfUin, selfUid, 0);
}
