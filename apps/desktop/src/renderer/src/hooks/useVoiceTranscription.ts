import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { getQueryKey } from '@trpc/react-query';
import type { ForwardCacheKind } from '@weq/db';
import { client, trpc } from '../trpc/client';
import { useViewState } from '../state/view';
import { useHostDataSaver } from '../lib/dataSaver';

export interface VoiceTranscriptionInput {
  t: number;
  name: string;
  token: string;
  msgId: string;
  forward?: { carrierId: string; kind: ForwardCacheKind; conv: string; resId?: string };
}
type VoiceTranscriptionResult = Awaited<
  ReturnType<typeof client.account.transcribeVoice.mutate>
> & {
  automatic: boolean;
};
type VoiceTranscriptionState = { result?: VoiceTranscriptionResult; collapsed?: boolean };

// 识别会启动独立模型进程；聊天内的多个入口共用队列，避免同时加载多份模型。
let transcriptionTail: Promise<unknown> = Promise.resolve();
export function queueVoiceTranscription<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  const task = transcriptionTail.then(() => {
    signal.throwIfAborted();
    return run();
  });
  transcriptionTail = task.catch(() => undefined);
  return task;
}

/** 气泡、右键菜单与自动识别共用缓存，空识别结果和失败也保留，只有手动操作才重试。 */
export function useVoiceTranscription(input: VoiceTranscriptionInput, automatic = false) {
  const queryClient = useQueryClient();
  const restricted = useHostDataSaver();
  const manual = useRef(false);
  const resumed = useRef<string | undefined>(undefined);
  const activeRequestId = useRef<string | null>(null);
  const accountUin = useViewState((state) => state.openedUin);
  const settings = trpc.bootstrap.getSettings.useQuery(undefined, {
    refetchOnWindowFocus: false,
    staleTime: 60_000,
  });
  const config = trpc.account.getAccountConfig.useQuery(undefined, {
    enabled: Boolean(accountUin),
  });
  const binding =
    accountUin && config.data?.uin === accountUin && config.data.configId
      ? { expectedAccountUin: accountUin, expectedAccountConfigId: config.data.configId }
      : null;
  const modelId = settings.data?.voiceTranscribe.modelId ?? '';
  const messageReady = Boolean(binding && input.name && Number.isFinite(input.t));
  const canCheckOnline =
    messageReady &&
    Boolean(settings.data) &&
    !modelId &&
    !input.forward &&
    /^\d+$/.test(input.msgId);
  const online = trpc.account.getGroupAlbumAccessState.useQuery(undefined, {
    enabled: canCheckOnline,
    staleTime: 5000,
  });
  const source = online.data?.source;
  const onlineReady =
    canCheckOnline &&
    online.data?.voiceOnlineAvailable &&
    source?.expectedAccountUin === binding?.expectedAccountUin &&
    source?.expectedAccountConfigId === binding?.expectedAccountConfigId;
  const available = messageReady && Boolean(modelId || onlineReady);
  // 省流量模式下未安装本地语音模型时，在线自动转写必然被主进程暂缓；直接跳过自动触发，
  // 避免先展开转圈再静默消失，退出省流量后随状态变化自动补转，手动触发不受影响。
  const shouldResume =
    available &&
    automatic &&
    Boolean(settings.data?.voiceTranscribe.autoTranscribe) &&
    !(restricted && !modelId);
  const queryKey = [...getQueryKey(trpc.account), 'voiceTranscription', binding, modelId, input];
  const query = useQuery<VoiceTranscriptionState>({
    queryKey,
    queryFn: ({ signal }) => {
      const auto = !manual.current;
      manual.current = false;
      return queueVoiceTranscription(signal!, async () => {
        if (!binding || !available) throw new Error('需要 QQ 在线或可用的本地语音模型');
        const requestId =
          typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
            ? crypto.randomUUID()
            : `voice-${Date.now()}-${Math.random().toString(36).slice(2)}`;
        activeRequestId.current = requestId;
        const onAbort = () => {
          void client.account.cancelTranscribe.mutate({ requestId }).catch(() => undefined);
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        let result: VoiceTranscriptionResult;
        try {
          const reply = await client.account.transcribeVoice.mutate({
            ...input,
            ...binding,
            automatic: auto,
            requestId,
          });
          if (signal?.aborted || reply.cancelled) {
            throw new DOMException('已取消转写', 'AbortError');
          }
          result = { ...reply, automatic: auto };
        } catch (error) {
          if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
            throw new DOMException('已取消转写', 'AbortError');
          }
          result = {
            success: false,
            automatic: auto,
            error: error instanceof Error ? error.message : String(error),
          };
        } finally {
          signal?.removeEventListener('abort', onAbort);
          if (activeRequestId.current === requestId) activeRequestId.current = null;
        }
        return {
          result,
          collapsed: queryClient.getQueryData<VoiceTranscriptionState>(queryKey)?.collapsed,
        };
      });
    },
    enabled: shouldResume,
    staleTime: Infinity,
    cacheTime: 5 * 60_000,
    retry: false,
    retryOnMount: false,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const { data, isFetching, refetch } = query;
  const resumeKey = JSON.stringify([binding, modelId, input]);
  useEffect(() => {
    if (restricted) resumed.current = undefined;
    else if (
      shouldResume &&
      data?.result?.deferred &&
      !isFetching &&
      resumed.current !== resumeKey
    ) {
      resumed.current = resumeKey;
      void refetch({ cancelRefetch: false });
    }
  }, [restricted, shouldResume, data, isFetching, refetch, resumeKey]);
  const setCollapsed = (collapsed: boolean) =>
    queryClient.setQueryData<VoiceTranscriptionState>(queryKey, (current) => ({
      ...current,
      collapsed,
    }));
  return {
    available,
    busy: query.isFetching,
    result: query.data?.result?.deferred ? undefined : query.data?.result,
    error:
      query.error instanceof Error && query.error.name !== 'AbortError'
        ? query.error.message
        : null,
    collapsed: query.data?.collapsed ?? false,
    setCollapsed,
    run: () => {
      if (!available || query.isFetching) return;
      if (query.data?.collapsed) setCollapsed(false);
      manual.current = true;
      void query.refetch();
    },
    cancel: () => {
      if (!query.isFetching) return;
      const requestId = activeRequestId.current;
      if (requestId) {
        activeRequestId.current = null;
        void client.account.cancelTranscribe.mutate({ requestId }).catch(() => undefined);
      }
      void queryClient.cancelQueries({ queryKey, exact: true });
    },
  };
}
