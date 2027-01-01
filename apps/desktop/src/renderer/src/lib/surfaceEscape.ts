import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import { useMobileBack } from '../hooks/useMobileNavigation';
import { getInputModality, setInputModality } from './inputModality';
import { hasActiveModal, hasOverlayDescendant } from './overlayStack';
import { compareSurfaceLayers } from './surfaceOrder';

function captureFocusReturn(document: Document, overridePrevious?: Element | null) {
  const previous = overridePrevious ?? document.activeElement;
  const previousModality = getInputModality(document);
  return {
    previous,
    restore(element: HTMLElement, excludeSelf = false) {
      if (
        !(element.contains(document.activeElement) || document.activeElement === document.body) ||
        !previous?.isConnected ||
        (excludeSelf && element.contains(previous)) ||
        !('focus' in previous)
      )
        return;
      // 指针焦点在弹窗内按过 Tab 后由 Esc 归还时，还原 pointer 模态，避免浏览器把归还焦点标为 focus-visible。
      if (
        previousModality === 'pointer' &&
        previous !== document.body &&
        document.documentElement.hasAttribute('data-weq-input-modality')
      )
        setInputModality('pointer', document);
      (previous as HTMLElement).focus({ preventScroll: true });
    },
  };
}

const ESCAPE_SURFACE = '[data-weq-escape-surface]';
const SURFACES =
  '[aria-modal="true"], [role="dialog"], [role="menu"], [role="listbox"], .weq-dialog-layer, .weq-overlay-layer, .weq-window-layer, .weq-forward-window, [data-weq-surface], .weq-lightbox-layer, .weq-redbag-detail-layer, .weq-redbag-qr-layer';
const SHELLS = '.weq-dialog-layer, .weq-overlay-layer, .weq-window-layer, .weq-forward-window';
const POPUP_FRAMES =
  '.weq-dialog-layer, .weq-overlay-layer, .weq-window-surface, .weq-forward-window';
const CONFIRM_BUTTON = 'button[data-weq-dialog-confirm]';
const EDITABLE_ELEMENT =
  'input, textarea, select, [contenteditable]:not([contenteditable="false"])';

export function isSurfaceVisible(element: HTMLElement, document: Document): boolean {
  for (let parent: HTMLElement | null = element; parent; parent = parent.parentElement) {
    if (
      parent.matches('[hidden], [inert], [data-mobile-offscreen="true"]') ||
      document.defaultView?.getComputedStyle(parent).display === 'none'
    ) {
      return false;
    }
  }
  return true;
}

/** 侧边工作区子页（群相册/群文件/聊天分析等）打开时，Esc 不能穿透关闭底层会话或资料页。 */
export function hasVisibleSidecarPage(document: Document, exclude?: HTMLElement | null): boolean {
  for (const page of document.querySelectorAll<HTMLElement>(
    '.weq-workspace-sidecar-page:not([hidden]):not([inert])',
  )) {
    if (exclude && (page === exclude || page.contains(exclude))) continue;
    if (isSurfaceVisible(page, document)) return true;
  }
  return false;
}

export function containingSurface(element: HTMLElement): HTMLElement | null {
  return element.closest<HTMLElement>(`${ESCAPE_SURFACE}, ${SURFACES}`);
}

export function surfaceRoot(element: HTMLElement, includeEscapeSurfaces = true): HTMLElement {
  return (
    element.closest<HTMLElement>(includeEscapeSurfaces ? `${ESCAPE_SURFACE}, ${SHELLS}` : SHELLS) ??
    element
  );
}

