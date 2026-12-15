import { NumericText } from './NumericText';
import { preciseTimeFormatter as eventTimeFormatter } from '@weq/time';
import { prefersReducedMotion, surfaceMotionTiming } from '../lib/surfaceMotion';
import { useEffect, useLayoutEffect, useRef, useState, type ReactElement } from 'react';
import { createPortal } from 'react-dom';
import { useNotificationPolicy } from '../lib/notificationPolicy';
import { useWorkspaceMenu } from '../state/workspaceMenu';
import { taskNotificationPresented } from '../lib/taskNotificationPresentation';
import { openNotificationSource } from '../lib/notificationNavigation.shared';
import type { NotificationSource } from '../lib/notificationNavigation';
import { version } from '../../../../package.json';
import { IS_WEB } from '../lib/target.shared';
import { notificationInlineText, privateToastCopy } from '../../../shared/notification_copy';
import { useAppLock } from '../state/lock';
import { normalizeToastDirection } from '@weq/service/toast-settings';
import { preferenceValue, useClientPreferences } from '../lib/clientPreferences';
import { useToastLayer } from '../lib/overlayStack';
import '../styles/toast-action.css';
import '../styles/toast-layout.css';
import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  ChevronDown,
  CircleAlert,
  CircleCheck,
  CircleX,
  Copy,
  ListTodo,
  Loader2,
  MessagesSquare,
  Play,
  RefreshCw,
  Settings2,
  X,
} from 'lucide-react';
import { type ToastTone, type ToastAction, type Toast, useToast, textOf } from './Toast.shared';

const TONE_CONFIG: Record<ToastTone, { icon: ReactElement }> = {
  info: { icon: <CircleAlert size={20} strokeWidth={2} aria-hidden /> },
  warning: { icon: <AlertTriangle size={20} strokeWidth={2} aria-hidden /> },
  error: { icon: <CircleX size={20} strokeWidth={2} aria-hidden /> },
  success: { icon: <CircleCheck size={20} strokeWidth={2} aria-hidden /> },
};

async function copyText(text: string, ownerDocument: Document = document): Promise<boolean> {
  const clipboard = ownerDocument.defaultView?.navigator.clipboard ?? navigator.clipboard;
  try {
    await clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = ownerDocument.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      ownerDocument.body.appendChild(ta);
      ta.select();
      const ok = ownerDocument.execCommand('copy');
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }
}

/** 先滑出视口，再收拢占位。 */
const LEAVE_MS = surfaceMotionTiming.toast + surfaceMotionTiming.enter;

const ACTION_ICONS = {
  reload: RefreshCw,
  open: ArrowUpRight,
  play: Play,
  task: ListTodo,
  conversation: MessagesSquare,
  settings: Settings2,
};

function sourceActionIcon(source?: NotificationSource | null): NonNullable<ToastAction['icon']> {
  if (source?.target.kind === 'task') return 'task';
  if (
    source?.target.kind === 'conversation' ||
    source?.target.kind === 'forwarded-conversations' ||
    source?.target.kind === 'generated-reply'
  )
    return 'conversation';
  if (source?.target.kind === 'app' && source.target.target.kind === 'setting') return 'settings';
  return 'open';
}

// 目标是结构化导航参数；本地闭包只能按函数身份比较，不能序列化后误合并。
function sameActionValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  const a = left as Record<string, unknown>;
  const b = right as Record<string, unknown>;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].every((key) => sameActionValue(a[key], b[key]));
}

