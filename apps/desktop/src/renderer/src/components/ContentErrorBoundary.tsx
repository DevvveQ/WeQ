import { Component, type ErrorInfo, type ReactNode } from 'react';

export interface ContentErrorDetail {
  error: unknown;
  componentStack?: string | null;
}

type Props = {
  children?: ReactNode;
  fallback: ReactNode | ((retry: () => void, detail: ContentErrorDetail) => ReactNode);
  resetKey?: string;
  onError?: (error: unknown, info: ErrorInfo) => void;
};

type State = {
  failed: boolean;
  resetKey?: string;
  error?: unknown;
  componentStack?: string | null;
};

export class ContentErrorBoundary extends Component<Props, State> {
  override state: State = { failed: false, resetKey: this.props.resetKey };

  static getDerivedStateFromProps({ resetKey }: Props, state: State): State | null {
    return resetKey === state.resetKey
      ? null
      : { failed: false, resetKey, error: undefined, componentStack: undefined };
  }

  static getDerivedStateFromError(
    error: unknown,
  ): Pick<State, 'failed' | 'error' | 'componentStack'> {
    return { failed: true, error, componentStack: undefined };
  }

  override componentDidCatch(error: unknown, info: ErrorInfo) {
    if (this.state.error !== error || this.state.componentStack !== info.componentStack) {
      this.setState({ error, componentStack: info.componentStack });
    }
    this.props.onError?.(error, info);
  }

  private retry = () =>
    this.setState({ failed: false, error: undefined, componentStack: undefined });

  override render(): ReactNode {
    const { children, fallback } = this.props;
    if (!this.state.failed) return children;
    return typeof fallback === 'function'
      ? fallback(this.retry, {
          error: this.state.error,
          componentStack: this.state.componentStack,
        })
      : fallback;
  }
}
