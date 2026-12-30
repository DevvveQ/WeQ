import { useEffect, useMemo, useRef } from 'react';
import { IS_WEB } from '../lib/target.shared';
import { createUnreadRefresh } from '../lib/unreadRefresh';

type RefetchHead = (options: { cancelRefetch: boolean }) => Promise<{ isError: boolean }>;
type RequestHead = ((targets?: 'known') => void) & {
  runNow: () => Promise<{ isError: boolean }>;
};
type HeadRefreshOptions = {
  /** 调用方未自管前台恢复时，切回可见自动提前执行挂起的刷新。 */
  resumeOnVisible?: boolean;
};
const MERGE_MS = 100;
const HIDDEN_HEAD_INTERVAL_MS = 5000;

export function useRecentContactHeadRefresh(
  refetch: RefetchHead,
  scope: string,
  options?: HeadRefreshOptions,
): RequestHead {
  const resumeOnVisible = options?.resumeOnVisible ?? true;
  const refetchRef = useRef(refetch);
  refetchRef.current = refetch;
  const active = useRef<{
    scope: string;
    request: (targets?: 'known') => void;
    runNow: () => Promise<{ isError: boolean }>;
  } | null>(null);
  useEffect(() => {
    let lastRead = Number.NEGATIVE_INFINITY;
    let deferred: ReturnType<typeof setTimeout> | undefined;
    const clearDeferred = () => {
      if (deferred !== undefined) clearTimeout(deferred);
      deferred = undefined;
    };
    const runNow = () => {
      clearDeferred();
      lastRead = performance.now();
      return refetchRef.current({ cancelRefetch: false });
    };
    // 创建与销毁属于同一次 effect，StrictMode／热更新重放不能复用已销毁的队列。
    const refresh = createUnreadRefresh(async () => !(await runNow()).isError, MERGE_MS);
    const request = (targets?: 'known') => {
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
    if (!IS_WEB && resumeOnVisible) document.addEventListener('visibilitychange', resume);
    active.current = { scope, request, runNow };
    return () => {
      if (!IS_WEB && resumeOnVisible) document.removeEventListener('visibilitychange', resume);
      clearDeferred();
      refresh.dispose();
      if (active.current?.request === request) active.current = null;
    };
  }, [scope, resumeOnVisible]);
  return useMemo(() => {
    const request = ((targets?: 'known') => {
      if (active.current?.scope === scope) active.current.request(targets);
    }) as RequestHead;
    request.runNow = () =>
      active.current?.scope === scope
        ? active.current.runNow()
        : refetchRef.current({ cancelRefetch: false });
    return request;
  }, [scope]);
}
