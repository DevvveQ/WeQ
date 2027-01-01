import {
  Component,
  isValidElement,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type Key,
  type ReactNode,
  type RefObject,
} from 'react';
import { normalizeChatMessagePrewarmMiB } from '@weq/service/chat-message-prewarm';
import { useVirtualTimeline } from '../../hooks/useVirtualTimeline';
import { useMobileWebLayout } from '../../hooks/useMobileWebViewport';
import { useChatImagePredownload } from '../../hooks/useChatImagePredownload';
import { usePreferenceValue } from '../../lib/clientPreferences';
import {
  shouldShowBubbleAvatar,
  useBubbleLayoutPreference,
  type BubbleAvatarAlign,
  type BubbleAvatarScope,
} from '../../lib/bubbleLayoutPreferences';
import { estimateTimelineCharsPerLine, estimateTimelineRowHeight } from '../../lib/timelinePreload';
import { estimateTimelinePrewarmBytes } from '../../lib/timelinePrewarm';
import type { Message } from './types';
import type { TimelineDisplayRow } from './grayTipFold';
import {
  buildScrollPreviewPlan,
  messageTimelineSpacing,
  resolveBaseScrollPaddingBottom,
  stickyAvatarSpans,
  stickyAvatarTrackBounds,
  visibleMessageGroupSpans,
  type MessageGroupPosition,
  type MessageGroupSpan,
  type ScrollPreviewPlan,
} from './chatTimelineModel';
import {
  messageElement,
  timelineViewport,
  TIMELINE_MESSAGE_SELECTOR,
  type TimelineLocationSettled,
} from '../../lib/timelineViewport';
import { restoreReadingPosition } from '../../lib/conversationReadingPosition';
import { allowsLayoutMotion, RowLayoutMotion, visibleLayoutRows } from '../../lib/layoutMotion';
import { MessageLayoutContext } from '../../lib/messageLayout';

export type TimelineVisibility = {
  syncRows: () => void;
  dispose: () => void;
};

type TimelineRowCache = Map<number, { key: Key; node: ReactNode }>;

type ChatTimelineProps = {
  messages: Message[];
  displayRows?: readonly TimelineDisplayRow[];
  onMissingScrollTarget?: (
    id: string,
    options?: {
      align?: 'start' | 'center' | 'end';
      flash?: boolean;
      focus?: boolean;
      onSettled?: TimelineLocationSettled;
    },
  ) => boolean;
  gaps: ReadonlyMap<string, { id: string }>;
  groupPositions?: readonly (MessageGroupPosition | undefined)[];
  orderedIds: string[];
  scrollRef: RefObject<HTMLDivElement | null>;
  contentRef: RefObject<HTMLDivElement | null>;
  scope: string;
  active: boolean;
  live: boolean;
  followLive: boolean;
  pinnedToLatest: RefObject<boolean>;
  keepLatestInView: () => void;
  loading: boolean;
  jumpRevision?: number;
  predownloadScene?: 'group' | 'c2c';
  deleted: ReadonlySet<string>;
  isHidden: (id: string) => boolean;
  unreadBoundary?: string;
  unreadBoundaryClosing?: boolean;
  prewarmBudgetMiB?: number;
  ownSenderId: string;
  selectionMode?: boolean;
  renderStickyAvatar?: (
    message: Message,
  ) => { mine: boolean; deleted?: boolean; node: ReactNode } | null;
  observeMessageVisibility: () => TimelineVisibility | undefined;
  children: (
    timeline: Pick<
      ReturnType<typeof useVirtualTimeline>,
      'enabled' | 'items' | 'measure' | 'prewarmEnabled'
    >,
    captureContent: (element: HTMLDivElement | null) => void,
    rowSpacing: (index: number) => number,
    preview: ReactNode,
    rowCache: TimelineRowCache,
    stickyAvatar: ReactNode,
  ) => ReactNode;
};

const messageKey = (message: Message) => message.outgoingId ?? message.timelineKey ?? message.id;
const timelineRow = (element: HTMLElement) =>
  element.closest<HTMLDivElement>('.weq-virtual-timeline-row');
const timelineKey = (element: HTMLElement) => timelineRow(element)?.dataset.weqMotionKey;

type VisibleRows = ReturnType<typeof visibleLayoutRows>;
type DetailLayout = {
  scroll: HTMLDivElement;
  scope: string;
  jumpRevision?: number;
  rows: VisibleRows;
  atEnd: boolean;
  revision: number | undefined;
  changes: Map<string, Set<string>>;
  animateLayout: boolean;
  followingArrival?: boolean;
};

// 抓取正文而不是虚拟行顶；同一行内部的缺口和未读分隔也会推移正文。
class ChatTimelineTransition extends Component<ChatTimelineProps> {
  private readonly motion = new RowLayoutMotion();
  private detailLayout?: DetailLayout;

  private queueDetails(
    layout: Omit<DetailLayout, 'changes' | 'animateLayout'>,
    key: string,
    selectors: string[],
    animateLayout = true,
  ) {
    let pending = this.detailLayout;
    if (!pending) {
      pending = this.detailLayout = { ...layout, changes: new Map(), animateLayout };
      queueMicrotask(() => this.applyDetails());
    }
    pending.animateLayout ||= animateLayout;
    const changed = pending.changes.get(key) ?? new Set<string>();
    for (const selector of selectors) changed.add(selector);
    pending.changes.set(key, changed);
  }

