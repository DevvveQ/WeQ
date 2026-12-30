import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { Storage } from 'happy-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceTools } from '../src/renderer/src/components/WorkspaceTools';
import type { SearchableTool } from '../src/renderer/src/components/search/appSearchCatalog';

const fixture = vi.hoisted(() => ({ clones: [] }));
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
  useQQReadActivity: () => ({ enabled: false }),
}));
vi.mock('../src/renderer/src/trpc/client', () => ({
  trpc: {
    taskArchive: {
      changes: { useSubscription: () => {} },
      summaries: {
        useQuery: () => ({ data: { generation: 'fixture', revision: 0, entries: {} } }),
      },
    },
    useUtils: vi.fn(),
    account: {
      listExportTasks: { useQuery: () => ({ data: [] }) },
      roamingBackfill: { list: { useQuery: () => ({ data: { jobs: [] } }) } },
      flashListDownloadTasks: { useQuery: () => ({ data: [] }) },
      getAccountConfig: { useQuery: () => ({ data: undefined }) },
    },
    backgroundTasks: {
      list: { useQuery: () => ({ data: [] }) },
      changes: { useSubscription: () => {} },
    },
  },
}));
vi.mock('../src/renderer/src/components/lazyWorkspaces', () => ({
  preloadWorkspace: vi.fn(),
  ExportTool: ({
    surface,
    activeTab,
    initialTab,
  }: {
    surface?: string;
    activeTab?: string;
    initialTab?: string;
  }) =>
    h('div', {
      'data-search-tool':
        surface === 'tasks'
          ? 'tasks'
          : (activeTab ?? initialTab) === 'viewer'
            ? 'export:viewer'
            : 'export',
    }),
  AnalysisTool: ({ activeTab, initialTab }: { activeTab?: string; initialTab?: string }) =>
    h('div', {
      'data-search-tool': (activeTab ?? initialTab) === 'reports' ? 'analysis:reports' : 'analysis',
    }),
}));
vi.mock('../src/renderer/src/components/lazyWorkspaces.shared', () => ({
  preloadWorkspace: vi.fn(),
  ExportTool: ({
    surface,
    activeTab,
    initialTab,
  }: {
    surface?: string;
    activeTab?: string;
    initialTab?: string;
  }) =>
    h('div', {
      'data-search-tool':
        surface === 'tasks'
          ? 'tasks'
          : (activeTab ?? initialTab) === 'viewer'
            ? 'export:viewer'
            : 'export',
    }),
  AnalysisTool: ({ activeTab, initialTab }: { activeTab?: string; initialTab?: string }) =>
    h('div', {
      'data-search-tool': (activeTab ?? initialTab) === 'reports' ? 'analysis:reports' : 'analysis',
    }),
}));
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('localStorage', new Storage());
});
afterEach(() => vi.unstubAllGlobals());

function visibleTool(marker: string) {
  return [...document.querySelectorAll(`[data-search-tool="${marker}"]`)].find(
    (element) => !element.closest('[hidden], [inert]'),
  );
}

describe('搜索直达现有工作工具', () => {
  it.each([
    { marker: 'export', request: { tool: 'export' as SearchableTool } },
    {
      marker: 'export:viewer',
      request: { tool: 'export' as SearchableTool, exportTab: 'viewer' as const },
    },
    { marker: 'analysis', request: { tool: 'analysis' as SearchableTool } },
    {
      marker: 'analysis:reports',
      request: { tool: 'analysis' as SearchableTool, analysisTab: 'reports' as const },
    },
    { marker: 'tasks', request: { tool: 'tasks' as SearchableTool } },
  ])('$marker 仅处理当前账号来源的请求，关闭后可再次打开', ({ marker, request }) => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const render = (scope: string, revision: number) =>
      act(() =>
        root.render(
          h(WorkspaceTools, {
            accountScope: 'fixture/config',
            footerControls: null,
            onOpenAnalysis: vi.fn(),
            searchRequest: { scope, revision, ...request },
          }),
        ),
      );
    try {
      render('other/config', 1);
      expect(visibleTool(marker)).toBeUndefined();
      render('fixture/config', 2);
      expect(visibleTool(marker)).toBeDefined();
      const closeSelector =
        request.tool === 'tasks' ? '[aria-label="关闭完整面板"]' : '[aria-label="关闭工具"]';
      const close = document.querySelector<HTMLButtonElement>(closeSelector)!;
      act(() => close.click());
      const closedButton = document.querySelector(closeSelector);
      expect(!closedButton || Boolean(closedButton.closest('[hidden], [inert]'))).toBe(true);
      expect(visibleTool(marker)).toBeUndefined();
      render('fixture/config', 3);
      expect(visibleTool(marker)).toBeDefined();
      expect(document.querySelector(closeSelector)?.closest('[hidden], [inert]')).toBeNull();
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('助手请求只转交当前账号的主聊天导航，不再挂载任务菜单中的助手面板', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const openAssistant = vi.fn();
    const current = { scope: 'fixture/config', revision: 2, tool: 'assistant' as const };
    const render = (request: typeof current) =>
      act(() =>
        root.render(
          h(WorkspaceTools, {
            accountScope: 'fixture/config',
            footerControls: null,
            onOpenAnalysis: vi.fn(),
            onOpenAssistant: openAssistant,
            searchRequest: request,
          }),
        ),
      );
    try {
      render({ ...current, scope: 'other/config' });
      expect(openAssistant).not.toHaveBeenCalled();
      render(current);
      expect(openAssistant).toHaveBeenCalledOnce();
      expect(visibleTool('assistant')).toBeUndefined();
      render(current);
      expect(openAssistant).toHaveBeenCalledOnce();
      render({ ...current, revision: 3 });
      expect(openAssistant).toHaveBeenCalledTimes(2);
      expect(visibleTool('assistant')).toBeUndefined();
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});
