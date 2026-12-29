/**
 * 桌面端「请求管理员密码」的 IPC 实现 —— 注册进 electron-free 的
 * `sudo_prompt` seam。web server 不导入本模块（`check-electron-free` 守卫）。
 *
 * 机制：主进程发 `elev:request-password`，渲染层弹密码框（复用 DialogHost
 * 的密码 UI），回传 `elev:respond-password`。请求带 token，响应校验 token；
 * 并发请求合并到同一个对话框、共享同一个答案；超时 / 窗口关闭兜底返回
 * null（取消）。密码只在本进程内短暂存活，不落盘、不进日志。
 */

import { accountRuntimeState } from './context/account_runtime';
import { accountIpc } from './window_account_runtime';
import { getLogger, SharedPrompt } from '@weq/service';
import { getMainWindow } from './main_window';
import { getBootstrapSettingsWindow } from './bootstrap_settings_window';
import { setSudoPasswordPrompt } from './sudo_prompt';
import type { WebContents } from 'electron';

const logger = getLogger().child({ scope: 'elevation' });

const REQUEST_CHANNEL = 'elev:request-password';
const RESPOND_CHANNEL = 'elev:respond-password';

/** 对话框可能要等用户去翻密码管理器——给足时间。 */
const PROMPT_TIMEOUT_MS = 10 * 60 * 1000;

const state = accountRuntimeState(() => ({
  pendingResolve: null as ((password: string | null) => void) | null,
  pendingSenders: new Set<WebContents>(),
  prompt: new SharedPrompt<string | null>(null),
  pendingToken: 0,
}));

/** 注册 IPC 监听（main/index.ts 启动时调用一次）。 */
export function registerElevationIpc(): void {
  accountIpc.on(RESPOND_CHANNEL, (event, raw: unknown) => {
    const request = state();
    if (!request.pendingSenders.has(event.sender) || event.senderFrame !== event.sender.mainFrame)
      return;
    const payload = (raw ?? {}) as { token?: unknown; password?: unknown };
    if (typeof payload.token !== 'number' || payload.token !== request.pendingToken) return;
    const password =
      typeof payload.password === 'string' && payload.password.length > 0 ? payload.password : null;
    logger.info('elevation password answered', {
      event: 'elevation-password-answered',
      ok: password !== null,
    });
    request.pendingResolve?.(password);
  });
  setSudoPasswordPrompt(
    (title, message, signal) => requestSudoPasswordImpl(title, message, signal),
    () => state().pendingResolve !== null,
  );
}

/**
 * 请求渲染层弹密码框并等待输入。返回密码；取消 / 超时 / 无主窗口返回
 * null。并发请求合并：多个调用方共享同一个对话框和答案。
 *
 * 向同一账号运行时的主窗口和登录前设置窗口广播请求，避免切换去密码管理器或
 * 在设置窗操作时焦点变化导致密码框路由丢失；任一窗口主页面响应后立即取消其余窗口。
 */
function requestSudoPasswordImpl(
  title: string,
  message: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const request = state();
  return request.prompt.request((finish) => {
    const token = ++request.pendingToken;
    const owner = getMainWindow();
    const settings = getBootstrapSettingsWindow(owner);
    const windows = [settings, owner].filter((win): win is NonNullable<typeof owner> =>
      Boolean(win && !win.isDestroyed() && !win.webContents.isDestroyed()),
    );
    const uniqueWindows = [...new Set(windows)];
    if (uniqueWindows.length === 0) {
      finish(null);
      return () => {};
    }
    const alive = new Set(uniqueWindows);
    const onClosed = (win: (typeof uniqueWindows)[number]) => (): void => {
      alive.delete(win);
      if (alive.size === 0) finish(null);
    };
    const closedHandlers = new Map<(typeof uniqueWindows)[number], () => void>();
    request.pendingResolve = finish;
    request.pendingSenders = new Set(uniqueWindows.map((win) => win.webContents));
    const timer = setTimeout(() => finish(null), PROMPT_TIMEOUT_MS);
    for (const win of uniqueWindows) {
      const handler = onClosed(win);
      closedHandlers.set(win, handler);
      win.once('closed', handler);
      win.webContents.send(REQUEST_CHANNEL, { token, title, message });
    }
    return () => {
      clearTimeout(timer);
      for (const [win, handler] of closedHandlers) {
        win.removeListener('closed', handler);
      }
      if (request.pendingToken === token) {
        request.pendingResolve = null;
        request.pendingSenders.clear();
      }
      for (const win of uniqueWindows) {
        if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
          win.webContents.send('elev:cancel-password', { token });
        }
      }
    };
  }, signal);
}
