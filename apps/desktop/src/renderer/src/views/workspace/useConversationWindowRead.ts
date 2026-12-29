import { PAGE_SIZE, GROUP_INITIAL_PAGE_SIZE, REFRESH_CAP } from './paging';
import { toMessageWire } from './messageProjection';
import type { MessageWire, ChatMsgWire } from './types';
import { useCallback, useEffect, useLayoutEffect, useReducer, useRef } from 'react';
import { IS_WEB } from '../../lib/target.shared';
import { unreadRequestBatches, type UnreadRequest } from '../../lib/unreadRequests';
import { timelineViewport } from '../../lib/timelineViewport';
import {
  measureMessagePhase,
  recordMessageCounter,
  recordMessagePhase,
} from '../../lib/messagePerformance';
import { isDatalineUid } from '@weq/codec';
import { mergeRoamingTimeline, timelineRowKey } from '../../../../shared/roaming_timeline';
import { useWebConnection } from '../../state/webConnection';
import { client } from '../../trpc/client';
import {
  conversationWindowKey,
  restorableConversationWindow,
} from '../../lib/conversationWindowCache';
import {
  isConversationPagingVisible,
  scheduleConversationPagingCheck,
} from '../../lib/conversationPaging';
import { loadConversationEntry, type EntryWindow } from '../../lib/conversationEntry';
import { isMobileNavigationBusy, waitForMobileNavigationIdle } from '../../lib/mobilePageLoading';
import { readCachedMessageWindow } from '../../lib/cachedMessageRead';
import { useQueryClient } from '@tanstack/react-query';
import {
  readRecentMessageCache,
  readRemoteRecentMessageWindow,
  rememberRecentMessageCache,
} from '../../lib/recentMessageCache';
import { remoteDataCacheOffline } from '../../lib/remoteDataCache';
import { mergeRefreshedWindow } from '../../lib/conversationRefresh';
import {
  atConversationBottom,
  atConversationReadingEnd,
  captureReadingPosition,
  restoreReadingPosition,
  restoreReadingPositionAfterPrepend,
  type ConversationReadingPosition,
} from '../../lib/conversationReadingPosition';
import { useConversationRecoveryPosition } from '../../hooks/useConversationRecoveryPosition';
import type { Conversation } from '../../im-template/template';
import type { MessageWindowState } from './useMessageWindowState';

type SelectionInput = { selectedUid: string | null; isDirect: boolean; isGroup: boolean };
type WindowSelectionInput = SelectionInput & {
  activeConversationId: string | null;
  selectedMessageWindowKey: string;
  messagesTabActive: boolean;
  resumeReadingPosition: boolean;
  onScopeChange: () => void;
};
type EntryInput = SelectionInput & {
  selectedConversation: Conversation | null | undefined;
  messagesTabActive: boolean;
  resumeReadingPosition: boolean;
  centerWindowOnSeq: (
    conv: string,
    kind: 'group' | 'c2c',
    seq?: string,
    record?: ChatMsgWire,
    messageId?: string,
  ) => Promise<boolean>;
};

function queryUnreadBatches(input: UnreadRequest) {
  return unreadRequestBatches(input, IS_WEB).map((batch) => ({
    targets: batch.targets,
    result: client.account.getUnreadInfos.query(batch),
  }));
}

export async function readUnreadInfos(input: UnreadRequest) {
  return (await Promise.all(queryUnreadBatches(input).map(({ result }) => result))).flat();
}

/** 目录批次失败时仍交付成功结果；只把失败目标交给定向补查。 */
export async function readDirectoryUnreadInfos(input: UnreadRequest) {
  const batches = queryUnreadBatches(input);
  const results = await Promise.allSettled(batches.map(({ result }) => result));
  const rows: Awaited<ReturnType<typeof readUnreadInfos>> = [];
  const failed: UnreadRequest['targets'] = [];
  results.forEach((result, index) => {
    if (result.status === 'rejected') failed.push(...batches[index]!.targets);
    else {
      for (const row of result.value) {
        if (row.readError)
          failed.push({
            uid: row.uid,
            chatType: row.chatType as UnreadRequest['targets'][number]['chatType'],
          });
        // 单条回复的查看回执独立于 QQ 小表是否可读。
        if (!row.readError || row.viewedReplySeqs?.length) rows.push(row);
      }
    }
  });
  return { rows, failed };
}

