/**
 * App-wide dialog primitives — replaces native `alert` / `confirm`.
 *
 *   - <Modal>          low-level portal + overlay + ESC handling + animation
 *   - useDialog()      imperative store: showError / confirm / promptPassword
 *   - <DialogHost/>    mounted once near the root; renders the active dialog
 *
 * Tone-aware: error / warning / info pick the accent colour. Confirm dialogs
 * resolve their Promise with the user's choice so call sites can `await`.
 */

import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactElement,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { RenderDocumentContext, useRenderDocument } from '../lib/renderDocument';
import { useTabActive } from './RetainedTabs.shared';
import { AlertTriangle, Info, Lock, ShieldAlert } from 'lucide-react';
import { OVERLAY_BASE_LAYER, OverlayLayerContext, useOverlayLayerScope } from '../lib/overlayStack';
import { OverlayAnchorContext, useOverlayAnchor } from '../lib/overlayAnchor.shared';
import { useSurfaceEscape } from '../lib/surfaceEscape';
import { WorkspacePage } from './WorkspacePages';
import { WindowSurface } from './WindowSurface';
import { useSurfaceOutside } from '../lib/surfaceOutside';
import { useMobileWebViewport } from '../hooks/useMobileWebViewport';
import { IS_WEB } from '../lib/target.shared';
import '../styles/dialog-layout.css';
import { ContactFieldHistoryBoundary } from '../lib/contactFieldHistoryContext';
import { type DialogTone, useDialog, type DialogRequest } from './Dialog.shared';
import { useClosingContent } from '../hooks/useClosingContent';
import { fadeRemovedSurface } from '../lib/surfaceExit';
import { surfaceMotionTiming } from '../lib/surfaceMotion';
import {
  surfaceHandoffBucketForPresentation,
  useDeferredSurfaceHandoff,
  useDeferredSurfaceRegistration,
} from '../lib/deferredSurfaceHandoff';

const TONE_ICON: Record<DialogTone, ReactElement> = {
  error: <ShieldAlert size={20} strokeWidth={1.85} aria-hidden />,
  warning: <AlertTriangle size={20} strokeWidth={1.85} aria-hidden />,
  info: <Info size={20} strokeWidth={1.85} aria-hidden />,
};

