import { useEffect, useRef, useState } from 'react';
import { prefersReducedMotion } from '../lib/surfaceMotion';
import {
  ENTRY_SYNC_DELAY_MS,
  ENTRY_SYNC_FADE_OUT_MS,
  ENTRY_SYNC_MIN_VISIBLE_MS,
} from './EntrySyncHairline.shared';

type SyncPhase = 'idle' | 'visible' | 'exiting';

/**
 * 已有缓存消息时在输入框上沿展示的 2px 无文字流光细线。
 * 快速命中缓存时延迟期内不挂载；出现后保留最短停留并淡出，避免闪动和布局跳变。
 */
export function EntrySyncHairline({ scope, active }: { scope: string; active: boolean }) {
  return <SyncHairline key={scope} active={active} />;
}

function SyncHairline({ active }: { active: boolean }) {
  const [phase, setPhase] = useState<SyncPhase>('idle');
  const shownAtRef = useRef(0);

  useEffect(() => {
    if (active && phase === 'idle') {
      const timer = setTimeout(() => {
        shownAtRef.current = Date.now();
        setPhase('visible');
      }, ENTRY_SYNC_DELAY_MS);
      return () => clearTimeout(timer);
    }
    if (active && phase === 'exiting') {
      shownAtRef.current = Date.now();
      setPhase('visible');
      return undefined;
    }
    if (!active && phase === 'visible') {
      if (prefersReducedMotion(document.documentElement)) {
        setPhase('idle');
        return undefined;
      }
      const remaining = Math.max(0, ENTRY_SYNC_MIN_VISIBLE_MS - (Date.now() - shownAtRef.current));
      const timer = setTimeout(() => {
        setPhase('exiting');
      }, remaining);
      return () => clearTimeout(timer);
    }
    if (!active && phase === 'exiting') {
      const timer = setTimeout(() => {
        setPhase('idle');
      }, ENTRY_SYNC_FADE_OUT_MS);
      return () => clearTimeout(timer);
    }
    return undefined;
  }, [active, phase]);

  if (phase === 'idle') return null;

  return (
    <div className="weq-conversation-loading is-syncing" data-state={phase} aria-hidden="true" />
  );
}
