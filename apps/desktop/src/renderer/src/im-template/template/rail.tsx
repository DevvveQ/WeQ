// @ts-nocheck
import { HouseIcon } from '@phosphor-icons/react/dist/csr/House';
import { ChatCircleDotsIcon } from '@phosphor-icons/react/dist/csr/ChatCircleDots';
import { UsersIcon } from '@phosphor-icons/react/dist/csr/Users';
import { HashIcon } from '@phosphor-icons/react/dist/csr/Hash';
import { EnvelopeSimpleIcon } from '@phosphor-icons/react/dist/csr/EnvelopeSimple';
import { BookmarkSimpleIcon } from '@phosphor-icons/react/dist/csr/BookmarkSimple';
import { PaletteIcon } from '@phosphor-icons/react/dist/csr/Palette';
import { ChartBarIcon } from '@phosphor-icons/react/dist/csr/ChartBar';
import { CalendarDotsIcon } from '@phosphor-icons/react/dist/csr/CalendarDots';
import { SquaresFourIcon } from '@phosphor-icons/react/dist/csr/SquaresFour';
import { GearSixIcon } from '@phosphor-icons/react/dist/csr/GearSix';
import { ArrowDownToLine, ArrowUpToLine, EyeOff, FolderInput } from 'lucide-react';
import { SETTINGS_PAGE_ICONS } from '../../components/settings/pageIcons.shared';

const MainNavigationIcon = SETTINGS_PAGE_ICONS['main-navigation'];
import { Fragment, useCallback, useEffect, useId, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react';
import {
  canPlaceInZone,
  isMainNavigationItemId,
  isMainNavigationVisible,
  moveMainNavigationItem,
  type MainNavigationItemId,
  type MainNavigationZone,
} from '@weq/service/main-navigation';
import { useThemeStore } from '../../state/theme';
import { cn } from './classNames';
import { Avatar } from './primitives';
import type { MainView, SettingsTab, User } from './types';
import { displayUserName } from './user';
import '../../styles/rail-navigation.css';
import { OverlayLayer } from '../../components/OverlayLayer';
import type { OverlayAnchor } from '../../lib/overlayAnchor.shared';
import { useWorkspaceMainPageOpen } from '../../components/WorkspacePages.shared';
import { preloadWorkspace } from '../../components/lazyWorkspaces.shared';
import { ReminderCount, ReminderDot } from '../../components/ReminderBadge';
import { useWorkspaceSettingsBadge } from '../../hooks/useWorkspaceEntryBadges';
import {
  APP_NAVIGATION,
  activateNavigation,
  railBottomEntries,
  railTopEntries,
  resolveMainNavigationLayout,
  type AppNavigationEntry,
  type NavigationTool,
} from '../../lib/appNavigation';
import { changePreference, usePreferenceValue } from '../../lib/clientPreferences';
import { client } from '../../trpc/client';
import {
  TIME_MACHINE_ALLOWED_VIEWS,
  isTimeMachineAllowedView,
  useTimeMachineStore,
} from '../../state/timeMachine';

const QZONE_STAR_PATH =
  'M11.525 2.295a.53.53 0 0 1 .95 0l2.31 4.679a2.123 2.123 0 0 0 1.595 1.16l5.166.756a.53.53 0 0 1 .294.904l-3.736 3.638a2.123 2.123 0 0 0-.611 1.878l.882 5.14a.53.53 0 0 1-.771.56l-4.618-2.428a2.122 2.122 0 0 0-1.973 0L6.396 21.01a.53.53 0 0 1-.77-.56l.881-5.139a2.122 2.122 0 0 0-.611-1.879L2.16 9.795a.53.53 0 0 1 .294-.906l5.165-.755a2.122 2.122 0 0 0 1.597-1.16z';
const QZONE_Z_PATH = 'M8.7 10.6h6.4L9 15.1h6.5';

function QzoneRailIcon({
  size = 24,
  weight = 'regular',
  strokeWidth = 1.5,
  ...rest
}: {
  size?: number;
  weight?: 'regular' | 'fill';
  strokeWidth?: number;
  'data-rail-weight'?: string;
  'aria-hidden'?: boolean;
}) {
  const maskId = useId();
  if (weight === 'fill') {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" focusable="false" {...rest}>
        <defs>
          <mask id={maskId}>
            <rect width="24" height="24" fill="#fff" />
            <path
              d={QZONE_Z_PATH}
              fill="none"
              stroke="#000"
              strokeWidth={2}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </mask>
        </defs>
        <path
          d={QZONE_STAR_PATH}
          fill="currentColor"
          stroke="currentColor"
          strokeWidth={0.8}
          strokeLinejoin="round"
          mask={`url(#${maskId})`}
        />
      </svg>
    );
  }
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      focusable="false"
      {...rest}
    >
      <path d={QZONE_STAR_PATH} />
      <path d={QZONE_Z_PATH} />
    </svg>
  );
}

