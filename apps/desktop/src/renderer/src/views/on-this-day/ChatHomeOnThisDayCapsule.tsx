import { useEffect, useMemo, useState, type ComponentType, type CSSProperties } from 'react';
import {
  Bookmark,
  Cake,
  CalendarHeart,
  ChevronRight,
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
  RefreshCw,
  Smile,
  Star,
  User,
} from 'lucide-react';
import type { OnThisDayPhoto } from '@weq/service/on-this-day';
import { QqAvatar } from '../../components/QqAvatar';
import { DefaultAvatar } from '../../im-template/template/defaultAvatar';
import { QzoneIcon } from '../../lib/featureIcons';
import { trpc } from '../../trpc/client';
import {
  navigateToOnThisDayAnchor,
  type OnThisDayAnchorConvKind,
  type OnThisDayNavigationAnchor,
} from './navigationAnchor';
import { buildPhotoCandidates, resolveOnThisDayAvatarSource } from './types';
import './on-this-day-capsule.css';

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

function CapsuleThumb({ candidate }: { candidate: OnThisDayCapsuleCandidate }) {
  const sourceMeta = resolveCapsuleSourceMeta(candidate);
  const photoCandidates = useMemo(() => {
    const list: string[] = [];
    if (isPhotoStrictlyMatched(candidate, candidate.thumbnailPhoto)) {
      list.push(...buildPhotoCandidates(candidate.thumbnailPhoto, 'thumb'));
    }
    const directUrl = candidate.thumbnailUrl?.trim();
    if (directUrl) {
      list.push(directUrl);
    }
    return [...new Set(list.filter(Boolean))];
  }, [candidate]);

  const [photoIdx, setPhotoIdx] = useState(0);
  const [photoFailed, setPhotoFailed] = useState(false);

  useEffect(() => {
    setPhotoIdx(0);
    setPhotoFailed(false);
  }, [photoCandidates]);

  const photoSrc = !photoFailed ? photoCandidates[photoIdx] : undefined;
  if (photoSrc) {
    return (
      <span className="weq-otd-capsule-media is-photo" aria-hidden>
        <img
          src={photoSrc}
          alt=""
          loading="lazy"
          decoding="async"
          draggable={false}
          onError={() => {
            if (photoIdx + 1 < photoCandidates.length) setPhotoIdx((prev) => prev + 1);
            else setPhotoFailed(true);
          }}
        />
      </span>
    );
  }

  const avatarKind = candidate.convKind === 'group' ? 'group' : 'c2c';
  const hasAvatarIdentity = Boolean(
    sourceMeta.preferAvatar && (candidate.conv || candidate.convUin || candidate.convAvatarUrl),
  );

  if (hasAvatarIdentity) {
    const avatar = resolveOnThisDayAvatarSource(
      avatarKind,
      candidate.conv ?? '',
      candidate.convUin ?? '',
      candidate.convAvatarUrl,
    );
    if (avatar.url || avatar.uin) {
      return (
        <span className="weq-otd-capsule-media is-avatar" aria-hidden>
          <QqAvatar url={avatar.url} uin={avatar.uin} size={30} />
        </span>
      );
    }
    if (
      (candidate.convKind === 'c2c' || candidate.convKind === 'group') &&
      (candidate.conv || candidate.convName)
    ) {
      return (
        <span className="weq-otd-capsule-media is-avatar" aria-hidden>
          <DefaultAvatar seed={candidate.conv || candidate.convName || candidate.id} />
        </span>
      );
    }
  }

  const Icon = sourceMeta.icon;
  return (
    <span
      className={`weq-otd-capsule-media is-icon${sourceMeta.tone === 'accent' ? ' is-accent' : ''}`}
      aria-hidden
    >
      <Icon size={15} strokeWidth={1.85} aria-hidden />
    </span>
  );
}

const CAPSULE_REVEAL_DELAY_MS = 100;

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