/** Low-level modal shell. Use directly for bespoke dialogs (e.g. QR login). */
export function Modal({
  onClose,
  children,
  labelledBy,
  width,
  height,
  minHeight,
  className,
  layerClassName,
  open = true,
  presentation = 'modal',
  title,
  anchor,
  anchorPlacement,
  fitAnchorHeight = false,
  centered = false,
  resizeEdges = false,
  dismissOnOutside = true,
  focusContainerOnOpen = false,
  portalTarget,
  mobileChrome = false,
  enterMotion = true,
  exitFade = true,
  deferredPlaceholder = false,
  parentScope,
  parentScopeChain,
}: {
  onClose?: () => void;
  children: ReactNode;
  labelledBy?: string;
  width?: number | string;
  height?: number | string;
  minHeight?: number | string;
  /** Extra class for the `.weq-modal` card itself (e.g. lock-screen theming). */
  className?: string;
  /** Extra class for the full-screen overlay layer. */
  layerClassName?: string;
  /** 关闭时保留子树，后台任务和工具内会话不因遮罩收起而销毁。 */
  open?: boolean;
  presentation?: 'modal' | 'panel' | 'popover' | 'page' | 'sidecar' | 'floating' | 'anchored';
  title?: string;
  anchor?: HTMLElement | null;
  anchorPlacement?: 'above' | 'below' | 'side';
  /** 入口旁空间不足时缩短面板，让内容滚动并留出入口。 */
  fitAnchorHeight?: boolean;
  /** 居中打开浮窗或弹出层，不沿用最近的触发点。 */
  centered?: boolean;
  /** 允许从浮窗的四条边和四个角拖动调整大小。 */
  resizeEdges?: boolean;
  /** 安全验证、编辑正文等流程可显式禁用点外关闭。 */
  dismissOnOutside?: boolean;
  focusContainerOnOpen?: boolean;
  portalTarget?: Element | null;
  mobileChrome?: boolean;
  /** 挂载时播入场动效；加载占位可关闭以避免被正文替换后二次弹入。 */
  enterMotion?: boolean;
  /** 条件卸载关闭时淡出画面；默认开启，加载占位或密码确认可关闭。 */
  exitFade?: boolean;
  /** 作为懒加载/异步占位外壳渲染：关闭出入场动效并登记承接，避免替换正文后二次弹入。 */
  deferredPlaceholder?: boolean;
  /** 根部宿主按触发时记录的所属层挂入父窗分支。 */
  parentScope?: symbol;
  /** 根部宿主传入完整祖先链，中间菜单关闭后自动接回仍在场的父窗。 */
  parentScopeChain?: readonly symbol[];
}): ReactElement | null {
  const document = useRenderDocument();
  const tabActive = useTabActive();
  const active = tabActive && open;
  const windowed = presentation === 'floating' || presentation === 'anchored';
  const handoffBucket = windowed ? null : surfaceHandoffBucketForPresentation(presentation);
  useDeferredSurfaceRegistration(document, handoffBucket, active && deferredPlaceholder);
  const handedOff = useDeferredSurfaceHandoff(document, handoffBucket, active, deferredPlaceholder);
  const effectiveEnterMotion = enterMotion && !deferredPlaceholder && !handedOff;
  const effectiveExitFade = exitFade && !deferredPlaceholder;
  const ref = useRef<HTMLDivElement>(null);
  const { layer, scope } = useOverlayLayerScope(active && !windowed, {
    parent: parentScope,
    parentChain: parentScopeChain,
    elementRef: ref,
  });
  const sensitiveLayer =
    Boolean(className?.includes('weq-password-modal')) ||
    Boolean(layerClassName?.includes('weq-lock-layer'));
  useLayoutEffect(() => {
    if (
      !effectiveExitFade ||
      sensitiveLayer ||
      !active ||
      windowed ||
      presentation === 'page' ||
      presentation === 'sidecar'
    )
      return;
    const element = ref.current;
    return () => {
      if (element && !element.querySelector('input[type="password"]')) fadeRemovedSurface(element);
    };
  }, [effectiveExitFade, sensitiveLayer, active, windowed, presentation]);
  useMobileWebViewport(
    ref,
    IS_WEB && active && !windowed && presentation !== 'page' && presentation !== 'sidecar',
  );
  const placement = useOverlayAnchor(
    ref,
    active && !windowed,
    presentation === 'popover' && !centered,
    anchor,
    anchorPlacement,
    fitAnchorHeight,
  );
  useSurfaceEscape(
    ref,
    onClose,
    active && !windowed && presentation !== 'page' && presentation !== 'sidecar',
    presentation === 'modal',
    100,
    scope,
    focusContainerOnOpen,
  );
  useSurfaceOutside(
    ref,
    onClose,
    active &&
      !windowed &&
      dismissOnOutside &&
      presentation !== 'page' &&
      presentation !== 'sidecar',
    { scrim: true, anchor: placement.anchor?.element },
  );

  if (typeof document === 'undefined') return null;
  if (windowed)
    return (
      <WindowSurface
        mode={presentation}
        open={open}
        anchor={anchor}
        centered={centered}
        resizeEdges={resizeEdges}
        width={width}
        labelledBy={labelledBy}
        title={title}
        className={className}
        onClose={onClose}
        dismissOnOutside={dismissOnOutside}
        enterMotion={enterMotion}
        exitFade={exitFade}
        deferredPlaceholder={deferredPlaceholder}
        parentScope={parentScope}
        parentScopeChain={parentScopeChain}
      >
        <ContactFieldHistoryBoundary>{children}</ContactFieldHistoryBoundary>
      </WindowSurface>
    );
  if (presentation === 'page' || presentation === 'sidecar')
    return active ? (
      <WorkspacePage
        title={title ?? '详情'}
        onClose={onClose}
        placement={presentation === 'sidecar' ? 'sidecar' : 'main'}
        mobileChrome={mobileChrome}
      >
        <div
          className={`weq-modal${className ? ` ${className}` : ''}`}
          aria-labelledby={labelledBy}
        >
          <ContactFieldHistoryBoundary>{children}</ContactFieldHistoryBoundary>
        </div>
      </WorkspacePage>
    ) : null;

  return createPortal(
    <div
      ref={ref}
      tabIndex={-1}
      className={`weq-dialog-layer${IS_WEB ? ' weq-web-dialog-layer' : ''}${layerClassName ? ` ${layerClassName}` : ''}${presentation !== 'modal' ? ' weq-nonmodal-layer' : ''}${presentation === 'panel' ? ' weq-centered-panel' : ''}${presentation === 'popover' ? ' is-popover' : ''}${placement.anchored ? ' is-anchored-popover' : ''}`}
      data-popover-placement={placement.anchored ? placement.placement : undefined}
      data-weq-surface-motion={
        tabActive
          ? effectiveEnterMotion
            ? presentation === 'popover'
              ? 'enter'
              : 'fade'
            : effectiveExitFade
              ? 'exit'
              : undefined
          : undefined
      }
      hidden={!active}
      inert={!active}
      aria-hidden={!active || undefined}
      style={{
        ...placement.position,
        ...(placement.anchored && placement.aboveAnchor
          ? ({
              '--weq-popover-bottom': `${placement.aboveAnchor.bottom}px`,
              '--weq-popover-above-max-height': `${placement.aboveAnchor.maxHeight}px`,
            } as CSSProperties)
          : undefined),
        zIndex: active ? layer : OVERLAY_BASE_LAYER,
        display: active ? undefined : 'none',
      }}
      onPointerDownCapture={placement.capture}
      onClickCapture={placement.capture}
      onMouseDown={(event) => event.stopPropagation()}
    >
      <div
        className={`weq-modal${effectiveEnterMotion ? ' weq-anim-pop' : ''}${className ? ` ${className}` : ''}`}
        role="dialog"
        aria-modal={presentation === 'modal' ? true : undefined}
        {...(labelledBy ? { 'aria-labelledby': labelledBy } : {})}
        style={{
          width,
          height,
          minHeight,
          display: height !== undefined || minHeight !== undefined ? 'flex' : undefined,
          flexDirection: height !== undefined || minHeight !== undefined ? 'column' : undefined,
          maxHeight:
            fitAnchorHeight && placement.position ? 'var(--weq-popover-max-height)' : undefined,
        }}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <OverlayLayerContext.Provider value={scope}>
          <OverlayAnchorContext.Provider value={placement.trigger}>
            <ContactFieldHistoryBoundary>{children}</ContactFieldHistoryBoundary>
          </OverlayAnchorContext.Provider>
        </OverlayLayerContext.Provider>
      </div>
    </div>,
    portalTarget ?? document.body,
  );
}

