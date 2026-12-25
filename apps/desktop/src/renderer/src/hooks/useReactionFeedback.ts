import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { SetEmojiItem } from '@weq/codec';
import { useToastApi } from '../components/Toast.shared';

export const REACTION_SYNC_TIMEOUT_MS = 15_000;

export interface PendingReactionFeedback {
  code: string;
  emojiType?: number;
  isSet: boolean;
  snapshot?: SetEmojiItem[];
}

interface ReactionTask extends PendingReactionFeedback {
  scope: string;
  messageId: string;
  snapshot: SetEmojiItem[];
  onConfirmed?: (remaining: SetEmojiItem | undefined) => void;
}

function evaluateReactionConfirmation(
  task: ReactionTask,
  list: readonly SetEmojiItem[] | undefined,
): { confirmed: boolean; item: SetEmojiItem | undefined } {
  const item = list?.find((row) => row.emojiId === task.code);
  const previous = task.snapshot.find((row) => row.emojiId === task.code);
  // 多人贴过的表情突然整枚缺失，不能直接当作“已撤回自己”的读回结果。
  const confirmed = task.isSet
    ? Boolean(item?.isSelfSet)
    : !item?.isSelfSet && (Boolean(item) || (previous?.setNum ?? 0) <= 1);
  return { confirmed, item };
}

/** 写入回执不等于本地消息已刷新；加载反馈覆盖两者之间的同步空档。 */
export function useReactionFeedback(
  scope: string,
  messages: readonly { id: string; setEmojiList?: SetEmojiItem[] }[],
) {
  const notificationToast = useToastApi();
  const [state, setState] = useState<{ task: ReactionTask; acknowledged: boolean } | null>(null);
  const active = useRef<ReactionTask | null>(null);
  const latestObserved = useRef<{ task: ReactionTask; items: SetEmojiItem[] } | null>(null);
  const currentScope = useRef(scope);
  currentScope.current = scope;
  const clear = useCallback((task: ReactionTask) => {
    if (active.current !== task) return;
    active.current = null;
    if (latestObserved.current?.task === task) latestObserved.current = null;
    setState(null);
  }, []);
  useEffect(() => {
    active.current = null;
    latestObserved.current = null;
    setState(null);
    return () => {
      active.current = null;
      latestObserved.current = null;
    };
  }, [scope]);

  const begin = useCallback(
    (
      messageId: string,
      code: string,
      isSet: boolean,
      snapshot: SetEmojiItem[] = [],
      onConfirmed?: ReactionTask['onConfirmed'],
      emojiType?: number,
    ) => {
      const task: ReactionTask = {
        scope: currentScope.current,
        messageId,
        code,
        ...(emojiType !== undefined ? { emojiType } : {}),
        isSet,
        snapshot: snapshot.map((item) => ({ ...item })),
        onConfirmed,
      };
      active.current = task;
      latestObserved.current = null;
      setState({ task, acknowledged: false });
      return {
        acknowledge: () => {
          if (active.current === task && currentScope.current === task.scope)
            setState({ task, acknowledged: true });
        },
        cancel: () => clear(task),
      };
    },
    [clear],
  );

  const activeTask = state?.task.scope === scope ? state.task : null;
  const targetMessage = activeTask
    ? messages.find((row) => row.id === activeTask.messageId)
    : undefined;
  const evaluation =
    activeTask && targetMessage
      ? evaluateReactionConfirmation(activeTask, targetMessage.setEmojiList)
      : null;

  // 若读回已推进到非空新列表但回执尚未返回，记录最新观察列表，防止后续短暂空表闪回旧计数。
  if (activeTask && targetMessage?.setEmojiList?.length) {
    latestObserved.current = {
      task: activeTask,
      items: targetMessage.setEmojiList.map((item) => ({ ...item })),
    };
  }

  // 目标表情仍在列表中且已确认时，当帧直接结束 pending，避免确认瞬间仍叠加 spinner 或旧快照。
  // 仅在撤回最后一枚（item === undefined）时保留一帧，让 useLayoutEffect 先截走退场快照。
  const settledInPlace = Boolean(
    activeTask && state?.acknowledged && evaluation?.confirmed && evaluation.item !== undefined,
  );
  const pending: ReactionTask | null =
    activeTask && !settledInPlace
      ? latestObserved.current?.task === activeTask
        ? { ...activeTask, snapshot: latestObserved.current.items }
        : activeTask
      : null;

  useLayoutEffect(() => {
    if (!activeTask || !state?.acknowledged || active.current !== activeTask) return;
    if (!evaluation?.confirmed) return;
    // 待同步的表情节点仍在，先取走动效所需的画面，再清除加载状态。
    clear(activeTask);
    activeTask.onConfirmed?.(evaluation.item);
  }, [activeTask, state?.acknowledged, evaluation?.confirmed, evaluation?.item, clear]);

  useEffect(() => {
    if (!activeTask || !state?.acknowledged) return;
    const timer = setTimeout(() => {
      if (active.current !== activeTask || currentScope.current !== activeTask.scope) return;
      clear(activeTask);
      notificationToast.push({
        tone: 'warning',
        title: '表情回应同步较慢',
        detail: '请求已提交，但尚未读回更新后的消息，请稍后查看，无需重复操作。',
      });
    }, REACTION_SYNC_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [activeTask, state?.acknowledged, clear, notificationToast]);

  return { pending, begin };
}
