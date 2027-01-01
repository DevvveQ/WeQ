import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { Storage } from 'happy-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RoamingTarget } from '@weq/service';
import type { ExportAuthorizationIndicatorState } from '../src/renderer/src/views/export/authorization';
import type { LightboxResult } from '../src/renderer/src/views/export/ExportLightbox';
import { DEFAULT_OPTIONS } from '../src/renderer/src/views/export/types';
import { TabActivity } from '../src/renderer/src/components/RetainedTabs';
import { PageSnapshots } from '../src/renderer/src/components/PageSnapshots';
import {
  cloneExportHandoffDraft,
  cloneRoamingBackfillHandoffDraft,
  createViewerIncrementDraft,
  exportTaskFocusId,
  resolveArchiveExportTab,
  roamingTaskFocusId,
  type ArchiveExportPageProps,
  type ExportHandoffDraft,
  type RoamingBackfillHandoffDraft,
} from '../src/renderer/src/views/export/ArchiveExportPage.shared';

const fixture = vi.hoisted(() => ({
  plan: vi.fn(),
  startChat: vi.fn(async () => 'chat-task-9'),
  startCollection: vi.fn(async () => 'collection-task-3'),
  planCallbacks: {} as {
    onSuccess?: (job: { id: string }) => void;
    onError?: (e: { message: string }) => void;
  },
  viewerProps: null as null | {
    onNavigate: () => void;
    onIncrement: (source: {
      id: string;
      name: string;
      conversation?: { kind: 'c2c' | 'group'; conv: string };
      baselineDirectory?: string;
    }) => void;
  },
  lastExportAuthChange: null as null | ((state: ExportAuthorizationIndicatorState | null) => void),
  contacts: [
    {
      chatType: 1,
      targetUid: 'u_friend_1',
      targetUin: '10001',
      targetDisplayName: '测试好友甲',
      messageCount: 12,
    },
    {
      chatType: 2,
      targetUid: '20001',
      targetUin: '20001',
      targetDisplayName: '测试群聊乙',
      messageCount: 34,
    },
  ],
}));

vi.mock('../src/renderer/src/views/ExportViewer', () => ({
  ExportViewer: (props: NonNullable<typeof fixture.viewerProps>) => {
    fixture.viewerProps = props;
    return h(
      'div',
      { 'data-testid': 'mock-export-viewer' },
      h('button', { type: 'button', onClick: () => props.onNavigate() }, '查看器打开会话'),
      h(
        'button',
        {
          type: 'button',
          onClick: () =>
            props.onIncrement({
              id: 'src-1',
              name: '历史导出',
              conversation: { kind: 'group', conv: '20001' },
              baselineDirectory: '/exports/baseline-group-20001',
            }),
        },
        '查看器触发增量导出',
      ),
    );
  },
}));

vi.mock('../src/renderer/src/views/export/ExportLightbox', () => ({
  ExportLightbox: ({
    headline,
    summary,
    scopeSummary,
    initialBaselineDirectory,
    headerActions,
    onAuthorizationChange,
    onConfirm,
    onClose,
  }: {
    headline: string;
    summary: string;
    scopeSummary?: string;
    initialBaselineDirectory?: string;
    headerActions?: import('react').ReactNode;
    onAuthorizationChange?: (state: ExportAuthorizationIndicatorState | null) => void;
    onConfirm: (result: LightboxResult) => void;
    onClose: () => void;
  }) => {
    fixture.lastExportAuthChange = onAuthorizationChange ?? null;
    return h(
      'div',
      {
        'data-testid': 'mock-export-lightbox',
        'data-baseline': initialBaselineDirectory ?? '',
      },
      h('strong', null, headline),
      h('span', { 'data-testid': 'lightbox-summary' }, scopeSummary || summary),
      headerActions,
      h(
        'button',
        {
          type: 'button',
          onClick: () => onConfirm({ formats: ['json'], options: DEFAULT_OPTIONS }),
        },
        '确认测试导出',
      ),
      h('button', { type: 'button', onClick: onClose }, '关闭测试灯箱'),
    );
  },
}));

vi.mock('../src/renderer/src/views/export/preflight', () => ({
  preflightQqOnline: vi.fn(async () => true),
  preflightExportEstimate: vi.fn(async () => true),
  ocrReadiness: vi.fn(async () => ({ filterReady: true })),
}));

vi.mock('../src/renderer/src/views/export/chatExport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/renderer/src/views/export/chatExport')>()),
  preflightChatExport: vi.fn(async () => true),
}));

vi.mock('../src/renderer/src/state/view', () => ({
  useViewState: (selector: (value: { openedUin: string }) => unknown) =>
    selector({ openedUin: '10002' }),
}));

