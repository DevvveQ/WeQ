import { useCallback, useEffect, useMemo, useRef, useState, type ComponentType } from 'react';
import { prefersInlineToolWindow, useToolWindow } from '../../hooks/useCompositionWindow';
import { requestOpenSettings } from '../../lib/callSettingsBridge';
import { lazyPanel } from '../../lib/lazyPanel';
import { notificationSource } from '../../lib/notificationNavigation.shared';
import { IS_WEB } from '../../lib/target.shared';
import { useWebConnection } from '../../state/webConnection';
import { client, trpc } from '../../trpc/client';
import type { CallInfo } from '../CallWindow';
import { useToastApi } from '../Toast.shared';
import { CallWindowLoading } from './CallWindowLoading';

export type CallWindowProps = { initial: CallInfo; onClose: () => void };

export type CallWindowContentProps = {
  info: CallInfo;
  tool: ReturnType<typeof useToolWindow>;
  inlinePreferred: boolean;
  requestHangup: () => void;
  dismissCall: () => void;
  closeWindow: () => void;
  hangupPending: boolean;
  hangupFailed: boolean;
  notificationToast: ReturnType<typeof useToastApi>;
};

const LazyCallWindowContent = lazyPanel<CallWindowContentProps>(
  () => import('../CallWindow').then((module) => ({ default: module.CallWindowContent })),
  ({ tool, inlinePreferred, dismissCall }) => (
    <CallWindowLoading
      popup={tool.popup}
      inline={tool.fallback && inlinePreferred}
      onClose={dismissCall}
      title="语音通话"
      width="min(720px, 100%)"
      className="weq-call-inline"
    />
  ),
);

function isTerminalState(state: CallInfo['state']): boolean {
  return state === 'ended' || state === 'failed';
}

function convergeEnded(prev: CallInfo, reason: string | null): CallInfo {
  if (isTerminalState(prev.state)) return prev;
  return { ...prev, state: 'ended', endReason: prev.endReason ?? reason };
}

