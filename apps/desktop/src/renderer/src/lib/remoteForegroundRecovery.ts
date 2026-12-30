import { remoteWorkspaceCheckPending, subscribeRemoteWorkspaceCheck } from './remoteWorkspaceCheck';

export type RemoteConnectionState = 'connected' | 'network' | 'connection';

declare global {
  interface Window {
    weqRemoteConnection?: { state: RemoteConnectionState; recovery?: number; foreground?: number };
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
