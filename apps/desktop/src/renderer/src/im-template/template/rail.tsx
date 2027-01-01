// @ts-nocheck
import { ChatCircleDotsIcon } from '@phosphor-icons/react/dist/csr/ChatCircleDots';
import { UsersIcon } from '@phosphor-icons/react/dist/csr/Users';
import { HashIcon } from '@phosphor-icons/react/dist/csr/Hash';
import { EnvelopeSimpleIcon } from '@phosphor-icons/react/dist/csr/EnvelopeSimple';
import { BookmarkSimpleIcon } from '@phosphor-icons/react/dist/csr/BookmarkSimple';
import { GraphIcon } from '@phosphor-icons/react/dist/csr/Graph';
import { BookOpenTextIcon } from '@phosphor-icons/react/dist/csr/BookOpenText';
import { PaletteIcon } from '@phosphor-icons/react/dist/csr/Palette';
import { PlanetIcon } from '@phosphor-icons/react/dist/csr/Planet';
import { SmileyStickerIcon } from '@phosphor-icons/react/dist/csr/SmileySticker';
import { CalendarHeartIcon } from '@phosphor-icons/react/dist/csr/CalendarHeart';
import { ChartBarIcon } from '@phosphor-icons/react/dist/csr/ChartBar';
import { ExportIcon } from '@phosphor-icons/react/dist/csr/Export';
import { StackIcon } from '@phosphor-icons/react/dist/csr/Stack';
import { SquaresFourIcon } from '@phosphor-icons/react/dist/csr/SquaresFour';
import { GearSixIcon } from '@phosphor-icons/react/dist/csr/GearSix';
import { PinOff, SlidersHorizontal } from 'lucide-react';
import { Fragment, useEffect, useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import {
  isCustomizableMainNavigationId,
  toggleMainNavigationZone,
  type CustomizableMainNavigationId,
} from '@weq/service/main-navigation';
import { useThemeStore } from '../../state/theme';
import { cn } from './classNames';
import { Avatar } from './primitives';
import type { MainView, SettingsTab, User } from './types';
import { displayUserName } from './user';
import '../../styles/rail-navigation.css';
import { useWorkspaceMainPageOpen } from '../../components/WorkspacePages.shared';
import { preloadWorkspace } from '../../components/lazyWorkspaces.shared';
import { ReminderCount, ReminderDot } from '../../components/ReminderBadge';
import { useWorkspaceSettingsBadge } from '../../hooks/useWorkspaceEntryBadges';
import {
  APP_NAVIGATION,
  activateNavigation,
  navigationEntries,
  type NavigationTool,
} from '../../lib/appNavigation';
import { changePreference, usePreferenceValue } from '../../lib/clientPreferences';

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
  messages: ChatCircleDotsIcon,
  contacts: UsersIcon,
  qzone: QzoneRailIcon,
  channel: HashIcon,
  mail: EnvelopeSimpleIcon,
  collections: BookmarkSimpleIcon,
  'group-intersection': GraphIcon,
  annual: BookOpenTextIcon,
  dressup: PaletteIcon,
  'star-orbit': PlanetIcon,
  'meme-museum': SmileyStickerIcon,
  'on-this-day': CalendarHeartIcon,
  analysis: ChartBarIcon,
  export: ExportIcon,
  composition: StackIcon,
  tools: SquaresFourIcon,
};

