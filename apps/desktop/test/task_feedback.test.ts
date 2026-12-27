import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { normalizeNotificationEvents } from '@weq/service/notification-settings';
import { useTaskNotifications } from '../src/renderer/src/hooks/useTaskNotifications';
import { TaskNotificationTracker } from '../src/renderer/src/lib/taskNotificationState';
import { taskNotificationKey } from '../src/renderer/src/lib/taskNotificationPresentation';
import { rememberTaskCreated } from '../src/renderer/src/lib/taskNotifications';
import { notificationSource } from '../src/renderer/src/lib/notificationNavigation.shared';
import {
  summarizeWorkspaceTasks,
  type WorkspaceTaskIndicator,
} from '../src/renderer/src/lib/workspaceIndicators';
import { useWorkspaceMenu } from '../src/renderer/src/state/workspaceMenu';
import { useToast } from '../src/renderer/src/components/Toast.shared';
import { ToastHost } from '../src/renderer/src/components/Toast';
import { useNotificationPolicy } from '../src/renderer/src/lib/notificationPolicy';

const rpc = vi.hoisted(() => ({ notify: vi.fn(async () => true) }));
vi.mock('../src/renderer/src/trpc/client', () => ({
  client: { bootstrap: { notifyConfiguredEvent: { mutate: rpc.notify } } },
}));
vi.mock('../src/renderer/src/lib/clientPreferences', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/renderer/src/lib/clientPreferences')>()),
  accountBinding: () => ({ expectedAccountUin: 'fixture', expectedAccountConfigId: 'source' }),
  preferenceValue: () => false,
}));
const scope = JSON.stringify(['fixture', 'source']);
const task = (patch: Partial<WorkspaceTaskIndicator> = {}): WorkspaceTaskIndicator => ({
  id: 'export:save',
  name: '合成保存',
  activity: 'running',
  result: 'v1',
  failed: false,
  autoOpenTaskList: false,
  ...patch,
});
const refreshExports = vi.fn();
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let focused: ReturnType<typeof vi.spyOn>;
function Harness({ items, open }: { items: WorkspaceTaskIndicator[]; open: boolean }) {
  useTaskNotifications(scope, items, true, open, false, refreshExports);
  return h(ToastHost);
}
function render(items: WorkspaceTaskIndicator[], open = false) {
  act(() => root.render(h(Harness, { items, open })));
}
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  focused = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  rpc.notify.mockClear();
  refreshExports.mockClear();
  useToast.setState({ toasts: [], leaving: [], seq: 0 });
  useWorkspaceMenu.setState({ taskScope: scope, taskPanelScope: null, taskItems: [] });
  useNotificationPolicy
    .getState()
    .setEvents(normalizeNotificationEvents({ taskComplete: { system: true } }));
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('自动开列表的新任务不先弹进度或成功，失败仍提醒', () => {
  const tracker = new TaskNotificationTracker();
  tracker.update(scope, [], true);
  for (const patch of [{ id: 'running' }, { id: 'finished', activity: 'finished' as const }])
    expect(
      tracker.update(scope, [task({ ...patch, autoOpenTaskList: true })], true, {
        autoOpen: true,
      })[0]?.event,
    ).toBeNull();
  expect(
    tracker.update(scope, [task({ id: 'failed', activity: 'finished', failed: true })], true, {
      visible: true,
    })[0]?.event,
  ).toBe('taskFailure');
});

