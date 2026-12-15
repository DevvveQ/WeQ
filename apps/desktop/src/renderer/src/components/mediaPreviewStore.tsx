import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { IMAGE_PREVIEW_WINDOW } from '../../../shared/image_preview_window';
import { useToolWindow } from '../hooks/useCompositionWindow';
import { IS_ELECTRON } from '../lib/target.shared';
import { RenderDocumentContext } from '../lib/renderDocument';
import { MediaPreviewShell } from './MediaPreviewShell';
import { LoadingIndicator } from './LoadingIndicator';
import { ToastHost } from './Toast';
import {
  usePreviews,
  type PreviewComponent,
  type PreviewSession,
  loadedPreview,
  loadPreview,
  closeMediaPreview,
} from './mediaPreviewStore.shared';

export function MediaPreviewHost() {
  const sessions = usePreviews((state) => state.sessions);
  const main = sessions.get(document);
  const imageWindow = useImageWindow(main);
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
        const target = session === main ? imageWindow : session.ownerDocument;
        if (!target) return null;
        return (
          <RenderDocumentContext.Provider key={session.id} value={target}>
            {target !== document ? <ToastHost ownerDocument={target} /> : null}
            {Preview ? (
              <Preview
                key={session.id}
                {...session}
                ownerDocument={target}
                onClose={() => closeMediaPreview(session.ownerDocument!, session.id)}
              />
            ) : (
              <MediaPreviewShell
                key={session.id}
                title={session.label ?? '媒体预览'}
                active={session.active}
                ownerDocument={target}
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
  const id =
    IS_ELECTRON && window.electron?.ipcRenderer && session?.detached ? session.id : undefined;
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
  if (id === undefined || fallback) return document;
  return popup && !popup.closed ? popup.document : null;
}
