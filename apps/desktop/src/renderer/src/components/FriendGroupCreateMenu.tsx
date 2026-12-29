import { useEffect, useRef, useState } from 'react';
import { Plus, RefreshCw, Search, UserRound, Users, UsersRound } from 'lucide-react';
import type { ContactRefreshMenuAction } from './ContactRefreshButton';
import { useFriendDirectory } from './FriendDirectoryControls.shared';
import { useRenderDocument } from '../lib/renderDocument';
import type { QQExactLookupKind } from './QQExactLookup';

/** 与会话列表共用目录工具栏的按钮尺寸、菜单定位和交互。 */
export function FriendGroupCreateMenu({
  onLookup,
  showGroup = true,
  searching = false,
  onCloseSearch,
  onExportContacts,
  onExportGroups,
  refreshAction,
}: {
  onLookup: (kind: QQExactLookupKind) => void;
  showGroup?: boolean;
  searching?: boolean;
  onCloseSearch?: () => void;
  onExportContacts?: () => void;
  onExportGroups?: () => void;
  refreshAction?: ContactRefreshMenuAction;
}) {
  const directory = useFriendDirectory();
  const document = useRenderDocument();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const hasExport = Boolean(onExportContacts || onExportGroups);
  const hasRefresh = Boolean(refreshAction);
  const label = hasRefresh
    ? '添加联系人、分组或更多操作'
    : hasExport
      ? '添加联系人、分组或导出名单'
      : '添加联系人或分组';
  const menuLabel = hasRefresh ? '联系人操作菜单' : hasExport ? '添加或导出菜单' : '添加联系人菜单';
  useEffect(() => {
    if (!open) return;
    root.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus();
    const outside = (event: PointerEvent) => {
      if (!event.composedPath().includes(root.current!)) setOpen(false);
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [document, open]);
  return (
    <div
      className="weq-directory-scope"
      ref={root}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && open) {
          event.preventDefault();
          event.stopPropagation();
          setOpen(false);
          trigger.current?.focus();
        } else if (event.key === 'Tab') setOpen(false);
      }}
    >
      <button
        ref={trigger}
        type="button"
        title={searching ? '退出搜索联系人' : label}
        aria-label={searching ? '退出搜索联系人' : label}
        aria-haspopup={searching ? undefined : 'menu'}
        aria-expanded={searching ? undefined : open}
        onClick={() => {
          if (searching) onCloseSearch?.();
          else setOpen((value) => !value);
        }}
        onKeyDown={(event) => {
          if (!searching && event.key === 'ArrowDown') {
            event.preventDefault();
            setOpen(true);
          }
        }}
      >
        <Plus size={16} className="weq-directory-add-icon" />
      </button>
      {open && !searching && (
        <div
          className="weq-directory-scope-menu"
          role="menu"
          aria-label={menuLabel}
          onKeyDown={(event) => {
            const buttons = [
              ...(root.current?.querySelectorAll<HTMLButtonElement>(
                '[role="menuitem"]:not(:disabled)',
              ) ?? []),
            ];
            const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
            if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
            event.preventDefault();
            const next =
              event.key === 'Home'
                ? 0
                : event.key === 'End'
                  ? buttons.length - 1
                  : (index + (event.key === 'ArrowUp' ? -1 : 1) + buttons.length) % buttons.length;
            buttons[next]?.focus();
          }}
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              onLookup('user');
            }}
          >
            <Search size={16} />
            QQ 号搜索
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              onLookup('group');
            }}
          >
            <UsersRound size={16} />
            群号搜索
          </button>
          {showGroup && (
            <>
              <div className="weq-directory-scope-divider" role="separator" />
              <button
                type="button"
                role="menuitem"
                disabled={!directory?.available || directory.busy}
                title={directory?.error}
                onClick={() => {
                  setOpen(false);
                  directory?.create();
                }}
              >
                <Plus size={16} />
                新建分组
              </button>
            </>
          )}
          {(hasExport || hasRefresh) && (
            <div className="weq-directory-scope-divider" role="separator" />
          )}
          {onExportContacts && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onExportContacts();
              }}
            >
              <UserRound size={16} />
              导出联系人名单
            </button>
          )}
          {onExportGroups && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onExportGroups();
              }}
            >
              <Users size={16} />
              导出群聊名单
            </button>
          )}
          {refreshAction && (
            <button
              type="button"
              role="menuitem"
              disabled={refreshAction.disabled}
              aria-busy={refreshAction.busy || undefined}
              title={refreshAction.label}
              onClick={() => {
                setOpen(false);
                refreshAction.onTrigger();
              }}
            >
              <RefreshCw
                size={16}
                className={refreshAction.busy ? 'weq-spin' : undefined}
                aria-hidden
              />
              <span>{refreshAction.label}</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}
