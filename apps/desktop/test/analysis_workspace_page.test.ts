import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type {
  AnalysisReportSummary,
  SavedAnalysisReport,
} from '../../../packages/service/src/account/analysis_reports';
import { useDialog } from '../src/renderer/src/components/Dialog.shared';
import { useViewState } from '../src/renderer/src/state/view';
import { AnalysisTool } from '../src/renderer/src/views/analysis/AnalysisTool';
import { AnalysisWorkspacePage } from '../src/renderer/src/views/analysis/AnalysisWorkspacePage';
import type { AnalysisReportRequest } from '../src/renderer/src/views/analysis/model';

const f = vi.hoisted(() => ({
  reports: [] as AnalysisReportSummary[],
  saved: null as SavedAnalysisReport | null,
  config: vi.fn(),
  create: vi.fn(async () => undefined),
  pauseForeground: vi.fn(async () => undefined),
  background: vi.fn(async () => undefined),
  position: vi.fn(async () => undefined),
  refetch: vi.fn(async () => undefined),
  getReport: vi.fn(),
}));

vi.mock('../src/renderer/src/trpc/client', () => {
  const ok = (data: unknown) => ({
    data,
    isLoading: false,
    isError: false,
    isFetching: false,
    error: null,
    refetch: f.refetch,
  });
  return {
    client: {
      account: {
        getAccountConfig: { query: f.config },
        analysisReports: {
          get: { query: f.getReport },
          create: { mutate: f.create },
          pauseForeground: { mutate: f.pauseForeground },
          background: { mutate: f.background },
          position: { mutate: f.position },
          cancel: { mutate: vi.fn(async () => undefined) },
          resume: { mutate: vi.fn(async () => undefined) },
          revise: { mutate: vi.fn(async () => undefined) },
          remove: { mutate: vi.fn(async () => undefined) },
        },
      },
    },
    trpc: {
      account: {
        getAccountConfig: { useQuery: () => ok({ uin: '10001', configId: 'fixture' }) },
        getProfile: { useQuery: () => ok(null) },
        getGroupDetail: { useQuery: () => ok({ groupName: '合成群 A' }) },
        analysisGroupDirectory: {
          useQuery: () => ok([{ groupCode: '777', groupName: '合成群 A', source: 'directory' }]),
        },
        analysisPeerDirectory: {
          useQuery: () =>
            ok([{ uid: 'u_peer_1', uin: '10002', name: '林同学', source: 'directory' }]),
        },
        analysisMemberDirectory: { useQuery: () => ok([]) },
        exportCalendar: { useQuery: () => ok([]) },
        analysisReports: {
          list: { useQuery: () => ok(f.reports) },
          get: { useQuery: () => ok(f.saved) },
          versions: { useQuery: () => ok([]) },
          version: { useQuery: () => ok(null) },
          onChange: { useSubscription() {} },
        },
      },
    },
  };
});

vi.mock('../src/renderer/src/components/BuddyAnalyticsDialog', () => ({
  BuddyAnalyticsDialog: ({ peerName }: { peerName: string }) =>
    createElement('div', { className: 'group-album-body' }, `好友报告正文：${peerName}`),
}));
vi.mock('../src/renderer/src/components/GroupAnalyticsDialog', () => ({
  GroupAnalyticsDialog: ({ groupName }: { groupName: string }) =>
    createElement('div', { className: 'group-album-body' }, `群聊报告正文：${groupName}`),
}));
vi.mock('../src/renderer/src/components/MemberAnalyticsDialog', () => ({
  MemberAnalyticsDialog: () =>
    createElement('div', { className: 'group-album-body' }, '成员报告正文'),
}));
vi.mock('../src/renderer/src/views/annual-report/AnnualReportView', () => ({
  AnnualReportView: ({ configuredYear }: { configuredYear?: number }) =>
    createElement('div', { className: 'weq-annual-fixture' }, `年度报告正文：${configuredYear}`),
}));

const sampleBuddyRequest: AnalysisReportRequest = {
  id: 'report-buddy-1',
  kind: 'buddy',
  peerUid: 'u_peer_1',
  name: '林同学',
  period: '全部本地历史',
  scope: { expectedAccountUin: '10001', expectedAccountConfigId: 'fixture' },
  existing: true,
};

let restoreAccount: string | null;
let restoreConfirm: ReturnType<typeof useDialog.getState>['confirm'];

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  restoreAccount = useViewState.getState().openedUin;
  restoreConfirm = useDialog.getState().confirm;
  useViewState.setState({ openedUin: '10001' });
  useDialog.setState({ confirm: vi.fn(async () => true) });
  f.config.mockResolvedValue({ uin: '10001', configId: 'fixture' });
  f.reports = [
    {
      request: sampleBuddyRequest,
      status: 'completed',
      resultRevision: 1,
      updatedAt: 1_700_000_000_000,
    },
  ];
  f.saved = {
    request: sampleBuddyRequest,
    status: 'completed',
    results: { report: { count: 12 } },
    pending: {},
    completed: ['report'],
    logs: [],
    revision: 1,
    resultRevision: 1,
    position: 0,
    updatedAt: 1_700_000_000_000,
  };
  f.getReport.mockResolvedValue(f.saved);
});

