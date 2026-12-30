import {
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type ContextType,
  type ReactElement,
  type ReactNode,
} from 'react';
import { AlertTriangle, ArrowLeft, ChevronRight, RotateCcw, Search, X } from 'lucide-react';
import { z } from 'zod/v3';
import { settingFeatureAllowed } from '../../../shared/feature_access';
import { useMobileBack, mobileBack } from '../hooks/useMobileNavigation';
import type { MobileBackOptions } from '../lib/mobileNavigation';
import { useMobileWebLayout } from '../hooks/useMobileWebViewport';
import type { SettingsNavigation } from '../hooks/useSettingsNavigation';
import { DraftCloseContext, useDraftClose } from '../lib/draftClose';
import { pageSnapshots } from '../lib/pageSnapshots';
import { useSurfaceEscape } from '../lib/surfaceEscape';
import { useRemoteClient } from '../lib/remoteClient';
import { clientSurface } from '../lib/clientSurface';
import { hasActiveModal } from '../lib/overlayStack';
import { IS_MAC } from '../lib/target.shared';
import { flushSettingsSaves, hasPendingSettingsSaves } from '../lib/settingsSaveQueue';
import { useEnhancementUpdateBadge } from '../lib/unreadMarkers';
import { useAppLock } from '../state/lock';
import type { MaintenanceTool } from './settings/DataMaintenanceSection';
import { Modal } from './Dialog';
import { PanelLoading } from './LoadingIndicator';
import { PageScrollSnapshot } from './PageScrollSnapshot';
import { PageSnapshotScope, PageSnapshotsFallback } from './PageSnapshots';
import { usePageSnapshotKey, usePageSnapshotReset, usePageState } from './PageSnapshots.shared';
import { ReminderDot } from './ReminderBadge';
import { TabActivity } from './RetainedTabs';
import { useTabActive } from './RetainedTabs.shared';
import { useToastApi } from './Toast.shared';
import { WorkspacePage } from './WorkspacePages';
import {
  BeforeLoginSettingsContext,
  type SettingsNavigateContext,
} from './settings/controls.shared';
import {
  SETTINGS_NAV_GROUPS,
  SETTINGS_PAGE_LABELS,
  resolveSettingsTarget,
  type ResolvedSettingsTarget,
  type SectionId,
  type SettingsPageId,
} from './settings/navigation';
import { SettingsPageIcon } from './settings/pageIcons';
import { getSettingsPageHeader } from './settings/pageHeader';
import { SettingsResetContext } from './settings/resetContext';
import { preloadSettingsPage } from './settings/lazyPages';
import SettingsSearchResults from './settings/SettingsSearchResults';
import type { SettingsSearchTarget } from './settings/searchTarget';
import '../styles/settings-controls.css';
import '../styles/settings-reset.css';
import '../styles/settings-responsive.css';
import '../styles/settings-navigation.css';
import '../styles/mobile-web.css';
import '../styles/app-search.css';

const DEFAULT_SETTINGS_PAGE: SettingsPageId = 'overview';

export type SettingsWorkspaceProps = {
  open: boolean;
  embedded?: boolean;
  beforeLogin?: boolean;
  nativeWindow?: boolean;
  onClose: () => void;
  /**
   * 打开时先落到哪一屏。每次 `open` 从 false 变 true 都会重新应用 ——
   * 否则"先关掉、再从损坏弹窗点进来"会停在用户上次看的那个分区上。
   */
  initialSection?: SectionId;
  searchTarget?: SettingsSearchTarget | null;
  onOpenMaintenance?: (tool: MaintenanceTool) => void;
  onOpenRecalls?: (kind: 'c2c' | 'group', conv: string) => void;
  onOpenJoinedProjectGroup?: (isActive: () => boolean) => Promise<boolean>;
  recallDetails?: ReactNode;
  onCloseRecalls?: () => void;
  isCurrentSource?: () => boolean;
  navigationGuard?: { current: SettingsNavigation | null };
};

