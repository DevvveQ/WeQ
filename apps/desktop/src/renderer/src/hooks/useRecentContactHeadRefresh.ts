import { useCallback, useEffect, useRef } from 'react';
import { IS_WEB } from '../lib/target.shared';
import { createUnreadRefresh } from '../lib/unreadRefresh';

type RefetchHead = (options: { cancelRefetch: boolean }) => Promise<{ isError: boolean }>;
type RequestHead = (targets?: 'known') => void;
const MERGE_MS = 100;
const HIDDEN_HEAD_INTERVAL_MS = 5000;

export function useRecentContactHeadRefresh(refetch: RefetchHead, scope: string) {
  const refetchRef = useRef(refetch);
  refetchRef.current = refetch;
  const active = useRef<{ scope: string; request: RequestHead } | null>(null);
  useEffect(() => {
    let lastRead = Number.NEGATIVE_INFINITY;
    let deferred: ReturnType<typeof setTimeout> | undefined;
    const clearDeferred = () => {
      if (deferred !== undefined) clearTimeout(deferred);
      deferred = undefined;
    };
    // 创建与销毁属于同一次 effect，StrictMode／热更新重放不能复用已销毁的队列。
    const refresh = createUnreadRefresh(async () => {
      clearDeferred();
      lastRead = performance.now();
      const result = await refetchRef.current({ cancelRefetch: false });
      return !result.isError;
    }, MERGE_MS);
    const request: RequestHead = (targets) => {
      // 手动 refetch 会绕过查询的 enabled。隐藏时只合并已知会话，保留新会话的通知策略读取。
      if (!IS_WEB && targets === 'known' && document.visibilityState === 'hidden') {
        const wait = lastRead + HIDDEN_HEAD_INTERVAL_MS - performance.now() - MERGE_MS;
        if (wait > 0) {
          deferred ??= setTimeout(() => {
            deferred = undefined;
            refresh.request();
          }, wait);
          return;
        }
      }
      clearDeferred();
      refresh.request();
    };
    const resume = () => {
      if (deferred !== undefined && document.visibilityState !== 'hidden') request();
    };
    if (!IS_WEB) document.addEventListener('visibilitychange', resume);
    active.current = { scope, request };
    return () => {
      if (!IS_WEB) document.removeEventListener('visibilitychange', resume);
      clearDeferred();
      refresh.dispose();
      if (active.current?.request === request) active.current = null;
    };
  }, [scope]);
  return useCallback<RequestHead>(
    (targets) => {
      if (active.current?.scope === scope) active.current.request(targets);
    },
    [scope],
  );
}
