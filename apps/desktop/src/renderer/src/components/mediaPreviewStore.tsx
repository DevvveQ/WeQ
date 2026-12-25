import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Copy, Minimize2, Minus, RefreshCw, Square, X } from 'lucide-react';
import { IMAGE_PREVIEW_WINDOW } from '../../../shared/image_preview_window';
import { useToolWindow } from '../hooks/useCompositionWindow';
import { RenderDocumentContext } from '../lib/renderDocument';
import { MediaPreviewShell } from './MediaPreviewShell';
import { LoadingIndicator } from './LoadingIndicator';
import { ToastHost } from './Toast';
import '../styles/window-controls.css';
import {
  canDetachMediaPreview,
  listenPreviewWindowHeader,
  initialPreviewWindowHeader,
  usePreviews,
  type PreviewComponent,
  type PreviewSession,
  type PreviewWindowHeaderState,
  loadedPreview,
  loadPreview,
  closeMediaPreview,
} from './mediaPreviewStore.shared';

export function MediaPreviewHost() {
  const sessions = usePreviews((state) => state.sessions);
  const main = sessions.get(document);
  const imageWindow = useImageWindow(main);
  const [windowHeader, setWindowHeader] = useState<PreviewWindowHeaderState>(() =>
    initialPreviewWindowHeader(main),
  );
  const headerSession = useRef(main?.id);
  const updateWindowHeader = useCallback((next: PreviewWindowHeaderState) => {
    setWindowHeader((current) =>
      current.title === next.title && current.count === next.count ? current : next,
    );
  }, []);
  useLayoutEffect(() => {
    if (!imageWindow || imageWindow === document) return;
    return listenPreviewWindowHeader(imageWindow, updateWindowHeader);
  }, [imageWindow, updateWindowHeader]);
  useLayoutEffect(() => {
    if (headerSession.current === main?.id) return;
    headerSession.current = main?.id;
    setWindowHeader(initialPreviewWindowHeader(main));
  }, [main]);
  const [Preview, setPreview] = useState<PreviewComponent | undefined>(() => loadedPreview);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const requested = sessions.size > 0;
  useEffect(() => {
    if (!requested || Preview) return;
    let active = true;
    setFailed(false);
    void loadPreview()
      .then((component) => {
        if (active) setPreview(() => component);
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
    };
  }, [requested, Preview, retry]);
  const owned = useRef(sessions);
  owned.current = sessions;
  useEffect(
    () => () => {
      for (const session of owned.current.values())
        closeMediaPreview(session.ownerDocument!, session.id);
    },
    [],
  );
  return (
    <>
      {[...sessions.values()].map((session) => {
        const target = session === main ? imageWindow : session.originDocument;
        if (!target) return null;
        const standaloneWindow = session === main && target !== session.originDocument;
        const loadingHeader = initialPreviewWindowHeader(session);
        return (
          <RenderDocumentContext.Provider key={session.id} value={target}>
            {standaloneWindow ? (
              <ImagePreviewWindowHeader
                ownerDocument={target}
                title={windowHeader.title}
                count={windowHeader.count}
              />
            ) : null}
            {target !== document ? <ToastHost ownerDocument={target} /> : null}
            {Preview ? (
              <Preview
                key={session.id}
                {...session}
                ownerDocument={target}
                standaloneWindow={standaloneWindow}
                parentScopeChain={standaloneWindow ? undefined : session.parentScopeChain}
                onClose={() => closeMediaPreview(session.ownerDocument!, session.id)}
              />
            ) : (
              <MediaPreviewShell
                key={session.id}
                title={loadingHeader.title}
                count={loadingHeader.count}
                active={session.active}
                ownerDocument={target}
                standaloneWindow={standaloneWindow}
                parentScopeChain={standaloneWindow ? undefined : session.parentScopeChain}
                onClose={() => closeMediaPreview(session.ownerDocument!, session.id)}
              >
                <div className="weq-panel-loading" role={failed ? 'alert' : 'status'}>
                  {failed ? (
                    <button
                      type="button"
                      className="weq-set-btn"
                      onClick={() => setRetry((value) => value + 1)}
                    >
                      <RefreshCw size={16} aria-hidden />
                      重新加载预览
                    </button>
                  ) : (
                    <LoadingIndicator />
                  )}
                </div>
              </MediaPreviewShell>
            )}
          </RenderDocumentContext.Provider>
        );
      })}
    </>
  );
}

// 会话仍按发起文档索引，画廊更新和关闭回调无须了解实际承载窗口。
function useImageWindow(session?: PreviewSession) {
  const { popup, open, close, fallback } = useToolWindow({
    ...IMAGE_PREVIEW_WINDOW,
    bodyClass: 'weq-image-preview-window',
  });
  const id = canDetachMediaPreview() && session?.detached ? session.id : undefined;
  const requested = useRef<number | undefined>(undefined);
  useLayoutEffect(() => {
    if (id === undefined) {
      if (requested.current !== undefined) close();
      requested.current = undefined;
    } else if (requested.current !== id) {
      requested.current = id;
      open();
    } else if (!popup && !fallback) {
      // 原生关闭按钮和预览内的 Esc 都要释放原会话，不能自动重开。
      closeMediaPreview(document, id);
    }
  }, [id, popup, fallback, open, close]);
  if (id === undefined || fallback) return session?.originDocument ?? document;
  return popup && !popup.closed ? popup.document : null;
}

function ImagePreviewWindowHeader({
  ownerDocument,
  title,
  count,
}: {
  ownerDocument: Document;
  title: string;
  count?: string;
}) {
  const [frameState, setFrameState] = useState({ maximized: false, fullscreen: false });
  useEffect(() => {
    const ipc = window.electron?.ipcRenderer;
    if (!ipc || typeof ipc.on !== 'function') return;
    return ipc.on('tool-window:state', (_event, payload: unknown) => {
      if (!payload || typeof payload !== 'object') return;
      const state = payload as { name?: string; maximized?: boolean; fullscreen?: boolean };
      if (state.name !== IMAGE_PREVIEW_WINDOW.name) return;
      setFrameState({
        maximized: Boolean(state.maximized),
        fullscreen: Boolean(state.fullscreen),
      });
    });
  }, []);
  const maximizeLabel = frameState.fullscreen
    ? '退出全屏'
    : frameState.maximized
      ? '向下还原'
      : '最大化';
  const control = (action: 'minimize' | 'toggle-maximize' | 'close') => {
    const ipc = window.electron?.ipcRenderer;
    if (ipc) ipc.send('tool-window:control', IMAGE_PREVIEW_WINDOW.name, action);
    else if (action === 'close') ownerDocument.defaultView?.close();
  };
  return createPortal(
    <header
      className="weq-native-window-header weq-image-preview-window-header"
      onDoubleClick={() => control('toggle-maximize')}
    >
      <div className="weq-image-preview-window-meta">
        <span className="weq-image-preview-window-title" title={title}>
          {title}
        </span>
        {count ? (
          <span className="weq-image-preview-window-count" aria-live="polite">
            <span className="weq-number weq-number-inherit">{count}</span>
          </span>
        ) : null}
      </div>
      <div className="app-title-bar-actions">
        <button
          type="button"
          title="最小化"
          aria-label="最小化"
          onClick={() => control('minimize')}
        >
          <Minus size={14} />
        </button>
        <button
          type="button"
          title={maximizeLabel}
          aria-label={maximizeLabel}
          onClick={() => control('toggle-maximize')}
        >
          {frameState.fullscreen ? (
            <Minimize2 size={13} />
          ) : frameState.maximized ? (
            <Copy size={12} />
          ) : (
            <Square size={12} />
          )}
        </button>
        <button
          type="button"
          className="close"
          title="关闭"
          aria-label="关闭"
          onClick={() => control('close')}
        >
          <X size={16} />
        </button>
      </div>
    </header>,
    ownerDocument.body,
  );
}
