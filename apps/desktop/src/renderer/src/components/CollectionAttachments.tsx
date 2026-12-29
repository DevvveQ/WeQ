import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import {
  AlertTriangle,
  Check,
  Download,
  FileText,
  Film,
  FolderOpen,
  Image as ImageIcon,
  Loader2,
  Music,
  Package,
  RefreshCw,
  X,
} from 'lucide-react';
import type { CollectionDisplayMediaItem } from '@weq/service';
import { client } from '../trpc/client';
import { accountGatewayPath } from '../lib/accountGateway';
import { isRemoteClient } from '../lib/remoteClient';
import { collectionImageUrl } from '../lib/resourceUrl';
import { IS_WEB } from '../lib/target.shared';
import { CollectionImage } from './CollectionImage';
import { openMediaPreview } from './mediaPreviewStore.shared';
import { NumericText } from './NumericText';
import { useToastApi } from './Toast.shared';

export interface CollectionAttachmentsProps {
  cid: string;
  /** 详情正文变化时刷新清单（如未缓存详情同步完成后补齐附件）。 */
  contentRevision: string;
  archiveTitle?: string;
  networkEnabled: boolean;
  detailPending: boolean;
  detailError: string | null;
  onRetryDetail?: () => void;
}

interface AttachmentRowState {
  status: 'idle' | 'saving' | 'cancelling' | 'saved' | 'error';
  error: string | null;
  revealToken: string | null;
  savedName: string | null;
  bytes: number | null;
  role: 'original' | 'preview' | 'unverified' | null;
  integrityWarning: boolean;
  integrityDetail: string | null;
  cached: boolean;
}

interface BatchSaveState {
  running: boolean;
  done: number;
  total: number;
  saved: number;
  failed: number;
  cancelling: boolean;
  cancelled: boolean;
  dirRevealToken: string | null;
}

let mediaRequestSeq = 0;
function nextMediaRequestId(prefix: string): string {
  mediaRequestSeq += 1;
  return `${prefix}-${Date.now()}-${mediaRequestSeq}-${Math.random().toString(36).slice(2, 8)}`;
}

const KIND_TEXT: Record<CollectionDisplayMediaItem['kind'], string> = {
  image: '图片',
  video: '视频',
  audio: '语音',
  file: '文件',
};

