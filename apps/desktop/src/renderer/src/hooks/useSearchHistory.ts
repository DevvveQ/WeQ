import { useEffect, useRef, useState } from 'react';
import type { SearchHistoryHit } from '@weq/service';
import { client } from '../trpc/client';

/**
 * 仅在全局搜索面板空词展开时按需拉取 QQ 本地最近搜索（只读、通常个位数行）。
 * 失败静默返回空数组，不干扰搜索范围工具栏或打断输入。
 */
export function useSearchHistory(accountKey: string | null, enabled: boolean) {
  const [state, setState] = useState<{ accountKey: string | null; items: SearchHistoryHit[] }>({
    accountKey: null,
    items: [],
  });
  const currentAccount = useRef(accountKey);
  currentAccount.current = accountKey;

  useEffect(() => {
    if (!enabled || !accountKey) return;
    const queryHistory = client.account?.searchHistory?.query;
    if (typeof queryHistory !== 'function') return;
    let cancelled = false;
    void queryHistory({ limit: 8 }).then(
      (items) => {
        if (cancelled || currentAccount.current !== accountKey) return;
        setState({ accountKey, items });
      },
      () => {
        if (cancelled || currentAccount.current !== accountKey) return;
        setState({ accountKey, items: [] });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [accountKey, enabled]);

  return accountKey && state.accountKey === accountKey ? state.items : [];
}
