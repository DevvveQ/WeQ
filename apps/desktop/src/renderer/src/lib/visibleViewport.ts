declare global {
  interface Window {
    weqRemotePageZoom?: number;
  }
}

/** 区分用户双指缩放与原生 Remote 固定界面缩放（iOS viewport 缩放下 visualViewport.scale 会等于 pageZoom）。 */
export function isVisualViewportPinchZoomed(view: Window | null = window): boolean {
  const viewport = view?.visualViewport;
  if (!viewport) return false;
  if (Math.abs(viewport.scale - 1) <= 0.01) return false;
  const pageZoom = view?.weqRemotePageZoom;
  if (typeof pageZoom === 'number' && Number.isFinite(pageZoom) && pageZoom > 0) {
    return Math.abs(viewport.scale - pageZoom) > 0.02;
  }
  return true;
}

export function visibleViewport(view: Window | null = window) {
  const viewport = view?.visualViewport;
  const zoomed = isVisualViewportPinchZoomed(view);
  const keyboard = view?.weqRemoteKeyboard;
  const style = view?.document ? view.getComputedStyle(view.document.documentElement) : null;
  const inset = (side: string) =>
    Math.max(0, Number.parseFloat(style?.getPropertyValue(`--weq-safe-${side}`) ?? '') || 0);
  const leftInset = inset('left'),
    rightInset = inset('right'),
    topInset = inset('top');
  if (keyboard && !zoomed) {
    const fullHeight = view?.innerHeight || 768;
    const kbHeight = Math.max(0, Math.min(fullHeight, keyboard.target || 0));
    const safeBottom =
      typeof keyboard.safeBottom === 'number' && Number.isFinite(keyboard.safeBottom)
        ? Math.max(0, keyboard.safeBottom)
        : inset('bottom');
    const bottomInset = Math.max(0, safeBottom - kbHeight);
    return {
      left: leftInset,
      top: topInset,
      width: Math.max(1, (view?.innerWidth || 1024) - leftInset - rightInset),
      height: Math.max(1, fullHeight - kbHeight - topInset - bottomInset),
    };
  }
  const usable = viewport && !zoomed && viewport.height > 0;
  const bottomInset =
    usable && viewport.height < (view?.innerHeight ?? 0) - 120 ? 0 : inset('bottom');
  return {
    left: (usable ? viewport.offsetLeft || 0 : 0) + leftInset,
    top: (usable ? viewport.offsetTop || 0 : 0) + topInset,
    width: Math.max(
      1,
      (usable ? viewport.width || view?.innerWidth || 1024 : view?.innerWidth || 1024) -
        leftInset -
        rightInset,
    ),
    height: Math.max(
      1,
      (usable ? viewport.height : view?.innerHeight || 768) - topInset - bottomInset,
    ),
  };
}

/** 订阅影响可视视口的全部事件（窗口缩放、Remote 软键盘、visualViewport 缩放与滚动）。 */
export function observeVisibleViewport(view: Window | null | undefined, listener: () => void) {
  if (!view) return () => {};
  view.addEventListener('resize', listener);
  view.addEventListener('weq-remote-keyboard', listener);
  view.visualViewport?.addEventListener('resize', listener);
  view.visualViewport?.addEventListener('scroll', listener);
  return () => {
    view.removeEventListener('resize', listener);
    view.removeEventListener('weq-remote-keyboard', listener);
    view.visualViewport?.removeEventListener('resize', listener);
    view.visualViewport?.removeEventListener('scroll', listener);
  };
}
