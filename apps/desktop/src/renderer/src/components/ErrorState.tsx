import type { ReactElement, ReactNode } from 'react';
import { AlertCircle, RefreshCw } from 'lucide-react';
import { formatUserError } from '../lib/formatUserError';
import { TechnicalDetailsDisclosure } from './InlineAlert';
import '../styles/inline-alert.css';

/**
 * 整块区域或工作区加载失败时的标准错误占位：
 * 清晰退出加载态，给出可读摘要、主操作重试按钮，以及仅面向校验/系统异常的折叠技术详情。
 */
export function ErrorState({
  error,
  title = '加载失败',
  message,
  fallback,
  compact = false,
  retryLabel = '重试',
  retrying = false,
  onRetry,
  action,
  className = '',
}: {
  error?: unknown;
  title?: string;
  message?: ReactNode;
  fallback?: string;
  compact?: boolean;
  retryLabel?: string;
  retrying?: boolean;
  onRetry?: () => void;
  action?: ReactNode;
  className?: string;
}): ReactElement {
  const formattedError = error != null && error !== '' ? formatUserError(error, fallback) : null;
  const formattedMessage =
    typeof message === 'string' && message !== '' ? formatUserError(message, fallback) : null;
  const technicalDetails = formattedError?.technicalDetails ?? formattedMessage?.technicalDetails;
  const displayMessage: ReactNode =
    message !== undefined
      ? typeof message === 'string'
        ? (formattedMessage?.message ?? null)
        : message
      : (formattedError?.message ?? null);

  return (
    <div
      className={`weq-error-state${compact ? ' is-compact' : ''}${className ? ` ${className}` : ''}`}
      role="alert"
    >
      <span className="weq-error-state-icon" aria-hidden>
        <AlertCircle size={compact ? 18 : 20} />
      </span>
      <h4 className="weq-error-state-title">{title}</h4>
      {displayMessage ? <p className="weq-error-state-message">{displayMessage}</p> : null}
      {onRetry || action ? (
        <div className="weq-error-state-actions">
          {onRetry ? (
            <button
              type="button"
              className="weq-inline-alert-btn"
              disabled={retrying}
              onClick={onRetry}
            >
              <RefreshCw size={13} className={retrying ? 'weq-spin' : undefined} aria-hidden />
              <span>{retryLabel}</span>
            </button>
          ) : null}
          {action}
        </div>
      ) : null}
      {technicalDetails ? (
        <TechnicalDetailsDisclosure details={technicalDetails} className="weq-error-state-tech" />
      ) : null}
    </div>
  );
}