export function AppRail({
  user,
  view,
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
  hideAvatar = false,
}: {
  user: User;
  view: MainView;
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
  hideAvatar?: boolean;
}) {
  const [profileOpen, setProfileOpen] = useState(false);
  const [contextMenu, setContextMenu] = useState<{
    id: CustomizableMainNavigationId;
    label: string;
    x: number;
    y: number;
  } | null>(null);
  const railRef = useRef<HTMLElement | null>(null);
  const contextMenuRef = useRef<HTMLDivElement | null>(null);
  const yunli = useThemeStore((state) => state.componentStyle === 'yunli');
  const mainNavigationLayout = usePreferenceValue('mainNavigationLayout');
  const Settings = APP_NAVIGATION.settings.icon;
  const mainPageOpen = useWorkspaceMainPageOpen();
  const activeView = view;
  const reselectMessages =
    activeView === 'messages' && !mainPageOpen ? onMessageBadgeClick : undefined;
  const settingsBadge = useWorkspaceSettingsBadge();
  const settingsButton = (mobile = false) => (
    <button
      className={cn(
        railButtonClass(activeView === 'settings'),
        mobile
          ? 'rail-tab rail-tab-settings rail-mobile-settings'
          : 'weq-rail-control weq-rail-settings',
      )}
      aria-current={activeView === 'settings' ? 'page' : undefined}
      aria-label={APP_NAVIGATION.settings.label}
      aria-description={settingsBadge?.description}
      onPointerEnter={() => preloadWorkspace(APP_NAVIGATION.settings.workspace)}
      onPointerDown={() => preloadWorkspace(APP_NAVIGATION.settings.workspace)}
      onFocus={() => preloadWorkspace(APP_NAVIGATION.settings.workspace)}
      onClick={() => {
        setProfileOpen(false);
        onOpenSettings();
      }}
      title={
        settingsBadge
          ? `${APP_NAVIGATION.settings.label}（${settingsBadge.description}）`
          : APP_NAVIGATION.settings.label
      }
      type="button"
    >
      {yunli ? (
        <GearSixIcon
          size={24}
          weight={activeView === 'settings' ? 'fill' : 'regular'}
          aria-hidden
        />
      ) : (
        <Settings size={22} strokeWidth={1.75} aria-hidden />
      )}
      {mobile ? <span className="rail-label">{APP_NAVIGATION.settings.label}</span> : null}
      {settingsBadge ? (
        <ReminderDot
          overlay
          className="rail-badge rail-badge-dot"
          aria-label={settingsBadge.description}
        />
      ) : null}
    </button>
  );

  useEffect(() => {
    if (!profileOpen) {
      return;
    }

    function closeFloating(event: globalThis.PointerEvent) {
      const target = event.target;
      if (!(target instanceof Node)) {
        return;
      }
      if (!railRef.current?.contains(target)) {
        setProfileOpen(false);
      }
    }

    function closeOnEscape(event: globalThis.KeyboardEvent) {
      if (event.key === 'Escape') {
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

  useEffect(() => {
    if (!contextMenu) return;
    const closeOnPointer = (event: globalThis.PointerEvent) => {
      if (event.target instanceof Node && contextMenuRef.current?.contains(event.target)) return;
      setContextMenu(null);
    };
    const closeOnKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') setContextMenu(null);
    };
    const closeOnScroll = () => setContextMenu(null);
    document.addEventListener('pointerdown', closeOnPointer, true);
    document.addEventListener('keydown', closeOnKey);
    window.addEventListener('resize', closeOnScroll);
    return () => {
      document.removeEventListener('pointerdown', closeOnPointer, true);
      document.removeEventListener('keydown', closeOnKey);
      window.removeEventListener('resize', closeOnScroll);
    };
  }, [contextMenu]);

  function selectView(nextView: MainView) {
    setProfileOpen(false);
    // 导航与高亮一起提交，避免后台刷新反复抢占低优先级的页面切换。
    onViewChange(nextView);
  }

  function selectMessages() {
    if (reselectMessages) {
      setProfileOpen(false);
      reselectMessages();
    } else selectView('messages');
  }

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
          {navigationEntries('rail', true, true, mainNavigationLayout).map(
            ({ id, label, icon: Icon, target, workspace }) => {
              if (id === 'settings') return <Fragment key={id}>{settingsButton(true)}</Fragment>;
              const Glyph = yunli && railGlyphs[id];
              const weight = activeView === id ? 'fill' : 'regular';
              const customizable = isCustomizableMainNavigationId(id);
              const button = (
                <button
                  key={id}
                  type="button"
                  className={cn(
                    railButtonClass(activeView === id),
                    'rail-tab',
                    `rail-tab-${id === 'collections' ? 'collection' : id}`,
                    id === 'tools' && 'rail-mobile-tool',
                    id === 'tools' && !showTools && 'rail-desktop-hidden',
                  )}
                  title={customizable ? `${label}（右键可取消固定）` : label}
                  aria-label={label}
                  aria-current={activeView === id ? 'page' : undefined}
                  onPointerEnter={() => {
                    if (workspace) preloadWorkspace(workspace);
                  }}
                  onPointerDown={() => {
                    if (workspace) preloadWorkspace(workspace);
                  }}
                  onFocus={() => {
                    if (workspace) preloadWorkspace(workspace);
                  }}
                  onContextMenu={
                    customizable
                      ? (event) => {
                          event.preventDefault();
                          setProfileOpen(false);
                          const maxX = Math.max(8, window.innerWidth - 196);
                          const maxY = Math.max(8, window.innerHeight - 96);
                          setContextMenu({
                            id,
                            label,
                            x: Math.min(event.clientX, maxX),
                            y: Math.min(event.clientY, maxY),
                          });
                        }
                      : undefined
                  }
                  onClick={() => {
                    setContextMenu(null);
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
                  <span className="rail-label">{label}</span>
                  {id === 'contacts' && contactBadgeCount > 0 && (
                    <ReminderDot
                      overlay
                      className="rail-badge rail-badge-dot"
                      role="status"
                      aria-label="有新的好友或群通知"
                    />
                  )}
                  {id === 'mail' && mailBadgeCount > 0 && (
                    <ReminderCount
                      count={mailBadgeCount}
                      overlay
                      className="rail-badge rail-badge-mail"
                      role="status"
                      aria-label={`${mailBadgeCount} 封未读邮件`}
                      title={`${mailBadgeCount} 封未读邮件`}
                    />
                  )}
                  {id === 'mail' && mailBadgeCount === 0 && mailBadgePending && (
                    <ReminderDot
                      overlay
                      className="rail-badge rail-badge-dot"
                      role="status"
                      aria-label="有新邮件"
                    />
                  )}
                </button>
              );
              return id === 'messages' ? (
                <div key={id} className="rail-message-entry">
                  {button}
                  {messageBadgeCount > 0 && (
                    <ReminderCount
                      as="button"
                      count={messageBadgeCount}
                      overlay
                      className="rail-badge rail-message-badge"
                      title={reselectMessages ? messageBadgeActionLabel : label}
                      aria-label={`${reselectMessages ? messageBadgeActionLabel : label}，共 ${messageBadgeCount} 条未读消息`}
                      onClick={selectMessages}
                    />
                  )}
                </div>
              ) : (
                <Fragment key={id}>{button}</Fragment>
              );
            },
          )}
        </nav>
      </div>
      <div className={cn('rail-footer')}>
        {settingsButton()}
        {footerContent}
      </div>
      {contextMenu ? (
        <div
          ref={contextMenuRef}
          role="menu"
          aria-label={`${contextMenu.label}导航操作`}
          className="weq-rail-context-menu"
          style={{ left: `${contextMenu.x}px`, top: `${contextMenu.y}px` }}
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              void changePreference(
                'mainNavigationLayout',
                toggleMainNavigationZone(mainNavigationLayout, contextMenu.id),
              );
              setContextMenu(null);
            }}
          >
            <PinOff size={14} aria-hidden />
            <span>取消固定（移回菜单）</span>
          </button>
          {onOpenMainNavSettings ? (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setContextMenu(null);
                onOpenMainNavSettings();
              }}
            >
              <SlidersHorizontal size={14} aria-hidden />
              <span>自定义主导航…</span>
            </button>
          ) : null}
        </div>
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
