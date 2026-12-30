import type { ComponentType } from 'react';
import { useStartupProgress } from '../state/startupProgress';
import { useAccountSwitch } from '../state/accountSwitch';
import { IS_WEB } from './target.shared';
import { reportRemoteStartupImportFailure } from './remoteStartup';

type MainViewComponent = typeof import('../views/MainView').MainView;

let pending: Promise<{ default: MainViewComponent }> | undefined;
let resolvedMainView: ComponentType | undefined;

export function getLoadedMainWorkspace(): ComponentType | undefined {
  return resolvedMainView;
}

export function loadMainWorkspace() {
  if (pending) return pending;
  if (IS_WEB) window.dispatchEvent(new Event('weq-remote-workspace-loading'));
  pending = import('../views/MainView')
    .then((module) => {
      resolvedMainView = module.MainView;
      return { default: module.MainView };
    })
    .catch((error: unknown) => {
      pending = undefined;
      reportRemoteStartupImportFailure();
      throw error;
    });
  return pending;
}

export function preloadChatHome(): Promise<void> {
  return import('../components/lazyMainPanels')
    .then((module) => module.ChatHome.preload())
    .catch(() => undefined);
}

/** 确认进入或切换账号后，工作区代码与身份初始化并行准备；桌面端首启直接并行预载。 */
export function installMainWorkspacePreload() {
  if (!IS_WEB) {
    void loadMainWorkspace().catch(() => {});
    void preloadChatHome();
  }
  const warm = () => {
    const stage = useStartupProgress.getState().stage;
    if (stage === 'identity' || useAccountSwitch.getState().active) {
      void loadMainWorkspace().catch(() => {});
      if (!IS_WEB) void preloadChatHome();
    }
  };
  const stopProgress = useStartupProgress.subscribe(warm);
  const stopSwitch = useAccountSwitch.subscribe(warm);
  warm();
  return () => {
    stopProgress();
    stopSwitch();
  };
}