vi.mock('../src/renderer/src/hooks/useExportSavePolicy', () => ({
  useExportSavePolicy: () => ({
    settings: { data: { exportSaveMode: 'before' }, isLoading: false },
    picking: false,
    binding: { expectedAccountUin: '10002', expectedAccountConfigId: 'cfg-1' },
    bindingLoading: false,
    prepareSave: vi.fn(async () => ({ mode: 'before' as const, directory: '/tmp/export' })),
    serverLocation: null,
    chooseServerLocation: vi.fn(),
    isCurrent: () => true,
  }),
}));

vi.mock('../src/renderer/src/hooks/useExportCollections', () => ({
  useExportCollections: () => ({ items: [], loading: false }),
}));

vi.mock('../src/renderer/src/lib/dialogUtils', () => ({
  useAppDialog: () => ({ error: vi.fn(), info: vi.fn(), success: vi.fn() }),
}));

const emptyQuery = { data: [], isLoading: false, isError: false, refetch: vi.fn() };

vi.mock('../src/renderer/src/trpc/client', () => ({
  trpc: {
    taskArchive: {
      summaries: {
        useQuery: () => ({ data: { generation: 'g1', revision: 0, entries: {} } }),
      },
    },
    useUtils: () => ({
      account: {
        listExportTasks: { invalidate: vi.fn() },
        getExportOutputReceipt: { invalidate: vi.fn() },
        roamingBackfill: { list: { invalidate: vi.fn() } },
      },
    }),
    account: {
      getAccountConfig: {
        useQuery: () => ({ data: { uin: '10002', configId: 'cfg-1' }, isFetching: false }),
      },
      listConversations: {
        useQuery: () => ({ data: fixture.contacts, isLoading: false }),
      },
      listConversationCounts: {
        useQuery: () => ({ data: undefined }),
      },
      getSelfProfile: {
        useQuery: () => ({ data: { uid: 'u_self', uin: '10002', nick: '自己', avatarUrl: '' } }),
      },
      exportGroupDirectory: {
        useQuery: () => ({
          ...emptyQuery,
          data: [{ groupCode: '20001', groupName: '测试群聊乙', memberCount: 18 }],
        }),
      },
      listExportTasks: { useQuery: () => emptyQuery },
      listSchedules: { useQuery: () => emptyQuery },
      listAgentLabPersonas: { useQuery: () => emptyQuery },
      guildDirectListSessions: { useQuery: () => emptyQuery },
      listCategories: { useQuery: () => emptyQuery },
      contactsExportPreview: { useQuery: () => emptyQuery },
      getProfilesByUids: { useQuery: () => ({ data: [] }) },
      exportCalendar: { useQuery: () => ({ data: [] }) },
      roamingBackfill: {
        list: {
          useQuery: () => ({
            data: { historyVersion: 2, supportsBackgroundPlanning: true, jobs: [], online: true },
            error: null,
            isFetching: false,
          }),
        },
        plan: {
          useMutation: (callbacks: typeof fixture.planCallbacks) => {
            fixture.planCallbacks = callbacks;
            return { mutate: fixture.plan, isLoading: false };
          },
        },
        start: { useMutation: () => ({ mutate: vi.fn(), isLoading: false }) },
        pause: { useMutation: () => ({ mutate: vi.fn(), isLoading: false }) },
        cancel: { useMutation: () => ({ mutate: vi.fn(), isLoading: false }) },
      },
    },
  },
  client: {
    bootstrap: {
      getExportPresets: { query: async () => ({}) },
    },
    account: {
      onExportProgress: { subscribe: () => ({ unsubscribe: vi.fn() }) },
      startExport: { mutate: fixture.startChat },
      startCollectionExport: { mutate: fixture.startCollection },
    },
  },
}));

import { ArchiveExportPage } from '../src/renderer/src/views/export/ArchiveExportPage';
import { ExportTool } from '../src/renderer/src/views/ExportView';
import { CollectionExportDialog } from '../src/renderer/src/views/export/CollectionExportDialog';
import { RoamingBackfillPanel } from '../src/renderer/src/components/RoamingBackfillPanel';

afterEach(() => {
  vi.clearAllMocks();
  fixture.viewerProps = null;
  fixture.lastExportAuthChange = null;
  vi.unstubAllGlobals();
});

function mount(element: Parameters<ReturnType<typeof createRoot>['render']>[0]) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('localStorage', new Storage());
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  act(() => root.render(element));
  return {
    host,
    render: (next: typeof element) => act(() => root.render(next)),
    close: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

function clickButton(container: ParentNode, text: string) {
  const target = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
    (btn) => btn.textContent?.trim() === text || btn.textContent?.includes(text),
  );
  if (!target) throw new Error(`Button not found: ${text}`);
  act(() => target.click());
}

