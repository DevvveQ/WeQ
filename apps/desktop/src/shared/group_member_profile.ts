import { formatUnixTime } from '@weq/time';

import { GROUP_HONOR_NAMES } from '@weq/codec/group-honor';
export { GROUP_HONOR_NAMES };

/** 永久专属头衔在 QQNT 数据库与 `0xFE7_3` 中的哨兵值（`0xFFFFFFFF`）。 */
export const SPECIAL_TITLE_PERMANENT_EXPIRE_TIME = 4294967295;

/** 有效有限时间戳下界（2000-01-01 00:00:00 UTC），排除 `0`、小整数哨兵与损坏值。 */
const MIN_FINITE_TITLE_EXPIRE_SECONDS = 946684800;

const INTEGER_FORMATTER = new Intl.NumberFormat('zh-CN');

export interface GroupHonorItem {
  id: number;
  name: string;
  known: boolean;
}

/**
 * 将 `group_member3.64004` 解出的荣誉 ID 列表归一为去重后的可展示项。
 * 已知官方枚举直接输出中文称号，未收录正整数保留客观占位，避免静默丢弃或误映射。
 */
export function resolveGroupHonors(honorIds?: readonly number[] | null): GroupHonorItem[] {
  if (!Array.isArray(honorIds) || honorIds.length === 0) return [];
  const seen = new Set<number>();
  const items: GroupHonorItem[] = [];
  for (const id of honorIds) {
    if (!Number.isSafeInteger(id) || id <= 0 || seen.has(id)) continue;
    seen.add(id);
    const knownName = Object.hasOwn(GROUP_HONOR_NAMES, id) ? GROUP_HONOR_NAMES[id] : undefined;
    items.push({
      id,
      name: knownName ?? `群荣誉 #${id}`,
      known: Boolean(knownName),
    });
  }
  return items;
}

/** 仅返回已知官方枚举荣誉项，适合紧凑成员列表展示。 */
export function resolveKnownGroupHonors(honorIds?: readonly number[] | null): GroupHonorItem[] {
  return resolveGroupHonors(honorIds).filter((item) => item.known);
}

/**
 * 校验专属头衔到期时间戳：
 * - `0`、`4294967295`（永久）、缺失、非安全整数、或无专属头衔时均返回 `null`；
 * - 仅在真实有限 Unix 秒时间戳（>= 2000-01-01 且 < 4294967295）时返回该秒数。
 */
export function resolveFiniteSpecialTitleExpireTime(
  expireTime?: number | null,
  customTitle?: string | null,
): number | null {
  if (!customTitle?.trim()) return null;
  if (typeof expireTime !== 'number' || !Number.isSafeInteger(expireTime)) return null;
  if (
    expireTime <= 0 ||
    expireTime === SPECIAL_TITLE_PERMANENT_EXPIRE_TIME ||
    expireTime < MIN_FINITE_TITLE_EXPIRE_SECONDS ||
    expireTime >= SPECIAL_TITLE_PERMANENT_EXPIRE_TIME
  ) {
    return null;
  }
  return expireTime;
}

export interface SpecialTitleExpireHint {
  expireAt: number;
  expired: boolean;
  text: string;
}

/** 生成专属头衔有限期限的轻提示文案；永久或缺失头衔返回 `null`。 */
export function formatSpecialTitleExpireHint(
  expireTime?: number | null,
  customTitle?: string | null,
  nowMs = Date.now(),
): SpecialTitleExpireHint | null {
  const finite = resolveFiniteSpecialTitleExpireTime(expireTime, customTitle);
  if (finite === null) return null;
  const formatted = formatUnixTime(finite, 'minute');
  const expired = finite * 1000 < nowMs;
  return {
    expireAt: finite,
    expired,
    text: expired ? `已过期（${formatted}）` : `有效至 ${formatted}`,
  };
}

const UID_LIKE_RE = /^u_[A-Za-z0-9_-]+$/;

/**
 * 清洗 `group_member3.64029`（`autoRemark`）候选值：
 * 剔除空白、UID 占位及与给定已知名称等价（NFKC）的回落快照。
 */
function sanitizeAutoRemarkCandidate(
  autoRemark: string | null | undefined,
  excluded: ReadonlyArray<string | null | undefined>,
): string | null {
  const candidate = autoRemark?.trim();
  if (!candidate) return null;
  const normalized = candidate.normalize('NFKC');
  if (!normalized || UID_LIKE_RE.test(normalized)) return null;
  for (const raw of excluded) {
    const trimmed = raw?.trim();
    if (trimmed && trimmed.normalize('NFKC') === normalized) return null;
  }
  return candidate;
}

