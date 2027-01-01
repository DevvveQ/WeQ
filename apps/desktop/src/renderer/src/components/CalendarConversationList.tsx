import { memo, useCallback, useEffect, useRef } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { formatClock } from '@weq/time';
import { LoadingIndicator } from './LoadingIndicator';
import { AvatarPicture } from './AvatarPicture';
import { TimeLabel } from './TimeLabel';
import { avatarFromGroupCode } from '../lib/avatarResolver';
import { deviceAvatarDataUri } from '../lib/deviceAvatar';
import { aiAssistantAvatarDataUri } from '../lib/aiAssistantAvatar';
import {
  CALENDAR_SOURCE_LABELS,
  calendarTargetKey,
  type CalendarAnchor,
  type CalendarTarget,
  type ConversationCalendarJob,
} from '@weq/service/conversation-calendar';

type Rows = ReturnType<ConversationCalendarJob['snapshot']>['rows'];
export const CalendarConversationList = memo(function CalendarConversationList({
  rows,
  total,
  complete,
  busy,
  showEmpty,
  targets,
  activeKey,
  onLocate,
  onLoadMore,
}: {
  rows: Rows;
  total: number;
  complete: boolean;
  busy: boolean;
  showEmpty: boolean;
  targets: Map<string, CalendarTarget>;
  activeKey?: string;
  onLocate: (target: CalendarTarget, anchor: CalendarAnchor) => void;
  onLoadMore: () => void;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const list = useVirtualizer({
    count: rows.length,
    getScrollElement: () => viewport.current,
    estimateSize: () => 66,
    overscan: 16,
    getItemKey: (index) => calendarTargetKey(rows[index]!.target),
  });
  const maybeLoad = useCallback(() => {
    const node = viewport.current;
    if (node && rows.length < total && node.scrollHeight - node.scrollTop - node.clientHeight < 198)
      onLoadMore();
  }, [rows.length, total, onLoadMore]);
  useEffect(maybeLoad, [maybeLoad]);
  return (
    <div
      ref={viewport}
      className="weq-overview-calendar-rows"
      aria-label="当天会话列表"
      aria-busy={!complete}
      onScroll={maybeLoad}
      tabIndex={0}
    >
      <div style={{ height: list.getTotalSize(), position: 'relative' }}>
        {list.getVirtualItems().map((item) => {
          const stored = rows[item.index]!;
          const targetKey = calendarTargetKey(stored.target);
          const known = targets.get(targetKey);
          const target = known
            ? { ...stored.target, name: known.name || stored.target.name, avatar: known.avatar }
            : stored.target;
          const resolvedAvatar =
            target.avatar ??
            (target.kind === 'dataline'
              ? deviceAvatarDataUri(target.conv)
              : target.kind === 'assistant'
                ? aiAssistantAvatarDataUri()
                : target.kind === 'group'
                  ? (avatarFromGroupCode(target.conv) ?? null)
                  : null);
          const active = activeKey === targetKey;
          const lastTime = stored.lastTime ?? stored.anchor.time;
          const timeMs = lastTime * 1000;
          return (
            <button
              key={item.key}
              type="button"
              className={`weq-overview-calendar-row${active ? ' is-active' : ''}`}
              aria-current={active ? 'true' : undefined}
              style={{ position: 'absolute', top: 0, transform: `translateY(${item.start}px)` }}
              disabled={busy}
              onClick={() => onLocate(target, stored.anchor)}
            >
              <AvatarPicture
                className="weq-overview-calendar-avatar"
                src={resolvedAvatar}
                group={target.kind === 'group' || target.kind === 'cloneGroup'}
              />
              <span className="weq-overview-calendar-name">
                <strong title={target.name}>{target.name}</strong>
                <small>{CALENDAR_SOURCE_LABELS[target.kind]}</small>
              </span>
              <span className="weq-overview-calendar-meta">
                <TimeLabel className="weq-overview-calendar-time" value={timeMs} tabbable={false}>
                  {formatClock(timeMs)}
                </TimeLabel>
                <span
                  className="weq-number weq-number-inherit weq-overview-calendar-count"
                  title={`${stored.count.toLocaleString('zh-CN')} 条`}
                >
                  {stored.count.toLocaleString('zh-CN')}
                  {complete ? '' : '+'} 条
                </span>
              </span>
            </button>
          );
        })}
      </div>
      {rows.length < total ? (
        <p role="status">
          <LoadingIndicator>正在加载更多会话…</LoadingIndicator>
        </p>
      ) : null}
      {showEmpty && complete && !rows.length ? <p>当天没有消息</p> : null}
    </div>
  );
});
