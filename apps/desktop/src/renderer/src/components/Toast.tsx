import { NumericText } from './NumericText';
import { preciseTimeFormatter as eventTimeFormatter } from '@weq/time';
import { prefersReducedMotion, surfaceMotionTiming } from '../lib/surfaceMotion';
import {
  Component,
  useEffect,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { useNotificationPolicy } from '../lib/notificationPolicy';
import { useWorkspaceMenu } from '../state/workspaceMenu';
import { taskNotificationPresented } from '../lib/taskNotificationPresentation';
import { allowsLayoutMotion, RowLayoutMotion } from '../lib/layoutMotion';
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
  Play,
  RefreshCw,
  Settings,
  X,
} from 'lucide-react';
import { FEATURE_ICONS } from '../lib/featureIcons.shared';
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
  conversation: FEATURE_ICONS.messages,
  settings: Settings,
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

function ToastCountdown({
  toastId,
  ttl,
  timerRevision,
  paused,
  leaving,
  ownerDocument,
  dismiss,
}: {
  toastId: number;
  ttl: number;
  timerRevision: number;
  paused: boolean;
  leaving: boolean;
  ownerDocument: Document;
  dismiss: (id: number) => void;
}): ReactElement {
  const [secondsLeft, setSecondsLeft] = useState(() => Math.ceil(ttl / 1000));
  const phaseRef = useRef(`${ttl}:${timerRevision}`);
  const remainingRef = useRef(ttl);
  const startedAtRef = useRef<number | null>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const animRef = useRef<Animation | null>(null);

  useEffect(() => {
    const view = ownerDocument.defaultView ?? window;
    const readNow = () => performance.now();
    const stopAnimation = () => {
      animRef.current?.cancel();
      animRef.current = null;
    };
    const syncBarTransform = (remaining: number) => {
      const bar = barRef.current;
      if (!bar) return;
      const ratio = ttl > 0 ? Math.max(0, Math.min(1, remaining / ttl)) : 0;
      bar.style.transform = `scaleX(${ratio})`;
    };

    const phase = `${ttl}:${timerRevision}`;
    if (phaseRef.current !== phase) {
      phaseRef.current = phase;
      remainingRef.current = ttl;
      startedAtRef.current = null;
      stopAnimation();
      setSecondsLeft(Math.ceil(ttl / 1000));
    }

    if (leaving) {
      animRef.current?.pause();
      syncBarTransform(remainingRef.current);
      return;
    }

    if (paused) {
      animRef.current?.pause();
      syncBarTransform(remainingRef.current);
      setSecondsLeft(Math.ceil(remainingRef.current / 1000));
      return;
    }

    const remaining = remainingRef.current;
    if (remaining <= 0) {
      stopAnimation();
      setSecondsLeft(0);
      dismiss(toastId);
      return;
    }

    const elapsed = Math.max(0, ttl - remaining);
    setSecondsLeft(Math.ceil(remaining / 1000));
    const bar = barRef.current;
    if (bar) {
      syncBarTransform(remaining);
      if (typeof bar.animate === 'function' && !prefersReducedMotion(bar)) {
        if (!animRef.current) {
          const anim = bar.animate([{ transform: 'scaleX(1)' }, { transform: 'scaleX(0)' }], {
            duration: ttl,
            easing: 'linear',
            fill: 'forwards',
          });
          void anim.finished?.catch(() => {});
          animRef.current = anim;
        }
        animRef.current.currentTime = elapsed;
        animRef.current.play();
      } else {
        stopAnimation();
      }
    }

    startedAtRef.current = readNow();
    const dismissTimer = view.setTimeout(() => {
      remainingRef.current = 0;
      startedAtRef.current = null;
      setSecondsLeft(0);
      dismiss(toastId);
    }, remaining);

    let secondTimer: number | undefined;
    const scheduleSecondTick = (left: number) => {
      if (left <= 0) return;
      const delay = left % 1000 || 1000;
      secondTimer = view.setTimeout(() => {
        const nextLeft =
          startedAtRef.current === null
            ? 0
            : Math.max(0, remaining - Math.max(0, readNow() - startedAtRef.current));
        setSecondsLeft(Math.ceil(nextLeft / 1000));
        if (typeof barRef.current?.animate !== 'function' || prefersReducedMotion(barRef.current))
          syncBarTransform(nextLeft);
        scheduleSecondTick(nextLeft);
      }, delay);
    };
    scheduleSecondTick(remaining);

    return () => {
      view.clearTimeout(dismissTimer);
      if (secondTimer !== undefined) view.clearTimeout(secondTimer);
      if (startedAtRef.current !== null) {
        remainingRef.current = Math.max(
          0,
          remainingRef.current - Math.max(0, readNow() - startedAtRef.current),
        );
        startedAtRef.current = null;
      }
      if (animRef.current) animRef.current.pause();
    };
  }, [toastId, ttl, timerRevision, paused, leaving, ownerDocument, dismiss]);

  useEffect(
    () => () => {
      animRef.current?.cancel();
      animRef.current = null;
    },
    [],
  );

  return (
    <>
      <div className="weq-toast-footer">
        <span className="weq-toast-timer-text">
          {paused ? '已暂停自动关闭' : <NumericText>{`将在 ${secondsLeft} 秒后关闭`}</NumericText>}
        </span>
      </div>
      <div className="weq-toast-progress-container">
        <div
          ref={barRef}
          className="weq-toast-progress-bar"
          style={{ opacity: paused ? 0.45 : undefined }}
          aria-hidden
        />
      </div>
    </>
  );
}

