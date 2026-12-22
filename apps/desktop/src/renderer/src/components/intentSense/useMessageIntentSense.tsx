/**
 * 意图/情绪胶囊与悬停弹层共用同一套呈现。
 * 常驻行由消息气泡定位；悬停弹层通过 portal 显示，空间不足时向上避让。
 * 本 Hook 只消费会话级数据，不关心数据来源。
 */

import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Info, Loader2 } from 'lucide-react';
import { useRenderDocument } from '../../lib/renderDocument';
import { useOverlayLayer } from '../../lib/overlayStack';
import { intentPopoverPosition } from '../../lib/intentPopoverPosition';
import { shouldDismissHoverHint } from '../../lib/hoverHint';
import { useSurfaceEscapeDismissal } from '../../lib/surfaceEscape';
import { useTabActive } from '../RetainedTabs.shared';
import { useIntentSenseContext } from './context.shared';
import { MessageLayoutChange } from '../MessageExpansion';
import {
  IntentChips,
  IntentPillLoading,
  IntentPillPlaceholder,
  IntentPopoverSummary,
} from './IntentSensePills';

const HOVER_OPEN_MS = 260;
const HOVER_CLOSE_MS = 120;
const POPOVER_EST_WIDTH = 220;
const POPOVER_EST_HEIGHT = 112;

function isMineBubble(bubble: HTMLElement): boolean {
  return bubble.classList.contains('mine') || Boolean(bubble.closest('.message-line.mine'));
}

/**
 * 挂进 MessageBubble 的集成点。`bubbleRef` 是气泡本体 —— 悬停监听挂在它上面
 * （组件自身不渲染包裹层，避免动气泡 DOM 结构）。
 */
