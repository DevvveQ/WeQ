import { BrowserWindow, ipcMain } from 'electron';
import {
  MACOS_TRAFFIC_LIGHT_POSITION,
  nativeWindowChrome,
  type NativeWindowChrome,
} from '../shared/window_chrome';
import type { WindowControlsStyle } from '../shared/window_controls';

const RESIZE_DEBOUNCE_MS = 80;
const lastPublished = new WeakMap<BrowserWindow, NativeWindowChrome>();
const resizeTimers = new WeakMap<BrowserWindow, ReturnType<typeof setTimeout>>();

function clearResizeTimer(win: BrowserWindow): void {
  const timer = resizeTimers.get(win);
  if (timer !== undefined) {
    clearTimeout(timer);
    resizeTimers.delete(win);
  }
}

export function sameWindowChrome(a: NativeWindowChrome, b: NativeWindowChrome): boolean {
  if (
    a.controls !== b.controls ||
    a.inline !== b.inline ||
    a.maximized !== b.maximized ||
    a.fullscreen !== b.fullscreen ||
    a.layout.topLeft.width !== b.layout.topLeft.width ||
    a.layout.topLeft.height !== b.layout.topLeft.height ||
    a.layout.topRight.width !== b.layout.topRight.width ||
    a.layout.topRight.height !== b.layout.topRight.height
  ) {
    return false;
  }
  const hasCorners =
    a.inline ||
    a.layout.topLeft.width > 0 ||
    a.layout.topLeft.height > 0 ||
    a.layout.topRight.width > 0 ||
    a.layout.topRight.height > 0;
  return !hasCorners || (a.layout.width === b.layout.width && a.layout.height === b.layout.height);
}

export function registerWindowChromeIpc(controls: (win: BrowserWindow) => WindowControlsStyle) {
  ipcMain.on('window:get-chrome', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    event.returnValue = win ? readWindowChrome(win, controls(win)) : null;
  });
}

export function readWindowChrome(win: BrowserWindow, controls: WindowControlsStyle) {
  const [width = 0, height = 0] = win.getContentSize();
  return nativeWindowChrome({
    platform: process.platform,
    controls,
    maximized: win.isMaximized(),
    fullscreen: win.isFullScreen(),
    width,
    height,
  });
}

export function publishWindowChrome(
  win: BrowserWindow,
  controls: WindowControlsStyle,
  force = false,
) {
  clearResizeTimer(win);
  if (win.isDestroyed() || win.webContents.isDestroyed()) return;
  const next = readWindowChrome(win, controls);
  const previous = lastPublished.get(win);
  if (!force && previous && sameWindowChrome(previous, next)) return;
  lastPublished.set(win, next);
  win.webContents.send('window:chrome-changed', next);
}

export function applyMacTrafficLightPosition(
  win: Pick<BrowserWindow, 'setWindowButtonPosition'>,
  controls: WindowControlsStyle,
): void {
  if (process.platform !== 'darwin' || controls !== 'native') return;
  win.setWindowButtonPosition?.({ ...MACOS_TRAFFIC_LIGHT_POSITION });
}

export function installWindowChrome(win: BrowserWindow, controls: () => WindowControlsStyle) {
  const update = () => publishWindowChrome(win, controls());
  const forceUpdate = () => publishWindowChrome(win, controls(), true);
  const onLeaveFullScreen = () => {
    // AppKit 退出全屏重新挂载标题栏时可能重置标准窗口按钮坐标，须重新对齐。
    applyMacTrafficLightPosition(win, controls());
    update();
  };
  // 全屏与缩放动画期间高频触发 resize：仅 macOS 内联红绿灯需要同步内容区尺寸，
  // 并且用尾抖合帧避免每帧跨进程 IPC 与渲染层同步回流；Windows 按钮模式只响应离散窗口态事件。
  const onResize = () => {
    if (process.platform !== 'darwin' || controls() !== 'native') return;
    clearResizeTimer(win);
    resizeTimers.set(
      win,
      setTimeout(() => {
        resizeTimers.delete(win);
        publishWindowChrome(win, controls());
      }, RESIZE_DEBOUNCE_MS),
    );
  };
  win.on('resize', onResize);
  win.on('resized', update);
  win.on('maximize', update);
  win.on('unmaximize', update);
  win.on('enter-full-screen', update);
  win.on('leave-full-screen', onLeaveFullScreen);
  win.webContents.on('did-finish-load', forceUpdate);
  win.once('closed', () => {
    clearResizeTimer(win);
    lastPublished.delete(win);
  });
}
