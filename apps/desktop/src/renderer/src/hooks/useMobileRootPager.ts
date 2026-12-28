import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { mobileRootTabs, type MobileRootTab } from '../lib/mobileRootTransition';
import { mobileBackEntry } from './useMobileNavigation';
import { setMobileNavigationBusy } from '../lib/mobilePageLoading';

/** WebView 直接滚动三个主页面，脚本只在吸附完成时切换业务视图。 */
export function useMobileRootPager(
  shell: RefObject<HTMLElement | null> | undefined,
  tab: MobileRootTab | undefined,
  select: (tab: MobileRootTab) => void,
) {
  const [host, setHost] = useState<HTMLElement | null>(null);
  const [ready, setReady] = useState(false);
  const selectRef = useRef(select);
  selectRef.current = select;
  // 容器在导航之后挂载。「更多」保持同一挂载点，打开弹窗或工具页不丢滚动位置。
  useEffect(() => setHost(shell?.current ?? null), [shell]);
  const enabled = !!shell && !!tab && !!host;
  useLayoutEffect(() => {
    if (!enabled || !host) return;
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
    const sync = () => {
      setReady(
        !motion.matches &&
          !!host.querySelector(':scope > [data-mobile-root-page="messages"]') &&
          !!host.querySelector(':scope > [data-mobile-root-page="contacts"]'),
      );
    };
    // 相邻页在空闲时才挂载。只关心侧栏本身，不跟踪列表项。
    const observer = new MutationObserver(sync);
    observer.observe(host, { childList: true });
    motion.addEventListener('change', sync);
    sync();
    return () => {
      observer.disconnect();
      motion.removeEventListener('change', sync);
      setReady(false);
    };
  }, [host, enabled]);

  const pager = enabled && ready ? host : null;
  const initialized = useRef(false);
  useLayoutEffect(() => {
    if (!pager) return;
    pager.dataset.mobilePager = '';
    return () => {
      delete pager.dataset.mobilePager;
      delete pager.dataset.mobilePagerLocked;
      pager.scrollLeft = 0;
      initialized.current = false;
    };
  }, [pager]);
  useLayoutEffect(() => {
    if (!pager || !tab) return;
    const index = mobileRootTabs.indexOf(tab);
    let timer: number | undefined;
    let touching = false;
    let scrolling = false;
    let positioning = false;
    let locked = Boolean(mobileBackEntry());
    const stop = () => {
      window.clearTimeout(timer);
      timer = undefined;
      if (scrolling) setMobileNavigationBusy(false);
      scrolling = false;
    };
    const align = (smooth: boolean) => {
      const left = index * pager.clientWidth;
      positioning = smooth && Math.abs(pager.scrollLeft - left) > 1;
      // 连点标签时上次动画可能还没走出第一帧，即使已对齐也要取消旧目标。
      pager.scrollTo({ left, behavior: positioning ? 'smooth' : 'instant' });
    };
    const syncLock = () => {
      const nextLocked = Boolean(mobileBackEntry());
      pager.toggleAttribute('data-mobile-pager-locked', nextLocked);
      if (nextLocked === locked) return;
      locked = nextLocked;
      touching = false;
      positioning = false;
      stop();
      // 进出子层或返回栈变化时将容器对齐到当前主标签，避免半途滚动滞留。
      align(false);
    };
    const settle = () => {
      if (touching) return;
      stop();
      if (locked) {
        positioning = false;
        align(false);
        return;
      }
      const width = pager.clientWidth;
      if (!width) return;
      const position = pager.scrollLeft;
      // WebKit 可能在两页之间结束滚动。以最终落点校正，点击定位仍服从最新标签。
      const next = positioning ? index : Math.round(position / width);
      const target = mobileRootTabs[next];
      positioning = false;
      if (!target) return;
      if (Math.abs(position - next * width) > 1) {
        pager.scrollTo({ left: next * width, behavior: 'instant' });
      }
      if (next !== index) selectRef.current(target);
    };
    const fallback = () => {
      window.clearTimeout(timer);
      if (!touching) timer = window.setTimeout(settle, 150);
    };
    const scroll = () => {
      if (locked) return;
      if (!scrolling) {
        scrolling = true;
        setMobileNavigationBusy(true);
      }
      // 不支持 scrollend 的系统等最后一次滚动停稳。抬手后的惯性滚动也要延后计时。
      if (!('onscrollend' in pager) || timer !== undefined) fallback();
    };
    const interrupt = () => {
      positioning = false;
    };
    const start = () => {
      if (locked) return;
      interrupt();
      touching = true;
    };
    const end = (event: TouchEvent) => {
      if (!touching || event.touches.length) return;
      touching = false;
      if (scrolling) fallback();
    };
    const reset = () => {
      touching = false;
      stop();
      align(false);
    };
    const controller = new AbortController();
    const { signal } = controller;
    const options = { passive: true, capture: true, signal };
    pager.toggleAttribute('data-mobile-pager-locked', locked);
    pager.addEventListener('scroll', scroll, { passive: true, signal });
    pager.addEventListener('scrollend', settle, { signal });
    pager.addEventListener('touchstart', start, options);
    pager.addEventListener('wheel', interrupt, options);
    window.addEventListener('touchend', end, options);
    window.addEventListener('touchcancel', end, options);
    window.addEventListener('resize', reset, { signal });
    window.addEventListener('blur', reset, { signal });
    window.addEventListener('weq-mobile-navigate', syncLock, { signal });
    align(initialized.current && !locked);
    initialized.current = true;
    return () => {
      controller.abort();
      stop();
    };
  }, [pager, tab]);
  return shell ? host : null;
}
