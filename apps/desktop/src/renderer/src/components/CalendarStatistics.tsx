import type { ReactNode } from 'react';
import { NumericText } from './NumericText';
import type { CalendarTarget, CalendarAnchor } from '@weq/service/conversation-calendar';
import { CalendarConversationList } from './CalendarConversationList';
import { ErrorState } from './ErrorState';
import type { CalendarSnapshot } from './CalendarStatistics.shared';

export function CalendarStatistics({
  children,
  snapshot,
  day,
  id,
  targets,
  activeKey,
  busy,
  notice,
  error,
  onRetry,
  onLocate,
  onLoadMore,
}: {
  children?: ReactNode;
  snapshot?: CalendarSnapshot;
  day: string;
  id?: string;
  targets: Map<string, CalendarTarget>;
  activeKey?: string;
  busy: boolean;
  notice?: string;
  error?: unknown;
  onRetry?: () => void;
  onLocate: (target: CalendarTarget, anchor: CalendarAnchor) => void;
  onLoadMore: () => void;
}) {
  const hasFailure = Boolean(error);
  return (
    <section className="weq-overview-calendar-conversations" aria-label="当天会话">
      {children}
      <h4 className="weq-calendar-list-date">{day}</h4>
      {hasFailure && !snapshot?.rows.length ? (
        <ErrorState
          error={error}
          title="会话日历加载失败"
          onRetry={onRetry}
          retrying={busy}
          compact
        />
      ) : (
        <>
          <p role="status">
            {notice ??
              snapshot?.emptyReason ??
              (snapshot?.dayProgress ? (
                <>
                  <NumericText>{`${snapshot.totalRows}${snapshot.complete ? '' : '+'} 个会话`}</NumericText>
                  ，已计{' '}
                  <span className="weq-number weq-number-inherit">
                    {snapshot.dayProgress.count.toLocaleString('zh-CN')}
                  </span>{' '}
                  条{snapshot.dayProgress.paused ? '，该日已暂停' : ''}
                </>
              ) : snapshot?.complete ? (
                <NumericText>{`${snapshot.totalRows} 个会话`}</NumericText>
              ) : (
                '正在统计当天会话…'
              ))}
          </p>
          <CalendarConversationList
            key={`${id}:${day}`}
            rows={snapshot?.rows ?? []}
            total={snapshot?.totalRows ?? 0}
            complete={Boolean(snapshot?.complete || snapshot?.emptyReason || notice)}
            busy={busy}
            showEmpty={
              !hasFailure &&
              !notice &&
              snapshot?.enabledKinds?.length !== 0 &&
              !snapshot?.emptyReason
            }
            targets={targets}
            activeKey={activeKey}
            onLocate={onLocate}
            onLoadMore={onLoadMore}
          />
        </>
      )}
    </section>
  );
}
export type { CalendarSnapshot } from './CalendarStatistics.shared';
