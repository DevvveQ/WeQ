import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { usePageEscape, useSurfaceEscape } from '../lib/surfaceEscape';
import { fadeInSurface, prefersReducedMotion, surfaceMotionTiming } from '../lib/surfaceMotion';
import { TabActivity } from './RetainedTabs';
import { PageSnapshotScope } from './PageSnapshots';
import { PageScrollSnapshot } from './PageScrollSnapshot';
import { useMobileBack } from '../hooks/useMobileNavigation';
import type { MobileBackOptions } from '../lib/mobileNavigation';
import { useMobileWebLayout } from '../hooks/useMobileWebViewport';
import '../styles/workspace-surfaces.css';
import '../styles/page-chrome.css';
import { type Page, PagesContext, type Placement } from './WorkspacePages.shared';

export function WorkspacePages({
  navigationKey,
  suspended = false,
  onNavigate,
  children,
}: {
  navigationKey: string;
  suspended?: boolean;
  onNavigate?: () => void;
  children: ReactNode;
}) {
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  const [sidecarHost, setSidecarHost] = useState<HTMLDivElement | null>(null);
  const [pages, setPages] = useState<Page[]>([]);
  const [active, select] = useState<string | null>(null);
  const [activeSidecar, selectSidecar] = useState<string | null>(null);
  const suspension = useRef<{ pages: Set<string>; selected: Set<string> } | null>(null);
  // 只挂起进入资料前的来源页；资料期间新打开的设置等页面仍可显示。
  if (suspended && !suspension.current)
    suspension.current = {
      pages: new Set(pages.map((page) => page.id)),
      selected: new Set([active, activeSidecar].filter((id): id is string => id !== null)),
    };
  if (!suspended) suspension.current = null;
  const suspendedPages = suspension.current;
  const pagesRef = useRef(pages);
  pagesRef.current = pages;
  const previousNavigation = useRef(navigationKey);
  const navigateRef = useRef(onNavigate);
  navigateRef.current = onNavigate;
  useEffect(() => {
    // 临时查看资料不关闭来源工具；返回原 navigationKey 时直接恢复现场。
    if (suspended) return;
    if (previousNavigation.current === navigationKey) return;
    previousNavigation.current = navigationKey;
    for (const page of pagesRef.current)
      if (!page.retainOnNavigate) (page.navigate ?? page.close)();
    select(null);
    navigateRef.current?.();
  }, [navigationKey, suspended]);
  const register = useCallback((page: Page) => {
    setPages((current) => [...current.filter((item) => item.id !== page.id), page]);
    const selectPage = page.placement === 'sidecar' ? selectSidecar : select;
    selectPage(page.id);
    return () => {
      setPages((current) => current.filter((item) => item.id !== page.id));
      selectPage((current) =>
        current === page.id
          ? (pagesRef.current
              .filter((item) => item.id !== page.id && item.placement === page.placement)
              .at(-1)?.id ?? null)
          : current,
      );
    };
  }, []);
  return (
    <PagesContext.Provider
      value={{
        preservedPages: suspendedPages?.selected ?? new Set(),
        host,
        setHost,
        sidecarHost,
        setSidecarHost,
        pages: suspendedPages
          ? pages.map((page) => ({ ...page, suspended: suspendedPages.pages.has(page.id) }))
          : pages,
        active,
        select,
        activeSidecar,
        selectSidecar,
        register,
      }}
    >
      {children}
    </PagesContext.Provider>
  );
}

