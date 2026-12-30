import { useCallback, useContext, useMemo, useState, type ReactNode } from 'react';
import { trpc } from '../trpc/client';
import {
  defaultMessageDeviceDirectory,
  MessageDeviceDirectoryContext,
  ShowMessageDeviceContext,
} from './MessageProvenance.shared';

/** 按需订阅设备构建目录与手动标注；关闭显示且未打开菜单时不发起请求。 */
function useDeviceBuildDirectoryQuery(enabled: boolean) {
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
  const accountConfig = trpc.account.getAccountConfig.useQuery(undefined, {
    enabled: accountOpen,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const allowLocalSendType = !(accountConfig.data?.static || accountConfig.data?.mobile);
  const query = useDeviceBuildDirectoryQuery(accountOpen && (deviceMode !== 'off' || requested));
  const hostPlatform = query.data?.hostPlatform ?? defaultMessageDeviceDirectory.hostPlatform;
  const value = useMemo(
    () =>
      query.data
        ? {
            catalog: query.data.catalog,
            overrides: query.data.overrides,
            allowLocalSendType,
            hostPlatform,
            ensureLoaded,
          }
        : { ...defaultMessageDeviceDirectory, allowLocalSendType, hostPlatform, ensureLoaded },
    [query.data, allowLocalSendType, hostPlatform, ensureLoaded],
  );
  return (
    <MessageDeviceDirectoryContext.Provider value={value}>
      {children}
    </MessageDeviceDirectoryContext.Provider>
  );
}
