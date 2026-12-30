import { Component, type ErrorInfo, type ReactNode } from 'react';
import { Check, Copy, RefreshCw, TriangleAlert } from 'lucide-react';
import { IS_WEB } from '../lib/target.shared';
import { publishRemoteStartup } from '../lib/remoteStartup';
import { buildRendererCrashAgentPrompt } from '../lib/agentFeedbackPrompt';
import '../styles/renderer-recovery.css';

const FALLBACK_STARTUP_MESSAGE = 'WeQ 界面启动异常，请重新连接。';
const SAFE_RUNTIME_ERROR_NAMES = new Set([
  'TypeError',
  'ReferenceError',
  'SyntaxError',
  'RangeError',
  'URIError',
  'EvalError',
]);

const MAX_SUMMARY_LENGTH = 360;
const ERROR_NAME_PATTERN = /^[A-Za-z_$][\w$]{0,48}$/;

function sanitizeErrorMessage(message: string, maxLength: number): string {
  if (maxLength <= 0) return '';
  return message
    .replace(/\s+/g, ' ')
    .replace(/Bearer\s+\S+/gi, 'Bearer [已隐藏]')
    .replace(
      /\b(token|cookie|secret|password|authorization|session|key)\s*([:=])\s*[^\s,;'"&)]+/gi,
      '$1$2[已隐藏]',
    )
    .replace(/https?:\/\/[^\s?#)]+\?[^\s#)]*/gi, (match) => `${match.split('?')[0]}?[已隐藏]`)
    .replace(/\b\d{6,}\b/g, '[数字]')
    .trim()
    .slice(0, maxLength);
}

function firstComponentName(componentStack?: string | null): string {
  if (!componentStack) return '';
  const match = /\bat\s+([A-Za-z_$][\w$]*)/.exec(componentStack);
  return match?.[1] ?? '';
}

function firstStackLocation(stack?: string): string {
  if (!stack) return '';
  for (const line of stack.split('\n').slice(1)) {
    const match = /([^/\s\\?#()]+?\.(?:[cm]?jsx?|tsx?))(?:\?[^:\s)]*)?:(\d+:\d+)/i.exec(line);
    if (match) return `${match[1]}:${match[2]}`;
  }
  return '';
}

export function summarizeRendererError(error: unknown, componentStack?: string | null): string {
  const metadata: string[] = [];
  let name = '';
  let rawMessage = '';
  if (error instanceof Error) {
    name = ERROR_NAME_PATTERN.test(error.name) ? error.name : 'Error';
    // 仅透出标准 JS 运行时异常消息，避免业务 Error 携聊天正文或凭据。
    if (SAFE_RUNTIME_ERROR_NAMES.has(name) && error.message) rawMessage = error.message;
    const location = firstStackLocation(error.stack);
    if (location) metadata.push(`位置：${location}`);
  } else if (error != null) {
    name = typeof error;
  }
  const component = firstComponentName(componentStack);
  if (component) metadata.push(`组件：${component}`);
  if (!name) return metadata.join('；').slice(0, MAX_SUMMARY_LENGTH);
  if (!rawMessage) return [name, ...metadata].join('；').slice(0, MAX_SUMMARY_LENGTH);
  // 先给位置与组件留出预算，避免超长报错消息把定位信息截掉。
  const suffix = metadata.length ? `；${metadata.join('；')}` : '';
  const messageBudget = Math.min(180, MAX_SUMMARY_LENGTH - name.length - 2 - suffix.length);
  const cleaned = sanitizeErrorMessage(rawMessage, messageBudget);
  const head = cleaned ? `${name}: ${cleaned}` : name;
  return `${head}${suffix}`.slice(0, MAX_SUMMARY_LENGTH);
}

/** 放在业务 Provider 外，恢复界面不依赖已经抛错的状态或 IPC。 */
export class RendererErrorBoundary extends Component<
  { children: ReactNode; reload?: () => void },
  { failed: boolean; summary: string; copied: boolean }
> {
  private copyTimer: number | null = null;
  private mounted = false;

  override state = { failed: false, summary: '', copied: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override componentDidMount() {
    this.mounted = true;
  }

  override componentWillUnmount() {
    this.mounted = false;
    if (this.copyTimer !== null) {
      window.clearTimeout(this.copyTimer);
      this.copyTimer = null;
    }
  }

  override componentDidCatch(error: unknown, info: ErrorInfo) {
    const summary = summarizeRendererError(error, info.componentStack);
    if (summary && this.state.summary !== summary) this.setState({ summary });
    if (IS_WEB && window.weqRemoteStartup?.state === 'loading' && !window.weqRemoteStartupRetrying)
      publishRemoteStartup({
        state: 'error',
        message: summary ? `WeQ 界面启动异常（${summary}）` : FALLBACK_STARTUP_MESSAGE,
      });
  }

  private copyDiagnostics = async (): Promise<void> => {
    const text = buildRendererCrashAgentPrompt(this.state.summary);
    try {
      await navigator.clipboard?.writeText(text);
      if (!this.mounted) return;
      this.setState({ copied: true });
      if (this.copyTimer !== null) window.clearTimeout(this.copyTimer);
      this.copyTimer = window.setTimeout(() => {
        if (this.mounted) this.setState({ copied: false });
        this.copyTimer = null;
      }, 1500);
    } catch {
      // 崩溃兜底页不依赖 Toast 或弹窗，剪贴板不可用时保持静默。
    }
  };

  override render() {
    if (!this.state.failed) return this.props.children;
    return (
      <main className="weq-renderer-recovery">
        <section role="alert">
          <TriangleAlert size={28} aria-hidden />
          <h1>界面遇到异常</h1>
          {this.state.summary ? <p>诊断摘要：{this.state.summary}</p> : null}
          <p>后台操作可能仍在运行，请先核对结果，避免重复提交。</p>
          <p>重新加载会丢失未保存的界面内容，不会自动重发操作。</p>
          <div className="weq-renderer-recovery-actions">
            <button
              type="button"
              onClick={() => (this.props.reload ?? (() => window.location.reload()))()}
            >
              <RefreshCw size={16} aria-hidden />
              重新加载界面
            </button>
            <button
              type="button"
              className="weq-renderer-recovery-secondary"
              onClick={() => void this.copyDiagnostics()}
            >
              {this.state.copied ? <Check size={16} aria-hidden /> : <Copy size={16} aria-hidden />}
              {this.state.copied ? '已复制诊断信息' : '复制诊断信息'}
            </button>
          </div>
        </section>
      </main>
    );
  }
}
