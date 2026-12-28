import { type ReactNode, useCallback, useEffect, useMemo, useRef } from 'react';
import { client } from '../trpc/client';
import { useExportSavePolicy } from '../hooks/useExportSavePolicy';
import type { PreviewMedia } from './mediaPreviewTypes';
import { openMediaPreview } from './mediaPreviewStore.shared';
import {
  type GalleryMessage,
  galleryMedia,
  type GalleryOpen,
  GalleryContext,
  GalleryItemsContext,
} from './ChatMediaGallery.shared';

type GalleryFilter = Parameters<typeof client.account.mediaPreviewPage.query>[0]['filter'];

export function ChatMediaGallery({
  messages,
  children,
  conv = '',
  kind = 'c2c',
  filter,
  mediaKind,
  renderToolbarActions,
  carrier,
  paged = false,
  browseThumbnails = false,
  scopeKey = conv,
}: {
  messages: GalleryMessage[] | (() => GalleryMessage[]);
  children?: ReactNode;
  conv?: string;
  kind?: 'c2c' | 'group';
  filter?: GalleryFilter;
  mediaKind?: 'image' | 'video';
  renderToolbarActions?: (item: PreviewMedia) => ReactNode;
  carrier?: import('../state/messageContext').ForwardCarrier;
  paged?: boolean;
  browseThumbnails?: boolean;
  scopeKey?: string;
}) {
  const policy = useExportSavePolicy();
  const bindingRef = useRef(policy.binding);
  bindingRef.current = policy.binding;
  const filterKey = filter ? JSON.stringify(filter) : '';
  const identity = `${policy.binding?.expectedAccountConfigId}:${policy.binding?.expectedAccountUin}:${scopeKey}:${filterKey}`;
  const handle = useRef<ReturnType<typeof openMediaPreview> | null>(null);
  const mediaFor = useCallback(
    (rows: GalleryMessage[]) => {
      const all = galleryMedia(rows, conv, kind, carrier, browseThumbnails);
      return mediaKind ? all.filter((item) => item.kind === mediaKind) : all;
    },
    [conv, kind, carrier, mediaKind, browseThumbnails],
  );
  // 普通聊天滚动和收消息不需要整窗媒体地址。网格、点击和已打开的预览共用同一份结果。
  const getItems = useMemo(() => {
    let items: PreviewMedia[] | undefined;
    return () => (items ??= mediaFor(typeof messages === 'function' ? messages() : messages));
  }, [messages, mediaFor]);
  const latest = useRef(getItems);
  latest.current = getItems;
  useEffect(() => {
    // 未打开预览时不计算整窗媒体，只有已打开的预览需要跟随消息更新。
    if (handle.current) handle.current.update(getItems());
  }, [getItems]);
  useEffect(
    () => () => {
      handle.current?.close();
      handle.current = null;
    },
    [identity],
  );
  const open = useCallback<GalleryOpen>(
    (key, owner, clicked) => {
      const items = latest.current();
      const index = items.findIndex((item) => item.key === key);
      if (index < 0) return false;
      const initial = items.map((item) => (item.key === key ? { ...item, ...clicked, key } : item));
      const anchor = initial[index]?.order?.rawId ?? key.slice(0, key.lastIndexOf(':'));
      const cursors: Partial<
        Record<'older' | 'newer', { msgSeq: string; sendTime: string; msgId: string }>
      > = {};
      const binding = bindingRef.current;
      const controller = new AbortController();
      const canPage = paged && Boolean(binding) && /^-?\d+$/.test(anchor);
      handle.current = openMediaPreview({
        items: initial,
        initialKey: key,
        ownerDocument: owner,
        renderToolbarActions,
        onClose: () => {
          controller.abort();
          handle.current = null;
        },
        hasOlder: canPage,
        hasNewer: canPage,
        prefetchAdjacent: canPage,
        loadPage:
          canPage && binding
            ? async (direction) => {
                const page = await client.account.mediaPreviewPage.query(
                  {
                    ...binding,
                    kind,
                    conv,
                    filter: filter ?? {},
                    direction,
                    anchorMsgId: anchor,
                    anchorTime: initial[index]?.order?.time,
                    anchorSeq: initial[index]?.order?.sequence,
                    cursor: cursors[direction],
                  },
                  { signal: controller.signal },
                );
                cursors[direction] = page.cursor;
                const ordered = direction === 'older' ? [...page.items].reverse() : page.items;
                return { items: mediaFor(ordered), hasMore: page.hasMore };
              }
            : undefined,
      });
      return true;
    },
    [conv, kind, paged, filter, identity, mediaFor, renderToolbarActions],
  );
  return (
    <GalleryContext.Provider value={open}>
      <GalleryItemsContext.Provider value={getItems}>{children}</GalleryItemsContext.Provider>
    </GalleryContext.Provider>
  );
}
export type { GalleryMessage } from './ChatMediaGallery.shared';
