import {
  describeInputStatusEvent,
  type InputStatusEventTipData,
} from './InputStatusEventTip.shared';
import '../styles/gray-tip-message.css';

export type { InputStatusEventTipData };

export function InputStatusEventTip({ data }: { data: InputStatusEventTipData }) {
  const { label, timeRange } = describeInputStatusEvent(data);
  const tooltipText = timeRange ? `${timeRange}（北京时间）` : undefined;

  return (
    <div className="weq-graytip text-center text-xs py-2">
      {tooltipText ? (
        <span className="weq-graytip-time-hint" data-time-detail tabIndex={0} title={tooltipText}>
          {label}
        </span>
      ) : (
        label
      )}
    </div>
  );
}
