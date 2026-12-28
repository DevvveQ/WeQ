import { useEffect, useRef, useState } from 'react';
import { prefersReducedMotion } from '../lib/surfaceMotion';

export const ENTRY_SYNC_DELAY_MS = 160;
export const ENTRY_SYNC_MIN_VISIBLE_MS = 260;
export const ENTRY_SYNC_FADE_OUT_MS = 150;

type SyncPhase = 'idle' | 'visible' | 'exiting';

/**
 * 已有缓存消息时在输入框上沿展示的 2px 无文字流光细线。
 * 快速命中缓存时延迟期内不挂载；出现后保留最短停留并淡出，避免闪动和布局跳变。
 */
export function EntrySyncHairline({ scope, active }: { scope: string; active: boolean }) {
  const [state, setState] = useState<{ scope: string; phase: SyncPhase }>({
    scope,
    phase: 'idle',
  });
  const shownAtRef = useRef(0);
  const phase: SyncPhase = state.scope === scope ? state.phase : 'idle';

  useEffect(() => {
    if (active && phase === 'idle') {
      const timer = setTimeout(() => {
        shownAtRef.current = Date.now();
        setState({ scope, phase: 'visible' });
      }, ENTRY_SYNC_DELAY_MS);
      return () => clearTimeout(timer);
    }
    if (active && phase === 'exiting') {
      shownAtRef.current = Date.now();
      setState({ scope, phase: 'visible' });
      return undefined;
    }
    if (!active && phase === 'visible') {
      if (prefersReducedMotion(document.documentElement)) {
        setState({ scope, phase: 'idle' });
        return undefined;
      }
      const remaining = Math.max(0, ENTRY_SYNC_MIN_VISIBLE_MS - (Date.now() - shownAtRef.current));
      const timer = setTimeout(() => {
        setState({ scope, phase: 'exiting' });
      }, remaining);
      return () => clearTimeout(timer);
    }
    if (!active && phase === 'exiting') {
      const timer = setTimeout(() => {
        setState({ scope, phase: 'idle' });
      }, ENTRY_SYNC_FADE_OUT_MS);
      return () => clearTimeout(timer);
    }
    return undefined;
  }, [scope, active, phase]);

  if (phase === 'idle') return null;

  return (
    <div className="weq-conversation-loading is-syncing" data-state={phase} aria-hidden="true" />
  );
}
