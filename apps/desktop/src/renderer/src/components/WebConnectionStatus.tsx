import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { WifiOff } from 'lucide-react';
import { useWebConnection } from '../state/webConnection';
import { useToast, useToastApi } from './Toast.shared';
import {
  dismissNotificationSystem,
  publishNotificationSystem,
  useNotificationPolicy,
} from '../lib/notificationPolicy';
import { notificationSource } from '../lib/notificationNavigation.shared';
import { webAvatarCache } from '../lib/webAvatarCache';
import { isRemoteClient } from '../lib/remoteClient';
import {
  createWorkspaceQueryRecovery,
  subscribeWorkspaceRecovery,
} from '../lib/connectionRecovery';
import type { RemoteConnectionState } from '../lib/remoteForegroundRecovery';
import '../styles/web-connection.css';

const NOTICE_KEY = 'remote-connection';

function nativeConnectionState(): RemoteConnectionState | undefined {
  const state = window.weqRemoteConnection?.state;
  return state === 'connected' || state === 'network' || state === 'connection' ? state : undefined;
}

function nativeConnectionPinned(): boolean {
  return window.weqRemoteConnection?.pinned === true;
}

export function WebConnectionStatus() {
  const banner = useNotificationPolicy((state) => state.events.connection.banner);
  const notificationToast = useToastApi();
  const status = useWebConnection((state) => state.status);
  const queryClient = useQueryClient();
  const [visible, setVisible] = useState(false);
  const [nativeState, setNativeState] = useState(nativeConnectionState);
  const [nativePinned, setNativePinned] = useState(nativeConnectionPinned);
  const [shellReady, setShellReady] = useState(() =>
    Boolean(window.weqRemoteShell?.connectionFailed),
  );
  const [nativeRecovery, setNativeRecovery] = useState(0);
  const previousNativeRecovery = useRef(0);
  const warned = useRef(false);
  const warningToast = useRef<number | undefined>(undefined);
  const webDisconnected = useRef(false);

  useEffect(() => {
    const changed = () => {
      setNativeState(nativeConnectionState());
      setNativePinned(nativeConnectionPinned());
      setShellReady(Boolean(window.weqRemoteShell?.connectionFailed));
      const recovery = window.weqRemoteConnection?.recovery;
      if (typeof recovery === 'number' && Number.isSafeInteger(recovery) && recovery >= 0)
        setNativeRecovery(recovery);
    };
    window.addEventListener('weq-remote-connection', changed);
    window.addEventListener('weq-remote-shell-ready', changed);
    changed();
    return () => {
      window.removeEventListener('weq-remote-connection', changed);
      window.removeEventListener('weq-remote-shell-ready', changed);
      useToast.getState().resolve(NOTICE_KEY, { system: false });
    };
  }, []);

  useEffect(() => {
    if (!nativeState) return;
    const toast = notificationToast;
    if (nativeState !== 'connected') {
      const title = nativeState === 'network' ? '手机网络已断开' : '与电脑的连接已中断';
      const summary =
        nativeState === 'network'
          ? '网络恢复后会自动重连'
          : nativePinned
            ? '当前已固定地址，无法自动切换；请点「查看当前连接」切回自动选路或更换地址'
            : '正在重新连接电脑…';
      if (warned.current) {
        if (warningToast.current !== undefined)
          toast.update(warningToast.current, { title, summary });
        return;
      }
      warned.current = true;
      warningToast.current = toast.push({
        key: NOTICE_KEY,
        event: 'connection',
        tone: 'warning',
        durationKind: 'long',
        ttl: 0,
        title,
        summary,
        source: notificationSource(
          { kind: 'local', open: () => window.weqRemoteShell?.openMenu() },
          '查看当前连接',
          null,
        ),
      });
    } else if (warned.current || nativeRecovery > previousNativeRecovery.current) {
      warned.current = false;
      warningToast.current = undefined;
      webAvatarCache.retryFailedVisible();
      toast.push({
        key: NOTICE_KEY,
        event: 'connection',
        tone: 'success',
        title: '已重新连接电脑',
      });
    }
    previousNativeRecovery.current = nativeRecovery;
  }, [nativeState, nativePinned, nativeRecovery, notificationToast]);

  useEffect(() => {
    if (shellReady && nativeState && status === 'reconnecting')
      window.weqRemoteShell?.connectionFailed?.();
  }, [nativeState, shellReady, status]);

  useEffect(() => {
    const recovery = createWorkspaceQueryRecovery(queryClient);
    const unsubscribe = subscribeWorkspaceRecovery((scope) => {
      recovery.request(scope);
      if (scope === 'workspace') webAvatarCache.retryFailedVisible();
    });
    return () => {
      unsubscribe();
      recovery.dispose();
    };
  }, [queryClient]);

  useEffect(() => {
    setVisible(false);
    if (isRemoteClient() || nativeState || status === 'connected') return;
    const timer = window.setTimeout(() => setVisible(true), 1500);
    return () => window.clearTimeout(timer);
  }, [nativeState, status]);

  useEffect(() => {
    if (visible && !nativeState && status === 'reconnecting') {
      webDisconnected.current = true;
      publishNotificationSystem(
        'connection',
        '与电脑的连接已中断',
        '正在重新连接电脑…',
        undefined,
        undefined,
        {
          dismissKey: NOTICE_KEY,
          containsPrivateContent: false,
        },
      );
    } else if (!nativeState && status === 'connected') {
      dismissNotificationSystem(NOTICE_KEY);
      if (webDisconnected.current) {
        webDisconnected.current = false;
        publishNotificationSystem(
          'connection',
          '已重新连接电脑',
          '与电脑的连接已恢复',
          undefined,
          undefined,
          {
            dismissKey: NOTICE_KEY,
            containsPrivateContent: false,
          },
        );
      }
    }
  }, [visible, nativeState, status]);

  if (!banner || !visible || status === 'connected') return null;
  return (
    <div className="weq-web-connection" role="status" aria-live="polite">
      <WifiOff size={18} aria-hidden />
      <span>{status === 'connecting' ? '正在连接电脑…' : '与电脑的连接已中断，正在重连…'}</span>
    </div>
  );
}
