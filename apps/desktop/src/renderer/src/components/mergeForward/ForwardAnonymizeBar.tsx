import type { ReactElement } from 'react';
import { AlertTriangle, Layers, Loader2, RotateCcw, ShieldCheck } from 'lucide-react';
import { CompositionButton } from './CompositionButton';
import type {
  ForwardAnonymizeMode,
  ForwardAnonymizeOptions,
  ForwardAnonymizeWarning,
} from './anonymize';

export function ForwardAnonymizeBar({
  options,
  warnings,
  textNameMatchCount = 0,
  onChangeOptions,
  onRestore,
  expandingCards = false,
  expandDisabled = false,
  expandFeedback = null,
  onExpandExternalCards,
}: {
  options: ForwardAnonymizeOptions;
  warnings: readonly ForwardAnonymizeWarning[];
  textNameMatchCount?: number;
  onChangeOptions: (next: ForwardAnonymizeOptions) => void;
  onRestore: () => void;
  expandingCards?: boolean;
  expandDisabled?: boolean;
  expandFeedback?: string | null;
  onExpandExternalCards?: () => void;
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
          {textNameMatchCount > 0
            ? `替换正文已知称呼（发现 ${textNameMatchCount} 处）`
            : '替换正文已知称呼'}
        </label>
        <label className="weq-mf-anon-check" title="保留消息之间的相对间隔，抹去原始发送日期与时刻">
          <input
            type="checkbox"
            checked={Boolean(options.shiftTimestamps)}
            onChange={(e) => onChangeOptions({ ...options, shiftTimestamps: e.target.checked })}
          />
          隐藏真实时间
        </label>
        <CompositionButton type="button" className="weq-mf-anon-restore" onClick={onRestore}>
          <RotateCcw size={13} /> 还原原内容
        </CompositionButton>
      </div>
      {warnings.length > 0 ? (
        <ul className="weq-mf-anon-warnings">
          {warnings.map((w) => (
            <li key={w.kind} data-severity={w.severity}>
              <AlertTriangle size={12} />
              <span>{w.message}</span>
              {w.kind === 'external-card' && onExpandExternalCards ? (
                <CompositionButton
                  type="button"
                  className="weq-mf-anon-action"
                  disabled={expandingCards || expandDisabled}
                  disabledReason={expandingCards ? '正在展开嵌套聊天记录' : '当前操作尚未完成'}
                  onClick={onExpandExternalCards}
                >
                  {expandingCards ? (
                    <Loader2 size={12} className="weq-mf-spin" />
                  ) : (
                    <Layers size={12} />
                  )}
                  {expandingCards ? '正在展开…' : '展开嵌套记录'}
                </CompositionButton>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {expandFeedback ? (
        <div className="weq-mf-anon-feedback" role="status">
          {expandFeedback}
        </div>
      ) : null}
    </div>
  );
}
