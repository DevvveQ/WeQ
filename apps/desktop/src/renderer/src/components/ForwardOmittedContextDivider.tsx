import type { MouseEvent as ReactMouseEvent, ReactElement } from 'react';
import { ArrowUpRight, ChevronDown, ChevronUp, Loader2 } from 'lucide-react';
import { formatDateTime, unixDate } from '@weq/time';
import type {
  OmittedContextCursor,
  OmittedContextGap,
  OmittedContextMessageItem,
  OmittedContextPageResult,
} from '@weq/service';
import { QqMessageContent } from './QqMessageContent';

export interface OmittedGapUiState {
  expanded: boolean;
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
  items: OmittedContextMessageItem[];
  hasMore: boolean;
  nextCursor?: OmittedContextCursor;
}

export const INITIAL_OMITTED_GAP_STATE: OmittedGapUiState = {
  expanded: false,
  loading: false,
  loadingMore: false,
  error: null,
  items: [],
  hasMore: false,
};

export function omittedGapCollapsedLabel(gap: OmittedContextGap): string {
  if (gap.position === 'before-head') {
    return `此前还有 ${gap.displayCount} 条本地消息`;
  }
  if (gap.position === 'after-tail') {
    return `此后还有 ${gap.displayCount} 条本地消息`;
  }
  return `本地省略了 ${gap.displayCount} 条消息`;
}

/** 合并分页拉取的省略上下文消息并按 msgId 去重，严格保留 `isOmittedContext: true`。 */
export function mergeOmittedContextPage(
  previous: OmittedGapUiState | undefined,
  page: OmittedContextPageResult,
  append: boolean,
): OmittedGapUiState {
  const base = append ? (previous?.items ?? []) : [];
  const seen = new Set(base.map((item) => item.msgId));
  const merged = [...base];
  for (const item of page.items) {
    if (seen.has(item.msgId)) continue;
    seen.add(item.msgId);
    merged.push(item);
  }
  return {
    expanded: true,
    loading: false,
    loadingMore: false,
    error: null,
    items: merged,
    hasMore: page.hasMore,
    nextCursor: page.nextCursor,
  };
}

/**
 * 省略本地上下文折叠分隔条与展开区块。
 *
 * 严格视觉与数据隔离：
 * - 不使用 `.weq-forward-item` / `data-message-id` / `.weq-message-selectable`，
 *   永不进入原转发的多选复选框、框选、复制、导出和选中分析；
 * - 使用独立浅底色 + 虚线边框，并明确标注「本地补充上下文（不在原转发内）」。
 */
