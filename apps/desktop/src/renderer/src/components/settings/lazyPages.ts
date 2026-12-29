import { createElement, lazy, type ComponentProps, type ComponentType } from 'react';
import type { SettingsPageId } from './navigation';

type LazyEntry<Props extends object> = {
  Component: ComponentType<Props>;
  preload: () => Promise<void>;
};

function createLazySection<Props extends object>(
  load: () => Promise<ComponentType<Props>>,
): LazyEntry<Props> {
  let resolved: ComponentType<Props> | undefined;
  let pending: Promise<{ default: ComponentType<Props> }> | undefined;
  const loadDefault = () => {
    pending ??= load()
      .then((Component) => {
        resolved = Component;
        return { default: Component };
      })
      .catch((error: unknown) => {
        pending = undefined;
        throw error;
      });
    return pending;
  };
  const Lazy = lazy(loadDefault);
  const Component: ComponentType<Props> = (props) =>
    resolved ? createElement(resolved, props) : createElement(Lazy, props);
  return {
    Component,
    preload: () => loadDefault().then(() => undefined),
  };
}

const globalSettings = createLazySection(() =>
  import('./GlobalSettingsSection').then((m) => m.GlobalSettingsSection),
);
const fileSaving = createLazySection(() =>
  import('./FileSavingSection').then((m) => m.FileSavingSection),
);
const clearReadRecords = createLazySection(() =>
  import('./ClearReadRecordsSetting').then((m) => m.ClearReadRecordsSetting),
);
const dataSaver = createLazySection(() =>
  import('./DataSaverSettings').then((m) => m.DataSaverSettings),
);
const helpSection = createLazySection<
  NonNullable<ComponentProps<typeof import('./HelpSection').HelpSection>>