function mountPage(props: ArchiveExportPageProps = {}) {
  const wrap = (nextProps: ArchiveExportPageProps) =>
    h(
      PageSnapshots,
      { scope: `test:${nextProps.accountScope ?? '10002'}` },
      h(TabActivity, { active: true }, h(ArchiveExportPage, nextProps)),
    );
  const mounted = mount(wrap(props));
  return {
    ...mounted,
    setProps: (nextProps: ArchiveExportPageProps) => mounted.render(wrap(nextProps)),
  };
}

describe('ArchiveExportPage.shared 契约辅助函数', () => {
  it('正确规范化任务聚焦 ID、查看器增量草稿与漫游草稿深拷贝', () => {
    expect(exportTaskFocusId('t-1')).toBe('export:t-1');
    expect(exportTaskFocusId('export:t-1')).toBe('export:t-1');
    expect(roamingTaskFocusId('r-1')).toBe('roaming:r-1');
    expect(roamingTaskFocusId('roaming:r-1')).toBe('roaming:r-1');

    expect(
      createViewerIncrementDraft({
        conversation: { kind: 'group', conv: '20001' },
        baselineDirectory: '/exports/g20001',
      }),
    ).toEqual({
      mode: 'full',
      selection: {
        owner: { kind: 'messages', container: 'group:20001' },
        scope: { type: 'all' },
      },
      fixedScope: true,
      baselineDirectory: '/exports/g20001',
    });

    const sourceTarget: RoamingTarget = { kind: 'c2c', conv: 'u_friend_1', name: '好友甲' };
    const roaming = cloneRoamingBackfillHandoffDraft({
      targets: [sourceTarget, { ...sourceTarget }],
      targetMode: 'select',
      range: { start: '2026-01-01', end: '2026-01-31' },
      beforeOldest: true,
      intervalMs: 1000,
    });
    sourceTarget.name = '已改写';
    expect(roaming).toEqual({
      targets: [{ kind: 'c2c', conv: 'u_friend_1', name: '好友甲' }],
      targetMode: 'select',
      range: { start: '2026-01-01', end: '2026-01-31' },
      beforeOldest: true,
      intervalMs: 1000,
    });

    expect(resolveArchiveExportTab({ revision: 1, roamingDraft: { targets: [] } })).toBe(
      'backfill',
    );
    expect(resolveArchiveExportTab({ revision: 1, exportDraft: { mode: 'qzone' } })).toBe('export');
    expect(cloneExportHandoffDraft(null)).toBeNull();
  });
});