export function ForwardOmittedContextDivider({
  gap,
  state,
  onExpand,
  onCollapse,
  onLoadMore,
  onJumpToSource,
}: {
  gap: OmittedContextGap;
  state: OmittedGapUiState;
  onExpand: (gap: OmittedContextGap) => void;
  onCollapse: (gapId: string) => void;
  onLoadMore: (gap: OmittedContextGap) => void;
  onJumpToSource?: (anchor?: { msgId?: string; msgSeq?: string }) => void;
}): ReactElement {
  const stopBubble = (event: ReactMouseEvent) => {
    event.stopPropagation();
  };

  if (!state.expanded) {
    return (
      <div
        className="weq-forward-omitted-divider"
        data-forward-omitted-gap={gap.gapId}
        data-forward-omitted-position={gap.position}
        onClick={stopBubble}
        onContextMenu={stopBubble}
      >
        <button
          type="button"
          className="weq-forward-omitted-pill"
          data-weq-fold-toggle=""
          disabled={state.loading}
          aria-expanded="false"
          onClick={() => onExpand(gap)}
        >
          <span className="weq-forward-omitted-pill-text">{omittedGapCollapsedLabel(gap)}</span>
          <span className="weq-forward-omitted-pill-action">
            {state.loading ? (
              <>
                <Loader2 size={12} className="weq-spin" aria-hidden="true" />
                <span>加载中…</span>
              </>
            ) : (
              <>
                <span>展开</span>
                <ChevronDown size={13} strokeWidth={2} aria-hidden="true" />
              </>
            )}
          </span>
        </button>
      </div>
    );
  }

  const firstAnchor = state.items[0]
    ? { msgId: state.items[0].msgId, msgSeq: state.items[0].msgSeq }
    : gap.range.afterSeq
      ? { msgSeq: gap.range.afterSeq }
      : gap.range.beforeSeq
        ? { msgSeq: gap.range.beforeSeq }
        : undefined;

  return (
    <section
      className="weq-forward-omitted-block"
      data-forward-omitted-gap={gap.gapId}
      data-forward-omitted-expanded="true"
      aria-label="本地补充上下文（不在原转发内）"
      onClick={stopBubble}
      onContextMenu={stopBubble}
    >
      <header className="weq-forward-omitted-head">
        <span className="weq-forward-omitted-badge">本地补充上下文（不在原转发内）</span>
        <div className="weq-forward-omitted-head-actions">
          {onJumpToSource ? (
            <button
              type="button"
              className="weq-forward-omitted-link"
              data-weq-fold-toggle=""
              onClick={() => onJumpToSource(firstAnchor)}
            >
              <span>在原会话中查看</span>
              <ArrowUpRight size={12} strokeWidth={1.9} aria-hidden="true" />
            </button>
          ) : null}
          <button
            type="button"
            className="weq-forward-omitted-link"
            data-weq-fold-toggle=""
            aria-expanded="true"
            onClick={() => onCollapse(gap.gapId)}
          >
            <span>收起</span>
            <ChevronUp size={13} strokeWidth={2} aria-hidden="true" />
          </button>
        </div>
      </header>

      {state.error ? (
        <div className="weq-forward-omitted-status is-error" role="alert" data-marquee-text="">
          <span>加载本地上下文失败：{state.error}</span>
          <button
            type="button"
            className="weq-forward-omitted-link"
            data-weq-fold-toggle=""
            onClick={() => onExpand(gap)}
          >
            重试
          </button>
        </div>
      ) : state.loading && state.items.length === 0 ? (
        <div className="weq-forward-omitted-status" role="status" data-marquee-text="">
          <Loader2 size={13} className="weq-spin" aria-hidden="true" />
          <span>正在读取本地上下文…</span>
        </div>
      ) : state.items.length === 0 ? (
        <div className="weq-forward-omitted-status" data-marquee-text="">
          该区间暂无可显示的本地正文消息
        </div>
      ) : (
        <div className="weq-forward-omitted-list" data-marquee-text="">
          {state.items.map((item) => {
            const sendTimeMs = unixDate(item.sendTime)?.getTime() ?? 0;
            const timeText = sendTimeMs > 0 ? formatDateTime(new Date(sendTimeMs), 'second') : '';
            const seqLabel = item.msgSeq && item.msgSeq !== '0' ? `#${item.msgSeq}` : '';
            return (
              <article
                key={item.msgId}
                className="weq-forward-omitted-msg"
                data-omitted-context-item="true"
              >
                <div className="weq-forward-omitted-msg-meta">
                  <span className="weq-forward-omitted-msg-sender">
                    {item.senderName || item.senderUin || item.senderUid || '未知用户'}
                  </span>
                  {timeText ? (
                    <time className="weq-forward-omitted-msg-time">{timeText}</time>
                  ) : null}
                  {seqLabel ? (
                    <span className="weq-forward-omitted-msg-seq weq-number">{seqLabel}</span>
                  ) : null}
                  {item.isDeleted ? (
                    <span className="weq-forward-omitted-msg-deleted">已删除</span>
                  ) : null}
                  {onJumpToSource ? (
                    <button
                      type="button"
                      className="weq-forward-omitted-msg-jump"
                      data-weq-fold-toggle=""
                      title="在原会话中定位此消息"
                      onClick={() => onJumpToSource({ msgId: item.msgId, msgSeq: item.msgSeq })}
                    >
                      定位
                    </button>
                  ) : null}
                </div>
                <div className="weq-forward-omitted-msg-body" data-marquee-text="">
                  <QqMessageContent
                    elements={item.elements}
                    sendTimeMs={sendTimeMs}
                    msgId={item.msgId}
                    msgSeq={item.msgSeq}
                    isSender={false}
                    conversation={{ id: item.convId }}
                  />
                </div>
              </article>
            );
          })}
        </div>
      )}

      {state.hasMore || gap.truncated || gap.count > state.items.length ? (
        <footer className="weq-forward-omitted-foot">
          {state.hasMore ? (
            <button
              type="button"
              className="weq-forward-omitted-more"
              data-weq-fold-toggle=""
              disabled={state.loadingMore}
              onClick={() => onLoadMore(gap)}
            >
              {state.loadingMore ? (
                <>
                  <Loader2 size={12} className="weq-spin" aria-hidden="true" />
                  <span>加载中…</span>
                </>
              ) : (
                <span>继续加载 20 条</span>
              )}
            </button>
          ) : null}
          {onJumpToSource ? (
            <button
              type="button"
              className="weq-forward-omitted-link"
              data-weq-fold-toggle=""
              onClick={() => onJumpToSource(firstAnchor)}
            >
              <span>在原会话中查看全部</span>
              <ArrowUpRight size={12} strokeWidth={1.9} aria-hidden="true" />
            </button>
          ) : null}
        </footer>
      ) : null}
    </section>
  );
}
