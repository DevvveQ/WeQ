import {
  Fragment,
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from 'react';
import { GitCompareArrows, X } from 'lucide-react';
import type {
  CompareForwardWithLocalResult,
  ForwardLocalDiffItem,
  ForwardSourceNodeAnchor,
  ForwardSourceResolution,
  ForwardSupplementRecord,
  OmittedContextGap,
  OmittedContextSummaryResult,
} from '@weq/service';
import { useSurfaceRemovalFade } from '../hooks/useSurfaceRemovalFade';
import { client } from '../trpc/client';
import { LoadingIndicator } from './LoadingIndicator';
import { QqMessageContent } from './QqMessageContent';
import {
  ConvContext,
  ForwardCarrierContext,
  ForwardKindContext,
  type ForwardCarrier,
} from '../state/messageContext';
import { MessageRow } from '../im-template/template/messageRow';
import type { MessageRenderer } from '../im-template/template/messageRenderers';
import { grayTipOf } from '../im-template/template/messageRow.shared';
import { MessageTimeDivider } from '../im-template/template/messageTime';
import {
  accountBinding,
  preferenceValue,
  useClientPreferences,
  usePreferenceValue,
} from '../lib/clientPreferences';
import { hasActiveModal, OverlayLayerContext } from '../lib/overlayStack';
import { useSurfaceEscape } from '../lib/surfaceEscape';
import type { Conversation, Message, User } from '../im-template/template/types';
import { visibleViewport } from '../lib/visibleViewport';
import { ChatMediaGallery } from './ChatMediaGallery';
import {
  ForwardRecordList,
  type ForwardActions,
  type ForwardQ4ContextProps,
} from './ForwardRecordList';
import { ForwardSourceBar } from './ForwardSourceBar';
import { locateForwardSourceMessage } from './ForwardSourceBar.shared';
import { ForwardOmittedContextDivider } from './ForwardOmittedContextDivider';
import {
  INITIAL_OMITTED_GAP_STATE,
  mergeOmittedContextPage,
  type OmittedGapUiState,
} from './ForwardOmittedContextDivider.shared';
import { ForwardLocalDiffModal } from './ForwardLocalDiffModal';
import { forwardDiffRowBadgeLabel, forwardSyntheticNotice } from './ForwardLocalDiffModal.shared';
import { ForwardSupplementDialog } from './ForwardSupplementDialog';
import {
  FORWARD_SUPPLEMENT_CHANGED_EVENT,
  type ForwardSupplementChangedDetail,
} from '../lib/forwardSupplementUi';
import {
  forwardAuthorIsSelf,
  forwardEntries,
  forwardMessage,
  forwardRecordTarget,
  forwardSanitizationNotice,
  forwardSenderAvatar,
  forwardSenderName,
  forwardSenderRealUid,
  forwardSenderRealUin,
  forwardSnapshotConversation,
  isSanitizedForwardSender,
  type ForwardEntry,
} from '../lib/forwardRecordActions';
import { textMarkdownKey } from '../state/textMarkdown';
import { revealTimelineMessage } from '../lib/timelineViewport';

import {
  useForwardStore,
  ForwardParentContext,
  ForwardLayerRevisionContext,
  takeForwardReturnFocus,
  WINDOW_WIDTH,
  WINDOW_HEIGHT,
  forwardWindowStyle,
  type ForwardWindowState,
  type ForwardRecordWire,
} from '../state/forwardWindow';
import '../styles/forward-records.css';

// ---- helpers -------------------------------------------------------------

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(Math.max(v, lo), hi);
}

/**
 * 转发窗口里给灰条组件用的最小会话上下文。
 *
 * 灰条（撤回 / 戳一戳 / 群提示 / XML 提示）优先按 `conversation.members` 把 uid 解析
 * 成昵称；转发窗口没有成员表，于是它们退回灰条自带的 nick 字段 —— 这正是主面板在
 * 「成员不在已加载分页里」时的同一条退路。这里给一个空成员的会话对象即可让类型与
 * 分支都成立，不会凭空造出假名字。
 */
const EMPTY_VIEWER: User = {
  id: '',
  identityLabel: 'UID',
  identityValue: '',
  username: '',
  displayName: '',
  avatarUrl: null,
};

function forwardGrayTipConversation(kind: 'c2c' | 'group'): Conversation {
  const base = {
    id: '',
    updatedAt: '',
    lastMessage: null,
    members: [] as unknown[],
    preference: { pinned: false, muted: false, blocked: false },
    unreadCount: 0,
  };
  if (kind === 'group') {
    return {
      ...base,
      type: 'group',
      group: {
        id: '',
        name: '',
        identityLabel: 'Group',
        identityValue: '',
        avatarUrl: null,
        announcement: null,
        memberCount: 0,
        role: 'member',
      },
      otherUser: null,
    } as unknown as Conversation;
  }
  return {
    ...base,
    type: 'direct',
    otherUser: {
      id: '',
      identityLabel: 'UID',
      identityValue: '',
      username: '',
      displayName: '',
      avatarUrl: null,
    },
    group: null,
  } as unknown as Conversation;
}