describe('ArchiveExportPage 独立主页面', () => {
  it('默认整合新建导出、导出查看器与漫游补录三页签，不并入全站任务中心', () => {
    const onTabChange = vi.fn();
    const f = mountPage({ onTabChange });
    try {
      const tabs = [...f.host.querySelectorAll<HTMLButtonElement>('[role="radio"]')].map((node) =>
        node.textContent?.trim(),
      );
      expect(tabs).toEqual(['新建导出', '导出查看器', '漫游补录']);
      expect(f.host.textContent).not.toContain('当前任务');
      expect(f.host.textContent).not.toContain('定时任务');
      expect(f.host.querySelector('.weq-export-tool.is-page')).not.toBeNull();

      clickButton(f.host, '导出查看器');
      expect(onTabChange).toHaveBeenLastCalledWith('viewer');
      expect(f.host.querySelector('[data-testid="mock-export-viewer"]')).not.toBeNull();

      clickButton(f.host, '漫游补录');
      expect(onTabChange).toHaveBeenLastCalledWith('backfill');
      expect(f.host.querySelector('.weq-roaming-panel.is-page')).not.toBeNull();
      expect(f.host.querySelector('[aria-label="补全任务"]')).toBeNull();
    } finally {
      f.close();
    }
  });

  it('受控 activeTab 由外层驱动，点击切换仅上报 onTabChange', () => {
    const onTabChange = vi.fn();
    const f = mountPage({ activeTab: 'viewer', onTabChange });
    try {
      expect(f.host.querySelector('[data-testid="mock-export-viewer"]')).not.toBeNull();
      clickButton(f.host, '漫游补录');
      expect(onTabChange).toHaveBeenCalledWith('backfill');
      // 外层未更新 activeTab 时仍停留在 viewer。
      expect(f.host.querySelector('[data-testid="mock-export-viewer"]')).not.toBeNull();

      f.setProps({ activeTab: 'backfill', onTabChange });
      expect(f.host.querySelector('.weq-roaming-panel.is-page')).not.toBeNull();
    } finally {
      f.close();
    }
  });

  it('支持请求版本号直达漫游补录并带入目标与范围，并能切回导出带入新草稿', () => {
    const onTabChange = vi.fn();
    const onOpenTaskFocus = vi.fn();
    const f = mountPage({
      accountScope: '10002',
      onTabChange,
      onOpenTaskFocus,
      request: {
        revision: 1,
        tab: 'backfill',
        roamingDraft: {
          targets: [{ kind: 'c2c', conv: 'u_friend_1', name: '测试好友甲' }],
          targetMode: 'select',
          range: { start: '2026-03-01', end: '2026-03-15' },
          beforeOldest: true,
          intervalMs: 1000,
        },
      },
    });
    try {
      expect(f.host.querySelector('.weq-roaming-panel.is-page')).not.toBeNull();
      expect(f.host.textContent).toContain('2026-03-01');
      expect(f.host.textContent).toContain('2026-03-15');
      const beforeOldestInput = f.host.querySelector<HTMLInputElement>(
        '.weq-roaming-checkbox input[type="checkbox"]',
      )!;
      expect(beforeOldestInput.checked).toBe(true);

      // 提交漫游任务后，通过 onOpenTaskFocus 聚焦全站任务中心。
      const startBtn = f.host.querySelector<HTMLButtonElement>('[aria-label="开始拉取"]')!;
      expect(startBtn.disabled).toBe(false);
      act(() => startBtn.click());
      expect(fixture.plan).toHaveBeenCalledWith(
        expect.objectContaining({
          beforeOldest: true,
          intervalMs: 1000,
          targets: [expect.objectContaining({ kind: 'c2c', conv: 'u_friend_1' })],
        }),
      );
      act(() => fixture.planCallbacks.onSuccess?.({ id: 'roaming-job-7' }));
      expect(onOpenTaskFocus).toHaveBeenCalledWith('roaming:roaming-job-7');

      // 外部递增版本号切到导出页签并指定 QQ 空间模式。
      f.setProps({
        accountScope: '10002',
        onTabChange,
        onOpenTaskFocus,
        request: {
          revision: 2,
          tab: 'export',
          exportDraft: { mode: 'qzone' },
        },
      });
      expect(onTabChange).toHaveBeenCalledWith('export');
      const kindSelect = f.host.querySelector<HTMLButtonElement>('#weq-export-content-kind');
      expect(kindSelect?.dataset.value).toBe('qzone');
    } finally {
      f.close();
    }
  });

  it('导出查看器触发增量导出后切回新建导出并带入基线，提交任务聚焦任务中心，取消后回到完整工作区', async () => {
    const onIncrementFromViewer = vi.fn();
    const onOpenTaskFocus = vi.fn();
    const onNavigateFromViewer = vi.fn();
    const f = mountPage({
      initialTab: 'viewer',
      onIncrementFromViewer,
      onOpenTaskFocus,
      onNavigateFromViewer,
    });
    try {
      clickButton(f.host, '查看器打开会话');
      expect(onNavigateFromViewer).toHaveBeenCalledOnce();

      await act(async () => {
        clickButton(f.host, '查看器触发增量导出');
        await vi.dynamicImportSettled();
      });
      expect(onIncrementFromViewer).toHaveBeenCalledWith({
        conversation: { kind: 'group', conv: '20001' },
        baselineDirectory: '/exports/baseline-group-20001',
      });
      const lightbox = f.host.querySelector<HTMLElement>('[data-testid="mock-export-lightbox"]');
      expect(lightbox).not.toBeNull();
      expect(lightbox?.dataset.baseline).toBe('/exports/baseline-group-20001');

      // 提权提示上浮到独立页头部。
      const requestElevation = vi.fn();
      act(() => fixture.lastExportAuthChange?.({ needed: true, request: requestElevation }));
      clickButton(f.host, '需要提权');
      expect(requestElevation).toHaveBeenCalledOnce();

      // 确认导出后通过 onOpenTaskFocus 聚焦全站任务中心，并回到完整工作区。
      await act(async () => {
        clickButton(f.host, '确认测试导出');
        await vi.dynamicImportSettled();
      });
      expect(fixture.startChat).toHaveBeenCalledOnce();
      expect(onOpenTaskFocus).toHaveBeenCalledWith('export:chat-task-9');
      expect(f.host.querySelector('#weq-export-content-kind')).not.toBeNull();
    } finally {
      f.close();
    }
  });

  it('切换 accountScope 时清理旧账号的瞬态导出草稿', async () => {
    const f = mountPage({
      accountScope: '10002',
      request: {
        revision: 1,
        tab: 'export',
        exportDraft: {
          mode: 'full',
          selection: {
            owner: { kind: 'messages', container: 'group:20001' },
            scope: { type: 'all' },
          },
          fixedScope: true,
          baselineDirectory: '/exports/acc-10002',
        },
      },
    });
    try {
      await act(async () => {
        await vi.dynamicImportSettled();
      });
      expect(f.host.querySelector('[data-testid="mock-export-lightbox"]')).not.toBeNull();

      f.setProps({ accountScope: '10003', request: null });
      expect(f.host.querySelector('[data-testid="mock-export-lightbox"]')).toBeNull();
      expect(f.host.querySelector('#weq-export-content-kind')).not.toBeNull();
    } finally {
      f.close();
    }
  });
});