/** 渲染期间先切换窗口身份，不能把旧会话正文提交到新会话。 */
export function useConversationWindowSelection(
  state: MessageWindowState,
  {
    activeConversationId,
    selectedUid,
    isDirect,
    isGroup,
    selectedMessageWindowKey,
    messagesTabActive,
    resumeReadingPosition,
    onScopeChange,
  }: WindowSelectionInput,
) {
  const cache = useQueryClient();
  const {
    messageScope,
    conversationWindows,
    dbRevisionRef,
    loadedRevisionRef,
    windowVerifiedAtRef,
    verifiedWindowRowsRef,
    cachedScrollRef,
    setInitialReadingPosition,
    setLoadingNewerMessages,
    entryLoadingRef,
    visitedHistoryRef,
    loadedWindow,
    setLoadedWindow,
    loaded,
    nativeMessageScrollRef,
    anchoredToLatest,
    setAnchoredToLatest,
    selectionRef,
    windowRef,
    hasOlder,
    setHasOlder,
    hasNewer,
    setHasNewer,
    messagesLoading,
    setMessagesLoading,
    trackedConversationId,
    setTrackedConversationId,
    trackedMessageScope,
    setTrackedMessageScope,
    loadingOlderRef,
    loadingNewerRef,
    loadedRef,
    pendingScrollRestoreRef,
    pendingSearchJumpRef,
  } = state;
  // Reset paging *synchronously* when the open conversation changes. Doing this
  // during render (instead of in an effect) means React discards this render
  // before committing, so we never paint a frame where the previous chat's
  // messages are shown under the new conversation, nor flash an empty
  // "还没有消息" before the new query result is folded in.
  if (trackedConversationId !== activeConversationId || trackedMessageScope !== messageScope) {
    const old = selectionRef.current;
    if (
      trackedMessageScope &&
      trackedMessageScope === messageScope &&
      old?.id === trackedConversationId &&
      loadedWindow.key ===
        conversationWindowKey(messageScope, old.kind === 'group' ? 'group' : 'c2c', old.id) &&
      (!messagesLoading || loaded.length > 0)
    ) {
      const scroll = nativeMessageScrollRef.current;
      const windowKey = conversationWindowKey(
        messageScope,
        old.kind === 'group' ? 'group' : 'c2c',
        old.id,
      );
      const atReadingEnd =
        scroll?.clientHeight && atConversationReadingEnd(scroll, anchoredToLatest);
      let position =
        scroll?.clientHeight && !atReadingEnd ? captureReadingPosition(scroll) : undefined;
      const anchorId = position?.anchorId;
      const anchorIndex =
        anchorId === undefined ? -1 : loaded.findIndex((row) => timelineRowKey(row) === anchorId);
      if (position && anchorIndex >= 0) {
        const anchor = loaded[anchorIndex]!;
        if (
          /^[1-9]\d*$/.test(anchor.msgSeq) &&
          (old.kind === 'group' || anchor.source !== 'roaming' || anchor.ntSeqVerified)
        )
          position.anchorSeq = anchor.msgSeq;
        // 即使未开启自动续读，也保留轻量位置供「跳到上次阅读位置」按钮使用。
        if (!resumeReadingPosition) conversationWindows.setPosition(windowKey, position);
      } else {
        position = undefined;
        if (atReadingEnd && (resumeReadingPosition || visitedHistoryRef.current))
          conversationWindows.setPosition(windowKey, undefined);
      }
      conversationWindows.put(
        windowKey,
        {
          rows: loaded,
          anchored: anchoredToLatest,
          hasOlder,
          hasNewer,
          readingPosition: resumeReadingPosition ? position : undefined,
          revision: loadedRevisionRef.current,
          dirty:
            conversationWindows.changedSince(windowKey, loadedRevisionRef.current) ||
            verifiedWindowRowsRef.current !== loaded,
          storedAt: Date.now(),
          verifiedAt: windowVerifiedAtRef.current,
        },
        // 仅在启用“恢复阅读位置”时按阅读锚点裁剪；默认模式保留最新尾部 200 条以维持 anchored 缓存命中。
        resumeReadingPosition && anchorIndex >= 0 ? anchorIndex : undefined,
      );
    }
    if (trackedMessageScope !== messageScope) {
      conversationWindows.clear();
      dbRevisionRef.current = 0;
      loadedRevisionRef.current = 0;
      windowVerifiedAtRef.current = 0;
      selectionRef.current = null;
      windowRef.current = { minSeq: null, anchored: true };
      if (trackedMessageScope) {
        pendingSearchJumpRef.current = null;
        onScopeChange();
      }
    }
    if (pendingSearchJumpRef.current?.conv !== activeConversationId)
      pendingSearchJumpRef.current = null;
    const openingMessage =
      pendingSearchJumpRef.current?.conv === selectedUid &&
      pendingSearchJumpRef.current.kind === (isGroup ? 'group' : 'c2c');
    let cached =
      messageScope && selectedUid && (isDirect || isGroup) && !openingMessage
        ? conversationWindows.get(
            conversationWindowKey(messageScope, isGroup ? 'group' : 'c2c', selectedUid),
          )
        : undefined;
    const saved = conversationWindows.getPosition(selectedMessageWindowKey);
    const position =
      resumeReadingPosition && (saved?.anchorSeq || cached?.readingPosition === saved)
        ? saved
        : undefined;
    if (
      !cached &&
      IS_WEB &&
      !position &&
      selectedUid &&
      messageScope &&
      (isDirect || isGroup) &&
      !openingMessage
    ) {
      cached = readRecentMessageCache(cache, messageScope, selectedMessageWindowKey);
      if (cached) conversationWindows.put(selectedMessageWindowKey, cached);
    }
    const restored = restorableConversationWindow(cached, position);
    // 新窗口提交前就拒收旧读取；不能等 passive effect 换 selection，
    // 否则这段间隙收到的旧首屏／实时刷新仍能覆盖新会话。
    selectionRef.current = null;
    visitedHistoryRef.current = false;
    windowRef.current = {
      minSeq: restored?.rows[0]?.msgSeq ?? null,
      anchored: restored?.anchored ?? true,
    };
    setTrackedMessageScope(messageScope);
    setTrackedConversationId(activeConversationId);
    setLoadedWindow({
      key: selectedMessageWindowKey,
      rows: restored?.rows ?? [],
    });
    loadedRef.current = restored?.rows ?? [];
    verifiedWindowRowsRef.current = restored?.rows ?? null;
    setAnchoredToLatest(restored?.anchored ?? true);
    setHasOlder(restored?.hasOlder ?? true);
    setHasNewer(restored?.hasNewer ?? false);
    setMessagesLoading(Boolean(activeConversationId) && !restored);
    setLoadingNewerMessages(false);
    entryLoadingRef.current = false;
    loadedRevisionRef.current = restored?.revision ?? 0;
    windowVerifiedAtRef.current = restored?.verifiedAt ?? 0;
    setInitialReadingPosition(restored?.readingPosition === position ? position : undefined);
    cachedScrollRef.current = null;
    loadingOlderRef.current = false;
    loadingNewerRef.current = false;
    pendingScrollRestoreRef.current = null;
  } else if (loadedWindow.key !== selectedMessageWindowKey) {
    // 并发重放可能带回旧状态，恢复当前窗口，不能把它缓存或提交到新会话。
    setLoadedWindow({
      key: selectedMessageWindowKey,
      rows: loadedRef.current,
    });
  }

  useLayoutEffect(() => {
    const restore = cachedScrollRef.current;
    if (!restore || restore.id !== selectedUid || !messagesTabActive) return;
    const scroll = nativeMessageScrollRef.current;
    if (scroll) {
      restoreReadingPosition(scroll, restore.position);
      cachedScrollRef.current = null;
    }
  }, [selectedUid, loaded, messagesTabActive, cachedScrollRef, nativeMessageScrollRef]);
}

