import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { ShieldAlert } from 'lucide-react';
import { z } from 'zod/v3';
import type { RoamingTarget } from '@weq/service';
import { PageShell } from '../../components/PageShell';
import { PageSnapshotScope } from '../../components/PageSnapshots';
import { usePageState } from '../../components/PageSnapshots.shared';
import { RetainedTabs } from '../../components/RetainedTabs';
import { RoamingBackfillPanel } from '../../components/RoamingBackfillPanel';
import { SegmentedControl } from '../../components/SegmentedControl';
import { FEATURE_ICONS } from '../../lib/featureIcons.shared';
import { ExportTool } from '../ExportView';
import { ExportViewer } from '../ExportViewer';
import type { ExportAuthorizationIndicatorState } from './authorization';
import {
  ARCHIVE_EXPORT_TABS,
  cloneExportHandoffDraft,
  cloneRoamingBackfillHandoffDraft,
  createViewerIncrementDraft,
  exportTaskFocusId,
  resolveArchiveExportTab,
  roamingTaskFocusId,
  type ArchiveExportPageProps,
  type ArchiveExportPageRequest,
  type ArchiveExportTab,
  type ExportHandoffDraft,
  type RoamingBackfillHandoffDraft,
} from './ArchiveExportPage.shared';
import './archive-export-page.css';

export type {
  ArchiveExportHandoff,
  ArchiveExportPageProps,
  ArchiveExportPageRequest,
  ArchiveExportTab,
  ArchiveExportViewerIncrementSource,
  ExportHandoffDraft,
  RoamingBackfillDraftRange,
  RoamingBackfillHandoffDraft,
} from './ArchiveExportPage.shared';

const ArchiveExportIcon = FEATURE_ICONS.export;
const emptyRoamingTargets: RoamingTarget[] = [];
const tabSchema = z.enum(['export', 'viewer', 'backfill']);

