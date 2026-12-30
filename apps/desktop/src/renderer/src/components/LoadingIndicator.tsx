import { LoaderCircle } from 'lucide-react';
import type { CSSProperties, ReactNode } from 'react';
import '../styles/loading-indicator.css';

const SPINNER_SIZES = {
  sm: 14,
  md: 16,
  lg: 28,
} as const;

export type SpinnerSize = number | keyof typeof SPINNER_SIZES;

export function LoadingSpinner({
  size = 'md',
  strokeWidth = 1.85,
  className,
  ariaLabel,
}: {
  size?: SpinnerSize;
  strokeWidth?: number;
  className?: string;
  ariaLabel?: string;
} = {}) {
  const px = typeof size === 'number' ? size : SPINNER_SIZES[size];
  const style =
    px === SPINNER_SIZES.md ? undefined : ({ '--weq-spinner-size': `${px}px` } as CSSProperties);
  return (
    <span
      className={
        className ? `weq-loading-indicator-spinner ${className}` : 'weq-loading-indicator-spinner'
      }
      style={style}
      role={ariaLabel ? 'img' : undefined}
      aria-label={ariaLabel}
      aria-hidden={ariaLabel ? undefined : true}
    >
      <LoaderCircle size={px} strokeWidth={strokeWidth} aria-hidden />
    </span>
  );
}

export function LoadingIndicator({ children = '加载中…' }: { children?: ReactNode }) {
  return (
    <span className="weq-loading-indicator">
      <LoadingSpinner />
      <span>{children}</span>
    </span>
  );
}

export function PanelLoading({
  startup = false,
  children = '正在加载…',
}: {
  startup?: boolean;
  children?: ReactNode;
}) {
  return (
    <div
      className="weq-panel-loading"
      role="status"
      data-weq-startup-pending={startup || undefined}
    >
      <LoadingIndicator>{children}</LoadingIndicator>
    </div>
  );
}