>(() => import('./HelpSection').then((m) => m.HelpSection));
const versionSection = createLazySection(() =>
  import('./VersionSection').then((m) => m.VersionSection),
);
const qzoneSettings = createLazySection(() =>
  import('./QzoneSettingsSection').then((m) => m.QzoneSettingsSection),
);
const callRecording = createLazySection(() =>
  import('./CallRecordingSection').then((m) => m.CallRecordingSection),
);
const callUdpTrace = createLazySection(() =>
  import('./CallRecordingSection').then((m) => m.CallUdpTraceSettings),
);
const mailSettings = createLazySection(() =>
  import('./MailSettingsSection').then((m) => m.MailSettingsSection),
);
const privacySection = createLazySection(() =>
  import('./PrivacySection').then((m) => m.PrivacySection),
);
const accountBasics = createLazySection(() =>
  import('./AccountBasicsSection').then((m) => m.AccountBasicsSection),
);
const longTermAuthorization = createLazySection(() =>
  import('./LongTermAuthorizationSection').then((m) => m.LongTermAuthorizationSection),
);
const apiServices = createLazySection(() =>
  import('./ApiServicesSection').then((m) => m.ApiServicesSection),
);
const ttsProviders = createLazySection(() =>
  import('./VoiceTranscribeSection').then((m) => m.TtsProvidersCard),
);
const intentSense = createLazySection(() =>
  import('./IntentSenseSection').then((m) => m.IntentSenseSection),
);
const groupEvents = createLazySection(() =>
  import('./GroupEventsSection').then((m) => m.GroupEventsSection),
);
const interactionProfile = createLazySection(() =>
  import('./InteractionProfileSection').then((m) => m.InteractionProfileSection),
);
const weqAssistantSettings = createLazySection(() =>
  import('../../views/agentlab/AssistantSettingsPanel').then((m) => m.WeqAssistantSettingsSection),
);
const replySuggestions = createLazySection(() =>
  import('./ReplySuggestionsSection').then((m) => m.ReplySuggestionsSection),
);
const aiPrivacy = createLazySection(() =>
  import('./AiPrivacySection').then((m) => m.AiPrivacySection),
);
const recognitionSettings = createLazySection(() =>
  import('./RecognitionSettingsSection').then((m) => m.RecognitionSettingsSection),
);
const enhancementPacks = createLazySection(() =>
  import('./EnhancementPacksSection').then((m) => m.EnhancementPacksSection),
);
const mcpServer = createLazySection(() =>
  import('./McpServerSection').then((m) => m.McpServerSection),
);
const oneBot = createLazySection(() => import('./OneBotSection').then((m) => m.OneBotSection));
const browserAccess = createLazySection(() =>
  import('./RemoteSection').then((m) => m.BrowserAccessSection),
);
const remoteSection = createLazySection(() =>
  import('./RemoteSection').then((m) => m.RemoteSection),
);
const backupSection = createLazySection(() =>
  import('./BackupSection').then((m) => m.BackupSection),
);
const externalRkey = createLazySection(() =>
  import('./ExternalRkeySection').then((m) => m.ExternalRkeySection),
);
const ssePush = createLazySection(() => import('./SsePushSection').then((m) => m.SsePushSection));
const assistantSection = createLazySection(() =>
  import('./AssistantSection').then((m) => m.AssistantSection),
);
const startupSection = createLazySection(() =>
  import('./StartupSection').then((m) => m.StartupSection),
);
const homeSettings = createLazySection(() =>
  import('./HomeSettingsSection').then((m) => m.HomeSettingsSection),
);
const dataMaintenance = createLazySection(() =>
  import('./DataMaintenanceSection').then((m) => m.DataMaintenanceSection),
);
const databaseManagement = createLazySection(() =>
  import('./DatabaseManagementSection').then((m) => m.DatabaseManagementSection),
);
const resourceManagement = createLazySection(() =>
  import('./ResourceManagementSection').then((m) => m.ResourceManagementSection),
);
const antiRecallDialog = createLazySection(() =>
  import('../AntiRecallDialog').then((m) => m.AntiRecallDialog),
);
const loginAccountPanel = createLazySection(() =>
  import('../LoginAccountPanel').then((m) => m.LoginAccountPanel),
);
const reverseTool = createLazySection(() => import('../ReverseTool').then((m) => m.ReverseTool));
const debugPacketSender = createLazySection(() =>
  import('./DebugPacketSender').then((m) => m.DebugPacketSender),
);
const signerStatusCard = createLazySection(() =>
  import('./SignerStatusCard').then((m) => m.SignerStatusCard),
);
const usagePanel = createLazySection(() =>
  import('../../views/agentlab/UsagePanel').then((m) => m.UsagePanel),
);
const logPerformanceSettings = createLazySection(() =>
  import('./LogPerformanceSettings').then((m) => m.default),
);
const contactCardSettings = createLazySection(() =>
  import('./ContactCardSettings').then((m) => m.ContactCardSettings),
);
const accountEnvExport = createLazySection(() =>
  import('./AccountEnvExport').then((m) => m.AccountEnvExport),
);

export const LazyGlobalSettingsSection = globalSettings.Component;
export const LazyFileSavingSection = fileSaving.Component;
export const LazyClearReadRecordsSetting = clearReadRecords.Component;
export const LazyDataSaverSettings = dataSaver.Component;
export const LazyHelpSection = helpSection.Component;
export const LazyVersionSection = versionSection.Component;
export const LazyQzoneSettingsSection = qzoneSettings.Component;
export const LazyCallRecordingSection = callRecording.Component;
export const LazyCallUdpTraceSettings = callUdpTrace.Component;
export const LazyMailSettingsSection = mailSettings.Component;
export const LazyPrivacySection = privacySection.Component;
export const LazyAccountBasicsSection = accountBasics.Component;
export const LazyLongTermAuthorizationSection = longTermAuthorization.Component;
export const LazyApiServicesSection = apiServices.Component;
export const LazyTtsProvidersCard = ttsProviders.Component;
export const LazyIntentSenseSection = intentSense.Component;
export const LazyGroupEventsSection = groupEvents.Component;
export const LazyInteractionProfileSection = interactionProfile.Component;
export const LazyWeqAssistantSettingsSection = weqAssistantSettings.Component;
export const LazyReplySuggestionsSection = replySuggestions.Component;
export const LazyAiPrivacySection = aiPrivacy.Component;
export const LazyRecognitionSettingsSection = recognitionSettings.Component;
export const LazyEnhancementPacksSection = enhancementPacks.Component;
export const LazyMcpServerSection = mcpServer.Component;
export const LazyOneBotSection = oneBot.Component;
export const LazyBrowserAccessSection = browserAccess.Component;
export const LazyRemoteSection = remoteSection.Component;
export const LazyBackupSection = backupSection.Component;
export const LazyExternalRkeySection = externalRkey.Component;
export const LazySsePushSection = ssePush.Component;
export const LazyAssistantSection = assistantSection.Component;
export const LazyStartupSection = startupSection.Component;
export const LazyHomeSettingsSection = homeSettings.Component;
export const LazyDataMaintenanceSection = dataMaintenance.Component;
export const LazyDatabaseManagementSection = databaseManagement.Component;
export const LazyResourceManagementSection = resourceManagement.Component;
export const LazyAntiRecallDialog = antiRecallDialog.Component;
export const LazyLoginAccountPanel = loginAccountPanel.Component;
export const LazyReverseTool = reverseTool.Component;
export const preloadReverseTool = reverseTool.preload;
export const LazyDebugPacketSender = debugPacketSender.Component;
export const preloadDebugPacketSender = debugPacketSender.preload;
export const LazySignerStatusCard = signerStatusCard.Component;
export const LazyUsagePanel = usagePanel.Component;
export const LazyLogPerformanceSettings = logPerformanceSettings.Component;
export const LazyContactCardSettings = contactCardSettings.Component;
export const LazyAccountEnvExport = accountEnvExport.Component;

