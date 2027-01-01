import { createElement, useEffect, useState, type ComponentProps } from 'react';
import { lazyPanel, lazyRetainedPanel } from '../lib/lazyPanel';
import { surfaceLoading } from './DeferredSurfaceLoading.shared';
import { DeferredSurfaceLoading } from './DeferredSurfaceLoading';
import { PanelLoading } from './LoadingIndicator';
import { CompactTaskListFallback } from './tasks/CompactTaskListShell';
import {
  SettingsPageLoading,
  SettingsWorkspace,
  type SettingsPageContentProps,
  type SettingsWorkspaceProps,
} from './SettingsWorkspace';

const SettingsPageContent = lazyPanel<SettingsPageContentProps>(
  () => import('./SettingsDialog').then((m) => ({ default: m.SettingsPageContent })),
  ({ activePage }) => createElement(SettingsPageLoading, { activePage }),
);

export function SettingsDialog(props: SettingsWorkspaceProps) {
  return createElement(SettingsWorkspace, { ...props, PageContent: SettingsPageContent });
}
SettingsDialog.preload = SettingsPageContent.preload;
export const DataMaintenanceDialog = lazyPanel<
  ComponentProps<typeof import('./settings/DataMaintenanceDialog').DataMaintenanceDialog>
>(
  () =>
    import('./settings/DataMaintenanceDialog').then((m) => ({ default: m.DataMaintenanceDialog })),
  ({ tool, onClose }) => {
    if (!tool || tool === 'database' || tool === 'db-repair' || tool === 'capture') return null;
    return createElement(DeferredSurfaceLoading, {
      title: '数据与维护',
      width: 'min(1180px, calc(100vw - 32px))',
      height: 'min(880px, calc(100dvh - 32px))',
      onClose,
    });
  },
);
export const CollectionDialog = lazyPanel<
  ComponentProps<typeof import('./CollectionDialog').CollectionDialog>
>(
  () => import('./CollectionDialog').then((m) => ({ default: m.CollectionDialog })),
  surfaceLoading('收藏', {
    width: 'min(940px, calc(100vw - 48px))',
    height: 'min(660px, calc(100vh - 72px))',
  }),
);
export const QzoneWorkspace = lazyPanel<
  ComponentProps<typeof import('../views/QzoneView').QzoneWorkspace>
>(() => import('../views/QzoneView').then((m) => ({ default: m.QzoneWorkspace })), 'inline');
const MailPanel = lazyPanel<ComponentProps<typeof import('../views/MailView').MailWorkspace>>(
  () => import('../views/MailView').then((module) => ({ default: module.MailWorkspace })),
  ({ active }) => (active ? createElement(PanelLoading) : null),
);
export function MailWorkspace(props: ComponentProps<typeof MailPanel>) {
  const [visited, setVisited] = useState(props.active);
  useEffect(() => {
    if (props.active) setVisited(true);
  }, [props.active]);
  return props.active || visited ? createElement(MailPanel, props) : null;
}
MailWorkspace.preload = MailPanel.preload;
export const ChannelView = lazyRetainedPanel<
  ComponentProps<typeof import('../views/ChannelView').ChannelView>
>(() => import('../views/ChannelView').then((m) => ({ default: m.ChannelView })));
export const DressUpDialog = lazyPanel<
  ComponentProps<typeof import('./DressUpDialog').DressUpDialog>
>(
  () => import('./DressUpDialog').then((m) => ({ default: m.DressUpDialog })),
  surfaceLoading('个性装扮', {
    presentation: 'page',
    standalone: true,
    keepMobileNavigation: true,
  }),
);
export const GroupBugDialog = lazyPanel<
  ComponentProps<typeof import('./GroupBugDialog').GroupBugDialog>
>(
  () => import('./GroupBugDialog').then((m) => ({ default: m.GroupBugDialog })),
  surfaceLoading('群问题反馈', { width: 560, height: 'min(580px, calc(100dvh - 48px))' }),
);
export const ExportTool = lazyPanel<
  ComponentProps<typeof import('../views/ExportView').ExportTool>
