/**
 * 群友漫画独立预览窗：在单独工具窗口展示漫画原图、元信息与分镜脚本，支持复制与保存。
 * 弹窗不可用时回退为全屏工具页，不在群聊事件窗口底部展开。
 */
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  BookOpenCheck,
  Clapperboard,
  Copy,
  Download,
  Frame,
  Loader2,
  LockKeyhole,
  MessageSquare,
} from 'lucide-react';
import { COMIC_PREVIEW_WINDOW } from '../../../shared/comic_preview_window';
import { trpc } from '../trpc/client';
import { useToolWindow } from '../hooks/useCompositionWindow';
import { RenderDocumentContext, useRenderDocument } from '../lib/renderDocument';
import { IS_WEB } from '../lib/target.shared';
import { useAppLock } from '../state/lock';
import { useComicPreviewWindow, type ComicPreviewWindowRequest } from '../state/comicPreviewWindow';
import { useViewState } from '../state/view';
import { Modal } from './Dialog';
import { HoverTooltip } from './HoverTooltip';
import { PageShell } from './PageShell';
import { TabActivity } from './RetainedTabs';
import { formatMsFull, formatSecRange } from './GroupEventsDialog.shared';
import '../styles/group-comic-preview.css';

type PreviewNotice = { tone: 'ok' | 'error'; text: string };

