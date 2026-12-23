import { Loader2, RefreshCw } from 'lucide-react';
import { useRef, type ReactNode, type RefObject } from 'react';
import { useAutoPageTrigger } from '../hooks/useAutoPageTrigger';
import '../styles/auto-page.css';

export function AutoPageSentinel({
  hasMore,
  loading,
  error,
  onLoad,
  onRetry,
  resetKey,
  active = true,
  direction = 'down',
  loadingText = '正在加载…',
  retryLabel = '重试',
  as = 'div',
  className,
  root,
  rootSelector,
  rootMargin,
  children,
}: {
  hasMore: boolean;
  loading: boolean;
  error?: boolean;
  onLoad: () => void;
  onRetry?: () => void;
  resetKey: string | number;
  active?: boolean;
  direction?: 'down' | 'up';
  loadingText?: ReactNode;
  retryLabel?: string;
  as?: 'div' | 'li';
  className?: string;
  root?: RefObject<HTMLElement | null>;
  rootSelector?: string;
  rootMargin?: string;
  children?: ReactNode;
}) {
  const divRef = useRef<HTMLDivElement>(null);
  const liRef = useRef<HTMLLIElement>(null);
  const sentinelRef = as === 'li' ? liRef : divRef;
  useAutoPageTrigger(sentinelRef, {
    enabled: active && hasMore && !loading && !error,
    onLoad,
    resetKey,
    direction,
    root,
    rootSelector,
    rootMargin,
  });

  if (!hasMore && !loading && !error) return null;
  if (error && !onRetry) return null;

  const content = error ? (
    <button
      type="button"
      className="weq-set-btn weq-set-btn-soft weq-auto-page-retry"
      onClick={onRetry}
    >
      <RefreshCw size={14} aria-hidden />
      {retryLabel}
    </button>
  ) : loading ? (
    <span className="weq-auto-page-status" role="status">
      <Loader2 size={14} className="weq-spin" aria-hidden />
      {loadingText}
    </span>
  ) : (
    (children ?? null)
  );

  const classes = className ? `weq-auto-page ${className}` : 'weq-auto-page';
  const hidden = !loading && !error && !children ? true : undefined;
  if (as === 'li') {
    return (
      <li ref={liRef} className={classes} aria-hidden={hidden}>
        {content}
      </li>
    );
  }
  return (
    <div ref={divRef} className={classes} aria-hidden={hidden}>
      {content}
    </div>
  );
}
