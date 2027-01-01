import { act, createElement as h, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Storage } from 'happy-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceTools } from '../src/renderer/src/components/WorkspaceTools';
import { WorkspaceMenuButton } from '../src/renderer/src/components/WorkspaceMenuButton';
import { useWorkspaceMenu } from '../src/renderer/src/state/workspaceMenu';
import type { ContentSelection } from '../src/shared/content_selection';
import type {
  ExportHandoffDraft,
  RoamingBackfillHandoffDraft,
} from '../src/renderer/src/views/export/ArchiveExportPage.shared';
import type { AnalysisReportRequest } from '../src/renderer/src/views/analysis/model';
import { useViewState } from '../src/renderer/src/state/view';

const fixture = vi.hoisted(() => ({
  exportRequest: null as { selection: ContentSelection; revision: number } | null,
  onNewSchedule: undefined as (() => void) | undefined,
  onExportOpenInPage: undefined as ((draft: ExportHandoffDraft) => void) | undefined,
  onRoamingOpenInPage: undefined as ((draft: RoamingBackfillHandoffDraft) => void) | undefined,
  onAnalysisGenerate: undefined as ((report: AnalysisReportRequest) => void) | undefined,
}));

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
vi.mock('../src/renderer/src/state/contentSelection', () => ({
  useCurrentContentSelection: () => null,
  useContentExportRequest: () => fixture.exportRequest,
  useContentAnalysisRequest: () => null,
}));
vi.mock('../src/renderer/src/state/contentSelection.shared', () => ({
  useCurrentContentSelection: () => null,
  useContentExportRequest: () => fixture.exportRequest,
  useContentAnalysisRequest: () => null,
}));
vi.mock('../src/renderer/src/trpc/client', () => {
  const proxy = (): unknown =>
    new Proxy(() => proxy(), {
      get: (_target, key) =>
        key === 'useQuery'
          ? () => ({ data: undefined, isLoading: false })
          : key === 'useMutation'
            ? () => ({ mutate: vi.fn(), isLoading: false })
            : proxy(),
    });
  return { trpc: proxy(), client: proxy() };
});
vi.mock('../src/renderer/src/views/ExportView', () => ({
  ExportTool: ({
    surface,
    onNewSchedule,
    onOpenInPage,
  }: {
    surface?: 'tasks';
    onNewSchedule?: () => void;
    onOpenInPage?: (draft: ExportHandoffDraft) => void;
  }) => {
    if (surface === 'tasks') fixture.onNewSchedule = onNewSchedule;
    else fixture.onExportOpenInPage = onOpenInPage;
    return h(
      'div',
      { 'data-surface': surface ?? 'export' },
      onOpenInPage
        ? h(
            'button',
            {
              type: 'button',
              onClick: () =>
                onOpenInPage({
                  mode: 'full',
                  fixedScope: false,
                  selection: {
                    owner: { kind: 'messages', container: 'group:10001' },
                    scope: { type: 'items', ids: ['m1', 'm2'] },
                  },
                }),
            },
            '转到归档与导出页',
          )
        : null,
    );
  },
}));
vi.mock('../src/renderer/src/views/ExportViewer', () => ({ ExportViewer: () => null }));
vi.mock('../src/renderer/src/views/analysis/AnalysisTool', () => ({
  AnalysisTool: ({
    onGenerate,
  }: {
    onGenerate?: (report: AnalysisReportRequest) => void;
  }): ReactNode => {
    fixture.onAnalysisGenerate = onGenerate;
    return h(
      'button',
      {
        type: 'button',
        onClick: () =>
          onGenerate?.({
            id: 'rep-1',
            kind: 'group',
            groupCode: '777',
            groupName: '合成群',
            range: { preset: '7d', start: 1, end: 2 },
            scope: { expectedAccountUin: '10002', expectedAccountConfigId: 'cfg-1' },
          }),
      },
      '触发生成报告',
    );
  },
}));
vi.mock('../src/renderer/src/components/RoamingBackfillPanel', () => ({
  RoamingBackfillPanel: ({
    onOpenInPage,
  }: {
    onOpenInPage?: (draft: RoamingBackfillHandoffDraft) => void;
  }) => {
    fixture.onRoamingOpenInPage = onOpenInPage;
    return h(
      'button',
      {
        type: 'button',
        onClick: () =>
          onOpenInPage?.({
            targets: [{ kind: 'c2c', conv: 'u_fixture', name: '合成好友' }],
            targetMode: 'select',
            range: { start: '2026-01-01', end: '2026-01-31' },
          }),
      },
      '漫游转入独立页',
    );
  },
}));

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('localStorage', new Storage());
  useViewState.setState({ openedUin: '10002' });
  useWorkspaceMenu.setState({ anchor: null, running: 0, failed: 0 });
  fixture.exportRequest = null;
  fixture.onNewSchedule = undefined;
  fixture.onExportOpenInPage = undefined;
  fixture.onRoamingOpenInPage = undefined;
  fixture.onAnalysisGenerate = undefined;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('四大独立主页面主壳集成契约', () => {
  it('WorkspaceTools 菜单点击四大入口统一经 onNavigateView 跳转独立页，不再退回模态弹窗', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const onNavigateView = vi.fn();
    try {
      act(() =>
        root.render(
          h(
            'div',
            null,
            h(WorkspaceMenuButton),
            h(WorkspaceTools, {
              accountScope: 'fixture/config',
              footerControls: null,
              onNavigateView,
              onOpenAnalysis: vi.fn(),
              onOpenExportPage: vi.fn(),
              onOpenComposition: vi.fn(),
            }),
          ),
        ),
      );
      const trigger = host.querySelector<HTMLButtonElement>('.weq-workspace-menu-trigger')!;
      for (const [label, view] of [
        ['归档与导出', 'export'],
        ['分析', 'analysis'],
        ['会话日历', 'calendar'],
        ['合成', 'composition'],
      ] as const) {
        act(() => trigger.click());
        const btn = document.querySelector<HTMLButtonElement>(
          `[aria-label="内容工具"] .weq-workspace-action-btn[aria-label="${label}"]`,
        );
        expect(btn, label).not.toBeNull();
        act(() => btn!.click());
        expect(onNavigateView).toHaveBeenLastCalledWith(view);
      }
      expect(document.querySelector('#weq-tools-title')?.closest('[hidden]')).not.toBeNull();
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('轻弹窗（定点导出、单会话漫游、新建定时导出、固定目标分析）支持带着草稿/结果转入独立主页面', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const onOpenExportPage = vi.fn();
    const onOpenAnalysis = vi.fn();
    try {
      fixture.exportRequest = {
        selection: {
          owner: { kind: 'messages', container: 'group:10001' },
          scope: { type: 'items', ids: ['m1', 'm2'] },
        },
        revision: 1,
      };
      act(() =>
        root.render(
          h(WorkspaceTools, {
            accountScope: 'fixture/config',
            footerControls: null,
            onOpenAnalysis,
            onOpenExportPage,
          }),
        ),
      );
      const exportHandoffBtn = [...document.querySelectorAll<HTMLButtonElement>('button')].find(
        (btn) => btn.textContent === '转到归档与导出页',
      );
      expect(exportHandoffBtn).toBeDefined();
      act(() => exportHandoffBtn!.click());
      expect(onOpenExportPage).toHaveBeenLastCalledWith({
        tab: 'export',
        exportDraft: {
          mode: 'full',
          fixedScope: false,
          selection: {
            owner: { kind: 'messages', container: 'group:10001' },
            scope: { type: 'items', ids: ['m1', 'm2'] },
          },
        },
      });
      expect(document.querySelector('#weq-tools-title')?.closest('[hidden]')).not.toBeNull();

      // 单会话右键漫游轻弹窗 -> 转入归档与导出页「漫游补录」页签
      act(() =>
        root.render(
          h(WorkspaceTools, {
            accountScope: 'fixture/config',
            footerControls: null,
            onOpenAnalysis,
            onOpenExportPage,
            roamingRequest: {
              targets: [{ kind: 'c2c', conv: 'u_fixture', name: '合成好友' }],
              revision: 1,
            },
          }),
        ),
      );
      const roamingHandoffBtn = [...document.querySelectorAll<HTMLButtonElement>('button')].find(
        (btn) => btn.textContent === '漫游转入独立页',
      );
      expect(roamingHandoffBtn).toBeDefined();
      act(() => roamingHandoffBtn!.click());
      expect(onOpenExportPage).toHaveBeenLastCalledWith({
        tab: 'backfill',
        roamingDraft: {
          targets: [{ kind: 'c2c', conv: 'u_fixture', name: '合成好友' }],
          targetMode: 'select',
          range: { start: '2026-01-01', end: '2026-01-31' },
        },
      });

      // 任务中心「新建定时导出」直达归档与导出页 scheduled 模式
      act(() => useWorkspaceMenu.getState().openTasks());
      expect(fixture.onNewSchedule).toBeDefined();
      act(() => fixture.onNewSchedule?.());
      expect(onOpenExportPage).toHaveBeenLastCalledWith({
        tab: 'export',
        exportDraft: { mode: 'scheduled', fixedScope: false },
      });

      // 固定目标分析轻弹窗生成报告后交由外层跳入数据分析独立页直读
      act(() =>
        root.render(
          h(WorkspaceTools, {
            accountScope: 'fixture/config',
            footerControls: null,
            onOpenAnalysis,
            onOpenExportPage,
            analysisRequest: { target: { kind: 'group', groupCode: '777' }, revision: 1 },
          }),
        ),
      );
      const generateBtn = [...document.querySelectorAll<HTMLButtonElement>('button')].find(
        (btn) => btn.textContent === '触发生成报告',
      );
      expect(generateBtn).toBeDefined();
      act(() => generateBtn!.click());
      expect(onOpenAnalysis).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'rep-1', kind: 'group', groupCode: '777' }),
      );
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('MainView 补齐四大独立主页面全幅声明、日历打开判定，且不再双挂载旧报告/日历模态框', () => {
    const source = readFileSync(resolve('src/renderer/src/views/MainView.tsx'), 'utf8');
    expect(source).toContain("shell.view === 'export'");
    expect(source).toContain("shell.view === 'analysis'");
    expect(source).toContain("shell.view === 'calendar'");
    expect(source).toContain("shell.view === 'composition'");
    expect(source).toContain("calendarOpenRef.current = shell.view === 'calendar';");
    expect(source).toContain('<ArchiveExportPage');
    expect(source).toContain('<AnalysisWorkspacePage');
    expect(source).toContain('<CalendarWorkspacePage');
    expect(source).toContain('presentation="page"');
    expect(source).not.toContain('<AnalysisReportPage');
    expect(source).not.toContain('<ConversationOverviewCalendar');
  });
});