function ComicPreviewContent({
  request,
  fallback,
  onClose,
}: {
  request: ComicPreviewWindowRequest;
  fallback: boolean;
  onClose: () => void;
}) {
  const { groupId, groupName, comic } = request;
  const ownerDocument = useRenderDocument();
  const [notice, setNotice] = useState<PreviewNotice | null>(null);
  const imageQuery = trpc.account.groupEvents.getComicImage.useQuery(
    { groupId, comicId: comic.id },
    {
      enabled: comic.status === 'ready' && Boolean(comic.imageFile),
      refetchOnWindowFocus: false,
    },
  );
  const image = imageQuery.data ?? null;

  useEffect(() => {
    setNotice(null);
  }, [comic.id]);

  useEffect(() => {
    if (notice?.tone !== 'ok') return;
    const view = ownerDocument.defaultView ?? window;
    const timer = view.setTimeout(() => setNotice(null), 3000);
    return () => view.clearTimeout(timer);
  }, [notice, ownerDocument]);

  async function copyComicImage(): Promise<void> {
    if (!image) return;
    const view = ownerDocument.defaultView ?? window;
    try {
      let blob = await (await fetch(image)).blob();
      if (blob.type !== 'image/png') {
        const bitmap = await createImageBitmap(blob);
        try {
          const canvas = ownerDocument.createElement('canvas');
          canvas.width = bitmap.width;
          canvas.height = bitmap.height;
          canvas.getContext('2d')?.drawImage(bitmap, 0, 0);
          blob = await new Promise<Blob>((resolve, reject) =>
            canvas.toBlob(
              (value) => (value ? resolve(value) : reject(new Error('图片转换失败'))),
              'image/png',
            ),
          );
        } finally {
          bitmap.close();
        }
      }
      const ClipboardItemCtor =
        (view as unknown as { ClipboardItem?: typeof ClipboardItem }).ClipboardItem ??
        (globalThis as unknown as { ClipboardItem?: typeof ClipboardItem }).ClipboardItem;
      if (!view.navigator.clipboard?.write || !ClipboardItemCtor) {
        throw new Error('当前环境不支持复制图片到剪贴板。');
      }
      await view.navigator.clipboard.write([
        new ClipboardItemCtor({ [blob.type || 'image/png']: blob }),
      ]);
      setNotice({ tone: 'ok', text: '漫画已复制到剪贴板。' });
    } catch (error) {
      setNotice({
        tone: 'error',
        text: `复制漫画失败：${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  function saveComicImage(): void {
    if (!image) return;
    const ext =
      comic.mimeType === 'image/jpeg' ? 'jpg' : comic.mimeType === 'image/webp' ? 'webp' : 'png';
    const link = ownerDocument.createElement('a');
    link.href = image;
    link.download = `group-${groupId}-comic-${comic.id}.${ext}`;
    ownerDocument.body.append(link);
    link.click();
    link.remove();
  }

  return (
    <div className="weq-comic-preview-window">
      <PageShell
        title="漫画预览"
        icon={<BookOpenCheck size={17} aria-hidden />}
        meta={groupName}
        onClose={IS_WEB || fallback ? onClose : undefined}
        closeLabel="关闭漫画预览"
        actions={
          <>
            <button
              type="button"
              className="weq-set-btn"
              disabled={!image}
              onClick={() => void copyComicImage()}
            >
              <Copy size={14} aria-hidden />
              复制
            </button>
            <button
              type="button"
              className="weq-set-btn"
              disabled={!image}
              onClick={saveComicImage}
            >
              <Download size={14} aria-hidden />
              保存
            </button>
          </>
        }
      >
        <div className="weq-comic-preview-body">
          {notice ? (
            <p
              className={`weq-comic-preview-notice is-${notice.tone}`}
              role={notice.tone === 'error' ? 'alert' : 'status'}
            >
              {notice.tone === 'error' ? (
                <AlertTriangle size={14} aria-hidden />
              ) : (
                <Copy size={14} aria-hidden />
              )}
              <span>{notice.text}</span>
            </p>
          ) : null}
          <div className="weq-comic-preview-layout">
            <section
              className="weq-comic-preview-stage"
              aria-label={`群友漫画：${comic.styleLabel}`}
              aria-busy={imageQuery.isLoading}
            >
              {imageQuery.isLoading ? (
                <div className="weq-comic-preview-state" role="status">
                  <Loader2 size={20} className="is-spin" aria-hidden />
                  <span>正在读取漫画图片…</span>
                </div>
              ) : imageQuery.error ? (
                <div className="weq-comic-preview-state is-error" role="alert">
                  <AlertTriangle size={18} aria-hidden />
                  <span>读取漫画图片失败：{imageQuery.error.message}</span>
                </div>
              ) : image ? (
                <img
                  className="weq-comic-preview-image"
                  src={image}
                  alt={`群友漫画：${comic.styleLabel}`}
                  draggable={false}
                />
              ) : (
                <div className="weq-comic-preview-state is-warn" role="status">
                  <AlertTriangle size={18} aria-hidden />
                  <span>图片文件不存在或已被移除，可在群聊事件窗口重新生成。</span>
                </div>
              )}
            </section>
            <aside className="weq-comic-preview-side" aria-label="漫画信息与分镜">
              <dl className="weq-comic-preview-meta">
                <div>
                  <dt>风格</dt>
                  <dd>
                    {comic.styleLabel}
                    {comic.auto ? ' · 自动生成' : ''}
                  </dd>
                </div>
                <div>
                  <dt>人物称呼</dt>
                  <dd>{comic.anonymous ? '匿名' : '群昵称'}</dd>
                </div>
                <div>
                  <dt>生成时间</dt>
                  <dd>{formatMsFull(comic.createdAt)}</dd>
                </div>
                <div>
                  <dt>来源</dt>
                  <dd>
                    {comic.sourceEventIds.length} 个事件 · {comic.panels.length} 格
                  </dd>
                </div>
                {comic.to > comic.from ? (
                  <div>
                    <dt>覆盖时段</dt>
                    <dd>{formatSecRange(comic.from, comic.to, Date.now())}</dd>
                  </div>
                ) : null}
              </dl>
              {comic.panels.length > 0 ? (
                <section className="weq-comic-preview-panels-section" aria-label="分镜脚本">
                  <h3 className="weq-comic-preview-side-title">
                    <Clapperboard size={14} aria-hidden />
                    分镜脚本
                  </h3>
                  <ol className="weq-comic-preview-panels">
                    {comic.panels.map((panel, index) => (
                      // biome-ignore lint/suspicious/noArrayIndexKey: 保存的分镜按固定格序展示，不可排序，允许重复画面。
                      <li key={`${comic.id}-${index}`}>
                        <strong className="weq-comic-panel-title">
                          <Clapperboard size={13} aria-hidden />第 {index + 1} 格 ·{' '}
                          {panel.eventCode}
                          {panel.caption ? ` · ${panel.caption}` : ''}
                        </strong>
                        <span className="weq-comic-panel-text">
                          <Frame size={12} aria-hidden />
                          {panel.scene} · {panel.action}
                        </span>
                        {panel.dialogue ? (
                          <em className="weq-comic-panel-dialogue">
                            <MessageSquare size={12} aria-hidden />「{panel.dialogue}」
                          </em>
                        ) : null}
                      </li>
                    ))}
                  </ol>
                </section>
              ) : (
                <p className="weq-comic-preview-empty-panels">这张漫画没有保存分镜脚本。</p>
              )}
            </aside>
          </div>
        </div>
      </PageShell>
    </div>
  );
}

function ComicPreviewWindow({ request }: { request: ComicPreviewWindowRequest }) {
  const locked = useAppLock((state) => state.locked);
  const tool = useToolWindow({
    ...COMIC_PREVIEW_WINDOW,
    bodyClass: 'weq-comic-preview-window-body',
    initialWindow: request.popup,
  });
  const hadPopup = useRef(Boolean(request.popup));
  useEffect(() => {
    if (tool.popup) hadPopup.current = true;
    else if (hadPopup.current && !tool.fallback)
      useComicPreviewWindow.getState().dismiss(request.generation);
  }, [tool.popup, tool.fallback, request.generation]);
  const close = () => {
    tool.close();
    useComicPreviewWindow.getState().dismiss(request.generation);
  };
  const content = (
    <TabActivity active={!locked}>
      <div className="weq-comic-preview-shell" hidden={locked} inert={locked}>
        <ComicPreviewContent request={request} fallback={tool.fallback} onClose={close} />
      </div>
      {locked ? (
        <div className="weq-comic-preview-locked" role="status">
          <LockKeyhole size={24} aria-hidden />
          <span>应用已锁定</span>
        </div>
      ) : null}
    </TabActivity>
  );
  if (tool.popup && !tool.popup.closed)
    return createPortal(
      <RenderDocumentContext.Provider value={tool.popup.document}>
        {content}
        <HoverTooltip />
      </RenderDocumentContext.Provider>,
      tool.popup.document.body,
    );
  if (tool.fallback)
    return (
      <Modal presentation="modal" onClose={close} className="weq-comic-preview-fallback">
        {content}
      </Modal>
    );
  return null;
}

export function GroupComicPreviewWindowHost() {
  const request = useComicPreviewWindow((state) => state.request);
  const account = useViewState((state) => state.openedUin);
  const previousAccount = useRef(account);
  useEffect(() => {
    if (previousAccount.current === account) return;
    previousAccount.current = account;
    useComicPreviewWindow.getState().dismiss();
  }, [account]);
  return request ? <ComicPreviewWindow key={request.generation} request={request} /> : null;
}
