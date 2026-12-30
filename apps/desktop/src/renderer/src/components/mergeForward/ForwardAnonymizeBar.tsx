import type { ReactElement } from 'react';
import { AlertTriangle, RotateCcw, ShieldCheck } from 'lucide-react';
import { CompositionButton } from './CompositionButton';
import type {
  ForwardAnonymizeMode,
  ForwardAnonymizeOptions,
  ForwardAnonymizeWarning,
} from './anonymize';

export function ForwardAnonymizeBar({
  options,
  warnings,
  onChangeOptions,
  onRestore,
}: {
  options: ForwardAnonymizeOptions;
  warnings: readonly ForwardAnonymizeWarning[];
  onChangeOptions: (next: ForwardAnonymizeOptions) => void;
  onRestore: () => void;
}): ReactElement {
  const setMode = (mode: ForwardAnonymizeMode) => onChangeOptions({ ...options, mode });

  return (
    <div className="weq-mf-anon-bar" role="region" aria-label="脱敏转发选项">
      <div className="weq-mf-anon-row">
        <span className="weq-mf-anon-badge">
          <ShieldCheck size={14} /> 已脱敏预览
        </span>
        <div className="weq-mf-anon-modes" role="group" aria-label="脱敏档位">
          <CompositionButton
            type="button"
            className="weq-mf-anon-chip"
            aria-pressed={options.mode === 'alias'}
            onClick={() => setMode('alias')}
          >
            代号脱敏（参与者 A / B…）
          </CompositionButton>
          <CompositionButton
            type="button"
            className="weq-mf-anon-chip"
            aria-pressed={options.mode === 'anonymous'}
            onClick={() => setMode('anonymous')}
          >
            彻底匿名（QQ用户）
          </CompositionButton>
        </div>
        <label className="weq-mf-anon-check">
          <input
            type="checkbox"
            checked={Boolean(options.replaceTextNames)}
            onChange={(e) => onChangeOptions({ ...options, replaceTextNames: e.target.checked })}
          />
          替换正文已知称呼
        </label>
        <label className="weq-mf-anon-check">
          <input
            type="checkbox"
            checked={Boolean(options.shiftTimestamps)}
            onChange={(e) => onChangeOptions({ ...options, shiftTimestamps: e.target.checked })}
          />
          平移消息时间
        </label>
        <CompositionButton type="button" className="weq-mf-anon-restore" onClick={onRestore}>
          <RotateCcw size={13} /> 还原原内容
        </CompositionButton>
      </div>
      {warnings.length > 0 ? (
        <ul className="weq-mf-anon-warnings">
          {warnings.map((w) => (
            <li key={w.kind}>
              <AlertTriangle size={12} />
              <span>{w.message}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
