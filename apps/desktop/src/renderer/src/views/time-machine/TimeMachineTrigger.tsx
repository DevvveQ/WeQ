import { useRef, useState } from 'react';
import { Dices, History } from 'lucide-react';
import { OverlayLayer } from '../../components/OverlayLayer';
import type { MainView } from '../../im-template/template/types';
import {
  isValidDateKey,
  randomHistoricalDateKey,
  shiftDateKey,
  todayBeijingDateKey,
  useTimeMachineStore,
} from '../../state/timeMachine';
import { fetchRandomHistoricalDateKey } from './timeMachineApi';
import './time-machine.css';

export interface TimeMachineTriggerProps {
  /** 当前主视图，用于退出时光机时无特定跳转目标则回到原处。 */
  currentView?: MainView;
  /** 按钮外观变体：左栏紧凑图标按钮 或 顶栏轻胶囊按钮。 */
  variant?: 'rail' | 'toolbar';
  className?: string;
}

/**
 * 全局「时光机」轻入口按钮与日期选择弹层。
 * 支持指定任意北京日期或「随机回到某一天」一键进入全局只读时光机。
 */
export function TimeMachineTrigger({
  currentView,
  variant = 'rail',
  className = '',
}: TimeMachineTriggerProps) {
  const active = useTimeMachineStore((s) => s.active);
  const enter = useTimeMachineStore((s) => s.enter);
  const todayKey = todayBeijingDateKey();
  const [open, setOpen] = useState(false);
  const [dateKey, setDateKey] = useState(() => shiftDateKey(todayKey, -365));
  const [rolling, setRolling] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);

  if (active) return null;

  const handleEnter = (targetKey: string) => {
    if (!isValidDateKey(targetKey)) return;
    enter(targetKey, undefined, { returnView: currentView });
    setOpen(false);
  };

  const handleRandom = async () => {
    setRolling(true);
    try {
      const remoteKey = await fetchRandomHistoricalDateKey();
      const picked = remoteKey && isValidDateKey(remoteKey) ? remoteKey : randomHistoricalDateKey();
      enter(picked, undefined, { returnView: currentView });
      setOpen(false);
    } finally {
      setRolling(false);
    }
  };

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className={
          variant === 'rail'
            ? `weq-rail-button weq-rail-control weq-rail-timemachine${open ? ' active' : ''}${className ? ` ${className}` : ''}`
            : `weq-tm-toolbar-trigger${open ? ' is-open' : ''}${className ? ` ${className}` : ''}`
        }
        title="时光机：回到历史某一天（只读模拟）"
        aria-label="时光机"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
      >
        <History size={variant === 'rail' ? 21 : 15} strokeWidth={1.75} aria-hidden />
        {variant === 'toolbar' ? <span>时光机</span> : null}
      </button>

      <OverlayLayer
        open={open}
        presentation="popover"
        anchor={btnRef.current}
        anchorPlacement={variant === 'rail' ? 'side' : 'below'}
        className="weq-tm-picker-layer"
        onClose={() => setOpen(false)}
      >
        <div className="weq-tm-picker-pop weq-tm-entry-pop" role="dialog" aria-label="开启时光机">
          <div className="weq-tm-entry-head">
            <History size={15} aria-hidden />
            <strong>时光机</strong>
            <span className="weq-tm-entry-tag">全局只读</span>
          </div>
          <p className="weq-tm-entry-desc">
            回到历史某一天，按当时的会话排序、消息记录与收藏重温那一天的聊天现场。
          </p>

          <div className="weq-tm-picker-row">
            <label className="weq-tm-picker-label" htmlFor="weq-tm-entry-date">
              选择日期
            </label>
            <input
              id="weq-tm-entry-date"
              type="date"
              className="weq-tm-date-input"
              max={todayKey}
              value={dateKey}
              onChange={(event) => setDateKey(event.target.value)}
            />
          </div>

          <div className="weq-tm-picker-presets">
            <button
              type="button"
              className="weq-tm-preset-btn"
              onClick={() => handleEnter(shiftDateKey(todayKey, -365))}
            >
              去年今日
            </button>
            <button
              type="button"
              className="weq-tm-preset-btn"
              onClick={() => handleEnter(shiftDateKey(todayKey, -365 * 3))}
            >
              三年前
            </button>
            <button
              type="button"
              className="weq-tm-preset-btn weq-tm-preset-random"
              disabled={rolling}
              onClick={() => void handleRandom()}
            >
              <Dices size={13} aria-hidden />
              <span>{rolling ? '抽取中…' : '随机回到某一天'}</span>
            </button>
          </div>

          <div className="weq-tm-entry-actions">
            <button
              type="button"
              className="weq-tm-primary-btn"
              disabled={!isValidDateKey(dateKey)}
              onClick={() => handleEnter(dateKey)}
            >
              进入时光机
            </button>
          </div>
        </div>
      </OverlayLayer>
    </>
  );
}
