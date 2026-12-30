import type { trpc } from '../trpc/client';
import { useAccountSwitch } from '../state/accountSwitch';
import { useViewState } from '../state/view';
import { IS_WEB } from './target.shared';
import { loadMainWorkspace, preloadChatHome } from './mainWorkspaceLoader';
import { setWindowLayout } from './windowLayout';

type Utils = ReturnType<typeof trpc.useUtils>;

const TOTAL_STEPS = 4;
const ENTER_PREFETCH_TIMEOUT_MS = 10_000;

function raceWithTimeout(task: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });
  return Promise.race([task.then(() => undefined), deadline]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

/**
 * 账号选择页进入主窗的原子过渡：
 * 先在统一确定进度条遮罩下预取首屏必需数据与模块，再把窗口调整到工作区尺寸，
 * 最后才挂载 MainView，避免 440px 单栏闪现、标题栏红绿灯跳位及兜底昵称闪烁。
 */
export async function enterWorkspace({ uin, utils }: { uin: string; utils: Utils }): Promise<void> {
  const transition = useAccountSwitch.getState();
  if (transition.active) return;
  transition.begin('正在准备账号资料', {
    done: 1,
    total: TOTAL_STEPS,
    pending: null,
    label: '正在准备账号资料',
  });
  try {
    const mainModule = loadMainWorkspace().catch(() => undefined);
    const chatHomeModule = !IS_WEB ? preloadChatHome() : Promise.resolve();
    let showHome: boolean | undefined;
    const settingsPromise = utils.bootstrap?.getSettings
      ?.fetch?.(undefined)
      .then((value) => {
        showHome = value?.home?.showHome;
        return value;
      })
      .catch(() => undefined);
    await raceWithTimeout(
      Promise.all([
        utils.account?.getAccountConfig?.fetch?.(undefined).catch(() => undefined),
        !IS_WEB
          ? utils.account?.getSelfProfile?.fetch?.(undefined).catch(() => undefined)
          : Promise.resolve(),
        !IS_WEB
          ? utils.account?.getHomeDress?.fetch?.(undefined).catch(() => undefined)
          : Promise.resolve(),
        settingsPromise ?? Promise.resolve(),
      ]),
      ENTER_PREFETCH_TIMEOUT_MS,
    );
    transition.setHint('正在准备工作区');
    transition.setProgress({
      done: 2,
      total: TOTAL_STEPS,
      pending: null,
      label: '正在准备工作区',
    });
    await raceWithTimeout(
      Promise.all([mainModule, !IS_WEB && showHome !== false ? chatHomeModule : Promise.resolve()]),
      ENTER_PREFETCH_TIMEOUT_MS,
    );
    if (!IS_WEB) {
      transition.setHint('正在调整主窗口');
      transition.setProgress({
        done: 3,
        total: TOTAL_STEPS,
        pending: null,
        label: '正在调整主窗口',
      });
      await setWindowLayout('chat', { wait: true });
    }
    transition.setHint('正在进入会话界面');
    transition.setProgress({
      done: TOTAL_STEPS,
      total: TOTAL_STEPS,
      pending: null,
      label: '正在进入会话界面',
    });
    const view = useViewState.getState();
    view.setOpenedUin(uin);
    view.backHome();
    view.goTo('main');
  } finally {
    useAccountSwitch.getState().end();
  }
}
