// @ts-nocheck
import { Activity, Bell, Plus, Search, UsersRound } from 'lucide-react';
import { useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { useSurfaceRemovalFade } from '../../hooks/useSurfaceRemovalFade';
import { ContactDirectoryContext } from '../../lib/conversationDirectory';
import { ContactRefreshMenuHost } from '../../components/ContactRefreshButton';
import { ReminderDot } from '../../components/ReminderBadge';
import { FriendGroupCreateMenu } from '../../components/FriendGroupCreateMenu';
import { QQExactLookup, type QQExactLookupKind } from '../../components/QQExactLookup';
import {
  useContentMultiSelect,
  useRequestContentExport,
} from '../../state/contentSelection.shared';
import { DirectoryToolbar } from '../../components/DirectoryToolbar';
import {
  allSelectionIdsSelected,
  toggleAllSelectionIds,
  invertSelectionIds,
} from '../../lib/multiSelection';
import { cn } from './classNames';
import { Avatar } from './primitives';
import type { ContactNoticeView, ContactTab, MainView, User } from './types';
import { displayUserName } from './user';
import '../../styles/contact-navigation.css';

export function SidebarHeader({
  user,
  view,
  query,
  onQueryChange,
  onOpenProfile,
  onOpenNotices,
  onOpenFriendNotices,
  onOpenOnlineOverview,
  contactTab,
  onRefreshContacts,
  refreshingContacts = false,
  showSearch = true,
  activeNotice,
  activeOnlineStatus = false,
  searchPanel,
  onSearchFocus,
  friendNoticeCount = 0,
  groupNoticeCount = 0,
}: {
  user: User;
  view: MainView;
  query: string;
  onQueryChange: (query: string) => void;
  onOpenProfile: () => void;
  onOpenNotices?: () => void;
  onOpenFriendNotices?: () => void;
  onOpenGroupNotices?: () => void;
  onOpenOnlineOverview?: () => void;
  contactTab: ContactTab;
  onContactTabChange?: (tab: ContactTab) => void;
  onRefreshContacts?: () => void;
  refreshingContacts?: boolean;
  showSearch?: boolean;
  activeNotice: ContactNoticeView | null;
  activeOnlineStatus?: boolean;
  /**
   * 挂在搜索框正下方的浮层（统一搜索下拉 / 最近搜索）。
   *
   * 由 SidebarHeader 自己渲染，而不是塞进可滚动的 sidebar-body —— 挂在 body 里
   * 的话它会跟着列表一起被滚走，会话列表滚到中间时根本看不见。
   */
  searchPanel?: ReactNode;
  onSearchFocus?: () => void;
  friendNoticeCount?: number;
  groupNoticeCount?: number;
}) {
  const [addOpen, setAddOpen] = useState(false);
  const [lookupOpen, setLookupOpen] = useState<QQExactLookupKind | null>(null);
  const directory = useContext(ContactDirectoryContext);
  const selection = useContentMultiSelect({ kind: 'contacts', container: contactTab });
  const requestExport = useRequestContentExport();
  const totalNoticeCount = friendNoticeCount + groupNoticeCount;

  useEffect(() => {
    if (!addOpen) {
      return;
    }

    function closeOnOutside(event: PointerEvent) {
      const target = event.target;
      if (target instanceof Element && target.closest('.sidebar-add-wrap')) {
        return;
      }
      if (target instanceof Node) {
        setAddOpen(false);
      }
    }

    function closeOnEscape(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault();
        setAddOpen(false);
      }
    }

    document.addEventListener('pointerdown', closeOnOutside, true);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOnOutside, true);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [addOpen]);

  const addMenuRef = useRef<HTMLDivElement>(null);
  useSurfaceRemovalFade(addMenuRef, { enabled: addOpen });

  function renderAddMenu() {
    return (
      <div className={cn('sidebar-add-wrap')}>
        <button
          type="button"
          className={cn('sidebar-add', addOpen && 'active')}
          title="搜索 QQ 号或群号"
          aria-label="搜索 QQ 号或群号"
          aria-expanded={addOpen}
          onClick={() => setAddOpen((open) => !open)}
        >
          <Plus size={24} />
        </button>
        {addOpen ? (
          <div ref={addMenuRef} data-weq-surface-motion="enter" className={cn('sidebar-add-menu')}>
            <button
              type="button"
              onClick={() => {
                setAddOpen(false);
                setLookupOpen('user');
              }}
            >
              <Search size={18} />
              <span>QQ 号搜索</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setAddOpen(false);
                setLookupOpen('group');
              }}
            >
              <UsersRound size={18} />
              <span>群号搜索</span>
            </button>
          </div>
        ) : null}
      </div>
    );
  }

  const title =
    view === 'contacts'
      ? '联系人'
      : view === 'agentlab'
        ? 'AgentLab'
        : view === 'tools'
          ? '应用'
          : displayUserName(user);

  const openNotices = onOpenNotices ?? onOpenFriendNotices;

  return (
    <div
      className={cn(
        'sidebar-header',
        !showSearch && 'sidebar-header-no-search',
        view === 'contacts' && 'sidebar-header-contacts',
      )}
    >
      <div className={cn('mobile-sidebar-top')}>
        {lookupOpen && (
          <QQExactLookup key={lookupOpen} kind={lookupOpen} onClose={() => setLookupOpen(null)} />
        )}
        <button className={cn('mobile-sidebar-avatar')} type="button" onClick={onOpenProfile}>
          <Avatar
            name={displayUserName(user)}
            avatarUrl={user.avatarUrl}
            seed={user.identityValue}
          />
        </button>
        <div className={cn('mobile-sidebar-title')}>
          <strong>{title}</strong>
          {view === 'messages' ? (
            <span>
              <i />
              在线
            </span>
          ) : null}
        </div>
        <div className={cn('mobile-sidebar-actions')}>{renderAddMenu()}</div>
      </div>
      {showSearch ? (
        <div className={cn('search-row')}>
          <label className={cn('search-box', query && 'has-query')}>
            <Search size={22} />
            <input
              value={query}
              onChange={(event) => onQueryChange(event.target.value)}
              onFocus={() => onSearchFocus?.()}
              aria-label="搜索会话、联系人和群"
              placeholder="搜索"
            />
          </label>
          <div className={cn('desktop-sidebar-add')}>{renderAddMenu()}</div>
          {searchPanel ? <div className={cn('search-panel-slot')}>{searchPanel}</div> : null}
        </div>
      ) : null}
      {view === 'contacts' ? (
        <div className={cn('contact-tools')}>
          <DirectoryToolbar
            noun="联系人"
            query={directory?.query ?? ''}
            onQuery={(value) => directory?.onQuery(value)}
            selecting={selection.selectionMode}
            onSelecting={selection.setSelectionMode}
            count={selection.selectedIds.size}
            allSelected={allSelectionIdsSelected(directory?.ids ?? [], selection.selectedIds)}
            onSelectAll={() =>
              selection.setSelectedIds(
                toggleAllSelectionIds(directory?.ids ?? [], selection.selectedIds),
              )
            }
            onInvert={() =>
              selection.setSelectedIds(
                invertSelectionIds(directory?.ids ?? [], selection.selectedIds),
              )
            }
            endAction={(searching, closeSearch) => {
              const renderMenu = (
                refreshAction?: Parameters<typeof FriendGroupCreateMenu>[0]['refreshAction'],
              ) => (
                <FriendGroupCreateMenu
                  showGroup={contactTab === 'friends'}
                  onLookup={setLookupOpen}
                  searching={searching}
                  onCloseSearch={closeSearch}
                  refreshAction={refreshAction}
                  onExportContacts={
                    requestExport
                      ? () =>
                          requestExport({
                            owner: { kind: 'contacts', container: 'friends' },
                            scope: { type: 'all' },
                          })
                      : undefined
                  }
                  onExportGroups={
                    requestExport
                      ? () =>
                          requestExport({
                            owner: { kind: 'contacts', container: 'group-list' },
                            scope: { type: 'all' },
                          })
                      : undefined
                  }
                />
              );
              return onRefreshContacts ? (
                <ContactRefreshMenuHost
                  onRefresh={onRefreshContacts}
                  refreshing={refreshingContacts}
                >
                  {renderMenu}
                </ContactRefreshMenuHost>
              ) : (
                renderMenu()
              );
            }}
          >
            {openNotices ? (
              <button
                type="button"
                className="weq-directory-notice"
                title={activeNotice ? '关闭通知' : '通知'}
                aria-label="通知"
                aria-current={activeNotice ? 'page' : undefined}
                aria-pressed={Boolean(activeNotice)}
                onClick={openNotices}
              >
                <Bell size={16} aria-hidden />
                {totalNoticeCount > 0 && (
                  <ReminderDot
                    overlay
                    className="weq-directory-notice-dot"
                    role="status"
                    aria-label="有新的好友或群通知"
                  />
                )}
              </button>
            ) : null}
            {onOpenOnlineOverview ? (
              <button
                type="button"
                title={activeOnlineStatus ? '关闭好友在线状态' : '好友在线状态'}
                aria-label="好友在线状态"
                aria-current={activeOnlineStatus ? 'page' : undefined}
                aria-pressed={Boolean(activeOnlineStatus)}
                onClick={onOpenOnlineOverview}
              >
                <Activity size={16} aria-hidden />
              </button>
            ) : null}
          </DirectoryToolbar>
        </div>
      ) : null}
    </div>
  );
}
