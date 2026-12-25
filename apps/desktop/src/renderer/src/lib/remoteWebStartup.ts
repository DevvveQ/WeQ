import { createContext, useContext } from 'react';
import { getQueryKey } from '@trpc/react-query';
import { resolveEffectiveStartupPage } from '@weq/service/home-settings';
import type { QueryClient } from '@tanstack/react-query';
import type { inferRouterOutputs } from '@trpc/server';
import type { AppRouter } from '../../../shared/router';
import { REMOTE_WORKSPACE_KEY } from '../../../shared/remote_account_switch';
import { trpc } from '../trpc/client';
import { useViewState } from '../state/view';
import { isRemoteClient } from './remoteClient';
import { useToast } from '../components/Toast.shared';
import {
  remoteWorkspaceCheckPending,
  setRemoteWorkspaceCheckPending,
} from './remoteWorkspaceCheck';

const updatingKey = 'weq.remote-web-updating';
const releaseNoticeKey = 'remote-web-release';
export const remoteReleasePath = '/_weq-remote-local/release';
type Config = NonNullable<inferRouterOutputs<AppRouter>['account']['getAccountConfig']>;
export type RemoteStartupSnapshot = NonNullable<
  inferRouterOutputs<AppRouter>['startup']['snapshot']['snapshot']
>;

type CachedWorkspace = Pick<Config, 'uin' | 'configId' | 'static' | 'mobile'> & {
  page: 'home' | 'messages' | null;
  preferRemoteCdn: boolean;
};

export const CachedRemoteImagePreference = createContext(false);

export function useRemoteImagePreference(online: boolean | undefined): boolean {
  const cached = useContext(CachedRemoteImagePreference);
  return online ?? cached;
}

declare global {
  interface Window {
    weqRemoteReloadNeeded?: boolean;
  }
}

let lastReloadNotice: string | undefined;
let applyingReloadNotice = false;
let pendingReloadFailed: (() => void) | undefined;

export type RemoteReloadKind = 'release' | 'reload';

export function notifyRemoteReload(id: string, kind: RemoteReloadKind = 'release') {
  if (lastReloadNotice === id) return;
  if (pendingReloadFailed) {
    window.removeEventListener('weq-remote-reload-failed', pendingReloadFailed);
    pendingReloadFailed = undefined;
  }
  lastReloadNotice = id;
  applyingReloadNotice = false;
  const useNativeReload =
    kind === 'release' && typeof window.weqRemoteShell?.reloadRelease === 'function';
  const directReload = kind === 'reload' || useNativeReload;
  const toastId = useToast.getState().push({
    key: releaseNoticeKey,
    title: 'WeQ 界面更新已就绪',
    summary: useNativeReload
      ? '点击即可切换至新界面，不断开当前连接。'
      : kind === 'reload'
        ? '重新加载当前页面即可生效。'
        : '打开连接菜单即可更新界面。',
    tone: 'info',
    durationKind: 'long',
    system: false,
    action: directReload
      ? {
          label: '立即更新',
          icon: 'reload',
          keepOpen: true,
          run: () => {
            if (applyingReloadNotice) return;
            applyingReloadNotice = true;
            if (useNativeReload) {
              const handleFailure = () => {
                window.removeEventListener('weq-remote-reload-failed', handleFailure);
                if (pendingReloadFailed === handleFailure) pendingReloadFailed = undefined;
                if (lastReloadNotice !== id) return;
                applyingReloadNotice = false;
                useToast.getState().update(toastId, {
                  summary: '暂时无法更新界面，请稍后重试。',
                });
              };
              pendingReloadFailed = handleFailure;
              window.addEventListener('weq-remote-reload-failed', handleFailure, { once: true });
              window.weqRemoteShell?.reloadRelease?.();
            } else {
              window.location.reload();
            }
          },
        }
      : {
          label: '连接菜单',
          run: () => window.weqRemoteShell?.openMenu(),
        },
  });
}

export function readRemoteWorkspace(): CachedWorkspace | undefined {
  if (!isRemoteClient() || location.hostname !== '127.0.0.1') return;
  try {
    const raw = localStorage.getItem(REMOTE_WORKSPACE_KEY);
    if (!raw) return;
    const value = JSON.parse(raw) as Partial<CachedWorkspace>;
    if (
      typeof value.uin === 'string' &&
      /^\d+$/.test(value.uin) &&
      typeof value.configId === 'string' &&
      value.configId.length > 0 &&
      value.configId.length <= 512 &&
      typeof value.static === 'boolean' &&
      typeof value.mobile === 'boolean'
    )
      return {
        uin: value.uin,
        configId: value.configId,
        static: value.static,
        mobile: value.mobile,
        page: value.page === 'messages' || value.page === 'home' ? value.page : null,
        preferRemoteCdn: value.preferRemoteCdn === true,
      };
  } catch {}
}

