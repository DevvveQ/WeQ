import {
  useCallback,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { hasActiveModal, OverlayLayerContext, useOverlayLayerScope } from '../lib/overlayStack';
import { useSurfaceEscapeDismissal } from '../lib/surfaceEscape';
import { useSurfaceOutside } from '../lib/surfaceOutside';
import { useExitMotion } from '../hooks/useExitMotion';
import { IS_MAC } from '../lib/target.shared';
import { observeVisibleViewport, visibleViewport } from '../lib/visibleViewport';
import { RESTORE_SEARCH_EVENT } from './search/searchPosition.shared';
import { Regex, Search, X } from 'lucide-react';

export function TitleBarSearch({
  query,
  onQueryChange,
  regexSearch,
  onRegexSearch,
  onSearchFocus,
  onSearchDismiss,
  results,
  persistent = false,
  hiddenTrigger = false,
}: {
  query: string;
  onQueryChange: (query: string) => void;
  regexSearch?: boolean;
  onRegexSearch?: (enabled: boolean) => void;
  onSearchFocus?: () => void;
  onSearchDismiss?: () => void;
  results?: ReactNode;
  persistent?: boolean;
  /** 隐藏标题栏常驻搜索 UI，仅在 Cmd/Ctrl+K 呼出时临时展开。 */
  hiddenTrigger?: boolean;
}) {
  const [pinned, setPinned] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [suppressHover, setSuppressHover] = useState(false);
  const [inputFocused, setInputFocused] = useState(false);
  const [activeOptionId, setActiveOptionId] = useState<string | undefined>(undefined);
  const [position, setPosition] = useState<CSSProperties>({});
  const panelId = useId();
  const root = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const forceInputFocus = useRef(false);
  const lastResults = useRef<ReactNode>(null);
  const shortcutLabel = IS_MAC ? '⌘K' : 'Ctrl+K';
  const effectivePersistent = persistent && !hiddenTrigger;
  const expanded = pinned || (!hiddenTrigger && !effectivePersistent && hovered && !suppressHover);
  const triggerHiddenCollapsed = hiddenTrigger && !expanded;
  const panelOpen = expanded && Boolean(results);
  const showPanel = useExitMotion(panel, panelOpen);
  const { layer, scope } = useOverlayLayerScope(showPanel, { elementRef: panel });
  useLayoutEffect(() => {
    if (panelOpen) lastResults.current = results;
    else if (!showPanel) lastResults.current = null;
  }, [panelOpen, results, showPanel]);

  useEffect(() => {
    if (pinned && (forceInputFocus.current || !panel.current?.contains(document.activeElement)))
      input.current?.focus();
    forceInputFocus.current = false;
  }, [pinned]);

  const collapse = useCallback(() => {
    setPinned(false);
    setHovered(false);
    setSuppressHover(true);
    input.current?.blur();
  }, []);
  const dismiss = useCallback(() => {
    collapse();
    returnFocus.current = null;
    onSearchDismiss?.();
  }, [collapse, onSearchDismiss]);
  const handleBack = useCallback(() => {
    const back = panel.current?.querySelector<HTMLButtonElement>('[data-search-back]');
    if (back) {
      back.click();
      return;
    }
    const previous = returnFocus.current;
    dismiss();
    if (previous?.isConnected && previous !== document.body)
      previous.focus({ preventScroll: true });
    else root.current?.querySelector('button')?.focus({ preventScroll: true });
  }, [dismiss]);
  useSurfaceEscapeDismissal(panel, handleBack, panelOpen, false);
  useSurfaceOutside(panel, dismiss, panelOpen, { anchor: root.current, consume: false });

  const hadResults = useRef(false);
  useEffect(() => {
    if (hadResults.current && !results) {
      collapse();
      returnFocus.current = null;
    }
    hadResults.current = Boolean(results);
  }, [collapse, results]);

  const openKeyboardSearch = useEffectEvent((focusInput: boolean) => {
    const el = root.current;
    if (!el) return false;
    if (hiddenTrigger) {
      const host = el.parentElement;
      if (!host?.getClientRects().length || host.closest('[inert], [hidden], [aria-hidden="true"]'))
        return false;
    } else if (!el.getClientRects().length || !el.offsetWidth) {
      return false;
    }
    const active = document.activeElement;
    if (
      (focusInput || !returnFocus.current) &&
      active instanceof HTMLElement &&
      !el.contains(active) &&
      !panel.current?.contains(active)
    )
      returnFocus.current = active;
    forceInputFocus.current = focusInput;
    setSuppressHover(false);
    setPinned(true);
    onSearchFocus?.();
    if (pinned && focusInput) input.current?.focus();
    return true;
  });

  useEffect(() => {
    const onShortcut = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229 ||
        event.key.toLowerCase() !== 'k' ||
        event.metaKey === event.ctrlKey ||
        event.altKey ||
        event.shiftKey ||
        hasActiveModal() ||
        !openKeyboardSearch(true)
      )
        return;
      event.preventDefault();
    };
    const onRestore = () => openKeyboardSearch(false);
    window.addEventListener('keydown', onShortcut);
    window.addEventListener(RESTORE_SEARCH_EVENT, onRestore);
    return () => {
      window.removeEventListener('keydown', onShortcut);
      window.removeEventListener(RESTORE_SEARCH_EVENT, onRestore);
    };
  }, []);

  // 在输入框聚焦时标出回车会触发的第一条结果，并同步 aria-activedescendant。
  useLayoutEffect(() => {
    const container = panel.current;
    let marked: HTMLButtonElement | null = null;
    const clearMarked = () => {
      if (!marked) return;
      marked.removeAttribute('data-search-active');
      if (marked.id === 'weq-search-active-option') marked.removeAttribute('id');
      marked = null;
    };
    const sync = () => {
      const next =
        panelOpen && inputFocused && container && query.trim()
          ? container.querySelector<HTMLButtonElement>(
              'button[role="option"][data-search-hit-key]:not(:disabled)',
            )
          : null;
      if (next === marked) return;
      clearMarked();
      if (!next) {
        setActiveOptionId(undefined);
        return;
      }
      if (!next.id) next.id = 'weq-search-active-option';
      next.setAttribute('data-search-active', 'true');
      marked = next;
      setActiveOptionId(next.id);
    };
    sync();
    if (!container || !panelOpen || !inputFocused || !query.trim()) {
      return () => clearMarked();
    }
    const observer = new MutationObserver(sync);
    observer.observe(container, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['disabled'],
    });
    return () => {
      observer.disconnect();
      clearMarked();
    };
  }, [panelOpen, inputFocused, query, results]);

  useLayoutEffect(() => {
    if (!panelOpen) return;
    const margin = 8;
    const gap = 6;
    const update = () => {
      const rect = root.current?.getBoundingClientRect();
      if (!rect) return;
      const vp = visibleViewport(window);
      const width = Math.min(720, Math.max(1, vp.width - margin * 2));
      const maxAvailable = Math.max(0, vp.height - margin * 2);
      const clampedBottom = Math.max(
        vp.top + margin,
        Math.min(rect.bottom, vp.top + vp.height - margin),
      );
      const clampedTop = Math.max(vp.top + margin, Math.min(rect.top, vp.top + vp.height - margin));
      const spaceBelow = Math.max(0, vp.top + vp.height - clampedBottom - gap - margin);
      const spaceAbove = Math.max(0, clampedTop - vp.top - gap - margin);
      const flip = spaceBelow < 180 && spaceAbove > spaceBelow;
      setPosition({
        left: Math.max(vp.left + margin, Math.min(rect.left, vp.left + vp.width - width - margin)),
        ...(flip
          ? {
              top: 'auto',
              bottom: Math.max(
                margin,
                window.innerHeight - Math.min(vp.top + vp.height - margin, clampedTop - gap),
              ),
              maxHeight: Math.min(maxAvailable, spaceAbove),
            }
          : {
              top: Math.max(vp.top + margin, clampedBottom + gap),
              bottom: 'auto',
              maxHeight: Math.min(maxAvailable, spaceBelow),
            }),
        width,
        overflowY: 'auto',
      });
    };
    update();
    return observeVisibleViewport(window, update);
  }, [panelOpen]);

  useEffect(() => {
    if (!expanded || panelOpen) return;
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) dismiss();
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [dismiss, expanded, panelOpen]);

  return (
    <div
      ref={root}
      className={`weq-titlebar-search${effectivePersistent || expanded ? ' is-expanded' : ''}${effectivePersistent ? ' is-persistent' : ''}${triggerHiddenCollapsed ? ' is-trigger-hidden' : hiddenTrigger ? ' is-trigger-hidden-open' : ''}`}
      aria-hidden={triggerHiddenCollapsed || undefined}
      onPointerEnter={(event) => {
        if (hiddenTrigger || event.pointerType !== 'mouse') return;
        setHovered(true);
        setSuppressHover(false);
      }}
      onPointerLeave={(event) => {
        if (hiddenTrigger || event.pointerType !== 'mouse') return;
        setHovered(false);
        setSuppressHover(false);
      }}
      onKeyDown={(event) => {
        if (
          event.defaultPrevented ||
          event.nativeEvent.isComposing ||
          event.nativeEvent.keyCode === 229
        )
          return;
        const target = event.target;
        if (
          !(target instanceof HTMLElement) ||
          (!root.current?.contains(target) && !panel.current?.contains(target))
        )
          return;
        if (event.key === 'Escape' && expanded && !panelOpen) {
          event.preventDefault();
          event.stopPropagation();
          handleBack();
          return;
        }
        if (
          !panelOpen ||
          !['ArrowDown', 'ArrowUp', 'Enter'].includes(event.key) ||
          event.ctrlKey ||
          event.metaKey ||
          event.altKey ||
          event.shiftKey
        )
          return;
        if (
          target !== input.current &&
          !target.matches('[data-search-row-input], button[data-search-hit-key]')
        )
          return;
        if (event.key === 'Enter' && target instanceof HTMLButtonElement) return;
        const rows = [
          ...(panel.current?.querySelectorAll<HTMLButtonElement>(
            'button[data-search-hit-key]:not(:disabled)',
          ) ?? []),
        ];
        if (!rows.length) return;
        if (event.key === 'Enter') {
          if (!query.trim()) return;
          const primary = panel.current?.querySelector<HTMLButtonElement>(
            'button[role="option"][data-search-hit-key]:not(:disabled)',
          );
          if (!primary) return;
          event.preventDefault();
          event.stopPropagation();
          if (!event.repeat) primary.click();
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        const current = rows.indexOf(target as HTMLButtonElement);
        const next =
          event.key === 'ArrowDown' ? current + 1 : current === -1 ? rows.length - 1 : current - 1;
        if (next < 0 || next >= rows.length)
          (
            panel.current?.querySelector<HTMLInputElement>('[data-search-row-input]') ??
            input.current
          )?.focus({ preventScroll: true });
        else rows[next]?.focus();
      }}
    >
      <button
        type="button"
        hidden={triggerHiddenCollapsed}
        title={pinned ? '收起全局搜索' : `全局搜索（${shortcutLabel}）`}
        aria-label="全局搜索"
        aria-keyshortcuts={IS_MAC ? 'Meta+K' : 'Control+K'}
        aria-expanded={expanded}
        aria-pressed={pinned}
        onClick={() => {
          if (pinned) {
            dismiss();
          } else {
            forceInputFocus.current = true;
            setPinned(true);
            setSuppressHover(false);
            onSearchFocus?.();
          }
        }}
      >
        <Search size={18} />
      </button>
      <input
        ref={input}
        type="search"
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={panelOpen}
        aria-controls={panelOpen ? panelId : undefined}
        aria-label="搜索内容、功能与设置"
        aria-keyshortcuts={IS_MAC ? 'Meta+K' : 'Control+K'}
        aria-activedescendant={panelOpen && inputFocused ? activeOptionId : undefined}
        hidden={!effectivePersistent && !expanded}
        value={query}
        placeholder={regexSearch ? '正则搜索 QQ 聊天记录' : '搜索内容、功能与设置'}
        onChange={(event) => onQueryChange(event.target.value)}
        onFocus={() => {
          setInputFocused(true);
          setPinned(true);
          onSearchFocus?.();
        }}
        onBlur={() => setInputFocused(false)}
      />
      {(effectivePersistent || expanded) && onRegexSearch && (
        <button
          type="button"
          className="weq-regex-toggle"
          aria-label="正则搜索聊天记录"
          title="正则搜索 QQ 私聊和群聊（忽略大小写）"
          aria-pressed={!!regexSearch}
          onClick={() => {
            onRegexSearch(!regexSearch);
            input.current?.focus();
          }}
        >
          <Regex size={16} aria-hidden />
        </button>
      )}
      {(effectivePersistent || expanded) && query ? (
        <button
          type="button"
          className="weq-titlebar-search-clear"
          title="清空搜索"
          aria-label="清空搜索"
          onClick={() => {
            onQueryChange('');
            if (panelOpen) input.current?.focus();
          }}
        >
          <X size={20} aria-hidden />
        </button>
      ) : null}
      {showPanel && typeof document !== 'undefined'
        ? createPortal(
            <div
              ref={panel}
              id={panelId}
              className="weq-titlebar-search-results"
              data-weq-surface
              data-weq-escape-surface
              data-closing={!panelOpen || undefined}
              inert={!panelOpen}
              style={{ ...position, zIndex: layer }}
              onPointerEnter={(event) => {
                if (event.pointerType === 'mouse') setHovered(true);
              }}
              onPointerLeave={(event) => {
                if (event.pointerType === 'mouse') setHovered(false);
              }}
              onClick={(event) => {
                if (
                  !(event.target instanceof Element) ||
                  !event.currentTarget.contains(event.target) ||
                  !event.target.closest('button[role="option"][data-search-hit-key]') ||
                  event.target.closest('[data-search-keep-open="true"]')
                )
                  return;
                dismiss();
              }}
            >
              <OverlayLayerContext.Provider value={scope}>
                {panelOpen ? results : lastResults.current}
              </OverlayLayerContext.Provider>
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