export function useMessageReadSelection(
  state: MessageWindowState,
  { selectedUid, isDirect, isGroup }: SelectionInput,
) {
  const {
    messageScope,
    messageBindingRef,
    selectionRef,
    entryScrollIntentRef,
    messageReadOwner,
    messageReadGeneration,
  } = state;
  // Keep the live-subscription's view of "what's open" current without
  // re-subscribing on every selection change.
  useEffect(() => {
    const binding = messageBindingRef.current;
    const readWindow = { owner: messageReadOwner, generation: ++messageReadGeneration.current };
    entryScrollIntentRef.current = null;
    selectionRef.current =
      selectedUid && (isDirect || isGroup)
        ? { id: selectedUid, kind: isGroup ? 'group' : 'direct', readWindow }
        : null;
    // 换会话就清空群内成员搜索，否则新群的成员列表会顶着上一个群的关键字。

    return () => {
      if (binding && selectedUid && (isDirect || isGroup))
        void client.account.cancelMessageRead.mutate({ ...binding, readWindow }).catch(() => {});
    };
  }, [
    selectedUid,
    isDirect,
    isGroup,
    messageScope,
    messageReadOwner,
    messageBindingRef,
    messageReadGeneration,
    entryScrollIntentRef,
    selectionRef,
  ]);
}

export function useMessageWindowDescriptor(state: MessageWindowState) {
  const { loaded, anchoredToLatest, windowRef, loadedRef } = state;
  // Keep the loaded-window descriptor in sync for the once-mounted subscription.
  useEffect(() => {
    const minSeq = loaded[0]?.msgSeq ?? null;
    if (windowRef.current.minSeq !== minSeq || windowRef.current.anchored !== anchoredToLatest)
      windowRef.current = { minSeq, anchored: anchoredToLatest };
    loadedRef.current = loaded;
  }, [loaded, anchoredToLatest, windowRef, loadedRef]);
}

