import { act, createElement as h, useLayoutEffect, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { Storage } from 'happy-dom';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceTools } from '../src/renderer/src/components/WorkspaceTools';
import { WorkspaceMenuButton } from '../src/renderer/src/components/WorkspaceMenuButton';
import { CompactTaskListFallback } from '../src/renderer/src/components/tasks/CompactTaskListShell';
import { useWorkspaceMenu } from '../src/renderer/src/state/workspaceMenu';
function viewCompletedTasks() {
  const store = useWorkspaceMenu.getState();
  if (!store.taskScope) return;
  for (const task of store.taskItems) {
    if (task.activity === 'finished') store.readTask(store.taskScope, task.id, task.result);
  }
}
import { useUpdateStore } from '../src/renderer/src/state/update';
import { useToast } from '../src/renderer/src/components/Toast.shared';
import { AnnouncementUnread } from '../src/renderer/src/lib/announcementPresentation';
import { acceptPreferences, retryPreferences } from '../src/renderer/src/lib/clientPreferences';
import { DEFAULT_MAIN_NAVIGATION_LAYOUT } from '@weq/service/main-navigation';

const fixture = vi.hoisted(() => ({
  clones: [],
  exports: [] as { id: string; status: 'running' | 'completed' | 'failed' }[],
  compactLoading: false,
  onCompactLoadingChange: undefined as ((loading: boolean) => void) | undefined,
}));
// 工具行为在这里同步验证，懒加载生命周期由页面卸载测试覆盖。
vi.mock('../src/renderer/src/components/lazyWorkspaces', async () => ({
  ...(await import('../src/renderer/src/views/ExportView')),
  ...(await import('../src/renderer/src/views/ExportViewer')),
  ...(await import('../src/renderer/src/views/analysis/AnalysisTool')),
  ...(await import('../src/renderer/src/views/analysis/AnalysisReportsTool')),
  ...(await import('../src/renderer/src/components/RoamingBackfillPanel')),
  preloadWorkspace: vi.fn(),
}));
vi.mock('../src/renderer/src/components/lazyWorkspaces.shared', async () => ({
  ...(await import('../src/renderer/src/views/ExportView')),
  ...(await import('../src/renderer/src/views/ExportViewer')),
  ...(await import('../src/renderer/src/views/analysis/AnalysisTool')),
  ...(await import('../src/renderer/src/views/analysis/AnalysisReportsTool')),
  ...(await import('../src/renderer/src/components/RoamingBackfillPanel')),
  preloadWorkspace: vi.fn(),
}));
vi.mock('../src/renderer/src/views/agentlab/cloneTaskStore', () => ({
  getCloneTasks: () => fixture.clones,
  subscribeCloneTasks: () => () => {},
}));
vi.mock('../src/renderer/src/state/view', () => ({
  useViewState: (select: (state: { openedUin: string }) => unknown) =>
    select({ openedUin: 'fixture' }),
}));
vi.mock('../src/renderer/src/state/contentSelection', () => ({
  useContentExportRequest: () => null,
  useContentAnalysisRequest: () => null,
  useCurrentContentSelection: () => null,
}));
vi.mock('../src/renderer/src/state/contentSelection.shared', () => ({
  useContentExportRequest: () => null,
  useContentAnalysisRequest: () => null,
  useCurrentContentSelection: () => null,
}));
vi.mock('../src/renderer/src/hooks/useQQAutoRefresh', () => ({
  useQQReadActivity: () => ({ enabled: true }),
}));
vi.mock('../src/renderer/src/trpc/client', () => ({
  client: { bootstrap: { notifyConfiguredEvent: { mutate: async () => true } } },
  trpc: {
    taskArchive: {
      summaries: {
        useQuery: () => ({ data: { generation: 'fixture', revision: 0, entries: {} } }),
      },
      changes: { useSubscription: () => {} },
    },
    backgroundTasks: {
      list: { useQuery: () => ({ data: [] }) },
      changes: { useSubscription: () => {} },
    },
    useUtils: () => ({}),
    account: {
      getAccountConfig: { useQuery: () => ({ data: { uin: 'fixture', configId: 'fixture' } }) },
      listExportTasks: { useQuery: () => ({ data: fixture.exports }) },
      roamingBackfill: { list: { useQuery: () => ({ data: { jobs: [] } }) } },
      flashListDownloadTasks: { useQuery: () => ({ data: [] }) },
    },
  },
}));
vi.mock('../src/renderer/src/views/ExportView', () => ({
  ExportTool: ({
    taskLayout,
    onTaskExpand,
    taskToolbarAction,
    onCompactLoadingChange,
  }: {
    taskLayout: string;
    onTaskExpand?: () => void;
    taskToolbarAction?: ReactNode;
    onCompactLoadingChange?: (loading: boolean) => void;
  }) => {
    fixture.onCompactLoadingChange = onCompactLoadingChange;
    useLayoutEffect(() => {
      if (taskLayout === 'compact') onCompactLoadingChange?.(fixture.compactLoading);
    }, [taskLayout, onCompactLoadingChange]);
    return h(
      'div',
      null,
      taskToolbarAction,
      h('button', { onClick: onTaskExpand, 'data-task-layout': taskLayout }, '合成任务'),
    );
  },
}));
vi.mock('../src/renderer/src/views/ExportViewer', () => ({ ExportViewer: () => null }));
vi.mock('../src/renderer/src/views/analysis/AnalysisTool', () => ({ AnalysisTool: () => null }));
vi.mock('../src/renderer/src/components/RoamingBackfillPanel', () => ({
  RoamingBackfillPanel: ({ onSubmitted }: { onSubmitted?: () => void }) =>
    h('button', { onClick: onSubmitted }, '合成漫游提交成功'),
}));
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('localStorage', new Storage());
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  useToast.setState({ toasts: [], leaving: [], seq: 0 });
  fixture.exports = [];
  fixture.compactLoading = false;
  fixture.onCompactLoadingChange = undefined;
  useWorkspaceMenu.setState({
    anchor: null,
    running: 0,
    unreadFailed: 0,
    finished: 0,
    taskScope: null,
    taskPanelScope: null,
    taskItems: [],
    readTaskResults: {},
    readTaskResultsByScope: {},
  });
  useUpdateStore.setState({ packsAvailable: false });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('统一竖向工作菜单', () => {
  it('现行工具菜单支持 Escape 和外部点击关闭，关闭后焦点回到原入口', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      act(() =>
        root.render(
          h(
            'div',
            null,
            h(WorkspaceMenuButton),
            h(WorkspaceTools, {
              accountScope: 'retirement-menu',
              footerControls: null,
              onOpenAnalysis: vi.fn(),
            }),
          ),
        ),
      );
      const trigger = host.querySelector<HTMLButtonElement>('.weq-workspace-menu-trigger')!;
      act(() => {
        trigger.focus();
        trigger.click();
      });
      expect(trigger.getAttribute('aria-expanded')).toBe('true');
      act(() =>
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })),
      );
      expect(useWorkspaceMenu.getState().anchor).toBeNull();
      expect(document.activeElement).toBe(trigger);
      act(() => trigger.click());
      act(() => {
        document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
        document.body.click();
      });
      expect(useWorkspaceMenu.getState().anchor).toBeNull();
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
  it('账号来源尚未确定时不建立任务已读快照', () => {
    const root = createRoot(document.createElement('div'));
    try {
      fixture.exports = [{ id: 'old', status: 'completed' }];
      act(() =>
        root.render(
          h(WorkspaceTools, {
            accountScope: '',
            footerControls: null,
            onOpenAnalysis: vi.fn(),
          }),
        ),
      );
      expect(useWorkspaceMenu.getState().taskScope).toBeNull();
      expect(window.localStorage.getItem('weq:workspace-read:v1::tasks')).toBeNull();
    } finally {
      act(() => root.unmount());
    }
  });

  it('历史任务不弹出，新任务自动打开完整列表，状态刷新不重复打开', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const render = () =>
      act(() =>
        root.render(
          h(WorkspaceTools, {
            accountScope: 'new-task-entry',
            footerControls: null,
            onOpenAnalysis: vi.fn(),
          }),
        ),
      );
    try {
      fixture.exports = [{ id: 'old', status: 'completed' }];
      render();
      expect(document.querySelector('[data-task-layout="split"]')).toBeNull();
      fixture.exports = [{ id: 'new', status: 'running' }];
      render();
      expect(document.querySelector('[data-task-layout="split"]')).not.toBeNull();
      expect(useToast.getState().toasts).toEqual([]);
      const taskPanel = document
        .querySelector('[data-task-layout="split"]')!
        .closest('.weq-workspace-menu')!;
      const request = useWorkspaceMenu.getState().taskOpenRequest;
      act(() => taskPanel.querySelector<HTMLButtonElement>('[aria-label="关闭完整面板"]')!.click());
      fixture.exports = [{ id: 'new', status: 'completed' }];
      render();
      expect(document.querySelector('[data-task-layout="split"]')).toBeNull();
      expect(useWorkspaceMenu.getState().taskOpenRequest).toBe(request);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('漫游提交成功后关闭配置并打开常规任务完整面板', () => {
    const host = document.createElement('div');
    const root = createRoot(host);
    try {
      act(() =>
        root.render(
          h(WorkspaceTools, {
            accountScope: 'roaming-entry',
            footerControls: null,
            onOpenAnalysis: vi.fn(),
            roamingRequest: {
              revision: 1,
              targets: [{ kind: 'c2c', conv: 'u_fixture', name: '合成好友' }],
            },
          }),
        ),
      );
      expect(document.querySelector('#weq-backfill-title')).not.toBeNull();
      act(() =>
        [...document.querySelectorAll('button')]
          .find((button) => button.textContent === '合成漫游提交成功')!
          .click(),
      );
      expect(document.querySelector('#weq-backfill-title')?.closest('[hidden]')).not.toBeNull();
      expect(document.querySelector('[data-task-layout="split"]')).not.toBeNull();
    } finally {
      act(() => root.unmount());
    }
  });

  it('闪传入口直接打开常规任务完整面板，重复打开仍然有效', () => {
    const host = document.createElement('div');
    const root = createRoot(host);
    try {
      act(() =>
        root.render(
          h(WorkspaceTools, {
            accountScope: 'flash-entry',
            footerControls: null,
            onOpenAnalysis: vi.fn(),
          }),
        ),
      );
      act(() => useWorkspaceMenu.getState().openTasks());
      expect(document.querySelector('[data-task-layout="split"]')).not.toBeNull();
      act(() => document.querySelector<HTMLButtonElement>('[aria-label="关闭完整面板"]')!.click());
      act(() => useWorkspaceMenu.getState().openTasks());
      expect(document.querySelector('[data-task-layout="split"]')).not.toBeNull();
    } finally {
      act(() => root.unmount());
    }
  });
  it('菜单按钮汇总菜单内角标，红点优先于任务进度', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const render = (unreadAnnouncements = 0) =>
      act(() =>
        root.render(
          h(
            AnnouncementUnread.Provider,
            { value: unreadAnnouncements },
            h(WorkspaceMenuButton),
            h(WorkspaceTools, {
              accountScope: 'indicators',
              footerControls: null,
              onOpenAnalysis: vi.fn(),
            }),
          ),
        ),
      );
    const trigger = () => host.querySelector<HTMLButtonElement>('.weq-workspace-menu-trigger')!;
    const taskBadge = () => document.querySelector('.weq-workspace-menu-body .weq-reminder');
    try {
      render();
      act(() => trigger().click());
      act(() => useUpdateStore.setState({ packsAvailable: true }));
      expect(trigger().querySelector('.weq-reminder')).toBeNull();
      expect(taskBadge()).toBeNull();
      const output = process.env.WEQ_WORKSPACE_LAYOUT_DIR;
      if (output) {
        mkdirSync(output, { recursive: true });
        const styles = ['index.css', 'workspace-menu.css', 'rail-navigation.css']
          .map((file) => readFileSync(resolve('src/renderer/src/styles', file), 'utf8'))
          .join('\n');
        writeFileSync(
          resolve(output, 'workspace-indicators.html'),
          `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><style>${styles}</style><style>body{margin:20px;font-family:system-ui;background:var(--background);color:var(--foreground)}*,*::before,*::after{box-sizing:border-box}.weq-workspace-menu{width:320px}</style><body>${host.innerHTML}${document.querySelector('.weq-workspace-menu')!.outerHTML}</body></html>`,
        );
      }
      fixture.exports = [
        { id: 'a', status: 'running' },
        { id: 'b', status: 'completed' },
        { id: 'c', status: 'failed' },
      ];
      render();
      expect(useWorkspaceMenu.getState()).toMatchObject({
        running: 1,
        finished: 2,
        unreadFailed: 1,
      });
      act(() => document.querySelector<HTMLButtonElement>('[aria-label="收起到菜单"]')!.click());
      expect(taskBadge()).toBeNull();
      expect(trigger().querySelector('.is-running')?.textContent).toBe('1');
      expect(trigger().title).toContain('1 项任务失败');
      render(1);
      expect(
        document.querySelector('[aria-label="官方公告"] .weq-workspace-action-dot'),
      ).not.toBeNull();
      expect(trigger().querySelector('.weq-reminder-dot')).not.toBeNull();
      fixture.exports = [
        { id: 'a', status: 'completed' },
        { id: 'b', status: 'completed' },
        { id: 'c', status: 'failed' },
      ];
      render();
      expect(trigger().querySelector('.weq-reminder-dot')).not.toBeNull();
      expect(trigger().querySelector('.weq-reminder-count')).toBeNull();
      act(() => viewCompletedTasks());
      expect(trigger().title).not.toContain('任务失败');
      expect(trigger().querySelector('.weq-reminder')).toBeNull();
      fixture.exports = [];
      fixture.compactLoading = false;
      fixture.onCompactLoadingChange = undefined;
      render();
      expect(taskBadge()).toBeNull();
      expect(trigger().querySelector('.weq-reminder')).toBeNull();
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('点击打开，菜单工具顺序遵循布局，任务面板展开收起保持同一子树', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const button = (label: string) =>
      [...document.querySelectorAll<HTMLButtonElement>('button')].find(
        (item) => item.getAttribute('aria-label') === label,
      )!;
    try {
      act(() => {
        retryPreferences();
        acceptPreferences(
          {
            epoch: 'workspace-menu-expanded',
            revision: 1,
            values: {
              mainNavigationLayout: {
                ...DEFAULT_MAIN_NAVIGATION_LAYOUT,
                tasksPlacement: 'menu-expanded',
              },
            },
            records: {},
          },
          false,
        );
      });
      act(() =>
        root.render(
          h(
            'div',
            null,
            h(WorkspaceMenuButton),
            h(WorkspaceTools, {
              accountScope: 'fixture/config',
              footerControls: null,
              onOpenAnalysis: vi.fn(),
              onOpenComposition: vi.fn(),
            }),
          ),
        ),
      );
      act(() => button('菜单').click());
      expect(
        [...document.querySelectorAll('.weq-workspace-actions .weq-workspace-action-btn')].map(
          (item) => item.getAttribute('aria-label'),
        ),
      ).toEqual(['分析', '导出', '合成', '拉取漫游消息', '官方公告']);
      expect(
        [...document.querySelectorAll('.weq-workspace-actions .weq-workspace-action-btn span')].map(
          (item) => item.textContent,
        ),
      ).toEqual(['分析', '导出', '合成', '拉取漫游消息', '官方公告']);
      // 菜单内展开任务卡片时，紧凑布局展开成完整面板再收起，仍复用同一棵子树。
      const compact = document.querySelector('[data-task-layout="compact"]');
      expect(compact).not.toBeNull();
      expect(document.querySelector('.weq-workspace-menu-head')).toBeNull();
      expect(button('打开完整任务面板')).toBeDefined();
      act(() => compact!.click());
      expect(document.querySelector('.weq-workspace-menu')?.getAttribute('aria-modal')).toBe(
        'true',
      );
      expect(document.querySelector('[data-task-layout="split"]')).not.toBeNull();
      act(() => button('收起到菜单').click());
      expect(document.querySelector('[data-task-layout="compact"]')).toBe(compact);
      act(() => button('打开完整任务面板').click());
      expect(document.querySelector('[data-task-layout="split"]')).not.toBeNull();
      act(() => button('关闭完整面板').click());
      expect(useWorkspaceMenu.getState().anchor).toBeNull();
      act(() => button('菜单').click());
      expect(document.querySelector('[data-task-layout="compact"]')).not.toBeNull();
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('菜单入口描述进行中和失败任务，打开时不抹掉失败提示', () => {
    const host = document.createElement('div');
    const root = createRoot(host);
    try {
      act(() => {
        useWorkspaceMenu.setState({ running: 2, finished: 1, unreadFailed: 1 });
        root.render(h(WorkspaceMenuButton));
      });
      const trigger = host.querySelector<HTMLButtonElement>('.weq-workspace-menu-trigger')!;
      expect(trigger.getAttribute('aria-label')).toContain('2 项任务进行中');
      expect(trigger.getAttribute('aria-label')).toContain('1 项任务失败');
      act(() => trigger.click());
      expect(useWorkspaceMenu.getState().unreadFailed).toBe(1);
    } finally {
      act(() => root.unmount());
    }
  });

  it('紧凑菜单向上锚定固定底边；0/1 任务加载后不变形不播伸长，多任务仅优雅缓动伸长一次', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const finishAnim = Promise.withResolvers<void>();
    const animate = vi.fn(() => ({
      finished: finishAnim.promise,
      cancel: vi.fn(),
    }));
    let cardHeight = 301;
    try {
      act(() => {
        retryPreferences();
        acceptPreferences(
          {
            epoch: 'compact-growth-expanded',
            revision: 1,
            values: {
              mainNavigationLayout: {
                ...DEFAULT_MAIN_NAVIGATION_LAYOUT,
                tasksPlacement: 'menu-expanded',
              },
            },
            records: {},
          },
          false,
        );
      });
      fixture.compactLoading = true;
      act(() =>
        root.render(
          h(
            'div',
            null,
            h(WorkspaceMenuButton),
            h(WorkspaceTools, {
              accountScope: 'compact-growth',
              footerControls: null,
              onOpenAnalysis: vi.fn(),
            }),
          ),
        ),
      );
      const trigger = host.querySelector<HTMLButtonElement>('.weq-workspace-menu-trigger')!;
      trigger.getBoundingClientRect = () => new DOMRect(12, 748, 40, 40);
      vi.stubGlobal('innerHeight', 800);
      vi.stubGlobal('innerWidth', 1200);
      const card = document.querySelector<HTMLElement>('.weq-workspace-menu')!;
      Object.defineProperty(card, 'offsetHeight', {
        configurable: true,
        get: () => cardHeight,
      });
      Object.defineProperty(card, 'offsetWidth', {
        configurable: true,
        get: () => 366,
      });
      card.animate = animate as unknown as HTMLElement['animate'];

      act(() => trigger.click());
      const layer = card.closest<HTMLElement>('.weq-dialog-layer')!;
      expect(layer.getAttribute('data-popover-placement')).toBe('above');
      expect(layer.style.getPropertyValue('--weq-popover-bottom')).toBe('60px');

      // 1) 无任务 / 单任务：加载完成后高度不变，不触发伸长动画。
      act(() => fixture.onCompactLoadingChange?.(false));
      expect(animate).not.toHaveBeenCalled();

      // 2) 关闭再打开并模拟多任务：加载后仅伸长一次，重复通知不再触发。
      act(() => trigger.click());
      cardHeight = 301;
      act(() => trigger.click());
      cardHeight = 480;
      act(() => fixture.onCompactLoadingChange?.(false));
      expect(animate).toHaveBeenCalledTimes(1);
      expect(animate).toHaveBeenCalledWith(
        [{ height: '301px' }, { height: '480px' }],
        expect.objectContaining({ duration: 220 }),
      );
      expect(card.classList.contains('is-expanding')).toBe(true);
      expect(card.hasAttribute('data-weq-height-animating')).toBe(true);

      // 重复回调不二次伸长
      cardHeight = 520;
      act(() => fixture.onCompactLoadingChange?.(false));
      expect(animate).toHaveBeenCalledTimes(1);

      await act(async () => {
        finishAnim.resolve();
        await Promise.resolve();
      });
      expect(card.classList.contains('is-expanding')).toBe(false);
      expect(card.hasAttribute('data-weq-height-animating')).toBe(false);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('紧凑菜单懒加载占位保留标题栏与展开按钮，已知空任务直接渲染空态不闪加载文案', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const onLoading = vi.fn();
    try {
      act(() =>
        root.render(
          h(CompactTaskListFallback, {
            toolbarAction: h('button', { type: 'button', 'aria-label': '打开完整任务面板' }),
            preview: { ready: true, visibleCount: 0, runningCount: 0, hasArchived: false },
            onCompactLoadingChange: onLoading,
          }),
        ),
      );
      expect(onLoading).toHaveBeenCalledWith(true);
      expect(host.querySelector('.weq-current-tasks-head')).not.toBeNull();
      expect(host.querySelector('[aria-label="打开完整任务面板"]')).not.toBeNull();
      expect(host.querySelector('.weq-current-tasks')?.classList.contains('is-loading')).toBe(
        false,
      );
      expect(host.textContent).toContain('暂无任务');

      act(() =>
        root.render(
          h(CompactTaskListFallback, {
            toolbarAction: h('button', { type: 'button', 'aria-label': '打开完整任务面板' }),
            preview: { ready: true, visibleCount: 1, runningCount: 1, hasArchived: false },
            onCompactLoadingChange: onLoading,
          }),
        ),
      );
      expect(host.querySelector('.weq-current-tasks')?.getAttribute('data-compact-slot')).toBe(
        'single',
      );
      expect(host.querySelector('.weq-current-tasks')?.classList.contains('is-loading')).toBe(true);
      expect(host.querySelector('.weq-current-tasks-summary')?.textContent).toContain(
        '1 项任务（1 项进行中）',
      );
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});
