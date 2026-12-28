import { accountOrderDefaults } from '@weq/service/client-preferences';
import { ArrowDownUp, Layers, ListFilter } from 'lucide-react';
import { useId, type ReactNode } from 'react';
import type { useContactDirectoryOrder } from '../hooks/useContactDirectoryOrder';
import type { ContactTab } from '../im-template/template/types';
import { ContactCacheRefreshDialog } from './ContactRefreshButton';
import { DirectoryMenu, DirectoryOptionMenu, DirectorySortMenu } from './DirectorySortMenu';

function LayersOffIcon({ size = 16 }: { size?: number }) {
  const maskId = useId();
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <defs>
        <mask id={maskId}>
          <rect width="24" height="24" fill="#fff" />
          <path d="M2 2l20 20" stroke="#000" strokeWidth={5} />
        </mask>
      </defs>
      <g mask={`url(#${maskId})`}>
        <path d="M12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83z" />
        <path d="M2 12a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 12" />
        <path d="M2 17a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 17" />
      </g>
      <path d="M2 2l20 20" />
    </svg>
  );
}

export function ContactDirectoryOrder({
  kind,
  order,
  contactTab,
  onContactTabChange,
  filters,
  filtersApplied = false,
  filtersDisabled = false,
  active = true,
}: {
  kind: 'friends' | 'groups';
  order: ReturnType<typeof useContactDirectoryOrder>;
  contactTab?: ContactTab;
  onContactTabChange?: (tab: ContactTab) => void;
  filters?: ReactNode;
  filtersApplied?: boolean;
  filtersDisabled?: boolean;
  active?: boolean;
}) {
  const { grouping, sort, descending } = order.preferences;
  const defaults = accountOrderDefaults[kind];
  const groupingHighlighted = grouping !== 'none' && grouping !== defaults.grouping;
  const sortChanged = sort !== defaults.sort || descending !== defaults.descending;
  const activeTab = contactTab ?? kind;
  return (
    <>
      <div className="weq-directory-order">
        <div className="weq-directory-order-bar">
          {onContactTabChange ? (
            <div
              className="contact-tab-switch"
              role="tablist"
              aria-label="联系人类型"
              onKeyDown={(event) => {
                if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
                event.preventDefault();
                const next: ContactTab =
                  event.key === 'Home'
                    ? 'friends'
                    : event.key === 'End'
                      ? 'groups'
                      : activeTab === 'friends'
                        ? 'groups'
                        : 'friends';
                onContactTabChange(next);
                const buttons = [
                  ...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
                ];
                buttons[next === 'friends' ? 0 : 1]?.focus();
              }}
            >
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'friends'}
                tabIndex={activeTab === 'friends' ? 0 : -1}
                className={activeTab === 'friends' ? 'active' : undefined}
                onClick={() => onContactTabChange('friends')}
              >
                好友
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'groups'}
                tabIndex={activeTab === 'groups' ? 0 : -1}
                className={activeTab === 'groups' ? 'active' : undefined}
                onClick={() => onContactTabChange('groups')}
              >
                群聊
              </button>
            </div>
          ) : null}
          <div className="weq-directory-order-buttons">
            {filters && (
              <DirectoryMenu
                label="筛选"
                active={active}
                disabled={filtersDisabled}
                highlighted={filtersApplied}
                className="weq-directory-order-icon"
                title={filtersApplied ? '筛选（已启用）' : '筛选'}
                triggerIcon={<ListFilter size={16} aria-hidden />}
              >
                {filters}
              </DirectoryMenu>
            )}
            <DirectoryOptionMenu
              label="分组"
              ariaLabel="分组依据"
              active={active}
              options={order.groupingOptions}
              value={grouping}
              highlighted={groupingHighlighted}
              className="weq-directory-order-icon"
              triggerIcon={
                grouping === 'none' ? <LayersOffIcon size={16} /> : <Layers size={16} aria-hidden />
              }
              onChange={(value) => order.change({ grouping: value })}
            />
            <DirectorySortMenu
              active={active}
              options={order.sortOptions}
              sort={sort}
              descending={descending}
              highlighted={sortChanged}
              className="weq-directory-order-icon"
              triggerIcon={<ArrowDownUp size={16} aria-hidden />}
              onSort={(sort) => order.change({ sort })}
              onDirection={(descending) => order.change({ descending })}
            />
          </div>
        </div>
        {order.error ? (
          <small role="alert">{order.error}</small>
        ) : order.progress?.status === 'running' ? (
          <small role="status">
            好友/群信息缓存更新中{' '}
            <span className="weq-number weq-number-inherit">{order.progress.done}</span>/
            <span className="weq-number weq-number-inherit">{order.progress.total}</span>
          </small>
        ) : order.progress?.status === 'paused' ? (
          <small role="status">好友/群信息缓存更新已暂停，等待 QQ 在线</small>
        ) : null}
      </div>
      {order.refreshRequest && (
        <ContactCacheRefreshDialog
          stale
          fields={order.refreshRequest.fields}
          onClose={order.closeRefresh}
        />
      )}
    </>
  );
}