  private captureDetails = (element: HTMLElement, selectors: string[], animateLayout: boolean) => {
    const { scrollRef, scope, jumpRevision, active, loading } = this.props;
    const scroll = scrollRef.current;
    const row = timelineRow(element);
    const key = row?.dataset.weqMotionKey;
    if (!active || loading || !scroll?.clientHeight || !row || key === undefined) return;
    const viewport = timelineViewport(scroll);
    if (viewport?.isUserScrolling?.()) return;
    // 更新已有内容仍需测量行高和固定阅读位置，只有新增的区域才淡入。
    const entering = selectors.filter((selector) => !row.querySelector(selector));
    if (this.detailLayout) {
      if (this.detailLayout.rows.has(key))
        this.queueDetails(this.detailLayout, key, entering, animateLayout);
      return;
    }
    const bounds = scroll.getBoundingClientRect();
    const rect = row.getBoundingClientRect();
    if (rect.height === 0 || rect.bottom <= bounds.top || rect.top >= bounds.bottom) return;
    this.queueDetails(
      {
        scroll,
        scope,
        jumpRevision,
        rows: visibleLayoutRows(scroll, TIMELINE_MESSAGE_SELECTOR, timelineKey, bounds),
        atEnd: this.props.live && this.props.pinnedToLatest.current,
        revision: viewport?.scrollRevision?.(),
      },
      key,
      entering,
      animateLayout,
    );
  };

  private applyDetails() {
    const layout = this.detailLayout;
    this.detailLayout = undefined;
    if (!layout) return;
    const { scroll, scope, rows, atEnd, changes, followingArrival } = layout;
    if (
      !this.props.active ||
      this.props.loading ||
      this.props.scope !== scope ||
      this.props.jumpRevision !== layout.jumpRevision ||
      this.props.scrollRef.current !== scroll
    )
      return;
    const viewport = timelineViewport(scroll);
    if (
      viewport?.isUserScrolling?.() ||
      (!followingArrival && layout.revision !== viewport?.scrollRevision?.())
    )
      return;

    const mounted = new Map<string, HTMLElement>();
    const affected = new Set<HTMLDivElement>();
    let lastChanged: string | undefined;
    let anchor: string | undefined;
    let resized = false;
    for (const element of scroll.querySelectorAll<HTMLElement>(TIMELINE_MESSAGE_SELECTOR)) {
      const wrapper = timelineRow(element);
      const key = wrapper?.dataset.weqMotionKey;
      if (!wrapper || key === undefined || !rows.has(key)) continue;
      mounted.set(key, element);
      if (changes.has(key)) {
        affected.add(wrapper);
        lastChanged = key;
        anchor = undefined;
        const old = rows.get(key)!;
        resized ||= Math.abs(old.bottom - old.top - element.getBoundingClientRect().height) >= 1;
      } else if (lastChanged !== undefined && anchor === undefined) {
        anchor = key;
      }
    }
    if (lastChanged === undefined) return;
    if (resized) {
      if (!followingArrival) this.motion.stop();
      if (scroll.classList.contains('is-virtualized')) viewport?.measureRows?.(affected);
      if (!followingArrival) {
        if (atEnd) {
          this.props.keepLatestInView();
        } else {
          // 优先固定下一条的上沿，消息分组或行间距变化时也能保住下方内容。
          const key = anchor ?? lastChanged;
          const old = rows.get(key)!;
          restoreReadingPosition(scroll, {
            anchorId: mounted.get(key)!.dataset.messageId,
            alignToEnd: anchor === undefined,
            bottomInset: scroll.clientHeight - old.bottom,
            offset: old.top,
            scrollTop: scroll.scrollTop,
          });
        }
      }
    }
    if (!allowsLayoutMotion(scroll)) return;
    const top = scroll.getBoundingClientRect().top;
    for (const [key, element] of mounted) {
      const wrapper = timelineRow(element)!;
      const selectors = changes.get(key);
      if (resized && !followingArrival && layout.animateLayout) {
        const offset = rows.get(key)!.top - (element.getBoundingClientRect().top - top);
        this.motion.shift(wrapper, offset, scroll.clientHeight, selectors !== undefined);
      }
      for (const selector of selectors ?? []) {
        const detail = selector ? wrapper.querySelector<HTMLElement>(selector) : element;
        if (detail) this.motion.reveal(detail);
      }
      if (key === lastChanged) break;
    }
  }