// ---- single window -------------------------------------------------------

function ForwardWindowFrame({
  win,
  actions,
  viewer,
}: {
  win: ForwardWindowState;
  actions?: ForwardActions;
  viewer?: User;
}): ReactElement {
  const close = useForwardStore((s) => s.close);
  const bringToFront = useForwardStore((s) => s.bringToFront);
  const move = useForwardStore((s) => s.move);
  const setRecords = useForwardStore((s) => s.setRecords);
  const setError = useForwardStore((s) => s.setError);
  const surface = useRef<HTMLElement>(null);
  const canShowExit = useCallback(
    () => !useForwardStore.getState().windows.some(({ id }) => id === win.id),
    [win.id],
  );
  useSurfaceRemovalFade(surface, { pinToViewport: true, canShow: canShowExit });
  const dismissBody = useRef<(() => boolean) | null>(null);
  const [viewport, setViewport] = useState(() => visibleViewport());
  useEffect(() => {
    const update = () => setViewport(visibleViewport());
    window.addEventListener('resize', update);
    window.visualViewport?.addEventListener('resize', update);
    window.visualViewport?.addEventListener('scroll', update);
    return () => {
      window.removeEventListener('resize', update);
      window.visualViewport?.removeEventListener('resize', update);
      window.visualViewport?.removeEventListener('scroll', update);
    };
  }, []);
  const scope = useContext(OverlayLayerContext);
  const syncedRevision = useContext(ForwardLayerRevisionContext);
  const initialZ = useRef(win.z).current;
  const layerReady = syncedRevision === undefined || syncedRevision >= initialZ;
  useSurfaceEscape(
    surface,
    () => {
      if (!dismissBody.current?.()) close(win.id);
    },
    layerReady,
    false,
    100,
    scope,
    false,
    { initialReturnFocus: () => takeForwardReturnFocus(win.id) },
  );

  // Initial fetch — only when no payload was injected up-front.
  useEffect(() => {
    if (win.records !== null) return;
    let cancelled = false;
    client.account.getForwardMessages
      .query({
        kind: win.kind,
        msgId: win.parentId ? 'forward-child' : win.msgId || 'forward-card',
        ...(win.resId ? { resId: win.resId } : {}),
      })
      .then((records) => {
        if (cancelled) return;
        setRecords(win.id, records as ForwardRecordWire[]);
      })
      .catch((err) => {
        if (cancelled) return;
        console.error('[forward] getForwardMessages failed', err);
        setError(win.id, (err as Error)?.message || 'Failed to load forward');
      });
    return () => {
      cancelled = true;
    };
    // We intentionally depend only on the identity — the rest of the state is
    // mutated by the very setters we call from here.
  }, [win.id, win.kind, win.msgId, win.resId, win.records, win.parentId, setRecords, setError]);

  // Drag — only the header is a handle. Capture the pointer on the header so a
  // fast drag past the window edge keeps tracking instead of stalling on the
  // viewport background. The window is clamped to the viewport on every move.
  const dragStateRef = useRef<{
    startX: number;
    startY: number;
    originX: number;
    originY: number;
  } | null>(null);

  const onHeaderPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>): void => {
      // Ignore drags that start on the close button or any nested control.
      const target = event.target as HTMLElement;
      if (target.closest('button')) return;

      dragStateRef.current = {
        startX: event.clientX,
        startY: event.clientY,
        originX: win.x,
        originY: win.y,
      };
      event.currentTarget.setPointerCapture(event.pointerId);
    },
    [win.x, win.y],
  );

  const onHeaderPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>): void => {
      const drag = dragStateRef.current;
      if (!drag) return;
      const dx = event.clientX - drag.startX;
      const dy = event.clientY - drag.startY;
      const bounds = visibleViewport();
      const width = Math.min(WINDOW_WIDTH, bounds.width - 16);
      const height = Math.min(WINDOW_HEIGHT, bounds.height - 16);
      move(
        win.id,
        clamp(drag.originX + dx, bounds.left + 8, bounds.left + bounds.width - width - 8),
        clamp(drag.originY + dy, bounds.top + 8, bounds.top + bounds.height - height - 8),
      );
    },
    [move, win.id],
  );

  const onHeaderPointerUp = useCallback((event: ReactPointerEvent<HTMLDivElement>): void => {
    dragStateRef.current = null;
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      /* already released */
    }
  }, []);

  // 占位和正文共用 left/top 布局，正文就绪后不重新播放入场动画或改变位置。
  const style: CSSProperties = useMemo(() => forwardWindowStyle(win, viewport), [win, viewport]);

  // 转发窗口不在聊天区的消息 provider 内——
  // 这里补上，否则窗口里的视频/文件下载既不知道群号也不知道自己是转发内容。
  const carrier = useMemo(
    (): ForwardCarrier => ({ msgId: win.rootMsgId, kind: win.kind, resId: win.resId }),
    [win.rootMsgId, win.kind, win.resId],
  );
  const groupMessages = useClientPreferences(() => preferenceValue('groupConsecutiveMessages'));
  const globalShowOmitted = usePreferenceValue('showForwardOmittedContext');
  const showDeletedMessages = usePreferenceValue('showDeletedInRegularView');
  const effectiveBinding = actions?.binding ?? accountBinding();
  const bindingUin = effectiveBinding?.expectedAccountUin;
  const bindingConfigId = effectiveBinding?.expectedAccountConfigId;
  const requestBinding = useMemo(
    () =>
      bindingUin || bindingConfigId
        ? {
            ...(bindingUin ? { expectedAccountUin: bindingUin } : {}),
            ...(bindingConfigId ? { expectedAccountConfigId: bindingConfigId } : {}),
          }
        : undefined,
    [bindingUin, bindingConfigId],
  );
  const subPathKey = win.subPath?.length ? win.subPath.join(',') : '';
  const hasRecords = Boolean(win.records && win.records.length > 0 && !win.loading && !win.error);
  const numericRootMsgId = /^\d+$/.test(win.rootMsgId) ? win.rootMsgId : undefined;
  const canQuerySource = hasRecords && Boolean(numericRootMsgId || win.resId);

  const [sourceResolution, setSourceResolution] = useState<ForwardSourceResolution | null>(null);
  const [compareResult, setCompareResult] = useState<CompareForwardWithLocalResult | null>(null);
  const [omittedSummary, setOmittedSummary] = useState<OmittedContextSummaryResult | null>(null);
  const [existingSupplements, setExistingSupplements] = useState<ForwardSupplementRecord[]>([]);
  const [omittedOverride, setOmittedOverride] = useState<boolean | null>(null);
  const [gapStates, setGapStates] = useState<Record<string, OmittedGapUiState>>({});
  const [diffModalIndex, setDiffModalIndex] = useState<number | null>(null);
  const [supplementOpen, setSupplementOpen] = useState(false);
  const [supplementRefreshTick, setSupplementRefreshTick] = useState(0);
  const gapControllersRef = useRef(new Map<string, AbortController>());

  const abortAllGapControllers = useCallback(() => {
    for (const controller of gapControllersRef.current.values()) controller.abort();
    gapControllersRef.current.clear();
  }, []);
  useEffect(() => abortAllGapControllers, [abortAllGapControllers]);

  // 1. 异步只读来源识别（不阻塞转发首屏展示，关窗或切层时自动 AbortSignal 取消）。
  useEffect(() => {
    setSourceResolution(null);
    setCompareResult(null);
    setOmittedSummary(null);
    setExistingSupplements([]);
    setGapStates({});
    abortAllGapControllers();
    if (!canQuerySource) return;
    const resolveFn = client.forwardSource?.resolve?.query;
    if (!resolveFn) return;
    const controller = new AbortController();
    const parsedSubPath = subPathKey ? subPathKey.split(',').map(Number) : undefined;
    resolveFn(
      {
        ...(requestBinding ?? {}),
        kind: win.kind,
        ...(numericRootMsgId ? { msgId: numericRootMsgId } : {}),
        ...(parsedSubPath ? { subPath: parsedSubPath } : {}),
        ...(win.resId ? { resId: win.resId } : {}),
        ...(win.conv ? { outerConvId: win.conv } : {}),
        showDeletedMessages,
      },
      { signal: controller.signal },
    )
      .then((res) => {
        if (!controller.signal.aborted) setSourceResolution(res);
      })
      .catch(() => {
        /* 静默降级：不干扰原生转发窗口 */
      });
    return () => controller.abort();
  }, [
    canQuerySource,
    requestBinding,
    win.kind,
    numericRootMsgId,
    subPathKey,
    win.resId,
    win.conv,
    showDeletedMessages,
    abortAllGapControllers,
  ]);

  const verifiedSource =
    sourceResolution?.status === 'verified' &&
    sourceResolution.source &&
    !sourceResolution.source.hiddenProtected &&
    sourceResolution.source.convId &&
    sourceResolution.source.seqVerified !== false
      ? sourceResolution.source
      : null;

  // 2. 异步只读本地记录差异比对（verified 非隐藏会话比对本地，unmatched 仅做内存合成指纹判定）。
  useEffect(() => {
    if (!canQuerySource || !sourceResolution) return;
    if (sourceResolution.status === 'verified' && !verifiedSource) return;
    if (sourceResolution.status !== 'verified' && sourceResolution.status !== 'unmatched') return;
    const compareFn = client.forwardSource?.compareLocal?.query;
    if (!compareFn) return;
    const controller = new AbortController();
    const parsedSubPath = subPathKey ? subPathKey.split(',').map(Number) : undefined;
    compareFn(
      {
        ...(requestBinding ?? {}),
        ...(verifiedSource
          ? { sourceKind: verifiedSource.kind, sourceConvId: verifiedSource.convId }
          : {}),
        forwardKind: win.kind,
        ...(numericRootMsgId ? { forwardMsgId: numericRootMsgId } : {}),
        ...(parsedSubPath ? { subPath: parsedSubPath } : {}),
        ...(win.resId ? { resId: win.resId } : {}),
        showDeletedMessages,
      },
      { signal: controller.signal },
    )
      .then((res) => {
        if (!controller.signal.aborted) setCompareResult(res);
      })
      .catch(() => {
        /* 比对失败静默降级 */
      });
    return () => controller.abort();
  }, [
    canQuerySource,
    sourceResolution,
    verifiedSource,
    requestBinding,
    win.kind,
    numericRootMsgId,
    subPathKey,
    win.resId,
    showDeletedMessages,
  ]);

  // 3. 来源已验且非隐藏时，异步只读拉取省略上下文摘要（含 missingLocalNodes）与已补全列表。
  useEffect(() => {
    setOmittedSummary(null);
    setGapStates({});
    abortAllGapControllers();
    if (!canQuerySource || !verifiedSource) return;
    const summaryFn = client.forwardSource?.omittedSummary?.query;
    if (!summaryFn) return;
    const controller = new AbortController();
    const parsedSubPath = subPathKey ? subPathKey.split(',').map(Number) : undefined;
    summaryFn(
      {
        ...(requestBinding ?? {}),
        sourceKind: verifiedSource.kind,
        sourceConvId: verifiedSource.convId,
        forwardKind: win.kind,
        ...(numericRootMsgId ? { forwardMsgId: numericRootMsgId } : {}),
        ...(parsedSubPath ? { subPath: parsedSubPath } : {}),
        ...(win.resId ? { resId: win.resId } : {}),
        showDeletedMessages,
        includeBoundaries: true,
      },
      { signal: controller.signal },
    )
      .then((res) => {
        if (!controller.signal.aborted) setOmittedSummary(res);
      })
      .catch(() => {
        /* 摘要失败静默降级 */
      });
    return () => controller.abort();
  }, [
    canQuerySource,
    verifiedSource,
    requestBinding,
    win.kind,
    numericRootMsgId,
    subPathKey,
    win.resId,
    showDeletedMessages,
    abortAllGapControllers,
  ]);

  // 嵌套子转发按 subPath 区分 sourceForwardMsgId，避免与根转发或其他嵌套层互相串扰。
  const baseForwardMsgId = win.rootMsgId || win.msgId;
  const sourceForwardMsgId =
    baseForwardMsgId && subPathKey ? `${baseForwardMsgId}:sub:${subPathKey}` : baseForwardMsgId;
  const supplementScopeKey = verifiedSource
    ? `${verifiedSource.kind}:${verifiedSource.convId}:${sourceForwardMsgId}`
    : '';
  const prevSupplementScopeRef = useRef('');
  useEffect(() => {
    if (prevSupplementScopeRef.current !== supplementScopeKey) {
      prevSupplementScopeRef.current = supplementScopeKey;
      setExistingSupplements([]);
    }
    if (!verifiedSource || !sourceForwardMsgId) return;
    const listFn = client.forwardSupplement?.list?.query;
    if (!listFn) return;
    const controller = new AbortController();
    listFn(
      {
        ...(requestBinding ?? {}),
        kind: verifiedSource.kind,
        convId: verifiedSource.convId,
        sourceForwardMsgId,
      },
      { signal: controller.signal },
    )
      .then((res) => {
        if (!controller.signal.aborted) setExistingSupplements(res.items);
      })
      .catch(() => {
        /* 查询失败静默降级 */
      });
    return () => controller.abort();
  }, [
    supplementScopeKey,
    verifiedSource,
    sourceForwardMsgId,
    requestBinding,
    supplementRefreshTick,
  ]);

  useEffect(() => {
    if (!verifiedSource || !sourceForwardMsgId) return;
    const onSupplementChanged = (event: Event) => {
      const detail = (event as CustomEvent<ForwardSupplementChangedDetail | undefined>).detail;
      if (detail?.kind && detail.kind !== verifiedSource.kind) return;
      if (detail?.convId && detail.convId !== verifiedSource.convId) return;
      if (detail?.sourceForwardMsgId && detail.sourceForwardMsgId !== sourceForwardMsgId) return;
      setSupplementRefreshTick((tick) => tick + 1);
    };
    window.addEventListener(FORWARD_SUPPLEMENT_CHANGED_EVENT, onSupplementChanged);
    return () => window.removeEventListener(FORWARD_SUPPLEMENT_CHANGED_EVENT, onSupplementChanged);
  }, [verifiedSource, sourceForwardMsgId]);

  const showOmittedContext = Boolean(
    verifiedSource && !omittedSummary?.hiddenBlocked && (omittedOverride ?? globalShowOmitted),
  );

  const toggleOmittedContext = useCallback(() => {
    setOmittedOverride((prev) => !(prev ?? globalShowOmitted));
  }, [globalShowOmitted]);

  const fetchOmittedGapPage = useCallback(
    (gap: OmittedContextGap, append: boolean) => {
      if (!verifiedSource || omittedSummary?.hiddenBlocked) return;
      const pageFn = client.forwardSource?.omittedPage?.query;
      if (!pageFn) return;
      const prev = gapStates[gap.gapId];
      if (!append && prev && prev.items.length > 0 && !prev.error) {
        setGapStates((current) => ({
          ...current,
          [gap.gapId]: { ...prev, expanded: true },
        }));
        return;
      }
      gapControllersRef.current.get(gap.gapId)?.abort();
      const controller = new AbortController();
      gapControllersRef.current.set(gap.gapId, controller);
      setGapStates((current) => {
        const base = current[gap.gapId] ?? INITIAL_OMITTED_GAP_STATE;
        return {
          ...current,
          [gap.gapId]: {
            ...base,
            expanded: true,
            loading: !append,
            loadingMore: append,
            error: null,
          },
        };
      });
      pageFn(
        {
          ...(requestBinding ?? {}),
          sourceKind: verifiedSource.kind,
          sourceConvId: verifiedSource.convId,
          position: gap.position,
          range: gap.range,
          excludeMsgIds: omittedSummary?.matchedLocalMsgIds,
          ...(append && prev?.nextCursor ? { cursor: prev.nextCursor } : {}),
          limit: 20,
          showDeletedMessages,
        },
        { signal: controller.signal },
      )
        .then((page) => {
          if (controller.signal.aborted) return;
          if (page.hiddenBlocked) {
            setGapStates((current) => ({
              ...current,
              [gap.gapId]: {
                ...INITIAL_OMITTED_GAP_STATE,
                expanded: false,
              },
            }));
            return;
          }
          setGapStates((current) => ({
            ...current,
            [gap.gapId]: mergeOmittedContextPage(current[gap.gapId], page, append),
          }));
        })
        .catch((err) => {
          if (controller.signal.aborted) return;
          setGapStates((current) => {
            const base = current[gap.gapId] ?? INITIAL_OMITTED_GAP_STATE;
            return {
              ...current,
              [gap.gapId]: {
                ...base,
                expanded: true,
                loading: false,
                loadingMore: false,
                error: err instanceof Error ? err.message : String(err),
              },
            };
          });
        })
        .finally(() => {
          if (gapControllersRef.current.get(gap.gapId) === controller) {
            gapControllersRef.current.delete(gap.gapId);
          }
        });
    },
    [verifiedSource, omittedSummary, gapStates, requestBinding, showDeletedMessages],
  );

  const handleExpandGap = useCallback(
    (gap: OmittedContextGap) => fetchOmittedGapPage(gap, false),
    [fetchOmittedGapPage],
  );
  const handleLoadMoreGap = useCallback(
    (gap: OmittedContextGap) => fetchOmittedGapPage(gap, true),
    [fetchOmittedGapPage],
  );
  const handleCollapseGap = useCallback((gapId: string) => {
    gapControllersRef.current.get(gapId)?.abort();
    gapControllersRef.current.delete(gapId);
    setGapStates((current) => {
      const prev = current[gapId];
      if (!prev) return current;
      return {
        ...current,
        [gapId]: { ...prev, expanded: false, loading: false, loadingMore: false },
      };
    });
  }, []);

  const handleJumpToVerifiedSource = useCallback(
    (anchor?: { msgId?: string; msgSeq?: string }) => {
      if (!verifiedSource) return;
      const targetAnchor = anchor ?? verifiedSource.anchor ?? {};
      locateForwardSourceMessage(
        verifiedSource.kind,
        verifiedSource.convId,
        targetAnchor,
        effectiveBinding,
      );
    },
    [verifiedSource, effectiveBinding],
  );

  const handleLocateNodeAnchor = useCallback(
    (anchor: ForwardSourceNodeAnchor) => {
      locateForwardSourceMessage(
        anchor.kind,
        anchor.convId,
        { msgId: anchor.msgId, msgSeq: anchor.msgSeq },
        effectiveBinding,
      );
    },
    [effectiveBinding],
  );

  const syntheticNotice = useMemo(() => forwardSyntheticNotice(compareResult), [compareResult]);
  const diffs = useMemo(() => compareResult?.diffs ?? [], [compareResult]);
  const omittedGaps = useMemo(
    () => (omittedSummary && !omittedSummary.hiddenBlocked ? omittedSummary.gaps : []),
    [omittedSummary],
  );
  const missingLocalNodes = useMemo(
    () => (omittedSummary && !omittedSummary.hiddenBlocked ? omittedSummary.missingLocalNodes : []),
    [omittedSummary],
  );
  const canOpenSupplement = Boolean(
    verifiedSource &&
      (win.kind === 'group' || win.kind === 'c2c') &&
      sourceForwardMsgId &&
      (missingLocalNodes.length > 0 || existingSupplements.length > 0),
  );

  const q4 = useMemo<ForwardQ4ContextProps>(
    () => ({
      sourceResolution,
      syntheticNotice,
      showOmittedContext,
      omittedGaps,
      gapStates,
      onExpandGap: handleExpandGap,
      onCollapseGap: handleCollapseGap,
      onLoadMoreGap: handleLoadMoreGap,
      onJumpToSource: verifiedSource ? handleJumpToVerifiedSource : undefined,
      onLocateNodeAnchor: handleLocateNodeAnchor,
      diffs,
      onOpenDiffAt: (diffIndex: number) => setDiffModalIndex(diffIndex),
    }),
    [
      sourceResolution,
      syntheticNotice,
      showOmittedContext,
      omittedGaps,
      gapStates,
      handleExpandGap,
      handleCollapseGap,
      handleLoadMoreGap,
      verifiedSource,
      handleJumpToVerifiedSource,
      handleLocateNodeAnchor,
      diffs,
    ],
  );

  const entries = useMemo(
    () => forwardEntries({ id: win.id, records: win.records }, groupMessages),
    [win.id, win.records, groupMessages],
  );
  const galleryMessages = useMemo(
    () =>
      entries.map(({ id, record }) => ({
        ...record,
        key: id,
        msgSeq: record.msgSeq === undefined ? undefined : String(record.msgSeq),
        sendTime: record.sendTime ?? '0',
      })),
    [entries],
  );

  return (
    <section
      ref={surface}
      tabIndex={-1}
      className="weq-forward-window"
      style={style}
      role="dialog"
      aria-label={win.title}
      onPointerDownCapture={(event) => {
        if (
          !hasActiveModal(event.currentTarget.ownerDocument) &&
          event.currentTarget.contains(event.target as Node)
        )
          bringToFront(win.id);
      }}
    >
      <header
        className="weq-forward-header"
        onPointerDown={onHeaderPointerDown}
        onPointerMove={onHeaderPointerMove}
        onPointerUp={onHeaderPointerUp}
        onPointerCancel={onHeaderPointerUp}
      >
        <div className="weq-forward-title" title={win.title}>
          {win.title}
        </div>
        <button
          type="button"
          className="weq-forward-close"
          aria-label="关闭"
          title="关闭"
          onClick={() => close(win.id)}
        >
          <X size={16} strokeWidth={1.9} />
        </button>
      </header>
      <ForwardSourceBar
        resolution={sourceResolution}
        binding={effectiveBinding}
        showOmittedContext={showOmittedContext}
        omittedGapCount={omittedGaps.length}
        onToggleOmittedContext={verifiedSource ? toggleOmittedContext : undefined}
        diffCount={diffs.length}
        onOpenDiff={diffs.length > 0 ? () => setDiffModalIndex(0) : undefined}
        missingLocalCount={missingLocalNodes.length}
        existingSupplementCount={existingSupplements.length}
        onOpenSupplement={canOpenSupplement ? () => setSupplementOpen(true) : undefined}
      />
      <ForwardParentContext.Provider value={win.id}>
        <ForwardKindContext.Provider value={win.kind}>
          <ConvContext.Provider value={win.conv}>
            <ForwardCarrierContext.Provider value={carrier}>
              <ChatMediaGallery
                scopeKey={String(win.id)}
                conv={win.conv}
                kind={win.kind === 'group' ? 'group' : 'c2c'}
                carrier={carrier}
                messages={galleryMessages}
              >
                <ForwardScroll
                  win={win}
                  entries={entries}
                  actions={actions}
                  viewer={viewer}
                  groupMessages={groupMessages}
                  q4={q4}
                  dismissRef={dismissBody}
                  surfaceRef={surface}
                />
              </ChatMediaGallery>
            </ForwardCarrierContext.Provider>
          </ConvContext.Provider>
        </ForwardKindContext.Provider>
      </ForwardParentContext.Provider>
      {diffModalIndex !== null && diffs.length > 0 ? (
        <ForwardLocalDiffModal
          diffs={diffs}
          initialIndex={diffModalIndex}
          sourceKind={verifiedSource?.kind}
          sourceConvId={verifiedSource?.convId}
          onJumpToLocal={verifiedSource ? handleJumpToVerifiedSource : undefined}
          onClose={() => setDiffModalIndex(null)}
        />
      ) : null}
      {supplementOpen && verifiedSource && (win.kind === 'group' || win.kind === 'c2c') ? (
        <ForwardSupplementDialog
          binding={effectiveBinding}
          targetKind={verifiedSource.kind}
          targetConvId={verifiedSource.convId}
          targetDisplayName={
            verifiedSource.displayName || (verifiedSource.kind === 'group' ? '群聊' : '私聊')
          }
          sourceForwardKind={win.kind}
          sourceForwardMsgId={sourceForwardMsgId}
          sourceForwardConvId={win.conv || verifiedSource.convId}
          missingLocalNodes={missingLocalNodes}
          existingSupplements={existingSupplements}
          onMutated={(next) => setExistingSupplements(next)}
          onClose={() => setSupplementOpen(false)}
        />
      ) : null}
    </section>
  );
}

