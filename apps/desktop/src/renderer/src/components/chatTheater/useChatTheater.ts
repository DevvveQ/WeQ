import { useCallback, useEffect, useState } from 'react';
import type { Conversation } from '../../im-template/template/types';
import { trpc } from '../../trpc/client';
import type {
  ChatTheaterConvKind,
  ChatTheaterHighlightClip,
  TheaterPrivacyMode,
  TheaterViewMode,
} from './types';
import { THEATER_RANGE_PRESETS } from './types';

export interface ChatTheaterTarget {
  kind: ChatTheaterConvKind;
  conv: string;
  title: string;
}

export type ChatTheaterPlaybackRequest =
  | {
      mode: 'highlight';
      kind: ChatTheaterConvKind;
      conv: string;
      startTime: number;
      endTime: number;
      clip?: ChatTheaterHighlightClip;
    }
  | {
      mode: 'selection';
      kind: ChatTheaterConvKind;
      conv: string;
      msgIds: string[];
    };

export function conversationToTheaterTarget(
  conversation: Conversation | null | undefined,
): ChatTheaterTarget | null {
  if (!conversation || conversation.generated) return null;
  if (conversation.type === 'group') {
    return {
      kind: 'group',
      conv: conversation.group.id,
      title: conversation.group.name || `群聊 ${conversation.group.id}`,
    };
  }
  if (conversation.type === 'direct') {
    return {
      kind: 'c2c',
      conv: conversation.id,
      title: conversation.otherUser.displayName || conversation.id,
    };
  }
  return null;
}

export interface ChatTheaterController {
  open: boolean;
  target: ChatTheaterTarget | null;
  viewMode: TheaterViewMode;
  rangePresetId: (typeof THEATER_RANGE_PRESETS)[number]['id'];
  privacyMode: TheaterPrivacyMode;
  antiRecallEasterEgg: boolean;
  playbackRequest: ChatTheaterPlaybackRequest | null;
  highlightsQuery: {
    data: import('./types').DetectHighlightsResult | undefined;
    isLoading: boolean;
    isFetching: boolean;
    error: { message?: string } | null;
    refetch: () => void;
  };
  packetQuery: {
    data: import('./types').TheaterPacket | undefined;
    isLoading: boolean;
    isFetching: boolean;
    error: { message?: string } | null;
    refetch: () => void;
  };
  openHighlights: (overrideTarget?: ChatTheaterTarget) => void;
  openFromSelection: (msgIds: string[], overrideTarget?: ChatTheaterTarget) => void;
  openClip: (clip: ChatTheaterHighlightClip) => void;
  backToHighlights: () => void;
  close: () => void;
  setRangePresetId: (id: (typeof THEATER_RANGE_PRESETS)[number]['id']) => void;
  setPrivacyMode: (mode: TheaterPrivacyMode) => void;
  setAntiRecallEasterEgg: (enabled: boolean) => void;
}

/**
 * 封装聊天实况剧场的全部弹窗状态与查询，宿主仅保留极薄挂载钩子。
 */
