// @ts-nocheck
import { TimeLabel } from '../../components/TimeLabel';
import { formatChatTime, type TimeValue } from '@weq/time';
import { useTimeMachineStore } from '../../state/timeMachine';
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
  // 时光机切日时触发重算，保证「今天/昨天/星期X」相对基准同步到目标日。
  const tmDateKey = useTimeMachineStore((s) => (s.active ? s.targetDateKey : ''));
  void tmDateKey;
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