export interface FriendRemarkResolution {
  remark: string | null;
  source: 'friend' | 'autoRemark' | 'none';
  /** `true` 表示 `autoRemark` 非空但经核验属于昵称快照回落（或非好友快照），已抑制展示。 */
  autoRemarkFallbackToNick: boolean;
}

/**
 * 核实并解析真实好友备注，避免把 `group_member3.64029`（`autoRemark`）回落的昵称快照当作备注展示：
 * 1. 优先采用本地/云端好友资料中的显式 `friendRemark`；
 * 2. 若仅存在 `autoRemark`：
 *    - 若等于已知 QQ 昵称（`nick` / `profileNick`），判定为昵称快照回落并抑制；
 *    - 若明确为非好友（`isFriend === false`），`autoRemark` 仅为历史昵称快照，抑制；
 *    - 若好友关系未知，或缺少可比对的昵称，保守抑制；
 *    - 仅在已确认与已知昵称不同（且已确认好友关系）时作为备注回退。
 */
export function resolveDistinctFriendRemark(input: {
  friendRemark?: string | null;
  autoRemark?: string | null;
  nick?: string | null;
  profileNick?: string | null;
  isFriend?: boolean;
}): FriendRemarkResolution {
  const explicit = input.friendRemark?.trim();
  if (explicit) {
    return { remark: explicit, source: 'friend', autoRemarkFallbackToNick: false };
  }
  const candidate = input.autoRemark?.trim();
  if (!candidate) {
    return { remark: null, source: 'none', autoRemarkFallbackToNick: false };
  }
  const knownNicks = [input.nick?.trim(), input.profileNick?.trim()].filter((v): v is string =>
    Boolean(v),
  );
  const cleaned =
    input.isFriend === true && knownNicks.length > 0
      ? sanitizeAutoRemarkCandidate(candidate, knownNicks)
      : null;
  if (!cleaned) {
    return { remark: null, source: 'none', autoRemarkFallbackToNick: true };
  }
  return { remark: cleaned, source: 'autoRemark', autoRemarkFallbackToNick: false };
}

export interface MemberRemarkSnapshotInput {
  autoRemark?: string | null;
  nick?: string | null;
  remark?: string | null;
  card?: string | null;
  uin?: string | null;
}

/** 64029 缺少好友备注时会回落到当时昵称。无法确认的值只作快照，不替换展示名。 */
export function memberRemarkSnapshot(member: MemberRemarkSnapshotInput): string {
  const nick = member.nick?.trim();
  if (!nick || member.remark?.trim()) return '';
  return sanitizeAutoRemarkCandidate(member.autoRemark, [nick, member.card, member.uin]) ?? '';
}

export interface CardRemarkDifference {
  card: string | null;
  remark: string | null;
  differs: boolean;
  autoRemarkFallbackToNick: boolean;
}

/** 计算群名片与真实好友备注的差异（已剔除 `autoRemark` 昵称快照回落）。 */
export function resolveCardRemarkDifference(input: {
  card?: string | null;
  friendRemark?: string | null;
  autoRemark?: string | null;
  nick?: string | null;
  profileNick?: string | null;
  isFriend?: boolean;
}): CardRemarkDifference {
  const card = input.card?.trim() || null;
  const resolved = resolveDistinctFriendRemark(input);
  return {
    card,
    remark: resolved.remark,
    differs: Boolean(card && resolved.remark && card !== resolved.remark),
    autoRemarkFallbackToNick: resolved.autoRemarkFallbackToNick,
  };
}

/** 格式化原群魅力等级（QQ 早期跨群等级 `0..11`，与本群内等级区分；缺省或无意义全零返回 `null`）。 */
export function formatGlobalGroupLevel(
  level?: number | null,
  point?: number | null,
): string | null {
  if (typeof level !== 'number' || !Number.isSafeInteger(level) || level < 0) return null;
  const hasPoint = typeof point === 'number' && Number.isSafeInteger(point) && point > 0;
  if (level === 0 && !hasPoint) return null;
  return `Lv.${level}`;
}

/** 格式化原群魅力积分（历史冻结数值；缺省、负值或无意义全零返回 `null`）。 */
export function formatGlobalGroupPoint(
  point?: number | null,
  level?: number | null,
): string | null {
  if (typeof point !== 'number' || !Number.isSafeInteger(point) || point < 0) return null;
  const hasLevel = typeof level === 'number' && Number.isSafeInteger(level) && level > 0;
  if (point === 0 && !hasLevel) return null;
  return INTEGER_FORMATTER.format(point);
}
