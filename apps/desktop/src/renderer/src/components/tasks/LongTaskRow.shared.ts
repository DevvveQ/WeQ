import type { ReactNode } from 'react';
import type { TaskQuickAction } from './TaskQuickActions';
import '../../styles/long-tasks.css';

export type LongTaskStatus =
  | 'pending'
  | 'running'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface LongTaskItem {
  id: string;
  name: string;
  display?: import('@weq/service/task-display').TaskDisplay;
  createdAt?: number;
  archivedAt?: number;
  kind: string;
  status: LongTaskStatus;
  statusLabel?: string;
  progress?: number;
  outgoingTransfer?: import('../../../../shared/background_task').BackgroundTask['outgoingTransfer'];
  transfer?: boolean;
  exportTransferId?: string;
  note?: string;
  metrics?: string;
  icon: ReactNode;
  detail: ReactNode;
  quickActions?: TaskQuickAction[];
  resultAction?: TaskQuickAction;
}

export const LABELS: Record<LongTaskStatus, string> = {
  pending: '待开始',
  running: '进行中',
  paused: '已暂停',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
};
const PRIORITY: Record<LongTaskStatus, number> = {
  running: 0,
  pending: 1,
  paused: 2,
  failed: 3,
  completed: 4,
  cancelled: 5,
};

export const longTaskStatusLabel = (status: LongTaskStatus) => LABELS[status];
export const longTaskProgress = (progress?: number) =>
  progress !== undefined && Number.isFinite(progress)
    ? Math.max(0, Math.min(100, Math.round(progress)))
    : undefined;

function validTimestamp(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : 0;
}

function orderTimestamp(item: LongTaskItem): number {
  return validTimestamp(item.createdAt) || validTimestamp(item.archivedAt);
}

export function orderLongTasks(
  items: LongTaskItem[],
  options?: { archived?: boolean },
): LongTaskItem[] {
  const archived = options?.archived ?? false;
  return [...items].sort((a, b) => {
    if (!archived) {
      const statusDiff = PRIORITY[a.status] - PRIORITY[b.status];
      if (statusDiff !== 0) return statusDiff;
    }
    const timeDiff = orderTimestamp(b) - orderTimestamp(a);
    if (timeDiff !== 0) return timeDiff;
    return archived ? validTimestamp(b.archivedAt) - validTimestamp(a.archivedAt) : 0;
  });
}
