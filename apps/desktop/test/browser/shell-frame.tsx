import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createRoot } from 'react-dom/client';
import { useState, type CSSProperties } from 'react';
import { Plug, ShieldAlert } from 'lucide-react';
import { SidebarResizeHandle } from '../../src/renderer/src/im-template/template/sidebarResizeHandle';
import { AppRail } from '../../src/renderer/src/im-template/template/rail';
import { TitleBar } from '../../src/renderer/src/im-template/template/TitleBar';
import { TitleBarSearch } from '../../src/renderer/src/components/TitleBarSearch';
import { HoverTooltip } from '../../src/renderer/src/components/HoverTooltip';
import { ChatHome } from '../../src/renderer/src/views/ChatHome';
import { ensureThemeInitialized, useThemeStore } from '../../src/renderer/src/state/theme';
import { useViewState } from '../../src/renderer/src/state/view';
import { useRestrictedMode } from '../../src/renderer/src/state/restrictedMode';
import '../../src/renderer/src/styles/index.css';
import '../../src/renderer/src/styles/rail-navigation.css';
import '../../src/renderer/src/styles/titlebar-search.css';
import '../../src/renderer/src/styles/workspace-tools.css';
import '../../src/renderer/src/styles/home-layout.css';
import '../../src/renderer/src/styles/settings-controls.css';
import '../../src/renderer/src/styles/group-sidebar-sections.css';

const baseUser = {
  id: 'fixture',
  uid: 'u_self',
  identityValue: '10001',
  username: '合成账号',
  displayName: '合成账号',
  avatarUrl: null,
  signature: '一段用于检查标题栏省略效果的合成个性签名',
};

ensureThemeInitialized();
useViewState.getState().setOpenedUin('10001');
useThemeStore.getState().setPreference('light');

const chromeListeners = new Set<
  (value: { controls: 'native' | 'windows'; maximized: boolean; fullscreen: boolean }) => void
>();
let chromeState: { controls: 'native' | 'windows'; maximized: boolean; fullscreen: boolean } = {
  controls: 'native',
  maximized: false,
  fullscreen: false,
};
Object.assign(window, {
  weq: {
    windowChrome: {
      getSnapshot: () => chromeState,
      onChange: (
        listener: (value: {
          controls: 'native' | 'windows';
          maximized: boolean;
          fullscreen: boolean;
        }) => void,
      ) => {
        chromeListeners.add(listener);
        return () => chromeListeners.delete(listener);
      },
    },
  },
});

const qa = {
  theme: useThemeStore,
  view: useViewState,
  restricted: useRestrictedMode,
  widths: [] as number[],
  setGroupChat: (_enabled: boolean) => {},
  setStatusBadges: (_enabled: boolean) => {},
  setSignature: (_signature: string) => {},
  setWindowControls: (controls: 'native' | 'windows') => {
    chromeState = { ...chromeState, controls };
    for (const listener of chromeListeners) listener(chromeState);
  },
};
Object.assign(window, { shellQa: qa });

const queryClient = new QueryClient();
const view = 'messages' as const;

function ShellFrameHarness() {
  const [groupChat, setGroupChat] = useState(false);
  const [statusBadges, setStatusBadges] = useState(false);
  const [signature, setSignature] = useState(baseUser.signature);
  const user = { ...baseUser, signature };
  qa.setGroupChat = setGroupChat;
  qa.setStatusBadges = setStatusBadges;
  qa.setSignature = setSignature;
  const statusIndicators = statusBadges ? (
    <>
      <button
        type="button"
        className="weq-set-status-badge weq-title-status-indicator weq-ar-trigger-indicator"
        data-tone="warning"
        title="防撤回待处理"
      >
        <ShieldAlert size={15} aria-hidden />
        <span>防撤回待处理</span>
      </button>
      <button
        type="button"
        className="weq-set-status-badge weq-title-status-indicator"
        data-tone="warning"
        title="API 待配置"
      >
        <Plug size={15} aria-hidden />
        <span>API 待配置</span>
      </button>
    </>
  ) : undefined;
  return (
    <QueryClientProvider client={queryClient}>
      <div
        className="app-shell-root is-mac is-desktop-shell"
        style={{ height: '100dvh', '--sidebar-width': '280px' } as CSSProperties}
      >
        <TitleBar
          user={user}
          homeActive
          onGoHome={() => {}}
          statusIndicators={statusIndicators}
          search={<TitleBarSearch persistent query="" onQueryChange={() => {}} />}
        />
        <div className="app-shell">
          <AppRail
            hideAvatar
            user={user}
            view={view}
            onViewChange={() => {}}
            onOpenSettings={() => {}}
            onOpenCollection={() => {}}
            onOpenDressUp={() => {}}
            onOpenProfile={() => {}}
            onOpenAbout={() => {}}
            onOpenInvite={() => {}}
            onOpenWonderfulTools={() => {}}
            onOpenAntiRecall={() => {}}
            onOpenDbRepair={() => {}}
            onOpenQzoneAlbum={() => {}}
            messageBadgeCount={128}
            contactBadgeCount={2}
            mailBadgeCount={3}
          />
          <aside className="sidebar">
            <div className="sidebar-header">
              <button className="weq-rail-button" type="button" title="搜索" aria-label="搜索">
                <span className="rail-tab-icon" />
              </button>
            </div>
            <div className="sidebar-body">
              <div className="conversation-row">
                <span>合成测试群 4</span>
              </div>
            </div>
          </aside>
          <SidebarResizeHandle
            width={280}
            onWidthChange={(value) => {
              qa.widths.push(value);
            }}
          />
          <main className="chat-main">
            {groupChat ? (
              <div className="chat-pane with-group-info">
                <header className="chat-header">
                  <strong>合成测试群 4</strong>
                </header>
                <div className="message-scroll" />
                <div className="composer" />
                <aside className="group-info-panel weq-group-sections">
                  <div className="weq-group-summary">
                    <button type="button">
                      <strong>公告</strong>
                      <span className="weq-group-summary-text">合成测试公告</span>
                    </button>
                  </div>
                </aside>
              </div>
            ) : (
              <ChatHome nickname="合成账号" />
            )}
          </main>
        </div>
      </div>
      <HoverTooltip />
    </QueryClientProvider>
  );
}

createRoot(document.getElementById('root')!).render(<ShellFrameHarness />);
