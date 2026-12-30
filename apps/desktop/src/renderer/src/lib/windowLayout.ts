/**
 * Asks the main process to resize the window for the current view
 * (see `window:set-layout` in src/main/index.ts).
 *
 * `window.electron` is the @electron-toolkit/preload bridge; its type lives in
 * the preload package (outside this tsconfig program), so we narrow locally.
 */

import { syncResponsiveLayout } from './responsiveLayout';

export type WindowLayout = 'home' | 'chat';

const SINGLE_COLUMN_THRESHOLD = 760;
const LAYOUT_SETTLE_TIMEOUT_MS = 120;

type IpcBridge = {
  ipcRenderer?: { invoke?: (channel: string, ...args: unknown[]) => Promise<unknown> };
};

function matchesLayoutWidth(layout: WindowLayout): boolean {
  return layout === 'chat'
    ? window.innerWidth > SINGLE_COLUMN_THRESHOLD
    : window.innerWidth <= SINGLE_COLUMN_THRESHOLD;
}

/** 切换窗口布局；`wait` 为真时等待渲染视口落地，避免先按旧断点挂载再跳变。 */
export async function setWindowLayout(
  layout: WindowLayout,
  options?: { wait?: boolean },
): Promise<void> {
  if (typeof window === 'undefined') return;
  const bridge = (window as unknown as { electron?: IpcBridge }).electron;
  const invoke = bridge?.ipcRenderer?.invoke;
  if (!invoke) return;
  await invoke('window:set-layout', layout).catch(() => undefined);
  if (!options?.wait) return;
  syncResponsiveLayout();
  if (matchesLayoutWidth(layout)) return;
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      window.removeEventListener('resize', onResize);
      syncResponsiveLayout();
      resolve();
    };
    const onResize = () => {
      if (matchesLayoutWidth(layout)) finish();
    };
    const timer = window.setTimeout(finish, LAYOUT_SETTLE_TIMEOUT_MS);
    window.addEventListener('resize', onResize);
  });
}