export function topSurface(
  document: Document,
  includeEscapeSurfaces = true,
  additionalSelector?: string,
): HTMLElement | undefined {
  const surfaces = includeEscapeSurfaces ? `${ESCAPE_SURFACE}, ${SURFACES}` : SURFACES;
  let top: HTMLElement | undefined;
  for (const item of document.querySelectorAll<HTMLElement>(
    additionalSelector ? `${surfaces}, ${additionalSelector}` : surfaces,
  )) {
    const root = surfaceRoot(item, includeEscapeSurfaces);
    if (isSurfaceVisible(root, document)) {
      const order = top ? compareSurfaceLayers(root, top) : 1;
      // 同层的嵌套语义节点（如搜索面板里的 listbox）仍归属外层浮层；
      // 仅显式声明的 Esc 子层保留独立顶层身份。
      const preserveNested =
        Boolean(top?.contains(root)) &&
        !(includeEscapeSurfaces && root.matches(ESCAPE_SURFACE)) &&
        !root.matches('[role="dialog"], [aria-modal="true"]');
      if (!top || order > 0 || (order === 0 && !root.contains(top) && !preserveNested)) top = root;
    }
  }
  return top;
}

/** 仅最上层显式指定的确认动作接管 Enter，其他控件保留自身键盘语义。 */
function useSurfaceConfirm(ref: RefObject<HTMLElement | null>, active: boolean) {
  useEffect(() => {
    const element = ref.current;
    if (!active || !element) return;
    const document = element.ownerDocument;
    const confirm = (event: KeyboardEvent) => {
      if (
        event.key !== 'Enter' ||
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229 ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey
      )
        return;
      const button = element.querySelector<HTMLButtonElement>(CONFIRM_BUTTON);
      if (
        !button ||
        button.closest('[hidden], [inert]') ||
        topSurface(document) !== surfaceRoot(element)
      )
        return;
      const target = event.target as Element | null;
      if (
        target?.closest &&
        ((!element.contains(target) && target !== document.body) ||
          target.closest('textarea, select, [contenteditable]:not([contenteditable="false"])') ||
          (target.closest(
            'button, a[href], [role="button"], [role="checkbox"], [role="switch"], [role="combobox"], [role="listbox"]',
          ) &&
            !button.contains(target)))
      )
        return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!event.repeat && !button.disabled && button.getAttribute('aria-disabled') !== 'true')
        button.click();
    };
    document.addEventListener('keydown', confirm, true);
    return () => document.removeEventListener('keydown', confirm, true);
  }, [ref, active]);
}

/** 轻量子浮层只消费最上层 Esc，不抢焦点或限制 Tab；标记节点与父外壳分别参与层级判定。 */
export function useSurfaceEscapeDismissal(
  ref: RefObject<HTMLElement | null>,
  onClose: () => void,
  active: boolean,
  restoreFocus = true,
) {
  useSurfaceConfirm(ref, active);
  useMobileBack(active, onClose, 100, () => ref.current, 'overlay');
  useLayoutEffect(() => {
    const element = ref.current;
    if (!active || !element || !restoreFocus) return;
    const document = element.ownerDocument;
    const focusReturn = captureFocusReturn(document);
    return () => focusReturn.restore(element, true);
  }, [ref, active, restoreFocus]);
  useEffect(() => {
    const element = ref.current;
    if (!active || !element) return;
    const document = element.ownerDocument;
    const dismiss = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229 ||
        topSurface(document) !== surfaceRoot(element)
      )
        return;
      event.preventDefault();
      event.stopImmediatePropagation();
      onClose();
    };
    document.addEventListener('keydown', dismiss, true);
    return () => document.removeEventListener('keydown', dismiss, true);
  }, [ref, onClose, active]);
}