export type SettingsPageContentProps = Pick<
  SettingsWorkspaceProps,
  | 'searchTarget'
  | 'recallDetails'
  | 'onCloseRecalls'
  | 'isCurrentSource'
  | 'onOpenJoinedProjectGroup'
> & {
  activePage: SettingsPageId;
  target: ResolvedSettingsTarget;
  linkedTarget: SettingsSearchTarget | null;
  navigateToSetting: NonNullable<ContextType<typeof SettingsNavigateContext>>;
  requestClose: () => void;
  onOpenMaintenance: NonNullable<SettingsWorkspaceProps['onOpenMaintenance']>;
  onOpenRecalls: NonNullable<SettingsWorkspaceProps['onOpenRecalls']>;
  hasFeedbackDraft?: boolean;
};

export function SettingsWorkspace({
  PageContent,
  ...props
}: SettingsWorkspaceProps & {
  PageContent: ComponentType<SettingsPageContentProps>;
}): ReactElement {
  return (
    <PageSnapshotsFallback scope="bootstrap-settings">
      <BeforeLoginSettingsContext.Provider value={props.beforeLogin ?? false}>
        <SettingsContent {...props} PageContent={PageContent} />
      </BeforeLoginSettingsContext.Provider>
    </PageSnapshotsFallback>
  );
}

export function SettingsPageLoading({
  activePage,
  framed = true,
}: Pick<SettingsPageContentProps, 'activePage'> & { framed?: boolean }) {
  const beforeLogin = useContext(BeforeLoginSettingsContext);
  const remote = useRemoteClient();
  const reset = useContext(SettingsResetContext);
  const header = getSettingsPageHeader(activePage, { beforeLogin, remote });
  const resetLabel = '恢复本页默认设置';
  const content = (
    <div className="weq-set">
      <header className="weq-set-head">
        <div className="weq-set-head-title">
          <div className="weq-set-head-label">
            <span className="weq-set-head-icon" aria-hidden>
              <SettingsPageIcon page={activePage} />
            </span>
            <h3 className="weq-set-title">{header.title}</h3>
          </div>
          {header.scope ? <span className="weq-settings-scope">{header.scope.label}</span> : null}
          {header.badge ? <span className="weq-set-badge">{header.badge}</span> : null}
        </div>
        {header.hasPageReset ? (
          <div className="weq-settings-page-reset" data-setting-id={`settings-reset-${activePage}`}>
            <button
              type="button"
              className="weq-set-btn weq-set-btn-soft weq-settings-reset-button"
              data-danger="outline"
              aria-label={resetLabel}
              title={resetLabel}
              tabIndex={reset ? undefined : -1}
              onClick={reset ? () => reset.open({ page: reset.page }) : undefined}
            >
              <RotateCcw size={14} aria-hidden />
              <span>恢复本页默认</span>
            </button>
          </div>
        ) : null}
        {header.desc ? <p className="weq-set-desc">{header.desc}</p> : null}
        {header.scope?.detail ? <p className="weq-set-desc">{header.scope.detail}</p> : null}
      </header>
      <PanelLoading />
    </div>
  );
  if (!framed) return content;
  return (
    <div
      style={{
        display: 'flex',
        flex: 1,
        minWidth: 0,
        minHeight: 0,
        flexDirection: 'column',
        height: '100%',
      }}
    >
      <div data-settings-page={activePage} className="weq-settings-page weq-settings-body">
        {content}
      </div>
    </div>
  );
}