>(
  () => import('../views/ExportView').then((m) => ({ default: m.ExportTool })),
  (props) =>
    props.surface === 'tasks' && props.taskLayout === 'compact'
      ? createElement(CompactTaskListFallback, {
          toolbarAction: props.taskToolbarAction,
          onOpenArchivedTasks: props.onOpenArchivedTasks,
          preview: props.compactFallbackPreview,
          onCompactLoadingChange: props.onCompactLoadingChange,
        })
      : createElement(PanelLoading),
);
export const AnalysisTool = lazyPanel<
  ComponentProps<typeof import('../views/analysis/AnalysisTool').AnalysisTool>
>(
  () => import('../views/analysis/AnalysisTool').then((m) => ({ default: m.AnalysisTool })),
  'inline',
);
export const RoamingBackfillPanel = lazyPanel<
  ComponentProps<typeof import('./RoamingBackfillPanel').RoamingBackfillPanel>
>(
  () => import('./RoamingBackfillPanel').then((m) => ({ default: m.RoamingBackfillPanel })),
  'inline',
);
export const AgentLabView = lazyPanel<
  ComponentProps<typeof import('../views/AgentLabView').AgentLabView>
>(() => import('../views/AgentLabView').then((m) => ({ default: m.AgentLabView })), 'inline');
export const CloneCreationDialog = lazyPanel<
  ComponentProps<typeof import('../views/agentlab/CloneCreationDialog').CloneCreationDialog>
>(
  () =>
    import('../views/agentlab/CloneCreationDialog').then((m) => ({
      default: m.CloneCreationDialog,
    })),
  ({ request, onClose }) =>
    createElement(DeferredSurfaceLoading, {
      title: request.kind === 'group' ? '新建克隆体群聊' : '新建克隆体',
      centered: true,
      width: 520,
      height: 'min(540px, 78dvh)',
      className: 'weq-clone-dialog',
      onClose,
    }),
);
export const AssistantConversationPane = lazyRetainedPanel<
  ComponentProps<
    typeof import('../views/agentlab/AssistantConversationPane').AssistantConversationPane
  >
>(() =>
  import('../views/agentlab/AssistantConversationPane').then((m) => ({
    default: m.AssistantConversationPane,
  })),
);
export const GuildDirectDialog = lazyPanel<
  ComponentProps<typeof import('./GuildDirectDialog').GuildDirectDialog>
>(
  () => import('./GuildDirectDialog').then((m) => ({ default: m.GuildDirectDialog })),
  surfaceLoading('频道私聊', { width: 1100, height: 'min(86vh, 740px)' }),
);
export const RelationGraphView = lazyPanel<
  NonNullable<ComponentProps<typeof import('./relationGraph/RelationGraphView').RelationGraphView>>
>(
  () =>
    import('./relationGraph/RelationGraphView').then((m) => ({
      default: m.RelationGraphView,
    })),
  'inline',
);
export const AnnualReportView = lazyPanel<
  NonNullable<
    ComponentProps<typeof import('../views/annual-report/AnnualReportView').AnnualReportView>
  >
>(
  () =>
    import('../views/annual-report/AnnualReportView').then((m) => ({
      default: m.AnnualReportView,
    })),
  'inline',
);
export const ArchiveExportPage = lazyPanel<
  ComponentProps<typeof import('../views/export/ArchiveExportPage').ArchiveExportPage>
>(
  () =>
    import('../views/export/ArchiveExportPage').then((m) => ({
      default: m.ArchiveExportPage,
    })),
  'inline',
);
export const AnalysisWorkspacePage = lazyPanel<
  ComponentProps<typeof import('../views/analysis/AnalysisWorkspacePage').AnalysisWorkspacePage>
>(
  () =>
    import('../views/analysis/AnalysisWorkspacePage').then((m) => ({
      default: m.AnalysisWorkspacePage,
    })),
  'inline',
);
export const CalendarWorkspacePage = lazyPanel<
  ComponentProps<typeof import('../views/calendar/CalendarWorkspacePage').CalendarWorkspacePage>
>(
  () =>
    import('../views/calendar/CalendarWorkspacePage').then((m) => ({
      default: m.CalendarWorkspacePage,
    })),
  'inline',
);
export const CompositionWorkspacePreload = {
  preload: () => import('./mergeForward/CompositionWorkspace'),
};