function ToastRow({
  toast,
  hidePreview,
  ownerDocument,
}: {
  toast: Toast;
  hidePreview: boolean;
  ownerDocument: Document;
}): ReactElement {
  const enabled = useNotificationPolicy((state) => state.events[toast.event ?? 'success'].banner);
  const presented = useWorkspaceMenu((state) =>
    taskNotificationPresented(toast.event, toast.source, state.taskPanelScope, toast.taskId),
  );
  const visible = enabled && !presented;
  const dismiss = useToast((s) => s.dismiss);
  const remove = useToast((s) => s.remove);
  const update = useToast((s) => s.update);
  const leaving = useToast((s) => s.leaving.includes(toast.id));
  useEffect(() => {
    if (!visible && !toast.loading && toast.dismissible !== false && toast.durationKind !== 'long')
      remove(toast.id);
  }, [visible, toast.loading, toast.dismissible, toast.durationKind, toast.id, remove]);

  const [shown, setShown] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [paused, setPaused] = useState(false);
  const [timeLeft, setTimeLeft] = useState(toast.ttl);
  const [copied, setCopied] = useState(false);
  const timeLeftRef = useRef(toast.ttl);
  const copiedTimerRef = useRef<number | undefined>(undefined);

  const card = useRef<HTMLDivElement>(null);
  const previousRevision = useRef(toast.timerRevision);
  useEffect(() => {
    const repeated = previousRevision.current !== toast.timerRevision;
    previousRevision.current = toast.timerRevision;
    const node = card.current;
    if (!repeated || !node?.animate || leaving || prefersReducedMotion(node)) return;
    if (toast.tone !== 'error' && toast.tone !== 'warning') return;
    const bounce = node.animate(
      ['0', '-6px', '4px', '-2px', '1px', '0'].map((translate) => ({ translate })),
      { duration: 230, easing: 'ease-out' },
    );
    void bounce.finished.catch(() => {});
    return () => bounce.cancel();
  }, [toast.timerRevision, toast.tone, leaving]);

  // 进场动画：挂载后下一帧加上 show
  useEffect(() => {
    const raf = requestAnimationFrame(() => setShown(true));
    return () => cancelAnimationFrame(raf);
  }, []);

  // 退场动画结束后真正移除
  useEffect(() => {
    if (!leaving) return;
    const timer = setTimeout(
      () => remove(toast.id),
      prefersReducedMotion(card.current) ? 0 : LEAVE_MS,
    );
    return () => clearTimeout(timer);
  }, [leaving, toast.id, remove]);

  // 阶段更新即重新计时，即使前后恰好使用相同的时长。
  useEffect(() => {
    timeLeftRef.current = toast.ttl;
    setTimeLeft(toast.ttl);
  }, [toast.ttl, toast.timerRevision]);

  // 倒计时引擎：每 50ms 更新一次，暂停时跳过
  useEffect(() => {
    if (leaving || toast.ttl === 0) return;
    const id = window.setInterval(() => {
      if (paused) return;
      timeLeftRef.current = Math.max(0, timeLeftRef.current - 50);
      setTimeLeft(timeLeftRef.current);
      if (timeLeftRef.current <= 0) dismiss(toast.id);
    }, 50);
    return () => window.clearInterval(id);
  }, [paused, leaving, toast.id, toast.ttl, dismiss]);

  useEffect(() => () => window.clearTimeout(copiedTimerRef.current), []);

  const privateCopy = hidePreview ? privateToastCopy(toast.event) : undefined;
  const title = privateCopy?.title ?? toast.title;
  const summary = privateCopy?.body ?? toast.summary;
  const detail = privateCopy ? undefined : toast.detail;
  const summaryText = textOf(summary).trim();
  const detailText = textOf(detail).trim();
  const repeatsDetail =
    summaryText.length > 0 &&
    notificationInlineText(detailText, summaryText.length) === summaryText;
  const hasDetail = detailText.length > 0;
  const isFailure = toast.tone === 'error' || toast.tone === 'warning';
  const hasBody = hasDetail || isFailure;
  const copyLabel = copied ? '已复制' : isFailure ? '复制错误信息' : '复制信息';

  const handleCopy = async () => {
    const text = [...new Set([textOf(title).trim(), repeatsDetail ? '' : summaryText, detailText])]
      .filter(Boolean)
      .join('\n\n');
    const occurredAt = eventTimeFormatter.format(new Date(toast.occurredAt));
    const ok = await copyText(
      isFailure
        ? [
            'WeQ 错误信息',
            `发生时间：${occurredAt}（北京时间 UTC+08:00）`,
            `界面版本：${version}`,
            `运行端：${IS_WEB ? 'Web' : '桌面端'}`,
            `运行环境：${navigator.userAgent}`,
            '',
            text,
          ].join('\n')
        : text,
      ownerDocument,
    );
    if (ok) {
      setCopied(true);
      window.clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = window.setTimeout(() => setCopied(false), 1200);
    }
  };

  const config = TONE_CONFIG[toast.tone];
  const progress = toast.ttl > 0 ? Math.max(0, Math.min(100, (timeLeft / toast.ttl) * 100)) : 0;
  const secondsLeft = Math.ceil(timeLeft / 1000);
  const runAction = async (run: () => unknown, keepOpen = false) => {
    try {
      await run();
      // 不播放退场动画，避免切页改变横幅锚点时已处理的通知跟着跳动。
      if (!keepOpen && !toast.loading && toast.event !== 'progress' && toast.dismissible !== false)
        remove(toast.id);
    } catch (error) {
      update(toast.id, { detail: error instanceof Error ? error.message : String(error) });
      setExpanded(true);
    }
  };
  const sameSource = Boolean(
    toast.source &&
      toast.action?.source &&
      sameActionValue(toast.source.binding, toast.action.source.binding) &&
      sameActionValue(toast.source.target, toast.action.source.target),
  );
  const action = toast.source
    ? {
        label: toast.source.label,
        source: toast.source,
        run: () => runAction(() => openNotificationSource(toast.source!)),
        icon: sameSource
          ? (toast.action?.icon ?? sourceActionIcon(toast.source))
          : sourceActionIcon(toast.source),
      }
    : toast.action
      ? { ...toast.action, run: () => runAction(toast.action!.run, toast.action!.keepOpen) }
      : undefined;
  const extraAction = toast.source && !sameSource ? toast.action : undefined;
  const ActionIcon = ACTION_ICONS[action?.icon ?? sourceActionIcon(action?.source)];
  const ExtraActionIcon = ACTION_ICONS[extraAction?.icon ?? sourceActionIcon(extraAction?.source)];

  return (
    <div className={`weq-toast-slot${leaving ? ' is-leaving' : shown ? '' : ' is-entering'}`}>
      <div
        ref={card}
        hidden={!visible}
        data-toast-key={toast.key}
        className={`weq-toast weq-toast-${toast.tone}${shown ? ' show' : ''}${leaving ? ' fade-out' : ''}${expanded ? ' expanded' : ''}`}
        role="status"
        onMouseEnter={() => setPaused(true)}
        onMouseLeave={() => setPaused(false)}
        onClick={(event) => {
          if (
            !action ||
            event.button !== 0 ||
            (event.target as Element).closest('button, a, input, textarea, select')
          )
            return;
          const selection = event.currentTarget.ownerDocument.getSelection();
          if (
            selection &&
            !selection.isCollapsed &&
            (event.currentTarget.contains(selection.anchorNode) ||
              event.currentTarget.contains(selection.focusNode))
          )
            return;
          action.run();
        }}
        onFocus={() => setPaused(true)}
        onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setPaused(false);
        }}
      >
        {/* 第一行：标题栏 */}
        <div className="weq-toast-header">
          <div className="weq-toast-icon">
            {toast.loading ? (
              <Loader2 size={20} className="weq-spin" aria-label="加载中" />
            ) : (
              config.icon
            )}
          </div>
          <h3 className="weq-toast-title">{title}</h3>
          <div className="weq-toast-actions">
            {action ? (
              <button
                type="button"
                className="weq-toast-action weq-toast-open"
                aria-label={action.label}
                title={action.label}
                onClick={action.run}
              >
                {action.showLabel ? action.label : <ActionIcon size={16} aria-hidden />}
              </button>
            ) : null}
            {extraAction ? (
              <button
                type="button"
                className="weq-toast-action"
                title={extraAction.label}
                aria-label={extraAction.label}
                onClick={() => void runAction(extraAction.run, extraAction.keepOpen)}
              >
                <ExtraActionIcon size={16} aria-hidden />
              </button>
            ) : null}
            {hasBody ? (
              <button
                type="button"
                className="weq-toast-action"
                onClick={() => setExpanded((v) => !v)}
                aria-expanded={expanded}
                aria-label={expanded ? '折叠详情' : '展开详情'}
                title={expanded ? '折叠' : '展开'}
              >
                <ChevronDown
                  className="weq-toast-expand-icon"
                  size={16}
                  strokeWidth={2}
                  aria-hidden
                />
              </button>
            ) : null}
            {toast.dismissible !== false ? (
              <button
                type="button"
                className="weq-toast-action"
                onClick={() => dismiss(toast.id, 'manual')}
                aria-label="关闭"
                title="关闭"
              >
                <X size={16} strokeWidth={2} aria-hidden />
              </button>
            ) : null}
          </div>
        </div>

        {summaryText && !(expanded && repeatsDetail) ? (
          <div className="weq-toast-summary">{summary}</div>
        ) : null}

        {/* 中间：详细内容（默认折叠） */}
        {hasBody ? (
          <div className="weq-toast-body-wrapper">
            <div className="weq-toast-body">
              <div className="weq-toast-content">
                {hasDetail ? <div className="weq-toast-detail">{detail}</div> : null}
                <button
                  type="button"
                  className="weq-toast-copy"
                  onClick={handleCopy}
                  aria-label={copyLabel}
                >
                  {copied ? (
                    <Check size={13} strokeWidth={2.2} aria-hidden />
                  ) : (
                    <Copy size={13} strokeWidth={2} aria-hidden />
                  )}
                  {copyLabel}
                </button>
              </div>
            </div>
          </div>
        ) : null}

        {/* 第二行：倒计时信息区（悬停整张卡片即可暂停） */}
        {toast.ttl > 0 ? (
          <div className="weq-toast-footer">
            <span className="weq-toast-timer-text">
              {paused ? (
                '已暂停自动关闭'
              ) : (
                <NumericText>{`将在 ${secondsLeft} 秒后关闭`}</NumericText>
              )}
            </span>

            {/*<span className={`weq-toast-timer-action${paused ? ' paused' : ''}`}>*/}
            {/*  {paused ? '移开继续' : '悬停暂停'}*/}
            {/*</span>*/}
          </div>
        ) : null}

        {/* 底部倒计时进度条 */}
        {toast.ttl > 0 ? (
          <div className="weq-toast-progress-container">
            <div className="weq-toast-progress-bar" style={{ width: `${progress}%` }} aria-hidden />
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** 每个窗口挂载一次，提示从标题栏下方向下排列。 */
export function ToastHost({
  ownerDocument,
}: {
  ownerDocument?: Document;
} = {}): ReactElement | null {
  const hostDocument = ownerDocument ?? document;
  const allToasts = useToast((s) => s.toasts);
  const toasts = allToasts.filter((toast) =>
    hostDocument === document
      ? !toast.ownerDocument || toast.ownerDocument === document
      : toast.ownerDocument === hostDocument,
  );
  const layer = useToastLayer();
  const locked = useAppLock((s) => s.locked);
  const privacy = useClientPreferences(() => preferenceValue('privacyMode') === true);
  const direction = useClientPreferences(() =>
    normalizeToastDirection(preferenceValue('toastDirection')),
  );
  const bottomToTop = direction === 'bottom-to-top';
  const host = useRef<HTMLDivElement>(null);
  const stack = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const lastScrollTop = useRef(0);
  const hasToasts = toasts.length > 0;
  useEffect(() => {
    if (hostDocument === document) return;
    return () => useToast.getState().clearDocument(hostDocument);
  }, [hostDocument]);
  useLayoutEffect(() => {
    const scroll = host.current;
    const content = stack.current;
    if (!scroll || !content) {
      follow.current = true;
      lastScrollTop.current = 0;
      return;
    }
    // 列表高度变化时，已经在最新端的视口继续跟随最新横幅。
    const scrollToLatest = () => {
      if (!follow.current) return;
      scroll.scrollTop = bottomToTop ? 0 : scroll.scrollHeight;
      lastScrollTop.current = scroll.scrollTop;
    };
    scrollToLatest();
    const resize = new ResizeObserver(scrollToLatest);
    resize.observe(content);
    return () => resize.disconnect();
  }, [hasToasts, bottomToTop]);
  if (!hasToasts) return null;
  const content = (
    <div
      ref={host}
      data-toast-direction={direction}
      className={`weq-toast-host${IS_WEB ? ' is-web' : ''}${bottomToTop ? ' is-bottom-to-top' : ''}`}
      style={{ zIndex: layer }}
      aria-live="polite"
      onScrollCapture={(event) => {
        if (event.target !== event.currentTarget) {
          follow.current = false;
          return;
        }
        const element = event.currentTarget;
        // 程序跟随产生的 scroll 事件可能晚于下一帧尺寸变化。
        if (element.scrollTop === lastScrollTop.current) return;
        lastScrollTop.current = element.scrollTop;
        follow.current = bottomToTop
          ? element.scrollTop <= 8
          : element.scrollHeight - element.scrollTop - element.clientHeight <= 8;
      }}
    >
      <div className="weq-toast-stack" ref={stack}>
        {toasts.map((t) => (
          <ToastRow
            key={t.id}
            toast={t}
            hidePreview={locked || privacy}
            ownerDocument={hostDocument}
          />
        ))}
      </div>
    </div>
  );
  return hostDocument === document ? content : createPortal(content, hostDocument.body);
}
export type { ToastTone, ToastDurationKind, ToastPatch, ToastAction } from './Toast.shared';
