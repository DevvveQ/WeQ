import {
  CALENDAR_SOURCE_LABELS,
  type CalendarControlAction,
} from '@weq/service/conversation-calendar';
import { NumericText } from './NumericText';
import { CalendarScanProgress } from './CalendarScanProgress';
import { calendarReadLabel } from './CalendarStatistics.shared';
import type { CalendarSnapshot } from './CalendarStatistics';
import { TaskLogDisclosure } from './TaskLogDisclosure';
import { InlineAlert } from './InlineAlert';

export function CalendarStatisticsProgress({
  snapshot,
  busy,
  statusText,
  error,
  onRetry,
  showLogs = true,
  logOpen = false,
  onLogOpenChange,
  onControl,
}: {
  snapshot?: CalendarSnapshot;
  busy: boolean;
  statusText?: string;
  error?: unknown;
  onRetry?: () => void;
  showLogs?: boolean;
  logOpen?: boolean;
  onLogOpenChange?: (open: boolean) => void;
  onControl?: (scope: 'month' | 'day', action: CalendarControlAction, day?: string) => void;
}) {
  const dayAlerts = [
    ...new Set(
      [snapshot?.persistenceError, ...(snapshot?.days.flatMap((item) => item.errors) ?? [])].filter(
        (item): item is string => Boolean(item),
      ),
    ),
  ];

  return (
    <section className="weq-calendar-statistics-progress" aria-label="统计状态与进度">
      <h4>统计进度</h4>
      <CalendarScanProgress
        days={snapshot?.days}
        controls={snapshot?.controls}
        busy={busy}
        error={error}
        onRetry={onRetry}
        onControl={onControl}
      />
      {statusText !== '' ? (
        <p className="weq-calendar-read-status" role="status">
          {statusText ?? calendarReadLabel(snapshot) ?? '当月消息数量统计完成'}
        </p>
      ) : null}
      {snapshot?.activeScan ? (
        <p className="weq-overview-calendar-scan-label">
          <span className="weq-number weq-number-inherit">{snapshot.activeScan.day}</span>{' '}
          {CALENDAR_SOURCE_LABELS[snapshot.activeScan.kind]}
          {snapshot.activeScan.progress ? (
            <NumericText>{`：${snapshot.activeScan.progress.phase}，已处理 ${snapshot.activeScan.progress.processed.toLocaleString('zh-CN')} ${snapshot.activeScan.progress.unit}`}</NumericText>
          ) : null}
        </p>
      ) : null}
      {showLogs && onLogOpenChange ? (
        <TaskLogDisclosure
          open={logOpen}
          onOpenChange={onLogOpenChange}
          lines={snapshot?.logs ?? []}
          scrollable
        />
      ) : null}
      {dayAlerts.map((message) => (
        <InlineAlert key={message} message={message} compact />
      ))}
    </section>
  );
}