function formatBytes(bytes: number | null): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value >= 10 || index === 0 ? Math.round(value) : value.toFixed(1)} ${units[index]}`;
}

function isCancelError(error: unknown, userInitiated = false): boolean {
  if (error instanceof Error && error.name === 'AbortError') return true;
  const text = error instanceof Error ? error.message : String(error ?? '');
  if (/已取消/.test(text)) return true;
  return userInitiated && /cancel|abort/i.test(text);
}

export function mediaErrorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error ?? '');
  if (isCancelError(error)) return '已取消下载';
  if (/安全模式/.test(text)) return '当前处于安全模式，已暂停在线下载';
  if (/完全离线模式/.test(text)) return '当前未启用 QQ 在线能力，无法下载云端附件';
  if (/QQ 能力档位|未启用 QQ 在线能力|在线能力已关闭|pt_login/i.test(text)) return text;
  if (/需要先登录|未登录 QQ|QQ 未在线|qqPid|no online qq/i.test(text)) {
    return '需要当前账号在本机 QQ 在线才能下载该附件';
  }
  return text || '附件下载失败';
}

function triggerBrowserDownload(url: string, name: string): void {
  const href = url.startsWith('/_download/') ? accountGatewayPath(url) : url;
  const link = document.createElement('a');
  link.href = href;
  link.download = name;
  document.body.appendChild(link);
  link.click();
  link.remove();
}

function kindThumbIcon(kind: CollectionDisplayMediaItem['kind']): ReactElement {
  switch (kind) {
    case 'image':
      return <ImageIcon size={17} strokeWidth={1.7} aria-hidden />;
    case 'video':
      return <Film size={17} strokeWidth={1.7} aria-hidden />;
    case 'audio':
      return <Music size={17} strokeWidth={1.7} aria-hidden />;
    default:
      return <FileText size={17} strokeWidth={1.7} aria-hidden />;
  }
}

export function CollectionAttachments({
  cid,
  contentRevision,
  archiveTitle,
  networkEnabled,
  detailPending,
  detailError,
  onRetryDetail,
}: CollectionAttachmentsProps): ReactElement | null {
  const toast = useToastApi();
  const [items, setItems] = useState<CollectionDisplayMediaItem[]>([]);
  const [loadedCid, setLoadedCid] = useState<string | null>(null);
  const [rowStates, setRowStates] = useState<Record<string, AttachmentRowState>>({});
  const [batch, setBatch] = useState<BatchSaveState | null>(null);
  const [batchError, setBatchError] = useState<string | null>(null);
  const [pickingDir, setPickingDir] = useState(false);

  const activeCidRef = useRef(cid);
  const sessionGenRef = useRef(0);
  const pickingDirRef = useRef(false);
  const activeRequests = useRef(new Map<string, string>());
  const userCancelledRequests = useRef(new Set<string>());
  const batchRun = useRef<{ cancelled: boolean; activeRequestId: string | null } | null>(null);

  const cancelAllInFlight = useCallback(() => {
    const currentBatch = batchRun.current;
    if (currentBatch) {
      currentBatch.cancelled = true;
      if (currentBatch.activeRequestId) {
        userCancelledRequests.current.add(currentBatch.activeRequestId);
        void client.account.cancelCollectionMedia
          ?.mutate?.({ requestId: currentBatch.activeRequestId })
          .catch(() => {});
      }
      batchRun.current = null;
    }
    for (const requestId of activeRequests.current.values()) {
      userCancelledRequests.current.add(requestId);
      void client.account.cancelCollectionMedia?.mutate?.({ requestId }).catch(() => {});
    }
    activeRequests.current.clear();
    pickingDirRef.current = false;
  }, []);

  useEffect(() => {
    const cidChanged = activeCidRef.current !== cid;
    if (cidChanged) {
      sessionGenRef.current += 1;
      cancelAllInFlight();
      activeCidRef.current = cid;
      setItems([]);
      setLoadedCid(null);
      setRowStates({});
      setBatch(null);
      setBatchError(null);
      setPickingDir(false);
    }

    const requestGen = sessionGenRef.current;
    const mediaEndpoint = client.account.listCollectionMedia;
    if (!mediaEndpoint?.query) {
      setItems([]);
      setLoadedCid(cid);
      return;
    }

    let cancelled = false;
    void Promise.resolve(mediaEndpoint.query({ cid }))
      .then((list) => {
        if (cancelled || sessionGenRef.current !== requestGen) return;
        const nextItems = Array.isArray(list) ? list : [];
        setItems(nextItems);
        setRowStates((previous) => {
          let migrated = false;
          const next = { ...previous };
          for (const item of nextItems) {
            if (next[item.id] || !item.aliasIds?.length) continue;
            const matchedAlias = item.aliasIds.find((alias) => Boolean(next[alias]));
            if (matchedAlias) {
              next[item.id] = next[matchedAlias]!;
              delete next[matchedAlias];
              const inFlight = activeRequests.current.get(matchedAlias);
              if (inFlight) {
                activeRequests.current.delete(matchedAlias);
                activeRequests.current.set(item.id, inFlight);
              }
              migrated = true;
            }
          }
          return migrated ? next : previous;
        });
        setLoadedCid(cid);
      })
      .catch(() => {
        if (cancelled || sessionGenRef.current !== requestGen) return;
        setLoadedCid(cid);
      });

    return () => {
      cancelled = true;
    };
  }, [cid, contentRevision, cancelAllInFlight]);

  useEffect(() => {
    return () => {
      sessionGenRef.current += 1;
      cancelAllInFlight();
    };
  }, [cancelAllInFlight]);

  const previewItems = useMemo(
    () =>
      items
        .filter((item): item is CollectionDisplayMediaItem & { previewUri: string } =>
          Boolean(item.kind === 'image' && item.previewUri),
        )
        .map((item) => {
          const src = collectionImageUrl(item.previewUri);
          return {
            id: item.id,
            preview: { key: `${src}#${item.id}`, kind: 'image' as const, src, title: item.name },
          };
        }),
    [items],
  );

  const previewIndexById = useMemo(
    () => new Map(previewItems.map((entry, index) => [entry.id, index])),
    [previewItems],
  );

  const patchRow = (
    id: string,
    updater: (current: AttachmentRowState) => AttachmentRowState,
  ): void => {
    setRowStates((previous) => {
      const current: AttachmentRowState = previous[id] ?? {
        status: 'idle',
        error: null,
        revealToken: null,
        savedName: null,
        bytes: null,
        role: null,
        integrityWarning: false,
        integrityDetail: null,
        cached: false,
      };
      return { ...previous, [id]: updater(current) };
    });
  };

  const isItemCached = (item: CollectionDisplayMediaItem): boolean =>
    Boolean(item.cached || rowStates[item.id]?.cached);

  const isItemBlockedOffline = (item: CollectionDisplayMediaItem): boolean => {
    if (isItemCached(item)) return false;
    if (typeof item.onlineQqBlocked === 'boolean') return item.onlineQqBlocked;
    return Boolean(item.needsOnlineQq && !networkEnabled);
  };

  const runnableItems = useMemo(
    () =>
      items.filter((item) => {
        const cached = Boolean(item.cached || rowStates[item.id]?.cached);
        const blocked =
          !cached &&
          (typeof item.onlineQqBlocked === 'boolean'
            ? item.onlineQqBlocked
            : Boolean(item.needsOnlineQq && !networkEnabled));
        return item.available && !blocked;
      }),
    [items, rowStates, networkEnabled],
  );

  const hasSingleInFlight = useMemo(
    () =>
      !batch?.running &&
      Object.values(rowStates).some(
        (row) => row.status === 'saving' || row.status === 'cancelling',
      ),
    [batch?.running, rowStates],
  );

  const saveSingle = async (item: CollectionDisplayMediaItem): Promise<void> => {
    if (activeRequests.current.has(item.id) || batchRun.current || pickingDirRef.current) return;
    const runGen = sessionGenRef.current;
    const requestId = nextMediaRequestId('collection-media-item');
    activeRequests.current.set(item.id, requestId);
    setBatchError(null);
    patchRow(item.id, (current) => ({
      ...current,
      status: 'saving',
      error: null,
    }));
    try {
      const result = await client.account.saveCollectionMediaItem.mutate({
        cid,
        id: item.id,
        requestId,
        fallbackName: item.name,
      });
      if (sessionGenRef.current !== runGen) return;
      if (result.cancelled) {
        patchRow(item.id, (current) => ({
          ...current,
          status: current.revealToken ? 'saved' : 'idle',
          error: null,
        }));
        return;
      }
      if (result.downloadUrl) {
        triggerBrowserDownload(result.downloadUrl, result.name);
      }
      patchRow(item.id, (current) => ({
        ...current,
        status: 'saved',
        error: null,
        revealToken: result.revealToken ?? current.revealToken,
        savedName: result.name,
        bytes: result.bytes || current.bytes,
        role: result.role,
        integrityWarning: result.integrityWarning,
        integrityDetail: result.integrityDetail,
        cached: true,
      }));
      if (!IS_WEB) {
        toast.push({
          tone: result.integrityWarning ? 'warning' : 'success',
          title: '附件已保存',
          detail: result.name,
        });
      }
    } catch (error) {
      if (sessionGenRef.current !== runGen) return;
      const userCancelled = userCancelledRequests.current.has(requestId);
      const cancelled = isCancelError(error, userCancelled);
      patchRow(item.id, (current) => ({
        ...current,
        status: cancelled ? (current.revealToken ? 'saved' : 'idle') : 'error',
        error: cancelled ? null : mediaErrorText(error),
      }));
    } finally {
      userCancelledRequests.current.delete(requestId);
      for (const [key, activeId] of activeRequests.current) {
        if (activeId === requestId) activeRequests.current.delete(key);
      }
    }
  };

  const cancelSingle = (id: string): void => {
    const requestId = activeRequests.current.get(id);
    if (!requestId) return;
    userCancelledRequests.current.add(requestId);
    patchRow(id, (current) => ({ ...current, status: 'cancelling' }));
    void client.account.cancelCollectionMedia?.mutate?.({ requestId }).catch(() => {});
  };

  const revealSaved = async (token: string): Promise<void> => {
    try {
      await client.account.revealSavedCollectionMedia.mutate({ token });
    } catch (error) {
      toast.push({
        tone: 'error',
        title: '无法打开保存位置',
        detail: mediaErrorText(error),
      });
    }
  };

  const saveAll = async (): Promise<void> => {
    if (
      batchRun.current ||
      pickingDirRef.current ||
      activeRequests.current.size > 0 ||
      runnableItems.length === 0
    ) {
      return;
    }
    const runGen = sessionGenRef.current;
    setBatchError(null);

    let dirToken: string | undefined;
    let dirRevealToken: string | null = null;
    if (!IS_WEB) {
      pickingDirRef.current = true;
      setPickingDir(true);
      try {
        const picked = await client.account.pickCollectionMediaSaveDirectory.mutate();
        if (sessionGenRef.current !== runGen || !picked) return;
        dirToken = picked.dirToken;
        dirRevealToken = picked.revealToken;
      } catch (error) {
        if (sessionGenRef.current === runGen) setBatchError(mediaErrorText(error));
        return;
      } finally {
        pickingDirRef.current = false;
        if (sessionGenRef.current === runGen) setPickingDir(false);
      }
    }

    const targets = runnableItems;
    const run = { cancelled: false, activeRequestId: null as string | null };
    batchRun.current = run;
    setBatch({
      running: true,
      done: 0,
      total: targets.length,
      saved: 0,
      failed: 0,
      cancelling: false,
      cancelled: false,
      dirRevealToken,
    });

    let done = 0;
    let saved = 0;
    let failed = 0;
    let archiveFailed = false;
    const preparedForArchive: Array<{ id: string; fallbackName?: string }> = [];

    try {
      for (const item of targets) {
        if (run.cancelled || sessionGenRef.current !== runGen) break;
        const requestId = nextMediaRequestId('collection-media-batch');
        run.activeRequestId = requestId;
        patchRow(item.id, (current) => ({ ...current, status: 'saving', error: null }));
        try {
          const result = await client.account.saveCollectionMediaItem.mutate({
            cid,
            id: item.id,
            requestId,
            fallbackName: item.name,
            ...(IS_WEB ? { prepareOnly: true } : { dirToken }),
          });
          if (sessionGenRef.current !== runGen) break;
          if (!result.cancelled) {
            saved += 1;
            if (IS_WEB) preparedForArchive.push({ id: item.id, fallbackName: item.name });
            patchRow(item.id, (current) => ({
              ...current,
              status: IS_WEB ? 'idle' : 'saved',
              error: null,
              revealToken: result.revealToken ?? current.revealToken,
              savedName: result.name,
              bytes: result.bytes || current.bytes,
              role: result.role,
              integrityWarning: result.integrityWarning,
              integrityDetail: result.integrityDetail,
              cached: true,
            }));
          }
        } catch (error) {
          if (sessionGenRef.current !== runGen) break;
          const userCancelled = userCancelledRequests.current.has(requestId);
          if (run.cancelled || isCancelError(error, userCancelled)) {
            patchRow(item.id, (current) => ({
              ...current,
              status: current.revealToken ? 'saved' : 'idle',
              error: null,
            }));
            break;
          }
          failed += 1;
          patchRow(item.id, (current) => ({
            ...current,
            status: 'error',
            error: mediaErrorText(error),
          }));
        } finally {
          userCancelledRequests.current.delete(requestId);
          if (run.activeRequestId === requestId) run.activeRequestId = null;
        }
        done += 1;
        setBatch((current) =>
          current
            ? {
                ...current,
                done,
                saved,
                failed,
              }
            : current,
        );
      }

      if (
        IS_WEB &&
        !run.cancelled &&
        sessionGenRef.current === runGen &&
        preparedForArchive.length > 0
      ) {
        try {
          const archive = await client.account.archiveCollectionMedia.mutate({
            cid,
            items: preparedForArchive,
            archiveName: archiveTitle,
          });
          if (run.cancelled || sessionGenRef.current !== runGen) return;
          triggerBrowserDownload(archive.downloadUrl, archive.name);
          for (const entry of preparedForArchive) {
            patchRow(entry.id, (current) => ({ ...current, status: 'saved', cached: true }));
          }
        } catch (error) {
          archiveFailed = true;
          if (sessionGenRef.current === runGen) setBatchError(mediaErrorText(error));
        }
      }
    } finally {
      if (batchRun.current === run) batchRun.current = null;
      if (sessionGenRef.current === runGen) {
        setBatch((current) =>
          current
            ? {
                ...current,
                running: false,
                done,
                saved,
                failed,
                cancelling: false,
                cancelled: run.cancelled,
              }
            : null,
        );
        if (run.cancelled) {
          if (saved > 0) {
            toast.push({
              tone: 'info',
              title: IS_WEB ? '已停止打包下载' : '已停止保存附件',
              detail: IS_WEB ? `已缓存前 ${saved} 个附件，可单独下载` : `已保存前 ${saved} 个附件`,
            });
          }
        } else if (!archiveFailed && saved > 0 && failed === 0) {
          toast.push({
            tone: 'success',
            title: IS_WEB ? '附件已开始打包下载' : `已保存 ${saved} 个附件`,
          });
        } else if (!archiveFailed && saved > 0 && failed > 0) {
          toast.push({
            tone: 'warning',
            title: IS_WEB ? `已打包 ${saved} 个附件` : `已保存 ${saved}/${targets.length} 个附件`,
            detail: `${failed} 个失败，可在下方单独重试`,
          });
        }
      }
    }
  };

  const cancelBatch = (): void => {
    const run = batchRun.current;
    if (!run || run.cancelled) return;
    run.cancelled = true;
    setBatch((current) => (current ? { ...current, cancelling: true, cancelled: true } : current));
    if (run.activeRequestId) {
      userCancelledRequests.current.add(run.activeRequestId);
      void client.account.cancelCollectionMedia
        ?.mutate?.({ requestId: run.activeRequestId })
        .catch(() => {});
    }
  };

  if (loadedCid !== cid || items.length === 0) return null;

  const singleActionLabel = IS_WEB ? (isRemoteClient() ? '下载到设备' : '下载') : '保存';
  const batchActionLabel = IS_WEB ? '打包下载' : '全部保存';
  const batchDisabledReason = detailPending
    ? '正在同步收藏详情'
    : pickingDir
      ? '正在选择保存位置'
      : runnableItems.length === 0
        ? items.some((item) => isItemBlockedOffline(item))
          ? '需要当前账号在本机 QQ 在线才能下载'
          : '暂无可下载的附件'
        : undefined;

  return (
    <section className="weq-col-attachments" aria-label="收藏附件">
      <header className="weq-col-attachments-head">
        <h3 className="weq-col-attachments-title">
          附件
          <span className="weq-col-attachments-count">
            <NumericText>{String(items.length)}</NumericText>
          </span>
        </h3>
        <div className="weq-col-attachments-actions">
          {!IS_WEB && batch && !batch.running && batch.saved > 0 && batch.dirRevealToken ? (
            <button
              type="button"
              className="weq-set-btn weq-col-attachment-btn"
              onClick={() => void revealSaved(batch.dirRevealToken!)}
            >
              <FolderOpen size={14} aria-hidden />
              打开保存文件夹
            </button>
          ) : null}
          {items.length >= 2 ? (
            batch?.running ? (
              <button
                type="button"
                className="weq-collection-action-btn is-syncing"
                disabled={batch.cancelling}
                title={batch.cancelling ? '正在停止' : '停止批量保存'}
                onClick={cancelBatch}
              >
                <Loader2 size={14} className="weq-spin" aria-hidden />
                <NumericText>{`${batch.done}/${batch.total}`}</NumericText>
                <span>{batch.cancelling ? '正在停止' : '停止'}</span>
              </button>
            ) : (
              <button
                type="button"
                className="weq-set-btn weq-col-attachment-btn"
                disabled={Boolean(batchDisabledReason) || hasSingleInFlight}
                title={batchDisabledReason ?? batchActionLabel}
                onClick={() => void saveAll()}
              >
                {IS_WEB ? <Package size={14} aria-hidden /> : <Download size={14} aria-hidden />}
                {batchActionLabel}
              </button>
            )
          ) : null}
        </div>
      </header>

      {detailError ? (
        <div className="weq-col-attachments-notice" role="status">
          <span>完整详情未同步，附件列表可能不完整</span>
          {onRetryDetail ? (
            <button
              type="button"
              className="weq-col-attachments-notice-btn"
              disabled={detailPending || Boolean(batch?.running)}
              onClick={onRetryDetail}
            >
              <RefreshCw size={12} aria-hidden />
              重试读取详情
            </button>
          ) : null}
        </div>
      ) : null}

      {batchError ? (
        <p className="weq-col-attachments-error" role="alert">
          {batchError}
        </p>
      ) : null}

      <ul className="weq-col-attachment-list">
        {items.map((item) => {
          const row = rowStates[item.id];
          const status = row?.status ?? 'idle';
          const cached = isItemCached(item);
          const blockedOffline = isItemBlockedOffline(item);
          const bytes = row?.bytes ?? item.bytes;
          const role = row?.role ?? item.role;
          const integrityWarning = row?.integrityWarning ?? item.integrityWarning;
          const integrityDetail = row?.integrityDetail ?? item.integrityDetail;
          const displayName = row?.savedName ?? item.name;
          const previewIndex = previewIndexById.get(item.id);
          const metaParts = [KIND_TEXT[item.kind], formatBytes(bytes)].filter(Boolean);

          const disabledReason = !item.available
            ? '暂无可用下载地址'
            : blockedOffline
              ? '需要本机 QQ 在线后下载'
              : pickingDir
                ? '正在选择保存位置'
                : batch?.running && status !== 'saving'
                  ? '正在批量处理附件'
                  : undefined;

          return (
            <li
              key={item.id}
              className={`weq-col-attachment-row${status === 'error' ? ' is-error' : ''}`}
            >
              <div className="weq-col-attachment-main">
                {item.kind === 'image' && item.previewUri ? (
                  <button
                    type="button"
                    className="weq-col-attachment-thumb is-image"
                    title="查看大图"
                    aria-label={`查看大图 ${displayName}`}
                    onClick={() =>
                      openMediaPreview({
                        items: previewItems.map((entry) => entry.preview),
                        initialIndex: previewIndex ?? 0,
                      })
                    }
                  >
                    <CollectionImage originalSrc={item.previewUri} alt="" loading="lazy" />
                  </button>
                ) : (
                  <span className="weq-col-attachment-thumb" aria-hidden>
                    {kindThumbIcon(item.kind)}
                  </span>
                )}
                <div className="weq-col-attachment-info">
                  <span
                    className="weq-col-attachment-name"
                    title={displayName}
                    data-privacy-sensitive
                  >
                    {displayName}
                  </span>
                  <div className="weq-col-attachment-sub">
                    {metaParts.length > 0 ? (
                      <span>
                        <NumericText>{metaParts.join(' · ')}</NumericText>
                      </span>
                    ) : null}
                    {status === 'saved' ? (
                      <span className="weq-col-attachment-state is-success">
                        <Check size={12} aria-hidden />
                        {IS_WEB ? '已开始下载' : '已保存'}
                      </span>
                    ) : cached ? (
                      <span className="weq-col-attachment-state">本地已缓存</span>
                    ) : null}
                    {role === 'preview' ? (
                      <span className="weq-col-attachment-state">仅预览图</span>
                    ) : null}
                    {integrityWarning ? (
                      <span
                        className="weq-col-attachment-state is-warning"
                        title={integrityDetail ?? undefined}
                      >
                        <AlertTriangle size={12} aria-hidden />
                        文件可能不完整
                      </span>
                    ) : null}
                    {!item.available ? (
                      <span className="weq-col-attachment-state">暂无可用下载地址</span>
                    ) : blockedOffline ? (
                      <span className="weq-col-attachment-state">需本机 QQ 在线</span>
                    ) : null}
                  </div>
                  {status === 'error' && row?.error ? (
                    <p className="weq-col-attachment-row-error" role="alert">
                      {row.error}
                    </p>
                  ) : null}
                </div>
              </div>

              <div className="weq-col-attachment-ops">
                {status === 'saving' || status === 'cancelling' ? (
                  <button
                    type="button"
                    className="weq-set-btn weq-col-attachment-btn"
                    disabled={status === 'cancelling' || Boolean(batch?.running)}
                    title={status === 'cancelling' ? '正在取消' : '取消下载'}
                    onClick={() => cancelSingle(item.id)}
                  >
                    <Loader2 size={13} className="weq-spin" aria-hidden />
                    <span>
                      {status === 'cancelling' ? '取消中' : batch?.running ? '处理中' : '取消'}
                    </span>
                    {!batch?.running && status !== 'cancelling' ? (
                      <X size={12} aria-hidden />
                    ) : null}
                  </button>
                ) : (
                  <>
                    {!IS_WEB && row?.revealToken ? (
                      <button
                        type="button"
                        className="weq-set-btn weq-col-attachment-btn"
                        title="在文件夹中显示已保存的文件"
                        onClick={() => void revealSaved(row.revealToken!)}
                      >
                        <FolderOpen size={13} aria-hidden />
                        显示文件
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="weq-set-btn weq-col-attachment-btn"
                      disabled={Boolean(disabledReason)}
                      title={disabledReason ?? (status === 'error' ? '重试' : singleActionLabel)}
                      aria-label={`${status === 'error' ? '重试保存' : singleActionLabel} ${displayName}`}
                      onClick={() => void saveSingle(item)}
                    >
                      {status === 'error' ? (
                        <RefreshCw size={13} aria-hidden />
                      ) : (
                        <Download size={13} aria-hidden />
                      )}
                      {status === 'error' ? '重试' : singleActionLabel}
                    </button>
                  </>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
