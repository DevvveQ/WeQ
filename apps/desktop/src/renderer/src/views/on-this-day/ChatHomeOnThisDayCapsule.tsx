import { useEffect, useMemo, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import type { OnThisDayPhoto } from '@weq/service/on-this-day';
import { QqAvatar } from '../../components/QqAvatar';
import { DefaultAvatar } from '../../im-template/template/defaultAvatar';
import { trpc } from '../../trpc/client';
import { requestMainViewNavigation } from '../FeatureExperiencesHost.shared';
import { buildPhotoCandidates, resolveOnThisDayAvatarSource } from './types';
import './on-this-day-capsule.css';

/**
 * 读取「设置 → 外观 → 主页 → 那年今日」入口开关（默认开启，兼容未含该字段的旧偏好）。
 */
export function isOnThisDayHomeEnabled(home: unknown): boolean {
  if (!home || typeof home !== 'object') return true;
  const flag = (home as { showOnThisDay?: unknown }).showOnThisDay;
  return typeof flag === 'boolean' ? flag : true;
}

function CapsuleThumb({
  photo,
  kind,
  conv,
  convUin,
  convAvatarUrl,
  convName,
}: {
  photo?: OnThisDayPhoto;
  kind: 'c2c' | 'group';
  conv: string;
  convUin: string;
  convAvatarUrl?: string | null;
  convName: string;
}) {
  const photoCandidates = useMemo(
    () => (photo ? buildPhotoCandidates(photo, 'thumb') : []),
    [photo],
  );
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

  const avatar = resolveOnThisDayAvatarSource(kind, conv, convUin, convAvatarUrl);
  return (
    <span className="weq-otd-capsule-media is-avatar" aria-hidden>
      {avatar.url || avatar.uin ? (
        <QqAvatar url={avatar.url} uin={avatar.uin} size={30} />
      ) : (
        <DefaultAvatar seed={conv || convName} />
      )}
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

  const summary = query.data;
  const canShow = Boolean(revealReady && summary?.hasData);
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

  if (!summary?.hasData || !shown) return null;

  const openOnThisDay = () => {
    requestMainViewNavigation('on-this-day');
  };

  return (
    <div className="weq-otd-capsule-slot">
      <button
        type="button"
        className="weq-otd-capsule"
        onClick={openOnThisDay}
        aria-label={`${summary.eraLabel} ${summary.convName}：${summary.excerpt}，点击查看那年今日`}
      >
        <CapsuleThumb
          photo={summary.thumbnailPhoto}
          kind={summary.convKind}
          conv={summary.conv}
          convUin={summary.convUin}
          convAvatarUrl={summary.convAvatarUrl}
          convName={summary.convName}
        />

        <span className="weq-otd-capsule-body">
          <span className="weq-otd-capsule-meta">
            <span className="weq-otd-capsule-era">{summary.eraLabel}</span>
            <span className="weq-otd-capsule-sep" aria-hidden>
              ·
            </span>
            <span className="weq-otd-capsule-conv">{summary.convName}</span>
            {summary.yearCount > 1 && (
              <span className="weq-otd-capsule-years">共 {summary.yearCount} 年</span>
            )}
          </span>
          <span className="weq-otd-capsule-excerpt">{summary.excerpt}</span>
        </span>

        <ChevronRight size={15} className="weq-otd-capsule-chevron" aria-hidden />
      </button>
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
