export const mobileRootTabs = ['messages', 'contacts', 'more'] as const;
export type MobileRootTab = (typeof mobileRootTabs)[number];

export function mobileRootTab(value: string | undefined | null): MobileRootTab | undefined {
  return mobileRootTabs.find((tab) => tab === value);
}

/** 两页都在各自的真实布局中，横滑只改变合成属性，保留原有滚动位置和焦点。 */
export function createMobileRootTransition(
  root: HTMLElement,
  from: MobileRootTab,
  to: MobileRootTab,
  reduced: boolean,
) {
  const page = (tab: MobileRootTab) =>
    root.querySelector<HTMLElement>(`[data-mobile-root-page="${tab}"]`);
  const outgoing = page(from);
  const incoming = page(to);
  if (!outgoing || !incoming || outgoing === incoming) return undefined;
  const width = outgoing.offsetWidth;
  if (!width) return undefined;
  const pages = [outgoing, incoming];
  root.dataset.mobileTabTransition = 'true';
  let animations: (Animation | undefined)[] = [];
  const restore = pages.map((node) => {
    const { transform, opacity } = node.style;
    node.dataset.mobileTransitionPage = node.dataset.mobileRootPage;
    return () => {
      delete node.dataset.mobileTransitionPage;
      node.style.transform = transform;
      node.style.opacity = opacity;
    };
  });
  const direction = mobileRootTabs.indexOf(to) > mobileRootTabs.indexOf(from) ? 1 : -1;
  const offset = (distance: number) =>
    reduced
      ? [{ opacity: 1 - Math.abs(distance) / width }, { opacity: Math.abs(distance) / width }]
      : [
          { transform: `translate3d(${distance}px,0,0)` },
          { transform: `translate3d(${distance + direction * width}px,0,0)` },
        ];
  const move = (distance: number) => {
    const [oldStyle, newStyle] = offset(distance);
    Object.assign(outgoing.style, oldStyle);
    Object.assign(incoming.style, newStyle);
  };
  move(0);
  return {
    width,
    move,
    destroy: () => {
      delete root.dataset.mobileTabTransition;
      for (const animation of animations) animation?.cancel();
      for (const reset of restore) reset();
    },
    finish: async (distance: number, accepted: boolean) => {
      const end = accepted ? -direction * width : 0;
      const startFrames = offset(distance);
      const endFrames = offset(end);
      animations = pages.map((page, index) =>
        page.animate?.([startFrames[index]!, endFrames[index]!], {
          duration: reduced ? 100 : 200,
          easing: 'cubic-bezier(0.16, 1, 0.3, 1)',
        }),
      );
      move(end);
      await Promise.all(animations.map((animation) => animation?.finished.catch(() => {})));
    },
  };
}
