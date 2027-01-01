import { eventTimeFormatter, preciseTimeFormatter, timeDate } from '@weq/time';
import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Lightbulb, RefreshCw } from 'lucide-react';
import type { ReplySuggestionHistoryEntry } from '@weq/service';
import { userErrorMessage } from '../../lib/formatUserError';

const timestamp = eventTimeFormatter;
const HISTORY_ROW_HEIGHT = 34;
const HISTORY_OVERSCAN = 6;
const DEFAULT_VIEWPORT_HEIGHT = Math.ceil(HISTORY_ROW_HEIGHT * 3.5) + 1;

interface HistoryWindow {
  start: number;
  end: number;
}

function computeHistoryWindow(
  count: number,
  scrollTop: number,
  viewportHeight: number,
): HistoryWindow {
  if (count <= 0) return { start: 0, end: 0 };
  const visibleHeight = viewportHeight > 0 ? viewportHeight : DEFAULT_VIEWPORT_HEIGHT;
  const start = Math.max(0, Math.floor(scrollTop / HISTORY_ROW_HEIGHT) - HISTORY_OVERSCAN);
  const end = Math.min(
    count,
    Math.ceil((scrollTop + visibleHeight) / HISTORY_ROW_HEIGHT) + HISTORY_OVERSCAN,
  );
  return { start, end };
}

function computeBottomWindow(count: number, viewportHeight: number): HistoryWindow {
  if (count <= 0) return { start: 0, end: 0 };
  const visibleHeight = viewportHeight > 0 ? viewportHeight : DEFAULT_VIEWPORT_HEIGHT;
  const maxScrollTop = Math.max(0, count * HISTORY_ROW_HEIGHT - visibleHeight);
  return computeHistoryWindow(count, maxScrollTop, visibleHeight);
}

const ReplySuggestionHistoryRow = memo(function ReplySuggestionHistoryRow({
  entry,
  onDetails,
  onInsert,
  onLocate,
}: {
  entry: ReplySuggestionHistoryEntry;
  onDetails: (id: string, anchor: HTMLButtonElement) => void;
  onInsert: (text: string) => void;
  onLocate?: (target: ReplySuggestionHistoryEntry['target']) => void | Promise<void>;
}) {
  return (
    <div className="weq-int-history-row">
      <button
        type="button"
        className="weq-int-suggest-refresh weq-int-suggest-locate"
        title={`定位到本次推荐的最后一条输入消息（${timestamp.format(entry.target.sendTime * 1000)}）`}
        aria-label="定位到本次推荐的最后一条输入消息"
        disabled={!onLocate}
        onClick={() => void onLocate?.(entry.target)}
      >
        <Lightbulb size={12} className="weq-int-suggest-icon" aria-hidden />
      </button>
      <div className="weq-int-history-replies">
        {entry.suggestions.map((suggestion) => (
          <button
            key={`${suggestion.tone ?? ''}:${suggestion.text}`}
            type="button"
            className="weq-int-suggest-pill"
            title={suggestion.text}
            onClick={() => onInsert(suggestion.text)}
          >
            {suggestion.tone ? (
              <span className="weq-int-suggest-tone">{suggestion.tone}</span>
            ) : null}
            <span className="weq-int-suggest-text">{suggestion.text}</span>
          </button>
        ))}
      </div>
      <button
        type="button"
        className="weq-int-history-date"
        title={`查看本轮推荐详情\n${preciseTimeFormatter.format(entry.createdAt)}（北京时间）`}
        aria-label="查看本轮推荐详情"
        onClick={(event) => onDetails(entry.id, event.currentTarget)}
      >
        <time dateTime={timeDate(entry.createdAt)?.toISOString()}>
          {timestamp.format(entry.createdAt)}
        </time>
      </button>
    </div>
  );
});

function computeAvailableHistoryHeight(
  pane: HTMLElement | null,
  suggest: HTMLElement | null,
): number {
  if (!pane || pane.clientHeight <= 0) return DEFAULT_VIEWPORT_HEIGHT;
  const header = pane.querySelector<HTMLElement>(':scope > .chat-header');
  const composer = pane.querySelector<HTMLElement>(':scope > .composer');
  const meme = pane.querySelector<HTMLElement>(':scope > .weq-meme-suggest');
  const bar = suggest?.querySelector<HTMLElement>(':scope > .weq-int-suggest-bar');
  const headerHeight = header ? header.getBoundingClientRect().height : 0;
  const composerHeight = composer ? composer.getBoundingClientRect().height : 0;
  const memeHeight = meme ? meme.getBoundingClientRect().height : 0;
  const barRectHeight = bar ? bar.getBoundingClientRect().height : 0;
  const barHeight = barRectHeight > 0 ? barRectHeight : HISTORY_ROW_HEIGHT;
  return Math.max(
    0,
    (pane.clientHeight - headerHeight - composerHeight - memeHeight - barHeight) / 2,
  );
}

