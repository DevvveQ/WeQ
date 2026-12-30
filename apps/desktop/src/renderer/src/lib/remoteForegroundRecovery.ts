import { remoteWorkspaceCheckPending, subscribeRemoteWorkspaceCheck } from './remoteWorkspaceCheck';

export type RemoteConnectionState = 'connected' | 'network' | 'connection';

declare global {
  interface Window {
    weqRemoteConnection?: {
      state: RemoteConnectionState;
      recovery?: number;
      foreground?: number;
      pinned?: boolean;
    };
  }
}

export function watchRemoteForeground(resume: (verified: boolean) => void) {
  let needsProbe = false;
  let delivered = 0;
  const check = () => {
    if (document.visibilityState === 'hidden') {
      needsProbe = true;
      return;
    }
    if (remoteWorkspaceCheckPending()) return;
    const snapshot = window.weqRemoteConnection;
    const shown = needsProbe;
    needsProbe = false;
    if (typeof snapshot?.foreground !== 'number') {
      if (shown) resume(false);
      return;
    }
    if (snapshot.state !== 'connected' || snapshot.foreground <= delivered) return;
    delivered = snapshot.foreground;
    resume(true);
  };
  const online = () => {
    needsProbe = true;
    check();
  };
  const stop = subscribeRemoteWorkspaceCheck(check);
  window.addEventListener('online', online);
  document.addEventListener('visibilitychange', check);
  window.addEventListener('weq-remote-connection', check);
  check();
  return () => {
    stop();
    window.removeEventListener('online', online);
    document.removeEventListener('visibilitychange', check);
    window.removeEventListener('weq-remote-connection', check);
  };
}

/** 普通桌面浏览器短时切标签页只探活连接，隐藏达到该时长或网络恢复才额外补查前台状态。 */
export const WEB_FOREGROUND_REFRESH_MIN_HIDDEN_MS = 30_000;

export function bindWebForegroundRecovery(options: {
  remote: boolean;
  canCheck: () => boolean;
  checkConnection: (canReplace: () => boolean) => Promise<boolean>;
  onForegroundVerified: () => void;
  minHiddenMs?: number;
}) {
  const minHiddenMs = options.minHiddenMs ?? WEB_FOREGROUND_REFRESH_MIN_HIDDEN_MS;
  let disposed = false;
  let hiddenAt: number | undefined = document.visibilityState === 'hidden' ? Date.now() : undefined;
  let onlineRecovery = false;
  let pendingForegroundRefresh = false;
  const onVisibility = () => {
    if (document.visibilityState === 'hidden') hiddenAt = Date.now();
  };
  const onOnline = () => {
    onlineRecovery = true;
  };
  if (!options.remote) {
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('online', onOnline);
  }
  const stop = watchRemoteForeground((verified) => {
    if (disposed || !options.canCheck()) return;
    const shouldRefreshForeground =
      options.remote ||
      onlineRecovery ||
      pendingForegroundRefresh ||
      (hiddenAt !== undefined && Date.now() - hiddenAt >= minHiddenMs);
    hiddenAt = undefined;
    onlineRecovery = false;
    pendingForegroundRefresh = false;
    if (verified) options.onForegroundVerified();
    void options.checkConnection(options.canCheck).then((replied) => {
      if (disposed || verified || !replied || !shouldRefreshForeground) return;
      if (options.canCheck()) options.onForegroundVerified();
      else pendingForegroundRefresh = true;
    });
  });
  return () => {
    disposed = true;
    stop();
    if (!options.remote) {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('online', onOnline);
    }
  };
}
