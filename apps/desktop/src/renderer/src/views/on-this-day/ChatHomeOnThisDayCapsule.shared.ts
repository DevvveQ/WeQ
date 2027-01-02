import type { ComponentType } from 'react';
import {
  Bookmark,
  Cake,
  CalendarHeart,
  Clock,
  FileText,
  Footprints,
  Hash,
  Image,
  Laptop,
  Mail,
  Megaphone,
  MessageCircle,
  PenLine,
  Smile,
  Star,
  User,
} from 'lucide-react';
import type { OnThisDayPhoto } from '@weq/service/on-this-day';
import { QzoneIcon } from '../../lib/featureIcons';
import type { OnThisDayAnchorConvKind, OnThisDayNavigationAnchor } from './navigationAnchor';

type CapsuleIcon = ComponentType<{
  size?: number;
  strokeWidth?: number;
  className?: string;
  'aria-hidden'?: boolean;
}>;

interface CapsuleSourceMeta {
  label: string;
  icon: CapsuleIcon;
  tone?: 'accent' | 'neutral';
  /** 是否允许在无缩略图时回退到联系人/群头像。 */
  preferAvatar?: boolean;
}

const SOURCE_META: Record<string, CapsuleSourceMeta> = {
  friend_birthday: { label: '好友生日', icon: Cake, tone: 'accent', preferAvatar: true },
  collection: { label: '收藏', icon: Bookmark },
  group_essence: { label: '群精华', icon: Star, preferAvatar: true },
  group_bulletin: { label: '群公告', icon: Megaphone, preferAvatar: true },
  qzone_memory: { label: '空间', icon: QzoneIcon },
  signature_history: { label: '签名', icon: PenLine },
  avatar_history: { label: '旧头像', icon: User },
  group_anniversary: { label: '周年', icon: CalendarHeart, tone: 'accent', preferAvatar: true },
  friend_anniversary: { label: '周年', icon: CalendarHeart, tone: 'accent', preferAvatar: true },
  chat_photo: { label: '聊过', icon: Image, preferAvatar: true },
  chat_highlight: { label: '聊过', icon: MessageCircle, preferAvatar: true },
  dataline: { label: '设备传输', icon: Laptop },
  file_assistant: { label: '文件', icon: FileText },
  guild_dm: { label: '频道', icon: Hash },
  sports_steps: { label: '步数', icon: Footprints },
  meme_first_seen: { label: '表情', icon: Smile },
  contact_change: { label: '足迹', icon: Clock, preferAvatar: true },
  mail: { label: '邮件', icon: Mail },
};

const FALLBACK_SOURCE_META: CapsuleSourceMeta = {
  label: '回忆',
  icon: CalendarHeart,
};

/**
 * 兼容新版 `OnThisDayCapsuleItem` 与旧版单条 `OnThisDaySummary` 的候选结构。
 * 不直接强绑定未合并的新后端字段，保证前后端并行开发及旧测试 mock 均无缝通过。
 */
export interface OnThisDayCapsuleCandidate {
  id: string;
  source: string;
  year: number;
  month: number;
  day: number;
  dateKey?: string;
  yearsAgo?: number;
  eraLabel: string;
  anchorId: string;
  convKind?: OnThisDayAnchorConvKind;
  conv?: string;
  convUin?: string;
  convName?: string;
  convAvatarUrl?: string | null;
  msgId?: string;
  msgSeq?: string;
  title?: string;
  excerpt: string;
  badge?: string;
  thumbnailPhoto?: OnThisDayPhoto;
  thumbnailUrl?: string | null;
  sendTime?: number;
  timeText?: string;
  score?: number;
}

export interface OnThisDayCapsuleSummaryPayload {
  hasData: boolean;
  month: number;
  day: number;
  todayDateKey?: string;
  yearCount: number;
  featuredYear: number;
  yearsAgo: number;
  eraLabel: string;
  totalMessages?: number;
  convKind?: OnThisDayAnchorConvKind;
  conv?: string;
  convName?: string;
  convUin?: string;
  convAvatarUrl?: string | null;
  excerpt?: string;
  thumbnailPhoto?: OnThisDayPhoto;
  candidates?: ReadonlyArray<OnThisDayCapsuleCandidate>;
  featuredAnchor?: OnThisDayCapsuleCandidate;
}

/**
 * 读取「设置 → 外观 → 主页 → 那年今日」入口开关（默认开启，兼容未含该字段的旧偏好）。
 */
export function isOnThisDayHomeEnabled(home: unknown): boolean {
  if (!home || typeof home !== 'object') return true;
  const flag = (home as { showOnThisDay?: unknown }).showOnThisDay;
  return typeof flag === 'boolean' ? flag : true;
}

function isBlockedCapsuleSource(source: unknown): boolean {
  return typeof source === 'string' && source.trim().toLowerCase() === 'anti_recall';
}

function normalizeConvKind(kind: unknown): OnThisDayAnchorConvKind | undefined {
  if (kind === 'c2c' || kind === 'group' || kind === 'dataline' || kind === 'guild') {
    return kind;
  }
  return undefined;
}

/**
 * 严格校验缩略图是否归属当前候选条目，杜绝跨会话图配错文。
 */
