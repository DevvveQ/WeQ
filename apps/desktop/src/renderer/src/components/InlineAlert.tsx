import { useState, type ReactElement, type ReactNode } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Check,
  ChevronDown,
  Copy,
  Info,
  RefreshCw,
} from 'lucide-react';
import { formatUserError, type UserErrorTechnicalDetails } from '../lib/formatUserError';
import '../styles/inline-alert.css';

export type InlineAlertTone = 'error' | 'warning' | 'info';

export function copyTechnicalText(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    return navigator.clipboard.writeText(text).then(
      () => true,
      () => false,
    );
  }
  return Promise.resolve(false);
}

export function TechnicalDetailsDisclosure({
  details,
  className = '',
}: {
  details: UserErrorTechnicalDetails;
  className?: string;
}): ReactElement {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const payload = [details.summary, details.raw].filter(Boolean).join('\n\n');

  return (
    <div className={`weq-inline-alert-tech ${className}`.trim()}>
      <div className="weq-inline-alert-tech-bar">
        <button
          type="button"
          className="weq-inline-alert-tech-toggle"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
        >
          <span>查看技术详情</span>
          <ChevronDown size={12} className={open ? 'is-open' : undefined} aria-hidden />
        </button>
        {open ? (
          <button
            type="button"
            className="weq-inline-alert-tech-copy"
            onClick={() => {
              void copyTechnicalText(payload).then((ok) => {
                if (!ok) return;
                setCopied(true);
                setTimeout(() => setCopied(false), 1800);
              });
            }}
          >
            {copied ? <Check size={11} aria-hidden /> : <Copy size={11} aria-hidden />}
            <span>{copied ? '已复制' : '复制'}</span>
          </button>
        ) : null}
      </div>
      {open ? <pre className="weq-inline-alert-tech-pre">{payload}</pre> : null}
    </div>
  );
}

/**
 * 统一内联告警条：
 * - 传入 `error` 或原始字符串 `message` 时自动经过 `formatUserError` 清洗；
 * - 常规业务错误仅显示简明文案；参数校验或系统异常额外附带可折叠技术详情与复制按钮。
 */
export function InlineAlert({
  error,
  title,
  message,
  fallback,
  tone = 'error',
  compact = false,
  retryLabel = '重试',
  retrying = false,
  onRetry,
  action,
  className = '',
}: {
  error?: unknown;
  title?: ReactNode;
  message?: ReactNode;
  fallback?: string;
  tone?: InlineAlertTone;
  compact?: boolean;
  retryLabel?: string;
  retrying?: boolean;
  onRetry?: () => void;
  action?: ReactNode;
  className?: string;
}): ReactElement | null {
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

  if (!displayMessage && !title) return null;

  const Icon = tone === 'warning' ? AlertTriangle : tone === 'info' ? Info : AlertCircle;

  return (
    <div
      className={`weq-inline-alert is-${tone}${compact ? ' is-compact' : ''}${className ? ` ${className}` : ''}`}
      role="alert"
    >
      <div className="weq-inline-alert-main">
        <Icon size={compact ? 14 : 15} className="weq-inline-alert-icon" aria-hidden />
        <div className="weq-inline-alert-content">
          {title ? <div className="weq-inline-alert-title">{title}</div> : null}
          {displayMessage ? <div className="weq-inline-alert-message">{displayMessage}</div> : null}
        </div>
        {onRetry || action ? (
          <div className="weq-inline-alert-actions">
            {action}
            {onRetry ? (
              <button
                type="button"
                className="weq-inline-alert-btn"
                disabled={retrying}
                onClick={onRetry}
              >
                <RefreshCw size={12} className={retrying ? 'weq-spin' : undefined} aria-hidden />
                <span>{retryLabel}</span>
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
      {technicalDetails ? <TechnicalDetailsDisclosure details={technicalDetails} /> : null}
    </div>
  );
}
