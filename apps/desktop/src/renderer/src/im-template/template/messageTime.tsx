// @ts-nocheck
import { TimeLabel } from '../../components/TimeLabel';
import { formatChatTime, type TimeValue } from '@weq/time';
import { cn } from './classNames';

export function MessageTimeDivider({
  value,
  precision = 'second',
  visible = true,
  animate: _animate = false,
}: {
  value: TimeValue;
  precision?: 'second' | 'millisecond';
  visible?: boolean;
  animate?: boolean;
}) {
  const label = visible ? formatChatTime(value) : null;

  if (!label) {
    return null;
  }

  return (
    <TimeLabel
      className={cn('message-time-divider')}
      value={value}
      precision={precision}
      tabbable={false}
    >
      {label}
    </TimeLabel>
  );
}
