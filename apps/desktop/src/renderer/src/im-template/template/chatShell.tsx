// @ts-nocheck
import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { PanelLeftOpen, Plug, ShieldAlert } from 'lucide-react';
import { useMobileWebLayout, useMobileWebViewport } from '../../hooks/useMobileWebViewport';
import type { ShellNavigation } from './shellController';
import { TitleBarSearch } from '../../components/TitleBarSearch';
import { WeatherMenu } from '../../components/WeatherMenu';
import {
  useWorkspaceMainPageOpen,
  useWorkspacePageOpen,
  useWorkspaceSidecarOpen,
  useWorkspaceMobilePage,
} from '../../components/WorkspacePages.shared';
import { cn } from './classNames';
import type { NavigationTool } from '../../lib/appNavigation';
import { usePreferenceValue } from '../../lib/clientPreferences';
import { AppRail } from './rail';
import { SidebarHeader, SidebarResizeHandle } from './sidebar';
import { TitleBar } from './TitleBar';
import { IS_MAC, IS_WEB } from '../../lib/target.shared';
import { MobileWebNavigation } from '../../components/MobileWebNavigation';
import { MobileNavigationRuntime } from '../../components/MobileNavigationRuntime';
import { mobileRootTab, type MobileRootTab } from '../../lib/mobileRootTransition';
import { MobileSidebarPages } from '../../components/MobileSidebarPages';
import { RemoteShellMenuButton } from '../../components/RemoteShellMenus';
import type { ContactNoticeView, ContactTab, MainView, SettingsTab, User } from './types';
import type { ProfileGroup } from '../../lib/profileNavigation';
import { useAntiRecallTriggerNotice } from '../../lib/antiRecallStatus';
import { antiRecallStateLabels } from '../../../../shared/anti_recall_status';
import '../../styles/settings-controls.css';
import '../../styles/anti-recall-settings.css';

