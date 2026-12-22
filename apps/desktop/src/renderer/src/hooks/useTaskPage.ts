import { useCallback, useEffect, useRef } from 'react';
import { client } from '../trpc/client';

export function useTaskPage(active: boolean, source?: string) {
  const page = useRef<(() => Promise<string | undefined>) | undefined>(undefined);
  useEffect(() => {
    if (!active) return;
    let pageId: string | undefined;
    let resolveReady!: () => void;
    const readyPromise = new Promise<void>((resolve) => {
      resolveReady = resolve;
    });
    // 页面订阅失联时，操作仍可通过普通请求发起。
    const timeout = window.setTimeout(resolveReady, 1000);
    const settle = () => {
      window.clearTimeout(timeout);
      resolveReady();
    };
    page.current = async () => {
      await readyPromise;
      return pageId;
    };
    const subscription = client.backgroundTasks.onTaskPage.subscribe(undefined, {
      onData: (id) => {
        pageId = id;
        settle();
      },
      onError: () => {
        pageId = undefined;
        settle();
      },
    });
    return () => {
      page.current = undefined;
      pageId = undefined;
      settle();
      subscription.unsubscribe();
    };
  }, [active, source]);
  return useCallback(() => page.current?.(), []);
}