// 主导航有独立的轮廓 / 实心状态。
const railGlyphs = {
  home: HouseIcon,
  messages: ChatCircleDotsIcon,
  contacts: UsersIcon,
  qzone: QzoneRailIcon,
  channel: HashIcon,
  mail: EnvelopeSimpleIcon,
  collections: BookmarkSimpleIcon,
  dressup: PaletteIcon,
  analysis: ChartBarIcon,
  calendar: CalendarDotsIcon,
  settings: GearSixIcon,
  tools: SquaresFourIcon,
};

export function AppRail({
  user,
  view,
  showHome = true,
  onViewChange,
  onOpenSettings,
  onOpenMainNavSettings,
  onOpenCollection,
  onOpenDressUp,
  onOpenTool,
  onOpenProfile,
  onOpenAbout: _onOpenAbout,
  onOpenInvite,
  messageBadgeCount = 0,
  onMessageBadgeClick,
  messageBadgeActionLabel = '定位未读会话',
  contactBadgeCount = 0,
  mailBadgeCount = 0,
  mailBadgePending = false,
  showTools = true,
  footerContent,
  timeMachineTrigger,
  hideAvatar = false,
}: {
  user: User;
  view: MainView;
  showHome?: boolean;
  onViewChange: (view: MainView) => void;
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
  /** 维护与诊断工具那一页的直达入口：打开同一个弹窗，但先落到「数据库修复」。 */
  onOpenDbRepair: () => void;
  onOpenQzoneAlbum: () => void;
  messageBadgeCount?: number;
  onMessageBadgeClick?: () => void;
  messageBadgeActionLabel?: string;
  contactBadgeCount?: number;
  mailBadgeCount?: number;
  mailBadgePending?: boolean;
  showTools?: boolean;
  footerContent?: ReactNode;
  timeMachineTrigger?: ReactNode;
  hideAvatar?: boolean;
}) {
  const timeMachineActive = useTimeMachineStore((state) => state.active);
  const effectiveMessageBadgeCount = timeMachineActive ? 0 : messageBadgeCount;
  const effectiveContactBadgeCount = timeMachineActive ? 0 : contactBadgeCount;
  const effectiveMailBadgeCount = timeMachineActive ? 0 : mailBadgeCount;
  const effectiveMailBadgePending = timeMachineActive ? false : mailBadgePending;
  const [profileOpen, setProfileOpen] = useState(false);
  const [contextMenu, setContextMenu] = useState<{
    id: MainNavigationItemId;
    zone: 'top' | 'bottom';
    label: string;
    anchor: OverlayAnchor;
    trigger: HTMLElement | null;
  } | null>(null);
  const railRef = useRef<HTMLElement | null>(null);
  const contextMenuRef = useRef<HTMLDivElement | null>(null);
  const yunli = useThemeStore((state) => state.componentStyle === 'yunli');
  const rawMainNavigationLayout = usePreferenceValue('mainNavigationLayout');
  const mainNavigationLayout = resolveMainNavigationLayout(rawMainNavigationLayout, showHome);
  const mainPageOpen = useWorkspaceMainPageOpen();
  const activeView = view;
  const reselectMessages =
    !timeMachineActive && activeView === 'messages' && !mainPageOpen
      ? onMessageBadgeClick
      : undefined;
  const rawSettingsBadge = useWorkspaceSettingsBadge();
  const settingsBadge = timeMachineActive ? null : rawSettingsBadge;

  useEffect(() => {
    if (!profileOpen) return;
    function closeFloating(event: globalThis.PointerEvent) {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (!railRef.current?.contains(target)) setProfileOpen(false);
    }
    function closeOnEscape(event: globalThis.KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault();
        setProfileOpen(false);
      }
    }
    document.addEventListener('pointerdown', closeFloating, true);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeFloating, true);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [profileOpen]);

  const closeContextMenu = useCallback((restoreFocus = false) => {
    setContextMenu((current) => {
      if (restoreFocus && current?.trigger?.isConnected) {
        current.trigger.focus({ preventScroll: true });
      }
      return null;
    });
  }, []);

  useEffect(() => {
    if (!contextMenu) return;
    const first = contextMenuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]');
    first?.focus({ preventScroll: true });
  }, [contextMenu]);

  function selectView(nextView: MainView) {
    setProfileOpen(false);
    onViewChange(nextView);
  }

  function selectMessages() {
    if (reselectMessages) {
      setProfileOpen(false);
      reselectMessages();
    } else selectView('messages');
  }

  const openContextMenu = (
    event: React.MouseEvent<HTMLElement>,
    id: MainNavigationItemId,
    zone: 'top' | 'bottom',
    label: string,
  ) => {
    event.preventDefault();
    setProfileOpen(false);
    const x = event.clientX;
    const y = event.clientY;
    const rect = {
      x,
      y,
      left: x,
      top: y,
      right: x,
      bottom: y,
      width: 0,
      height: 0,
      toJSON: () => ({}),
    } as DOMRect;
    setContextMenu({
      id,
      zone,
      label,
      anchor: { element: null, rect },
      trigger: event.currentTarget,
    });
  };

  const handleContextMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const items = [
      ...(contextMenuRef.current?.querySelectorAll<HTMLButtonElement>(
        '[role="menuitem"]:not(:disabled)',
      ) ?? []),
    ];
    if (!items.length) return;
    const current = items.indexOf(event.target as HTMLButtonElement);
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      items[(current + 1 + items.length) % items.length]?.focus();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      items[(current - 1 + items.length) % items.length]?.focus();
    } else if (event.key === 'Home') {
      event.preventDefault();
      items[0]?.focus();
    } else if (event.key === 'End') {
      event.preventDefault();
      items[items.length - 1]?.focus();
    } else if (event.key === 'Tab') {
      closeContextMenu(false);
    }
  };

  const renderRailEntry = (
    entry: AppNavigationEntry,
    zone: 'top' | 'bottom',
    footerStyle = false,
  ) => {
    const { id, label, icon: Icon, target, workspace } = entry;
    const Glyph = yunli && railGlyphs[id];
    const tmDisabled = timeMachineActive && !isTimeMachineAllowedView(id);
    const isActive = !tmDisabled && activeView === id;
    const weight = isActive ? 'fill' : 'regular';
    const customizable = !timeMachineActive && isMainNavigationItemId(id);
    const isSettings = id === 'settings';
    const button = (
      <button
        key={id}
        type="button"
        disabled={tmDisabled}
        className={cn(
          railButtonClass(isActive),
          footerStyle
            ? cn('weq-rail-control', isSettings && 'weq-rail-settings')
            : cn('rail-tab', `rail-tab-${id === 'collections' ? 'collection' : id}`),
          tmDisabled && 'is-tm-disabled',
        )}
        title={
          tmDisabled
            ? `${label}（退出时光机后可用）`
            : isSettings && settingsBadge
              ? `${label}（${settingsBadge.description}）`
              : customizable
                ? `${label}（右键可调整位置）`
                : label
        }
        aria-label={tmDisabled ? `${label}（退出时光机后可用）` : label}
        aria-description={isSettings ? settingsBadge?.description : undefined}
        aria-current={isActive ? 'page' : undefined}
        onPointerEnter={() => {
          if (!tmDisabled && workspace) preloadWorkspace(workspace);
        }}
        onPointerDown={() => {
          if (!tmDisabled && workspace) preloadWorkspace(workspace);
        }}
        onFocus={() => {
          if (!tmDisabled && workspace) preloadWorkspace(workspace);
        }}
        onContextMenu={
          customizable ? (event) => openContextMenu(event, id, zone, label) : undefined
        }
        onClick={() => {
          if (tmDisabled) return;
          setContextMenu(null);
          if (timeMachineActive) {
            setProfileOpen(false);
            selectView(id as MainView);
            return;
          }
          if (id === 'messages') return selectMessages();
          setProfileOpen(false);
          activateNavigation(target, {
            onViewChange: selectView,
            onOpenCollection,
            onOpenDressUp,
            onOpenSettings,
            onOpenTool: (tool) => onOpenTool?.(tool),
            onOpenNotice: () => {},
          });
        }}
      >
        <span className="rail-tab-icon">
          {Glyph ? (
            <Glyph size={24} weight={weight} data-rail-weight={weight} aria-hidden />
          ) : id === 'qzone' ? (
            <QzoneRailIcon size={22} weight="regular" strokeWidth={1.75} aria-hidden />
          ) : (
            <Icon size={yunli ? 24 : 22} strokeWidth={1.5} aria-hidden />
          )}
        </span>
        {!footerStyle ? <span className="rail-label">{label}</span> : null}
        {id === 'contacts' && effectiveContactBadgeCount > 0 && (
          <ReminderDot
            overlay
            className="rail-badge rail-badge-dot"
            role="status"
            aria-label="有新的好友或群通知"
          />
        )}
        {id === 'mail' && effectiveMailBadgeCount > 0 && (
          <ReminderCount
            count={effectiveMailBadgeCount}
            overlay
            className="rail-badge rail-badge-mail"
            role="status"
            aria-label={`${effectiveMailBadgeCount} 封未读邮件`}
            title={`${effectiveMailBadgeCount} 封未读邮件`}
          />
        )}
        {id === 'mail' && effectiveMailBadgeCount === 0 && effectiveMailBadgePending && (
          <ReminderDot
            overlay
            className="rail-badge rail-badge-dot"
            role="status"
            aria-label="有新邮件"
          />
        )}
        {isSettings && settingsBadge ? (
          <ReminderDot
            overlay
            className="rail-badge rail-badge-dot"
            aria-label={settingsBadge.description}
          />
        ) : null}
      </button>
    );
    return id === 'messages' ? (
      <div key={id} className="rail-message-entry">
        {button}
        {effectiveMessageBadgeCount > 0 && (
          <ReminderCount
            as="button"
            count={effectiveMessageBadgeCount}
            overlay
            className="rail-badge rail-message-badge"
            title={reselectMessages ? messageBadgeActionLabel : label}
            aria-label={`${reselectMessages ? messageBadgeActionLabel : label}，共 ${effectiveMessageBadgeCount} 条未读消息`}
            onClick={selectMessages}
          />
        )}
      </div>
    ) : (
      <Fragment key={id}>{button}</Fragment>
    );
  };

  const topEntries = timeMachineActive
    ? TIME_MACHINE_ALLOWED_VIEWS.map((id) => ({ id, ...APP_NAVIGATION[id] }))
    : railTopEntries(mainNavigationLayout, showHome);
  const bottomEntries = timeMachineActive
    ? [{ id: 'settings', ...APP_NAVIGATION.settings }]
    : railBottomEntries(mainNavigationLayout, showHome);
  const ToolsIcon = APP_NAVIGATION.tools.icon;

  const moveContextItem = (nextZone: MainNavigationZone) => {
    if (!contextMenu) return;
    const nextLayout = moveMainNavigationItem(mainNavigationLayout, contextMenu.id, nextZone);
    void changePreference('mainNavigationLayout', nextLayout);
    if (contextMenu.id === 'home') {
      const nextHomeVisible = isMainNavigationVisible(nextLayout, 'home');
      void client?.bootstrap?.setHomeSettings
        ?.mutate?.({ showHome: nextHomeVisible })
        ?.catch?.(() => {});
    }
    closeContextMenu(false);
  };

  return (
    <aside className={cn('app-rail', hideAvatar && 'hide-avatar')} ref={railRef}>
      {!hideAvatar && (
        <button
          className={cn('rail-avatar')}
          title={displayUserName(user)}
          onClick={() => {
            setProfileOpen((open) => !open);
          }}
        >
          <Avatar
            name={displayUserName(user)}
            avatarUrl={user.avatarUrl}
            seed={user.identityValue}
          />
          <span />
        </button>
      )}
      {profileOpen ? (
        <ProfilePopover
          user={user}
          onEditProfile={() => {
            setProfileOpen(false);
            onOpenProfile();
          }}
          onInvite={() => {
            setProfileOpen(false);
            onOpenInvite();
          }}
        />
      ) : null}
      <div className={cn('rail-groups')}>
        <nav
          className={cn('rail-nav rail-nav-primary')}
          aria-label="主导航"
          onMouseDown={(event) => event.stopPropagation()}
        >
          {topEntries.map((entry) => renderRailEntry(entry, 'top', false))}
          {!timeMachineActive ? (
            <button
              type="button"
              className={cn(
                railButtonClass(activeView === 'tools'),
                'rail-tab',
                'rail-tab-tools',
                'rail-mobile-tool',
                !showTools && 'rail-desktop-hidden',
              )}
              title={APP_NAVIGATION.tools.label}
              aria-label={APP_NAVIGATION.tools.label}
              aria-current={activeView === 'tools' ? 'page' : undefined}
              onClick={() => selectView('tools')}
            >
              <span className="rail-tab-icon">
                {yunli ? (
                  <SquaresFourIcon
                    size={24}
                    weight={activeView === 'tools' ? 'fill' : 'regular'}
                    aria-hidden
                  />
                ) : (
                  <ToolsIcon size={22} strokeWidth={1.5} aria-hidden />
                )}
              </span>
              <span className="rail-label">{APP_NAVIGATION.tools.label}</span>
            </button>
          ) : null}
        </nav>
      </div>
      <div className={cn('rail-footer')}>
        {bottomEntries.map((entry) => renderRailEntry(entry, 'bottom', true))}
        {!timeMachineActive ? timeMachineTrigger : null}
        {!timeMachineActive ? footerContent : null}
      </div>
      {contextMenu ? (
        <OverlayLayer
          presentation="popover"
          layerKind="menu"
          fade={false}
          anchor={contextMenu.anchor}
          anchorPlacement="side"
          className="weq-rail-context-layer"
          onClose={() => closeContextMenu(true)}
        >
          <div
            ref={contextMenuRef}
            role="menu"
            aria-label={`${contextMenu.label}导航操作`}
            className="weq-rail-context-menu"
            onKeyDown={handleContextMenuKeyDown}
          >
            <button
              type="button"
              role="menuitem"
              onClick={() => moveContextItem(contextMenu.zone === 'top' ? 'bottom' : 'top')}
            >
              {contextMenu.zone === 'top' ? (
                <ArrowDownToLine size={14} aria-hidden />
              ) : (
                <ArrowUpToLine size={14} aria-hidden />
              )}
              <span>{contextMenu.zone === 'top' ? '移至左栏置底' : '移至左栏置顶'}</span>
            </button>
            <button type="button" role="menuitem" onClick={() => moveContextItem('menu')}>
              <FolderInput size={14} aria-hidden />
              <span>收纳进菜单</span>
            </button>
            {canPlaceInZone(contextMenu.id, 'hidden') ? (
              <button type="button" role="menuitem" onClick={() => moveContextItem('hidden')}>
                <EyeOff size={14} aria-hidden />
                <span>隐藏此入口</span>
              </button>
            ) : null}
            {onOpenMainNavSettings ? (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  closeContextMenu(false);
                  onOpenMainNavSettings();
                }}
              >
                <MainNavigationIcon size={14} aria-hidden />
                <span>自定义主导航…</span>
              </button>
            ) : null}
          </div>
        </OverlayLayer>
      ) : null}
    </aside>
  );
}

function railButtonClass(active: boolean) {
  return cn('weq-rail-button', active && 'active');
}

function ProfilePopover({
  user,
  onEditProfile,
  onInvite,
}: {
  user: User;
  onEditProfile: () => void;
  onInvite: () => void;
}) {
  return (
    <section className={cn('profile-popover')}>
      <div className={cn('profile-popover-head')}>
        <Avatar name={displayUserName(user)} avatarUrl={user.avatarUrl} seed={user.identityValue} />
        <div>
          <strong>{displayUserName(user)}</strong>
          <span className={cn('copyable-text')}>
            {user.identityLabel} {user.identityValue}
          </span>
          <em>
            <span />
            在线
          </em>
        </div>
      </div>
      <div className={cn('profile-popover-row')}>
        <span>用户名</span>
        <strong>{user.username}</strong>
      </div>
      <div className={cn('profile-popover-actions')}>
        <button className={cn('secondary-button')} onClick={onEditProfile}>
          编辑资料
        </button>
        <button className={cn('primary-button')} onClick={onInvite}>
          添加联系人
        </button>
      </div>
    </section>
  );
}