/** Mount once. Renders whatever the imperative store currently holds. */
export function DialogHost(): ReactElement | null {
  const request = useDialog((s) => s.current);
  const close = useDialog((s) => s.close);
  const seq = useDialog((s) => s.seq);
  const exiting = useClosingContent(
    request?.password ? null : request,
    seq,
    surfaceMotionTiming.exit,
  );

  useEffect(() => () => useDialog.getState().close(), []);
  useEffect(() => {
    const id = request?.id;
    const view = request?.ownerDocument?.defaultView;
    if (!view || id === undefined) return;
    const dismiss = () => close(id);
    if (view.closed) {
      dismiss();
      return;
    }
    view.addEventListener('beforeunload', dismiss);
    view.addEventListener('unload', dismiss);
    return () => {
      view.removeEventListener('beforeunload', dismiss);
      view.removeEventListener('unload', dismiss);
    };
  }, [request, close]);

  const current = request ?? exiting;
  if (!current) return null;

  const isPasswordPrompt = Boolean(current.password);

  const handleClose = current.dismissible
    ? () => {
        current.confirm?.resolve(false);
        current.password?.resolve(null);
        close(current.id);
      }
    : undefined;

  return (
    <RenderDocumentContext.Provider value={current.ownerDocument ?? null}>
      <Modal
        key={current.id}
        open={request !== null}
        parentScopeChain={current.parentScopeChain}
        presentation={
          current.confirm || current.password || !current.dismissible ? 'modal' : 'panel'
        }
        // 全局消息框始终相对窗口居中，不沿用任务窗或浮窗里的最后一次点击位置。
        centered
        onClose={handleClose}
        dismissOnOutside={!current.confirm && !current.password}
        labelledBy="weq-dialog-title"
        width={368}
        className={`weq-message-modal${isPasswordPrompt ? ' weq-password-modal' : ''}`}
      >
        <div
          className={`weq-dialog weq-dialog-${current.tone}${isPasswordPrompt ? ' weq-dialog-password' : ''}`}
        >
          <div className="weq-dialog-head">
            <span className="weq-dialog-icon">
              {isPasswordPrompt ? (
                <Lock size={20} strokeWidth={1.85} aria-hidden />
              ) : (
                TONE_ICON[current.tone]
              )}
            </span>
            <h3 id="weq-dialog-title" className="weq-dialog-title">
              {current.title}
            </h3>
          </div>
          {current.password ? (
            <PasswordDialogBody
              key={current.id}
              request={current}
              onResolve={(value) => {
                current.password?.resolve(value);
                close(current.id);
              }}
            />
          ) : (
            <>
              <div className="weq-dialog-body">{current.message}</div>
              <div className="weq-dialog-foot">
                {current.confirm ? (
                  <>
                    <button
                      className="weq-action-soft"
                      onClick={() => {
                        current.confirm?.resolve(false);
                        close(current.id);
                      }}
                    >
                      {current.confirm.cancelLabel}
                    </button>
                    <button
                      className="weq-action-primary"
                      data-weq-dialog-confirm
                      data-danger={current.confirm.danger}
                      onClick={() => {
                        current.confirm?.resolve(true);
                        close(current.id);
                      }}
                    >
                      {current.confirm.okLabel}
                    </button>
                  </>
                ) : (
                  handleClose && (
                    <button
                      data-weq-dialog-confirm
                      className="weq-action-soft"
                      onClick={handleClose}
                    >
                      我知道了
                    </button>
                  )
                )}
              </div>
            </>
          )}
        </div>
      </Modal>
    </RenderDocumentContext.Provider>
  );
}