function SettingsContent({
  open,
  embedded = false,
  beforeLogin = false,
  nativeWindow = false,
  onClose,
  initialSection,
  searchTarget,
  onOpenMaintenance = () => {},
  onOpenRecalls = () => {},
  onOpenJoinedProjectGroup,
  recallDetails,
  onCloseRecalls,
  isCurrentSource,
  navigationGuard,
  PageContent,
}: SettingsWorkspaceProps & {
  PageContent: ComponentType<SettingsPageContentProps>;
}): ReactElement | null {
  const notificationToast = useToastApi();
  const surface = clientSurface(useRemoteClient());
  const hasExplicitTarget = initialSection !== undefined || searchTarget != null;
  const target = useMemo(
    () =>
      resolveSettingsTarget(searchTarget ?? { section: initialSection ?? DEFAULT_SETTINGS_PAGE }),
    [initialSection, searchTarget],
  );
  const [linkedTarget, setLinkedTarget] = useState<SettingsSearchTarget | null>(null);
  useEffect(() => setLinkedTarget(null), [initialSection, searchTarget]);
  const [savedPage, setActiveId] = usePageState<SettingsPageId | 'notification-badges'>(
    'settings:active',
    () => target.section,
    z.custom<SettingsPageId | 'notification-badges'>(
      (value) =>
        value === 'notification-badges' ||
        (typeof value === 'string' && Object.hasOwn(SETTINGS_PAGE_LABELS, value)),
    ),
  );
  const activeId =
    savedPage === 'notification-badges'
      ? resolveSettingsTarget({ section: savedPage }).section
      : savedPage;
  const packUpdate = useEnhancementUpdateBadge();
  const locked = useAppLock((state) => state.locked);
  const singleColumn = useMobileWebLayout();
  const [nav, setNav] = useState<HTMLElement | null>(null);
  const detailLayerRef = useRef<HTMLDivElement>(null);
  const searchResultsRef = useRef<HTMLDivElement>(null);
  const pageRef = useRef<HTMLDivElement>(null);
  const tabActive = useTabActive();
  const [query, setQuery] = useState<string | null>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const searchButton = useRef<HTMLButtonElement>(null);
  const searching = query !== null;
  const keyword = query?.trim();
  useEffect(() => {
    if (searching) searchInput.current?.focus();
  }, [searching, singleColumn]);
  useEffect(() => {
    if (!open) setQuery(null);
  }, [open]);
  const openSettingsSearch = useEffectEvent(() => {
    const focus = () => {
      setQuery((current) => current ?? '');
      requestAnimationFrame(() => {
        searchInput.current?.focus();
        searchInput.current?.select();
      });
    };
    if (singleColumn && mobileDetailOpen) {
      requestNavigation(() => {
        setMobileDetailOpen(false);
        focus();
      });
    } else {
      focus();
    }
  });
  useEffect(() => {
    if (!open || locked || (embedded && !tabActive)) return;
    const onShortcut = (event: KeyboardEvent) => {
      const modifier = IS_MAC ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      if (
        !modifier ||
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229 ||
        event.altKey ||
        event.shiftKey ||
        event.key.toLowerCase() !== 'f' ||
        hasActiveModal()
      )
        return;
      event.preventDefault();
      openSettingsSearch();
    };
    window.addEventListener('keydown', onShortcut);
    return () => window.removeEventListener('keydown', onShortcut);
  }, [open, locked, embedded, tabActive]);
  const [mobileDetailOpen, setMobileDetailOpen] = useState(!singleColumn || hasExplicitTarget);
  const [detailFromDirectory, setDetailFromDirectory] = useState(!hasExplicitTarget);
  const [detailReturns, setDetailReturns] = useState<
    Array<{ page: SettingsPageId; target: SettingsSearchTarget | null }>
  >([]);
  const activePage = settingFeatureAllowed({ section: activeId }, surface)
    ? activeId
    : DEFAULT_SETTINGS_PAGE;
  const snapshots = usePageSnapshotReset('workspace:main:设置');
  const activeKey = usePageSnapshotKey('settings:active');
  useEffect(() => {
    if (!open || !activeKey) return;
    try {
      pageSnapshots.write(activeKey, activeId);
    } catch {
      notificationToast.push({ tone: 'error', title: '设置页面位置保存失败' });
    }
  }, [open, activeKey, activeId, notificationToast]);
  const activeSnapshots = usePageSnapshotReset('workspace:main:设置', `settings:${activeId}`);
  const feedbackSnapshots = usePageSnapshotReset('workspace:main:设置', 'settings:feedback');
  const [closing, setClosing] = useState(false);
  const guard = useDraftClose(() => setClosing(true), null);
  const alive = useRef(open);
  useEffect(() => {
    alive.current = open;
    return () => {
      alive.current = false;
    };
  }, [open]);
  const [pendingNavigation, setPendingNavigation] = useState<{
    navigate: () => void;
    resolve?: (allow: boolean) => void;
  } | null>(null);
  useEffect(() => {
    if (open) return;
    setPendingNavigation((current) => {
      current?.resolve?.(false);
      return null;
    });
  }, [open]);
  const snapshotDraft = useCallback(
    () => ({ dirty: snapshots.hasDrafts(), busy: false }),
    [snapshots],
  );
  const inspectDraftState = useCallback((): 'clean' | 'dirty' | 'busy' => {
    const drafts = [...guard.drafts].filter((read) => read !== snapshotDraft).map((read) => read());
    if (drafts.some((draft) => draft.busy)) return 'busy';
    if (activeSnapshots.hasDrafts() || drafts.some((draft) => draft.dirty)) return 'dirty';
    return 'clean';
  }, [activeSnapshots, guard.drafts, snapshotDraft]);
  const requestNavigation = useCallback(
    (navigate: () => void, options?: MobileBackOptions): void | Promise<void> => {
      const check = () => {
        if (!alive.current) return;
        if (options?.swipeApproved) {
          navigate();
          return;
        }
        const state = inspectDraftState();
        if (state === 'busy') return;
        if (state === 'clean') {
          navigate();
          return;
        }
        setPendingNavigation((current) => current ?? { navigate });
      };
      if (hasPendingSettingsSaves()) return flushSettingsSaves().then(check);
      check();
    },
    [inspectDraftState],
  );
  const switchSection = useCallback(
    (section: SettingsPageId, showMobileDetail: boolean, fromDirectory: boolean) => {
      if (!settingFeatureAllowed({ section }, surface)) section = DEFAULT_SETTINGS_PAGE;
      const apply = () => {
        setQuery(null);
        if (section === 'model-usage')
          setLinkedTarget((current) => (current?.apiUsagePeriod ? null : current));
        setActiveId(section);
        setDetailReturns([]);
        setDetailFromDirectory(fromDirectory);
        setMobileDetailOpen(showMobileDetail);
      };
      if (section === activeId) apply();
      else requestNavigation(apply);
    },
    [activeId, requestNavigation, setActiveId, surface],
  );
  const navigateToSetting: SettingsPageContentProps['navigateToSetting'] = (
    section,
    settingId,
    options,
  ) => {
    const next = resolveSettingsTarget({
      section: section as SectionId,
      settingId,
    });
    if (surface === 'standalone-web' && !settingFeatureAllowed(next, surface)) return;
    requestNavigation(() => {
      if (singleColumn && mobileDetailOpen) {
        setDetailReturns((current) => [...current, { page: activePage, target: linkedTarget }]);
      }
      setLinkedTarget({ ...next, ...options, revision: Date.now() });
      setActiveId(next.section);
      setMobileDetailOpen(true);
    });
  };
  const applyEntry = useEffectEvent((section: SettingsPageId, explicit: boolean) => {
    switchSection(explicit ? section : activeId, !singleColumn || explicit, !explicit);
  });
  useEffect(() => {
    if (!open || !navigationGuard) return;
    navigationGuard.current = requestNavigation;
    return () => {
      if (navigationGuard.current === requestNavigation) navigationGuard.current = null;
    };
  }, [open, navigationGuard, requestNavigation]);
  useEffect(() => {
    if (!closing) return;
    // 子页先卸载并写回滚动快照，再统一清除，避免关闭后旧位置重新写入。
    try {
      snapshots.reset();
    } catch {
      notificationToast.push({
        tone: 'error',
        title: '设置页面状态清除失败',
        detail: '请检查本机存储后重试。',
      });
      setClosing(false);
      return;
    }
    setActiveId(DEFAULT_SETTINGS_PAGE);
    setMobileDetailOpen(false);
    onClose();
    setClosing(false);
  }, [closing, snapshots, setActiveId, onClose, notificationToast]);
  useEffect(() => {
    guard.drafts.add(snapshotDraft);
    return () => {
      guard.drafts.delete(snapshotDraft);
    };
  }, [guard.drafts, snapshotDraft]);

  useEffect(() => {
    if (open) applyEntry(target.section, hasExplicitTarget);
  }, [open, target, hasExplicitTarget]);

  useEffect(() => {
    // 多栏始终显示当前详情，回到单栏时继续显示同一页。
    if (open && !closing && !singleColumn && !mobileDetailOpen) setMobileDetailOpen(true);
  }, [open, closing, singleColumn, mobileDetailOpen]);

  useLayoutEffect(() => {
    // 多栏或外部直达具体设置页时在首帧前对齐目录高亮；单栏从子页返回目录保留原滚位，不重新 scrollIntoView。
    if (open && (!singleColumn || hasExplicitTarget)) {
      nav
        ?.querySelector<HTMLElement>('.weq-settings-nav-item.is-active')
        ?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    }
  }, [nav, open, activePage, singleColumn, hasExplicitTarget]);

  const requestClose = (options?: MobileBackOptions): void | Promise<void> => {
    const finish = () => {
      if (!alive.current) return;
      if (options?.swipeApproved) {
        setClosing(true);
        return;
      }
      guard.requestClose();
    };
    if (hasPendingSettingsSaves()) {
      return flushSettingsSaves().then(finish);
    }
    finish();
  };
  const previousDetail = singleColumn ? detailReturns.at(-1) : undefined;
  const returnToDirectory =
    singleColumn && mobileDetailOpen && detailFromDirectory && !previousDetail;
  const backLabel = previousDetail
    ? `返回${SETTINGS_PAGE_LABELS[previousDetail.page]}`
    : returnToDirectory
      ? '返回设置'
      : beforeLogin
        ? '关闭设置'
        : '返回';
  const beforeSwipeBack = (): boolean | Promise<boolean> => {
    if (searching) return true;
    const state = inspectDraftState();
    if (state === 'busy') return false;
    if (state === 'dirty') {
      return new Promise<boolean>((resolve) => {
        setPendingNavigation((current) => {
          if (current) {
            resolve(false);
            return current;
          }
          return {
            navigate: () => {},
            resolve,
          };
        });
      });
    }
    return true;
  };
  const back = (options?: MobileBackOptions): void | Promise<void> => {
    if (searching) {
      closeSearch();
    } else if (previousDetail) {
      return requestNavigation(() => {
        setDetailReturns((current) => current.slice(0, -1));
        setActiveId(previousDetail.page);
        setLinkedTarget(previousDetail.target);
      }, options);
    } else if (returnToDirectory) {
      return requestNavigation(() => {
        setLinkedTarget(null);
        setMobileDetailOpen(false);
      }, options);
    } else if (beforeLogin) return requestClose(options);
    else return requestNavigation(onClose, options);
  };
  useMobileBack(
    Boolean(nav) &&
      open &&
      !closing &&
      singleColumn &&
      (searching || (mobileDetailOpen && (returnToDirectory || Boolean(previousDetail)))),
    back,
    30,
    () =>
      searching ? (searchResultsRef.current ?? nav?.parentElement ?? null) : detailLayerRef.current,
    'page',
    beforeSwipeBack,
  );
  useMobileBack(
    embedded && tabActive && open && !closing && Boolean(onClose),
    back,
    20,
    () =>
      pageRef.current?.closest<HTMLElement>('.weq-web-shell .app-shell > .chat-main') ??
      pageRef.current,
    'page',
    beforeSwipeBack,
  );
  const closeOnEscape = searching ? closeSearch : requestClose;
  useSurfaceEscape(
    pageRef,
    embedded ? closeOnEscape : undefined,
    embedded && tabActive && open && !closing,
    false,
    false,
  );
  const nativeCloseRef = useRef(requestClose);
  nativeCloseRef.current = requestClose;
  useEffect(() => {
    if (!nativeWindow || !open) return;
    const ipc = window.electron?.ipcRenderer;
    const off = ipc?.on('bootstrap-settings:request-close', () => nativeCloseRef.current());
    ipc?.send('bootstrap-settings:close-ready');
    return off;
  }, [nativeWindow, open]);

  if (!open || closing) return null;

  function closeSearch() {
    setQuery(null);
    requestAnimationFrame(() => searchButton.current?.focus());
  }
  function selectResult(result: ResolvedSettingsTarget) {
    if (!settingFeatureAllowed(result, surface)) return;
    requestNavigation(() => {
      setQuery(null);
      setLinkedTarget({ ...result, revision: Date.now() });
      setActiveId(result.section);
      setDetailReturns([]);
      setDetailFromDirectory(true);
      setMobileDetailOpen(true);
    });
  }
  const directoryHeader = searching ? (
    <div className="weq-settings-search" role="search">
      <Search size={16} aria-hidden />
      <input
        ref={searchInput}
        aria-label="搜索设置"
        placeholder="搜索设置"
        value={query}
        maxLength={80}
        onChange={(event) => setQuery(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            closeSearch();
          } else if (
            event.key === 'Enter' ||
            event.key === 'ArrowDown' ||
            event.key === 'ArrowUp'
          ) {
            const buttons = [
              ...(nav?.querySelectorAll<HTMLButtonElement>('.weq-settings-results button') ?? []),
            ];
            if (!buttons.length) return;
            event.preventDefault();
            if (event.key === 'Enter') buttons[0]?.click();
            else if (event.key === 'ArrowDown') buttons[0]?.focus();
            else buttons.at(-1)?.focus();
          }
        }}
      />
      {query ? (
        <button
          type="button"
          className="weq-settings-search-clear"
          aria-label="清空搜索"
          title="清空搜索"
          onClick={() => {
            setQuery('');
            searchInput.current?.focus();
          }}
        >
          <X size={13} aria-hidden />
        </button>
      ) : null}
      <button
        type="button"
        className="weq-settings-search-close"
        aria-label="关闭搜索"
        title="关闭搜索"
        onClick={closeSearch}
      >
        <X size={17} aria-hidden />
      </button>
    </div>
  ) : (
    <>
      {singleColumn ? <strong>设置</strong> : <h2 className="weq-settings-nav-title">设置</h2>}
      <button
        ref={searchButton}
        className="weq-settings-search-open"
        type="button"
        aria-label="搜索设置"
        aria-keyshortcuts={IS_MAC ? 'Meta+F' : 'Control+F'}
        title={IS_MAC ? '搜索设置（⌘F）' : '搜索设置（Ctrl+F）'}
        onClick={() => setQuery('')}
      >
        <Search size={singleColumn ? 22 : 17} aria-hidden />
      </button>
    </>
  );

  const directoryBackLabel = beforeLogin ? '关闭设置' : '返回';
  const directoryInert = singleColumn && mobileDetailOpen;
  const settingsSection = (
    <section
      className="weq-settings-dialog weq-mobile-settings"
      data-mobile-detail={mobileDetailOpen || undefined}
      data-mobile-back-to-directory={returnToDirectory || undefined}
      role="region"
      aria-label="设置"
      onMouseDown={(e) => e.stopPropagation()}
    >
      <header
        className="weq-mobile-settings-header weq-mobile-settings-directory-header"
        inert={directoryInert || undefined}
        aria-hidden={directoryInert || undefined}
      >
        {!nativeWindow && (
          <button
            type="button"
            aria-label={directoryBackLabel}
            title={directoryBackLabel}
            onClick={() => mobileBack() || back()}
          >
            <ArrowLeft size={22} />
          </button>
        )}
        {directoryHeader}
      </header>
      <nav
        ref={setNav}
        className="weq-settings-nav"
        aria-label="设置页面"
        inert={directoryInert || undefined}
        aria-hidden={directoryInert || undefined}
      >
        {!singleColumn && (
          <div className={`weq-settings-nav-heading${searching ? ' is-searching' : ''}`}>
            {directoryHeader}
          </div>
        )}
        {keyword && (
          <div
            ref={searchResultsRef}
            className="weq-settings-nav-groups weq-settings-results"
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                closeSearch();
                return;
              }
              if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
              const buttons = [
                ...event.currentTarget.querySelectorAll<HTMLButtonElement>('button'),
              ];
              if (!buttons.length) return;
              const index = buttons.indexOf(event.target as HTMLButtonElement);
              if (index < 0) return;
              event.preventDefault();
              event.stopPropagation();
              if (event.key === 'Home') buttons[0]?.focus();
              else if (event.key === 'End') buttons.at(-1)?.focus();
              else if (event.key === 'ArrowDown') buttons[(index + 1) % buttons.length]?.focus();
              else if (index === 0) searchInput.current?.focus();
              else buttons[index - 1]?.focus();
            }}
          >
            <SettingsSearchResults keyword={keyword} surface={surface} onSelect={selectResult} />
          </div>
        )}
        <div className="weq-settings-nav-groups" hidden={Boolean(keyword)}>
          {SETTINGS_NAV_GROUPS.map(({ id, label, sections }) => {
            const pages = sections.filter((page) =>
              settingFeatureAllowed({ section: page }, surface),
            );
            if (!pages.length) return null;
            return (
              <div className="weq-settings-nav-group" key={id}>
                {id === 'overview' ? null : (
                  <h3 className="weq-settings-nav-group-title">{label}</h3>
                )}
                <ul aria-label={id === 'overview' ? undefined : label}>
                  {pages.map((page) => (
                    <li key={page}>
                      <button
                        type="button"
                        className={`weq-settings-nav-item${page === activePage ? ' is-active' : ''}`}
                        aria-current={page === activePage ? 'page' : undefined}
                        onPointerEnter={() => void preloadSettingsPage(page)}
                        onFocus={() => void preloadSettingsPage(page)}
                        onClick={() => switchSection(page, true, true)}
                      >
                        <span
                          className="weq-settings-nav-icon weq-set-head-icon"
                          aria-hidden="true"
                        >
                          <SettingsPageIcon page={page} />
                        </span>
                        <span className="weq-settings-nav-label">
                          {SETTINGS_PAGE_LABELS[page]}
                          {packUpdate && page === 'enhancement-packs' ? (
                            <ReminderDot
                              className="weq-settings-update-mark"
                              aria-label="有增强包更新"
                            />
                          ) : null}
                        </span>
                        <ChevronRight
                          className="weq-mobile-settings-chevron"
                          size={18}
                          aria-hidden
                        />
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            );
          })}
        </div>
      </nav>
      <div ref={detailLayerRef} className="weq-settings-pages">
        {singleColumn && mobileDetailOpen ? (
          <header className="weq-mobile-settings-header weq-mobile-settings-detail-header">
            <button
              type="button"
              aria-label={backLabel}
              title={backLabel}
              onClick={() => mobileBack() || back()}
            >
              <ArrowLeft size={22} />
            </button>
            <strong>设置</strong>
          </header>
        ) : null}
        {!singleColumn || mobileDetailOpen ? (
          <TabActivity active={!locked}>
            <PageContent
              activePage={activePage}
              target={target}
              linkedTarget={linkedTarget}
              searchTarget={searchTarget}
              navigateToSetting={navigateToSetting}
              requestClose={requestClose}
              onOpenMaintenance={onOpenMaintenance}
              onOpenRecalls={onOpenRecalls}
              onOpenJoinedProjectGroup={onOpenJoinedProjectGroup}
              recallDetails={recallDetails}
              onCloseRecalls={onCloseRecalls}
              isCurrentSource={isCurrentSource}
              hasFeedbackDraft={activePage === 'overview' && feedbackSnapshots.hasDrafts()}
            />
          </TabActivity>
        ) : null}
      </div>
    </section>
  );

  return (
    <DraftCloseContext.Provider value={guard.drafts}>
      {embedded ? (
        <div
          ref={pageRef}
          className="weq-workspace-page weq-workspace-embedded-page"
          role="region"
          aria-label="设置"
          tabIndex={-1}
        >
          <PageSnapshotScope name="workspace:main:设置">
            <PageScrollSnapshot
              style={{
                display: 'flex',
                flex: 1,
                minWidth: 0,
                minHeight: 0,
                flexDirection: 'column',
              }}
            >
              {settingsSection}
            </PageScrollSnapshot>
          </PageSnapshotScope>
        </div>
      ) : (
        <WorkspacePage
          title="设置"
          onClose={closeOnEscape}
          onNavigate={onClose}
          onBack={back}
          beforeSwipeBack={beforeSwipeBack}
          standalone
        >
          {settingsSection}
        </WorkspacePage>
      )}
      {pendingNavigation && (
        <Modal
          onClose={() => {
            const resolve = pendingNavigation.resolve;
            setPendingNavigation(null);
            resolve?.(false);
          }}
          className="weq-message-modal"
          labelledBy="weq-settings-leave-title"
        >
          <div className="weq-dialog weq-dialog-warning">
            <div className="weq-dialog-head">
              <span className="weq-dialog-icon" aria-hidden>
                <AlertTriangle size={20} strokeWidth={1.85} />
              </span>
              <h3 id="weq-settings-leave-title" className="weq-dialog-title">
                当前设置尚未保存
              </h3>
              <button
                type="button"
                className="weq-dialog-x"
                aria-label="继续编辑"
                onClick={() => {
                  const resolve = pendingNavigation.resolve;
                  setPendingNavigation(null);
                  resolve?.(false);
                }}
              >
                <X size={16} />
              </button>
            </div>
            <div className="weq-dialog-body">
              先留在当前页保存，或暂时离开。暂时离开会保留未保存内容，返回后可继续编辑。
            </div>
            <div className="weq-dialog-foot">
              <button
                type="button"
                className="weq-action-soft"
                onClick={() => {
                  const { navigate, resolve } = pendingNavigation;
                  setPendingNavigation(null);
                  navigate();
                  resolve?.(true);
                }}
              >
                暂时离开
              </button>
              <button
                type="button"
                className="weq-action-primary"
                onClick={() => {
                  const resolve = pendingNavigation.resolve;
                  setPendingNavigation(null);
                  resolve?.(false);
                  const body = nav?.parentElement?.querySelector('.weq-settings-body');
                  const save = [
                    ...(body?.querySelectorAll<HTMLButtonElement>('button') ?? []),
                  ].find((button) => !button.disabled && button.textContent?.includes('保存'));
                  const control =
                    save ?? body?.querySelector<HTMLElement>('input, textarea, select');
                  control?.scrollIntoView?.({ block: 'center' });
                  control?.focus();
                }}
              >
                先保存
              </button>
            </div>
          </div>
        </Modal>
      )}
    </DraftCloseContext.Provider>
  );
}
