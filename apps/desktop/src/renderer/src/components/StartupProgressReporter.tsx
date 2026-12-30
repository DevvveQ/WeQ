import { useLayoutEffect } from 'react';
import { useViewState } from '../state/view';
import { useStartupProgress, advanceStartup, finishStartup } from '../state/startupProgress';
import { observeRemoteStartupSurface } from '../lib/remoteStartupSurface';

/** 观察目标首屏绘制完成并收尾启动态；不再叠加顶部 3px 细进度条。 */
export function StartupProgressReporter() {
  const view = useViewState((state) => state.view);
  const homeStage = useViewState((state) => state.homeStage);
  const progress = useStartupProgress();
  useLayoutEffect(() => {
    if (!progress.active) return;
    const root = document.getElementById('root');
    if (!root) return;
    if (view === 'main') advanceStartup('workspace');
    else if (homeStage === 'booting') return;
    let frame = 0;
    const stop = observeRemoteStartupSurface(
      root,
      view === 'main' ? '.app-shell-root' : '[data-weq-startup-surface]',
      () => {
        advanceStartup('ready');
        frame = requestAnimationFrame(() => {
          frame = requestAnimationFrame(finishStartup);
        });
      },
      (message) => {
        if (message === '正在绘制 WeQ 界面') advanceStartup('painting');
      },
      '[data-weq-startup-page]',
    );
    return () => {
      stop();
      cancelAnimationFrame(frame);
    };
  }, [view, homeStage, progress.active]);
  return null;
}
