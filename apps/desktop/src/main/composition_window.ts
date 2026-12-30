import type { BrowserWindowConstructorOptions, BrowserWindow } from 'electron';
import { floatingWindowTypeOption } from './linux_window_backend';
import { supportsWindowsStyleControls } from '../shared/window_controls';
import { windowDecorationOptions } from './window_controls_events';

/**
 * 主窗（含启动前设置窗）当前因 ESM preload 使用 `sandbox: false`；所有经 `window.open`
 * 挂载 React portal 的空白工具窗必须与发起窗保持一致，见 `toolPopupWebPreferences`。
 */
export const MAIN_WINDOW_SANDBOX = false;

/**
 * 空白工具窗由主窗 `window.open('about:blank', ...)` 打开并经 React portal 直接挂载 DOM，
 * 不加载远程页也不注入 preload。Electron 45 起 `window.open` 子窗的 `sandbox` 必须与
 * 发起窗一致，否则 Electron 会把子窗隔离到独立进程并让 `window.open` 返回 `null`
 * （原生白窗照样弹出，主窗同时回退成内嵌浮层）。
 */
export function toolPopupWebPreferences(sandbox = MAIN_WINDOW_SANDBOX) {
  return {
    preload: undefined,
    nodeIntegration: false,
    contextIsolation: true,
    sandbox,
  } as const;
}

/** 只给应用自己的空白合成工作窗放行；内容由父渲染进程挂载，不注入 preload。 */
export function compositionPopupOptions(
  url: string,
  frameName: string,
  options?: { sandbox?: boolean },
): BrowserWindowConstructorOptions | null {
  if (url !== 'about:blank' || frameName !== 'weq-compose') return null;
  return {
    title: 'WeQ - 合成聊天记录',
    width: 1000,
    height: 680,
    frame:
      supportsWindowsStyleControls(process.platform) && windowDecorationOptions().frame !== false,
    minWidth: 680,
    minHeight: 480,
    autoHideMenuBar: true,
    // 合成工作窗同样需要浮动语义：平铺 WM 下否则会被铺满，与主窗口保持一致。
    ...floatingWindowTypeOption(),
    webPreferences: toolPopupWebPreferences(options?.sandbox),
  };
}

export function controlCompositionWindow(
  window: Pick<
    BrowserWindow,
    'isDestroyed' | 'minimize' | 'isMaximized' | 'maximize' | 'unmaximize'
  > & {
    isFullScreen?: () => boolean;
    setFullScreen?: (flag: boolean) => void;
  },
  action: unknown,
): void {
  if (window.isDestroyed()) return;
  if (action === 'minimize') window.minimize();
  else if (action === 'toggle-maximize') {
    if (window.isFullScreen?.()) window.setFullScreen?.(false);
    else if (window.isMaximized()) window.unmaximize();
    else window.maximize();
  }
}