export function WorkspaceContent({ children }: { children: ReactNode }) {
  const context = useContext(PagesContext);
  const singleColumn = useMobileWebLayout();
  const mainPages =
    context?.pages.filter((page) => !page.suspended && page.placement === 'main') ?? [];
  const sidecars =
    context?.pages.filter((page) => !page.suspended && page.placement === 'sidecar') ?? [];
  const activeMainIndex = mainPages.findIndex((page) => page.id === context?.active);
  const mainOpen = activeMainIndex >= 0;
  const sidecarOpen = sidecars.length > 0 && !mainOpen;
  // 单栏下紧邻顶层的 1 层底层保留挂载并 inert 冻结，2 层及以下仍沿用卸载策略。
  const sidecarUnderlay = singleColumn && mainOpen && activeMainIndex === 0 && sidecars.length > 0;
  const baseUnderlay = singleColumn && mainOpen && activeMainIndex === 0 && sidecars.length === 0;
  const base = useRef<HTMLDivElement>(null);
  const sidecar = useRef<HTMLElement>(null);
  const previousMainOpen = useRef(mainOpen);
  const previousBaseUnderlay = useRef(baseUnderlay);
  const previousSidecarOpen = useRef(sidecarOpen);
  // 主页面关闭时仅在底层曾被隐藏/卸载时淡入；单栏已保活的底层直接承接露出，避免闪暗。
  useLayoutEffect(() => {
    if (previousMainOpen.current && !mainOpen && !previousBaseUnderlay.current) {
      fadeInSurface(base.current, { from: 0.9 });
    }
    previousMainOpen.current = mainOpen;
    previousBaseUnderlay.current = baseUnderlay;
  }, [mainOpen, baseUnderlay]);
  // 侧栏滑入只绑定宿主从关闭到打开，懒加载占位替换为正文或栏内切页时不重复滑入。
  useLayoutEffect(() => {
    const opened = !previousSidecarOpen.current && sidecarOpen;
    previousSidecarOpen.current = sidecarOpen;
    const node = sidecar.current;
    if (!opened || !node || typeof node.animate !== 'function' || prefersReducedMotion(node))
      return;
    const animation = node.animate(
      [
        { opacity: 0, translate: '6px 0' },
        { opacity: 1, translate: 'none' },
      ],
      { duration: surfaceMotionTiming.enter, easing: surfaceMotionTiming.easing },
    );
    void animation.finished.catch(() => {});
    return () => animation.cancel();
  }, [sidecarOpen]);
  return (
    <div className="weq-workspace-content">
      <div className="weq-workspace-split">
        <div className="weq-workspace-primary">
          <div className="weq-workspace-page-host" ref={context?.setHost} hidden={!mainOpen} />
          <div
            id="workspace-base-page"
            ref={base}
            className="weq-workspace-base"
            hidden={mainOpen && !baseUnderlay}
            inert={mainOpen || undefined}
            data-mobile-underlay={baseUnderlay ? 'true' : undefined}
          >
            <TabActivity active={!mainOpen} keepMounted={baseUnderlay}>
              {children}
            </TabActivity>
          </div>
        </div>
        <aside
          ref={sidecar}
          className="weq-workspace-sidecar"
          hidden={!sidecarOpen && !sidecarUnderlay}
          inert={sidecarUnderlay || undefined}
          data-mobile-underlay={sidecarUnderlay ? 'true' : undefined}
          aria-label="会话附属内容"
        >
          <div className="weq-workspace-sidecar-host" ref={context?.setSidecarHost} />
        </aside>
      </div>
    </div>
  );
}

