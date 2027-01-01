import {
  Component,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ErrorInfo,
  type ReactNode,
} from 'react';
import {
  ArrowLeft,
  ChevronRight,
  ContactRound,
  CornerUpLeft,
  FileText,
  RefreshCw,
  UserRound,
  UsersRound,
} from 'lucide-react';
import { AnimatedDetails } from '../../components/AnimatedDetails';
import { AnnualReportView, RelationGraphView } from '../../components/lazyWorkspaces';
import { LoadingIndicator } from '../../components/LoadingIndicator';
import { NumericText } from '../../components/NumericText';
import { PageShell } from '../../components/PageShell';
import { SegmentedControl } from '../../components/SegmentedControl';
import { FEATURE_ICONS } from '../../lib/featureIcons.shared';
import { useViewState } from '../../state/view';
import { FeatureExperiencesHost } from '../FeatureExperiencesHost';
import { AnalysisReportsTool } from './AnalysisReportsTool';
import { AnalysisTool } from './AnalysisTool';
import { SavedAnalysisBody } from './SavedAnalysisBody';
import { analysisTitle, type AnalysisReportRequest } from './model';
import {
  ANALYSIS_SUBSECTIONS,
  ANALYSIS_WORKSPACE_TABS,
  analysisReportSubtitle,
  isAnalysisReportForAccount,
  type AnalysisSubSection,
  type AnalysisWorkspacePageProps,
  type AnalysisWorkspaceSection,
  type AnalysisWorkspaceTab,
} from './AnalysisWorkspacePage.shared';
import '../../styles/analysis-tool.css';
import './analysis-workspace.css';

const REPORT_ICONS = {
  annual: FEATURE_ICONS.annual,
  buddy: UserRound,
  group: UsersRound,
  member: ContactRound,
} as const;

const SUBSECTION_ICONS = {
  targeted: FEATURE_ICONS.analysis,
  annual: FEATURE_ICONS.annual,
  'group-intersection': FEATURE_ICONS.groupIntersection,
  'star-orbit': FEATURE_ICONS.starOrbit,
  'meme-museum': FEATURE_ICONS.memeMuseum,
} as const;

function preloadSubsection(section: AnalysisSubSection): void {
  if (section === 'annual') void AnnualReportView.preload().catch(() => {});
  else if (section === 'group-intersection') void RelationGraphView.preload().catch(() => {});
}

class InsightStageErrorBoundary extends Component<
  {
    section: AnalysisSubSection;
    onBackHub: () => void;
    children: ReactNode;
  },
  { error: Error | null }
> {
  override state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo) {
    // 子模块异常隔离在舞台内，不影响总览与其他子模块。
  }

  override componentDidUpdate(prevProps: { section: AnalysisSubSection }) {
    if (prevProps.section !== this.props.section && this.state.error) {
      this.setState({ error: null });
    }
  }

  override render() {
    if (!this.state.error) return this.props.children;
    const meta = ANALYSIS_SUBSECTIONS.find((item) => item.id === this.props.section);
    const label = meta?.label ?? '分析模块';
    return (
      <section className="weq-insights-stage-fallback" role="alert" aria-label={`${label}加载失败`}>
        <div className="weq-insights-stage-fallback-card">
          <h2>{label}暂时无法展示</h2>
          <p>页面加载或渲染遇到异常，可重试或返回分析与洞察总览。</p>
          {this.state.error.message ? (
            <AnimatedDetails className="weq-insights-error-detail">
              <summary className="weq-disclosure-summary">
                <ChevronRight className="weq-disclosure-chevron" size={14} aria-hidden />
                技术详情
              </summary>
              <pre>{this.state.error.message}</pre>
            </AnimatedDetails>
          ) : null}
          <div className="weq-insights-stage-fallback-actions">
            <button
              type="button"
              className="weq-set-btn weq-set-btn-primary"
              onClick={() => this.setState({ error: null })}
            >
              <RefreshCw size={15} aria-hidden />
              重试加载
            </button>
            <button type="button" className="weq-set-btn" onClick={this.props.onBackHub}>
              <ArrowLeft size={15} aria-hidden />
              返回总览
            </button>
          </div>
        </div>
      </section>
    );
  }
}

