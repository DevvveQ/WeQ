import { formatDateTime } from '@weq/time';
import { formatInputStatusDuration, type InputStatusEventWire } from '../../../shared/input_status';
import type { InputStatusEventStatus } from '../views/workspace/inputStatusEvents';

export interface InputStatusEventTipData extends InputStatusEventWire {
  status: InputStatusEventStatus;
}

export function InputStatusEventTip({ data }: { data: InputStatusEventTipData }) {
  const start = Number.isFinite(data?.at) ? data.at : 0;
  const end = Number.isFinite(data?.endedAt) ? Math.max(start, data.endedAt) : start;
  const sampleCount = Number.isFinite(data?.sampleCount) ? Math.max(1, data.sampleCount) : 1;
  const stopped = Boolean(data?.stopped);
  const duration = formatInputStatusDuration(start, end, sampleCount, stopped);

  const label =
    data?.status === 'unsent'
      ? duration
        ? `对方曾输入（未发送，${duration}）`
        : '对方曾输入（未发送）'
      : duration
        ? `对方曾输入（${duration}）`
        : '对方曾输入';

  const startText = start > 0 ? formatDateTime(new Date(start).toISOString()) : undefined;
  const hoverTime =
    startText && (sampleCount > 1 || stopped) && end - start >= 1_000
      ? `${startText} – ${formatDateTime(new Date(end).toISOString())}`
      : startText;

  return (
    <div className="weq-graytip text-center text-xs py-2" title={hoverTime}>
      {label}
    </div>
  );
}
