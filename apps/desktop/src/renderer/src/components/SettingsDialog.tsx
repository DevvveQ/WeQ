/**
 * 设置整页。
 *
 * 左侧按设置目录分组；旧页面与条目入口统一解析到规范位置。
 */

import {
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
  type ReactNode,
} from 'react';
import {
  ArrowUpRight,
  Bell,
  BookOpen,
  Check,
  ChevronDown,
  CloudDownload,
  Code2,
  FileText,
  Monitor,
  MessagesSquare,
  Moon,
  Palette,
  Radio,
  Send,
  Smile,
  Sun,
  TextCursorInput,
  Type,
  UserRound,
} from 'lucide-react';
import type { ComposerLayout } from '@weq/service/client-preferences';
import { TypingStatusSettingsCard } from './settings/TypingStatusSettingsCard';
import { BackgroundAppearance, ComponentAppearance } from './settings/ComponentAppearance';
import { WindowAppearanceCard } from './settings/WindowAppearanceCard';
import { DesktopOnly } from '../lib/target';
import { useMobileWebLayout } from '../hooks/useMobileWebViewport';
import { changePreference, usePreferenceValue } from '../lib/clientPreferences';
import { FormSelect } from './FormSelect';
import { SegmentedControl } from './SegmentedControl';
import { EmptyState } from './EmptyState';
import { InlineAlert } from './InlineAlert';
import type { MaintenanceTool } from './settings/DataMaintenanceSection';
import { MissingMessageSettings } from './settings/MissingMessageSettings';
import { ChatJumpSettings, ReadingPositionJumpSetting } from './settings/ChatJumpSettings';
import { SlashEmojiSettings } from './settings/SlashEmojiSettings';
import { VoiceAutoTranscribeSetting } from './settings/VoiceAutoTranscribeSetting';
import { MessageDisplayOptions } from './settings/MessageDisplayOptions';
import { Card, Row, SectionHeader, Toggle } from './settings/controls';
import {
  BeforeLoginSettingsContext,
  OPEN_ACCOUNT_SETTINGS_HINT,
  SettingsNavigateContext,
  SettingsScopeContext,
} from './settings/controls.shared';
import { trpc } from '../trpc/client';
import { DEFAULT_ACCENT, normalizeHex } from '../../../shared/theme_colors';
import { AnimatedDisclosure } from './AnimatedDisclosure';
import { REVEAL_SETTING_EVENT, type SettingsSearchTarget } from './settings/searchTarget';
import { RetainedTabs } from './RetainedTabs';
import { PageSnapshotsFallback } from './PageSnapshots';
import { useTabActive } from './RetainedTabs.shared';
import { SettingsNotificationSource } from '../lib/notificationNavigation';
import { RetainedSettingsPage } from './settings/RetainedSettingsPage';
import { ACCOUNT_ONLY_PAGE_DETAILS } from './settings/pageHeader';
import {
  SETTINGS_PAGE_LABELS,
  resolveSettingsTarget,
  settingsScopeFor,
  type SettingsPageId,
} from './settings/navigation';
import { useThemeStore, type ThemePreference } from '../state/theme';
import { SharedDisplayToggle } from './settings/SharedDisplayToggle';
import {
  BadgeSettingRow,
  ContactAppearanceSettings,
  ConversationListBadgeRows,
  MainNavigationSettings,
} from './settings/UnreadBadgeSettings';
import { useRemoteClient } from '../lib/remoteClient';
import { useDevelopmentDressToolsState } from '../hooks/useDevelopmentDressTools';
import { useDevelopmentPacketTools } from '../hooks/useDevelopmentPacketTools';
import { OverviewSettingsSection } from './settings/OverviewSettingsSection';
import {
  LazyAccountBasicsSection,
  LazyAccountEnvExport,
  LazyApiServicesSection,
  LazyAntiRecallDialog,
  LazyAssistantSection,
  LazyBackupSection,
  LazyBrowserAccessSection,
  LazyCallRecordingSection,
  LazyCallUdpTraceSettings,
  LazyClearReadRecordsSetting,
  LazyContactCardSettings,
  LazyDatabaseManagementSection,
  LazyDataMaintenanceSection,
  LazyDataSaverSettings,
  LazyEnhancementPacksSection,
  LazyExternalRkeySection,
  LazyFileSavingSection,
  LazyGlobalSettingsSection,
  LazyHelpSection,
  LazyHomeSettingsSection,
  LazyIntentSenseSection,
  LazyGroupEventsSection,
  LazyInteractionProfileSection,
  LazyLogPerformanceSettings,
  LazyLoginAccountPanel,
  LazyLongTermAuthorizationSection,
  LazyMailSettingsSection,
  LazyMcpServerSection,
  LazyOneBotSection,
  LazyPrivacySection,
  LazyQzoneSettingsSection,
  LazyRecognitionSettingsSection,
  LazyRemoteSection,
  LazyReplySuggestionsSection,
  LazyAiPrivacySection,
  LazyResourceManagementSection,
  LazyDebugPacketSender,
  LazyReverseTool,
  LazySignerStatusCard,
  preloadDebugPacketSender,
  preloadReverseTool,
  LazySsePushSection,
  LazyStartupSection,
  LazyTtsProvidersCard,
  LazyUsagePanel,
  LazyVersionSection,
  LazyWeqAssistantSettingsSection,
} from './settings/lazyPages';

import {
  SettingsPageLoading,
  SettingsWorkspace,
  type SettingsWorkspaceProps,
  type SettingsPageContentProps,
} from './SettingsWorkspace';

export type { SectionId } from './settings/navigation';

const SETTINGS_PAGE_RENDERERS: Record<
  SettingsPageId,
  (
    onOpenMaintenance: (tool: MaintenanceTool) => void,
    target?: SettingsSearchTarget | null,
    hasFeedbackDraft?: boolean,
    onOpenJoinedProjectGroup?: SettingsWorkspaceProps['onOpenJoinedProjectGroup'],
  ) => ReactNode
