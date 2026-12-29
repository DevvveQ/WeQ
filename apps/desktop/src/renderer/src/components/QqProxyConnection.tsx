import { useContext, type ReactNode } from 'react';
import { LoaderCircle, Play, RefreshCw, Settings } from 'lucide-react';
import { requestOpenSettings } from '../lib/callSettingsBridge';
import { IS_WEB } from '../lib/target.shared';
import { trpc } from '../trpc/client';
import { QQ_DEBUG_COPY_SWITCH_GUIDE } from './RestrictedQqAction.shared';
import { useTabActive } from './RetainedTabs.shared';
import { SettingsNavigateContext } from './settings/controls.shared';
import '../styles/restricted-mode.css';

export function QqProxySettingsLink({
  children = 'QQ 代理连接',
  beforeNavigate,
}: {
  children?: string;
  beforeNavigate?: () => void;
}) {
  const navigate = useContext(SettingsNavigateContext);
  return (
    <button
      type="button"
      className="weq-set-btn"
      onClick={() => {
        beforeNavigate?.();
        if (navigate) navigate('account', 'qq-proxy-connection');
        else requestOpenSettings('qqProxyConnection');
      }}
    >
      <Settings size={14} aria-hidden />
      {children}
    </button>
  );
}

export function QqProxyRecovery({
  onLaunch,
  needsCurrentLogin,
  original,
  children,
}: {
  onLaunch: () => void;
  needsCurrentLogin: boolean;
  original?: boolean;
  children?: ReactNode;
}) {
  const active = useTabActive();
  const systemInfo = trpc.bootstrap.systemInfo?.useQuery?.(undefined, {
    enabled: IS_WEB && active,
    staleTime: Infinity,
  });
  const hasDesktopHost = systemInfo?.data?.hasDesktopHost !== false;
  const qqProcess = trpc.bootstrap.getQqProcessState.useQuery(undefined, {
    enabled: !IS_WEB && active,
    staleTime: 0,
    refetchInterval: !IS_WEB && active ? 3000 : false,
    refetchOnWindowFocus: true,
    retry: false,
  });
  const running = !qqProcess.isError && qqProcess.data?.running === true;
  const stopped = !qqProcess.isError && qqProcess.data?.running === false;
  const canRestart =
    running &&
    !needsCurrentLogin &&
    qqProcess.data?.canRestart === true &&
    !(original && qqProcess.data.switchingToDebugCopy);
  const refresh = () => {
    void qqProcess.refetch();
    onLaunch();
  };
  const launch = trpc.bootstrap.launchQq.useMutation({ onSettled: refresh });
  const restart = trpc.bootstrap.restartQq.useMutation({ onSettled: refresh });
  const opening = qqProcess.isInitialLoading || launch.isLoading;
  const restarting =
    !launch.isLoading && (restart.isLoading || qqProcess.data?.restarting === true);
  const busy = opening || restarting;
  const failure = restart.error ?? launch.error;
  if (IS_WEB) {
    return (
      <>
        <p className="weq-set-note" role="status">
          {hasDesktopHost
            ? '请在电脑端打开或重启 QQ 后重试。'
            : '请在运行 WeQ 服务的宿主机上打开或重启 QQ 后重试。'}
        </p>
        {children ? <div className="weq-restricted-actions">{children}</div> : null}
      </>
    );
  }
  const restartButton = (canRestart || restarting) && (
    <button
      type="button"
      className={`weq-set-btn${canRestart && !stopped ? ' weq-set-btn-primary' : ''}`}
      onClick={() => {
        launch.reset();
        restart.mutate(original ? { original } : undefined);
      }}
      disabled={busy || !canRestart}
      aria-busy={restarting}
    >
      {restarting ? (
        <LoaderCircle size={14} className="weq-restricted-progress-icon" aria-hidden />
      ) : (
        <RefreshCw size={14} aria-hidden />
      )}
      {restarting ? '正在重新启动 QQ' : '重新启动 QQ'}
    </button>
  );
  const launchButton = (
    <button
      type="button"
      className={`weq-set-btn${stopped || !canRestart ? ' weq-set-btn-primary' : ''}`}
      onClick={() => {
        restart.reset();
        launch.mutate({ newInstance: running, ...(original ? { original } : {}) });
      }}
      disabled={busy}
      aria-busy={opening}
    >
      {opening ? (
        <LoaderCircle size={14} className="weq-restricted-progress-icon" aria-hidden />
      ) : (
        <Play size={14} aria-hidden />
      )}
      {launch.isLoading
        ? '正在打开 QQ'
        : running
          ? needsCurrentLogin
            ? '登录当前账号'
            : '打开 QQ 登录窗口'
          : '打开 QQ'}
    </button>
  );
  return (
    <>
      {canRestart && qqProcess.data?.switchingToDebugCopy && (
        <p className="weq-set-note">{QQ_DEBUG_COPY_SWITCH_GUIDE}</p>
      )}
      {failure && <p role="alert">{failure.message}</p>}
      <div className="weq-restricted-actions">
        {canRestart && !needsCurrentLogin ? (
          <>
            {restartButton}
            {launchButton}
          </>
        ) : (
          <>
            {launchButton}
            {restartButton}
          </>
        )}
        {children}
      </div>
    </>
  );
}
