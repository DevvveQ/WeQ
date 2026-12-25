import { AlertCircle, Loader2, RefreshCw } from 'lucide-react';
import '../styles/contact-card.css';

export type AsyncFieldStatus = 'idle' | 'loading' | 'success' | 'error';

/**
 * 固定 18×18 预留槽位的异步字段状态指示器：
 * - `idle` / `success`：静默保留槽位，零高度变化；
 * - `loading`：克制微旋转指示；
 * - `error`：克制告警图标，悬停或键盘聚焦时原地切换为可点击重试图标，提示失败原因与重试动作。
 */
export function AsyncFieldStatusIcon({
  status,
  error,
  onRetry,
  label = '资料',
  retrying = false,
}: {
  status: AsyncFieldStatus;
  error?: string | null;
  onRetry?: () => void;
  label?: string;
  retrying?: boolean;
}) {
  const effective: AsyncFieldStatus = status === 'error' && retrying ? 'loading' : status;

  if (effective === 'idle' || effective === 'success') {
    return <span className="weq-async-field-status" data-status={effective} aria-hidden />;
  }

  if (effective === 'loading') {
    const loadingLabel = `正在加载${label}`;
    return (
      <span
        className="weq-async-field-status is-loading"
        data-status="loading"
        role="status"
        title={loadingLabel}
        aria-label={loadingLabel}
      >
        <Loader2 size={13} className="weq-spin" aria-hidden />
      </span>
    );
  }

  const reason = error?.trim() || `${label}读取失败`;
  const title = onRetry ? `${reason}，点击重试` : reason;

  if (!onRetry) {
    return (
      <span
        className="weq-async-field-status is-error"
        data-status="error"
        role="status"
        title={title}
        aria-label={title}
      >
        <AlertCircle size={13} aria-hidden />
      </span>
    );
  }

  return (
    <button
      type="button"
      className="weq-async-field-status is-error is-retryable"
      data-status="error"
      title={title}
      aria-label={title}
      onClick={onRetry}
    >
      <span className="weq-async-field-icon-alert" aria-hidden>
        <AlertCircle size={13} />
      </span>
      <span className="weq-async-field-icon-retry" aria-hidden>
        <RefreshCw size={13} />
      </span>
    </button>
  );
}
