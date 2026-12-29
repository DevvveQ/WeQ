import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { AiImageOutcome } from '@weq/agentlab';
import type { CloneConversationEvent } from '@weq/service';
import { useToast } from '../../components/Toast.shared';
import { ACCOUNT_STATE_CHANGED, accountBinding } from '../../lib/clientPreferences';
import { client, trpc } from '../../trpc/client';
import { IS_WEB } from '../../lib/target.shared';
import { newOutgoingRequestId } from '../../hooks/useOutgoingReceipts';
import type { AiImageAssetRef } from '../../lib/aiImageDraft';
import { latestGeneratedActivity } from '../../../../shared/generated_reply';

export type LiveCloneDelivery = {
  optimistic?: 'sending' | 'failed';
  outgoingToHost?: boolean;
  optimisticError?: string;
};

const subscribeBinding = (listener: () => void) => {
  window.addEventListener(ACCOUNT_STATE_CHANGED, listener);
  return () => window.removeEventListener(ACCOUNT_STATE_CHANGED, listener);
};

export function useLiveCloneConversation<
  T extends { id?: string; ts: number; imageOutcomes?: AiImageOutcome[] },
>(
  kind: 'persona' | 'group',
  id: string,
  rows: readonly T[] | undefined,
  active: boolean,
  messageFrom: (event: CloneConversationEvent) => T | undefined,
) {
  const binding = useSyncExternalStore(subscribeBinding, accountBinding);
  const utils = trpc.useUtils();
  const [typing, setTyping] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [stopped, setStopped] = useState(false);
  const stoppedTimer = useRef<number | undefined>(undefined);
  const [changes, setChanges] = useState(new Map<string, T & LiveCloneDelivery>());
  const confirmed = useRef(new Map<string, boolean>());
  const reported = useRef(new Set<string>());
  const clearStopped = useCallback(() => {
    window.clearTimeout(stoppedTimer.current);
    stoppedTimer.current = undefined;
    setStopped(false);
  }, []);
  const lastActivityMessage = useRef<{
    kind: 'persona' | 'group';
    id: string;
    message: T;
  } | null>(null);
  useEffect(() => {
    lastActivityMessage.current = null;
    setStopping(false);
    clearStopped();
    return () => {
      window.clearTimeout(stoppedTimer.current);
      stoppedTimer.current = undefined;
    };
  }, [kind, id, clearStopped]);
  const patchListSummary = (message?: T): boolean => {
    const cached =
      lastActivityMessage.current?.kind === kind && lastActivityMessage.current.id === id
        ? lastActivityMessage.current.message
        : null;
    const targetMessage = message ?? cached;
    if (!targetMessage) return false;
    if (kind === 'persona') {
      const current = utils.account.listAgentLabPersonas.getData?.(undefined);
      if (!Array.isArray(current) || !current.some((item) => item.id === id)) return false;
      const activity = latestGeneratedActivity([
        targetMessage as unknown as Parameters<typeof latestGeneratedActivity>[0][number],
      ]);
      utils.account.listAgentLabPersonas.setData?.(undefined, (items) =>
        items?.map((item) =>
          item.id === id && activity.lastMessageTime >= item.lastMessageTime
            ? {
                ...item,
                lastMessageTime: activity.lastMessageTime,
                ...(activity.preview
                  ? { preview: activity.preview, previewMine: activity.previewMine }
                  : {}),
              }
            : item,
        ),
      );
      return true;
    }
    const current = utils.account.listAgentLabGroups.getData?.(undefined);
    if (!Array.isArray(current) || !current.some((item) => item.id === id)) return false;
    const personas = utils.account.listAgentLabPersonas.getData?.(undefined);
    const senderRecord = targetMessage as unknown as {
      senderKind?: string;
      senderId?: string;
    };
    const senderLookup = Array.isArray(personas)
      ? (senderId: string) => personas.find((persona) => persona.id === senderId)?.name
      : undefined;
    // 群聊非用户回复若本地未缓存对应成员名，回退列表刷新以免显示占位名称。
    if (
      senderRecord.senderKind !== 'user' &&
      senderRecord.senderId &&
      !senderLookup?.(senderRecord.senderId)
    )
      return false;
    const activity = latestGeneratedActivity(
      [targetMessage as unknown as Parameters<typeof latestGeneratedActivity>[0][number]],
      senderLookup,
    );
    utils.account.listAgentLabGroups.setData?.(undefined, (items) =>
      items?.map((item) =>
        item.id === id && activity.lastMessageTime >= item.lastMessageTime
          ? {
              ...item,
              lastMessageTime: activity.lastMessageTime,
              ...(activity.preview
                ? {
                    preview: activity.preview,
                    previewMine: activity.previewMine,
                    previewSender: activity.previewSender,
                  }
                : {}),
            }
          : item,
      ),
    );
    return true;
  };
  const patchConversationCache = (message: T): boolean => {
    if (!message.id) return false;
    if (kind === 'persona') {
      const current = utils.account.getAgentLabConversation.getData?.({ personaId: id });
      if (!Array.isArray(current)) return false;
      utils.account.getAgentLabConversation.setData?.({ personaId: id }, (items) => {
        if (!items) return items;
        const idx = items.findIndex((item) => item.id === message.id);
        if (idx >= 0) {
          const next = [...items];
          next[idx] = message as unknown as (typeof items)[number];
          return next;
        }
        return [...items, message as unknown as (typeof items)[number]].sort((a, b) => a.ts - b.ts);
      });
      return true;
    }
    const current = utils.account.getAgentLabGroupConversation.getData?.({ groupId: id });
    if (!Array.isArray(current)) return false;
    utils.account.getAgentLabGroupConversation.setData?.({ groupId: id }, (items) => {
      if (!items) return items;
      const idx = items.findIndex((item) => item.id === message.id);
      if (idx >= 0) {
        const next = [...items];
        next[idx] = message as unknown as (typeof items)[number];
        return next;
      }
      return [...items, message as unknown as (typeof items)[number]].sort((a, b) => a.ts - b.ts);
    });
    return true;
  };
  const refresh = (reset = false) => {
    if (kind === 'persona') {
      if (reset) utils.account.getAgentLabConversation.setData({ personaId: id }, []);
      void utils.account.getAgentLabConversation.invalidate({ personaId: id });
      void utils.account.listAgentLabPersonas.invalidate();
    } else {
      if (reset) utils.account.getAgentLabGroupConversation.setData({ groupId: id }, []);
      void utils.account.getAgentLabGroupConversation.invalidate({ groupId: id });
      void utils.account.listAgentLabGroups.invalidate();
    }
  };
  const record = (event: CloneConversationEvent) => {
    if (event.kind === 'typing') {
      setTyping(event.typing);
      if (event.typing) clearStopped();
      else setStopping(false);
      return;
    }
    if (event.kind === 'cleared') {
      lastActivityMessage.current = null;
      setChanges(new Map());
      reported.current.clear();
      refresh(true);
      return;
    }
    if (event.kind === 'settled') {
      // 增量流已将本轮消息写入会话与列表摘要缓存时，结束态无需整表重查。
      const hasConvCache =
        kind === 'persona'
          ? Array.isArray(utils.account.getAgentLabConversation.getData?.({ personaId: id }))
          : Array.isArray(utils.account.getAgentLabGroupConversation.getData?.({ groupId: id }));
      const patchedList = patchListSummary();
      if (hasConvCache && patchedList) return;
      refresh();
      return;
    }
    if (event.kind === 'error') {
      useToast.getState().push({ tone: 'error', title: '克隆回复失败', detail: event.message });
      return;
    }
    const message = messageFrom(event);
    if (!message?.id) return;
    if (confirmed.current.has(message.id)) confirmed.current.set(message.id, true);
    lastActivityMessage.current = { kind, id, message };
    setChanges((previous) => new Map(previous).set(message.id!, message));
    patchConversationCache(message);
    if (reported.current.has(message.id)) return;
    reported.current.add(message.id);
    if (patchListSummary(message)) return;
    if (kind === 'persona') void utils.account.listAgentLabPersonas.invalidate();
    else void utils.account.listAgentLabGroups.invalidate();
  };
  const live = useRef({ record, refresh });
  live.current = { record, refresh };

  useEffect(() => {
    reported.current.clear();
    if (!active || !binding) return;
    const subscription = client.account.onCloneConversation.subscribe(
      { ...binding, kind, id },
      {
        onStarted: () => live.current.refresh(),
        onData: (event) => {
          if (accountBinding() === binding) live.current.record(event);
        },
        onError: () => setTyping(false),
      },
    );
    return () => subscription.unsubscribe();
  }, [active, binding, kind, id]);

  const history = useMemo(() => {
    const byId = new Map((rows ?? []).map((row, index) => [row.id ?? `legacy:${index}`, row]));
    for (const [id, row] of changes) {
      const persisted = byId.get(id);
      if (persisted && (row.optimistic || !row.imageOutcomes || persisted.imageOutcomes)) continue;
      byId.set(id, row);
    }
    return [...byId.values()].sort((a, b) => a.ts - b.ts) as Array<T & LiveCloneDelivery>;
  }, [rows, changes]);

  async function send(
    text: string,
    images: AiImageAssetRef[],
    makeLocal: (id: string, ts: number) => T,
    mentions?: string[],
  ) {
    if (!binding) throw new Error('账号尚未就绪');
    clearStopped();
    const requestId = newOutgoingRequestId();
    confirmed.current.set(requestId, false);
    const local: T & LiveCloneDelivery = {
      ...makeLocal(requestId, Math.max(Date.now(), (history.at(-1)?.ts ?? 0) + 1)),
      optimistic: 'sending',
      outgoingToHost: IS_WEB,
    };
    setChanges((previous) => new Map(previous).set(requestId, local));
    try {
      const event = await client.account.submitCloneMessage.mutate({
        ...binding,
        kind,
        id,
        requestId,
        text,
        images,
        mentions,
      });
      if (accountBinding() === binding) {
        // 实时事件可能已经给同一条消息补上了图片解读，迟到的提交回执不覆盖它。
        const message = messageFrom(event);
        if (message) {
          lastActivityMessage.current = { kind, id, message };
          setChanges((previous) =>
            previous.get(requestId)?.optimistic === 'sending'
              ? new Map(previous).set(requestId, message)
              : previous,
          );
          const convPatched = patchConversationCache(message);
          const listPatched = patchListSummary(message);
          if (convPatched && listPatched) return;
        }
        refresh();
      }
    } catch (error) {
      if (accountBinding() !== binding || confirmed.current.get(requestId)) return;
      const detail = error instanceof Error ? error.message : String(error);
      setChanges((previous) =>
        previous.get(requestId)?.optimistic === 'sending'
          ? new Map(previous).set(requestId, {
              ...local,
              optimistic: 'failed',
              outgoingToHost: false,
              optimisticError: detail,
            })
          : previous,
      );
      refresh();
      useToast.getState().push({ tone: 'error', title: '发送失败', detail });
      throw error;
    } finally {
      confirmed.current.delete(requestId);
    }
  }

  async function stop(): Promise<void> {
    if (!binding || stopping) return;
    setStopping(true);
    try {
      const result = await client.account.stopCloneReply.mutate({ ...binding, kind, id });
      if (accountBinding() !== binding) return;
      setTyping(false);
      if (result.stopped) {
        clearStopped();
        setStopped(true);
        stoppedTimer.current = window.setTimeout(() => {
          stoppedTimer.current = undefined;
          setStopped(false);
        }, 4000);
      }
    } catch (error) {
      if (accountBinding() !== binding) return;
      useToast.getState().push({
        tone: 'error',
        title: '停止回复失败',
        detail: error instanceof Error ? error.message : String(error),
      });
    } finally {
      if (accountBinding() === binding) setStopping(false);
    }
  }

  return {
    history,
    send,
    stop,
    typing: active && Boolean(binding) && typing,
    stopping: active && Boolean(binding) && stopping,
    stopped: active && Boolean(binding) && stopped,
    ready: Boolean(binding),
  };
}