describe('上下文轻弹窗转入独立页衔接', () => {
  it('ExportTool 固定多选消息轻弹窗可一键带着精确选区转入独立页', async () => {
    const handoff = vi.fn<(draft: ExportHandoffDraft) => void>();
    const f = mount(
      h(
        TabActivity,
        { active: true },
        h(ExportTool, {
          surface: 'export',
          fixedScope: true,
          initialMode: 'full',
          initialBaselineDirectory: '/exports/base',
          initialSelection: {
            owner: { kind: 'messages', container: 'direct:u_friend_1' },
            scope: { type: 'items', ids: ['m1', 'm2'] },
          },
          onOpenInPage: handoff,
        }),
      ),
    );
    try {
      await act(async () => {
        await vi.dynamicImportSettled();
      });
      clickButton(f.host, '转到归档与导出页');
      expect(handoff).toHaveBeenCalledWith({
        mode: 'full',
        fixedScope: false,
        baselineDirectory: '/exports/base',
        selection: {
          owner: { kind: 'messages', container: 'direct:u_friend_1' },
          scope: { type: 'items', ids: ['m1', 'm2'] },
        },
      });
    } finally {
      f.close();
    }
  });

  it('RoamingBackfillPanel 单会话固定轻弹窗可带着目标与范围转入独立页并还原', () => {
    let captured: RoamingBackfillHandoffDraft | null = null;
    const f = mount(
      h(RoamingBackfillPanel, {
        initialTargets: [{ kind: 'group', conv: '20001', name: '测试群聊乙' }],
        targetMode: 'fixed',
        onOpenInPage: (draft) => {
          captured = draft;
        },
      }),
    );
    try {
      clickButton(f.host, '近 7 天');
      const checkbox = f.host.querySelector<HTMLInputElement>(
        '.weq-roaming-checkbox input[type="checkbox"]',
      )!;
      act(() => checkbox.click());
      clickButton(f.host, '转到归档与导出页');

      expect(captured).not.toBeNull();
      expect(captured!.targetMode).toBe('select');
      expect(captured!.targets).toEqual([{ kind: 'group', conv: '20001', name: '测试群聊乙' }]);
      expect(captured!.beforeOldest).toBe(true);
      expect(captured!.range?.start).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(captured!.range?.end).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    } finally {
      f.close();
    }

    // 将轻弹窗交出的草稿原样交给 ArchiveExportPage，应完整还原到漫游页签并切为可编辑选区。
    const page = mountPage({
      request: {
        revision: 1,
        tab: 'backfill',
        roamingDraft: captured,
      },
    });
    try {
      expect(page.host.querySelector('[aria-label="搜索补全会话"]')).not.toBeNull();
      expect(
        page.host.querySelector<HTMLInputElement>('.weq-roaming-checkbox input[type="checkbox"]')!
          .checked,
      ).toBe(true);
      expect(page.host.textContent).toContain(captured!.range!.start!);
    } finally {
      page.close();
    }
  });

  it('CollectionExportDialog 轻弹窗支持一键带着收藏范围转入独立页', () => {
    const handoff = vi.fn<(draft: ExportHandoffDraft) => void>();
    const f = mount(
      h(CollectionExportDialog, {
        cids: ['cid-1', 'cid-2'],
        onClose: vi.fn(),
        onOpenInPage: handoff,
      }),
    );
    try {
      clickButton(document.body, '转到归档与导出页');
      expect(handoff).toHaveBeenCalledWith({
        mode: 'collection',
        fixedScope: false,
        selection: {
          owner: { kind: 'collections', container: 'all' },
          scope: { type: 'items', ids: ['cid-1', 'cid-2'] },
        },
      });
    } finally {
      f.close();
    }
  });
});
