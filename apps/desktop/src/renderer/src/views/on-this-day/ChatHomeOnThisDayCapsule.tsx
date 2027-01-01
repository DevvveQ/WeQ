import { useEffect, useMemo, useState } from 'react';
import { ChevronRight, Sparkles } from 'lucide-react';
import type { OnThisDayPhoto } from '@weq/service/on-this-day';
import { trpc } from '../../trpc/client';
import { buildPhotoCandidates, initialChar, resolveOnThisDayAvatar } from './types';
import './on-this-day.css';

/**
 * 读取「设置 → 外观 → 主页 → 那年今日回忆胶囊」开关（默认开启，兼容未含该字段的旧偏好）。
 */
export function isOnThisDayHomeEnabled(home: unknown): boolean {
  if (!home || typeof home !== 'object') return true;
  const flag = (home as { showOnThisDay?: unknown }).showOnThisDay;
  return typeof flag === 'boolean' ? flag : true;
}

function CapsuleThumb({
  photo,
  avatarUrl,
  convName,
}: {
  photo?: OnThisDayPhoto;
  avatarUrl: string | null;
  convName: string;
}) {
  const photoCandidates = useMemo(
    () => (photo ? buildPhotoCandidates(photo, 'thumb') : []),
    [photo],
  );
  const [photoIdx, setPhotoIdx] = useState(0);
  const [photoFailed, setPhotoFailed] = useState(false);
  const [avatarFailed, setAvatarFailed] = useState(false);

  useEffect(() => {
    setPhotoIdx(0);
    setPhotoFailed(false);
  }, [photoCandidates]);

  useEffect(() => {
    setAvatarFailed(false);
  }, [avatarUrl]);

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

  if (avatarUrl && !avatarFailed) {
    return (
      <span className="weq-otd-capsule-media is-avatar" aria-hidden>
        <img
          src={avatarUrl}
          alt=""
          loading="lazy"
          decoding="async"
          draggable={false}
          onError={() => setAvatarFailed(true)}
        />
      </span>
    );
  }

  return (
    <span className="weq-otd-capsule-media is-initial" aria-hidden>
      {initialChar(convName)}
    </span>
  );
}

function ChatHomeOnThisDayCapsuleInner() {
  const query = trpc.account.onThisDay.summary.useQuery(undefined, {
    staleTime: 10 * 60_000,
    refetchOnWindowFocus: false,
    retry: false,
  });

  const summary = query.data;
  if (!summary?.hasData) return null;

  const avatarUrl = resolveOnThisDayAvatar(
    summary.convKind,
    summary.conv,
    summary.convUin,
    summary.convAvatarUrl,
  );

  const openOnThisDay = () => {
    window.dispatchEvent(new CustomEvent('weq:navigate-view', { detail: { view: 'on-this-day' } }));
  };

  return (
    <div className="weq-otd-capsule-slot">
      <button
        type="button"
        className="weq-otd-capsule"
        onClick={openOnThisDay}
        aria-label={`${summary.eraLabel} · ${summary.convName}：${summary.excerpt}，点击查看那年今日`}
      >
        <CapsuleThumb
          photo={summary.thumbnailPhoto}
          avatarUrl={avatarUrl}
          convName={summary.convName}
        />

        <span className="weq-otd-capsule-body">
          <span className="weq-otd-capsule-meta">
            <Sparkles size={12} className="weq-otd-capsule-sparkle" aria-hidden />
            <span className="weq-otd-capsule-era">{summary.eraLabel}</span>
            <span className="weq-otd-capsule-dot" aria-hidden>
              ·
            </span>
            <span className="weq-otd-capsule-conv">{summary.convName}</span>
            {summary.yearCount > 1 && (
              <span className="weq-otd-capsule-years">等 {summary.yearCount} 年</span>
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
 * ChatHome 底部「那年今日」回忆胶囊：
 * - 首屏延迟空闲后再触发极轻量 summary 查询，绝不拖慢主页启动与首帧；
 * - 开关关闭或今日无历史记录时彻底不渲染、不占位；
 * - 兼容单元测试里未 stub `trpc.account.onThisDay` 的场景。
 */
export function ChatHomeOnThisDayCapsule({ enabled }: { enabled: boolean }) {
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

  return <ChatHomeOnThisDayCapsuleInner />;
}