const PAGE_PRELOADERS: Partial<Record<SettingsPageId, ReadonlyArray<() => Promise<void>>>> = {
  startup: [startupSection.preload],
  home: [homeSettings.preload],
  global: [globalSettings.preload],
  saving: [fileSaving.preload],
  privacy: [privacySection.preload],
  'anti-recall': [antiRecallDialog.preload],
  'contact-card': [contactCardSettings.preload],
  'call-recording': [callRecording.preload],
  qzone: [qzoneSettings.preload],
  mail: [mailSettings.preload],
  'enhancement-packs': [enhancementPacks.preload],
  recognition: [recognitionSettings.preload],
  'weq-assistant': [weqAssistantSettings.preload],
  'reply-suggestions': [replySuggestions.preload],
  'ai-privacy': [aiPrivacy.preload],
  'intent-sense': [intentSense.preload],
  'group-events': [groupEvents.preload],
  'interaction-profile': [interactionProfile.preload],
  'api-services': [apiServices.preload, ttsProviders.preload],
  'model-usage': [usagePanel.preload],
  account: [accountBasics.preload],
  'long-term-authorization': [longTermAuthorization.preload],
  credentials: [accountBasics.preload, dataMaintenance.preload],
  'qq-accounts': [loginAccountPanel.preload],
  accounts: [globalSettings.preload],
  'browser-access': [browserAccess.preload],
  remote: [remoteSection.preload],
  mcp: [mcpServer.preload],
  onebot: [oneBot.preload],
  sse: [ssePush.preload],
  assistant: [assistantSection.preload],
  'resource-loading': [globalSettings.preload, accountBasics.preload, externalRkey.preload],
  'data-saver': [dataSaver.preload],
  'qq-storage': [resourceManagement.preload],
  'weq-storage': [globalSettings.preload],
  'database-management': [databaseManagement.preload],
  backup: [backupSection.preload],
  diagnostics: [
    callUdpTrace.preload,
    signerStatusCard.preload,
    accountEnvExport.preload,
    clearReadRecords.preload,
    reverseTool.preload,
  ],
  logs: [logPerformanceSettings.preload],
  version: [versionSection.preload],
  faq: [helpSection.preload],
  feedback: [helpSection.preload],
};

/** 预加载指定设置子页的懒加载模块，用于侧栏悬停/聚焦预热。 */
export async function preloadSettingsPage(page: SettingsPageId): Promise<void> {
  const loaders = PAGE_PRELOADERS[page];
  if (!loaders?.length) return;
  await Promise.all(loaders.map((load) => load()));
}

/** 预加载全部懒加载设置子页（仅供同步单测在挂载前预热）。 */
export async function preloadAllSettingsPages(): Promise<void> {
  const unique = new Set<() => Promise<void>>();
  for (const loaders of Object.values(PAGE_PRELOADERS)) {
    if (!loaders) continue;
    for (const load of loaders) unique.add(load);
  }
  await Promise.all([...unique].map((load) => load()));
}
