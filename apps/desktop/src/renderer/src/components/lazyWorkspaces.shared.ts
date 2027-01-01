import {
  QzoneWorkspace,
  MailWorkspace,
  SettingsDialog,
  CollectionDialog,
  DataMaintenanceDialog,
  ChannelView,
  GuildDirectDialog,
  DressUpDialog,
  ArchiveExportPage,
  AnalysisWorkspacePage,
  CalendarWorkspacePage,
  CompositionWorkspacePreload,
  AgentLabView,
  RelationGraphView,
  AnnualReportView,
} from './lazyWorkspaces';

const navigation = {
  settings: SettingsDialog,
  maintenance: DataMaintenanceDialog,
  collections: CollectionDialog,
  qzone: QzoneWorkspace,
  mail: MailWorkspace,
  channel: ChannelView,
  'guild-direct': GuildDirectDialog,
  dressup: DressUpDialog,
  export: ArchiveExportPage,
  analysis: AnalysisWorkspacePage,
  calendar: CalendarWorkspacePage,
  composition: CompositionWorkspacePreload,
  backfill: ArchiveExportPage,
  agentlab: AgentLabView,
  'group-intersection': RelationGraphView,
  annual: AnnualReportView,
};
// 打开更多后只预热常用子页；其余按导航意图加载。
export const mobileMorePageLoaders = [
  QzoneWorkspace.preload,
  SettingsDialog.preload,
  CollectionDialog.preload,
];
export function preloadWorkspace(name: string): void {
  if (Object.hasOwn(navigation, name))
    void navigation[name as keyof typeof navigation].preload().catch(() => {});
}