  override getSnapshotBeforeUpdate(previous: ChatTimelineProps) {
    const {
      active,
      scope,
      gaps,
      scrollRef,
      messages,
      loading,
      live,
      followLive,
      pinnedToLatest,
      jumpRevision,
      deleted,
      isHidden,
      unreadBoundary,
    } = this.props;
    const scroll = scrollRef.current;
    if (!active || !previous.active || scope !== previous.scope || !scroll?.clientHeight)
      return null;
    const changed = new Set<string>();
    const changedGapIds = new Set<string>();
    if (gaps !== previous.gaps) {
      for (const [id, gap] of previous.gaps) {
        if (gaps.get(id)?.id === gap.id) continue;
        changed.add(id);
        changedGapIds.add(gap.id);
      }
      for (const [id, gap] of gaps) if (previous.gaps.get(id)?.id !== gap.id) changed.add(id);
    }
    const isPurePrepend =
      messages !== previous.messages &&
      previous.messages.length > 0 &&
      messages.length > previous.messages.length &&
      previous.messages[0]?.id !== messages[0]?.id &&
      previous.messages.at(-1)?.id === messages.at(-1)?.id &&
      !changed.size &&
      deleted === previous.deleted &&
      isHidden === previous.isHidden &&
      unreadBoundary === previous.unreadBoundary;
    const edits =
      !loading &&
      !previous.loading &&
      !isPurePrepend &&
      jumpRevision === previous.jumpRevision &&
      (messages !== previous.messages ||
        this.props.displayRows !== previous.displayRows ||
        deleted !== previous.deleted ||
        isHidden !== previous.isHidden ||
        unreadBoundary !== previous.unreadBoundary);
    const atEnd = live && pinnedToLatest.current;
    const viewport = timelineViewport(scroll);
    const oldTail = previous.messages.at(-1);
    const newTail = messages.at(-1);
    // 消息变化会重建缺口表，只有实际增减的缺口才会改变旧行布局。
    const entryUpdate =
      !loading &&
      previous.loading &&
      atEnd &&
      previous.live &&
      jumpRevision === previous.jumpRevision &&
      !changed.size &&
      deleted === previous.deleted &&
      isHidden === previous.isHidden &&
      oldTail &&
      newTail &&
      messageKey(oldTail) !== messageKey(newTail);
    if (!changed.size && !edits && !entryUpdate) return null;
    let tail: readonly Message[] = [];
    if (
      (entryUpdate || (edits && followLive)) &&
      atEnd &&
      previous.live &&
      messages !== previous.messages &&
      !viewport?.isUserScrolling?.()
    ) {
      const index = oldTail
        ? messages.findLastIndex((message) => messageKey(message) === messageKey(oldTail))
        : -1;
      const appended = messages.length - index - 1;
      // 整窗替换和大批校准只淡入，免去逐行测量。进入定位与导航一样独立于实时跟随偏好。
      if (entryUpdate && (index < 0 || appended > 3))
        return { kind: 'batch' as const, oldTailId: index < 0 ? undefined : oldTail.id };
      const appendedDisplay =
        (this.props.displayRows?.length ?? messages.length) -
        (previous.displayRows?.length ?? previous.messages.length);
      if (
        (!oldTail || index >= 0) &&
        appended > 0 &&
        appended <= 3 &&
        (!this.props.displayRows || appendedDisplay === appended) &&
        allowsLayoutMotion(scroll)
      ) {
        const nextTail = messages.slice(index + 1).filter(({ id }) => !previous.isHidden(id));
        const unreadValid =
          !entryUpdate ||
          unreadBoundary === previous.unreadBoundary ||
          (unreadBoundary !== undefined && nextTail.some(({ id }) => id === unreadBoundary));
        if (unreadValid) tail = nextTail;
      }
    }
    if (entryUpdate && !tail.length) return { kind: 'measure' as const, oldTailId: oldTail.id };
    const bounds = scroll.getBoundingClientRect();
    const rows = visibleLayoutRows(scroll, TIMELINE_MESSAGE_SELECTOR, timelineKey, bounds);
    const firstUnread =
      edits && !unreadBoundary && this.props.unreadBoundaryClosing && previous.unreadBoundary
        ? messageElement(scroll, previous.unreadBoundary)
        : undefined;
    const firstUnreadRow = firstUnread && timelineRow(firstUnread);
    const firstUnreadKey = firstUnreadRow?.dataset.weqMotionKey;
    const dismissal =
      firstUnread && firstUnreadRow && firstUnreadKey !== undefined
        ? {
            key: firstUnreadKey,
            top: firstUnread.getBoundingClientRect().top - bounds.top,
            rowTop: firstUnreadRow.getBoundingClientRect().top - bounds.top,
          }
        : undefined;
    const states = new Map(
      [...rows].map(([key, { element }]) => [key, timelineRow(element)?.dataset.weqMotionState]),
    );
    const removed =
      edits &&
      [...rows.values()].some(
        ({ element }) =>
          isHidden(element.dataset.messageId!) && !previous.isHidden(element.dataset.messageId!),
      );
    const removedVisibleGap =
      changedGapIds.size > 0 &&
      visibleLayoutRows(
        scroll,
        '.weq-gap-band-button',
        (button) => {
          const id = button.closest<HTMLElement>('[data-message-id]')?.dataset.messageId;
          return id && changedGapIds.has(id) ? id : undefined;
        },
        bounds,
      ).size > 0;
    return {
      kind: 'rows' as const,
      rows,
      states,
      edits,
      removed,
      changed,
      removedVisibleGap,
      dismissal,
      tail,
      revision: viewport?.scrollRevision?.(),
      atEnd,
    };
  }

