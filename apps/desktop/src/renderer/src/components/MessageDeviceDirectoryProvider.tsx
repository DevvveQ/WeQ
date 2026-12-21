import { useCallback, useContext, useMemo, useState, type ReactNode } from 'react';
import { trpc } from '../trpc/client';
import {
  defaultMessageDeviceDirectory,
  MessageDeviceDirectoryContext,
  ShowMessageDeviceContext,
} from './MessageProvenance.shared';

/** 按需订阅设备构建目录与手动标注；关闭显示且未打开菜单时不发起请求。 */
export function useDeviceBuildDirectoryQuery(enabled: boolean) {
  return trpc.account.deviceBuildDirectory.useQuery(undefined, {
    enabled,
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
    retry: false,
  });
}

export function MessageDeviceDirectoryProvider({
  accountOpen,
  children,
}: {
  accountOpen: boolean;
  children: ReactNode;
}) {
  const deviceMode = useContext(ShowMessageDeviceContext);
  const [requested, setRequested] = useState(false);
  const ensureLoaded = useCallback(() => setRequested(true), []);
  const query = useDeviceBuildDirectoryQuery(accountOpen && (deviceMode !== 'off' || requested));
  const value = useMemo(
    () =>
      query.data
        ? { catalog: query.data.catalog, overrides: query.data.overrides, ensureLoaded }
        : { ...defaultMessageDeviceDirectory, ensureLoaded },
    [query.data, ensureLoaded],
  );
  return (
    <MessageDeviceDirectoryContext.Provider value={value}>
      {children}
    </MessageDeviceDirectoryContext.Provider>
  );
}