/** 页面只处理自身焦点内的 Escape；独立弹窗失焦后仍由最上层处理。 */
export function useSurfaceEscape(
  ref: RefObject<HTMLElement | null>,
  onClose: (() => void) | undefined,
  active: boolean,
  modal: boolean,
  mobilePriority: number | false = 100,
  layerScope?: symbol,
  focusContainerOnOpen = false,
  focusHandoff?: {
    shouldRestore?: () => boolean;
    onDeferRestore?: (previous: Element | null) => void;
    initialReturnFocus?: () => Element | null | undefined;
  },
) {
  useSurfaceConfirm(ref, active);
  const returnFocus = useRef<Element | null>(null);
  const focusHandoffRef = useRef(focusHandoff);
  focusHandoffRef.current = focusHandoff;
  useMobileBack(
    active && Boolean(onClose) && mobilePriority !== false,
    () => onClose?.(),
    mobilePriority === false ? 100 : mobilePriority,
    () => ref.current,
    'overlay',
  );
  // 在节点移除前归还焦点；被动清理时 activeElement 已可能变成 body。
  useLayoutEffect(() => {
    const element = ref.current;
    if (!active || !element) return;
    const document = element.ownerDocument;
    const currentActive = document.activeElement;
    const focusReturn = captureFocusReturn(
      document,
      focusHandoffRef.current?.initialReturnFocus?.(),
    );
    const { previous } = focusReturn;
    returnFocus.current = previous;
    // 同次挂载时子层已领号但 DOM 层号尚未提交，父窗不能夺走子窗刚取得的焦点。
    const focusedAbove =
      (layerScope !== undefined && hasOverlayDescendant(layerScope, document)) ||
      ((layerScope === undefined || element.style.zIndex !== '') &&
        currentActive instanceof HTMLElement &&
        Boolean(
          currentActive.closest(
            '[aria-modal="true"], .weq-dialog-layer, .weq-overlay-layer, .weq-window-layer, .weq-forward-window',
          ),
        ) &&
        compareSurfaceLayers(currentActive, element) > 0);
    if (
      !focusedAbove &&
      !element.contains(currentActive) &&
      !currentActive?.closest('[role="tablist"]')
    ) {
      const focusable =
        element.querySelector<HTMLElement>(`${CONFIRM_BUTTON}:not(:disabled)`) ??
        element.querySelector<HTMLElement>('[data-weq-autofocus]:not(:disabled)') ??
        element.querySelector<HTMLElement>(
          'input:not([disabled]), button:not([disabled]), [tabindex="0"]',
        );
      // 非模态页面：首个可聚焦项在标题栏/导航里时，焦点交给面板容器本身而不是那个按钮。
      // 否则进入页面会给「返回」「关闭」画上焦点框；而完全不聚焦会让 ESC（要求焦点在面板内）失效。
      const chrome =
        !modal &&
        focusable?.closest(
          'header, nav, [role="navigation"], .weq-mobile-settings-header, .weq-app-title-bar',
        );
      const focusContainer = focusContainerOnOpen || chrome;
      const target = focusContainer ? element : (focusable ?? element);
      if (focusContainer && !element.hasAttribute('tabindex'))
        element.setAttribute('tabindex', '-1');
      target.focus({ preventScroll: true });
    }
    return () => {
      // 常驻宿主关闭 Portal 时，节点可能先移除，浏览器已将焦点放回 body。
      if (focusHandoffRef.current?.shouldRestore?.() === false)
        focusHandoffRef.current.onDeferRestore?.(previous);
      else focusReturn.restore(element);
    };
  }, [active, modal, ref, layerScope, focusContainerOnOpen]);

  useEffect(() => {
    const element = ref.current;
    if (!active || !element || (!modal && !onClose)) return;
    const document = element.ownerDocument;
    const pointerFocus = !modal && element.matches(POPUP_FRAMES);
    const focusPopup = (event: PointerEvent) => {
      const ElementType = document.defaultView?.Element;
      if (
        event.button !== 0 ||
        element.contains(document.activeElement) ||
        !ElementType ||
        !(event.target instanceof ElementType) ||
        event.target.closest(POPUP_FRAMES) !== element
      )
        return;
      // 正文框选和标题拖动可能阻止浏览器默认聚焦，按下时先将焦点交给窗口。
      element.focus({ preventScroll: true });
    };
    function handleEscape(event: KeyboardEvent) {
      if (!['Escape', 'Tab'].includes(event.key) || event.defaultPrevented || !element) return;
      if (event.key === 'Escape' && (event.isComposing || event.keyCode === 229)) return;
      // 只处理 Esc 的轻量子层不接管 Tab，父模态仍负责整个窗口的焦点循环。
      const includeEscapeSurfaces = event.key !== 'Tab';
      const top = topSurface(document, includeEscapeSurfaces);
      if (top && surfaceRoot(element, includeEscapeSurfaces) !== top) return;
      if (event.key === 'Tab') {
        if (!modal) return;
        const controls = [
          ...element.querySelectorAll<HTMLElement>(
            'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], video[controls]:not([tabindex="-1"]), audio[controls]:not([tabindex="-1"]), [tabindex]:not([tabindex="-1"])',
          ),
        ].filter(
          (item) =>
            !item.closest('[hidden], [inert]') &&
            document.defaultView?.getComputedStyle(item).display !== 'none',
        );
        const first = controls[0],
          last = controls.at(-1);
        const focused = document.activeElement;
        if (
          !first ||
          !last ||
          focused === element ||
          !element.contains(focused) ||
          (event.shiftKey ? focused === first : focused === last)
        ) {
          event.preventDefault();
          (event.shiftKey ? (last ?? element) : (first ?? element)).focus();
        }
        return;
      }
      if (!onClose) return;
      // 轻弹窗点击空白或选中文字后焦点可能回到 body，也可能仍在背后的触发点。
      // 主动聚焦其他背景控件时仍保留非模态面板，普通页面始终要求自身焦点。
      const focused = document.activeElement;
      if (
        !modal &&
        !element.contains(focused) &&
        (!surfaceRoot(element).matches(SHELLS) ||
          (focused !== document.body && focused !== returnFocus.current))
      )
        return;
      event.preventDefault();
      event.stopImmediatePropagation();
      onClose?.();
    }
    if (pointerFocus) element.addEventListener('pointerdown', focusPopup, true);
    document.addEventListener('keydown', handleEscape);
    return () => {
      if (pointerFocus) element.removeEventListener('pointerdown', focusPopup, true);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [ref, onClose, active, modal]);
}

/**
 * 详情页（资料页等）失焦后的兜底 Esc 关闭：在 window 冒泡阶段运行，
 * 确保页面内编辑态、菜单、浮层与侧栏弹窗在 document 阶段优先消费 Esc；
 * 仅在页面可见、无顶层浮层/模态且焦点不在外部可编辑控件时关闭页面。
 */
export function usePageEscape(
  ref: RefObject<HTMLElement | null>,
  onClose: (() => void) | undefined,
  active: boolean,
) {
  useEffect(() => {
    const element = ref.current;
    if (!active || !element || !onClose) return;
    const ownerDocument = element.ownerDocument;
    const ownerWindow = ownerDocument.defaultView;
    if (!ownerWindow) return;
    const ElementType = ownerWindow.Element;
    const handleEscape = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229 ||
        event.repeat ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey
      )
        return;
      if (!element.isConnected || !isSurfaceVisible(element, ownerDocument)) return;
      if (hasActiveModal(ownerDocument) || hasVisibleSidecarPage(ownerDocument, element)) return;
      const top = topSurface(ownerDocument);
      if (top && surfaceRoot(element) !== top) return;
      const target =
        ElementType && event.target instanceof ElementType
          ? event.target
          : ownerDocument.activeElement;
      if (
        ElementType &&
        target instanceof ElementType &&
        !element.contains(target) &&
        target.closest(EDITABLE_ELEMENT)
      )
        return;
      if (
        ElementType &&
        ownerDocument.activeElement instanceof ElementType &&
        !element.contains(ownerDocument.activeElement) &&
        ownerDocument.activeElement.closest(EDITABLE_ELEMENT)
      )
        return;
      event.preventDefault();
      onClose();
    };
    ownerWindow.addEventListener('keydown', handleEscape);
    return () => ownerWindow.removeEventListener('keydown', handleEscape);
  }, [ref, onClose, active]);
}
