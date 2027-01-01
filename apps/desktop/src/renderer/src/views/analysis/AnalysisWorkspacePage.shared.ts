import type { AnalysisReportRequest, AnalysisTarget } from './model';

export type AnalysisWorkspaceTab = 'create' | 'reports';

export const ANALYSIS_WORKSPACE_TABS: readonly {
  value: AnalysisWorkspaceTab;
  label: string;
}[] = [
  { value: 'create', label: '新建分析' },
  { value: 'reports', label: '已保存报告' },
] as const;

export interface AnalysisWorkspacePageProps {
  /** 外部指定的初始页签（非受控时生效，默认 'create'）。 */
  initialTab?: AnalysisWorkspaceTab;
  /** 外部受控页签；传入时以它为准，配合 onTabChange 联动。 */
  tab?: AnalysisWorkspaceTab;
  /** 页签切换回调。 */
  onTabChange?: (tab: AnalysisWorkspaceTab) => void;
  /** 外部导航请求版本号：递增时重新应用 initialTab / activeReport。 */
  requestRevision?: number;
  /** 外部传入的待查看报告（例如从聊天轻弹窗生成后跳入，或从任务中心直达）。 */
  activeReport?: AnalysisReportRequest | null;
  /** 当前展示报告变化时通知外层（新建、点击列表或返回列表清空为 null）。 */
  onActiveReportChange?: (report: AnalysisReportRequest | null) => void;
  /** 预选的分析对象（从会话/名片跳入新建分析时使用）。 */
  initialTarget?: AnalysisTarget;
  /** 是否锁定预选对象（独立页默认 false，允许自由切换对象）。 */
  fixedTarget?: boolean;
  /** 多选消息分析时的消息 ID 列表。 */
  messageIds?: string[];
  /** 带来源进入时顶部返回按钮文案（默认「返回原会话」）。 */
  returnLabel?: string;
  /** 带来源进入时点击返回的回调；未传时不显示返回来源按钮。 */
  onReturn?: () => void;
}

export function isAnalysisReportForAccount(
  report: AnalysisReportRequest | null | undefined,
  openedUin: string | null,
): report is AnalysisReportRequest {
  return Boolean(report && openedUin && report.scope.expectedAccountUin === openedUin);
}

export function analysisReportSubtitle(request: AnalysisReportRequest): string | null {
  if (request.kind === 'annual') return `${request.period} 年度报告`;
  if (request.kind === 'member') return `${request.groupName}（${request.groupCode}）`;
  return null;
}
