import { ChevronDown } from 'lucide-react';
import { TaskLogConsole, type TaskLogLine } from './TaskLogConsole';
import { InlineAlert } from './InlineAlert';
import '../styles/task-log-disclosure.css';

export function TaskLogDisclosure({
  open,
  onOpenChange,
  lines,
  error,
  scrollable = false,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  lines: readonly TaskLogLine[];
  error?: unknown;
  scrollable?: boolean;
}) {
  return (
    <div className="weq-task-log-disclosure">
      <button
        type="button"
        className="weq-task-log-disclosure-head"
        aria-expanded={open}
        onClick={() => onOpenChange(!open)}
      >
        <span className="weq-task-log-disclosure-title">任务日志</span>
        <ChevronDown size={12} className={open ? 'is-open' : ''} />
      </button>
      {open ? (
        <>
          <TaskLogConsole lines={lines} collapsed={false} history scrollable={scrollable} />
          {error ? <InlineAlert error={error} compact /> : null}
        </>
      ) : null}
    </div>
  );
}