> = {
  overview: (_, __, hasFeedbackDraft) => (
    <OverviewSettingsSection hasFeedbackDraft={hasFeedbackDraft} />
  ),
  startup: () => <LazyStartupSection />,
  appearance: () => <AppearanceSection page="appearance" />,
  home: () => <LazyHomeSettingsSection />,
  global: () => <LazyGlobalSettingsSection />,
  saving: () => <LazyFileSavingSection />,
  'main-navigation': () => <MainNavigationSettings />,
  contacts: () => <ContactAppearanceSettings />,
  privacy: () => <LazyPrivacySection />,
  'chat-messages': () => <AppearanceSection page="chat-messages" />,
  'message-display': () => <AppearanceSection page="message-display" />,
  'message-content': () => <AppearanceSection page="message-content" />,
  'chat-interaction': () => <AppearanceSection page="chat-interaction" />,
  'anti-recall': () => (
    <div className="weq-set">
      <SectionHeader title={SETTINGS_PAGE_LABELS['anti-recall']} page="anti-recall" />
    </div>
  ),
  'contact-card': () => <LazyContactCardSettings />,
  'call-recording': () => <LazyCallRecordingSection />,
  qzone: () => <LazyQzoneSettingsSection />,
  mail: () => <LazyMailSettingsSection />,
  'enhancement-packs': () => <LazyEnhancementPacksSection />,
  recognition: () => <LazyRecognitionSettingsSection />,
  'weq-assistant': () => <LazyWeqAssistantSettingsSection />,
  'reply-suggestions': () => <LazyReplySuggestionsSection />,
  'ai-privacy': () => <LazyAiPrivacySection />,
  'intent-sense': () => <LazyIntentSenseSection />,
  'group-events': () => <LazyGroupEventsSection />,
  'interaction-profile': () => <LazyInteractionProfileSection />,
  'api-services': () => (
    <>
      <LazyApiServicesSection />
      <div className="weq-set">
        <LazyTtsProvidersCard />
      </div>
    </>
  ),
  'model-usage': (_, target) => (
    <ModelUsageSection initialPeriod={target?.apiUsagePeriod} key={target?.apiUsagePeriod} />
  ),
  account: () => <LazyAccountBasicsSection />,
  'long-term-authorization': () => (
    <div className="weq-set">
      <SectionHeader
        page="long-term-authorization"
        title={SETTINGS_PAGE_LABELS['long-term-authorization']}
      />
      <LazyLongTermAuthorizationSection />
    </div>
  ),
  credentials: (onOpen) => (
    <LazyAccountBasicsSection
      page="credentials"
      databaseKeyTools={
        <LazyDataMaintenanceSection
          title={null}
          onOpen={onOpen}
          tools={['key-scan', 'other-device-key']}
        />
      }
    />
  ),
  'qq-accounts': () => (
    <div className="weq-set">
      <SectionHeader title={SETTINGS_PAGE_LABELS['qq-accounts']} page="qq-accounts" />
      <div data-setting-id="qq-accounts">
        <LazyLoginAccountPanel />
      </div>
    </div>
  ),
  accounts: () => <LazyGlobalSettingsSection section="accounts" />,
  'browser-access': () => <LazyBrowserAccessSection />,
  remote: () => <LazyRemoteSection />,
  mcp: () => <LazyMcpServerSection />,
  onebot: () => <LazyOneBotSection />,
  sse: () => <LazySsePushSection />,
  assistant: () => <LazyAssistantSection />,
  'resource-loading': () => (
    <>
      <LazyGlobalSettingsSection section="network" />
      <LazyAccountBasicsSection page="media" heading={false} />
      <LazyExternalRkeySection />
    </>
  ),
  'data-saver': () => (
    <div className="weq-set">
      <SectionHeader title={SETTINGS_PAGE_LABELS['data-saver']} page="data-saver" />
      <LazyDataSaverSettings />
    </div>
  ),
  'qq-storage': (_, target) => (
    <LazyResourceManagementSection
      favoriteRevision={target?.settingId === 'favorite-emoji' ? target.revision : undefined}
    />
  ),
  'weq-storage': () => (
    <>
      <div className="weq-set">
        <SectionHeader title="WeQ 存储管理" page="weq-storage" />
      </div>
      <LazyGlobalSettingsSection section="storage" heading={false} />
    </>
  ),
  'database-management': (onOpen) => <LazyDatabaseManagementSection onOpen={onOpen} />,
  backup: () => <LazyBackupSection />,
  diagnostics: (onOpen) => <DiagnosticsSettingsSection onOpen={onOpen} />,
  logs: () => <LazyLogPerformanceSettings />,
  version: () => <LazyVersionSection />,
  faq: () => <LazyHelpSection page="faq" />,
  feedback: (_, __, ___, onOpenJoinedProjectGroup) => (
    <LazyHelpSection page="feedback" onOpenJoinedProjectGroup={onOpenJoinedProjectGroup} />
  ),
};

/** Quick-pick accent presets. First entry is the WeQ default blue. */
const ACCENT_PRESETS = [
  DEFAULT_ACCENT,
  '#3b82f6',
  '#6f8aa6',
  '#16b8a6',
  '#32b67a',
  '#f59e0b',
  '#ef4444',
  '#ec4899',
  '#8b5cf6',
];

function CompactListToggle() {
  const density = useThemeStore((state) => state.density);
  const setDensity = useThemeStore((state) => state.setDensity);
  return (
    <Toggle
      label="紧凑列表"
      checked={density === 'compact'}
      onChange={(checked) => setDensity(checked ? 'compact' : 'comfortable')}
    />
  );
}

export function SettingsDialog(props: SettingsWorkspaceProps): ReactElement {
  return <SettingsWorkspace {...props} PageContent={SettingsPageContent} />;
}

