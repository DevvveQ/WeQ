// @vitest-environment node
import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import {
  MACOS_TRAFFIC_LIGHT_POSITION,
  MACOS_WINDOW_CORNER,
  nativeWindowChrome,
} from '../src/shared/window_chrome';

vi.mock('electron', () => ({
  BrowserWindow: class {},
  ipcMain: { on: vi.fn() },
}));

import {
  applyMacTrafficLightPosition,
  installWindowChrome,
  sameWindowChrome,
} from '../src/main/window_chrome';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const options = {
  platform: 'darwin',
  controls: 'native' as const,
  fullscreen: false,
  width: 600,
  height: 900,
};

it('macOS 原生按钮沿用现有占位约定，单栏由共用布局器消费', () => {
  expect(nativeWindowChrome(options)).toEqual({
    controls: 'native',
    inline: true,
    maximized: false,
    fullscreen: false,
    layout: {
      width: 600,
      height: 900,
      topLeft: MACOS_WINDOW_CORNER,
      topRight: { width: 0, height: 0 },
    },
  });
});

it('全屏保留单栏合并模式但清空占位，退出全屏后恢复', () => {
  const fullscreen = nativeWindowChrome({ ...options, fullscreen: true });
  expect(fullscreen.inline).toBe(true);
  expect(fullscreen.fullscreen).toBe(true);
  expect(fullscreen.layout.topLeft).toEqual({ width: 0, height: 0 });
  expect(nativeWindowChrome(options).layout.topLeft).toEqual(MACOS_WINDOW_CORNER);
});

it.each(['linux', 'win32'])('%s 的原生装饰不当成 macOS 红绿灯', (platform) => {
  const value = nativeWindowChrome({ ...options, platform });
  expect(value.inline).toBe(false);
  expect(value.layout.topLeft).toEqual({ width: 0, height: 0 });
});

it('仿 Windows 按钮不合并窗口栏、不残留红绿灯占位', () => {
  const value = nativeWindowChrome({ ...options, controls: 'windows' });
  expect(value.inline).toBe(false);
  expect(value.controls).toBe('windows');
  expect(value.layout.topLeft).toEqual({ width: 0, height: 0 });
});

it('无角部占位时尺寸变化视为等价快照，内联红绿灯模式才比较宽高', () => {
  const winA = nativeWindowChrome({ ...options, controls: 'windows', width: 900, height: 600 });
  const winB = nativeWindowChrome({ ...options, controls: 'windows', width: 1400, height: 900 });
  expect(sameWindowChrome(winA, winB)).toBe(true);

  const macA = nativeWindowChrome({ ...options, controls: 'native', width: 900, height: 600 });
  const macB = nativeWindowChrome({ ...options, controls: 'native', width: 1400, height: 900 });
  expect(sameWindowChrome(macA, macB)).toBe(false);
});

it('连续缩放期间防抖并去重，离散全屏事件立即推送并取消未到期的缩放推送', () => {
  vi.useFakeTimers();
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
  try {
    let size: [number, number] = [1000, 700];
    let fullscreen = false;
    let controls: 'native' | 'windows' = 'windows';
    const send = vi.fn();
    const webContents = Object.assign(new EventEmitter(), {
      isDestroyed: () => false,
      send,
    });
    const win = Object.assign(new EventEmitter(), {
      isDestroyed: () => false,
      getContentSize: () => size,
      isMaximized: () => false,
      isFullScreen: () => fullscreen,
      webContents,
    });

    installWindowChrome(win as never, () => controls);
    webContents.emit('did-finish-load');
    expect(send).toHaveBeenCalledTimes(1);

    // 仿 Windows 按钮：连续 resize 不触发任何 IPC。
    size = [1200, 800];
    win.emit('resize');
    size = [1440, 900];
    win.emit('resize');
    vi.advanceTimersByTime(200);
    expect(send).toHaveBeenCalledTimes(1);

    // 切回 macOS 原生按钮：连续 resize 合并为一次尾触发。
    controls = 'native';
    size = [1200, 800];
    win.emit('resize');
    vi.advanceTimersByTime(40);
    size = [1440, 900];
    win.emit('resize');
    vi.advanceTimersByTime(40);
    expect(send).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(50);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]?.[1].layout.width).toBe(1440);

    // 全屏事件立即推送并清理挂起的缩放定时器。
    size = [1512, 982];
    win.emit('resize');
    fullscreen = true;
    win.emit('enter-full-screen');
    expect(send).toHaveBeenCalledTimes(3);
    expect(send.mock.calls[2]?.[1].fullscreen).toBe(true);
    vi.advanceTimersByTime(200);
    expect(send).toHaveBeenCalledTimes(3);
  } finally {
    if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
  }
});

it('macOS 原生红绿灯居中定位且退出全屏时重新应用', () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
  try {
    expect(MACOS_TRAFFIC_LIGHT_POSITION).toEqual({ x: 13, y: 13 });
    expect(MACOS_TRAFFIC_LIGHT_POSITION.y * 2 + 14).toBe(MACOS_WINDOW_CORNER.height);

    let controls: 'native' | 'windows' = 'windows';
    const setWindowButtonPosition = vi.fn();
    const webContents = Object.assign(new EventEmitter(), {
      isDestroyed: () => false,
      send: vi.fn(),
    });
    const win = Object.assign(new EventEmitter(), {
      isDestroyed: () => false,
      getContentSize: () => [1180, 760],
      isMaximized: () => false,
      isFullScreen: () => false,
      setWindowButtonPosition,
      webContents,
    });

    applyMacTrafficLightPosition(win as never, 'windows');
    expect(setWindowButtonPosition).not.toHaveBeenCalled();

    applyMacTrafficLightPosition(win as never, 'native');
    expect(setWindowButtonPosition).toHaveBeenCalledTimes(1);
    expect(setWindowButtonPosition).toHaveBeenLastCalledWith(MACOS_TRAFFIC_LIGHT_POSITION);

    installWindowChrome(win as never, () => controls);
    win.emit('leave-full-screen');
    expect(setWindowButtonPosition).toHaveBeenCalledTimes(1);

    controls = 'native';
    win.emit('leave-full-screen');
    expect(setWindowButtonPosition).toHaveBeenCalledTimes(2);
    expect(setWindowButtonPosition).toHaveBeenLastCalledWith(MACOS_TRAFFIC_LIGHT_POSITION);
  } finally {
    if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
  }
});