function ForwardScroll({
  win,
  entries,
  actions,
  viewer,
  groupMessages,
  q4,
  dismissRef,
  surfaceRef,
}: {
  win: ForwardWindowState;
  entries: ForwardEntry[];
  actions?: ForwardActions;
  viewer?: User;
  groupMessages: boolean;
  q4?: ForwardQ4ContextProps;
  dismissRef: { current: (() => boolean) | null };
  surfaceRef: RefObject<HTMLElement | null>;
}): ReactElement {
  const sanitizationNotice = useMemo(() => forwardSanitizationNotice(entries), [entries]);
  const diffsByIndex = useMemo(() => {
    const map = new Map<number, { diff: ForwardLocalDiffItem; diffIndex: number }>();
    q4?.diffs.forEach((diff, diffIndex) => {
      if (!map.has(diff.recordIndex)) map.set(diff.recordIndex, { diff, diffIndex });
    });
    return map;
  }, [q4?.diffs]);
  const gapsBySlot = useMemo(() => {
    const beforeHead: OmittedContextGap[] = [];
    const afterTail: OmittedContextGap[] = [];
    const afterIndex = new Map<number, OmittedContextGap[]>();
    if (q4?.showOmittedContext) {
      for (const gap of q4.omittedGaps) {
        if (gap.position === 'before-head') beforeHead.push(gap);
        else if (gap.position === 'after-tail') afterTail.push(gap);
        else if (gap.afterRecordIndex !== undefined) {
          const list = afterIndex.get(gap.afterRecordIndex);
          if (list) list.push(gap);
          else afterIndex.set(gap.afterRecordIndex, [gap]);
        }
      }
    }
    return { beforeHead, afterTail, afterIndex };
  }, [q4?.showOmittedContext, q4?.omittedGaps]);

  if (win.loading) {
    return (
      <div className="weq-forward-body weq-forward-status">
        <LoadingIndicator />
      </div>
    );
  }
  if (win.error) {
    return (
      <div className="weq-forward-body weq-forward-status weq-forward-error">
        <span>加载失败：{win.error}</span>
      </div>
    );
  }
  if (entries.length === 0) {
    return (
      <div className="weq-forward-body weq-forward-status">
        <span>没有更多消息</span>
      </div>
    );
  }

  const renderRow = (
    entry: ForwardEntry,
    standalone = false,
    onOpenDeviceDetails?: (entry: ForwardEntry, message: Message) => void,
  ) => (
    <ForwardRow
      win={win}
      entry={entry}
      viewer={viewer}
      interactive={Boolean(actions)}
      standalone={standalone}
      surfaceRef={surfaceRef}
      onOpenDeviceDetails={onOpenDeviceDetails}
    />
  );
  if (actions)
    return (
      <ForwardRecordList
        win={win}
        entries={entries}
        actions={actions}
        groupMessages={groupMessages}
        q4={q4}
        renderRow={renderRow}
        dismissRef={dismissRef}
      />
    );
  return (
    <div className="weq-forward-body" data-forward-window-id={win.id}>
      {sanitizationNotice ? (
        <div className="weq-forward-sanitization-notice" role="note">
          {sanitizationNotice}
        </div>
      ) : null}
      {q4?.syntheticNotice ? (
        <div className="weq-forward-synthetic-notice" role="note">
          {q4.syntheticNotice}
        </div>
      ) : null}
      {gapsBySlot.beforeHead.map((gap) => (
        <ForwardOmittedContextDivider
          key={gap.gapId}
          gap={gap}
          state={q4?.gapStates[gap.gapId] ?? INITIAL_OMITTED_GAP_STATE}
          onExpand={(target) => q4?.onExpandGap(target)}
          onCollapse={(gapId) => q4?.onCollapseGap(gapId)}
          onLoadMore={(target) => q4?.onLoadMoreGap(target)}
          onJumpToSource={q4?.onJumpToSource}
        />
      ))}
      {entries.map((entry) => {
        const rowDiff = diffsByIndex.get(entry.index);
        const betweenGaps = gapsBySlot.afterIndex.get(entry.index) ?? [];
        return (
          <Fragment key={entry.id}>
            {entry.showTime ? <MessageTimeDivider value={entry.sendTimeMs} /> : null}
            {renderRow(entry)}
            {rowDiff && q4 ? (
              <div className="weq-forward-row-diff">
                <button
                  type="button"
                  className="weq-forward-row-diff-btn"
                  onClick={() => q4.onOpenDiffAt(rowDiff.diffIndex)}
                >
                  <GitCompareArrows size={12} strokeWidth={1.85} aria-hidden="true" />
                  <span>{forwardDiffRowBadgeLabel(rowDiff.diff)} · 比对</span>
                </button>
              </div>
            ) : null}
            {betweenGaps.map((gap) => (
              <ForwardOmittedContextDivider
                key={gap.gapId}
                gap={gap}
                state={q4?.gapStates[gap.gapId] ?? INITIAL_OMITTED_GAP_STATE}
                onExpand={(target) => q4?.onExpandGap(target)}
                onCollapse={(gapId) => q4?.onCollapseGap(gapId)}
                onLoadMore={(target) => q4?.onLoadMoreGap(target)}
                onJumpToSource={q4?.onJumpToSource}
              />
            ))}
          </Fragment>
        );
      })}
      {gapsBySlot.afterTail.map((gap) => (
        <ForwardOmittedContextDivider
          key={gap.gapId}
          gap={gap}
          state={q4?.gapStates[gap.gapId] ?? INITIAL_OMITTED_GAP_STATE}
          onExpand={(target) => q4?.onExpandGap(target)}
          onCollapse={(gapId) => q4?.onCollapseGap(gapId)}
          onLoadMore={(target) => q4?.onLoadMoreGap(target)}
          onJumpToSource={q4?.onJumpToSource}
        />
      ))}
    </div>
  );
}

