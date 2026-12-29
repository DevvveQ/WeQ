import { useLayoutEffect, type ReactNode } from 'react';
import { Archive, ListTodo } from 'lucide-react';
import { EmptyState } from '../EmptyState';
import { NumericText } from '../NumericText';
import '../../styles/long-tasks.css';
import '../../styles/loading-delay.css';

export interface CompactTaskFallbackPreview {
  ready: boolean;
  visibleCount: number;
  runningCount: number;
  hasArchived: boolean;
}

export function CompactTaskSummary({
  visibleCount,
  runningCount,
  archived = false,
}: {
  visibleCount: number;
  runningCount: number;
  archived?: boolean;
}) {
  if (visibleCount > 0) {
    return (
      <span>
        <span className="weq-number weq-number-inherit">{visibleCount}</span> 项任务
        <NumericText>{runningCount ? `（${runningCount} 项进行中）` : ''}</NumericText>
      </span>
    );
  }
  return <span>{archived ? '已归档任务' : '任务'}</span>;
}

export function CompactTaskLoadingSection({
  toolbarAction,
  onOpenArchivedTasks,
  preview,
}: {
  toolbarAction?: ReactNode;
  onOpenArchivedTasks?: () => void;
  preview?: CompactTaskFallbackPreview;
}) {
  const knownEmpty = Boolean(preview?.ready && preview.visibleCount === 0);
  const showArchiveAction = Boolean(knownEmpty && preview?.hasArchived && onOpenArchivedTasks);
  const slot = knownEmpty
    ? 'empty'
    : preview?.ready && preview.visibleCount >= 1
      ? 'single'
      : 'pending';
  return (
    <section
      className={`weq-current-tasks is-compact is-empty${knownEmpty ? '' : ' is-loading'}`}
      data-compact-slot={slot}
      data-compact-loading={knownEmpty ? undefined : 'true'}
      aria-label="当前任务列表"
    >
      <header className="weq-current-tasks-head">
        <div className="weq-current-tasks-summary">
          <CompactTaskSummary
            visibleCount={preview?.ready ? preview.visibleCount : 0}
            runningCount={preview?.ready ? preview.runningCount : 0}
          />
          {toolbarAction}
        </div>
      </header>
      <EmptyState
        compact
        icon={<ListTodo />}
        title={knownEmpty ? '暂无任务' : '读取任务中…'}
        role={knownEmpty ? undefined : 'status'}
        action={
          showArchiveAction ? (
            <button type="button" className="weq-set-btn" onClick={onOpenArchivedTasks}>
              <Archive size={14} aria-hidden />
              查看已归档任务
            </button>
          ) : null
        }
      />
    </section>
  );
}

/** 紧凑工作区菜单懒加载占位：复用同一标题栏与单槽尺寸，避免加载完成后显隐与位置跳变。 */
export function CompactTaskListFallback({
  toolbarAction,
  onOpenArchivedTasks,
  preview,
  onCompactLoadingChange,
}: {
  toolbarAction?: ReactNode;
  onOpenArchivedTasks?: () => void;
  preview?: CompactTaskFallbackPreview;
  onCompactLoadingChange?: (loading: boolean) => void;
}) {
  useLayoutEffect(() => {
    onCompactLoadingChange?.(true);
  }, [onCompactLoadingChange]);
  return (
    <div className="weq-export-tool is-tasks">
      <div className="weq-task-workspace is-compact">
        <CompactTaskLoadingSection
          toolbarAction={toolbarAction}
          onOpenArchivedTasks={onOpenArchivedTasks}
          preview={preview}
        />
      </div>
    </div>
  );
}
