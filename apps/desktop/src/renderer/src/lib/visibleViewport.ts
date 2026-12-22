export function visibleViewport(view: Window | null = window) {
  const viewport = view?.visualViewport;
  const zoomed = Boolean(viewport && Math.abs(viewport.scale - 1) > 0.01);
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