function ToastRow({
  toast,
  hidePreview,
  visible,
  ownerDocument,
}: {
  toast: Toast;
  hidePreview: boolean;
  visible: boolean;
  ownerDocument: Document;
}): ReactElement {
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
  const [hoverPaused, setHoverPaused] = useState(false);
  const [focusPaused, setFocusPaused] = useState(false);
  const [copied, setCopied] = useState(false);
  const copiedTimerRef = useRef<number | undefined>(undefined);
  const paused = hoverPaused || focusPaused;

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
    const view = ownerDocument.defaultView ?? window;
    const raf = view.requestAnimationFrame(() => setShown(true));
    return () => view.cancelAnimationFrame(raf);
  }, [ownerDocument]);

  // 退场动画结束后真正移除
  useEffect(() => {
    if (!leaving) return;
    const view = ownerDocument.defaultView ?? window;
    const timer = view.setTimeout(
      () => remove(toast.id),
      prefersReducedMotion(card.current) ? 0 : LEAVE_MS,
    );
    return () => view.clearTimeout(timer);
  }, [leaving, toast.id, remove, ownerDocument]);

  useEffect(() => {
    const view = ownerDocument.defaultView ?? window;
    return () => view.clearTimeout(copiedTimerRef.current);
  }, [ownerDocument]);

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
      const view = ownerDocument.defaultView ?? window;
      setCopied(true);
      view.clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = view.setTimeout(() => setCopied(false), 1200);
    }
  };

  const config = TONE_CONFIG[toast.tone];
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
    <div
      className={`weq-toast-slot${leaving ? ' is-leaving' : shown ? '' : ' is-entering'}`}
      data-toast-id={toast.id}
      data-toast-slot-key={toast.key}
    >
      <div
        ref={card}
        hidden={!visible}
        data-toast-key={toast.key}
        className={`weq-toast weq-toast-${toast.tone}${shown ? ' show' : ''}${leaving ? ' fade-out' : ''}${expanded ? ' expanded' : ''}`}
        role="status"
        onMouseEnter={() => setHoverPaused(true)}
        onMouseLeave={() => setHoverPaused(false)}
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
        onFocus={() => setFocusPaused(true)}
        onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocusPaused(false);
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

        {/* 倒计时信息区与底部进度条（悬停或聚焦整张卡片即可暂停） */}
        {toast.ttl > 0 ? (
          <ToastCountdown
            toastId={toast.id}
            ttl={toast.ttl}
            timerRevision={toast.timerRevision}
            paused={paused}
            leaving={leaving}
            ownerDocument={ownerDocument}
            dismiss={dismiss}
          />
        ) : null}
      </div>
    </div>
  );
}

type ToastStackMotionProps = {
  stackRef: RefObject<HTMLDivElement | null>;
  syncScroll: () => void;
  children: ReactNode;
};

