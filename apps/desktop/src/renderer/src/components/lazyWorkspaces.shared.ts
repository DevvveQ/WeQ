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
  AgentLabView,
} from './lazyWorkspaces';

export const CompositionWorkspacePreload = {
  preload: () => import('./mergeForward/CompositionWorkspace'),
};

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
  'group-intersection': AnalysisWorkspacePage,
  annual: AnalysisWorkspacePage,
  'star-orbit': AnalysisWorkspacePage,
  'meme-museum': AnalysisWorkspacePage,
  'on-this-day': CalendarWorkspacePage,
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
