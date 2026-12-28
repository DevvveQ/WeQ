import { scheduleBackgroundModule, setBackgroundNavigationBusy } from './backgroundLoad';

export const MOBILE_PAGE_SETTLE_MS = 180;
export const MOBILE_NAVIGATION_BUSY_EVENT = 'weq-mobile-navigation-busy';
const DEFAULT_NAVIGATION_IDLE_TIMEOUT_MS = 360;
let navigationBusy = false;

export function isMobileNavigationBusy() {
  return navigationBusy;
}

export function setMobileNavigationBusy(busy: boolean) {
  if (navigationBusy === busy) return;
  navigationBusy = busy;
  setBackgroundNavigationBusy(busy);
  window.dispatchEvent(new Event(MOBILE_NAVIGATION_BUSY_EVENT));
}

/** 等待当前单栏转场动画结束；非繁忙态零延迟立即返回，超时兜底防挂起。 */
export function waitForMobileNavigationIdle(
  maxWaitMs = DEFAULT_NAVIGATION_IDLE_TIMEOUT_MS,
): Promise<void> {
  if (!navigationBusy || typeof window === 'undefined') return Promise.resolve();
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      window.removeEventListener(MOBILE_NAVIGATION_BUSY_EVENT, onBusyChange);
      resolve();
    };
    const onBusyChange = () => {
      if (!navigationBusy) finish();
    };
    const timer = window.setTimeout(finish, maxWaitMs);
    window.addEventListener(MOBILE_NAVIGATION_BUSY_EVENT, onBusyChange);
    if (!navigationBusy) finish();
  });
}

/** 每次空闲只预热一个模块；手势、后台和卸载都会暂停后续工作。 */
export function preloadMobilePages(loaders: Array<() => Promise<unknown>>) {
  const stops = loaders.map((load) =>
    scheduleBackgroundModule(
      load,
      typeof window.requestIdleCallback === 'function' ? 0 : 80,
      () => !window.weqRemoteStartup || window.weqRemoteStartup.state === 'ready',
    ),
  );
  return () => {
    for (const stop of stops) stop();
  };
}