export function useChatTheater(
  conversation: Conversation | null | undefined,
): ChatTheaterController {
  const defaultTarget = conversationToTheaterTarget(conversation);
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState<ChatTheaterTarget | null>(null);
  const [viewMode, setViewMode] = useState<TheaterViewMode>('highlights');
  const [rangePresetId, setRangePresetId] =
    useState<(typeof THEATER_RANGE_PRESETS)[number]['id']>('90d');
  // 默认原样回放；防撤回彩蛋默认开启。
  const [privacyMode, setPrivacyMode] = useState<TheaterPrivacyMode>('original');
  const [antiRecallEasterEgg, setAntiRecallEasterEgg] = useState(true);
  const [playbackRequest, setPlaybackRequest] = useState<ChatTheaterPlaybackRequest | null>(null);

  // 切换会话时自动关闭旧会话的剧场，避免串场。
  useEffect(() => {
    setOpen(false);
    setPlaybackRequest(null);
  }, [conversation?.id]);

  const activeTarget = target ?? defaultTarget;
  const activePreset =
    THEATER_RANGE_PRESETS.find((p) => p.id === rangePresetId) ?? THEATER_RANGE_PRESETS[2]!;

  const highlightsRaw = trpc.account.chatTheater?.detectHighlights?.useQuery(
    {
      kind: activeTarget?.kind ?? 'group',
      conv: activeTarget?.conv ?? '',
      windowDays: activePreset.windowDays,
      maxClips: 12,
    },
    {
      enabled: open && viewMode === 'highlights' && Boolean(activeTarget?.conv),
      refetchOnWindowFocus: false,
      staleTime: 60_000,
    },
  );

  const packetInput =
    playbackRequest?.mode === 'highlight'
      ? {
          mode: 'highlight' as const,
          kind: playbackRequest.kind,
          conv: playbackRequest.conv,
          startTime: playbackRequest.startTime,
          endTime: playbackRequest.endTime,
          maxMessages: 300,
        }
      : playbackRequest?.mode === 'selection'
        ? {
            mode: 'selection' as const,
            kind: playbackRequest.kind,
            conv: playbackRequest.conv,
            msgIds: playbackRequest.msgIds,
          }
        : {
            mode: 'highlight' as const,
            kind: 'group' as const,
            conv: '',
            startTime: 0,
            endTime: 1,
          };

  const packetRaw = trpc.account.chatTheater?.getPlaybackPacket?.useQuery(packetInput, {
    enabled: open && viewMode === 'stage' && Boolean(playbackRequest),
    refetchOnWindowFocus: false,
    staleTime: 60_000,
  });

  const openHighlights = useCallback(
    (overrideTarget?: ChatTheaterTarget) => {
      const resolved = overrideTarget ?? defaultTarget;
      if (!resolved) return;
      setTarget(resolved);
      setViewMode('highlights');
      setPlaybackRequest(null);
      setPrivacyMode('original');
      setOpen(true);
    },
    [defaultTarget],
  );

  const openFromSelection = useCallback(
    (msgIds: string[], overrideTarget?: ChatTheaterTarget) => {
      const resolved = overrideTarget ?? defaultTarget;
      const cleanIds = [...new Set(msgIds.map((id) => id.trim()).filter(Boolean))];
      if (!resolved || cleanIds.length === 0) return;
      setTarget(resolved);
      setViewMode('stage');
      setPrivacyMode('original');
      setPlaybackRequest({
        mode: 'selection',
        kind: resolved.kind,
        conv: resolved.conv,
        msgIds: cleanIds,
      });
      setOpen(true);
    },
    [defaultTarget],
  );

  const openClip = useCallback(
    (clip: ChatTheaterHighlightClip) => {
      if (!activeTarget) return;
      setViewMode('stage');
      setPlaybackRequest({
        mode: 'highlight',
        kind: activeTarget.kind,
        conv: activeTarget.conv,
        startTime: clip.startTime,
        endTime: clip.endTime,
        clip,
      });
    },
    [activeTarget],
  );

  const backToHighlights = useCallback(() => {
    setViewMode('highlights');
  }, []);

  const close = useCallback(() => {
    setOpen(false);
  }, []);

  return {
    open,
    target: activeTarget,
    viewMode,
    rangePresetId,
    privacyMode,
    antiRecallEasterEgg,
    playbackRequest,
    highlightsQuery: {
      data: highlightsRaw?.data,
      isLoading: Boolean(highlightsRaw?.isLoading),
      isFetching: Boolean(highlightsRaw?.isFetching),
      error: highlightsRaw?.error ?? null,
      refetch: () => {
        void highlightsRaw?.refetch?.();
      },
    },
    packetQuery: {
      data: packetRaw?.data,
      isLoading: Boolean(packetRaw?.isLoading),
      isFetching: Boolean(packetRaw?.isFetching),
      error: packetRaw?.error ?? null,
      refetch: () => {
        void packetRaw?.refetch?.();
      },
    },
    openHighlights,
    openFromSelection,
    openClip,
    backToHighlights,
    close,
    setRangePresetId,
    setPrivacyMode,
    setAntiRecallEasterEgg,
  };
}