export function SettingsPageContent({
  activePage,
  target,
  linkedTarget,
  searchTarget,
  navigateToSetting,
  requestClose,
  onOpenMaintenance,
  onOpenRecalls,
  onOpenJoinedProjectGroup,
  recallDetails,
  onCloseRecalls,
  isCurrentSource,
  hasFeedbackDraft,
}: SettingsPageContentProps) {
  const beforeLogin = useContext(BeforeLoginSettingsContext);
  const accountOnlyDetail = beforeLogin ? ACCOUNT_ONLY_PAGE_DETAILS[activePage] : undefined;
  return (
    <PageSnapshotsFallback scope="bootstrap-settings">
      <RetainedTabs snapshotKey="settings" activeKey={activePage}>
        <RetainedSettingsPage
          pageId={activePage}
          target={linkedTarget ? resolveSettingsTarget(linkedTarget) : target}
          revision={linkedTarget?.revision ?? searchTarget?.revision}
          recordId={linkedTarget?.recordId ?? searchTarget?.recordId}
        >
          <SettingsNotificationSource section={activePage}>
            <SettingsScopeContext.Provider value={settingsScopeFor(activePage)}>
              <SettingsNavigateContext.Provider value={navigateToSetting}>
                <Suspense fallback={<SettingsPageLoading activePage={activePage} framed={false} />}>
                  {accountOnlyDetail ? (
                    <div className="weq-set">
                      <SectionHeader
                        title={SETTINGS_PAGE_LABELS[activePage]}
                        page={activePage}
                        pageReset={false}
                      />
                      <Card>
                        <EmptyState
                          icon={<UserRound />}
                          title="先打开 QQ 账号"
                          body={accountOnlyDetail}
                          action={
                            <button
                              type="button"
                              className="weq-set-btn weq-set-btn-primary"
                              onClick={requestClose}
                            >
                              返回账号列表
                            </button>
                          }
                        />
                      </Card>
                    </div>
                  ) : activePage === 'anti-recall' ? (
                    <>
                      {SETTINGS_PAGE_RENDERERS[activePage](onOpenMaintenance)}
                      <SettingsScopeContext.Provider value={null}>
                        <LazyAntiRecallDialog
                          embedded
                          onClose={() => {}}
                          onOpenRecalls={onOpenRecalls}
                          recallDetails={recallDetails}
                          onCloseRecalls={onCloseRecalls}
                          isCurrentSource={isCurrentSource}
                        />
                      </SettingsScopeContext.Provider>
                    </>
                  ) : activePage === 'global' ? (
                    <LazyGlobalSettingsSection notificationTarget={linkedTarget ?? searchTarget} />
                  ) : (
                    SETTINGS_PAGE_RENDERERS[activePage](
                      onOpenMaintenance,
                      linkedTarget ?? searchTarget,
                      hasFeedbackDraft,
                      onOpenJoinedProjectGroup,
                    )
                  )}
                </Suspense>
              </SettingsNavigateContext.Provider>
            </SettingsScopeContext.Provider>
          </SettingsNotificationSource>
        </RetainedSettingsPage>
      </RetainedTabs>
    </PageSnapshotsFallback>
  );
}

function DressToolsSettingCard(): ReactElement | null {
  const { enabled, canEnable, isLoading } = useDevelopmentDressToolsState();
  const utils = trpc.useUtils();
  const save = trpc.bootstrap.setDressToolsEnabled.useMutation({
    onSuccess: async (result) => {
      utils.bootstrap.getDevelopmentFeatures.setData(undefined, (current) =>
        current
          ? {
              ...current,
              dressTools: result.dressTools,
              dressToolsCanEnable: result.dressToolsCanEnable,
            }
          : current,
      );
      utils.bootstrap.getSettings.setData(undefined, (current) =>
        current ? { ...current, dressToolsEnabled: result.enabled } : current,
      );
      await Promise.all([
        utils.bootstrap.getDevelopmentFeatures.invalidate(),
        utils.bootstrap.getSettings.invalidate(),
      ]);
    },
  });
  if (!canEnable && !enabled) return null;
  return (
    <Card
      title="高级装扮工具"
      icon={<Palette size={15} strokeWidth={1.8} />}
      settingId="dress-tools"
    >
      <Row
        desc={
          canEnable
            ? '集中控制群聊任意字体与大小字、合并转发编辑装扮、装扮与表情下载及密钥工具。仅保存为本机配置，不同步到跨端偏好或配置备份。'
            : '当前本机配置已启用群聊任意字体与大小字、合并转发编辑装扮、装扮与表情下载及密钥工具；正式版仅允许关闭，关闭后不再显示此项。'
        }
        control={
          <Toggle
            label="启用高级装扮工具"
            checked={enabled}
            disabled={isLoading || save.isLoading || (!canEnable && !enabled)}
            onChange={(next) => {
              if (next && !canEnable) return;
              save.mutate({ enabled: next });
            }}
          />
        }
      />
      {save.error ? <InlineAlert error={save.error} compact /> : null}
    </Card>
  );
}