  override componentDidUpdate(
    previous: ChatTimelineProps,
    _state: unknown,
    snapshot: ReturnType<ChatTimelineTransition['getSnapshotBeforeUpdate']>,
  ) {
    const { active, scope, loading, live, jumpRevision, messages, scrollRef, unreadBoundary } =
      this.props;
    const scroll = scrollRef.current;
    if (
      !active ||
      scope !== previous.scope ||
      jumpRevision !== previous.jumpRevision ||
      loading ||
      (scroll && !allowsLayoutMotion(scroll))
    )
      this.motion.stop();
    if (!snapshot || !scroll) return;
    const viewport = timelineViewport(scroll);
    if (snapshot.kind !== 'rows') {
      // 原末行变成普通行后增加的间距也要在首次绘制前计入。
      if (snapshot.oldTailId && scroll.classList.contains('is-virtualized')) {
        const old = messageElement(scroll, snapshot.oldTailId);
        const row = old && timelineRow(old);
        if (row) viewport?.measureRows?.([row]);
      }
      const content = this.props.contentRef.current;
      if (
        snapshot.kind === 'batch' &&
        content &&
        allowsLayoutMotion(scroll) &&
        !viewport?.isUserScrolling?.()
      )
        this.motion.reveal(content);
      return;
    }
    const { dismissal } = snapshot;
    const mounted = new Map<string, HTMLElement>();
    const affectedRows = new Set<HTMLDivElement>();
    const reveal = new Map<string, HTMLElement>();
    let edited = snapshot.removed;
    let unreadMoved = false;
    const tailKeys = new Set(snapshot.tail.map(messageKey));
    for (const element of scroll.querySelectorAll<HTMLElement>(TIMELINE_MESSAGE_SELECTOR)) {
      const wrapper = timelineRow(element);
      const key = wrapper?.dataset.weqMotionKey;
      if (!wrapper || key === undefined) continue;
      mounted.set(key, element);
      const id = element.dataset.messageId!;
      if (snapshot.changed.has(id)) affectedRows.add(wrapper);
      if (!snapshot.edits) continue;
      const state = wrapper.dataset.weqMotionState;
      const old = snapshot.rows.get(key);
      const previousState = snapshot.states.get(key);
      if (old && previousState !== state && (previousState || state)) {
        this.queueDetails(
          { ...snapshot, scroll, scope, jumpRevision },
          key,
          state === 'deleted'
            ? ['.weq-msg-deleted-veil']
            : state === 'recalled'
              ? ['.weq-msg-recall-tag']
              : state === 'recall-tip'
                ? ['']
                : [],
        );
      }
      if (
        !old &&
        !tailKeys.has(key) &&
        (previous.isHidden(id) ||
          (state === 'recall-tip' &&
            live &&
            previous.live &&
            !previous.messages.some((message) => messageKey(message) === key)))
      ) {
        edited = true;
        affectedRows.add(wrapper);
        reveal.set(key, element);
      }
      if (
        unreadBoundary !== previous.unreadBoundary &&
        !tailKeys.has(key) &&
        (id === unreadBoundary || id === previous.unreadBoundary)
      ) {
        unreadMoved = true;
        affectedRows.add(wrapper);
        const divider = wrapper.querySelector<HTMLElement>('.weq-unread-divider');
        if (divider && !reveal.has(key)) reveal.set(key, divider);
      }
    }
    const reflow = snapshot.changed.size > 0 || edited || unreadMoved;
    if (reflow || tailKeys.size) this.motion.stop();
    if (tailKeys.size && scroll.classList.contains('is-virtualized')) {
      // 本次追加前的最后一行也会增加行间距。导航贴底前交付实际行高。
      const last = previous.messages.at(-1);
      for (const key of last ? [messageKey(last), ...tailKeys] : tailKeys) {
        const element = mounted.get(key);
        const row = element && timelineRow(element);
        if (row) affectedRows.add(row);
      }
    }
    if (reflow) {
      const anchor =
        dismissal && mounted.has(dismissal.key)
          ? ([dismissal.key, dismissal] as const)
          : [...snapshot.rows].find(([key]) => mounted.has(key));
      const anchorElement = anchor && mounted.get(anchor[0]);
      // 同帧交付新行高，别等下一轮 ResizeObserver 才补偿阅读位置。
      if (edited || (unreadMoved && !dismissal)) {
        for (const key of snapshot.rows.keys()) {
          const element = mounted.get(key);
          const wrapper = element && timelineRow(element);
          if (wrapper) affectedRows.add(wrapper);
        }
      }
      const anchorRow = anchorElement && timelineRow(anchorElement);
      viewport?.measureRows?.(
        affectedRows,
        !snapshot.atEnd &&
          anchorElement &&
          (dismissal || snapshot.changed.has(anchorElement.dataset.messageId!))
          ? anchorRow
          : null,
      );
      if (snapshot.revision !== viewport?.scrollRevision?.()) return;
      if (snapshot.atEnd) this.props.keepLatestInView();
      if (
        anchor &&
        anchorElement &&
        !tailKeys.size &&
        !snapshot.atEnd &&
        !viewport?.isUserScrolling?.()
      ) {
        restoreReadingPosition(scroll, {
          anchorId: anchorElement.dataset.messageId,
          offset: anchor[1].top,
          scrollTop: scroll.scrollTop,
        });
      }
    } else if (affectedRows.size) {
      viewport?.measureRows?.(affectedRows);
    }
    if (!snapshot.atEnd && snapshot.revision !== viewport?.scrollRevision?.()) return;
    if (
      loading ||
      jumpRevision !== previous.jumpRevision ||
      !allowsLayoutMotion(scroll) ||
      viewport?.isUserScrolling?.()
    )
      return;
    const oldIds = snapshot.removedVisibleGap ? new Set(previous.messages.map(messageKey)) : null;
    if (reflow) {
      const visible = visibleLayoutRows(scroll, TIMELINE_MESSAGE_SELECTOR, timelineKey);
      const fillsGap = oldIds && [...visible.keys()].some((key) => !oldIds.has(key));
      const shiftLimit = snapshot.removed
        ? Math.max(72, Math.min(144, scroll.clientHeight / 4))
        : 72;
      let fadedAfterRemoval = 0;
      if (dismissal && !tailKeys.size) {
        const element = mounted.get(dismissal.key);
        const row = element && timelineRow(element);
        if (row) {
          // 同行的时间和缺口在分界线上方，正文则与后续消息一起固定。
          const shift =
            dismissal.rowTop -
            (row.getBoundingClientRect().top - scroll.getBoundingClientRect().top);
          for (const child of row.children) {
            if (child.classList.contains('weq-unread-divider')) break;
            if (child instanceof HTMLElement) this.motion.shift(child, shift, shiftLimit);
          }
        }
      }
      for (const [key, { element, top }] of visible) {
        const old = snapshot.rows.get(key);
        const hint = reveal.get(key);
        // 补回大段历史时不让旧消息滑过新内容，也不反复量动画中的行高。
        if (dismissal && old && old.top < dismissal.top && !tailKeys.size && !fillsGap) {
          this.motion.shift(timelineRow(element)!, old.top - top, shiftLimit);
        } else if (
          old &&
          !tailKeys.size &&
          !fillsGap &&
          hint !== element &&
          (edited || snapshot.changed.size > 0)
        ) {
          const shift = old.top - top;
          this.motion.shift(element, shift, shiftLimit);
          if (snapshot.removed && !hint && shift > shiftLimit && fadedAfterRemoval < 2) {
            this.motion.reveal(element);
            fadedAfterRemoval++;
          }
        }
        if (hint) this.motion.reveal(hint);
        else if (oldIds && !oldIds.has(key)) this.motion.reveal(element);
      }
    }
    if (!tailKeys.size) return;
    if (this.detailLayout) this.detailLayout.followingArrival = true;
    // 等父层完成实际贴底再读取最终位置，仍在同一次绘制前启动过渡。
    queueMicrotask(() => {
      if (
        scrollRef.current !== scroll ||
        scope !== this.props.scope ||
        messages !== this.props.messages ||
        jumpRevision !== this.props.jumpRevision ||
        !this.props.active ||
        this.props.loading ||
        !allowsLayoutMotion(scroll) ||
        viewport?.isUserScrolling?.()
      )
        return;
      this.props.keepLatestInView();
      const viewportTop = scroll.getBoundingClientRect().top;
      const limit = scroll.clientHeight;
      let offset = 8;
      const shifts: Array<{ row: HTMLElement; distance: number }> = [];
      for (const [key, { top }] of snapshot.rows) {
        const element = mounted.get(key);
        const row = element && timelineRow(element);
        if (!element?.isConnected || !row) continue;
        const distance = top - (element.getBoundingClientRect().top - viewportTop);
        shifts.push({ row, distance });
        if (distance <= limit) offset = Math.max(offset, distance);
      }
      for (const { row, distance } of shifts) this.motion.shift(row, distance, limit);
      for (const key of tailKeys) {
        const element = mounted.get(key);
        const row = element && timelineRow(element);
        if (element?.isConnected && row && !snapshot.rows.has(key))
          this.motion.enterRow(row, offset);
      }
    });
  }

