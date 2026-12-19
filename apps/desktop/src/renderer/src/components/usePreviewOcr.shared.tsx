import { useCallback, useEffect, useRef, useState } from 'react';
import { Eye, EyeOff, FileText, Loader2, MoreHorizontal, ScanText, X } from 'lucide-react';
import { ToolbarLabel } from './CompactToolbar';
import type { OcrBlock } from '@weqbot/protocol';
import { client, trpc } from '../trpc/client';
import { OcrTextPanel } from './OcrTextPanel';
import { ConversationActionsMenu } from './ConversationActionsMenu';
import { useToastApi } from './Toast.shared';
import type { PreviewOcrContext } from './mediaPreviewTypes';

/** 每次展示独立持有 OCR 结果，失效请求不能回写到下一张图片。 */
export function usePreviewOcr(
  src: string,
  context: PreviewOcrContext | null | undefined,
  originalSrc?: string,
) {
  const notificationToast = useToastApi();
  const [result, setResult] = useState<{
    blocks: OcrBlock[];
    width: number;
    height: number;
    source: 'oidb' | 'local';
    cached: boolean;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [visible, setVisible] = useState(true);
  const [panel, setPanel] = useState(false);
  const [resultsMenu, setResultsMenu] = useState<{ x: number; y: number } | null>(null);
  const moreButton = useRef<HTMLButtonElement>(null);
  const generation = useRef(0);
  const activeRequestId = useRef<string | null>(null);
  const cancelActive = useCallback(() => {
    const requestId = activeRequestId.current;
    if (!requestId) return;
    activeRequestId.current = null;
    void client.account.cancelOcr.mutate({ requestId }).catch(() => undefined);
  }, []);
  useEffect(() => {
    generation.current++;
    cancelActive();
    setResult(null);
    setBusy(false);
    setVisible(true);
    setPanel(false);
    setResultsMenu(null);
    return () => {
      generation.current++;
      cancelActive();
    };
  }, [src, context, cancelActive]);
  const access = trpc.account.getGroupAlbumAccessState.useQuery(undefined, {
    enabled: Boolean(context),
    refetchOnWindowFocus: true,
    staleTime: 4000,
    refetchInterval: context ? 5000 : false,
  });
  const cache = trpc.account.ocrCacheLookup.useQuery(
    context?.fileImage
      ? {
          md5: context.md5,
          fileToken: context.fileToken,
          fileImage: context.fileImage,
        }
      : { md5: context?.md5 ?? '' },
    {
      enabled: Boolean(context?.md5 || context?.fileImage),
      staleTime: 4000,
      refetchOnWindowFocus: true,
    },
  );
  const mutation = trpc.account.ocrChatImage.useMutation();
  const settings = trpc.bootstrap?.getSettings?.useQuery?.(undefined, {
    enabled: Boolean(context),
    staleTime: 30_000,
  });
  const autoMutation = trpc.account.ocrChatImageAuto?.useMutation?.();
  const autoTriggeredKey = useRef<string | null>(null);
  const autoMode = settings?.data?.ocr?.autoMode ?? 'off';
  const autoIncludeStickers = settings?.data?.ocr?.autoIncludeStickers ?? false;
  useEffect(() => {
    if (!context || context.localOnly || !autoMutation || autoMode === 'off') return;
    if (context.isSticker && !autoIncludeStickers) return;
    const key = `${context.fileToken}:${context.md5 ?? ''}:${originalSrc ?? src}`;
    if (autoTriggeredKey.current === key) return;
    autoTriggeredKey.current = key;
    autoMutation.mutate({
      peerType: context.peerType,
      fileToken: context.fileToken,
      width: context.width,
      height: context.height,
      md5: context.md5,
      fileSize: context.fileSize,
      expiresAt: context.expiresAt,
      isSticker: context.isSticker,
      src,
      originalSrc,
    });
  }, [autoIncludeStickers, autoMode, autoMutation, context, originalSrc, src]);
  const state = access.data;
  const localOnly = context?.localOnly === true;
  const expired = Boolean(context?.expiresAt && context.expiresAt < Date.now());
  const online = Boolean(
    !localOnly &&
      state?.qqOnline &&
      state.attachEnabled &&
      state.hasA2 &&
      state.hasD2 &&
      state.hasD2Key &&
      state.hasGuid &&
      !expired,
  );
  const available = Boolean(context && (online || state?.ocrLocalModelId || cache.data?.hit));
  const canRun = result ? Boolean(context && (online || state?.ocrLocalModelId)) : available;
  const hint =
    cache.data?.hit && !result
      ? '读取已有识别结果'
      : online || state?.ocrLocalModelId
        ? localOnly
          ? '使用本地模型识别图片里的文字'
          : '识别图片里的文字'
        : state?.ocrLocalBlocker ||
          (localOnly
            ? '文件图片仅支持本地 OCR（需先下载本地识别模型）'
            : '需要在线 QQ 或可用的本地识别模型');
  async function run() {
    if (!context || busy || !canRun) return;
    const request = ++generation.current;
    const requestId =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `ocr-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    activeRequestId.current = requestId;
    setBusy(true);
    try {
      const value = await mutation.mutateAsync({
        ...context,
        src,
        originalSrc: localOnly ? undefined : originalSrc,
        refresh: result !== null,
        requestId,
      });
      if (request !== generation.current) return;
      setResult({
        blocks: value.blocks,
        width: value.imageWidth || context.width,
        height: value.imageHeight || context.height,
        source: value.source ?? 'oidb',
        cached: value.cached === true,
      });
      setVisible(true);
      setPanel(value.blocks.length > 0);
      if (!value.blocks.length)
        notificationToast.push({ tone: 'info', durationKind: 'success', title: '没识别到文字' });
    } catch (error) {
      const aborted = error instanceof Error && error.name === 'AbortError';
      if (request === generation.current && !aborted)
        notificationToast.push({
          tone: 'error',
          title: '文字识别失败',
          message: error instanceof Error ? error.message : String(error),
        });
    } finally {
      if (activeRequestId.current === requestId) activeRequestId.current = null;
      if (request === generation.current) setBusy(false);
    }
  }
  function cancel(): void {
    if (!busy) return;
    generation.current++;
    cancelActive();
    setBusy(false);
  }
  const toggleResults = () => setVisible((previous) => !previous);
  const closeMenu = () => {
    setResultsMenu(null);
    moreButton.current?.focus({ preventScroll: true });
  };
  const toggleLabel = visible ? '查看原图' : '查看识别结果';
  const ToggleIcon = visible ? Eye : EyeOff;
  return {
    overlay(width: number, height: number) {
      if (!result || !visible || !width || !height || !result.width || !result.height) return null;
      const sx = width / result.width,
        sy = height / result.height;
      return (
        <div className="weq-ocr-overlay">
          {result.blocks.map((block) => {
            const h = Math.max(1, block.rect.height * sy);
            return (
              <span
                className="weq-ocr-cover"
                key={`${block.parag}:${block.rect.x}:${block.rect.y}:${block.text}`}
                style={{
                  left: block.rect.x * sx,
                  top: block.rect.y * sy,
                  width: Math.max(1, block.rect.width * sx),
                  height: h,
                  fontSize: Math.max(9, Math.min(48, h * 0.64)),
                }}
              >
                {block.text}
              </span>
            );
          })}
        </div>
      );
    },
    busy: busy ? (
      <div className="weq-ocr-busy" role="status">
        <Loader2 className="weq-spin" />
        <span className="weq-ocr-busy-text">正在识别文字…</span>
        <button type="button" className="weq-ocr-cancel-btn" onClick={cancel}>
          <X size={13} aria-hidden />
          取消识别
        </button>
      </div>
    ) : null,
    controls(ready: boolean) {
      return context ? (
        <>
          <button
            className="weq-lightbox-action"
            type="button"
            title={
              busy
                ? '取消文字识别'
                : result && !canRun
                  ? localOnly
                    ? '重新识别需要可用的本地识别模型'
                    : '重新识别需要在线 QQ 或可用的本地识别模型'
                  : hint
            }
            aria-label={busy ? '取消文字识别' : result ? '重新识别文字' : '识别图片文字'}
            disabled={busy ? false : !ready || !canRun}
            onClick={() => (busy ? cancel() : void run())}
          >
            {busy ? <Loader2 className="weq-spin" size={15} /> : <ScanText size={15} />}
            <ToolbarLabel>{busy ? '取消' : result ? '重新识别' : 'OCR'}</ToolbarLabel>
          </button>
          {result && result.blocks.length > 0 ? (
            <>
              <span data-toolbar-overflow-actions="">
                <button
                  type="button"
                  className="weq-lightbox-action"
                  onClick={toggleResults}
                  title={toggleLabel}
                >
                  <ToggleIcon size={15} aria-hidden />
                  <ToolbarLabel>{visible ? '原始' : '结果'}</ToolbarLabel>
                </button>
                <button
                  type="button"
                  className="weq-lightbox-action"
                  title="打开识别文字"
                  onClick={() => setPanel(true)}
                >
                  <FileText size={15} aria-hidden />
                  <ToolbarLabel>文字</ToolbarLabel>
                </button>
              </span>
              <button
                ref={moreButton}
                type="button"
                className="weq-lightbox-action"
                data-toolbar-overflow-trigger=""
                title="更多文字识别操作"
                aria-label="更多文字识别操作"
                aria-expanded={resultsMenu !== null}
                aria-haspopup="menu"
                onClick={(event) => {
                  if (resultsMenu) return closeMenu();
                  const rect = event.currentTarget.getBoundingClientRect();
                  setResultsMenu({ x: rect.right, y: rect.top - 4 });
                }}
              >
                <MoreHorizontal size={16} aria-hidden />
              </button>
              {resultsMenu ? (
                <ConversationActionsMenu
                  {...resultsMenu}
                  dropdown="above"
                  label="文字识别操作"
                  onClose={closeMenu}
                  actions={[
                    { label: toggleLabel, icon: <ToggleIcon size={15} />, action: toggleResults },
                    {
                      label: '打开识别文字',
                      icon: <FileText size={15} />,
                      action: () => setPanel(true),
                    },
                  ]}
                />
              ) : null}
            </>
          ) : null}
        </>
      ) : null;
    },
    panel:
      panel && result ? (
        <OcrTextPanel
          blocks={result.blocks}
          source={result.source}
          cached={result.cached}
          onExit={() => {
            setResultsMenu(null);
            setPanel(false);
            setResult(null);
          }}
        />
      ) : null,
  };
}