function ChatHomeOnThisDayCapsuleInner({ revealReady }: { revealReady: boolean }) {
  const query = trpc.account.onThisDay.summary.useQuery(undefined, {
    staleTime: 10 * 60_000,
    refetchOnWindowFocus: false,
    retry: false,
  });

  const summary = query.data as OnThisDayCapsuleSummaryPayload | undefined;
  const candidates = useMemo(() => normalizeCapsuleCandidates(summary), [summary]);
  const [candidateIndex, setCandidateIndex] = useState(0);
  const [spinCount, setSpinCount] = useState(0);

  const todayDateKey = summary?.todayDateKey;
  useEffect(() => {
    setCandidateIndex(0);
  }, [todayDateKey]);

  const canShow = Boolean(revealReady && summary?.hasData && candidates.length > 0);
  const [shown, setShown] = useState(() => canShow && prefersReducedMotion());

  useEffect(() => {
    if (!canShow) {
      setShown(false);
      return undefined;
    }
    if (prefersReducedMotion()) {
      setShown(true);
      return undefined;
    }
    const timer = window.setTimeout(() => {
      setShown(true);
    }, CAPSULE_REVEAL_DELAY_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [canShow]);

  if (!summary?.hasData || candidates.length === 0 || !shown) return null;

  const active = candidates[candidateIndex % candidates.length]!;
  const canCycle = candidates.length > 1;
  const sourceMeta = resolveCapsuleSourceMeta(active);
  const displayExcerpt = active.excerpt.trim();
  const rawTitle = (active.convName || active.title || '').trim();
  const secondaryTitle =
    rawTitle && rawTitle !== sourceMeta.label && rawTitle !== displayExcerpt ? rawTitle : '';

  const openAnchor = () => {
    navigateToOnThisDayAnchor(buildCapsuleNavigationAnchor(active, summary));
  };

  const cycleNext = () => {
    if (!canCycle) return;
    setCandidateIndex((prev) => (prev + 1) % candidates.length);
    setSpinCount((prev) => prev + 1);
  };

  const ariaTitlePart = secondaryTitle ? ` ${secondaryTitle}` : '';
  const mainAriaLabel = `${active.eraLabel} ${sourceMeta.label}${ariaTitlePart}：${displayExcerpt}，点击查看那年今日`;
  const cycleIconStyle = { '--weq-otd-spin': `${spinCount * 180}deg` } as CSSProperties;

  return (
    <div className="weq-otd-capsule-slot">
      <div className={`weq-otd-capsule${canCycle ? ' has-cycle' : ''}`} data-source={active.source}>
        <button
          type="button"
          className="weq-otd-capsule-main"
          onClick={openAnchor}
          aria-label={mainAriaLabel}
        >
          <CapsuleThumb key={active.id} candidate={active} />

          <span className="weq-otd-capsule-body">
            <span className="weq-otd-capsule-meta">
              <span className="weq-otd-capsule-era">{active.eraLabel}</span>
              <span
                className={`weq-otd-capsule-source${sourceMeta.tone === 'accent' ? ' is-accent' : ''}`}
                data-source={active.source}
              >
                {sourceMeta.label}
              </span>
              {secondaryTitle && (
                <>
                  <span className="weq-otd-capsule-sep" aria-hidden>
                    ·
                  </span>
                  <span className="weq-otd-capsule-conv">{secondaryTitle}</span>
                </>
              )}
              {summary.yearCount > 1 && (
                <span className="weq-otd-capsule-years">共 {summary.yearCount} 年</span>
              )}
            </span>
            <span className="weq-otd-capsule-excerpt">{displayExcerpt}</span>
          </span>

          <ChevronRight size={14} className="weq-otd-capsule-chevron" aria-hidden />
        </button>

        {canCycle && (
          <>
            <span className="weq-otd-capsule-divider" aria-hidden />
            <button
              type="button"
              className="weq-otd-capsule-cycle"
              onClick={cycleNext}
              aria-label="换一条回忆"
              title="换一条"
            >
              <RefreshCw
                size={13}
                strokeWidth={1.9}
                className="weq-otd-capsule-cycle-icon"
                style={cycleIconStyle}
                aria-hidden
              />
            </button>
          </>
        )}
      </div>
    </div>
  );
}

/**
 * ChatHome 底部「那年今日」轻入口：
 * - 首屏延迟空闲后再触发极轻量 summary 查询，绝不拖慢主页启动与首帧；
 * - 开关关闭或今日无历史记录时彻底不渲染、不占位；
 * - 兼容单元测试里未 stub `trpc.account.onThisDay` 的场景。
 */
export function ChatHomeOnThisDayCapsule({
  enabled,
  revealReady = true,
}: {
  enabled: boolean;
  /** 是否允许显现（例如等待主页一言加载完成后再衔接柔和入场）；不影响数据并行预取。 */
  revealReady?: boolean;
}) {
  const [deferredReady, setDeferredReady] = useState(false);

  useEffect(() => {
    if (!enabled) {
      setDeferredReady(false);
      return undefined;
    }
    const timer = window.setTimeout(() => {
      setDeferredReady(true);
    }, 260);
    return () => {
      window.clearTimeout(timer);
    };
  }, [enabled]);

  const hasEndpoint = Boolean(
    (trpc as { account?: { onThisDay?: { summary?: { useQuery?: unknown } } } }).account?.onThisDay
      ?.summary?.useQuery,
  );
  if (!enabled || !deferredReady || !hasEndpoint) return null;

  return <ChatHomeOnThisDayCapsuleInner revealReady={revealReady} />;
}