  override componentWillUnmount() {
    this.motion.stop();
    this.detailLayout = undefined;
  }

  override render() {
    return (
      <MessageLayoutContext.Provider value={this.captureDetails}>
        <ChatTimelineContent {...this.props} />
      </MessageLayoutContext.Provider>
    );
  }
}

export function ChatTimeline(props: ChatTimelineProps) {
  return <ChatTimelineTransition {...props} />;
}

const EMPTY_GROUP_SPANS: readonly MessageGroupSpan[] = [];

function resolveFirstLineOffset(rowEl: HTMLElement): number {
  if (rowEl.childElementCount <= 1) return 0;
  const lastChild = rowEl.lastElementChild;
  if (lastChild instanceof HTMLElement && lastChild.classList.contains('message-line')) {
    return lastChild.offsetTop;
  }
  const firstLineEl = rowEl.querySelector<HTMLElement>(':scope > .message-line');
  return firstLineEl ? firstLineEl.offsetTop : 0;
}

function computeScrollPreviewPlan(
  timeline: ReturnType<typeof useVirtualTimeline>,
  messages: readonly Message[],
  displayRows: readonly TimelineDisplayRow[] | undefined,
  groupPositions: readonly (MessageGroupPosition | undefined)[] | undefined,
  rowSpacing: (index: number) => number,
  deleted: ReadonlySet<string>,
  ownSenderId: string,
  avatarScope: BubbleAvatarScope,
  conversationType?: 'group' | 'direct',
): ScrollPreviewPlan | null {
  const { virtualizer, items, margin } = timeline;
  const range = virtualizer.range;
  const height = virtualizer.scrollRect?.height;
  const first = items[0];
  if (!range || !height || !first || !('size' in first)) return null;
  const mountedIndexes = new Set(items.map(({ index }) => index));
  return buildScrollPreviewPlan({
    range,
    viewportHeight: height,
    isScrolling: virtualizer.isScrolling,
    scrollDirection: virtualizer.scrollDirection,
    geometry: virtualizer.measurementsCache,
    mountedIndexes,
    firstMounted: first,
    margin,
    indexForOffset: (offset) => virtualizer.getVirtualItemForOffset(offset)?.index,
    messages,
    displayRows,
    groupPositions,
    rowSpacing,
    deleted,
    ownSenderId,
    avatarScope,
    conversationType,
  });
}