function StageLoading({ label }: { label: string }) {
  return (
    <div className="weq-insights-stage-loading" role="status" aria-live="polite">
      <LoadingIndicator>正在载入{label}…</LoadingIndicator>
    </div>
  );
}

export function AnalysisWorkspacePage({
  initialSection,
  section,
  onSectionChange,
  initialTab,
  tab,
  onTabChange,
  requestRevision,
  activeReport,
  onActiveReportChange,
  initialTarget,
  fixedTarget = false,
  messageIds,
  returnLabel = '返回原会话',
  onReturn,
  onOpenGraphMember,
  onLocateMessage,
  onOpenGapPreview,
  onOpenConversation,
  onNavigateView,
}: AnalysisWorkspacePageProps) {
  const account = useViewState((state) => state.openedUin);
  const titleId = useId();
  const isReportControlled = activeReport !== undefined && onActiveReportChange !== undefined;
  const resolvedDefaultSection: AnalysisWorkspaceSection =
    initialSection ??
    (activeReport || initialTarget || messageIds?.length || initialTab !== undefined
      ? 'targeted'
      : 'hub');
  const resolvedDefaultTab: AnalysisWorkspaceTab = initialTab ?? 'create';

  const [localSection, setLocalSection] =
    useState<AnalysisWorkspaceSection>(resolvedDefaultSection);
  const [localTab, setLocalTab] = useState<AnalysisWorkspaceTab>(resolvedDefaultTab);
  const [localReport, setLocalReport] = useState<AnalysisReportRequest | null>(
    activeReport ?? null,
  );
  const closeRequest = useRef<(() => void) | null>(null);
  const pendingExit = useRef<'list' | 'return'>('list');
  const previousAccount = useRef(account);
  const appliedRevisionRef = useRef<number | undefined>(requestRevision);

  const currentSection: AnalysisWorkspaceSection = section ?? localSection;
  const currentTab: AnalysisWorkspaceTab = tab ?? localTab;
  const rawReport = isReportControlled ? (activeReport ?? null) : localReport;
  const displayedReport = isAnalysisReportForAccount(rawReport, account) ? rawReport : null;

  useEffect(() => {
    if (isReportControlled) return;
    if (activeReport !== undefined) setLocalReport(activeReport);
  }, [activeReport, isReportControlled, requestRevision]);

  useEffect(() => {
    if (requestRevision === undefined || appliedRevisionRef.current === requestRevision) return;
    appliedRevisionRef.current = requestRevision;
    if (section === undefined) {
      setLocalSection(
        initialSection ??
          (activeReport || initialTarget || messageIds?.length || initialTab !== undefined
            ? 'targeted'
            : 'hub'),
      );
    }
    if (tab === undefined) setLocalTab(initialTab ?? 'create');
    if (!isReportControlled && activeReport === undefined) {
      setLocalReport(null);
    }
  }, [
    activeReport,
    initialSection,
    initialTab,
    initialTarget,
    isReportControlled,
    messageIds,
    requestRevision,
    section,
    tab,
  ]);

  useEffect(() => {
    if (previousAccount.current === account) return;
    previousAccount.current = account;
    if (!isReportControlled) setLocalReport(null);
  }, [account, isReportControlled]);

  const selectSection = useCallback(
    (next: AnalysisWorkspaceSection) => {
      if (section === undefined) setLocalSection(next);
      onSectionChange?.(next);
    },
    [section, onSectionChange],
  );

  const selectTab = useCallback(
    (next: AnalysisWorkspaceTab) => {
      if (tab === undefined) setLocalTab(next);
      onTabChange?.(next);
    },
    [tab, onTabChange],
  );

  const openReport = useCallback(
    (report: AnalysisReportRequest) => {
      selectSection('targeted');
      if (!isReportControlled) setLocalReport(report);
      onActiveReportChange?.(report);
    },
    [isReportControlled, onActiveReportChange, selectSection],
  );

  const exitToReportList = useCallback(() => {
    if (!isReportControlled) setLocalReport(null);
    onActiveReportChange?.(null);
    selectSection('targeted');
    selectTab('reports');
  }, [isReportControlled, onActiveReportChange, selectSection, selectTab]);

  const handleBodyClose = useCallback(() => {
    const mode = pendingExit.current;
    pendingExit.current = 'list';
    if (mode === 'return' && onReturn) {
      if (!isReportControlled) setLocalReport(null);
      onActiveReportChange?.(null);
      onReturn();
      return;
    }
    exitToReportList();
  }, [exitToReportList, isReportControlled, onActiveReportChange, onReturn]);

  const requestReturnToList = useCallback(() => {
    pendingExit.current = 'list';
    if (closeRequest.current) closeRequest.current();
    else exitToReportList();
  }, [exitToReportList]);

  const requestReturnToSource = useCallback(() => {
    if (!onReturn) return;
    pendingExit.current = 'return';
    if (closeRequest.current) closeRequest.current();
    else {
      if (!isReportControlled) setLocalReport(null);
      onActiveReportChange?.(null);
      onReturn();
    }
  }, [isReportControlled, onActiveReportChange, onReturn]);

  const reportSections = useMemo(
    () => ANALYSIS_SUBSECTIONS.filter((item) => item.category === 'report'),
    [],
  );
  const exploreSections = useMemo(
    () => ANALYSIS_SUBSECTIONS.filter((item) => item.category === 'explore'),
    [],
  );

  const AnalysisIcon = FEATURE_ICONS.analysis;

  // 1. 已打开具体报告：全宽页内直读，不嵌套 Modal
  if (displayedReport) {
    const ReportIcon = REPORT_ICONS[displayedReport.kind] ?? AnalysisIcon;
    const subtitle = analysisReportSubtitle(displayedReport);
    return (
      <section
        className="weq-analysis-workspace is-reading"
        aria-labelledby={titleId}
        data-analysis-surface="report"
      >
        <PageShell
          titleId={titleId}
          title={analysisTitle(displayedReport)}
          icon={<ReportIcon size={16} aria-hidden />}
          meta={subtitle ? <NumericText>{subtitle}</NumericText> : undefined}
          leading={
            <button
              type="button"
              className="weq-analysis-workspace-back"
              onClick={requestReturnToList}
            >
              <ArrowLeft size={15} aria-hidden />
              <span>返回报告列表</span>
            </button>
          }
          actions={
            onReturn ? (
              <button
                type="button"
                className="weq-analysis-workspace-return"
                onClick={requestReturnToSource}
              >
                <CornerUpLeft size={14} aria-hidden />
                <span>{returnLabel}</span>
              </button>
            ) : undefined
          }
        >
          <div className="weq-analysis-result weq-analysis-workspace-result">
            <div className="weq-analysis-result-body">
              {displayedReport.kind === 'annual' ? (
                <Suspense fallback={<StageLoading label="年度报告" />}>
                  <AnnualReportView
                    configuredYear={displayedReport.year}
                    scope={displayedReport.scope}
                    instanceKey={displayedReport.id}
                  />
                </Suspense>
              ) : (
                <SavedAnalysisBody
                  key={displayedReport.id}
                  request={displayedReport}
                  onClose={handleBodyClose}
                  closeRequest={closeRequest}
                />
              )}
            </div>
          </div>
        </PageShell>
      </section>
    );
  }

  // 2. 全宽总览门面（Hub）：零预扫描、按需进入各子模块
  if (currentSection === 'hub') {
    const renderCard = (item: (typeof ANALYSIS_SUBSECTIONS)[number]) => {
      const Icon = SUBSECTION_ICONS[item.id];
      return (
        <div
          key={item.id}
          className={`weq-insights-card is-${item.id}`}
          data-insight-card={item.id}
        >
          <button
            type="button"
            className="weq-insights-card-main"
            onPointerEnter={() => preloadSubsection(item.id)}
            onFocus={() => preloadSubsection(item.id)}
            onClick={() => {
              if (item.id === 'targeted') selectTab('create');
              selectSection(item.id);
            }}
          >
            <div className="weq-insights-card-top">
              <span className="weq-insights-card-icon" aria-hidden>
                <Icon size={20} strokeWidth={1.75} />
              </span>
              <span className="weq-insights-card-tagline">{item.tagline}</span>
              <ChevronRight size={16} className="weq-insights-card-arrow" aria-hidden />
            </div>
            <h3 className="weq-insights-card-title">{item.label}</h3>
            <p className="weq-insights-card-desc">{item.description}</p>
          </button>
          {item.id === 'targeted' ? (
            <div className="weq-insights-card-foot">
              <button
                type="button"
                className="weq-insights-card-sublink"
                onClick={() => {
                  selectTab('reports');
                  selectSection('targeted');
                }}
              >
                <FileText size={13} aria-hidden />
                <span>查看已保存报告</span>
              </button>
            </div>
          ) : null}
        </div>
      );
    };

    return (
      <section
        className="weq-analysis-workspace is-hub"
        aria-labelledby={titleId}
        data-analysis-surface="hub"
      >
        <PageShell
          titleId={titleId}
          title="分析与洞察"
          icon={<AnalysisIcon size={16} aria-hidden />}
          leading={
            onReturn ? (
              <button type="button" className="weq-analysis-workspace-back" onClick={onReturn}>
                <ArrowLeft size={15} aria-hidden />
                <span>{returnLabel}</span>
              </button>
            ) : undefined
          }
          actions={
            <button
              type="button"
              className="weq-analysis-workspace-return"
              onClick={() => {
                selectTab('reports');
                selectSection('targeted');
              }}
            >
              <FileText size={14} aria-hidden />
              <span>已保存报告</span>
            </button>
          }
        >
          <div className="weq-insights-hub">
            <div className="weq-insights-hub-inner">
              <section className="weq-insights-group" aria-label="聊天报告">
                <header className="weq-insights-group-head">
                  <h2>聊天报告</h2>
                  <p>按好友、群聊或整年生成可保存、可导出的统计回顾。</p>
                </header>
                <div className="weq-insights-grid is-two">{reportSections.map(renderCard)}</div>
              </section>

              <section className="weq-insights-group" aria-label="关系与梗图洞察">
                <header className="weq-insights-group-head">
                  <h2>关系与梗图洞察</h2>
                  <p>从群员重合、互动轨变到高频表情包，发现聊天里的隐藏脉络。</p>
                </header>
                <div className="weq-insights-grid is-three">{exploreSections.map(renderCard)}</div>
              </section>
            </div>
          </div>
        </PageShell>
      </section>
    );
  }

  // 3. 定向分析（原传统分析：新建分析 / 已保存报告）
  if (currentSection === 'targeted') {
    return (
      <section
        className="weq-analysis-workspace"
        aria-labelledby={titleId}
        data-analysis-surface={currentTab}
        data-analysis-section="targeted"
      >
        <PageShell
          titleId={titleId}
          title="定向分析"
          icon={<AnalysisIcon size={16} aria-hidden />}
          leading={
            <div className="weq-analysis-leading-group">
              {onReturn ? (
                <button type="button" className="weq-analysis-workspace-back" onClick={onReturn}>
                  <ArrowLeft size={15} aria-hidden />
                  <span>{returnLabel}</span>
                </button>
              ) : null}
              <button
                type="button"
                className="weq-analysis-workspace-back"
                onClick={() => selectSection('hub')}
              >
                {onReturn ? null : <ArrowLeft size={15} aria-hidden />}
                <span>分析与洞察</span>
              </button>
            </div>
          }
          actions={
            <SegmentedControl
              label="数据分析视图"
              options={ANALYSIS_WORKSPACE_TABS}
              value={currentTab}
              onChange={selectTab}
            />
          }
        >
          <div className="weq-analysis-workspace-body">
            {currentTab === 'reports' ? (
              <AnalysisReportsTool
                onOpenReport={openReport}
                onStartAnalysis={() => selectTab('create')}
              />
            ) : (
              <AnalysisTool
                key={JSON.stringify([account, requestRevision ?? 0, initialTarget, fixedTarget])}
                initialTarget={initialTarget}
                fixedTarget={fixedTarget}
                messageIds={messageIds}
                activeTab="create"
                onGenerate={openReport}
                onOpenReport={openReport}
              />
            )}
          </div>
        </PageShell>
      </section>
    );
  }

  // 4. 全宽沉浸式子模块（年度报告 / 群交集 / 社交星轨 / 表情包博物馆）
  const activeMeta = ANALYSIS_SUBSECTIONS.find((item) => item.id === currentSection);
  const activeLabel = activeMeta?.label ?? '分析与洞察';
  const ActiveIcon = SUBSECTION_ICONS[currentSection];

  return (
    <section
      className={`weq-analysis-workspace is-subview is-${currentSection}`}
      aria-labelledby={titleId}
      data-analysis-surface={currentSection}
      data-analysis-section={currentSection}
    >
      <PageShell
        titleId={titleId}
        title={activeLabel}
        icon={<ActiveIcon size={16} aria-hidden />}
        leading={
          <div className="weq-analysis-leading-group">
            <button
              type="button"
              className="weq-analysis-workspace-back"
              onClick={() => selectSection('hub')}
            >
              <ArrowLeft size={15} aria-hidden />
              <span>分析与洞察</span>
            </button>
            {onReturn ? (
              <button type="button" className="weq-analysis-workspace-return" onClick={onReturn}>
                <CornerUpLeft size={14} aria-hidden />
                <span>{returnLabel}</span>
              </button>
            ) : null}
          </div>
        }
        actions={
          <nav className="weq-insights-subbar-nav" aria-label="切换分析与洞察模块">
            {ANALYSIS_SUBSECTIONS.map((item) => {
              const Icon = SUBSECTION_ICONS[item.id];
              const active = item.id === currentSection;
              return (
                <button
                  key={item.id}
                  type="button"
                  className={`weq-insights-pill${active ? ' is-active' : ''}`}
                  aria-current={active ? 'page' : undefined}
                  onPointerEnter={() => preloadSubsection(item.id)}
                  onClick={() => selectSection(item.id)}
                >
                  <Icon size={14} aria-hidden />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </nav>
        }
      >
        <div className="weq-insights-stage">
          {currentSection === 'annual' ? (
            <InsightStageErrorBoundary
              section={currentSection}
              onBackHub={() => selectSection('hub')}
            >
              <Suspense fallback={<StageLoading label="年度报告" />}>
                <AnnualReportView key={account ?? ''} />
              </Suspense>
            </InsightStageErrorBoundary>
          ) : currentSection === 'group-intersection' ? (
            <InsightStageErrorBoundary
              section={currentSection}
              onBackHub={() => selectSection('hub')}
            >
              <Suspense fallback={<StageLoading label="群交集" />}>
                <RelationGraphView
                  key={account ?? ''}
                  onOpenMember={onOpenGraphMember}
                  onOpenStarOrbit={() => selectSection('star-orbit')}
                />
              </Suspense>
            </InsightStageErrorBoundary>
          ) : (
            <FeatureExperiencesHost
              key={`${account ?? ''}:${currentSection}`}
              view={currentSection}
              onLocateMessage={onLocateMessage}
              onOpenGapPreview={onOpenGapPreview}
              onOpenConversation={onOpenConversation}
              onNavigateView={onNavigateView}
              onBack={() => selectSection('hub')}
              backLabel="返回总览"
            />
          )}
        </div>
      </PageShell>
    </section>
  );
}
