const easing = 'cubic-bezier(0.22, 1, 0.36, 1)';
type Row = {
  top: number;
  height: number;
  offset: number;
  entering?: boolean;
  animation?: Animation;
};

function shift(row: Row) {
  return row.offset * (1 - (row.animation?.effect?.getComputedTiming().progress ?? 1));
}

/** 用于自然排版、行节点有稳定 key 的滚动区。虚拟列表由自己的测量器管理。 */
export function stabilizeRows(
  body: HTMLElement,
  content: HTMLElement,
  selector: string,
  autoSize = false,
) {
  const view = body.ownerDocument.defaultView;
  if (!view?.ResizeObserver || !view.matchMedia) return;
  const motion = view.matchMedia('(prefers-reduced-motion: no-preference)');
  const originalAnchor = body.style.overflowAnchor;
  const originalMax = body.style.maxHeight;
  body.style.overflowAnchor = 'none';
  let rows = new Map<Element, Row>();
  let width = 0;
  let height = 0;
  let limit = 0;
  let lastScroll = body.scrollTop;
  let target: Element | null = null;
  let pressed = false;
  let scrollingUntil = 0;
  let down = false;

  function onScroll() {
    if (lastScroll === body.scrollTop) return;
    down = body.scrollTop > lastScroll;
    // 滚轮和惯性滚动分多次发事件，只在布局更新时判断是否仍在连续滚动。
    scrollingUntil = performance.now() + 160;
    lastScroll = body.scrollTop;
    if (!pressed) target = null;
  }

  function point(event: PointerEvent) {
    if (pressed) return;
    target = (event.target as Element).closest(selector);
    pressed = event.type === 'pointerdown';
    // 短名片初次可随资料长高。开始操作后固定可用空间，避免浮层整体移位。
    if (autoSize && target && body.style.maxHeight === originalMax && body.clientHeight) {
      body.style.maxHeight = getComputedStyle(body).height;
    }
  }
  function leave() {
    if (!pressed) target = null;
  }
  function release(event: PointerEvent) {
    pressed = false;
    if (event.pointerType !== 'mouse' || !body.matches(':hover')) target = null;
  }
  const update = () => {
    const bounds = content.getBoundingClientRect();
    const max = body.scrollHeight - body.clientHeight;
    // 收起字段时浏览器可能已将 scrollTop 截到新上限，位移仍按收起前的位置算。
    const before = lastScroll > max && body.scrollTop >= max - 1 ? lastScroll : body.scrollTop;
    // 同一帧内 DOM 可能先于 scroll 事件更新。被收起的内容截断时仍沿用原方向。
    if (before === body.scrollTop) onScroll();
    const scrolling = performance.now() < scrollingUntil;
    const origin = body.getBoundingClientRect().top - body.scrollTop;
    const stable = width > 0 && bounds.width === width;
    const animate = stable && motion.matches && typeof body.animate === 'function';
    const next = new Map<Element, Row>();
    for (const field of content.querySelectorAll(selector)) {
      const rect = field.getBoundingClientRect();
      if (!rect.height) continue;
      const old = rows.get(field);
      const top = rect.top - origin - (old ? shift(old) : 0);
      next.set(field, { top, height: rect.height, offset: 0 });
    }

    let anchor =
      (pressed || !scrolling) && target && next.has(target) && rows.has(target) ? target : null;
    const bottom = limit > 0 && before >= limit - 1;
    if (!anchor && before > 0 && !bottom) {
      // 向下滚时保护即将读到的下沿，避免中间插入的行把它推回屏幕外。
      // 向上滚或静止阅读时保持上沿。行按文档顺序排列。
      for (const [field, row] of rows) {
        if (
          row.top + row.height > before &&
          row.top < before + body.clientHeight &&
          next.has(field)
        ) {
          anchor = field;
          if (!scrolling || !down) break;
        }
      }
    }
    // 一次完成布局和滚动补偿，仅对剩下的屏幕位移做动画，锚点全程不动。
    if (stable) {
      if (anchor) {
        const old = rows.get(anchor)!;
        const movement = next.get(anchor)!.top - old.top;
        const desired = before + movement - (scrolling && !pressed ? 0 : shift(old));
        if (Math.abs(desired - body.scrollTop) >= 0.5) body.scrollTop = desired;
      } else if (bottom && body.scrollTop !== max) body.scrollTop = max;
    }
    const scroll = body.scrollTop;
    const end = scroll + body.clientHeight;
    const delta = scroll - before;
    const duration = bounds.height < height ? 160 : 210;
    for (const [field, row] of next) {
      const old = rows.get(field);
      // 滚动时旧行只随正文走。否则反向滚动会接住上一段尚未结束的位移动画。
      if (
        animate &&
        old &&
        (!scrolling || old.entering) &&
        Math.abs(old.top - row.top + delta) < 0.5 &&
        field !== anchor
      ) {
        row.entering = old.entering;
        row.offset = old.offset;
        row.animation = old.animation;
        continue;
      }
      const offset = old ? old.top + shift(old) - row.top + delta : -3;
      old?.animation?.cancel();
      if (!animate || row.top + row.height <= scroll || row.top >= end) continue;
      if (!old || (!scrolling && field !== anchor && Math.abs(offset) >= 1)) {
        row.entering = !old;
        row.offset = offset;
        row.animation = field.animate(
          old
            ? [{ translate: `0 ${offset}px` }, { translate: '0 0' }]
            : [
                { translate: '0 -3px', opacity: 0, clipPath: 'inset(0 0 100%)' },
                { translate: '0 0', opacity: 1, clipPath: 'inset(0)' },
              ],
          { duration, easing },
        );
      }
    }
    for (const [field, row] of rows) if (!next.has(field)) row.animation?.cancel();
    rows = next;
    width = bounds.width;
    height = bounds.height;
    limit = max;
    lastScroll = scroll;
  };

  update();
  const observer = new view.ResizeObserver(update);
  observer.observe(content);
  observer.observe(body);
  const mutations = new view.MutationObserver(update);
  mutations.observe(content, { childList: true, subtree: true });
  motion.addEventListener('change', update);
  body.addEventListener('scroll', onScroll);
  body.addEventListener('pointermove', point);
  body.addEventListener('pointerdown', point);
  body.addEventListener('pointerleave', leave);
  view.addEventListener('pointerup', release, true);
  view.addEventListener('pointercancel', release, true);
  return () => {
    observer.disconnect();
    mutations.disconnect();
    motion.removeEventListener('change', update);
    body.removeEventListener('scroll', onScroll);
    body.removeEventListener('pointermove', point);
    body.removeEventListener('pointerdown', point);
    body.removeEventListener('pointerleave', leave);
    view.removeEventListener('pointerup', release, true);
    view.removeEventListener('pointercancel', release, true);
    body.style.overflowAnchor = originalAnchor;
    body.style.maxHeight = originalMax;
    for (const row of rows.values()) row.animation?.cancel();
  };
}
