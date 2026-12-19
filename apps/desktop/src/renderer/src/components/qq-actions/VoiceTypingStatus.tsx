import { useCallback, useEffect, useRef } from 'react';
import { client } from '../../trpc/client';
import { useQQWriteSession } from '../../hooks/useQQWriteSession';
import { typingStatusEnabled, useTypingStatusSettings } from '../../hooks/useTypingStatusSettings';
import { QQ_INPUT_STATUS } from '../../../../shared/qq_live_business';

/** 官方语音输入在实际开始录音 1 秒后广播；请求麦克风、暂停和导入音频不算。 */
export function VoiceTypingStatus({ uid, recording }: { uid: string; recording: boolean }) {
  const session = useQQWriteSession(`typing-voice:${uid}`);
  const preferences = useTypingStatusSettings();
  const enabled =
    !preferences.query.isError &&
    !preferences.disabled &&
    typingStatusEnabled(preferences.query.data, session.binding, uid);
  const latest = useRef(session);
  latest.current = session;
  const state = useRef<{ uid: string; sent: boolean; pending: 2 | 3 | null }>({
    uid: '',
    sent: false,
    pending: null,
  });
  const send = useCallback(
    (eventType: 2 | 3) => {
      const current = latest.current;
      if (!current.available || current.busy) return false;
      void current.run(
        (binding) => client.account.qqActions.inputStatus.mutate({ ...binding, uid, eventType }),
        undefined,
        { refreshCaches: false, feedback: 'silent' },
      );
      return true;
    },
    [uid],
  );

  useEffect(() => {
    if (state.current.uid !== uid || !enabled) {
      state.current = { uid, sent: false, pending: null };
    }
    if (!enabled) return;
    const current = state.current;
    if (!recording) {
      if (current.pending === 3) current.pending = null;
      if (current.sent) {
        current.sent = false;
        if (!send(QQ_INPUT_STATUS.stopped)) current.pending = QQ_INPUT_STATUS.stopped;
      }
      return;
    }
    if (current.pending === 2) current.pending = null;
    if (current.sent) return;
    const timer = setTimeout(() => {
      if (send(QQ_INPUT_STATUS.speaking)) current.sent = true;
      else current.pending = QQ_INPUT_STATUS.speaking;
    }, 1000);
    return () => clearTimeout(timer);
  }, [enabled, recording, send, uid]);

  useEffect(() => {
    const current = state.current;
    if (!enabled || !session.available || session.busy || current.pending === null) return;
    const pending = current.pending;
    current.pending = null;
    if (send(pending)) current.sent = pending === QQ_INPUT_STATUS.speaking;
  }, [enabled, send, session.available, session.busy]);
  return null;
}