export function WorkspacePage({
  title,
  onClose,
  onNavigate,
  onBack,
  beforeSwipeBack,
  children,
  placement = 'main',
  retainOnNavigate = false,
  standalone = false,
  mobileChrome = false,
}: {
  title: string;
  onClose?: () => void;
  onNavigate?: () => void;
  onBack?: (options?: MobileBackOptions) => void | Promise<void>;
  beforeSwipeBack?: () => boolean | Promise<boolean>;
  children: ReactNode;
  placement?: Placement;
  retainOnNavigate?: boolean;
  standalone?: boolean;
  mobileChrome?: boolean;
}) {
  const context = useContext(PagesContext);
  const singleColumn = useMobileWebLayout();
  const id = useId();
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const navigateRef = useRef(onNavigate);
  navigateRef.current = onNavigate;
  const backRef = useRef(onBack);
  backRef.current = onBack;
  const beforeSwipeBackRef = useRef(beforeSwipeBack);
  beforeSwipeBackRef.current = beforeSwipeBack;
  const ref = useRef<HTMLDivElement>(null);
  const register = context?.register;
  useLayoutEffect(
    () =>
      register?.({
        id,
        title,
        placement,
        retainOnNavigate,
        standalone,
        mobileChrome,
        close: () => closeRef.current?.(),
        navigate: () => (navigateRef.current ?? closeRef.current)?.(),
      }),
    [register, id, title, placement, retainOnNavigate, standalone, mobileChrome],
  );
  const mainPages =
    context?.pages.filter((page) => !page.suspended && page.placement === 'main') ?? [];
  const sidecars =
    context?.pages.filter((page) => !page.suspended && page.placement === 'sidecar') ?? [];
  const activeMainIndex = mainPages.findIndex((page) => page.id === context?.active);
  const selected =
    placement === 'sidecar' ? (context?.activeSidecar ?? sidecars.at(-1)?.id) : context?.active;
  const host = placement === 'sidecar' ? context?.sidecarHost : context?.host;
  const active =
    !context?.pages.find((page) => page.id === id)?.suspended &&
    (!context || selected === id) &&
    (placement !== 'sidecar' || activeMainIndex < 0);
  const underlay =
    singleColumn &&
    !active &&
    !context?.pages.find((page) => page.id === id)?.suspended &&
    (placement === 'main'
      ? activeMainIndex > 0 && mainPages[activeMainIndex - 1]?.id === id
      : activeMainIndex === 0 && selected === id);
  useMobileBack(
    active && Boolean(onClose),
    (options) => (backRef.current ? backRef.current(options) : closeRef.current?.()),
    20,
    () => {
      const node = ref.current;
      // 单栏从「更多」或未选会话的根标签进入第 1 层 WorkspacePage 时，
      // 必须拖动整个 .chat-main 才能露出背后的 .weq-mobile-more / .sidebar。
      if (
        singleColumn &&
        placement === 'main' &&
        activeMainIndex === 0 &&
        sidecars.length === 0 &&
        node?.closest('.weq-web-shell[data-mobile-base-empty]')
      ) {
        return node.closest<HTMLElement>('.weq-web-shell .app-shell > .chat-main') ?? node;
      }
      return node;
    },
    'page',
    beforeSwipeBack ? () => beforeSwipeBackRef.current?.() ?? true : undefined,
  );
  // 页面已登记 onBack；Esc 的关闭动作不再作为高优先级返回覆盖子页。
  useSurfaceEscape(ref, onClose, active, false, false);
  usePageEscape(ref, onClose, active && placement === 'sidecar');
  const content = (
    <div
      ref={ref}
      id={`${id}-page`}
      className={`weq-workspace-page${placement === 'sidecar' ? ' weq-workspace-sidecar-page' : ''}${context ? '' : ' weq-workspace-page-fallback'}`}
      role="region"
      aria-label={title}
      hidden={!active && !underlay}
      inert={underlay || undefined}
      data-mobile-underlay={underlay ? 'true' : undefined}
      tabIndex={-1}
    >
      <TabActivity active={active} keepMounted={underlay}>
        {active || underlay || context?.preservedPages.has(id) ? (
          <PageSnapshotScope name={`workspace:${placement}:${title}`}>
            <PageScrollSnapshot
              style={{
                display: 'flex',
                flex: 1,
                minWidth: 0,
                minHeight: 0,
                flexDirection: 'column',
              }}
            >
              {children}
            </PageScrollSnapshot>
          </PageSnapshotScope>
        ) : null}
      </TabActivity>
    </div>
  );
  return context ? (host ? createPortal(content, host) : null) : content;
}