export function ReplySuggestionHistory({
  history,
  currentRoundId,
  archivedWhileFetching,
  closing = false,
  onDetails,
  onInsert,
  onLocate,
}: {
  history: {
    data?: ReplySuggestionHistoryEntry[];
    isLoading: boolean;
    isFetching: boolean;
    error: { message: string } | null;
    refetch: () => unknown;
  };
  currentRoundId?: string;
  archivedWhileFetching?: ReplySuggestionHistoryEntry;
  closing?: boolean;
  onDetails: (id: string, anchor: HTMLButtonElement) => void;
  onInsert: (text: string) => void;
  onLocate?: (target: ReplySuggestionHistoryEntry['target']) => void | Promise<void>;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const lastContentHeightRef = useRef<string | null>(null);
  const lastResolvedHeightRef = useRef<string | null>(null);
  const lastScrollbarWidthRef = useRef<string | null>(null);
  const pinnedToBottomRef = useRef(true);
  const programmaticScrollTopRef = useRef<number | null>(null);

  // 同样的文字可能属于不同轮次，只按正式栏持有的轮次 ID 去重。
  const entries = useMemo(() => {
    const list = (history.data ?? []).filter((entry) => entry.id !== currentRoundId).reverse();
    if (archivedWhileFetching) list.push(archivedWhileFetching);
    return list;
  }, [history.data, currentRoundId, archivedWhileFetching]);

  const [windowRange, setWindowRange] = useState<HistoryWindow>(() =>
    computeBottomWindow(entries.length, DEFAULT_VIEWPORT_HEIGHT),
  );

  const syncWindow = useCallback((count: number, scrollTop: number, viewportHeight: number) => {
    const next = computeHistoryWindow(count, scrollTop, viewportHeight);
    setWindowRange((prev) => (prev.start === next.start && prev.end === next.end ? prev : next));
  }, []);

  const hasDynamicState = Boolean(history.error) || entries.length === 0;

  useLayoutEffect(() => {
    if (closing) return;
    const scroll = scrollRef.current;
    const content = contentRef.current;
    if (!content || !scroll) return;
    const pane = scroll.closest<HTMLElement>('.chat-pane');
    const suggest = scroll.closest<HTMLElement>('.weq-int-suggest');
    const host = suggest ?? pane;

    const applyMetrics = (forcePinToBottom: boolean) => {
      const measuredHeight = hasDynamicState
        ? content.getBoundingClientRect().height + 1
        : entries.length * HISTORY_ROW_HEIGHT + 1;
      if (pane) {
        const nextHeight = `${measuredHeight}px`;
        if (lastContentHeightRef.current !== nextHeight) {
          lastContentHeightRef.current = nextHeight;
          pane.style.setProperty('--weq-int-history-content-height', nextHeight);
        }
      }

      if (host) {
        const resolvedHeight = Math.min(
          measuredHeight,
          DEFAULT_VIEWPORT_HEIGHT,
          computeAvailableHistoryHeight(pane, suggest),
        );
        const nextResolved = `${resolvedHeight}px`;
        if (lastResolvedHeightRef.current !== nextResolved) {
          lastResolvedHeightRef.current = nextResolved;
          host.style.setProperty('--weq-int-history-height', nextResolved);
        }
      }

      if (host) {
        const nextScrollbar = `${scroll.offsetWidth - scroll.clientWidth}px`;
        if (lastScrollbarWidthRef.current !== nextScrollbar) {
          lastScrollbarWidthRef.current = nextScrollbar;
          host.style.setProperty('--weq-int-history-scrollbar-width', nextScrollbar);
        }
      }

      if (forcePinToBottom || pinnedToBottomRef.current) {
        scroll.scrollTop = scroll.scrollHeight;
        programmaticScrollTopRef.current = scroll.scrollTop;
        if (scroll.clientHeight === 0) {
          const next = computeBottomWindow(entries.length, DEFAULT_VIEWPORT_HEIGHT);
          setWindowRange((prev) =>
            prev.start === next.start && prev.end === next.end ? prev : next,
          );
          return;
        }
      }
      syncWindow(entries.length, scroll.scrollTop, scroll.clientHeight);
    };

    applyMetrics(pinnedToBottomRef.current);

    let frame = 0;
    const scheduleMetrics = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => applyMetrics(false));
    };
    const observer = new ResizeObserver(scheduleMetrics);
    let observedMeme: HTMLElement | null = null;
    const syncMemeObservation = () => {
      const nextMeme = pane?.querySelector<HTMLElement>(':scope > .weq-meme-suggest') ?? null;
      if (nextMeme === observedMeme) return;
      if (observedMeme) observer.unobserve(observedMeme);
      observedMeme = nextMeme;
      if (observedMeme) observer.observe(observedMeme);
    };
    observer.observe(scroll);
    let paneMutation: MutationObserver | null = null;
    if (pane) {
      observer.observe(pane);
      const composer = pane.querySelector<HTMLElement>(':scope > .composer');
      if (composer) observer.observe(composer);
      syncMemeObservation();
      if (typeof MutationObserver !== 'undefined') {
        paneMutation = new MutationObserver(() => {
          syncMemeObservation();
          scheduleMetrics();
        });
        paneMutation.observe(pane, { childList: true });
      }
    }
    if (hasDynamicState) observer.observe(content);

    return () => {
      observer.disconnect();
      paneMutation?.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [closing, entries.length, hasDynamicState, syncWindow]);

  useLayoutEffect(() => {
    const scroll = scrollRef.current;
    const pane = scroll?.closest<HTMLElement>('.chat-pane');
    const suggest = scroll?.closest<HTMLElement>('.weq-int-suggest');
    const host = suggest ?? pane;
    return () => {
      lastContentHeightRef.current = null;
      lastResolvedHeightRef.current = null;
      lastScrollbarWidthRef.current = null;
      pane?.style.removeProperty('--weq-int-history-content-height');
      host?.style.removeProperty('--weq-int-history-height');
      host?.style.removeProperty('--weq-int-history-scrollbar-width');
    };
  }, []);

  const handleScroll = useCallback(() => {
    const scroll = scrollRef.current;
    if (!scroll) return;
    if (
      programmaticScrollTopRef.current !== null &&
      Math.abs(scroll.scrollTop - programmaticScrollTopRef.current) <= 1
    ) {
      programmaticScrollTopRef.current = null;
    } else {
      programmaticScrollTopRef.current = null;
      if (scroll.clientHeight > 0 && scroll.scrollHeight > scroll.clientHeight + 1) {
        pinnedToBottomRef.current =
          scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop <= 2;
      }
    }
    syncWindow(entries.length, scroll.scrollTop, scroll.clientHeight);
  }, [entries.length, syncWindow]);

  const clampedStart = Math.min(windowRange.start, entries.length);
  const clampedEnd = Math.min(Math.max(windowRange.end, clampedStart), entries.length);
  const topSpacerHeight = clampedStart * HISTORY_ROW_HEIGHT;
  const bottomSpacerHeight = (entries.length - clampedEnd) * HISTORY_ROW_HEIGHT;
  const visibleEntries = entries.slice(clampedStart, clampedEnd);

  return (
    <div
      className="weq-int-history"
      ref={scrollRef}
      role="region"
      aria-label="推荐回复历史"
      aria-busy={history.isFetching}
      onScroll={handleScroll}
    >
      <div ref={contentRef}>
        {history.error ? (
          <div className="weq-int-history-state" role="alert">
            <span>回复历史读取失败：{userErrorMessage(history.error)}</span>
            <button
              type="button"
              className="weq-int-suggest-refresh"
              title="重试读取历史"
              aria-label="重试读取回复历史"
              disabled={history.isFetching}
              onClick={() => void history.refetch()}
            >
              <RefreshCw size={13} />
            </button>
          </div>
        ) : null}
        {!entries.length ? (
          <div className="weq-int-history-state" role="status">
            {history.isLoading ? '正在读取回复历史…' : history.error ? null : '暂无推荐回复历史'}
          </div>
        ) : (
          <>
            {topSpacerHeight > 0 ? (
              <div style={{ height: topSpacerHeight }} aria-hidden="true" />
            ) : null}
            {visibleEntries.map((entry) => (
              <ReplySuggestionHistoryRow
                key={entry.id}
                entry={entry}
                onDetails={onDetails}
                onInsert={onInsert}
                onLocate={onLocate}
              />
            ))}
            {bottomSpacerHeight > 0 ? (
              <div style={{ height: bottomSpacerHeight }} aria-hidden="true" />
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}