export function isPhotoStrictlyMatched(
  candidate: Pick<OnThisDayCapsuleCandidate, 'source' | 'convKind' | 'conv' | 'msgId'>,
  photo: OnThisDayPhoto | undefined,
): photo is OnThisDayPhoto {
  if (!photo) return false;
  if (candidate.conv && photo.conv && candidate.conv !== photo.conv) return false;
  if (
    (candidate.convKind === 'c2c' || candidate.convKind === 'group') &&
    photo.kind &&
    candidate.convKind !== photo.kind
  ) {
    return false;
  }
  if (
    candidate.source === 'chat_photo' &&
    candidate.msgId &&
    photo.msgId &&
    candidate.msgId !== photo.msgId
  ) {
    return false;
  }
  return true;
}

function sanitizeCandidate(raw: OnThisDayCapsuleCandidate): OnThisDayCapsuleCandidate | null {
  if (isBlockedCapsuleSource(raw.source)) return null;
  const excerpt = raw.excerpt?.trim() || '';
  const title = raw.title?.trim() || '';
  if (!excerpt && !title) return null;
  const convKind = normalizeConvKind(raw.convKind);
  const matchedPhoto = isPhotoStrictlyMatched(
    { source: raw.source, convKind, conv: raw.conv, msgId: raw.msgId },
    raw.thumbnailPhoto,
  )
    ? raw.thumbnailPhoto
    : undefined;
  return {
    ...raw,
    convKind,
    title: title || undefined,
    excerpt: excerpt || title,
    thumbnailPhoto: matchedPhoto,
  };
}

/**
 * 将新旧 `summary` 载荷统一归一化为安全可展示的候选列表：
 * - 强制过滤 `anti_recall`（前端二次防线）；
 * - 过滤跨会话失配缩略图；
 * - 兼容仅含顶层单条字段的旧版 mock / 历史接口。
 */
export function normalizeCapsuleCandidates(
  summary: OnThisDayCapsuleSummaryPayload | null | undefined,
): OnThisDayCapsuleCandidate[] {
  if (!summary?.hasData) return [];

  if (Array.isArray(summary.candidates) && summary.candidates.length > 0) {
    const seen = new Set<string>();
    const list: OnThisDayCapsuleCandidate[] = [];
    for (const raw of summary.candidates) {
      const item = sanitizeCandidate(raw);
      if (!item) continue;
      const key = item.id || `${item.year}:${item.source}:${item.anchorId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      list.push(item);
    }
    return list;
  }

  if (summary.featuredAnchor) {
    const featured = sanitizeCandidate(summary.featuredAnchor);
    return featured ? [featured] : [];
  }

  const excerpt = summary.excerpt?.trim() || '';
  const convName = summary.convName?.trim() || '';
  if (!excerpt && !convName) return [];

  const convKind = normalizeConvKind(summary.convKind) ?? 'c2c';
  const conv = summary.conv ?? '';
  const matchedPhoto = isPhotoStrictlyMatched(
    { source: 'chat_highlight', convKind, conv },
    summary.thumbnailPhoto,
  )
    ? summary.thumbnailPhoto
    : undefined;

  return [
    {
      id: `legacy:${summary.featuredYear}:${summary.month}-${summary.day}:${conv || convName}`,
      source: matchedPhoto ? 'chat_photo' : 'chat_highlight',
      year: summary.featuredYear,
      month: summary.month,
      day: summary.day,
      yearsAgo: summary.yearsAgo,
      eraLabel: summary.eraLabel,
      anchorId: matchedPhoto ? `photo:${matchedPhoto.id}` : `conv:${convKind}:${conv}`,
      convKind,
      conv: conv || undefined,
      convUin: summary.convUin || undefined,
      convName: convName || undefined,
      convAvatarUrl: summary.convAvatarUrl ?? null,
      msgId: matchedPhoto?.msgId,
      msgSeq: matchedPhoto?.msgSeq,
      title: convName || undefined,
      excerpt: excerpt || convName,
      thumbnailPhoto: matchedPhoto,
    },
  ];
}

export function resolveCapsuleSourceMeta(
  candidate: Pick<OnThisDayCapsuleCandidate, 'source' | 'badge'>,
): {
  label: string;
  icon: CapsuleIcon;
  tone: 'accent' | 'neutral';
  preferAvatar: boolean;
} {
  const meta = SOURCE_META[candidate.source] ?? FALLBACK_SOURCE_META;
  const customBadge = candidate.badge?.trim();
  const label = customBadge && customBadge.length <= 8 ? customBadge : meta.label;
  return {
    label,
    icon: meta.icon,
    tone: meta.tone ?? 'neutral',
    preferAvatar: Boolean(meta.preferAvatar),
  };
}

export function buildCapsuleNavigationAnchor(
  candidate: OnThisDayCapsuleCandidate,
  summary: Pick<OnThisDayCapsuleSummaryPayload, 'featuredYear' | 'month' | 'day'>,
): OnThisDayNavigationAnchor {
  return {
    year: candidate.year || summary.featuredYear,
    month: candidate.month || summary.month,
    day: candidate.day || summary.day,
    source: candidate.source,
    anchorId: candidate.anchorId || candidate.id,
    convKind: candidate.convKind,
    conv: candidate.conv || undefined,
    msgId: candidate.msgId || undefined,
    msgSeq: candidate.msgSeq || undefined,
    collapseCalendar: true,
  };
}
