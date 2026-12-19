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
  const accountUin = session.binding?.expectedAccountUin;
  const accountConfigId = session.binding?.expectedAccountConfigId;
  const identity = `${accountUin}:${accountConfigId}:${uid}`;
  const latest = useRef({ session, uid, identity });
  latest.current = { session, uid, identity };
  const state = useRef<{ identity: string; sent: boolean; pending: 2 | 3 | null }>({
    identity: '',
    sent: false,
    pending: null,
  });
  const flushStop = useCallback(() => {
    const current = state.current;
    const snap = latest.current;
    if (
      current.identity !== snap.identity ||
      (!current.sent && current.pending !== QQ_INPUT_STATUS.stopped)
    )
      return;
    current.sent = false;
    current.pending = null;
    const binding = snap.session.binding;
    if (!snap.session.available || !binding) return;
    void client.account.qqActions.inputStatus
      .mutate({ ...binding, uid: snap.uid, eventType: QQ_INPUT_STATUS.stopped })
      .catch(() => {});
  }, []);
  useEffect(() => () => flushStop(), [flushStop]);
  const send = useCallback(
    (eventType: 2 | 3) => {
      const current = latest.current.session;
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
    if (state.current.identity !== identity) {
      state.current = { identity, sent: false, pending: null };
    } else if (!enabled) {
      flushStop();
      state.current = { identity, sent: false, pending: null };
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
  }, [enabled, identity, recording, send, flushStop]);

  useEffect(() => {
    const current = state.current;
    if (
      !enabled ||
      current.identity !== identity ||
      !session.available ||
      session.busy ||
      current.pending === null
    )
      return;
    const pending = current.pending;
    current.pending = null;
    if (send(pending)) current.sent = pending === QQ_INPUT_STATUS.speaking;
  }, [enabled, identity, send, session.available, session.busy]);
  return null;
}