/** 打开通话窗口和接收状态先于通话界面加载，关窗也能立即结束呼叫。 */
export function CallWindowHost({
  initial,
  onClose,
  Content = LazyCallWindowContent,
}: CallWindowProps & { Content?: ComponentType<CallWindowContentProps> }) {
  const inlinePreferredRef = useRef<boolean | null>(null);
  if (inlinePreferredRef.current === null) inlinePreferredRef.current = prefersInlineToolWindow();
  const inlinePreferred = inlinePreferredRef.current;

  const notificationWindow = useRef<Window | null>(null);
  const notificationOrigin = useMemo(
    () =>
      notificationSource(
        {
          kind: 'local',
          open: () => {
            const popup = notificationWindow.current;
            if (popup && !popup.closed) popup.focus();
            else requestOpenSettings('callRecording');
          },
        },
        '返回通话或录音设置',
      ),
    [],
  );
  const notificationToast = useToastApi(notificationOrigin);
  const [info, setInfo] = useState<CallInfo>(initial);
  const [hangupFailed, setHangupFailed] = useState(false);
  const finished = isTerminalState(info.state);
  const serverStateRef = useRef(initial.state);
  const hangupInFlight = useRef(false);
  const syncInFlight = useRef(false);
  const closeRequested = useRef(false);
  const finishedRef = useRef(finished);
  finishedRef.current = finished;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const hangup = trpc.call.hangup.useMutation({
    onSuccess: () => {
      hangupInFlight.current = false;
      finishedRef.current = true;
      setHangupFailed(false);
      // WebSocket 断连/漏推时，挂断 HTTP 已成功意味着服务端已收尾；直接收敛终态，
      // 避免界面与铃声卡在旧状态。
      setInfo((prev) => convergeEnded(prev, 'hangup'));
    },
    onError: (error) => {
      hangupInFlight.current = false;
      if (finishedRef.current || closeRequested.current) return;
      setHangupFailed(true);
      setInfo((prev) =>
        prev.state === 'ending' ? { ...prev, state: serverStateRef.current } : prev,
      );
      notificationToast.push({
        tone: 'warning',
        message: '挂断请求未送达',
        detail:
          error instanceof Error && error.message
            ? `${error.message}。可重试挂断或直接关闭通话页。`
            : '请检查连接后重试，或直接关闭通话页。',
      });
    },
  });
  const tool = useToolWindow({
    name: 'weq-call',
    title: 'WeQ - 语音通话',
    width: 400,
    height: 620,
    bodyClass: 'weq-call-window-body',
  });
  useEffect(() => {
    notificationWindow.current = tool.popup;
    return () => {
      notificationWindow.current = null;
    };
  }, [tool.popup]);
  const hangupRef = useRef(hangup.mutate);
  hangupRef.current = hangup.mutate;

  const applyServerSnapshot = useCallback(
    (call: CallInfo | null) => {
      if (!call || (initial.roomId && call.roomId && call.roomId !== initial.roomId)) {
        const wasHangingUp = hangupInFlight.current;
        hangupInFlight.current = false;
        finishedRef.current = true;
        setHangupFailed(false);
        setInfo((prev) => convergeEnded(prev, wasHangingUp ? 'hangup' : null));
        return;
      }
      const terminal = isTerminalState(call.state);
      if (finishedRef.current && !terminal) return;
      serverStateRef.current = call.state;
      if (terminal) {
        hangupInFlight.current = false;
        finishedRef.current = true;
        setHangupFailed(false);
      }
      setInfo((prev) => {
        // 终态不可逆：迟到的旧心跳/对账响应不能把已结束通话复活回进行中。
        if (isTerminalState(prev.state)) {
          if (!terminal) return prev;
          return {
            ...prev,
            ...call,
            endReason: call.endReason ?? prev.endReason,
            lastError: call.lastError ?? prev.lastError,
          };
        }
        // 挂断请求在途时，不让旧的心跳快照把「正在挂断…」盖回旧状态。
        if (hangupInFlight.current && !terminal) {
          return { ...prev, ...call, state: 'ending' };
        }
        return { ...prev, ...call };
      });
    },
    [initial.roomId],
  );

  const requestHangup = useCallback(() => {
    if (finishedRef.current || hangupInFlight.current) return;
    hangupInFlight.current = true;
    setHangupFailed(false);
    setInfo((prev) =>
      isTerminalState(prev.state) || prev.state === 'ending' ? prev : { ...prev, state: 'ending' },
    );
    hangupRef.current();
  }, []);
  const closeWindow = useCallback(() => {
    if (closeRequested.current) return;
    closeRequested.current = true;
    tool.close();
    onCloseRef.current();
  }, [tool.close]);
  const dismissCall = useCallback(() => {
    if (!finishedRef.current) requestHangup();
    closeWindow();
  }, [requestHangup, closeWindow]);

  const lifecycle = useRef(0);
  useEffect(() => {
    const generation = ++lifecycle.current;
    const popup = closeRequested.current ? null : tool.open();
    if (!popup && !inlinePreferred && !closeRequested.current) {
      requestHangup();
      notificationToast.push({
        tone: 'error',
        message: '无法打开通话窗口',
        detail: '已结束本次呼叫，请允许弹出窗口后重试。',
      });
      closeWindow();
    }
    const timer = window.setInterval(() => {
      if (!popup?.closed) return;
      requestHangup();
      closeWindow();
    }, 200);
    return () => {
      window.clearInterval(timer);
      // StrictMode 会立即重挂载；只为真正卸载（切号／退出主界面）挂断。
      queueMicrotask(() => {
        if (lifecycle.current === generation) requestHangup();
      });
    };
  }, [tool.open, inlinePreferred, requestHangup, closeWindow, notificationToast]);

  // ── 状态订阅 ──
  trpc.call.onCallState.useSubscription(undefined, {
    onData: (next) => {
      applyServerSnapshot((next as CallInfo | null) ?? null);
    },
    onError: (error) => console.error('[call] state subscription error', error),
  });

  // Web / Remote 切回前台或连接恢复时主动用 HTTP 对账，不等旧 WebSocket 探活超时。
  const recovery = useWebConnection((state) => state.recovery);
  const foregroundRevision = useWebConnection((state) => state.foregroundRevision);
  const lastRecoveryRef = useRef(recovery);
  const lastForegroundRef = useRef(foregroundRevision);
  const syncCurrentCall = useCallback(() => {
    if (!IS_WEB || finishedRef.current || closeRequested.current || syncInFlight.current) return;
    const queryCurrent = client.call?.current?.query;
    if (!queryCurrent) return;
    syncInFlight.current = true;
    void queryCurrent()
      .then((snapshot) => {
        if (!closeRequested.current && !finishedRef.current)
          applyServerSnapshot((snapshot as CallInfo | null) ?? null);
      })
      .catch(() => {
        /* 断网期间忽略自动对账失败，交由用户操作或后续恢复重试。 */
      })
      .finally(() => {
        syncInFlight.current = false;
      });
  }, [applyServerSnapshot]);
  useEffect(() => {
    if (!IS_WEB || finished) return;
    const recovered =
      recovery !== lastRecoveryRef.current || foregroundRevision !== lastForegroundRef.current;
    lastRecoveryRef.current = recovery;
    lastForegroundRef.current = foregroundRevision;
    if (recovered) syncCurrentCall();
  }, [recovery, foregroundRevision, finished, syncCurrentCall]);
  useEffect(() => {
    if (!IS_WEB || finished || typeof document === 'undefined') return;
    const onVisibility = () => {
      if (document.visibilityState === 'visible') syncCurrentCall();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [finished, syncCurrentCall]);

  return (
    <Content
      info={info}
      tool={tool}
      inlinePreferred={inlinePreferred}
      requestHangup={requestHangup}
      dismissCall={dismissCall}
      closeWindow={closeWindow}
      hangupPending={hangup.isPending}
      hangupFailed={hangupFailed}
      notificationToast={notificationToast}
    />
  );
}
