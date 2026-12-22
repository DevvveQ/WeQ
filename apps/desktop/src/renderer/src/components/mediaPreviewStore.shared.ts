import { create } from 'zustand';
import { IMAGE_PREVIEW_WINDOW } from '../../../shared/image_preview_window';
import { captureOverlayScopeChain } from '../lib/overlayStack';
import { IS_ELECTRON } from '../lib/target.shared';
import type { MediaPreviewOptions } from './mediaPreviewTypes';

export type PreviewWindowHeaderState = {
  title: string;
  count?: string;
};

const previewWindowHeaderEvent = 'weq-image-preview-window-header';

export function isImagePreviewWindow(owner: Document): boolean {
  return owner.body.classList.contains('weq-image-preview-window');
}

export function publishPreviewWindowHeader(owner: Document, header: PreviewWindowHeaderState) {
  owner.title = formatPreviewWindowTitle(header.title, header.count);
  const Event = owner.defaultView?.CustomEvent ?? CustomEvent;
  owner.dispatchEvent(
    new Event<PreviewWindowHeaderState>(previewWindowHeaderEvent, { detail: header }),
  );
}

export function listenPreviewWindowHeader(
  owner: Document,
  listener: (header: PreviewWindowHeaderState) => void,
): () => void {
  const update = (event: Event) =>
    listener((event as CustomEvent<PreviewWindowHeaderState>).detail);
  owner.addEventListener(previewWindowHeaderEvent, update);
  return () => owner.removeEventListener(previewWindowHeaderEvent, update);
}

export function formatPreviewWindowTitle(title: string, count?: string): string {
  const trimmedTitle = title.trim();
  const trimmedCount = count?.trim();
  if (!trimmedTitle) return trimmedCount || IMAGE_PREVIEW_WINDOW.title;
  return trimmedCount ? `${trimmedTitle} · ${trimmedCount}` : trimmedTitle;
}

export function initialPreviewWindowHeader(session?: PreviewSession): PreviewWindowHeaderState {
  if (!session) return { title: IMAGE_PREVIEW_WINDOW.title };
  const index = session.initialKey
    ? session.items.findIndex((item) => item.key === session.initialKey)
    : (session.initialIndex ?? 0);
  const safeIndex = index >= 0 && index < session.items.length ? index : 0;
  const item = session.items[safeIndex];
  if (!item) return { title: session.label ?? '媒体预览' };
  const title = item.title || session.label || (item.kind === 'image' ? '图片预览' : '视频预览');
  const count = `${safeIndex + 1} / ${session.items.length}${item.isLivePhoto ? ' · 实况' : ''}`;
  return { title, count };
}

type OpenMediaPreviewOptions = Omit<MediaPreviewOptions, 'onClose'> & { onClose?: () => void };
export type PreviewSession = MediaPreviewOptions & {
  id: number;
  detached: boolean;
  originDocument: Document;
  parentScopeChain?: readonly symbol[];
};
export type PreviewComponent = typeof import('./MediaPreview').MediaPreviewContent;
export let loadedPreview: PreviewComponent | undefined;
let pendingPreview: Promise<PreviewComponent> | undefined;
export function loadPreview() {
  pendingPreview ??= import('./MediaPreview')
    .then((module) => {
      loadedPreview = module.MediaPreviewContent;
      return loadedPreview;
    })
    .catch((error: unknown) => {
      pendingPreview = undefined;
      throw error;
    });
  return pendingPreview;
}

const createPreviewSessions = () => ({
  sequence: 0,
  store: create<{ sessions: Map<Document, PreviewSession> }>(() => ({ sessions: new Map() })),
});

// 等待手动重载时，新旧入口模块可能共存，必须与预览宿主共用会话状态。
const hotData = import.meta.hot?.data;
const previewSessions: ReturnType<typeof createPreviewSessions> =
  hotData?.mediaPreviewSessions ?? createPreviewSessions();
if (hotData) hotData.mediaPreviewSessions = previewSessions;
export const usePreviews = previewSessions.store;

export function canDetachMediaPreview(): boolean {
  return IS_ELECTRON && typeof window !== 'undefined' && Boolean(window.electron?.ipcRenderer);
}

function previewOwner(owner: Document): Document {
  if (owner === document) return owner;
  const main = usePreviews.getState().sessions.get(document);
  return main?.detached && main.originDocument === owner ? document : owner;
}

export function closeMediaPreview(owner: Document, id?: number, notify = true) {
  owner = previewOwner(owner);
  const sessions = new Map(usePreviews.getState().sessions);
  const current = sessions.get(owner);
  if (!current || (id !== undefined && current.id !== id)) return;
  sessions.delete(owner);
  usePreviews.setState({ sessions });
  if (notify) current.onClose();
}

export function openMediaPreview(options: OpenMediaPreviewOptions) {
  void loadPreview().catch(() => {});
  const origin = options.ownerDocument ?? document;
  const owner = canDetachMediaPreview() && options.active !== false ? document : origin;
  const existing = usePreviews.getState().sessions.get(owner);
  if (
    existing &&
    !options.initialKey &&
    !existing.initialKey &&
    !options.loadPage &&
    !existing.loadPage &&
    options.items.length === 1 &&
    existing.items.length === 1 &&
    options.items[0]?.key === existing.items[0]?.key &&
    options.items[0]?.src === existing.items[0]?.src &&
    options.items[0]?.kind === existing.items[0]?.kind
  ) {
    const handle = previewHandle(owner, existing.id);
    if (existing.originDocument !== origin) handle.update({ originDocument: origin });
    return handle;
  }
  closeMediaPreview(owner);
  const id = ++previewSessions.sequence;
  const parentScopeChain = captureOverlayScopeChain(origin.activeElement);
  const sessions = new Map(usePreviews.getState().sessions);
  const first = options.initialKey
    ? options.items.find((item) => item.key === options.initialKey)
    : options.items[options.initialIndex ?? 0];
  sessions.set(owner, {
    ...options,
    // 打开时确定窗口归属，翻页、刷新列表和切换到视频都不迁移预览。
    detached:
      owner === document && Boolean(first) && options.active !== false && canDetachMediaPreview(),
    items: options.items.map((item) =>
      item.saveSource !== undefined || item.load || item.originalImage
        ? item
        : {
            ...item,
            saveSource: item.src.startsWith('blob:')
              ? null
              : { kind: 'url', url: item.src, name: item.title },
          },
    ),
    onClose: options.onClose ?? (() => {}),
    ownerDocument: owner,
    originDocument: origin,
    parentScopeChain,
    id,
  });
  usePreviews.setState({ sessions });
  return previewHandle(owner, id);
}

function previewHandle(owner: Document, id: number) {
  return {
    close: () => closeMediaPreview(owner, id),
    dispose: () => closeMediaPreview(owner, id, false),
    update: (options: MediaPreviewOptions['items'] | Partial<PreviewSession>) => {
      const current = usePreviews.getState().sessions.get(owner);
      if (current?.id !== id) return;
      const next = new Map(usePreviews.getState().sessions);
      const patch = Array.isArray(options) ? { items: options } : options;
      next.set(owner, {
        ...current,
        ...patch,
        ownerDocument: owner,
        ...(current.detached &&
        !Array.isArray(options) &&
        options.ownerDocument &&
        options.ownerDocument !== owner
          ? { originDocument: options.ownerDocument }
          : {}),
      });
      usePreviews.setState({ sessions: next });
    },
  };
}