/** 首屏、缓存校准和双向分页保留各自的失效条件。 */
export function useConversationWindowEntry(
  state: MessageWindowState,
  {
    selectedConversation,
    selectedUid,
    isDirect,
    isGroup,
    messagesTabActive,
    resumeReadingPosition,
    centerWindowOnSeq,
  }: EntryInput,
) {
  const queryCache = useQueryClient();
  const {
    messageScope,
    messageScopeRef,
    messageBindingRef,
    conversationWindows,
    loadedRevisionRef,
    windowVerifiedAtRef,
    verifiedWindowRowsRef,
    cachedScrollRef,
    setInitialReadingPosition,
    setLoadingNewerMessages,
    readFailure,
    setReadFailure,
    entryLoadingRef,
    visitedHistoryRef,
    loaded,
    nativeMessageScrollRef,
    pendingMessageCommit,
    setAnchoredToLatest,
    selectionRef,
    setLoaded,
    entryScrollIntentRef,
    firstPages,
    windowRef,
    refreshWindow,
    hasOlder,
    setHasOlder,
    hasNewer,
    setHasNewer,
    messagesLoading,
    setMessagesLoading,
    setEntryCalibrationRevision,
    loadingOlderRef,
    loadingNewerRef,
    loadedRef,
    pendingScrollRestoreRef,
    pendingSearchJumpRef,
  } = state;
  // 校准与历史页提交后，即使可见消息条数不变，也须重新检查滚动边缘。
  const [pagingCommit, commitPaging] = useReducer((revision: number) => revision + 1, 0);
  const [retryRevision, requestRetry] = useReducer((revision: number) => revision + 1, 0);
  const pendingRetry = useRef<typeof selectionRef.current>(null);
  const readKey = conversationWindowKey(messageScope, isGroup ? 'group' : 'c2c', selectedUid ?? '');

  // 命中缓存先恢复窗口，随后按水位增量读取；有变更或较久未校准时才重读已有范围。
  const { read: readRecoveryPosition, applied: recoveryPositionApplied } =
    useConversationRecoveryPosition({
      conv: selectedUid,
      kind: isGroup ? 'group' : 'c2c',
      rows: loaded,
      enabled: messagesTabActive && !messagesLoading && Boolean(messageScope),
      atLatest: windowRef.current.anchored,
      resumeReadingPosition,
      visitedHistoryRef,
      scrollRef: nativeMessageScrollRef,
    });
  useEffect(() => {
    const binding = messageBindingRef.current,
      scope = messageScope;
    const retrying = pendingRetry.current !== null && pendingRetry.current === selectionRef.current;
    pendingRetry.current = null;
    setReadFailure(null);
    if (!selectedUid || !(isDirect || isGroup) || !scope || !binding) {
      setMessagesLoading(false);
      return undefined;
    }
    const kind = isGroup ? 'group' : 'c2c';
    const conv = selectedUid;
    let cancelled = false;
    const selection = selectionRef.current,
      revision = conversationWindows.revision;
    let expectedWindow = windowRef.current;
    const limit = isGroup ? GROUP_INITIAL_PAGE_SIZE : PAGE_SIZE;
    const active = () =>
      !cancelled && messageScopeRef.current === scope && selectionRef.current === selection;
    const valid = () =>
      active() && !selection?.explicitWindow && windowRef.current === expectedWindow;
    const finishEntry = () => {
      if (entryScrollIntentRef.current?.selection === selection)
        entryScrollIntentRef.current = null;
      entryLoadingRef.current = false;
      setMessagesLoading(false);
      setLoadingNewerMessages(false);
      commitPaging();
    };
    const jump = pendingSearchJumpRef.current;
    if (jump && jump.conv === conv && jump.kind === kind && selection) {
      // 通知在目标聊天真正露出后读取定点窗口，首屏无需并行查询。
      if (jump.notification) return;
      pendingSearchJumpRef.current = null;
      selection.explicitWindow = true;
      entryLoadingRef.current = true;
      void centerWindowOnSeq(jump.conv, jump.kind, jump.seq, jump.record, jump.messageId).finally(
        () => {
          if (messageScopeRef.current === scope && selectionRef.current === selection)
            finishEntry();
        },
      );
      return;
    }
    // 设置迟到时，当前会话的显式定位仍接管首屏。
    if (selection?.explicitWindow) return;
    const candidate = conversationWindows.get(readKey);
    const recoveryPosition = readRecoveryPosition(conv, kind);
    if (recoveryPosition) {
      if (recoveryPosition.anchorSeq && !conversationWindows.getPosition(readKey))
        conversationWindows.setPosition(readKey, recoveryPosition);
      recoveryPositionApplied();
    }
    const position = conversationWindows.getPosition(readKey);
    const resumable =
      resumeReadingPosition && (position?.anchorSeq || candidate?.readingPosition === position)
        ? position
        : undefined;
    // 显式重试保留屏幕上的行，但要重新读取原锚点两侧，不能把失败前的半页当作完整缓存。
    const cached = retrying ? undefined : restorableConversationWindow(candidate, resumable);
    if (cached?.prefetched) recordMessageCounter('prefetchHit');
    const verifyUnknown = cached && conversationWindows.unknownChangeSince(cached.revision);
    const dirty = Boolean(
      cached &&
        (cached.dirty ||
          conversationWindows.changedSince(readKey, cached.revision) ||
          (verifyUnknown && !cached.anchored) ||
          Date.now() - cached.verifiedAt > 30_000),
    );
    if (cached && !dirty && Date.now() - cached.verifiedAt < 3_000) {
      // 完整首屏可能刚写入缓存，旧 effect 却在交付前被设置更新取消。
      // 新入口接过完整窗口及收尾，不能只跳过查询，留下旧入口的加载状态。
      if (entryLoadingRef.current) {
        loadedRef.current = cached.rows;
        verifiedWindowRowsRef.current = cached.rows;
        loadedRevisionRef.current = cached.revision;
        windowVerifiedAtRef.current = cached.verifiedAt;
        windowRef.current = { minSeq: cached.rows[0]?.msgSeq ?? null, anchored: cached.anchored };
        setLoaded(cached.rows);
        setHasOlder(cached.hasOlder);
        setHasNewer(cached.hasNewer);
        setAnchoredToLatest(cached.anchored);
        finishEntry();
      }
      // 最近已验证的窗口立即交付，停留后只校准这个会话。切走取消尚未开始的校准。
      const verify = verifyUnknown
        ? setTimeout(() => {
            if (active()) void refreshWindow();
          }, 120)
        : undefined;
      return () => {
        clearTimeout(verify);
        cancelled = true;
      };
    }
    const deferInitialLoadingFlag = Boolean(cached && isMobileNavigationBusy());
    if (!deferInitialLoadingFlag) setMessagesLoading(true);
    entryLoadingRef.current = true;
    setLoadingNewerMessages(false);
    if (cached?.anchored && resumable) {
      // 增量页失败后仍保留向下重试入口，也避免在途实时刷新抢占阅读窗口。
      setHasNewer(true);
      setAnchoredToLatest(false);
      windowRef.current = expectedWindow = { ...expectedWindow, anchored: false };
    }
    type DeferredShow = {
      next: EntryWindow<MessageWire>;
      first: boolean;
      complete: boolean;
    };
    let entryFinished = false;
    let deferredShow: DeferredShow | null = null;
    let deferredSettled = false;
    let deferredFlushScheduled = false;
    let applyDeferredShow:
      | ((next: EntryWindow<MessageWire>, first: boolean, complete?: boolean) => void)
      | null = null;
    const applySettled = () => {
      entryFinished = true;
      if (!active() || selection?.explicitWindow) return;
      finishEntry();
      if (!valid() || conversationWindows.changedSince(readKey, revision)) void refreshWindow();
    };
    if (deferInitialLoadingFlag) {
      void waitForMobileNavigationIdle().then(() => {
        if (
          !cancelled &&
          !entryFinished &&
          entryLoadingRef.current &&
          valid() &&
          !deferredSettled
        ) {
          setMessagesLoading(true);
        }
      });
    }
    void (async () => {
      try {
        const restored =
          !cached && IS_WEB && !resumable
            ? await readRemoteRecentMessageWindow(readKey)
            : undefined;
        if (!valid()) return;
        const readSeq = resumable?.anchorSeq;
        const restoreAnchor = Boolean(resumable?.anchorId && resumable.offset !== undefined);
        let pendingReadingPosition: ConversationReadingPosition | undefined;
        const entryCache = cached ?? restored;
        let cachedPage: MessageWire[] | undefined;
        let localShown = false;
        const entryStarted = performance.now();
        let firstRows = false;
        const applyShow = (next: EntryWindow<MessageWire>, first: boolean, complete = true) => {
          if (!valid()) return;
          if (retrying && !complete && loadedRef.current.length) return;
          // unchanged 返回原数组。复用已合并的缓存页，避免重复投影整窗消息。
          const sameCache = next.rows === entryCache?.rows;
          const current = loadedRef.current;
          let page = sameCache ? cachedPage : undefined;
          if (!page) {
            page = mergeRoamingTimeline(kind, next.rows, [], {
              allowZeroSeq: kind === 'c2c' && isDatalineUid(conv),
            });
            if (sameCache) {
              if (page.length === next.rows.length && page.every((row, i) => row === next.rows[i]))
                page = next.rows;
              cachedPage = page;
            }
          }
          const hasOverlapOrContiguous = () => {
            if (current.length <= limit || page.length === 0) return false;
            const existingKeys = new Set(current.map(timelineRowKey));
            if (page.some((row) => existingKeys.has(timelineRowKey(row)))) return true;
            const firstPageSeq = page[0]?.msgSeq;
            const lastCachedSeq = current.at(-1)?.msgSeq;
            if (
              firstPageSeq &&
              lastCachedSeq &&
              /^\d+$/.test(firstPageSeq) &&
              /^\d+$/.test(lastCachedSeq)
            ) {
              return BigInt(firstPageSeq) <= BigInt(lastCachedSeq) + 1n;
            }
            return false;
          };
          const preservePagedCache = Boolean(
            complete &&
              !resumable &&
              next.anchored &&
              cached?.anchored &&
              page !== current &&
              hasOverlapOrContiguous(),
          );
          const rows =
            complete && (localShown || preservePagedCache)
              ? mergeRefreshedWindow(current, page, limit)
              : page;
          if (!complete && !localShown && rows !== current)
            entryScrollIntentRef.current = { selection, revision: null };
          if (!firstRows && next.rows.length) {
            recordMessagePhase('entryFirstRows', performance.now() - entryStarted);
            firstRows = true;
          }
          if (first && readSeq && resumable) {
            const sequence = BigInt(readSeq);
            const anchor =
              rows.find((row) => timelineRowKey(row) === resumable.anchorId) ??
              rows.findLast((row) => row.msgSeq === readSeq) ??
              rows.findLast((row) => /^\d+$/.test(row.msgSeq) && BigInt(row.msgSeq) < sequence) ??
              rows[0];
            if (anchor) {
              pendingReadingPosition = { ...resumable, anchorId: timelineRowKey(anchor) };
              entryScrollIntentRef.current = { selection, revision: null };
              setInitialReadingPosition(pendingReadingPosition);
            }
          } else if (!first && rows !== current) {
            const scroll = nativeMessageScrollRef.current;
            const intent = entryScrollIntentRef.current;
            const interacted =
              intent?.selection === selection &&
              intent.revision !== null &&
              intent.revision !==
                (scroll ? timelineViewport(scroll)?.scrollRevision?.() : undefined);
            if (
              pendingReadingPosition &&
              !interacted &&
              rows.some((row) => timelineRowKey(row) === pendingReadingPosition?.anchorId)
            ) {
              // 首批只含锚点之前的消息，补齐后续页后才能准确恢复屏幕偏移。
              cachedScrollRef.current = { id: conv, position: pendingReadingPosition };
            } else if (
              scroll &&
              (resumable ||
                !expectedWindow.anchored ||
                !next.anchored ||
                !atConversationBottom(scroll, true))
            ) {
              const remaining = new Set(rows.map(timelineRowKey));
              const position = captureReadingPosition(scroll, {
                transient: true,
                acceptAnchor: (id) => remaining.has(id),
              });
              if (position.anchorId) cachedScrollRef.current = { id: conv, position };
            }
          }
          const alreadyStored = rows === restored?.rows && next.hasOlder === restored.hasOlder;
          if (complete && next.anchored && next !== cached && !alreadyStored)
            rememberRecentMessageCache(queryCache, scope, kind, conv, rows, next.hasOlder);
          // 只有分阶段读取的本地页需要合并。旧缓存必须允许被最新页整页替换。
          if (!complete && next !== entryCache) localShown = true;
          loadedRevisionRef.current = revision;
          windowVerifiedAtRef.current = complete ? Date.now() : 0;
          windowRef.current = expectedWindow = {
            minSeq: rows[0]?.msgSeq ?? null,
            anchored: next.anchored,
          };
          if (rows !== current) {
            loadedRef.current = rows;
            pendingMessageCommit.current = performance.now();
            setLoaded(rows);
          }
          setHasOlder(
            next.hasOlder || (preservePagedCache && loadedRef.current.length > page.length),
          );
          setHasNewer(next.hasNewer);
          setAnchoredToLatest(next.anchored);
          if (
            deferInitialLoadingFlag &&
            complete &&
            next.anchored &&
            !resumable &&
            !pendingReadingPosition
          ) {
            setEntryCalibrationRevision((value) => value + 1);
          }
          setMessagesLoading(!complete);
          verifiedWindowRowsRef.current = complete ? rows : null;
        };
        applyDeferredShow = applyShow;
        const flushDeferredEntry = () => {
          deferredFlushScheduled = false;
          const pending = deferredShow;
          const shouldSettle = deferredSettled;
          deferredShow = null;
          deferredSettled = false;
          if (pending) applyShow(pending.next, pending.first, pending.complete);
          if (shouldSettle) applySettled();
        };
        const scheduleDeferredEntry = () => {
          if (deferredFlushScheduled) return;
          deferredFlushScheduled = true;
          void waitForMobileNavigationIdle().then(() => {
            if (!cancelled) flushDeferredEntry();
          });
        };
        await loadConversationEntry<MessageWire>({
          cached: entryCache,
          dirty: Boolean(restored) || dirty || Boolean(verifyUnknown),
          readSeq,
          restoreAnchor,
          readFromFirstUnread: Boolean(resumable),
          limit,
          current: valid,
          active,
          settled: () => {
            if (selection?.explicitWindow) return;
            if (!isMobileNavigationBusy() && !deferredShow) {
              applySettled();
              return;
            }
            deferredSettled = true;
            scheduleDeferredEntry();
          },
          cursor: (rows) =>
            rows
              .filter(
                (row) => kind === 'group' || row.source !== 'roaming' || row.ntSeqVerified === true,
              )
              .map((row) => row.msgSeq)
              .filter((seq) => /^[1-9]\d*$/.test(seq))
              .reduce<string | undefined>(
                (max, seq) => (!max || BigInt(seq) > BigInt(max) ? seq : max),
                undefined,
              ),
          before: async (beforeSeq, size) =>
            (
              await client.account.listBefore.query({
                ...binding,
                readWindow: selection?.readWindow,
                deferReplyMedia: true,
                kind,
                conv,
                beforeSeq,
                limit: size,
              })
            ).map(toMessageWire),
          after: async (afterSeq, size) => {
            // 最新页校准与本地／漫游合并不是向下分页；只有实际读后续页才转圈。
            if (valid() && (cached || !restoreAnchor)) setLoadingNewerMessages(true);
            return (
              await client.account.listAfter.query({
                ...binding,
                readWindow: selection?.readWindow,
                deferReplyMedia: true,
                kind,
                conv,
                afterSeq,
                limit: size,
              })
            ).map(toMessageWire);
          },
          latest: async (size) =>
            (
              await measureMessagePhase('entryQuery', () =>
                client.account.listLatest.query({
                  ...binding,
                  kind,
                  conv,
                  limit: size,
                  readWindow: selection?.readWindow,
                  deferReplyMedia: true,
                }),
              )
            ).map(toMessageWire),
          validateCachedLatest: async (window) => {
            if (restored && remoteDataCacheOffline()) return window.rows;
            const first = window.rows[0];
            if (
              !IS_WEB ||
              !selection ||
              !first ||
              (kind === 'c2c' && first.source === 'roaming' && !first.ntSeqVerified)
            )
              return;
            return measureMessagePhase('entryQuery', () =>
              readCachedMessageWindow(
                {
                  ...binding,
                  kind,
                  conv,
                  sinceSeq: first.msgSeq,
                  limit: REFRESH_CAP,
                  readWindow: selection.readWindow,
                },
                window.rows,
              ),
            );
          },
          progressiveLatest: async (size, show) => {
            try {
              if (IS_WEB && useWebConnection.getState().status !== 'connected')
                throw new Error('分阶段连接暂不可用');
              return await measureMessagePhase('entryQuery', () =>
                firstPages.read({ kind, conv, limit: size }, show),
              );
            } catch (error) {
              if (!valid()) throw error;
              recordMessageCounter('entryFallback');
              // 旧主进程尚未加载分阶段接口时，继续使用原有消息页，不让热更新阻断聊天。
              return (
                await measureMessagePhase('entryQuery', () =>
                  client.account.listLatest.query({
                    ...binding,
                    kind,
                    conv,
                    limit: size,
                    readWindow: selection?.readWindow,
                    deferReplyMedia: true,
                  }),
                )
              ).map(toMessageWire);
            }
          },
          show: (next, first, complete = true) => {
            if (!valid()) return;
            // 单栏滑入转场期间不打断合成层动画，保留最新快照并在动画落稳那一帧立刻提交。
            if (!isMobileNavigationBusy() && !deferredShow) {
              applyShow(next, first, complete);
              return;
            }
            deferredShow = {
              next,
              first: deferredShow && deferredShow.next !== cached ? deferredShow.first : first,
              complete,
            };
            scheduleDeferredEntry();
          },
        });
      } catch (err) {
        entryFinished = true;
        const pendingShow = deferredShow as DeferredShow | null;
        const shouldSettle = deferredSettled;
        deferredShow = null;
        deferredSettled = false;
        if (isMobileNavigationBusy()) await waitForMobileNavigationIdle();
        if (cancelled) return;
        if (pendingShow && valid()) {
          applyDeferredShow?.(pendingShow.next, pendingShow.first, pendingShow.complete);
        }
        if (!valid()) {
          if (shouldSettle) applySettled();
          else if (active() && !selection?.explicitWindow) finishEntry();
          return;
        }
        if (IS_WEB && remoteDataCacheOffline() && resumable && !loadedRef.current.length) {
          // 旧锚点未缓存时，仍能从本机尾窗开始阅读已取得的历史。
          const latest = await readRemoteRecentMessageWindow(readKey);
          if (cancelled) return;
          if (!valid()) {
            if (shouldSettle) applySettled();
            else if (active() && !selection?.explicitWindow) finishEntry();
            return;
          }
          if (latest) {
            loadedRef.current = latest.rows;
            verifiedWindowRowsRef.current = latest.rows;
            windowRef.current = { minSeq: latest.rows[0]?.msgSeq ?? null, anchored: true };
            setLoaded(latest.rows);
            setHasOlder(latest.hasOlder);
            setHasNewer(false);
            setAnchoredToLatest(true);
            if (shouldSettle) applySettled();
            else finishEntry();
            return;
          }
        }
        console.error('[msgs] entry load failed', err);
        setReadFailure({
          key: readKey,
          stage: 'entry',
          retry: () => {
            if (!selection || !active() || selection.explicitWindow || pendingRetry.current) return;
            pendingRetry.current = selection;
            requestRetry();
          },
        });
        if (shouldSettle) applySettled();
        else finishEntry();
      }
    })();
    return () => {
      cancelled = true;
      deferredShow = null;
      deferredSettled = false;
    };
  }, [
    selectedUid,
    queryCache,
    isDirect,
    isGroup,
    readKey,
    retryRevision,
    setReadFailure,
    centerWindowOnSeq,
    resumeReadingPosition,
    messageScope,
    conversationWindows,
    refreshWindow,
    readRecoveryPosition,
    recoveryPositionApplied,
    firstPages,
    setLoaded,
    messageBindingRef,
    setMessagesLoading,
    setEntryCalibrationRevision,
    selectionRef,
    windowRef,
    messageScopeRef,
    pendingSearchJumpRef,
    entryLoadingRef,
    loadedRef,
    verifiedWindowRowsRef,
    loadedRevisionRef,
    windowVerifiedAtRef,
    setHasOlder,
    setHasNewer,
    setAnchoredToLatest,
    entryScrollIntentRef,
    setLoadingNewerMessages,
    setInitialReadingPosition,
    nativeMessageScrollRef,
    cachedScrollRef,
    pendingMessageCommit,
  ]);

  const requestOlderMessages = useCallback(
    (scroll: HTMLElement): void => {
      if (
        !isConversationPagingVisible(scroll) ||
        !selectedConversation ||
        !hasOlder ||
        loadingOlderRef.current ||
        loadingNewerRef.current ||
        entryLoadingRef.current ||
        messagesLoading
      )
        return;
      if (pendingScrollRestoreRef.current !== null) return;
      const minSeq = loaded[0]?.msgSeq;
      if (!minSeq) return;

      const kind = selectedConversation.type === 'group' ? 'group' : 'c2c';
      const conv = selectedConversation.id;
      const scope = messageScopeRef.current,
        binding = messageBindingRef.current,
        selection = selectionRef.current;
      if (!scope || !binding || selection?.id !== conv) return;
      loadingOlderRef.current = true;

      client.account.listBefore
        .query({
          ...binding,
          kind,
          conv,
          beforeSeq: minSeq,
          limit: PAGE_SIZE,
          readWindow: selection.readWindow,
          deferReplyMedia: true,
        })
        .then((older) => {
          if (messageScopeRef.current !== scope || selectionRef.current !== selection) return;
          loadingOlderRef.current = false;
          if (!isConversationPagingVisible(scroll)) return;
          if (windowRef.current.minSeq !== minSeq) {
            return;
          }
          if (selectionRef.current?.id !== conv) {
            pendingScrollRestoreRef.current = null;
            return;
          }
          setReadFailure((failure) =>
            failure?.key === readKey && failure.stage === 'older' ? null : failure,
          );
          const known = new Set(loaded.map(timelineRowKey));
          const fresh = older
            .map(toMessageWire)
            .reverse()
            .filter((m) => !known.has(timelineRowKey(m))); // ASC, older than the window
          if (fresh.length === 0) {
            pendingScrollRestoreRef.current = null;
            setHasOlder(false);
            return;
          }
          // 虚拟列表已接管前置补页锚定时无需重复做一次全行 DOM 二分采集；
          // 仅非虚拟短列表（或首行尚无虚拟偏移时）才在提交前采集阅读位置。
          const firstKey = loaded[0] ? timelineRowKey(loaded[0]) : undefined;
          const virtualOwned = Boolean(
            firstKey && timelineViewport(scroll)?.offset(firstKey) !== undefined,
          );
          if (!virtualOwned) {
            pendingScrollRestoreRef.current = {
              conversationId: conv,
              position: captureReadingPosition(scroll, { transient: true }),
            };
          }
          const wasVerified = verifiedWindowRowsRef.current === loadedRef.current;
          setLoaded((cur) => {
            let next: MessageWire[];
            if (cur === loaded) next = [...fresh, ...cur];
            else {
              const seen = new Set(cur.map(timelineRowKey));
              const merged = fresh.filter((m) => !seen.has(timelineRowKey(m)));
              next = merged.length ? [...merged, ...cur] : cur;
            }
            // 纯翻页扩展了已验证窗口的范围而非数据来源失效，同步更新已验证引用避免离开时误标 dirty。
            if (wasVerified) verifiedWindowRowsRef.current = next;
            loadedRef.current = next;
            return next;
          });
          if (older.length < PAGE_SIZE) setHasOlder(false);
          commitPaging();
        })
        .catch((err) => {
          if (messageScopeRef.current !== scope || selectionRef.current !== selection) return;
          loadingOlderRef.current = false;
          pendingScrollRestoreRef.current = null;
          console.error('[msgs] listBefore failed', err);
          if (windowRef.current.minSeq === minSeq) setReadFailure({ key: readKey, stage: 'older' });
        });
    },
    [
      selectedConversation,
      readKey,
      setReadFailure,
      hasOlder,
      loaded,
      messagesLoading,
      setLoaded,
      loadingOlderRef,
      loadingNewerRef,
      entryLoadingRef,
      pendingScrollRestoreRef,
      messageScopeRef,
      messageBindingRef,
      selectionRef,
      windowRef,
      loadedRef,
      verifiedWindowRowsRef,
      setHasOlder,
    ],
  );

  // Scroll-down paging for a detached "jump context" window: append the page of
  // messages just newer than the window's tail. Appending below the viewport
  // doesn't move it, so no scroll-restore is needed. When the tail reaches the
  // latest, re-anchor so live messages flow in again.
  const requestNewerMessages = useCallback(
    (scroll: HTMLElement): void => {
      if (
        !isConversationPagingVisible(scroll) ||
        !selectedConversation ||
        !hasNewer ||
        loadingNewerRef.current ||
        loadingOlderRef.current ||
        pendingScrollRestoreRef.current ||
        entryLoadingRef.current
      )
        return;
      const maxSeq = loaded[loaded.length - 1]?.msgSeq;
      if (!maxSeq) return;

      const kind = selectedConversation.type === 'group' ? 'group' : 'c2c';
      const conv = selectedConversation.id;
      const scope = messageScopeRef.current,
        binding = messageBindingRef.current,
        selection = selectionRef.current;
      if (!scope || !binding || selection?.id !== conv) return;
      loadingNewerRef.current = true;
      setLoadingNewerMessages(true);

      client.account.listAfter
        .query({
          ...binding,
          kind,
          conv,
          afterSeq: maxSeq,
          limit: PAGE_SIZE,
          readWindow: selection.readWindow,
          deferReplyMedia: true,
        })
        .then((newer) => {
          if (messageScopeRef.current !== scope || selectionRef.current !== selection) return;
          loadingNewerRef.current = false;
          setLoadingNewerMessages(false);
          if (!isConversationPagingVisible(scroll)) return;
          if (loadedRef.current.at(-1)?.msgSeq !== maxSeq) return;
          if (selectionRef.current?.id !== conv) return;
          setReadFailure((failure) =>
            failure?.key === readKey && failure.stage === 'newer' ? null : failure,
          );
          const known = new Set(loaded.map(timelineRowKey));
          const fresh = newer.map(toMessageWire).filter((m) => !known.has(timelineRowKey(m))); // ASC, newer
          if (fresh.length > 0) {
            const wasVerified = verifiedWindowRowsRef.current === loadedRef.current;
            setLoaded((cur) => {
              let next: MessageWire[];
              if (cur === loaded) next = [...cur, ...fresh];
              else {
                const seen = new Set(cur.map(timelineRowKey));
                const merged = fresh.filter((m) => !seen.has(timelineRowKey(m)));
                next = merged.length ? [...cur, ...merged] : cur;
              }
              if (wasVerified) verifiedWindowRowsRef.current = next;
              loadedRef.current = next;
              return next;
            });
            commitPaging();
          }
          if (newer.length < PAGE_SIZE) {
            // Reached the tail — fold this window back into the live "latest" view.
            setHasNewer(false);
            setAnchoredToLatest(true);
          }
        })
        .catch((err) => {
          if (messageScopeRef.current !== scope || selectionRef.current !== selection) return;
          loadingNewerRef.current = false;
          setLoadingNewerMessages(false);
          console.error('[msgs] listAfter failed', err);
          if (loadedRef.current.at(-1)?.msgSeq === maxSeq)
            setReadFailure({ key: readKey, stage: 'newer' });
        });
    },
    [
      selectedConversation,
      readKey,
      setReadFailure,
      hasNewer,
      loaded,
      setLoaded,
      loadingNewerRef,
      loadingOlderRef,
      pendingScrollRestoreRef,
      entryLoadingRef,
      messageScopeRef,
      messageBindingRef,
      selectionRef,
      setLoadingNewerMessages,
      loadedRef,
      verifiedWindowRowsRef,
      setHasNewer,
      setAnchoredToLatest,
    ],
  );

  useLayoutEffect(() => {
    if (!messagesTabActive) return undefined;
    const scroll = nativeMessageScrollRef.current;
    if (!scroll) return undefined;
    const restore = pendingScrollRestoreRef.current;
    if (!restore || restore.conversationId !== selectedConversation?.id) {
      scheduleConversationPagingCheck(scroll);
      return undefined;
    }

    pendingScrollRestoreRef.current = null;
    restoreReadingPositionAfterPrepend(scroll, restore.position);
    scheduleConversationPagingCheck(scroll);
    return undefined;
  }, [
    messagesTabActive,
    selectedConversation?.id,
    pagingCommit,
    pendingScrollRestoreRef,
    nativeMessageScrollRef,
  ]);

  const failedStage = readFailure?.key === readKey ? readFailure.stage : undefined;
  const readingPosition = conversationWindows.getPosition(readKey);
  const retryEntry = failedStage === 'entry' ? readFailure?.retry : undefined;
  return {
    requestOlderMessages,
    requestNewerMessages,
    failedStage,
    retryEntry,
    readingPosition,
  };
}