function CollapsibleToolCard({
  title,
  desc,
  icon,
  settingId,
  open,
  onToggle,
  onReveal,
  onPreload,
  children,
}: {
  title: string;
  desc: string;
  icon: ReactElement;
  settingId: string;
  open: boolean;
  onToggle: () => void;
  onReveal: () => void;
  onPreload?: () => void;
  children: ReactNode;
}): ReactElement {
  const cardRef = useRef<HTMLElement>(null);
  const panelId = useId();
  const [mounted, setMounted] = useState(open);
  if (open && !mounted) setMounted(true);

  useEffect(() => {
    const card = cardRef.current;
    if (!card) return;
    card.addEventListener(REVEAL_SETTING_EVENT, onReveal);
    return () => card.removeEventListener(REVEAL_SETTING_EVENT, onReveal);
  }, [onReveal]);

  return (
    <Card
      cardRef={cardRef}
      title={title}
      desc={desc}
      icon={icon}
      settingId={settingId}
      action={
        <button
          type="button"
          className="weq-set-btn weq-set-btn-soft weq-set-card-collapse"
          aria-expanded={open}
          aria-controls={panelId}
          onPointerEnter={onPreload}
          onFocus={onPreload}
          onClick={onToggle}
        >
          <ChevronDown
            size={14}
            strokeWidth={1.9}
            aria-hidden
            className={`weq-set-card-collapse-chevron${open ? ' is-open' : ''}`}
          />
          {open ? '收起' : '展开'}
        </button>
      }
    >
      <AnimatedDisclosure open={open} id={panelId} keepMounted={mounted}>
        {mounted ? (
          <Suspense fallback={<p className="weq-set-note">正在加载…</p>}>{children}</Suspense>
        ) : null}
      </AnimatedDisclosure>
    </Card>
  );
}

function DiagnosticsSettingsSection({
  onOpen,
}: {
  onOpen: (tool: MaintenanceTool) => void;
}): ReactElement {
  const remote = useRemoteClient();
  const beforeLogin = useContext(BeforeLoginSettingsContext);
  const packetTools = useDevelopmentPacketTools();
  const [packetOpen, setPacketOpen] = useState(false);
  const [reverseOpen, setReverseOpen] = useState(false);
  const [reverseSeed, setReverseSeed] = useState<{
    id: number;
    text: string;
    encoding?: 'hex' | 'base64';
  } | null>(null);
  const openPacket = useCallback(() => setPacketOpen(true), []);
  const openReverse = useCallback(() => setReverseOpen(true), []);
  const sendToReverse = useCallback((hex: string) => {
    setReverseOpen(true);
    setReverseSeed({ id: Date.now() + Math.random(), text: hex, encoding: 'hex' });
    window.setTimeout(() => {
      document
        .querySelector('[data-setting-id="reverse-tool"]')
        ?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }, 0);
  }, []);
  return (
    <div className="weq-set">
      <SectionHeader
        title={SETTINGS_PAGE_LABELS.diagnostics}
        page="diagnostics"
        pageReset={!remote}
      />
      <LazyClearReadRecordsSetting disabled={beforeLogin} />
      <LazySignerStatusCard />
      <Card title="抓包" icon={<Radio size={15} strokeWidth={1.8} />} resetId="call-trace">
        <Row
          label="QQNT 抓包"
          desc="打开独立抓包窗口查看 QQNT 协议通信。"
          control={
            <button
              type="button"
              className="weq-set-btn weq-set-btn-soft"
              data-setting-id="qqnt-capture"
              disabled={beforeLogin}
              title={beforeLogin ? OPEN_ACCOUNT_SETTINGS_HINT : undefined}
              onClick={() => onOpen('capture')}
            >
              打开抓包
              <ArrowUpRight size={14} aria-hidden />
            </button>
          }
        />
        <LazyCallUdpTraceSettings />
      </Card>
      {!remote && packetTools ? (
        <CollapsibleToolCard
          title="协议发包调试（开发版）"
          desc="复用当前在线账号 SSO 会话发送 OIDB 或 Raw SSO 请求。"
          icon={<Send size={15} strokeWidth={1.8} />}
          settingId="debug-packet"
          open={packetOpen}
          onToggle={() => setPacketOpen((open) => !open)}
          onReveal={openPacket}
          onPreload={preloadDebugPacketSender}
        >
          <LazyDebugPacketSender onSendToReverse={sendToReverse} />
        </CollapsibleToolCard>
      ) : null}
      <CollapsibleToolCard
        title="Protobuf / JCE 逆向"
        desc="解码 hex 或 Base64 格式的 Protobuf 与 JCE 负载。"
        icon={<Code2 size={15} strokeWidth={1.8} />}
        settingId="reverse-tool"
        open={reverseOpen}
        onToggle={() => setReverseOpen((open) => !open)}
        onReveal={openReverse}
        onPreload={preloadReverseTool}
      >
        <LazyReverseTool externalInput={reverseSeed} />
      </CollapsibleToolCard>
      {!remote ? <DressToolsSettingCard /> : null}
      <LazyAccountEnvExport disabled={beforeLogin} />
    </div>
  );
}

function ModelUsageSection({ initialPeriod }: { initialPeriod?: '24h' }): ReactElement {
  return (
    <div className="weq-set weq-settings-model-usage">
      <SectionHeader title="API 用量" page="model-usage" />
      <LazyUsagePanel initialPeriod={initialPeriod} />
    </div>
  );
}

