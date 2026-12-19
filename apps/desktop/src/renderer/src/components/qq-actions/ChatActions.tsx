import { useCallback, useEffect, useRef, type RefObject } from 'react';
import { ListTodo } from 'lucide-react';
import { MessageMenuButton } from '../MessageMenuButton';
import { client, trpc } from '../../trpc/client';
import type { Conversation, Message } from '../../im-template/template/types';
import { useQQWriteSession } from '../../hooks/useQQWriteSession';
import { typingStatusEnabled, useTypingStatusSettings } from '../../hooks/useTypingStatusSettings';
import { serializeComposer } from '../../im-template/template/composer.shared';
import { QQ_INPUT_STATUS } from '../../../../shared/qq_live_business';
import { ActionFeedback } from './shared';
import { useQQAction, useQQGroupPermissions } from './shared.shared';

export function MessageTodoAction({
  conversation,
  message,
  onClose,
}: {
  conversation: Conversation;
  message: Message;
  onClose: () => void;
}) {
  const a = useQQAction(`todo:${conversation.id}:${message.id}`);
  const utils = trpc.useUtils();
  const permissions = useQQGroupPermissions(
    conversation.type === 'group' ? Number(conversation.id) : 0,
    a,
  );
  if (
    conversation.type !== 'group' ||
    !(permissions.data?.canManage ?? ['owner', 'admin'].includes(conversation.group.role)) ||
    !message.msgSeq ||
    !/^[1-9]\d*$/.test(message.msgSeq)
  )
    return null;
  return (
    <>
      <MessageMenuButton
        type="button"
        aria-label="设为群待办"
        title={
          !a.available
            ? 'QQ 在线并启用 QQ 在线能力后可设为群待办'
            : a.pending
              ? '正在设置群待办'
              : '设为群待办'
        }
        disabled={a.disabled}
        onClick={() =>
          void a.perform(
            (b) =>
              client.account.qqActions.todo.mutate({
                ...b,
                groupId: Number(conversation.id),
                sequence: message.msgSeq!,
                action: 'set',
              }),
            async () => {
              await utils.account.qqActions.todoList.invalidate({
                ...a.binding!,
                groupId: Number(conversation.id),
              });
              onClose();
            },
            '将这条群消息设为群待办？',
            {
              readback: async () => {
                const rows = await client.account.qqActions.todoList.query({
                  ...a.binding!,
                  groupId: Number(conversation.id),
                });
                return rows.some((row) => String(row.sequence) === message.msgSeq);
              },
            },
          )
        }
      >
        <ListTodo size={17} />
        <span>设为群待办</span>
      </MessageMenuButton>
      <ActionFeedback action={a} />
    </>
  );
}

/**
 * 按设置里的「发送正在输入状态」，在私聊输入框有输入时广播输入状态，
 * 最多每十秒一次；清空已广播的输入时立即发送停止。
 *
 * 默认不发送（设置里的模式为 off）；只有「按会话勾选」命中或「永久全选」时
 * 才广播。这里不渲染任何开关按钮 —— 私聊输入框右上角不再有输入状态开关。
 */
export function TypingStatus({
  uid,
  editors,
}: {
  uid: string;
  editors: RefObject<HTMLDivElement | null>[];
}) {
  const session = useQQWriteSession(`typing:${uid}`);
  const preferences = useTypingStatusSettings();
  const accountUin = session.binding?.expectedAccountUin;
  const accountConfigId = session.binding?.expectedAccountConfigId;
  const settings = preferences.query.data;
  const enabled =
    !preferences.query.isError &&
    !preferences.disabled &&
    typingStatusEnabled(settings, session.binding, uid);
  const identity = `${accountUin}:${accountConfigId}:${uid}`;
  const latest = useRef({ session, uid, identity });
  latest.current = { session, uid, identity };
  const refs = useRef(editors);
  refs.current = editors;
  const state = useRef({ identity: '', last: Number.NEGATIVE_INFINITY, sent: false, stop: false });
  const flushStop = useCallback(() => {
    const current = state.current;
    const snap = latest.current;
    if (current.identity !== snap.identity || (!current.sent && !current.stop)) return;
    current.sent = false;
    current.stop = false;
    current.last = Number.NEGATIVE_INFINITY;
    const binding = snap.session.binding;
    if (!snap.session.available || !binding) return;
    void client.account.qqActions.inputStatus
      .mutate({ ...binding, uid: snap.uid, eventType: QQ_INPUT_STATUS.stopped })
      .catch(() => {});
  }, []);
  useEffect(() => () => flushStop(), [flushStop]);
  useEffect(() => {
    if (state.current.identity !== identity) {
      state.current = { identity, last: Number.NEGATIVE_INFINITY, sent: false, stop: false };
    } else if (!enabled) {
      flushStop();
      state.current = { identity, last: Number.NEGATIVE_INFINITY, sent: false, stop: false };
    }
    if (!enabled) return;
    const current = state.current;
    const nodes = refs.current.map((r) => r.current).filter((n): n is HTMLDivElement => Boolean(n));
    const hasContent = () => nodes.some((node) => Boolean(serializeComposer(node).trim()));
    const send = (eventType: 1 | 2) => {
      const s = latest.current.session;
      if (!s.available || s.busy) return;
      void s.run(
        (b) => client.account.qqActions.inputStatus.mutate({ ...b, uid, eventType }),
        undefined,
        { refreshCaches: false, feedback: 'silent' },
      );
    };
    if (current.stop && !session.busy && session.available) {
      current.stop = false;
      if (!hasContent()) send(QQ_INPUT_STATUS.stopped);
    }
    const input = () => {
      const s = latest.current.session;
      if (!s.available) return;
      if (!hasContent()) {
        if (!current.sent) return;
        current.sent = false;
        current.last = Number.NEGATIVE_INFINITY;
        if (s.busy) current.stop = true;
        else send(QQ_INPUT_STATUS.stopped);
        return;
      }
      current.stop = false;
      if (s.busy || Date.now() - current.last < 10_000) return;
      current.last = Date.now();
      current.sent = true;
      send(QQ_INPUT_STATUS.typing);
    };
    for (const node of nodes) node.addEventListener('input', input);
    return () => {
      for (const node of nodes) node.removeEventListener('input', input);
    };
  }, [enabled, uid, identity, session.busy, session.available, flushStop]);
  return null;
}