it('前台列表消费创建、暂停、恢复和完成，关闭后不补发；后台新结果照常提醒', async () => {
  render([]);
  render([task()], true);
  render([task({ activity: 'idle', paused: true })], true);
  render([task()], true);
  render([task({ activity: 'finished' })], true);
  render([task({ activity: 'finished' })]);
  expect(useToast.getState().toasts).toEqual([]);
  expect(rpc.notify).not.toHaveBeenCalled();
  render([task({ id: 'roaming:next' })], true);
  render([task({ id: 'roaming:next' })]);
  await act(async () => {
    render([task({ id: 'roaming:next', activity: 'finished' })]);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(useToast.getState().toasts.map((item) => item.event)).toEqual(['taskComplete']);
  await vi.waitFor(() => expect(rpc.notify).toHaveBeenCalledOnce());
});

it('打开列表立即移除旧普通横幅，失败和等待处理不被吞掉，恢复后清掉旧警告', () => {
  render([]);
  render([task()]);
  expect(useToast.getState().toasts).toHaveLength(1);
  render([task()], true);
  expect(useToast.getState().toasts).toEqual([]);
  render([task({ waiting: true })], true);
  expect(useToast.getState().toasts[0]?.event).toBe('taskFailure');
  render([task()], true);
  expect(useToast.getState().leaving).toContain(useToast.getState().toasts[0]?.id);
});

function attachment(status: 'running' | 'completed' | 'failed', id = 'save') {
  return summarizeWorkspaceTasks({
    exports: [
      {
        id,
        status,
        display: { action: '保存邮件附件', subject: 'README' },
        resource: {
          kind: 'mail-attachment',
          output: { kind: 'file', name: 'README', extension: '' },
        },
        save: {
          policy: { mode: 'preset', directory: '/fixture' },
          status: status === 'completed' ? 'saved' : 'pending',
        },
      },
    ],
  }).items;
}

it('邮箱附件受理后能直达任务，真实保存成功在同一条提示更新，其他窗口的保存保持静默', async () => {
  render([]);
  act(() => rememberTaskCreated('save'));
  expect(refreshExports).toHaveBeenCalledOnce();
  const first = useToast.getState().toasts[0];
  expect(first).toMatchObject({
    event: 'progress',
    source: { target: { kind: 'task', id: 'export:save' } },
  });
  render(attachment('running'));
  expect(useToast.getState().toasts).toMatchObject([
    { id: first!.id, event: 'progress', loading: true },
  ]);
  await act(async () => render([...attachment('completed'), ...attachment('completed', 'other')]));
  expect(useToast.getState().toasts).toMatchObject([
    { id: first!.id, event: 'taskComplete', loading: false },
  ]);
  await vi.waitFor(() => expect(rpc.notify).toHaveBeenCalledOnce());
});

it('保存结果先于受理回执时，直接展示已保存，不重放进度或重复完成', async () => {
  render(attachment('completed', 'fast'));
  expect(useToast.getState().toasts).toEqual([]);
  await act(async () => rememberTaskCreated('fast'));
  expect(useToast.getState().toasts).toMatchObject([{ event: 'taskComplete' }]);
  expect(refreshExports).not.toHaveBeenCalled();
  act(() => rememberTaskCreated('fast'));
  render(attachment('completed', 'fast'));
  expect(useToast.getState().toasts[0]?.timerRevision).toBe(0);
});

it('前台任务列表接收下载，不补发进度，失败仍提醒', async () => {
  render([], true);
  act(() => rememberTaskCreated('panel'));
  render(attachment('running', 'panel'), true);
  render(attachment('running', 'panel'));
  expect(useToast.getState().toasts).toEqual([]);
  await act(async () => render(attachment('failed', 'panel')));
  await vi.waitFor(() => expect(rpc.notify).toHaveBeenCalledOnce());
  expect(useToast.getState().toasts).toMatchObject([{ event: 'taskFailure' }]);
});

it('只开启系统进度通知时，受理和运行只通知一次', async () => {
  useNotificationPolicy
    .getState()
    .setEvents(normalizeNotificationEvents({ progress: { banner: false, system: true } }));
  render([]);
  await act(async () => rememberTaskCreated('system'));
  await vi.waitFor(() => expect(rpc.notify).toHaveBeenCalledOnce());
  await act(async () => render(attachment('running', 'system')));
  expect(rpc.notify).toHaveBeenCalledOnce();
  expect(rpc.notify).toHaveBeenCalledWith(
    expect.objectContaining({
      event: 'progress',
      dismissKey: taskNotificationKey(scope, 'export:system'),
    }),
  );
});

it('本窗口的下载暂停后被移除，收起暂停提示且只清理一次', () => {
  const tracker = new TaskNotificationTracker();
  const paused = task({ activity: 'idle', paused: true, showProgressNotification: false });
  expect(tracker.update(scope, [paused], true, { started: new Set([paused.id]) })[0]?.event).toBe(
    'progress',
  );
  expect(tracker.update(scope, [], true)).toMatchObject([{ event: null }]);
  expect(tracker.update(scope, [], true)).toEqual([]);
});

it('已在任务列表看过的保存结果收到迟到回执后也不补发', () => {
  render(attachment('completed', 'seen'), true);
  render(attachment('completed', 'seen'));
  act(() => rememberTaskCreated('seen'));
  expect(useToast.getState().toasts).toEqual([]);
});

it('受理早于首次任务快照时仍接上完成状态，不重放历史任务', () => {
  act(() => rememberTaskCreated('fresh-save'));
  render([
    task({ id: 'export:fresh-save', activity: 'finished' }),
    task({ id: 'old', activity: 'finished' }),
  ]);
  expect(useToast.getState().toasts).toHaveLength(1);
  expect(useToast.getState().toasts[0]?.event).toBe('taskComplete');
  expect(useToast.getState().toasts[0]?.key).toBe(taskNotificationKey(scope, 'export:fresh-save'));
});

it('列表留在失焦窗口不抑制后台完成，重新聚焦清除已在列表展示的成功结果', async () => {
  render([]);
  render([task()], true);
  act(() => {
    focused.mockReturnValue(false);
    window.dispatchEvent(new Event('blur'));
  });
  await act(async () => render([task({ activity: 'finished' })], true));
  expect(useToast.getState().toasts[0]?.event).toBe('taskComplete');
  await vi.waitFor(() => expect(rpc.notify).toHaveBeenCalledOnce());
  act(() => {
    focused.mockReturnValue(true);
    window.dispatchEvent(new Event('focus'));
  });
  expect(useToast.getState().toasts).toEqual([]);
});

it('专用任务横幅也遵循列表可见性，不发重复系统通知，失败仍可见', async () => {
  render([], true);
  const source = notificationSource({
    kind: 'conversation',
    conversationKind: 'c2c',
    conv: 'u_fixture',
  });
  let id = 0;
  act(() => {
    id = useToast.getState().push({
      title: '正在转发',
      loading: true,
      source,
      dismissible: false,
      taskId: 'background:window:forward',
    });
  });
  expect(host.querySelector<HTMLElement>('.weq-toast')?.hidden).toBe(true);
  await act(async () => {
    useToast.getState().update(id, {
      title: '转发完成',
      loading: false,
      dismissible: true,
      tone: 'success',
    });
  });
  expect(rpc.notify).not.toHaveBeenCalled();
  expect(useToast.getState().toasts).toEqual([]);
  act(() =>
    useToast.getState().push({
      event: 'taskFailure',
      title: '转发部分失败',
      tone: 'error',
      source,
      taskId: 'background:window:forward',
    }),
  );
  expect(host.querySelector<HTMLElement>('.weq-toast')?.hidden).toBe(false);
});

it('其他账号或数据源的任务不因当前列表打开而被隐藏', () => {
  render([], true);
  const source = notificationSource({ kind: 'task', id: 'export:other' }, '查看任务', {
    expectedAccountUin: 'fixture',
    expectedAccountConfigId: 'other-source',
  });
  act(() => useToast.getState().push({ event: 'taskComplete', title: '其他来源完成', source }));
  expect(host.querySelector<HTMLElement>('.weq-toast')?.hidden).toBe(false);
});