function AppearanceSection({
  page,
}: {
  page: 'appearance' | 'chat-messages' | 'message-display' | 'message-content' | 'chat-interaction';
}): ReactElement {
  const active = useTabActive();
  const preference = useThemeStore((state) => state.preference);
  const accent = useThemeStore((state) => state.accent);
  const nativeAccentSettings = useThemeStore((state) => state.nativeAccentSettings);
  const setPreference = useThemeStore((state) => state.setPreference);
  const setAccent = useThemeStore((state) => state.setAccent);

  // 业务开关复用电脑 AppSettings，主题等界面偏好走共享 clientState；本机仅保留启动快照。
  const settings = trpc.bootstrap.getSettings.useQuery(undefined, {
    enabled: active,
    refetchOnWindowFocus: false,
    staleTime: 0,
    refetchOnMount: 'always',
  });
  const setRenderTextMarkdown = trpc.bootstrap.setRenderTextMarkdown.useMutation();
  const setLinkPreview = trpc.bootstrap.setLinkPreview.useMutation();
  const setReadFromFirstUnread = trpc.bootstrap.setReadFromFirstUnread.useMutation();
  const setPreserveUnreadUntilRead = trpc.bootstrap.setPreserveUnreadUntilRead.useMutation();
  const setAutoFollowLatestMessages = trpc.bootstrap.setAutoFollowLatestMessages.useMutation();
  const setJumpToLatestAfterSend = trpc.bootstrap.setJumpToLatestAfterSend.useMutation();
  const setShowScrollToBottomButton = trpc.bootstrap.setShowScrollToBottomButton.useMutation();
  const utils = trpc.useUtils();
  const setDefaultMessageFont = trpc.bootstrap.setDefaultMessageFont.useMutation({
    onSuccess: (defaultMessageFont) => {
      utils.bootstrap.getSettings.setData(undefined, (data) =>
        data ? { ...data, defaultMessageFont } : data,
      );
    },
  });
  const [readingError, setReadingError] = useState<unknown>(null);
  const [textMarkdown, setTextMarkdown] = useState(false);
  const [linkPreview, setLinkPreviewDraft] = useState(
    () => settings.data?.linkPreview ?? { enabled: true, autoFetch: false, screenshot: false },
  );

  useEffect(() => {
    const enabled = settings.data?.renderTextMarkdown;
    if (typeof enabled === 'boolean') setTextMarkdown(enabled);
  }, [settings.data?.renderTextMarkdown]);

  useEffect(() => {
    const cfg = settings.data?.linkPreview;
    if (cfg) setLinkPreviewDraft(cfg);
  }, [settings.data?.linkPreview]);

  // 本地先翻转求手感，失败回滚 + 重新拉服务端值。
  async function onSetTextMarkdown(next: boolean): Promise<void> {
    const prev = textMarkdown;
    setTextMarkdown(next);
    try {
      await setRenderTextMarkdown.mutateAsync({ enabled: next });
    } catch {
      setTextMarkdown(prev);
    }
    await settings.refetch();
  }

  async function onSetLinkPreview(patch: Partial<typeof linkPreview>): Promise<void> {
    const prev = linkPreview;
    setLinkPreviewDraft({ ...prev, ...patch });
    try {
      await setLinkPreview.mutateAsync(patch);
    } catch {
      setLinkPreviewDraft(prev);
    }
    await settings.refetch();
  }

  const automaticReadingPosition = Boolean(settings.data?.readFromFirstUnread);

  function readingToggle(
    key:
      | 'readFromFirstUnread'
      | 'preserveUnreadUntilRead'
      | 'autoFollowLatestMessages'
      | 'jumpToLatestAfterSend'
      | 'showScrollToBottomButton',
    settingId: string,
    label: string,
    mutation: typeof setReadFromFirstUnread,
    options: { desc?: string; indent?: boolean; fallbackTarget?: string } = {},
  ) {
    return (
      <Row
        settingId={settingId}
        label={label}
        desc={options.desc}
        indent={options.indent}
        control={
          <span data-setting-fallback={options.fallbackTarget}>
            <Toggle
              checked={settings.data?.[key] ?? key !== 'readFromFirstUnread'}
              disabled={!settings.data || mutation.isLoading}
              onChange={(enabled) => {
                setReadingError(null);
                mutation.mutate(
                  { enabled },
                  {
                    onSuccess: () => void utils.bootstrap.getSettings.invalidate(),
                    onError: (error) => setReadingError(error),
                  },
                );
              }}
              label={label}
            />
          </span>
        }
      />
    );
  }

  return (
    <section className="weq-settings-section">
      <SectionHeader page={page} title={SETTINGS_PAGE_LABELS[page]} />

      {page === 'appearance' && (
        <>
          <DesktopOnly>
            <WindowAppearanceCard />
          </DesktopOnly>

          <Card
            icon={<Sun size={15} strokeWidth={1.8} />}
            resetId="theme-mode"
            action={<ThemeModeSwitcher value={preference} onChange={setPreference} />}
          />

          <Card
            title="主题色"
            desc={
              nativeAccentSettings
                ? undefined
                : '色相决定颜色，明度决定深浅；界面主色、描边与按钮都会跟随'
            }
            icon={<Palette size={15} strokeWidth={1.8} />}
            resetId={nativeAccentSettings ? undefined : 'theme-accent'}
          >
            {nativeAccentSettings ? (
              <button
                type="button"
                className="weq-set-btn"
                onClick={() => window.weqRemoteShell?.openMenu()}
              >
                Remote 主题色设置
              </button>
            ) : (
              <ColorPicker value={accent} onChange={setAccent} />
            )}
          </Card>

          <BackgroundAppearance />

          <ComponentAppearance />
        </>
      )}
      {page !== 'appearance' && (
        <>
          {page === 'chat-messages' && (
            <Card
              title="会话预览"
              icon={<MessagesSquare size={15} />}
              resetId="conversation-preview"
            >
              <Row
                settingId="show-conversation-preview"
                control={
                  <SharedDisplayToggle
                    name="showConversationPreview"
                    label="显示会话预览"
                    fallback={true}
                  />
                }
              />
              <BadgeSettingRow
                name="showImportantMessageMarkers"
                settingId="important-message-markers"
                label="重要消息标记"
                fallback={true}
              />
            </Card>
          )}
          {page === 'chat-messages' && (
            <Card title="列表行为" icon={<MessagesSquare size={15} />} resetId="conversation-order">
              <Row
                settingId="keep-conversation-position-on-hover"
                desc="鼠标位于会话列表内时，新消息仍正常更新，但不调整会话顺序；移出并关闭菜单后恢复排序。"
                control={
                  <SharedDisplayToggle
                    name="keepConversationPositionOnHover"
                    label="鼠标停留时保持会话位置"
                  />
                }
              />
              <Row
                settingId="close-conversation-outside-view"
                control={
                  <SharedDisplayToggle
                    name="closeConversationOutsideView"
                    label="切换视图时关闭不在新视图中的会话"
                  />
                }
              />
              <Row
                settingId="show-deleted-in-regular-view"
                desc="开启后，在常规视图中按最后消息时间显示「已删除会话」入口；关闭后仍可在视图切换器或全部会话视图中查看。"
                control={
                  <SharedDisplayToggle
                    name="showDeletedInRegularView"
                    label="在常规视图显示已删除会话入口"
                    fallback={false}
                  />
                }
              />
              <Row
                settingId="all-conversations-include-hidden"
                control={
                  <SharedDisplayToggle
                    name="allConversationsIncludeHidden"
                    label="在全部会话视图包含已隐藏会话"
                    fallback={false}
                  />
                }
              />
              <Row
                settingId="all-conversations-include-deleted"
                control={
                  <SharedDisplayToggle
                    name="allConversationsIncludeDeleted"
                    label="在全部会话视图包含已删除会话"
                    fallback={false}
                  />
                }
              />
              <Row
                settingId="interface-density"
                desc="缩小桌面端会话与联系人列表的行高和头像尺寸，一屏显示更多条目；窄屏与触屏保留适合点击的高度。"
                control={<CompactListToggle />}
              />
            </Card>
          )}
          {page === 'chat-messages' && (
            <Card title="常规视图未读角标" icon={<Bell size={15} />} resetId="conversation-markers">
              <ConversationListBadgeRows />
            </Card>
          )}
          {page === 'message-display' && (
            <>
              <Card resetId="reading" icon={<BookOpen size={15} strokeWidth={1.8} />}>
                {readingToggle(
                  'readFromFirstUnread',
                  'read-first-unread',
                  '打开会话时继续上次阅读',
                  setReadFromFirstUnread,
                  {
                    desc: '没有上次阅读位置时，显示最新消息。',
                    fallbackTarget: automaticReadingPosition
                      ? 'show-reading-position-button'
                      : 'preserve-unread-until-read',
                  },
                )}
                {automaticReadingPosition ? (
                  readingToggle(
                    'preserveUnreadUntilRead',
                    'preserve-unread-until-read',
                    '按阅读进度更新未读数',
                    setPreserveUnreadUntilRead,
                    {
                      desc: '跳过的消息仍保留为未读。',
                      indent: true,
                    },
                  )
                ) : (
                  <ReadingPositionJumpSetting />
                )}
              </Card>
              <Card
                resetId="unread-jumps"
                icon={<Bell size={15} />}
                desc="仅首次提示：切回会话时不再提示原来的目标，新目标仍会提示。"
              >
                <Row
                  settingId="unread-divider"
                  desc="在聊天时间线标出「以下为未读消息」。"
                  control={<SharedDisplayToggle name="showUnreadDivider" label="显示未读分界线" />}
                />
                <ChatJumpSettings />
              </Card>
              <Card resetId="message-browsing" icon={<MessagesSquare size={15} />}>
                {readingToggle(
                  'autoFollowLatestMessages',
                  'auto-follow-latest-messages',
                  '在底部时跟随新消息',
                  setAutoFollowLatestMessages,
                )}
                {readingToggle(
                  'jumpToLatestAfterSend',
                  'jump-latest-after-send',
                  '发送后回到最新消息',
                  setJumpToLatestAfterSend,
                )}
                {readingToggle(
                  'showScrollToBottomButton',
                  'scroll-to-bottom-button',
                  '向下浏览时显示「回到最新」按钮',
                  setShowScrollToBottomButton,
                  {
                    desc: '关闭不影响新消息提醒。',
                  },
                )}
              </Card>
              {readingError ? <InlineAlert error={readingError} compact /> : null}
              <Card resetId="missing-messages" icon={<CloudDownload size={15} />}>
                <MissingMessageSettings />
              </Card>
            </>
          )}
          {page === 'chat-interaction' && (
            <Card resetId="chat-composer" icon={<TextCursorInput size={15} />}>
              <Row
                settingId="composer-layout"
                desc="切换经典多行工具栏或单行紧凑输入框，桌面端与移动端双端生效。"
                control={<ComposerLayoutControl />}
              />
            </Card>
          )}
          {page === 'chat-interaction' && (
            <Card resetId="message-send-font" icon={<Type size={15} />}>
              <Row
                settingId="default-message-font"
                desc="仅群聊使用。私聊不支持发送个性字体。"
                control={
                  <SegmentedControl<'plain' | 'account'>
                    label="群聊默认使用的字体"
                    value={settings.data?.defaultMessageFont ?? null}
                    disabled={!settings.data || setDefaultMessageFont.isLoading}
                    onChange={(font) => setDefaultMessageFont.mutate({ font })}
                    options={[
                      { value: 'plain', label: '普通字体' },
                      { value: 'account', label: '账号使用的字体' },
                    ]}
                  />
                }
              />
              {setDefaultMessageFont.error ? (
                <InlineAlert error={setDefaultMessageFont.error} compact />
              ) : null}
            </Card>
          )}
          {page === 'chat-interaction' && (
            <Card title="表情输入" icon={<Smile size={15} />} resetId="emoji-shortcuts">
              <SlashEmojiSettings />
            </Card>
          )}
          {page === 'chat-interaction' && <TypingStatusSettingsCard />}
          {page === 'chat-interaction' && (
            <Card resetId="quote-replies" icon={<MessagesSquare size={15} />}>
              <Row
                settingId="swipe-to-quote"
                desc="在触屏上向左滑动消息，松手后引用该消息并聚焦输入框。"
                control={<SharedDisplayToggle name="swipeToQuote" label="左滑引用消息" />}
              />
              <Row
                settingId="quote-auto-mention"
                control={
                  <SharedDisplayToggle name="autoMentionOnQuote" label="群聊引用时自动 @ 对方" />
                }
              />
              <Row
                settingId="quote-backspace-remove"
                control={
                  <SharedDisplayToggle
                    name="backspaceRemovesQuote"
                    label="按退格键移除引用"
                    fallback={true}
                  />
                }
              />
              <Row
                settingId="quote-bare-reply"
                desc="引用消息且未输入正文时不自动补空格，直接发送裸引用；部分客户端（如 iOS QQ）无法渲染裸引用消息。"
                control={<SharedDisplayToggle name="sendBareReply" label="允许发送裸引用" />}
              />
            </Card>
          )}
          {page === 'message-content' && (
            <>
              <MessageDisplayOptions />
              <Card title="正文与预览" icon={<FileText size={15} />}>
                <Row
                  settingId="animate-inline-faces"
                  desc="在聊天消息中播放系统小表情的动画。关闭后优先显示静态图。"
                  control={<SharedDisplayToggle name="animateInlineFaces" label="播放小表情动画" />}
                />
                <VoiceAutoTranscribeSetting />
                <Row
                  settingId="text-markdown"
                  label="文本消息自动渲染为 Markdown"
                  desc={
                    <>
                      把普通文本消息里的 # 标题、**加粗**、代码块等语法渲染成富文本。这是 WeQ
                      自己的功能，关闭后默认显示原文，仍可右键手动选择「显示
                      Markdown」。单条消息的手动选择优先，QQ 原生 Markdown 消息不受影响。
                    </>
                  }
                  control={
                    <Toggle
                      checked={textMarkdown}
                      disabled={settings.isLoading || setRenderTextMarkdown.isLoading}
                      onChange={(next) => void onSetTextMarkdown(next)}
                      label="文本消息自动渲染为 Markdown"
                    />
                  }
                />
                <Row
                  settingId="link-preview"
                  desc="一条消息只有一个链接时，显示 QQ 已提供或本地已缓存的预览。关闭后，链接仍可点击。"
                  control={
                    <span
                      data-setting-fallback={
                        !linkPreview.enabled ? 'link-preview-auto-fetch link-screenshot' : undefined
                      }
                    >
                      <Toggle
                        checked={linkPreview.enabled}
                        disabled={settings.isLoading || setLinkPreview.isLoading}
                        onChange={(enabled) => void onSetLinkPreview({ enabled })}
                        label="链接预览卡片"
                      />
                    </span>
                  }
                />
                {linkPreview.enabled ? (
                  <Row
                    settingId="link-preview-auto-fetch"
                    indent
                    desc="允许在浏览消息时访问链接或封面地址，补齐本地缺失的标题、简介和图片。"
                    control={
                      <span
                        data-setting-fallback={
                          !linkPreview.autoFetch ? 'link-screenshot' : undefined
                        }
                      >
                        <Toggle
                          checked={linkPreview.autoFetch}
                          disabled={settings.isLoading || setLinkPreview.isLoading}
                          onChange={(autoFetch) => void onSetLinkPreview({ autoFetch })}
                          label="自动联网补全链接预览"
                        />
                      </span>
                    }
                  />
                ) : null}
                {linkPreview.enabled && linkPreview.autoFetch ? (
                  <Row
                    settingId="link-screenshot"
                    indent
                    desc="联网补全时，如果网页没有封面图，可在隔离窗口中打开网页并截取首屏。"
                    control={
                      <Toggle
                        checked={linkPreview.screenshot}
                        disabled={settings.isLoading || setLinkPreview.isLoading}
                        onChange={(screenshot) => void onSetLinkPreview({ screenshot })}
                        label="无封面时网页截图"
                      />
                    }
                  />
                ) : null}
              </Card>
            </>
          )}
        </>
      )}
    </section>
  );
}

