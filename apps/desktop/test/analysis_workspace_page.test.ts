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
vi.mock('../src/renderer/src/components/relationGraph/RelationGraphView', () => ({
  RelationGraphView: ({ onOpenStarOrbit }: { onOpenStarOrbit?: () => void }) =>
    createElement(
      'div',
      { className: 'weq-relgraph-fixture' },
      '群交集图谱正文',
      createElement('button', { type: 'button', onClick: onOpenStarOrbit }, '前往社交星轨'),
    ),
}));
vi.mock('../src/renderer/src/views/star-orbit/StarOrbitView', () => ({
  StarOrbitView: () =>
    createElement('div', { className: 'weq-star-orbit-fixture' }, '社交星轨正文'),
}));
vi.mock('../src/renderer/src/views/meme-museum/MemeMuseumView', () => ({
  MemeMuseumView: () =>
    createElement('div', { className: 'weq-meme-museum-fixture' }, '表情包博物馆正文'),
}));
vi.mock('../src/renderer/src/views/annual-report/AnnualReportView', () => ({
  AnnualReportView: ({ configuredYear }: { configuredYear?: number }) =>
    createElement(
      'div',
      { className: 'weq-annual-fixture' },
      `年度报告正文：${configuredYear ?? '默认'}`,
    ),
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

it('默认落地全宽「分析与洞察」总览门面，按需切入五大子模块并支持快捷切换与返回', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const onSectionChange = vi.fn();
  try {
    await act(async () => root.render(createElement(AnalysisWorkspacePage, { onSectionChange })));

    expect(host.querySelector('[data-analysis-surface="hub"]')).not.toBeNull();
    expect(host.textContent).toContain('分析与洞察');
    for (const id of [
      'targeted',
      'annual',
      'group-intersection',
      'star-orbit',
      'meme-museum',
    ] as const) {
      expect(host.querySelector(`[data-insight-card="${id}"]`), id).not.toBeNull();
    }
    // 总览态不提前挂载重子模块
    expect(host.querySelector('.weq-relgraph-fixture')).toBeNull();
    expect(host.querySelector('.weq-annual-fixture')).toBeNull();

    // 进入群交集，并从群交集内按钮直接切到社交星轨
    await act(async () => {
      host
        .querySelector<HTMLButtonElement>('[data-insight-card="group-intersection"] button')!
        .click();
      await vi.dynamicImportSettled();
    });
    await vi.waitFor(() => {
      expect(host.querySelector('.weq-relgraph-fixture')).not.toBeNull();
    });
    expect(onSectionChange).toHaveBeenLastCalledWith('group-intersection');

    await act(async () => {
      findButton(host, '前往社交星轨').click();
      await vi.dynamicImportSettled();
    });
    await vi.waitFor(() => {
      expect(host.querySelector('.weq-star-orbit-fixture')).not.toBeNull();
    });
    expect(onSectionChange).toHaveBeenLastCalledWith('star-orbit');

    // 通过顶部快捷切换切到表情包博物馆与年度报告
    const switcher = host.querySelector('[aria-label="切换分析与洞察模块"]')!;
    await act(async () => {
      findButton(switcher, '表情包博物馆').click();
      await vi.dynamicImportSettled();
    });
    await vi.waitFor(() => {
      expect(host.querySelector('.weq-meme-museum-fixture')).not.toBeNull();
    });

    await act(async () => {
      findButton(switcher, '年度报告').click();
      await vi.dynamicImportSettled();
    });
    await vi.waitFor(() => {
      expect(host.querySelector('.weq-annual-fixture')).not.toBeNull();
    });

    // 返回总览
    await act(async () => findButton(host, '分析与洞察').click());
    expect(host.querySelector('[data-analysis-surface="hub"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it('父组件受控回写 initialSection / activeReport 时，从总览点「已保存报告」与退出报告不会被打回「新建分析」', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  let currentSection:
    | 'hub'
    | 'targeted'
    | 'annual'
    | 'group-intersection'
    | 'star-orbit'
    | 'meme-museum' = 'hub';
  let currentReport: AnalysisReportRequest | null = null;
  const renderWrapped = () =>
    root.render(
      createElement(AnalysisWorkspacePage, {
        initialSection: currentSection,
        onSectionChange: (next) => {
          currentSection = next;
          renderWrapped();
        },
        initialTab: 'create',
        requestRevision: 1,
        activeReport: currentReport,
        onActiveReportChange: (next) => {
          currentReport = next;
          renderWrapped();
        },
      }),
    );
  try {
    await act(async () => renderWrapped());
    expect(host.querySelector('[data-analysis-surface="hub"]')).not.toBeNull();

    // 从总览点击「查看已保存报告」，父级回写 initialSection='targeted' 时仍保持在「已保存报告」页签
    await act(async () => findButton(host, '查看已保存报告').click());
    expect(
      host.querySelector('[role="radiogroup"][aria-label="数据分析视图"] [aria-checked="true"]')
        ?.textContent,
    ).toBe('已保存报告');

    // 打开报告后再点「返回报告列表」，父级回写 activeReport=null 时仍停留在「已保存报告」页签
    await act(async () =>
      host.querySelector<HTMLButtonElement>('[aria-label="查看报告 林同学"]')!.click(),
    );
    expect(host.querySelector('.weq-analysis-workspace.is-reading')).not.toBeNull();
    await act(async () => findButton(host, '返回报告列表').click());
    expect(host.querySelector('.weq-analysis-workspace.is-reading')).toBeNull();
    expect(
      host.querySelector('[role="radiogroup"][aria-label="数据分析视图"] [aria-checked="true"]')
        ?.textContent,
    ).toBe('已保存报告');
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it('顶部 SegmentedControl 切换「新建分析 / 已保存报告」，点报告页内全宽直读且无套娃 Modal', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const onActiveReportChange = vi.fn();
  try {
    await act(async () =>
      root.render(
        createElement(AnalysisWorkspacePage, {
          initialSection: 'targeted',
          onActiveReportChange,
        }),
      ),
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
    await act(async () =>
      root.render(createElement(AnalysisWorkspacePage, { initialSection: 'targeted' })),
    );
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