/**
 * 兜底立即移除或原地更新后的剩余横幅：先记下旧位置，DOM 更新后把位移补成 FLIP 动画。
 * 正常退场仍走槽位的网格收拢；走这条路径的横幅已立即从布局中消失。
 */
class ToastStackMotion extends Component<ToastStackMotionProps> {
  private node: HTMLDivElement | null = null;
  private readonly motion = new RowLayoutMotion();

  override getSnapshotBeforeUpdate() {
    const node = this.node;
    if (!node || !allowsLayoutMotion(node)) return null;
    const tops = new Map<string, number>();
    for (const slot of node.querySelectorAll<HTMLElement>('.weq-toast-slot[data-toast-id]')) {
      const rect = slot.getBoundingClientRect();
      if (rect.height > 0) tops.set(slot.dataset.toastId!, rect.top);
    }
    return tops;
  }

  override componentDidUpdate(
    _previous: ToastStackMotionProps,
    _state: unknown,
    snapshot: Map<string, number> | null,
  ) {
    this.props.syncScroll();
    const node = this.node;
    if (!node || !snapshot) return;
    const moved: Array<{ element: HTMLElement; offset: number }> = [];
    for (const slot of node.querySelectorAll<HTMLElement>('.weq-toast-slot[data-toast-id]')) {
      const previousTop = snapshot.get(slot.dataset.toastId!);
      if (previousTop === undefined) continue;
      const rect = slot.getBoundingClientRect();
      if (rect.height === 0) continue;
      const offset = previousTop - rect.top;
      if (Math.abs(offset) >= 1) moved.push({ element: slot, offset });
    }
    if (!moved.length) return;
    this.motion.stop();
    for (const { element, offset } of moved)
      this.motion.shift(element, offset, Number.POSITIVE_INFINITY);
  }

  override componentWillUnmount() {
    this.motion.stop();
  }

  override render() {
    return (
      <div
        className="weq-toast-stack"
        ref={(node) => {
          this.node = node;
          this.props.stackRef.current = node;
        }}
      >
        {this.props.children}
      </div>
    );
  }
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
  const notificationEvents = useNotificationPolicy((s) => s.events);
  const taskPanelScope = useWorkspaceMenu((s) => s.taskPanelScope);
  const taskScope = useWorkspaceMenu((s) => s.taskScope);
  const direction = useClientPreferences(() =>
    normalizeToastDirection(preferenceValue('toastDirection')),
  );
  const bottomToTop = direction === 'bottom-to-top';
  const host = useRef<HTMLDivElement>(null);
  const stack = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const lastScrollTop = useRef(0);
  const hasToasts = toasts.length > 0;
  // 最新一条贴着所在角落：右上角最新在上，右下角最新在下。
  const orderedToasts = bottomToTop ? toasts : [...toasts].reverse();
  const scrollToLatest = useCallback(() => {
    const scroll = host.current;
    const content = stack.current;
    if (!scroll || !content) return;
    if (!follow.current) return;
    scroll.scrollTop = bottomToTop ? scroll.scrollHeight : 0;
    lastScrollTop.current = scroll.scrollTop;
  }, [bottomToTop]);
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
    scrollToLatest();
    const resize = new ResizeObserver(scrollToLatest);
    resize.observe(content);
    return () => resize.disconnect();
  }, [hasToasts, bottomToTop, scrollToLatest]);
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
          ? element.scrollHeight - element.scrollTop - element.clientHeight <= 8
          : element.scrollTop <= 8;
      }}
    >
      <ToastStackMotion stackRef={stack} syncScroll={scrollToLatest}>
        {orderedToasts.map((t) => {
          const visible =
            notificationEvents[t.event ?? 'success'].banner &&
            !(
              taskPanelScope &&
              (t.source?.binding || taskScope === taskPanelScope) &&
              taskNotificationPresented(t.event, t.source, taskPanelScope, t.taskId)
            );
          return (
            <ToastRow
              key={t.id}
              toast={t}
              hidePreview={locked || privacy}
              visible={visible}
              ownerDocument={hostDocument}
            />
          );
        })}
      </ToastStackMotion>
    </div>
  );
  return hostDocument === document ? content : createPortal(content, hostDocument.body);
}
export type { ToastTone, ToastDurationKind, ToastPatch, ToastAction } from './Toast.shared';
