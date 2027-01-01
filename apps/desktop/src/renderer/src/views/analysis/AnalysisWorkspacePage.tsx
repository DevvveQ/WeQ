import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { ArrowLeft, ContactRound, CornerUpLeft, UserRound, UsersRound } from 'lucide-react';
import { NumericText } from '../../components/NumericText';
import { PageShell } from '../../components/PageShell';
import { SegmentedControl } from '../../components/SegmentedControl';
import { FEATURE_ICONS } from '../../lib/featureIcons.shared';
import { useViewState } from '../../state/view';
import { AnnualReportView } from '../annual-report/AnnualReportView';
import { AnalysisReportsTool } from './AnalysisReportsTool';
import { AnalysisTool } from './AnalysisTool';
import { SavedAnalysisBody } from './SavedAnalysisBody';
import { analysisTitle, type AnalysisReportRequest } from './model';
import {
  ANALYSIS_WORKSPACE_TABS,
  analysisReportSubtitle,
  isAnalysisReportForAccount,
  type AnalysisWorkspacePageProps,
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

export function AnalysisWorkspacePage({
  initialTab = 'create',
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
}: AnalysisWorkspacePageProps) {
  const account = useViewState((state) => state.openedUin);
  const titleId = useId();
  const isReportControlled = activeReport !== undefined && onActiveReportChange !== undefined;
  const [localTab, setLocalTab] = useState<AnalysisWorkspaceTab>(initialTab);
  const [localReport, setLocalReport] = useState<AnalysisReportRequest | null>(
    activeReport ?? null,
  );
  const closeRequest = useRef<(() => void) | null>(null);
  const pendingExit = useRef<'list' | 'return'>('list');
  const previousAccount = useRef(account);

  const currentTab: AnalysisWorkspaceTab = tab ?? localTab;
  const rawReport = isReportControlled ? (activeReport ?? null) : localReport;
  const displayedReport = isAnalysisReportForAccount(rawReport, account) ? rawReport : null;

  useEffect(() => {
    if (isReportControlled) return;
    if (activeReport !== undefined) setLocalReport(activeReport);
  }, [activeReport, isReportControlled, requestRevision]);

  useEffect(() => {
    if (requestRevision === undefined) return;
    setLocalTab(initialTab);
    if (!isReportControlled && activeReport === undefined) {
      setLocalReport(null);
    }
  }, [activeReport, initialTab, isReportControlled, requestRevision]);

  useEffect(() => {
    if (previousAccount.current === account) return;
    previousAccount.current = account;
    if (!isReportControlled) setLocalReport(null);
  }, [account, isReportControlled]);

  const selectTab = useCallback(
    (next: AnalysisWorkspaceTab) => {
      if (tab === undefined) setLocalTab(next);
      onTabChange?.(next);
    },
    [tab, onTabChange],
  );

  const openReport = useCallback(
    (report: AnalysisReportRequest) => {
      if (!isReportControlled) setLocalReport(report);
      onActiveReportChange?.(report);
    },
    [isReportControlled, onActiveReportChange],
  );

  const exitToReportList = useCallback(() => {
    if (!isReportControlled) setLocalReport(null);
    onActiveReportChange?.(null);
    selectTab('reports');
  }, [isReportControlled, onActiveReportChange, selectTab]);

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

  const AnalysisIcon = FEATURE_ICONS.analysis;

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
                <AnnualReportView
                  configuredYear={displayedReport.year}
                  scope={displayedReport.scope}
                  instanceKey={displayedReport.id}
                />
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

  return (
    <section
      className="weq-analysis-workspace"
      aria-labelledby={titleId}
      data-analysis-surface={currentTab}
    >
      <PageShell
        titleId={titleId}
        title="数据分析"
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