afterEach(() => {
  useViewState.setState({ openedUin: restoreAccount });
  useDialog.setState({ confirm: restoreConfirm });
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

function findButton(container: ParentNode, text: string): HTMLButtonElement {
  const button = [...container.querySelectorAll<HTMLButtonElement>('button')].find((node) =>
    node.textContent?.includes(text),
  );
  if (!button) throw new Error(`Button not found: ${text}`);
  return button;
}

it('顶部 SegmentedControl 切换「新建分析 / 已保存报告」，点报告页内全宽直读且无套娃 Modal', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const onActiveReportChange = vi.fn();
  try {
    await act(async () =>
      root.render(createElement(AnalysisWorkspacePage, { onActiveReportChange })),
    );

    const tabs = host.querySelector('[role="radiogroup"][aria-label="数据分析视图"]')!;
    expect([...tabs.querySelectorAll('[role="radio"]')].map((node) => node.textContent)).toEqual([
      '新建分析',
      '已保存报告',
    ]);
    expect(tabs.querySelector('[aria-checked="true"]')?.textContent).toBe('新建分析');

    // 切换到「已保存报告」
    await act(async () => findButton(tabs, '已保存报告').click());
    expect(tabs.querySelector('[aria-checked="true"]')?.textContent).toBe('已保存报告');
    expect(host.textContent).toContain('林同学');

    // 点击已保存报告：页内直读，不弹出 Modal
    await act(async () =>
      host.querySelector<HTMLButtonElement>('[aria-label="查看报告 林同学"]')!.click(),
    );
    expect(document.querySelector('[aria-modal="true"]')).toBeNull();
    expect(host.querySelector('.weq-analysis-workspace.is-reading')).not.toBeNull();
    expect(host.textContent).toContain('好友报告正文：林同学');
    expect(onActiveReportChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 'report-buddy-1', kind: 'buddy' }),
    );

    // 点击顶部左侧「返回报告列表」回到已保存报告列表
    await act(async () => findButton(host, '返回报告列表').click());
    expect(host.querySelector('.weq-analysis-workspace.is-reading')).toBeNull();
    expect(
      host.querySelector('[role="radiogroup"][aria-label="数据分析视图"] [aria-checked="true"]')
        ?.textContent,
    ).toBe('已保存报告');
    expect(onActiveReportChange).toHaveBeenLastCalledWith(null);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it('新建分析生成后直接在页内打开报告，前台运行中点击返回报告列表会确认并暂停', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const confirm = vi.fn(async () => true);
  useDialog.setState({ confirm });

  f.saved = {
    request: {
      id: 'running-group',
      kind: 'group',
      groupCode: '777',
      name: '合成群 A',
      period: '全部本地历史',
      scope: { expectedAccountUin: '10001', expectedAccountConfigId: 'fixture' },
    },
    status: 'running',
    taskHidden: true,
    results: {},
    pending: {},
    completed: [],
    logs: [{ ts: 1, text: '正在计算发言排行' }],
    revision: 1,
    resultRevision: 0,
    position: 0,
    updatedAt: 1,
  };

  try {
    await act(async () => root.render(createElement(AnalysisWorkspacePage, {})));
    await act(async () =>
      host.querySelector<HTMLButtonElement>('[data-analysis-choice="777"]')!.click(),
    );
    await act(async () => findButton(host, '生成报告').click());

    expect(document.querySelector('[aria-modal="true"]')).toBeNull();
    expect(host.querySelector('.weq-analysis-workspace.is-reading')).not.toBeNull();
    expect(host.textContent).toContain('合成群 A（群聊分析）');
    expect(f.create).toHaveBeenCalledOnce();

    await act(async () => findButton(host, '返回报告列表').click());
    expect(confirm).toHaveBeenCalledOnce();
    expect(f.pauseForeground).toHaveBeenCalledOnce();
    expect(host.querySelector('.weq-analysis-workspace.is-reading')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it('支持外部传入 activeReport、returnLabel、onReturn 以及年度报告兼容渲染，切号隐藏旧报告', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const onReturn = vi.fn();
  const onActiveReportChange = vi.fn();
  const annualRequest: AnalysisReportRequest = {
    id: 'annual-2026',
    kind: 'annual',
    year: 2026,
    period: '2026',
    scope: { expectedAccountUin: '10001', expectedAccountConfigId: 'fixture' },
  };
  try {
    await act(async () =>
      root.render(
        createElement(AnalysisWorkspacePage, {
          activeReport: annualRequest,
          onActiveReportChange,
          returnLabel: '返回原会话',
          onReturn,
        }),
      ),
    );
    expect(host.textContent).toContain('年度报告正文：2026');
    expect(host.textContent).toContain('返回报告列表');
    await act(async () => findButton(host, '返回原会话').click());
    expect(onReturn).toHaveBeenCalledOnce();
    expect(onActiveReportChange).toHaveBeenCalledWith(null);

    // 切到其他账号时不展示旧账号报告
    await act(async () => {
      useViewState.setState({ openedUin: '10002' });
    });
    expect(host.querySelector('.weq-analysis-workspace.is-reading')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it('轻量 fixedTarget 分析配置弹窗仅传 onOpenReport 时生成完成后触发 onOpenReport 跳入独立页', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const onOpenReport = vi.fn();
  try {
    await act(async () =>
      root.render(
        createElement(AnalysisTool, {
          initialTarget: { kind: 'group', groupCode: '777' },
          fixedTarget: true,
          messageIds: ['10', '11'],
          onOpenReport,
        }),
      ),
    );
    await act(async () => findButton(host, '生成报告').click());
    expect(onOpenReport).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'group',
        groupCode: '777',
        scope: expect.objectContaining({ messageIds: ['10', '11'] }),
      }),
    );
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
