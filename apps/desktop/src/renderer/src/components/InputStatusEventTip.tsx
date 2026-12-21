import { useState } from 'react';
import { formatDateTime } from '@weq/time';
import { formatInputStatusDuration, type InputStatusEventWire } from '../../../shared/input_status';
import type { InputStatusEventStatus } from '../views/workspace/inputStatusEvents';
import '../styles/gray-tip-message.css';

export interface InputStatusEventTipData extends InputStatusEventWire {
  status: InputStatusEventStatus;
  estimatedEndAt?: number;
}

export function InputStatusEventTip({ data }: { data: InputStatusEventTipData }) {
  const [showTime, setShowTime] = useState(false);
  const start = Number.isFinite(data?.at) ? data.at : 0;
  const estimatedEnd = data?.estimatedEndAt;
  const hasEstimate = estimatedEnd !== undefined && Number.isFinite(estimatedEnd);
  const observedEnd = Number.isFinite(data?.endedAt) ? Math.max(start, data.endedAt) : start;
  const end = hasEstimate ? estimatedEnd : observedEnd;
  const hasEnd = hasEstimate || data?.stopped || data?.sampleCount > 1;
  const duration = hasEnd ? formatInputStatusDuration(start, end) : null;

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
    startText && duration
      ? `${startText} – ${formatDateTime(new Date(end).toISOString())}`
      : startText;

  return (
    <div className="weq-graytip text-center text-xs py-2" title={hoverTime}>
      {hoverTime ? (
        <button
          type="button"
          className="weq-graytip-time-toggle"
          aria-expanded={showTime}
          onClick={() => setShowTime((visible) => !visible)}
        >
          {label}
        </button>
      ) : (
        label
      )}
      {showTime && hoverTime ? <div className="weq-graytip-time-detail">{hoverTime}</div> : null}
    </div>
  );
}