export function useMessageIntentSense({
  msgId,
  bubbleRef,
  analyzable,
  inlineChip = false,
  enabled = true,
}: {
  msgId: string;
  bubbleRef: React.RefObject<HTMLElement | null>;
  analyzable?: boolean;
  inlineChip?: boolean;
  enabled?: boolean;
}): { chipsNode: ReactNode; overlaysNode: ReactNode; showChips: boolean } {
  const ctx = useIntentSenseContext();
  const ownerDocument = useRenderDocument();
  const tabActive = useTabActive();
  const popoverRef = useRef<HTMLDivElement>(null);
  const tooltipId = useId();
  const [anchor, setAnchor] = useState<ReturnType<typeof intentPopoverPosition> | null>(null);
  const [interactive, setInteractive] = useState(false);
  const openTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // 消费 version：新结果到达时重读本条。
  const version = ctx?.version ?? 0;
  const active = Boolean(enabled && ctx?.active && tabActive);
  const hoverActive = active && ctx?.hoverDisplay !== false;
  const persistentDisplay = enabled && ctx?.persistentDisplay !== false;
  const getAnalysis = ctx?.getAnalysis;
  const isUnavailable = ctx?.isUnavailable;
  const requestAnalysis = ctx?.requestAnalysis;
  const manualPending = ctx?.isManualPending?.(msgId) === true;
  const manualSingle = manualPending && ctx?.manualSingleMessageId === msgId;
  const result = manualPending ? undefined : getAnalysis?.(msgId);
  const unavailable = !manualPending && (isUnavailable?.(msgId) ?? false);
  const pending = ctx?.isPending?.(msgId) ?? false;
  const failure = manualPending ? undefined : ctx?.getFailure?.(msgId);
  const displayState = result
    ? 'ready'
    : unavailable
      ? 'unavailable'
      : failure
        ? 'error'
        : pending
          ? 'pending'
          : ctx?.cacheState === 'loading'
            ? 'preparing'
            : 'idle';
  void version;

  useEffect(() => {
    const bubble = bubbleRef.current;
    if (!bubble || !hoverActive || !getAnalysis || !requestAnalysis) return;

    const shouldSuppress = (target: EventTarget | null): boolean => {
      if (bubble.classList.contains('context-active')) return true;
      if (bubble.closest('.message-line.selection-mode')) return true;
      const el = target instanceof Element ? target : null;
      if (el?.closest('.msg-reactions, .message-actions, .weq-msg-restore')) return true;
      return false;
    };

    const hasAnalyzableText = (): boolean => {
      if (getAnalysis(msgId)) return true;
      if (ctx?.automatic === false) return false;
      if (isUnavailable?.(msgId)) return false;
      if (analyzable !== undefined) return analyzable;
      const textEl = bubble.querySelector('.message-text, .qq-text-run');
      if (!textEl) return false;
      return (textEl.textContent ?? '').trim().length > 0 || textEl.querySelector('img') !== null;
    };

    const clearTimers = (): void => {
      if (openTimer.current) {
        clearTimeout(openTimer.current);
        openTimer.current = null;
      }
      if (closeTimer.current) {
        clearTimeout(closeTimer.current);
        closeTimer.current = null;
      }
    };

    const open = (e: PointerEvent): void => {
      if (shouldSuppress(e.target) || !hasAnalyzableText()) return;
      clearTimers();
      openTimer.current = setTimeout(() => {
        if (shouldSuppress(null) || !hasAnalyzableText()) return;
        const rect = bubble.getBoundingClientRect();
        const view = ownerDocument.defaultView;
        setInteractive(false);
        setAnchor(
          intentPopoverPosition(
            rect,
            { width: POPOVER_EST_WIDTH, height: POPOVER_EST_HEIGHT },
            { width: view?.innerWidth ?? 1024, height: view?.innerHeight ?? 768 },
            bubble.closest('.message-scroll')?.getBoundingClientRect(),
            isMineBubble(bubble),
          ),
        );
        if (!getAnalysis(msgId)) requestAnalysis(msgId);
      }, HOVER_OPEN_MS);
    };

    const close = (): void => {
      if (openTimer.current) {
        clearTimeout(openTimer.current);
        openTimer.current = null;
      }
      if (closeTimer.current) clearTimeout(closeTimer.current);
      closeTimer.current = setTimeout(() => setAnchor(null), HOVER_CLOSE_MS);
    };

    const closeImmediate = (): void => {
      clearTimers();
      setAnchor(null);
    };

    const onMove = (e: PointerEvent): void => {
      if (shouldSuppress(e.target)) {
        closeImmediate();
      }
    };

    bubble.addEventListener('pointerenter', open);
    bubble.addEventListener('pointerleave', close);
    bubble.addEventListener('pointermove', onMove);
    bubble.addEventListener('contextmenu', closeImmediate);
    return () => {
      bubble.removeEventListener('pointerenter', open);
      bubble.removeEventListener('pointerleave', close);
      bubble.removeEventListener('pointermove', onMove);
      bubble.removeEventListener('contextmenu', closeImmediate);
      clearTimers();
    };
  }, [
    bubbleRef,
    hoverActive,
    getAnalysis,
    isUnavailable,
    requestAnalysis,
    ctx?.getFailure,
    msgId,
    ownerDocument,
    analyzable,
    ctx?.automatic,
  ]);

  useEffect(() => {
    setAnchor(null);
  }, [msgId, ctx?.conv, ctx?.kind, hoverActive]);

  const showPopover = hoverActive && anchor !== null && (!!result || !unavailable);
  useSurfaceEscapeDismissal(
    popoverRef,
    () => {
      if (openTimer.current) clearTimeout(openTimer.current);
      if (closeTimer.current) clearTimeout(closeTimer.current);
      openTimer.current = closeTimer.current = null;
      setAnchor(null);
      setInteractive(false);
    },
    showPopover,
  );
  const layer = useOverlayLayer(showPopover);
  useLayoutEffect(() => {
    const popover = popoverRef.current;
    const bubble = bubbleRef.current;
    const view = ownerDocument.defaultView;
    if (!showPopover || !popover || !bubble || !view) return;
    const area = bubble.closest('.message-scroll');
    const place = (): void => {
      const measured = popover.getBoundingClientRect();
      const next = intentPopoverPosition(
        bubble.getBoundingClientRect(),
        {
          width: popover.offsetWidth || measured.width,
          height: popover.offsetHeight || measured.height,
        },
        { width: view.innerWidth, height: view.innerHeight },
        area?.getBoundingClientRect(),
        isMineBubble(bubble),
      );
      setAnchor((current) =>
        current &&
        current.top === next.top &&
        current.left === next.left &&
        current.maxWidth === next.maxWidth &&
        current.maxHeight === next.maxHeight
          ? current
          : next,
      );
    };
    place();
    const observer = new view.ResizeObserver(place);
    observer.observe(popover);
    observer.observe(bubble);
    if (area) observer.observe(area);
    return () => observer.disconnect();
  }, [showPopover, result, bubbleRef, ownerDocument]);

  // 列表滚动或窗口失焦时立即收起 fixed 浮层，防止浮层悬空残留。
  useEffect(() => {
    if (!anchor) return;
    const view = ownerDocument.defaultView;
    const dismiss = (): void => setAnchor(null);
    const keydown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' && shouldDismissHoverHint(event)) dismiss();
    };
    ownerDocument.addEventListener('scroll', dismiss, true);
    ownerDocument.addEventListener('pointerdown', dismiss, true);
    ownerDocument.addEventListener('keydown', keydown);
    view?.addEventListener('blur', dismiss);
    view?.addEventListener('resize', dismiss);
    view?.visualViewport?.addEventListener('resize', dismiss);
    return () => {
      ownerDocument.removeEventListener('scroll', dismiss, true);
      ownerDocument.removeEventListener('pointerdown', dismiss, true);
      ownerDocument.removeEventListener('keydown', keydown);
      view?.removeEventListener('blur', dismiss);
      view?.removeEventListener('resize', dismiss);
      view?.visualViewport?.removeEventListener('resize', dismiss);
    };
  }, [anchor, ownerDocument]);

  const showWaitingChips =
    analyzable !== false &&
    (manualPending ||
      (ctx?.loadingAnimation !== false && (ctx?.automatic !== false || pending || !!failure)));
  const showChips =
    active && (manualSingle || (persistentDisplay && (!!result || showWaitingChips)));
  const layout = (
    <MessageLayoutChange
      anchor={bubbleRef}
      details={[
        [
          '.weq-intent-chips',
          showChips,
          showChips && unavailable,
          showChips && Boolean(failure),
          showChips && result?.intent,
          showChips && result?.emotion,
        ],
      ]}
    />
  );
  if (!active) return { chipsNode: null, overlaysNode: enabled ? layout : null, showChips: false };

  const openDetails = (): void => {
    const bubble = bubbleRef.current;
    if (!bubble || !hoverActive) return;
    const view = ownerDocument.defaultView;
    setInteractive(true);
    setAnchor(
      intentPopoverPosition(
        bubble.getBoundingClientRect(),
        { width: POPOVER_EST_WIDTH, height: POPOVER_EST_HEIGHT },
        { width: view?.innerWidth ?? 1024, height: view?.innerHeight ?? 768 },
        bubble.closest('.message-scroll')?.getBoundingClientRect(),
        isMineBubble(bubble),
      ),
    );
    if (!result) requestAnalysis?.(msgId);
  };
  const chips = result ? (
    <IntentChips result={result} />
  ) : !unavailable && !failure ? (
    <>
      <IntentPillLoading />
      <IntentPillLoading emotion />
    </>
  ) : failure ? (
    <>
      <Info size={12} />
      <span>分析失败</span>
    </>
  ) : (
    <>
      <IntentPillPlaceholder />
      <IntentPillPlaceholder emotion />
    </>
  );

  const chipsNode = showChips ? (
    <span
      className={
        inlineChip
          ? 'weq-intent-chips'
          : 'weq-message-followup weq-message-chip-row weq-intent-chips'
      }
      data-intent-state={displayState}
      aria-busy={displayState === 'pending'}
    >
      {!unavailable && (hoverActive || failure) ? (
        <span
          role="group"
          tabIndex={hoverActive ? 0 : undefined}
          className="weq-intent-details"
          aria-label="消息意图与情绪"
          aria-describedby={showPopover ? tooltipId : undefined}
          onFocus={openDetails}
          onClick={pending && ctx?.cancelAnalysis ? openDetails : undefined}
          onBlur={(event) => {
            if (popoverRef.current?.contains(event.relatedTarget as Node | null)) return;
            setAnchor(null);
            setInteractive(false);
          }}
        >
          {chips}
        </span>
      ) : (
        chips
      )}
    </span>
  ) : null;

  const overlaysNode = (
    <>
      {layout}
      {!persistentDisplay &&
      hoverActive &&
      analyzable !== false &&
      !unavailable &&
      (ctx?.automatic !== false || result) ? (
        <span
          role="group"
          tabIndex={0}
          className="weq-intent-focus-trigger"
          aria-label="消息意图与情绪"
          aria-describedby={showPopover ? tooltipId : undefined}
          onFocus={openDetails}
          onBlur={(event) => {
            if (popoverRef.current?.contains(event.relatedTarget as Node | null)) return;
            setAnchor(null);
            setInteractive(false);
          }}
        >
          <Info size={14} />
        </span>
      ) : null}

      {/* 悬停弹层。 */}
      {showPopover && anchor
        ? createPortal(
            <div
              ref={popoverRef}
              data-weq-escape-surface
              id={tooltipId}
              className={`weq-intent-popover${interactive ? ' is-interactive' : ''}`}
              style={{
                top: anchor.top,
                left: anchor.left,
                maxWidth: Math.min(260, anchor.maxWidth),
                maxHeight: anchor.maxHeight,
                zIndex: layer,
              }}
              role={interactive ? 'dialog' : 'tooltip'}
            >
              {result ? (
                <>
                  {!persistentDisplay ? <IntentPopoverSummary result={result} /> : null}
                  <div className="weq-intent-popover-row is-metric">
                    <span>情绪强度</span>
                    <span className="weq-intent-popover-bar">
                      <span style={{ width: `${Math.round(result.intensity)}%` }} />
                    </span>
                    <span>
                      <span className="weq-number weq-number-inherit">
                        {Math.round(result.intensity)}
                      </span>
                    </span>
                  </div>
                  <div className="weq-intent-popover-row is-metric">
                    <span>情感倾向</span>
                    <span className="weq-intent-popover-bar is-sentiment">
                      <span
                        className={result.sentiment < 0 ? 'is-negative' : undefined}
                        style={{
                          left: `${50 + Math.min(result.sentiment, 0) / 2}%`,
                          width: `${Math.abs(result.sentiment) / 2}%`,
                        }}
                      />
                    </span>
                    <span>{result.sentiment > 0 ? `+${result.sentiment}` : result.sentiment}</span>
                  </div>
                  <div className="weq-intent-popover-row is-footer">
                    <span className="weq-intent-confidence">
                      置信度{' '}
                      <span className="weq-number weq-number-inherit">
                        {Math.round(result.confidence * 100)}
                      </span>
                      % · {result.engine === 'local' ? '本地模型' : 'API'}
                    </span>
                  </div>
                </>
              ) : (
                <div
                  className="weq-intent-popover-row"
                  role="status"
                  aria-live="polite"
                  aria-busy={pending}
                >
                  {failure ? <Info size={12} /> : <Loader2 size={12} className="weq-spin" />}
                  <span>{failure ? '分析失败' : '正在分析…'}</span>
                  {pending && interactive && ctx?.cancelAnalysis ? (
                    <button
                      type="button"
                      className="weq-intent-popover-cancel"
                      aria-label="取消分析"
                      onClick={() => {
                        ctx.cancelAnalysis?.(msgId);
                        setAnchor(null);
                        setInteractive(false);
                      }}
                    >
                      取消
                    </button>
                  ) : null}
                </div>
              )}
            </div>,
            ownerDocument.body,
          )
        : null}
    </>
  );

  return { chipsNode, overlaysNode, showChips };
}
