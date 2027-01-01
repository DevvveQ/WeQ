import type { ComponentProps } from 'react';
import type { RelationGraphView } from '../../components/relationGraph/RelationGraphView';
import type { FeatureExperienceViewProps } from '../FeatureExperiencesHost.shared';
import type { AnalysisReportRequest, AnalysisTarget } from './model';

export type AnalysisWorkspaceTab = 'create' | 'reports';

export type AnalysisWorkspaceSection =
  | 'hub'
  | 'targeted'
  | 'annual'
  | 'group-intersection'
  | 'star-orbit'
  | 'meme-museum';

export type AnalysisSubSection = Exclude<AnalysisWorkspaceSection, 'hub'>;

export const ANALYSIS_WORKSPACE_TABS: readonly {
  value: AnalysisWorkspaceTab;
  label: string;
}[] = [
  { value: 'create', label: '新建分析' },
  { value: 'reports', label: '已保存报告' },
] as const;

export const ANALYSIS_SUBSECTIONS: readonly {
  id: AnalysisSubSection;
  label: string;
  tagline: string;
  description: string;
  category: 'report' | 'explore';
}[] = [
  {
    id: 'targeted',
    label: '定向分析',
    tagline: '单对象深度统计',
    description: '按好友、群聊或群成员定制时间范围生成统计报告，并随时查阅已保存报告。',
    category: 'report',
  },
  {
    id: 'annual',
    label: '年度报告',
    tagline: '全年与历史回顾',
    description: '按年份或历史以来展开沉浸式总结卡片，串联这一年的发言与陪伴。',
    category: 'report',
  },
  {
    id: 'group-intersection',
    label: '群交集',
    tagline: '圈层重合图谱',
    description: '只读群成员名单，通过力图、和弦图与重叠矩阵透视跨群关系网络。',
    category: 'explore',
  },
  {
    id: 'star-orbit',
    label: '社交星轨',
    tagline: '按月互动延时',
    description: '沿时间轴回放好友与群聊的亲疏轨变，支持导出快照、独立网页与视频。',
    category: 'explore',
  },
  {
    id: 'meme-museum',
    label: '表情包博物馆',
    tagline: '梗图起源考古',
    description: '增量收录表情与高频复用梗图，追踪首发起源、跨群扩散链并打包导出。',
    category: 'explore',
  },
] as const;

export interface AnalysisWorkspacePageProps {
  /** 外部指定的初始子模块（默认 'hub'，展示全宽总览门面）。 */
  initialSection?: AnalysisWorkspaceSection;
  /** 外部受控子模块；传入时以它为准，配合 onSectionChange 联动。 */
  section?: AnalysisWorkspaceSection;
  /** 子模块切换回调。 */
  onSectionChange?: (section: AnalysisWorkspaceSection) => void;
  /** 外部指定的初始定向分析页签（非受控时生效，默认 'create'）。 */
  initialTab?: AnalysisWorkspaceTab;
  /** 外部受控页签；传入时以它为准，配合 onTabChange 联动。 */
  tab?: AnalysisWorkspaceTab;
  /** 页签切换回调。 */
  onTabChange?: (tab: AnalysisWorkspaceTab) => void;
  /** 外部导航请求版本号：递增时重新应用 initialSection / initialTab / activeReport。 */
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
  /** 群交集内点击成员/群节点查看资料。 */
  onOpenGraphMember?: NonNullable<ComponentProps<typeof RelationGraphView>>['onOpenMember'];
  /** 社交星轨 / 表情包博物馆内定位原消息。 */
  onLocateMessage?: FeatureExperienceViewProps['onLocateMessage'];
  /** 社交星轨 / 表情包博物馆内打开只读聊天前后文预览。 */
  onOpenGapPreview?: FeatureExperienceViewProps['onOpenGapPreview'];
  /** 社交星轨 / 表情包博物馆内直接打开会话。 */
  onOpenConversation?: FeatureExperienceViewProps['onOpenConversation'];
  /** 切换其他主视图的回调。 */
  onNavigateView?: FeatureExperienceViewProps['onNavigateView'];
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
