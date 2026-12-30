import type { ReactElement } from 'react';
import type { WarmupProgress } from '../lib/accountWarmup';
import logoUrl from '@resources/brand/logo.png';
import '../styles/startup-home.css';
import '../styles/startup-progress.css';
import { useStartupProgress } from '../state/startupProgress';

/** 冷启动共用整条阶段进度；启动完成后的进入/切号过渡继续使用确定百分比条。 */
export function WarmupSplash({
  progress,
  hint,
}: {
  progress?: WarmupProgress | null;
  hint?: string;
}): ReactElement {
  const startup = useStartupProgress();
  const percent = startup.active
    ? startup.percent
    : progress
      ? Math.round((progress.done / Math.max(1, progress.total)) * 100)
      : 10;
  const message = progress
    ? progress.label
      ? progress.label
      : progress.pending
        ? `正在载入${progress.pending}…`
        : '正在准备会话界面'
    : (hint ?? '正在检查启动环境');
  return (
    <div className="weq-warmup" role="status">
      <img src={logoUrl} alt="WeQ" width={80} height={80} className="weq-warmup-logo" />
      <div className="weq-warmup-progress">
        <div
          className="weq-warmup-track"
          role="progressbar"
          aria-label="启动进度"
          aria-valuetext={message}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
        >
          <div className="weq-warmup-bar" data-determinate style={{ width: `${percent}%` }} />
        </div>
        <div className="weq-warmup-status">
          <span>{message}</span>
          <span className="weq-warmup-count">
            <span className="weq-number weq-number-inherit">{percent}</span>%
          </span>
        </div>
      </div>
    </div>
  );
}
