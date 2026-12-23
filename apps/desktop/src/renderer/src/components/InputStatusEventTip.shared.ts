import { formatDateTime, type TimePrecision } from '@weq/time';
import { formatInputStatusDuration, type InputStatusEventWire } from '../../../shared/input_status';
import type { Message } from '../im-template/template/types';
import type { InputStatusEventStatus } from '../views/workspace/inputStatusEvents';

export interface InputStatusEventTipData extends InputStatusEventWire {
  status: InputStatusEventStatus;
  estimatedEndAt?: number;
}

export function describeInputStatusEvent(
  data: InputStatusEventTipData,
  precision: TimePrecision = 'second',
): { label: string; timeRange?: string } {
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

  const startText = start > 0 ? formatDateTime(new Date(start).toISOString(), precision) : '';
  const timeRange =
    startText && duration
      ? `${startText} – ${formatDateTime(new Date(end).toISOString(), precision)}`
      : startText || undefined;

  return { label, timeRange };
}

export function inputStatusTimeRange(
  message: Pick<Message, 'qqElements'>,
  precision: TimePrecision = 'second',
): string | null {
  const element = message.qqElements?.find((item) => item?.type === 'inputStatusEvent');
  const data = element?.data as InputStatusEventTipData | undefined;
  if (!data) return null;
  return describeInputStatusEvent(data, precision).timeRange ?? null;
}