export function saveRemoteWorkspace(
  config: RemoteStartupSnapshot['config'],
  settings: RemoteStartupSnapshot['settings'],
  privateMode: boolean,
) {
  if (!isRemoteClient() || location.hostname !== '127.0.0.1') return;
  try {
    if (!config || settings.appLock?.enabled || privateMode) {
      localStorage.removeItem(REMOTE_WORKSPACE_KEY);
      return;
    }
    const { uin, configId, static: staticMode, mobile } = config;
    const page = resolveEffectiveStartupPage(settings.startupPage, settings.home);
    const value: CachedWorkspace = {
      uin,
      configId,
      static: staticMode,
      mobile,
      page: page === 'messages' || page === 'home' ? page : null,
      preferRemoteCdn: settings.preferRemoteCdn,
    };
    localStorage.setItem(REMOTE_WORKSPACE_KEY, JSON.stringify(value));
  } catch {}
}

export function clearRemoteWorkspace() {
  if (!isRemoteClient()) return;
  try {
    localStorage.removeItem(REMOTE_WORKSPACE_KEY);
  } catch {}
}

export function openRemoteWorkspace(cache: QueryClient, cached: CachedWorkspace) {
  setRemoteWorkspaceCheckPending(true);
  const { page, uin, configId, static: staticMode, mobile } = cached;
  let updating = false;
  try {
    updating = sessionStorage.getItem(updatingKey) === '1';
    sessionStorage.removeItem(updatingKey);
  } catch {}
  const config: Config = {
    uin,
    configId,
    static: staticMode,
    mobile,
    qzoneStagedImageUpload: undefined,
    dbKey: '',
    a1: null,
    guid: null,
    session: null,
    algos: {},
    dataDir: null,
    qqOnline: false,
    qqPid: null,
    rkeys: [],
    rkeyUpdatedAt: null,
    clientKey: null,
  };
  cache.setQueryData(getQueryKey(trpc.bootstrap.nativeStatus, undefined, 'query'), null);
  cache.setQueryData(getQueryKey(trpc.account.getAccountConfig, undefined, 'query'), config);
  useViewState.setState({
    openedUin: cached.uin,
    startupPage: updating ? null : page,
    view: 'main',
    homeStage: 'home',
  });
}

export function watchRemoteRelease() {
  if (!isRemoteClient() || location.hostname !== '127.0.0.1') return;
  let version = document.querySelector<HTMLMetaElement>(
    'meta[name="weq-local-web-release"]',
  )?.content;
  const localDocument = Boolean(version);
  let supported = true;
  let canWait = false;
  let request: AbortController | undefined;
  let timer: number | undefined;
  let stopped = false;
  const canCheck = () =>
    supported &&
    !stopped &&
    !document.hidden &&
    useViewState.getState().view === 'main' &&
    !remoteWorkspaceCheckPending();
  const check = async () => {
    if (!canCheck() || request) return;
    const controller = new AbortController();
    request = controller;
    let delay = 5_000;
    try {
      const params = new URLSearchParams({ workspace: '1', notice: '1' });
      if (canWait) params.set('since', version ?? '');
      const response = await fetch(`${remoteReleasePath}?${params}`, {
        cache: 'no-store',
        signal: controller.signal,
      });
      if (!response.ok) return;
      if (response.headers.get('X-WeQ-Local-Release') !== '1') {
        supported = false;
        return;
      }
      const available = await response.text();
      if (controller.signal.aborted || !canCheck()) return;
      canWait = response.headers.get('X-WeQ-Local-Release-Wait') === '1';
      if (canWait) delay = 0;
      if (!/^[a-f0-9]{64}$/.test(available)) return;
      if (!version) {
        // 旧版手机网关在直连在线页时仍会回传磁盘旧缓存；首次无本地版本标记就收到哈希时，只启动离线准备并停止提醒。
        if (!localDocument && !params.has('since')) {
          supported = false;
          return;
        }
        version = available;
      } else if (available !== version) {
        version = available;
        notifyRemoteReload(available);
      }
    } catch {
      // The current workspace stays open while the computer or update is unavailable.
    } finally {
      request = undefined;
      if (canCheck())
        timer = window.setTimeout(() => void check(), controller.signal.aborted ? 0 : delay);
    }
  };
  const refresh = () => {
    window.clearTimeout(timer);
    if (canCheck()) void check();
    else request?.abort();
  };
  const stopView = useViewState.subscribe((state, previous) => {
    if (state.view !== previous.view) refresh();
  });
  document.addEventListener('visibilitychange', refresh);
  window.addEventListener('weq-remote-connection', refresh);
  const notifyHmr = () => notifyRemoteReload('hmr', 'reload');
  window.addEventListener('weq-remote-reload-needed', notifyHmr);
  if (window.weqRemoteReloadNeeded) notifyHmr();
  refresh();
  return () => {
    stopped = true;
    stopView();
    document.removeEventListener('visibilitychange', refresh);
    window.removeEventListener('weq-remote-connection', refresh);
    window.removeEventListener('weq-remote-reload-needed', notifyHmr);
    refresh();
  };
}
