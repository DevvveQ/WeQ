import type { WorkspaceTaskIndicator } from './workspaceIndicators';
import type { NotificationEvent } from '@weq/service/notification-settings';

export class TaskNotificationTracker {
  private scope = '';
  private previous = new Map<
    string,
    {
      task: WorkspaceTaskIndicator;
      startedHere: boolean;
      presented: boolean;
    }
  >();
  update(
    scope: string,
    items: readonly WorkspaceTaskIndicator[],
    ready: boolean,
    presentation: { visible?: boolean; autoOpen?: boolean; started?: ReadonlySet<string> } = {},
  ) {
    const result: Array<{
      task: WorkspaceTaskIndicator;
      event: NotificationEvent | null;
      phase: string;
    }> = [];
    if (!scope || !ready) return result;
    const initial = this.scope !== scope;
    if (initial) {
      this.scope = scope;
      this.previous.clear();
    }
    for (const task of items) {
      const previous = this.previous.get(task.id);
      const started = Boolean(presentation.started?.has(task.id));
      const startedHere = started || Boolean(previous?.startedHere);
      // 快照先到时，受理回执只补发本窗口尚未展示的状态。
      const catchUp = started && !previous?.startedHere && !previous?.presented;
      const before = catchUp ? undefined : initial ? task : previous?.task;
      const current = {
        task,
        startedHere,
        presented: Boolean(
          previous?.presented || presentation.visible || task.archived || task.notificationHandled,
        ),
      };
      this.previous.delete(task.id);
      this.previous.set(task.id, current);
      if (task.archived) {
        if (catchUp || (before && !before.archived)) result.push({ task, event: null, phase: '' });
        continue;
      }
      if (task.notificationHandled) {
        if (catchUp || (before && !before.notificationHandled))
          result.push({ task, event: null, phase: '' });
        continue;
      }
      // 展示过的状态仍记入基线，关闭列表后不补发；异常保留提醒。
      const presented =
        presentation.visible ||
        (!before && task.autoOpenTaskList !== false && presentation.autoOpen);
      const notify = (event: NotificationEvent, phase: string) => {
        const silent =
          (presented && event !== 'taskFailure') ||
          (!startedHere && event === 'progress' && task.showProgressNotification === false) ||
          (!startedHere && event === 'taskComplete' && task.showCompletionNotification === false);
        current.presented = Boolean(presented || !silent);
        result.push({ task, event: silent ? null : event, phase });
      };
      if (task.waiting && !before?.waiting) {
        notify('taskFailure', '等待处理');
      } else if (task.cancelled) {
        if ((before || startedHere) && !before?.cancelled) notify('success', '已停止');
      } else if (
        task.activity === 'finished' &&
        (before?.activity !== 'finished' || (!before.failed && task.failed))
      ) {
        notify(
          task.failed ? 'taskFailure' : 'taskComplete',
          task.partial ? '部分完成' : task.failed ? '未完成' : '已完成',
        );
      } else if (
        (task.activity === 'running' && (before?.activity !== 'running' || before.waiting)) ||
        (task.paused && !before?.paused)
      ) {
        notify('progress', task.paused ? '已暂停' : '进行中');
      } else if (before?.waiting && !task.waiting) {
        result.push({ task, event: null, phase: '' });
      }
    }
    const present = new Set(items.map((task) => task.id));
    for (const [id, previous] of this.previous)
      if (!present.has(id) && (previous.task.activity === 'running' || previous.task.paused)) {
        result.push({ task: previous.task, event: null, phase: '' });
        previous.task = { ...previous.task, activity: 'idle', paused: false };
      }
    while (this.previous.size > 4096) this.previous.delete(this.previous.keys().next().value!);
    return result;
  }
}