const COMPOSER_LAYOUT_OPTIONS = [
  { value: 'classic', label: '经典' },
  { value: 'compact', label: '单行紧凑' },
] as const satisfies readonly { value: ComposerLayout; label: string }[];

function ComposerLayoutControl() {
  const compact = useMobileWebLayout();
  const value = usePreferenceValue('composerLayout');
  return compact ? (
    <FormSelect
      className="weq-set-input weq-chat-jump-select"
      aria-label="输入框形态"
      value={value}
      onChange={(event) => {
        const option = COMPOSER_LAYOUT_OPTIONS.find((entry) => entry.value === event.target.value);
        if (option) void changePreference('composerLayout', option.value);
      }}
    >
      {COMPOSER_LAYOUT_OPTIONS.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </FormSelect>
  ) : (
    <SegmentedControl<ComposerLayout>
      label="输入框形态"
      options={COMPOSER_LAYOUT_OPTIONS}
      value={value}
      onChange={(next) => void changePreference('composerLayout', next)}
    />
  );
}

function ThemeModeSwitcher({
  value,
  onChange,
}: {
  value: ThemePreference;
  onChange: (next: ThemePreference) => void;
}) {
  const options: Array<{ value: ThemePreference; label: ReactNode; title: string }> = [
    {
      value: 'light',
      label: (
        <span className="weq-set-seg-label">
          <Sun size={14} aria-hidden />
          浅色
        </span>
      ),
      title: '浅色',
    },
    {
      value: 'dark',
      label: (
        <span className="weq-set-seg-label">
          <Moon size={14} aria-hidden />
          深色
        </span>
      ),
      title: '深色',
    },
    {
      value: 'system',
      label: (
        <span className="weq-set-seg-label">
          <Monitor size={14} aria-hidden />
          跟随系统
        </span>
      ),
      title: '跟随系统',
    },
  ];

  return (
    <SegmentedControl<ThemePreference>
      label="主题模式"
      value={value}
      options={options}
      onChange={onChange}
    />
  );
}

/* ──────────────────────────────────────────────────────────────────────
 * 主题色调色器（色相条 + 明度条 + Hex 输入 + 预设快捷色）。
 * 主色存为自由 hex，空值回落到内置 --weq-accent。
 * ──────────────────────────────────────────────────────────────────── */

type Hsl = { h: number; s: number; l: number };

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function hexToHsl(input: string): Hsl | null {
  const hex = normalizeHex(input);
  if (!hex) return null;
  const r = parseInt(hex.slice(1, 3), 16) / 255;
  const g = parseInt(hex.slice(3, 5), 16) / 255;
  const b = parseInt(hex.slice(5, 7), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  const l = (max + min) / 2;
  let h = 0;
  let s = 0;
  if (delta !== 0) {
    s = l > 0.5 ? delta / (2 - max - min) : delta / (max + min);
    if (max === r) h = ((g - b) / delta) % 6;
    else if (max === g) h = (b - r) / delta + 2;
    else h = (r - g) / delta + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  return { h, s, l };
}

function hslToHex(h: number, s: number, l: number): string {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const hp = (((h % 360) + 360) % 360) / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  let r = 0;
  let g = 0;
  let b = 0;
  if (hp >= 0 && hp < 1) [r, g, b] = [c, x, 0];
  else if (hp < 2) [r, g, b] = [x, c, 0];
  else if (hp < 3) [r, g, b] = [0, c, x];
  else if (hp < 4) [r, g, b] = [0, x, c];
  else if (hp < 5) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  const m = l - c / 2;
  const toHex = (v: number) =>
    Math.round((v + m) * 255)
      .toString(16)
      .padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

/** Track a horizontal drag on a bar; reports fraction 0..1 on down + move. */
function trackBar(
  event: ReactPointerEvent<HTMLDivElement>,
  onFraction: (fraction: number) => void,
): void {
  const rect = event.currentTarget.getBoundingClientRect();
  const compute = (clientX: number) => clamp01((clientX - rect.left) / rect.width);
  onFraction(compute(event.clientX));
  const move = (ev: PointerEvent) => onFraction(compute(ev.clientX));
  const up = () => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
}

// Lightness slider maps fraction 0..1 onto this readable band (avoids near
// black / near white accents that wash the UI out).
const LIGHT_MIN = 0.16;
const LIGHT_SPAN = 0.66;

function ColorPicker({
  value,
  onChange,
}: {
  value: string;
  onChange: (hex: string) => void;
}): ReactElement {
  const effective = value || DEFAULT_ACCENT;
  const hsl = hexToHsl(effective) ?? hexToHsl(DEFAULT_ACCENT)!;
  // Use a confident saturation when the hue strip drives the color so dragging
  // never produces a muddy accent; honor the picked saturation otherwise.
  const sat = Math.max(hsl.s, 0.5);

  const [hexDraft, setHexDraft] = useState(effective);
  useEffect(() => setHexDraft(effective), [effective]);

  const huePct = (hsl.h / 360) * 100;
  const lightFraction = clamp01((hsl.l - LIGHT_MIN) / LIGHT_SPAN);

  const pickHue = (fraction: number) => onChange(hslToHex(fraction * 360, sat, hsl.l));
  const pickLight = (fraction: number) =>
    onChange(hslToHex(hsl.h, sat, LIGHT_MIN + fraction * LIGHT_SPAN));

  const lightGradient = `linear-gradient(to right, ${hslToHex(hsl.h, sat, LIGHT_MIN)}, ${hslToHex(
    hsl.h,
    sat,
    0.5,
  )}, ${hslToHex(hsl.h, sat, LIGHT_MIN + LIGHT_SPAN)})`;

  const commitHex = (raw: string) => {
    const hex = normalizeHex(raw);
    if (hex) onChange(hex);
    else setHexDraft(effective);
  };

  return (
    <div className="weq-settings-colorpicker">
      <div className="weq-cp-preview" style={{ ['--weq-cp-color' as string]: effective }}>
        <span className="weq-cp-preview-dot" />
        <span className="weq-cp-preview-label">当前主色</span>
        <span className="weq-cp-preview-hex">{effective.toUpperCase()}</span>
      </div>

      <div className="weq-cp-bar-row">
        <span className="weq-cp-bar-label">色相</span>
        <div
          className="weq-cp-bar weq-cp-hue"
          role="slider"
          aria-label="色相"
          aria-valuemin={0}
          aria-valuemax={360}
          aria-valuenow={Math.round(hsl.h)}
          onPointerDown={(e) => trackBar(e, pickHue)}
        >
          <span className="weq-cp-thumb" style={{ left: `${huePct}%` }} />
        </div>
        <span className="weq-cp-bar-value">
          {<span className="weq-number weq-number-inherit">{Math.round(hsl.h)}</span>}°
        </span>
      </div>

      <div className="weq-cp-bar-row">
        <span className="weq-cp-bar-label">明度</span>
        <div
          className="weq-cp-bar weq-cp-light"
          role="slider"
          aria-label="明度"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(lightFraction * 100)}
          style={{ background: lightGradient }}
          onPointerDown={(e) => trackBar(e, pickLight)}
        >
          <span className="weq-cp-thumb" style={{ left: `${lightFraction * 100}%` }} />
        </div>
        <span className="weq-cp-bar-value">
          {<span className="weq-number weq-number-inherit">{Math.round(hsl.l * 100)}</span>}%
        </span>
      </div>

      <div className="weq-cp-row">
        <label className="weq-cp-hex">
          <span>#</span>
          <input
            value={hexDraft.replace(/^#/, '')}
            spellCheck={false}
            maxLength={7}
            onChange={(e) => setHexDraft(e.target.value)}
            onBlur={(e) => commitHex(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') commitHex((e.target as HTMLInputElement).value);
            }}
            aria-label="主色十六进制值"
          />
        </label>
        <div className="weq-cp-presets" role="group" aria-label="预设主色">
          {ACCENT_PRESETS.map((swatch) => {
            const active = effective.toLowerCase() === swatch.toLowerCase();
            return (
              <button
                key={swatch}
                type="button"
                className={`weq-cp-swatch${active ? ' is-active' : ''}`}
                style={{ ['--weq-swatch-color' as string]: swatch }}
                onClick={() => onChange(swatch)}
                title={swatch}
                aria-label={swatch}
              >
                {active ? <Check size={12} /> : null}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