export function ChatShell({
  user,
  selfProfileGroup,
  view,
  query,
  contactTab,
  activeNotice,
  activeOnlineStatus = false,
  sidebarWidth,
  sidebarCollapsed = false,
  onToggleSidebar,
  mainOpen,
  messageBadgeCount,
  onMessageBadgeClick,
  messageBadgeActionLabel,
  contactBadgeCount,
  mailBadgeCount,
  mailBadgePending,
  showTools = true,
  railFooterContent,
  friendNoticeCount,
  groupNoticeCount,
  searchPanel,
  regexSearch,
  onRegexSearch,
  onSearchFocus,
  onSearchDismiss,
  sidebarContent,
  mainContent,
  children,
  onViewChange,
  onOpenSettings,
  onOpenMainNavSettings,
  onOpenCollection,
  onOpenDressUp,
  onOpenTool,
  onOpenProfile,
  onOpenAbout,
  onOpenInvite,
  onOpenWonderfulTools,
  onOpenAntiRecall,
  apiPending = false,
  onOpenApiSettings,
  onOpenDbRepair,
  onOpenQzoneAlbum,
  onQueryChange,
  onOpenNotices,
  onOpenFriendNotices,
  onOpenGroupNotices,
  onOpenOnlineOverview,
  onContactTabChange,
  onRefreshContacts,
  refreshingContacts,
  onSidebarWidthChange,
  showHome = true,
}: {
  user: User;
  selfProfileGroup?: ProfileGroup;
  view: MainView;
  query: string;
  contactTab: ContactTab;
  activeNotice: ContactNoticeView | null;
  activeOnlineStatus?: boolean;
  sidebarWidth: number;
  sidebarCollapsed?: boolean;
  onToggleSidebar?: () => void;
  mainOpen: boolean;
  messageBadgeCount: number;
  onMessageBadgeClick?: () => void;
  messageBadgeActionLabel?: string;
  contactBadgeCount: number;
  mailBadgeCount?: number;
  mailBadgePending?: boolean;
  showTools?: boolean;
  railFooterContent?: ReactNode;
  friendNoticeCount: number;
  groupNoticeCount: number;
  /** 搜索框下方的浮层（统一搜索下拉 / 最近搜索）。 */
  searchPanel?: ReactNode;
  regexSearch?: boolean;
  onRegexSearch?: (enabled: boolean) => void;
  onSearchFocus?: () => void;
  onSearchDismiss?: () => void;
  sidebarContent: ReactNode | ((view: MainView) => ReactNode);
  mainContent: ReactNode;
  children?: ReactNode;
  onViewChange: (view: MainView, navigation?: ShellNavigation) => void;
  onOpenSettings: (tab?: SettingsTab) => void;
  onOpenMainNavSettings?: () => void;
  onOpenCollection: () => void;
  onOpenDressUp: () => void;
  onOpenTool?: (tool: NavigationTool | 'composition') => void;
  onOpenProfile: () => void;
  onOpenAbout: () => void;
  onOpenInvite: () => void;
  onOpenWonderfulTools: () => void;
  onOpenAntiRecall: () => void;
  apiPending?: boolean;
  onOpenApiSettings?: () => void;
  onOpenDbRepair: () => void;
  onOpenQzoneAlbum: () => void;
  onQueryChange: (query: string) => void;
  onOpenNotices?: () => void;
  onOpenFriendNotices?: () => void;
  onOpenGroupNotices?: () => void;
  onOpenOnlineOverview?: () => void;
  onContactTabChange?: (tab: ContactTab) => void;
  onRefreshContacts?: () => void;
  refreshingContacts?: boolean;
  onSidebarWidthChange: (width: number) => void;
  showHome?: boolean;
}) {
  const pageOpen = useWorkspacePageOpen();
  const mobilePage = useWorkspaceMobilePage();
  const showGlobalSearch = usePreferenceValue('showGlobalSearch');
  const root = useRef<HTMLDivElement>(null);
  const shellRef = useRef<HTMLDivElement>(null);
  const sidebarBodyRef = useRef<HTMLDivElement>(null);
  const mainRef = useRef<HTMLElement>(null);
  const singleColumn = useMobileWebLayout();
  const sharedShell = IS_WEB || singleColumn;
  useMobileWebViewport(root, sharedShell);
  const mainPageOpen = useWorkspaceMainPageOpen();
  const sidecarOpen = useWorkspaceSidecarOpen();
  const currentRootTab = mobileRootTab(view);
  const [lastRootTab, setLastRootTab] = useState<MobileRootTab>(currentRootTab ?? 'more');
  if (currentRootTab && currentRootTab !== lastRootTab) setLastRootTab(currentRootTab);
  const sidebarHidden =
    !singleColumn && (sidebarWidth <= 0 || mainPageOpen || (view === 'messages' && sidecarOpen));
  const shellStyle = {
    '--sidebar-width': `${sidebarHidden ? 0 : sidebarWidth}px`,
  } as CSSProperties;
  const mobileDetail =
    !mobilePage &&
    (pageOpen || view === 'settings' || ((view === 'messages' || view === 'contacts') && mainOpen));
  const mobileWorkspace =
    Boolean(mobilePage) ||
    (view !== 'messages' && view !== 'contacts' && view !== 'tools' && view !== 'more');
  const chatMainOffscreen = singleColumn && !mobileDetail && !mobileWorkspace;
  const rootTab = singleColumn ? currentRootTab : undefined;
  const effectiveRootTab: MobileRootTab | undefined = singleColumn
    ? (currentRootTab ?? lastRootTab)
    : undefined;
  const sidebarUnderlayKey =
    effectiveRootTab === 'messages' || effectiveRootTab === 'contacts'
      ? effectiveRootTab
      : undefined;
  const moreUnderlay = Boolean(
    singleColumn && effectiveRootTab === 'more' && (mobileDetail || mobileWorkspace),
  );
  const mobileBaseHasContent =
    view === 'messages' || view === 'contacts' ? mainOpen : view !== 'more' && view !== 'tools';
  const focusVisibleShellTarget = () => {
    const target =
      root.current?.querySelector<HTMLElement>(
        '.weq-mobile-navigation:not([inert]) :is(button, input, a[href], [tabindex]:not([tabindex="-1"])), .app-shell > .sidebar:not([inert]):not([hidden]) :is(button, input, a[href], [tabindex]:not([tabindex="-1"]))',
      ) ?? null;
    target?.focus({ preventScroll: true });
  };
  useLayoutEffect(() => {
    if (!chatMainOffscreen) return;
    const main = mainRef.current;
    const active = main?.ownerDocument.activeElement;
    if (main && active instanceof HTMLElement && main.contains(active)) {
      active.blur();
    }
  }, [chatMainOffscreen]);
  const triggerNotice = useAntiRecallTriggerNotice();
  const antiRecallIndicator = triggerNotice && (
    <button
      type="button"
      className="weq-set-status-badge weq-title-status-indicator weq-ar-trigger-indicator"
      data-tone="warning"
      title={`防撤回：${antiRecallStateLabels[triggerNotice.state]}`}
      aria-label={`防撤回：${antiRecallStateLabels[triggerNotice.state]}，打开设置`}
      onClick={onOpenAntiRecall}
    >
      <ShieldAlert size={15} aria-hidden />
      <span>防撤回待处理</span>
    </button>
  );
  const statusIndicators = (
    <>
      {antiRecallIndicator}
      {apiPending ? (
        <button
          type="button"
          className="weq-set-status-badge weq-title-status-indicator"
          data-tone="warning"
          title="打开 API 配置"
          aria-label="API 待配置，打开设置"
          onClick={onOpenApiSettings}
        >
          <Plug size={15} aria-hidden />
          <span>API 待配置</span>
        </button>
      ) : null}
    </>
  );
  const renderSidebarHeader = (page: MainView, preview = false) => (
    <SidebarHeader
      user={user}
      showSearch={false}
      view={page}
      query={query}
      onQueryChange={onQueryChange}
      onOpenProfile={onOpenProfile}
      onOpenNotices={onOpenNotices}
      onOpenFriendNotices={onOpenFriendNotices}
      onOpenGroupNotices={onOpenGroupNotices}
      onOpenOnlineOverview={onOpenOnlineOverview}
      contactTab={contactTab}
      onContactTabChange={onContactTabChange}
      onRefreshContacts={onRefreshContacts}
      refreshingContacts={refreshingContacts}
      activeNotice={activeNotice}
      activeOnlineStatus={activeOnlineStatus}
      searchPanel={preview ? undefined : searchPanel}
      onSearchFocus={onSearchFocus}
      friendNoticeCount={friendNoticeCount}
      groupNoticeCount={groupNoticeCount}
    />
  );

  const renderSidebar = (page: MainView, active: boolean, body: ReactNode) => {
    const isRootSidebar = page === 'messages' || page === 'contacts';
    const isUnderlay = Boolean(
      singleColumn &&
        isRootSidebar &&
        page === sidebarUnderlayKey &&
        (mobileDetail || mobileWorkspace),
    );
    return (
      <aside
        hidden={
          sidebarHidden ||
          (singleColumn ? !isRootSidebar || (!active && !rootTab && !isUnderlay) : !active)
        }
        data-mobile-root-page={singleColumn && isRootSidebar ? page : undefined}
        data-mobile-underlay={isUnderlay ? 'true' : undefined}
        inert={!active || isUnderlay}
        aria-hidden={mobileDetail || (singleColumn && !active) || undefined}
        className={cn(
          'sidebar',
          page === 'contacts' && 'is-contacts-view',
          view === 'home' && 'is-home-view',
          view === 'agentlab' && 'is-agentlab-view',
          view === 'cache' && 'is-cache-view',
          view === 'qzone' && 'is-qzone-view',
          view === 'mail' && 'is-mail-view',
          view === 'channel' && 'is-channel-view',
        )}
      >
        {renderSidebarHeader(page, !active)}
        <div
          ref={active ? sidebarBodyRef : undefined}
          className={cn('sidebar-body', view === 'agentlab' && 'is-agentlab-sidebar')}
        >
          {body}
        </div>
      </aside>
    );
  };

  return (
    <div
      ref={root}
      className={cn(
        'app-shell-root',
        IS_MAC && 'is-mac',
        !IS_WEB && 'is-desktop-shell',
        sharedShell && 'weq-web-shell',
      )}
      data-mobile-detail={mobileDetail || undefined}
      data-mobile-workspace={mobileWorkspace || undefined}
      data-mobile-base-empty={singleColumn && !mobileBaseHasContent ? 'true' : undefined}
      data-mobile-root-view={view}
      data-weq-diagnostic-view={import.meta.env.DEV ? view : undefined}
    >
      <TitleBar
        user={user}
        group={selfProfileGroup}
        windowOnly={!IS_WEB && singleColumn}
        leadingActions={
          !singleColumn &&
          sidebarCollapsed &&
          onToggleSidebar &&
          !mainPageOpen &&
          !(view === 'messages' && sidecarOpen) &&
          (view === 'messages' || view === 'contacts') ? (
            <button
              type="button"
              className="weq-sidebar-expand-btn"
              title={`展开侧边栏（${IS_MAC ? '⌘\\' : 'Ctrl+\\'}）`}
              aria-label="展开侧边栏"
              aria-keyshortcuts={IS_MAC ? 'Meta+\\' : 'Control+\\'}
              onClick={onToggleSidebar}
            >
              <PanelLeftOpen size={15} aria-hidden />
              <span>展开侧边栏</span>
            </button>
          ) : undefined
        }
        statusIndicators={!singleColumn ? statusIndicators : undefined}
        weather={!singleColumn ? <WeatherMenu /> : undefined}
        search={
          <TitleBarSearch
            regexSearch={regexSearch}
            onRegexSearch={onRegexSearch}
            persistent={showGlobalSearch}
            hiddenTrigger={!showGlobalSearch}
            query={query}
            onQueryChange={onQueryChange}
            onSearchFocus={onSearchFocus}
            onSearchDismiss={onSearchDismiss}
            results={searchPanel}
          />
        }
        trailing={!singleColumn && <RemoteShellMenuButton />}
      />
      {sharedShell && <MobileNavigationRuntime root={root} />}
      {sharedShell && (
        <MobileWebNavigation
          pagerRef={typeof sidebarContent === 'function' ? shellRef : undefined}
          regexSearch={regexSearch}
          onRegexSearch={onRegexSearch}
          user={user}
          selfProfileGroup={selfProfileGroup}
          view={view}
          showHome={showHome}
          hidden={mobileDetail}
          moreUnderlay={moreUnderlay}
          query={query}
          onQueryChange={onQueryChange}
          onSearchFocus={onSearchFocus}
          onSearchDismiss={onSearchDismiss}
          searchPanel={searchPanel}
          statusIndicators={singleColumn ? statusIndicators : undefined}
          messageBadgeCount={messageBadgeCount}
          onMessageBadgeClick={onMessageBadgeClick}
          contactBadgeCount={contactBadgeCount}
          mailBadgeCount={mailBadgeCount}
          mailBadgePending={mailBadgePending}
          onViewChange={onViewChange}
          onOpenSettings={onOpenSettings}
          onOpenDressUp={onOpenDressUp}
          onOpenCollection={onOpenCollection}
        />
      )}
      <div
        ref={shellRef}
        className={cn('app-shell', view === 'tools' && 'app-shell-tools')}
        data-mobile-root-stack={Boolean(rootTab || sidebarUnderlayKey) || undefined}
        data-sidebar-hidden={sidebarHidden || undefined}
        style={shellStyle}
      >
        <AppRail
          user={user}
          view={view}
          showHome={showHome}
          onViewChange={onViewChange}
          onOpenSettings={onOpenSettings}
          onOpenMainNavSettings={onOpenMainNavSettings}
          onOpenCollection={onOpenCollection}
          onOpenDressUp={onOpenDressUp}
          onOpenTool={onOpenTool}
          onOpenProfile={onOpenProfile}
          onOpenAbout={onOpenAbout}
          onOpenInvite={onOpenInvite}
          onOpenWonderfulTools={onOpenWonderfulTools}
          onOpenAntiRecall={onOpenAntiRecall}
          onOpenDbRepair={onOpenDbRepair}
          onOpenQzoneAlbum={onOpenQzoneAlbum}
          messageBadgeCount={messageBadgeCount}
          onMessageBadgeClick={onMessageBadgeClick}
          messageBadgeActionLabel={messageBadgeActionLabel}
          contactBadgeCount={contactBadgeCount}
          mailBadgeCount={mailBadgeCount}
          mailBadgePending={mailBadgePending}
          showTools={showTools}
          footerContent={railFooterContent}
          hideAvatar={true}
        />
        {typeof sidebarContent === 'function' ? (
          <MobileSidebarPages
            key={user.identityValue}
            activeKey={view}
            underlayKey={sidebarUnderlayKey}
            renderPage={sidebarContent}
            renderFrame={renderSidebar}
          />
        ) : (
          renderSidebar(view, true, sidebarContent)
        )}
        {!sidebarHidden && (
          <SidebarResizeHandle width={sidebarWidth} onWidthChange={onSidebarWidthChange} />
        )}
        <main
          ref={mainRef}
          className={cn('chat-main', (mainOpen || pageOpen) && 'chat-main-open')}
          data-mobile-offscreen={chatMainOffscreen || undefined}
          data-workspace-surface={mainPageOpen || sidecarOpen || undefined}
          onFocusCapture={(event) => {
            if (!chatMainOffscreen) return;
            if (event.target instanceof HTMLElement) {
              event.target.blur();
              focusVisibleShellTarget();
            }
          }}
        >
          {mainContent}
        </main>
      </div>
      {children}
    </div>
  );
}