const ForwardRow = memo(function ForwardRow({
  win,
  entry,
  viewer,
  interactive,
  standalone,
  surfaceRef,
  onOpenDeviceDetails,
}: {
  win: ForwardWindowState;
  entry: ForwardEntry;
  viewer?: User;
  interactive: boolean;
  standalone: boolean;
  surfaceRef: RefObject<HTMLElement | null>;
  onOpenDeviceDetails?: (entry: ForwardEntry, message: Message) => void;
}): ReactElement {
  const handleOpenDeviceDetails = useCallback(
    (msg: Message) => onOpenDeviceDetails?.(entry, msg),
    [onOpenDeviceDetails, entry],
  );
  const { record, sendTimeMs, reply } = entry;
  const replyTargetId = reply?.targetId;
  const kind: 'c2c' | 'group' = win.kind === 'group' ? 'group' : 'c2c';
  const isGray = Boolean(grayTipOf(record));
  const message = useMemo(
    () =>
      forwardMessage(
        {
          id: win.id,
          rootMsgId: win.rootMsgId,
          kind: win.kind,
          conv: win.conv,
          resId: win.resId,
        },
        entry,
      ),
    [win.id, win.rootMsgId, win.kind, win.conv, win.resId, entry],
  );
  const conversation = useMemo(
    () =>
      isGray
        ? forwardGrayTipConversation(kind)
        : forwardSnapshotConversation({ id: win.id, title: win.title, kind: win.kind }),
    [isGray, kind, win.id, win.title, win.kind],
  );
  // 灰条需要真实 viewer 以显示「你」；普通气泡按 forwardAuthorIsSelf 收敛，避免异常记录误判我方装扮。
  const rowUser =
    isGray || forwardAuthorIsSelf(record, viewer) ? (viewer ?? EMPTY_VIEWER) : EMPTY_VIEWER;
  const sanitizedSender = isSanitizedForwardSender(record);
  const profileUin = sanitizedSender ? undefined : forwardSenderRealUin(record);
  const profileIdentity = sanitizedSender ? '' : (forwardSenderRealUid(record) ?? profileUin ?? '');
  const profileTarget = useMemo(
    () =>
      profileIdentity
        ? {
            identity: profileIdentity,
            uin: profileUin,
            name: forwardSenderName(record),
            avatarUrl: forwardSenderAvatar(record),
          }
        : undefined,
    [profileIdentity, profileUin, record],
  );
  const renderers = useMemo<MessageRenderer[]>(
    () => [
      {
        id: 'forward-record',
        match: () => true,
        render: ({ mine: isMine, fontSize }) => (
          <QqMessageContent
            elements={record.elements}
            sendTimeMs={sendTimeMs}
            msgId={record.msgId || ''}
            fontSize={fontSize}
            isSender={isMine}
            // 外层会话只负责转发素材下载，不能用作原通话录音等操作的会话身份。
            conversation={{ id: '' }}
            galleryKey={entry.id}
            textMarkdownDisplayKey={textMarkdownKey({
              conversationId: `forward:${win.id}`,
              id: entry.id,
            })}
            forwardRecord={{
              target: forwardRecordTarget(entry),
              children: record.subMsgs,
              reply: reply && {
                senderName: reply.senderName,
                onJump: replyTargetId
                  ? () => {
                      const body =
                        surfaceRef.current?.querySelector<HTMLElement>('.weq-forward-body');
                      if (body) revealTimelineMessage(body, replyTargetId, true);
                    }
                  : undefined,
              },
            }}
          />
        ),
      },
    ],
    [entry, record, sendTimeMs, reply, replyTargetId, win.id, surfaceRef],
  );

  return (
    <MessageRow
      message={message}
      groupPosition={standalone ? undefined : entry.groupPosition}
      conversation={conversation}
      user={rowUser}
      sender={message.sender}
      renderers={renderers}
      alwaysShowTime={standalone}
      surface={standalone ? 'independent' : 'forward'}
      align="start"
      variant="compact"
      embeddedInItem={interactive}
      onOpenDeviceDetails={onOpenDeviceDetails ? handleOpenDeviceDetails : undefined}
      profileTarget={profileTarget}
      rowClassName="weq-forward-row"
      grayTipClassName="weq-forward-graytip"
      intentEnabled={interactive}
      intentAnalyzable={false}
    />
  );
});

export function ForwardWindowContent({
  windows,
  actions,
  viewer,
}: {
  windows: ForwardWindowState[];
  actions?: ForwardActions;
  viewer?: User;
}): ReactNode {
  return windows.map((win) => (
    <ForwardWindowFrame key={win.id} win={win} actions={actions} viewer={viewer} />
  ));
}