function ArchiveExportPageBody({
  accountScope,
  initialTab,
  activeTab,
  onTabChange,
  request,
  requestRevision,
  initialExportDraft,
  initialRoamingDraft,
  onOpenTaskFocus,
  onNavigateFromViewer,
  onIncrementFromViewer,
  headerLeading,
  headerActions,
  onClose,
}: ArchiveExportPageProps): ReactElement {
  const effectiveRequest = useMemo<ArchiveExportPageRequest | null>(() => {
    if (request) return request;
    if (requestRevision !== undefined) {
      return {
        revision: requestRevision,
        tab: initialTab,
        exportDraft: initialExportDraft,
        roamingDraft: initialRoamingDraft,
      };
    }
    return null;
  }, [request, requestRevision, initialTab, initialExportDraft, initialRoamingDraft]);

  const initialResolvedTab = resolveArchiveExportTab(effectiveRequest, initialTab ?? 'export');
  const [localTab, setLocalTab] = usePageState<ArchiveExportTab>(
    'archive-export:tab',
    initialResolvedTab,
    tabSchema,
    false,
    activeTab === undefined && initialTab === undefined && !effectiveRequest,
  );
  const currentTab: ArchiveExportTab = activeTab ?? localTab;

  const [exportDraft, setExportDraft] = useState<ExportHandoffDraft | null>(() =>
    cloneExportHandoffDraft(effectiveRequest?.exportDraft ?? initialExportDraft),
  );
  const [roamingDraft, setRoamingDraft] = useState<RoamingBackfillHandoffDraft | null>(() =>
    cloneRoamingBackfillHandoffDraft(effectiveRequest?.roamingDraft ?? initialRoamingDraft),
  );
  const [exportSeed, setExportSeed] = useState(0);
  const [roamingSeed, setRoamingSeed] = useState(0);
  const [contentListRevision, setContentListRevision] = useState(0);
  const [authorization, setAuthorization] = useState<ExportAuthorizationIndicatorState | null>(
    null,
  );

  const selectTab = useCallback(
    (next: ArchiveExportTab) => {
      if (activeTab === undefined) setLocalTab(next);
      if (next !== currentTab) onTabChange?.(next);
    },
    [activeTab, currentTab, onTabChange, setLocalTab],
  );

  const previousAccountScope = useRef(accountScope);
  const handledRevision = useRef<number | undefined>(effectiveRequest?.revision);

  useEffect(() => {
    const accountChanged = previousAccountScope.current !== accountScope;
    if (accountChanged) {
      previousAccountScope.current = accountScope;
      setAuthorization(null);
      setExportDraft(null);
      setRoamingDraft(null);
      setExportSeed((n) => n + 1);
      setRoamingSeed((n) => n + 1);
    }

    if (!effectiveRequest || effectiveRequest.revision === handledRevision.current) {
      return;
    }
    handledRevision.current = effectiveRequest.revision;

    const nextTab = resolveArchiveExportTab(effectiveRequest, currentTab);
    if (activeTab === undefined) setLocalTab(nextTab);
    if (nextTab !== currentTab) onTabChange?.(nextTab);

    if (effectiveRequest.exportDraft !== undefined) {
      setExportDraft(cloneExportHandoffDraft(effectiveRequest.exportDraft));
      setExportSeed((n) => n + 1);
      setContentListRevision((n) => n + 1);
    } else if (nextTab === 'export') {
      setContentListRevision((n) => n + 1);
    }

    if (effectiveRequest.roamingDraft !== undefined) {
      setRoamingDraft(cloneRoamingBackfillHandoffDraft(effectiveRequest.roamingDraft));
      setRoamingSeed((n) => n + 1);
    } else if (nextTab === 'backfill' && roamingDraft?.targetMode === 'fixed') {
      setRoamingDraft(null);
      setRoamingSeed((n) => n + 1);
    }
  }, [
    accountScope,
    activeTab,
    currentTab,
    effectiveRequest,
    onTabChange,
    roamingDraft?.targetMode,
    setLocalTab,
  ]);

  useEffect(() => {
    if (currentTab !== 'export') setAuthorization(null);
  }, [currentTab]);

  const handleViewerIncrement = useCallback(
    (source: {
      conversation?: { kind: 'c2c' | 'group'; conv: string } | null;
      baselineDirectory?: string | null;
    }) => {
      if (!source.conversation || !source.baselineDirectory) return;
      const payload = {
        conversation: source.conversation,
        baselineDirectory: source.baselineDirectory,
      };
      setExportDraft(createViewerIncrementDraft(payload));
      setExportSeed((n) => n + 1);
      selectTab('export');
      onIncrementFromViewer?.(payload);
    },
    [onIncrementFromViewer, selectTab],
  );

  const handleExportTaskCreated = useCallback(
    (taskId: string) => {
      onOpenTaskFocus?.(exportTaskFocusId(taskId));
    },
    [onOpenTaskFocus],
  );

  const handleRoamingSubmitted = useCallback(
    (taskId: string) => {
      onOpenTaskFocus?.(roamingTaskFocusId(taskId));
    },
    [onOpenTaskFocus],
  );

  const handleCloseFixedExport = useCallback(() => {
    setExportDraft(null);
    setExportSeed((n) => n + 1);
  }, []);

  return (
    <section className="weq-archive-export-page" aria-label="归档与导出">
      <PageShell
        title="归档与导出"
        icon={<ArchiveExportIcon size={18} strokeWidth={1.9} aria-hidden />}
        leading={headerLeading}
        onClose={onClose}
        actions={
          <>
            <div className="weq-archive-export-tabs">
              <SegmentedControl<ArchiveExportTab>
                label="归档与导出视图"
                value={currentTab}
                onChange={selectTab}
                options={ARCHIVE_EXPORT_TABS}
              />
            </div>
            {currentTab === 'export' && authorization?.needed ? (
              <button
                type="button"
                className="weq-export-needs-elevation"
                onClick={authorization.request}
              >
                <ShieldAlert size={15} aria-hidden />
                需要提权
              </button>
            ) : null}
            {headerActions ? (
              <div className="weq-archive-export-head-actions">{headerActions}</div>
            ) : null}
          </>
        }
      >
        <div className="weq-archive-export-body">
          <RetainedTabs
            key={accountScope ?? 'default'}
            snapshotKey="archive-export"
            activeKey={currentTab}
            animateSwitch
          >
            {currentTab === 'export' ? (
              <ExportTool
                key={JSON.stringify([accountScope ?? 'default', exportSeed])}
                surface="export"
                presentation="page"
                activeTab="export"
                initialSelection={exportDraft?.selection}
                initialMode={exportDraft?.mode}
                initialBaselineDirectory={exportDraft?.baselineDirectory}
                databaseTarget={exportDraft?.databaseTarget}
                fixedScope={exportDraft?.fixedScope === true}
                contentListRevision={exportDraft?.fixedScope ? undefined : contentListRevision}
                onAuthorizationChange={setAuthorization}
                onTaskCreated={handleExportTaskCreated}
                onClose={exportDraft?.fixedScope ? handleCloseFixedExport : undefined}
              />
            ) : currentTab === 'viewer' ? (
              <div className="weq-archive-export-viewer">
                <ExportViewer
                  key={accountScope ?? 'default'}
                  onNavigate={onNavigateFromViewer ?? (() => {})}
                  onIncrement={handleViewerIncrement}
                />
              </div>
            ) : (
              <RoamingBackfillPanel
                key={JSON.stringify([accountScope ?? 'default', roamingSeed])}
                surface="all"
                presentation="page"
                initialTargets={roamingDraft?.targets ?? emptyRoamingTargets}
                targetMode={roamingDraft?.targetMode ?? 'select'}
                initialRange={roamingDraft?.range}
                initialBeforeOldest={roamingDraft?.beforeOldest}
                initialIntervalMs={roamingDraft?.intervalMs}
                onSubmitted={handleRoamingSubmitted}
              />
            )}
          </RetainedTabs>
        </div>
      </PageShell>
    </section>
  );
}

export function ArchiveExportPage(props: ArchiveExportPageProps): ReactElement {
  return (
    <PageSnapshotScope name="archive-export">
      <ArchiveExportPageBody {...props} />
    </PageSnapshotScope>
  );
}