/**
 * 密码输入体。按 `key={dialog.id}` 挂载，每个对话框都是全新 state——
 * 连续弹多个密码框（如内存扫描 + 抓包提权）时，不会把上一个框的旧值
 * 提交给 sudo（旧值会导致 sudo 收到错误密码：Sorry, try again）。
 */
function PasswordDialogBody({
  request,
  onResolve,
}: {
  request: DialogRequest;
  onResolve: (value: string | null) => void;
}): ReactElement {
  const [value, setValue] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const frame = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, []);

  const submit = (): void => {
    if (!value) return;
    onResolve(value);
  };

  return (
    <>
      <div className="weq-dialog-body weq-password-body">
        <div>{request.message}</div>
        <input
          ref={inputRef}
          className="weq-password-input"
          type="password"
          value={value}
          placeholder={request.password?.placeholder ?? '请输入密码'}
          autoComplete="current-password"
          onChange={(event) => setValue(event.target.value)}
        />
      </div>
      <div className="weq-dialog-foot">
        <button
          className="weq-action-soft"
          onClick={() => {
            onResolve(null);
          }}
        >
          {request.password?.cancelLabel ?? '取消'}
        </button>
        <button
          data-weq-dialog-confirm
          className="weq-action-primary"
          disabled={!value}
          onClick={submit}
        >
          {request.password?.okLabel ?? '确定'}
        </button>
      </div>
    </>
  );
}
export type { ConfirmDialogOptions, DialogTone, DangerLevel } from './Dialog.shared';