function renderScrollPreview(
  plan: ScrollPreviewPlan,
  selectionMode: boolean,
  avatarAlign: BubbleAvatarAlign,
  previewLayerRef: RefObject<HTMLDivElement | null>,
  previewRowRefs: RefObject<Map<Key, { el: HTMLDivElement; index: number }>>,
) {
  return (
    <div
      className="weq-timeline-scroll-preview-clip"
      data-selection-mode={selectionMode || undefined}
      aria-hidden="true"
      inert
    >
      <div
        ref={previewLayerRef}
        className="weq-timeline-scroll-preview"
        style={{ top: plan.top, height: plan.height }}
      >
        {plan.rows.map((row) => {
          const bindRow = (node: HTMLDivElement | null) => {
            if (node) previewRowRefs.current.set(row.key, { el: node, index: row.index });
            else previewRowRefs.current.delete(row.key);
          };
          return row.kind === 'system' ? (
            <div
              key={row.key}
              ref={bindRow}
              className="weq-timeline-scroll-preview-row"
              data-kind="system"
              data-privacy-sensitive
              style={{ top: row.top, maxHeight: row.maxHeight }}
            >
              <span className="weq-timeline-scroll-preview-system">{row.text}</span>
            </div>
          ) : (
            <div
              key={row.key}
              ref={bindRow}
              className="weq-timeline-scroll-preview-row"
              data-self={row.self || undefined}
              data-grouped={row.grouped || undefined}
              data-muted={row.muted || undefined}
              data-avatar-align={avatarAlign === 'bottom' ? 'bottom' : undefined}
              style={{ top: row.top, maxHeight: row.maxHeight }}
            >
              {row.hideAvatar ? null : !row.grouped ? (
                <span className="weq-timeline-scroll-preview-avatar" />
              ) : (
                <span className="weq-timeline-scroll-preview-avatar-spacer" />
              )}
              <div className="weq-timeline-scroll-preview-body">
                {row.media ? (
                  <div
                    className="weq-timeline-scroll-preview-media"
                    style={{ width: row.media.width, height: row.media.height }}
                  >
                    <span>{row.media.label}</span>
                  </div>
                ) : null}
                {row.text ? (
                  <div
                    className="weq-timeline-scroll-preview-bubble"
                    data-privacy-sensitive
                    style={{
                      maxHeight: row.media
                        ? Math.max(28, row.maxHeight - row.media.height - 6)
                        : row.maxHeight,
                    }}
                  >
                    {row.text}
                  </div>
                ) : null}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function ChatTimelineContent({
  messages,
  displayRows,
  onMissingScrollTarget,
  groupPositions,
  orderedIds,
  scrollRef,
  contentRef,
  scope,
  active,
  loading,
  jumpRevision,
  predownloadScene,
  prewarmBudgetMiB,
  deleted,
  ownSenderId,
  selectionMode,
  renderStickyAvatar,
  observeMessageVisibility,
  children,
}: ChatTimelineProps) {
  const multiImageLayout = usePreferenceValue('multiImageLayout');
  const bubbleAvatarScope = useBubbleLayoutPreference('bubbleAvatarScope');
  const bubbleAvatarAlign = useBubbleLayoutPreference('bubbleAvatarAlign');
  const [scrollPaddingBottom, setScrollPaddingBottom] = useState(20);
  const ids = useMemo(
    () => (displayRows ? displayRows.map((row) => row.id) : messages.map(({ id }) => id)),
    [displayRows, messages],
  );
  const keys = useMemo(
    () => (displayRows ? displayRows.map((row) => row.key) : messages.map(messageKey)),
    [displayRows, messages],
  );
  const totalCount = displayRows ? displayRows.length : messages.length;
  const rowSpacing = useCallback(
    (index: number) => {
      if (!displayRows)
        return messageTimelineSpacing(groupPositions?.[index], index === messages.length - 1);
      if (index === displayRows.length - 1) return 0;
      const row = displayRows[index];
      const next = displayRows[index + 1];
      if (row?.kind === 'fold-header') return row.group.kind === 'shielded-member' ? 10 : 8;
      if (row?.kind === 'message' && row.foldGroupId) {
        if (row.foldKind === 'shielded-member') {
          if (next?.kind === 'fold-footer' && next.group.id === row.foldGroupId) {
            return 10;
          }
          return messageTimelineSpacing(groupPositions?.[row.messageIndex], false);
        }
        if (next?.kind === 'fold-footer' && next.group.id === row.foldGroupId) {
          return 8;
        }
        if (next?.kind === 'message' && next.foldGroupId === row.foldGroupId) {
          return 4;
        }
        return messageTimelineSpacing(undefined, false);
      }
      const position = row?.kind === 'message' ? groupPositions?.[row.messageIndex] : undefined;
      return messageTimelineSpacing(position, false);
    },
    [displayRows, groupPositions, messages.length],
  );
  const mobileWeb = useMobileWebLayout();
  // 首帧按当前布局直接定估算行宽：单栏移动端取实际视口宽度，桌面宽窗保持 36 字默认估算，
  // 避免首帧后二次重扫 O(N) 消息且虚拟列表 measurementsCache 不会因 estimateSize 变化失效。
  const estimatedCharsPerLine = useMemo(() => {
    if (!mobileWeb) return 36;
    const width =
      scrollRef.current?.clientWidth ||
      (typeof window !== 'undefined' ? window.innerWidth : undefined);
    return estimateTimelineCharsPerLine(width);
  }, [mobileWeb, scope, scrollRef]);
  const estimatedHeights = useMemo(
    () =>
      displayRows
        ? displayRows.map((row, index) =>
            row.kind === 'message'
              ? (row.foldGroupId && row.foldKind !== 'shielded-member'
                  ? row.message.emptyKind === 'syncPlaceholder'
                    ? 26
                    : 30
                  : estimateTimelineRowHeight(row.message, {
                      multiImageLayout,
                      charsPerLine: estimatedCharsPerLine,
                    })) + rowSpacing(index)
              : (row.kind === 'fold-collapsed' ? 36 : 28) + rowSpacing(index),
          )
        : messages.map(
            (message, index) =>
              estimateTimelineRowHeight(message, {
                multiImageLayout,
                charsPerLine: estimatedCharsPerLine,
              }) + rowSpacing(index),
          ),
    [displayRows, messages, multiImageLayout, estimatedCharsPerLine, rowSpacing],
  );
  const estimateSize = useCallback(
    (index: number) => estimatedHeights[index] ?? 96,
    [estimatedHeights],
  );
  const pixelRatio = globalThis.devicePixelRatio || 1;
  const warmBytesAt = useMemo(() => {
    const sizes = new Map<number, number>();
    return (index: number) => {
      const cached = sizes.get(index);
      if (cached !== undefined) return cached;
      const row = displayRows?.[index];
      const message = displayRows
        ? row?.kind === 'message'
          ? row.message
          : undefined
        : messages[index];
      const bytes = message ? estimateTimelinePrewarmBytes(message, pixelRatio) : 0;
      sizes.set(index, bytes);
      return bytes;
    };
  }, [displayRows, messages, pixelRatio]);
  const syncStickyTracksRef = useRef<(allowDomMeasure?: boolean) => void>(() => {});
  const syncPreviewLayoutRef = useRef<() => void>(() => {});
  const handleMeasurementsChange = useCallback(() => {
    // 刚由 applyDirectStyles 写完行高与位置：只用缓存偏移同步吸顶头像轨道与滚动预览层，不在此处读 offsetTop 触发回流。
    syncStickyTracksRef.current(false);
    syncPreviewLayoutRef.current();
  }, []);
  const timeline = useVirtualTimeline({
    ids,
    keys,
    orderedIds,
    scrollRef,
    scope,
    active,
    estimateSize,
    warmBytesAt,
    warmBudgetBytes: normalizeChatMessagePrewarmMiB(prewarmBudgetMiB) * 1024 * 1024,
    onMissingScrollTarget,
    onMeasurementsChange: handleMeasurementsChange,
  });
  useChatImagePredownload({
    active,
    loading,
    scope,
    scene: predownloadScene,
    jumpRevision,
    messages,
    displayRows,
    scrollRef,
    timeline,
  });
  void totalCount;
  // 纯滚动只改变列表范围。完整行的布局和内容沿用父组件这次生成的节点。
  const rowCache = useMemo<TimelineRowCache>(
    () => new Map(),
    [children, rowSpacing, timeline.measure],
  );
  useLayoutEffect(() => {
    const mounted = new Set(timeline.items.map(({ index }) => index));
    for (const index of rowCache.keys()) if (!mounted.has(index)) rowCache.delete(index);
  }, [rowCache, timeline.items]);
  const { containerRef } = timeline;
  const captureContent = useCallback(
    (element: HTMLDivElement | null) => {
      contentRef.current = element;
      containerRef(element);
    },
    [contentRef, containerRef],
  );
  const renderedItems = timeline.enabled ? timeline.items : null;
  const visibility = useRef<TimelineVisibility | undefined>(undefined);
  useLayoutEffect(
    () => () => {
      visibility.current?.dispose();
      visibility.current = undefined;
    },
    [observeMessageVisibility],
  );
  useLayoutEffect(() => {
    // 父层布局 effect 可能会先定位到底部或恢复阅读位置，再据此报告可见消息。
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      if (!visibility.current) visibility.current = observeMessageVisibility();
      visibility.current?.syncRows();
    });
    return () => {
      cancelled = true;
    };
  }, [observeMessageVisibility, renderedItems]);
  const stickyAvatarEnabled = Boolean(renderStickyAvatar);
  const groupSpans = useMemo(
    () =>
      stickyAvatarEnabled
        ? stickyAvatarSpans({
            messages,
            groupPositions,
            rowMessageIndex: displayRows
              ? (rowIndex) => {
                  const row = displayRows[rowIndex];
                  return row?.kind === 'message' ? row.messageIndex : undefined;
                }
              : undefined,
            rowCount: displayRows ? displayRows.length : messages.length,
          })
        : EMPTY_GROUP_SPANS,
    [displayRows, groupPositions, messages, stickyAvatarEnabled],
  );
  const visibleSpans = useMemo(() => {
    if (!active || !groupSpans.length || !timeline.items.length) return EMPTY_GROUP_SPANS;
    if (!timeline.enabled) return groupSpans;
    return visibleMessageGroupSpans(
      groupSpans,
      timeline.items.map(({ index }) => index),
    );
  }, [active, groupSpans, timeline.enabled, timeline.items]);
  const stickyTrackRefs = useRef(new Map<Key, HTMLDivElement>());
  const firstLineOffsetsRef = useRef(new Map<Key, number>());
  const stickyScopeRef = useRef(scope);
  if (stickyScopeRef.current !== scope) {
    stickyScopeRef.current = scope;
    firstLineOffsetsRef.current.clear();
  }
  const syncStickyTracks = useCallback(
    (allowDomMeasure = true) => {
      const contentEl = contentRef.current;
      if (!active || !visibleSpans.length || !contentEl) return;
      const trackMap = stickyTrackRefs.current;
      const offsets = firstLineOffsetsRef.current;
      const updates: Array<{ trackEl: HTMLDivElement; top: number; height: number } | null> = [];
      if (timeline.enabled) {
        const virtualizer = timeline.virtualizer;
        const cache = virtualizer.measurementsCache;
        const scrollMargin = virtualizer.options.scrollMargin;
        const holdOffset = virtualizer.getHoldOffset();
        const elementsCache = virtualizer.elementsCache;
        for (const span of visibleSpans) {
          const firstKey = keys[span.firstRowIndex];
          if (firstKey === undefined) continue;
          const trackEl = trackMap.get(firstKey);
          if (!trackEl) continue;
          const firstM = cache[span.firstRowIndex];
          const lastM = cache[span.lastRowIndex];
          if (!firstM || !lastM) {
            updates.push(null);
            continue;
          }
          const firstRowEl = elementsCache.get(firstKey);
          let firstLineOffset = offsets.get(firstKey) ?? 0;
          if (firstRowEl?.isConnected) {
            if (firstRowEl.childElementCount <= 1) {
              firstLineOffset = 0;
              offsets.set(firstKey, 0);
            } else if (allowDomMeasure || !offsets.has(firstKey)) {
              firstLineOffset = resolveFirstLineOffset(firstRowEl);
              offsets.set(firstKey, firstLineOffset);
            }
          }
          const { top, height } = stickyAvatarTrackBounds({
            firstRowStart: firstM.start,
            lastRowEnd: lastM.end,
            scrollMargin,
            holdOffset,
            firstLineOffset,
            lastRowSpacing: rowSpacing(span.lastRowIndex),
          });
          updates.push({ trackEl, top, height });
        }
        if (offsets.size > 256) {
          const activeKeys = new Set<Key>();
          for (const span of visibleSpans) {
            const firstKey = keys[span.firstRowIndex];
            if (firstKey !== undefined) activeKeys.add(firstKey);
          }
          for (const key of offsets.keys()) {
            if (!activeKeys.has(key)) offsets.delete(key);
          }
        }
      } else {
        const rowEls = new Map<number, HTMLElement>();
        for (const child of contentEl.children) {
          if (
            child instanceof HTMLElement &&
            child.classList.contains('weq-virtual-timeline-row')
          ) {
            const idx = Number(child.dataset.index);
            if (Number.isInteger(idx)) rowEls.set(idx, child);
          }
        }
        for (const span of visibleSpans) {
          const firstKey = keys[span.firstRowIndex];
          if (firstKey === undefined) continue;
          const trackEl = trackMap.get(firstKey);
          if (!trackEl) continue;
          const firstRowEl = rowEls.get(span.firstRowIndex);
          const lastRowEl = rowEls.get(span.lastRowIndex);
          if (!firstRowEl || !lastRowEl) {
            updates.push(null);
            continue;
          }
          const top = firstRowEl.offsetTop + resolveFirstLineOffset(firstRowEl);
          const bottom =
            lastRowEl.offsetTop + lastRowEl.offsetHeight - rowSpacing(span.lastRowIndex);
          updates.push({ trackEl, top, height: Math.max(0, bottom - top) });
        }
      }
      for (const update of updates) {
        if (!update) continue;
        const { trackEl, top, height } = update;
        const nextTop = `${top}px`;
        const nextHeight = `${height}px`;
        if (trackEl.style.top !== nextTop) trackEl.style.top = nextTop;
        if (trackEl.style.height !== nextHeight) trackEl.style.height = nextHeight;
      }
    },
    [active, contentRef, keys, rowSpacing, timeline.enabled, timeline.virtualizer, visibleSpans],
  );
  syncStickyTracksRef.current = syncStickyTracks;
  useLayoutEffect(() => {
    syncStickyTracks(true);
  }, [
    syncStickyTracks,
    renderedItems,
    scope,
    selectionMode,
    timeline.margin,
    bubbleAvatarScope,
    bubbleAvatarAlign,
  ]);
  useEffect(() => {
    const contentEl = contentRef.current;
    // 虚拟模式已由 virtualizer 行级 ResizeObserver + onMeasurementsChange 同步轨道，
    // 非虚拟短列表（<= 40 行）仅监听容器尺寸变化；两种模式在纯滚动期均零 JS。
    if (timeline.enabled || !active || !visibleSpans.length || !contentEl) return;
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      syncStickyTracksRef.current();
    });
    ro.observe(contentEl);
    return () => ro.disconnect();
  }, [active, contentRef, timeline.enabled, visibleSpans.length]);

  const stickyLayerRef = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll || bubbleAvatarAlign !== 'bottom') return;
    const computed = getComputedStyle(scroll);
    const rawPaddingBottom = Number.parseFloat(computed.paddingBottom) || 0;
    const panelExtraRaw = computed.getPropertyValue('--mobile-composer-panel-extra');
    const resolvedPanelExtraPx = stickyLayerRef.current
      ? Number.parseFloat(getComputedStyle(stickyLayerRef.current).scrollMarginBottom) || 0
      : 0;
    const singleLayout =
      typeof document !== 'undefined' && document.documentElement.dataset.weqLayout === 'single';
    const next = resolveBaseScrollPaddingBottom({
      rawPaddingBottom,
      panelExtraRaw,
      resolvedPanelExtraPx,
      singleLayout,
    });
    setScrollPaddingBottom((prev) => (prev === next ? prev : next));
  }, [bubbleAvatarAlign, mobileWeb, scope, scrollRef, timeline.margin]);
  const stickyLayerStyle = useMemo(
    () =>
      ({
        '--weq-sticky-scroll-padding-top': `${timeline.margin}px`,
        '--weq-sticky-scroll-padding-bottom': `${scrollPaddingBottom}px`,
      }) as CSSProperties,
    [scrollPaddingBottom, timeline.margin],
  );
  const sceneConversationType: 'group' | 'direct' | undefined =
    predownloadScene === 'group' ? 'group' : predownloadScene === 'c2c' ? 'direct' : undefined;
  const stickyAvatarTracks =
    active && renderStickyAvatar && visibleSpans.length > 0
      ? visibleSpans
          .map((span) => {
            const message = messages[span.firstMessageIndex];
            const firstKey = keys[span.firstRowIndex];
            if (!message || firstKey === undefined) return null;
            const content = renderStickyAvatar(message);
            if (!content) return null;
            const conversationType =
              sceneConversationType ??
              (isValidElement<{ conversation?: { type?: string } }>(content.node)
                ? content.node.props.conversation?.type
                : undefined);
            if (
              !shouldShowBubbleAvatar({
                scope: bubbleAvatarScope,
                mine: content.mine,
                conversationType,
              })
            ) {
              return null;
            }
            return (
              <div
                key={firstKey}
                className="weq-sticky-avatar-track"
                data-sticky-span={`${span.firstRowIndex}-${span.lastRowIndex}`}
                ref={(node) => {
                  if (node) stickyTrackRefs.current.set(firstKey, node);
                  else stickyTrackRefs.current.delete(firstKey);
                }}
              >
                <div
                  className={`weq-sticky-avatar-item${content.mine ? ' is-mine' : ''}${content.deleted ? ' is-deleted' : ''}${selectionMode ? ' is-selection-mode' : ''}`}
                >
                  {content.node}
                </div>
              </div>
            );
          })
          .filter(Boolean)
      : [];
  const stickyAvatar =
    stickyAvatarTracks.length > 0 ? (
      <div
        ref={stickyLayerRef}
        className="weq-sticky-avatar-layer"
        data-avatar-align={bubbleAvatarAlign === 'bottom' ? 'bottom' : undefined}
        style={stickyLayerStyle}
      >
        {stickyAvatarTracks}
      </div>
    ) : null;

  const previewLayerRef = useRef<HTMLDivElement | null>(null);
  const previewRowRefs = useRef(new Map<Key, { el: HTMLDivElement; index: number }>());
  const previewPlan =
    active && timeline.enabled
      ? computeScrollPreviewPlan(
          timeline,
          messages,
          displayRows,
          groupPositions,
          rowSpacing,
          deleted,
          ownSenderId,
          bubbleAvatarScope,
          sceneConversationType,
        )
      : null;
  const previewPlanRef = useRef<ScrollPreviewPlan | null>(previewPlan);
  previewPlanRef.current = previewPlan;
  const syncPreviewLayout = useCallback(() => {
    const layerEl = previewLayerRef.current;
    const plan = previewPlanRef.current;
    if (!active || !timeline.enabled || !layerEl || !plan) return;
    const virtualizer = timeline.virtualizer;
    const cache = virtualizer.measurementsCache;
    const firstRow = cache[plan.startIndex];
    const lastRow = cache[plan.endIndex];
    if (!firstRow || !lastRow) return;
    const originOffset = virtualizer.options.scrollMargin + virtualizer.getHoldOffset();
    const nextTop = `${firstRow.start - originOffset}px`;
    const nextHeight = `${Math.max(0, lastRow.end - firstRow.start)}px`;
    if (layerEl.style.top !== nextTop) layerEl.style.top = nextTop;
    if (layerEl.style.height !== nextHeight) layerEl.style.height = nextHeight;
    for (const { el, index } of previewRowRefs.current.values()) {
      const row = cache[index];
      if (!row) continue;
      const rowTop = `${row.start - firstRow.start}px`;
      if (el.style.top !== rowTop) el.style.top = rowTop;
    }
  }, [active, timeline.enabled, timeline.virtualizer]);
  syncPreviewLayoutRef.current = syncPreviewLayout;
  useLayoutEffect(() => {
    syncPreviewLayout();
  }, [syncPreviewLayout, previewPlan, timeline.margin]);

  // 完整行尚未挂载的位置用主题一致的轻量气泡兜底：静止时仅在缓冲区外保留紧凑待命带
  // （避免突然快滚或拖拽滚动条的首帧闪白），滚动中再按视口方向扩展覆盖范围，不挂滤镜层。
  const preview = previewPlan
    ? renderScrollPreview(
        previewPlan,
        Boolean(selectionMode),
        bubbleAvatarAlign,
        previewLayerRef,
        previewRowRefs,
      )
    : null;
  return children(timeline, captureContent, rowSpacing, preview, rowCache, stickyAvatar);
}
