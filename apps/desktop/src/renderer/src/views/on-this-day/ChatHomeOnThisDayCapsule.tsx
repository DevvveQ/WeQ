import { useEffect, useMemo, useState, type CSSProperties } from 'react';
import { ChevronRight, RefreshCw } from 'lucide-react';
import { QqAvatar } from '../../components/QqAvatar';
import { DefaultAvatar } from '../../im-template/template/defaultAvatar';
import { trpc } from '../../trpc/client';
import { navigateToOnThisDayAnchor } from './navigationAnchor';
import { buildPhotoCandidates, resolveOnThisDayAvatarSource } from './types';
import {
  buildCapsuleNavigationAnchor,
  isPhotoStrictlyMatched,
  normalizeCapsuleCandidates,
  resolveCapsuleSourceMeta,
  type OnThisDayCapsuleCandidate,
  type OnThisDayCapsuleSummaryPayload,
} from './ChatHomeOnThisDayCapsule.shared';
import './on-this-day-capsule.css';

export type {
  OnThisDayCapsuleCandidate,
  OnThisDayCapsuleSummaryPayload,
} from './ChatHomeOnThisDayCapsule.shared';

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
