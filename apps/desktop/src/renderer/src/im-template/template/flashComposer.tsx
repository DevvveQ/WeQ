import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  FolderPlus,
  FilePlus2,
  ImageOff,
  ImagePlus,
  Loader2,
  SendHorizontal,
  X,
  Zap,
} from 'lucide-react';
import { useTabActive } from '../../components/RetainedTabs.shared';
import { useSurfaceRemovalFade } from '../../hooks/useSurfaceRemovalFade';
import { NumericText } from '../../components/NumericText';
import { OverlayLayerContext, useOverlayLayerScope } from '../../lib/overlayStack';
import { cn } from './classNames';
import { dataTransferHasFiles } from './composerMedia';
import { fileExtIcon } from '../../lib/groupFile';
import { fileIconUrl } from '../../lib/resourceUrl';
import { IS_WEB } from '../../lib/target.shared';
import { stageAccountFile } from '../../lib/accountFilePicker';
import { formatBytes } from '../../lib/format';
import {
  FLASH_TRANSFER_DEFAULT_VALIDITY_DAYS,
  FLASH_TRANSFER_MAX_FILES,
  FLASH_TRANSFER_VALIDITY_DAYS,
  type FlashTransferValidityDays,
} from '../../../../shared/flash_transfer';
import {
  type FlashDraftFile,
  type FlashCover,
  flashDescOf,
  composeFlashCover,
  resolveFlashDraftPaths,
} from './flashComposer.shared';

/** 交给应用层的闪传载荷。 */
export interface FlashSendPayload {
  files: FlashDraftFile[];
  /** fileset 标题（卡片名）；空串 = 让服务层按文件名 / 数量拼。 */
  name: string;
  /** 选中的单个文件夹根名；用户没填标题时作为默认标题（与 QQ 闪传文件夹一致）。 */
  defaultName?: string;
  /** 闪传有效期天数：14 / 90 / 180，缺省 14 天。 */
  validityDays: FlashTransferValidityDays;
  /**
   * 封面（`data:image/png;base64,…` 或 `data:image/jpeg;base64,…`）；空串 = 不带封面。
   * 默认封面是本地生成的 JPEG；自选封面在 1 MB 内使用原图，较大的图片转为缩略图。
   */
  coverDataUrl: string;
  previewDataUrl?: string;
}

/** 拖拽目录时 `File.webkitRelativePath` 为空，用它补回相对路径（含拖入的根文件夹名）。 */
const droppedRelativePaths = new WeakMap<File, string>();

function selectionPathOf(file: File): string | undefined {
  const path = file.webkitRelativePath || droppedRelativePaths.get(file) || '';
  return path ? path.replace(/\\/g, '/') : undefined;
}

/** 自选封面按文件头校验，兼容扩展名或 MIME 不准确的图片。 */
async function sniffCoverType(file: File): Promise<'png' | 'jpeg' | null> {
  const head = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  if (
    head.length >= 8 &&
    head[0] === 0x89 &&
    head[1] === 0x50 &&
    head[2] === 0x4e &&
    head[3] === 0x47 &&
    head[4] === 0x0d &&
    head[5] === 0x0a &&
    head[6] === 0x1a &&
    head[7] === 0x0a
  ) {
    return 'png';
  }
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
    return 'jpeg';
  }
  return null;
}

// ── 文件收集（拖拽 / 选择）─────────────────────────────────────────────────────

/**
 * 把一个 File 变成草稿文件。
 *
 * 路径走 `window.weq.pathForFile`（Electron `webUtils`）：闪传要主进程按**路径**读文件
 * （大文件不落内存），没有本机路径时，Web 端暂存文件，桌面端提示重新选择。
 */
async function toDraft(file: File): Promise<FlashDraftFile | null> {
  const relativePath = selectionPathOf(file);
  const path = window.weq?.pathForFile?.(file) ?? '';
  if (!path) {
    if (!IS_WEB) return null;
    const staged = await stageAccountFile(file);
    return {
      path: staged.path,
      name: staged.fileName,
      size: staged.size,
      ...(relativePath ? { relativePath } : {}),
    };
  }
  return {
    path,
    name: file.name || path.split(/[\\/]/).pop() || path,
    size: file.size ?? 0,
    ...(relativePath ? { relativePath } : {}),
  };
}

/** 递归展开拖进来的目录（`webkitGetAsEntry`）。 */
async function collectEntries(items: DataTransferItemList | null): Promise<File[]> {
  if (!items) return [];
  const roots: FileSystemEntry[] = [];
  for (let index = 0; index < items.length; index++) {
    const entry = items[index]?.webkitGetAsEntry?.();
    if (entry) roots.push(entry);
  }
  const directoryEntries = roots.filter(
    (entry): entry is FileSystemDirectoryEntry => entry.isDirectory,
  );
  // 没有目录就没有异步展开，直接同步拿 files（同步上下文里才能读 items）。
  if (directoryEntries.length === 0) {
    const files: File[] = [];
    for (let index = 0; index < items.length; index++) {
      const file = items[index]?.getAsFile?.();
      if (file) files.push(file);
    }
    return files;
  }

  const out: File[] = [];
  const readAll = async (reader: FileSystemDirectoryReader): Promise<FileSystemEntry[]> => {
    const batch: FileSystemEntry[] = [];
    // readEntries 一次最多回 100 条，要读到空为止。
    for (;;) {
      const chunk = await new Promise<FileSystemEntry[]>((resolve) => {
        reader.readEntries(resolve, () => resolve([]));
      });
      if (chunk.length === 0) return batch;
      batch.push(...chunk);
    }
  };
  const walk = async (entry: FileSystemEntry, dirPath: string): Promise<void> => {
    if (entry.isFile) {
      const file = await new Promise<File | null>((resolve) => {
        (entry as FileSystemFileEntry).file(resolve, () => resolve(null));
      });
      if (file) {
        if (dirPath) droppedRelativePaths.set(file, `${dirPath}/${file.name}`);
        out.push(file);
      }
      return;
    }
    if (entry.isDirectory) {
      const nextDir = dirPath ? `${dirPath}/${entry.name}` : entry.name;
      const children = await readAll((entry as FileSystemDirectoryEntry).createReader());
      for (const child of children) await walk(child, nextDir);
    }
  };
  for (const entry of roots) await walk(entry, '');
  return out;
}

function fileKey(file: File) {
  return (
    window.weq?.pathForFile?.(file) ||
    JSON.stringify([selectionPathOf(file), file.name, file.size, file.lastModified])
  );
}

export function FlashComposer({
  initialFiles,
  canSend,
  sendHint,
  onSend,
  onClose,
}: {
  initialFiles: File[];
  canSend: boolean;
  sendHint: string;
  onSend: (payload: FlashSendPayload) => Promise<void>;
  onClose: () => void;
}) {
  const [files, setFiles] = useState(initialFiles);
  const [name, setName] = useState('');
  const [validityDays, setValidityDays] = useState<FlashTransferValidityDays>(
    FLASH_TRANSFER_DEFAULT_VALIDITY_DAYS,
  );
  const [iconsOnly, setIconsOnly] = useState(false);
  const [custom, setCustom] = useState<string>();
  const [generated, setGenerated] = useState<{
    files: File[];
    iconsOnly: boolean;
    cover: FlashCover | null;
  }>();
  const [reading, setReading] = useState(false);
  const [sending, setSending] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [error, setError] = useState('');
  const filesInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const coverInput = useRef<HTMLInputElement>(null);
  const titleInput = useRef<HTMLInputElement>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const active = useTabActive();
  const { layer: zIndex, scope } = useOverlayLayerScope(active, { elementRef: dialog });
  useSurfaceRemovalFade(dialog, { enabled: active });
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    if (active) titleInput.current?.focus({ preventScroll: true });
    return () => {
      mounted.current = false;
    };
  }, [active]);

  const ready = generated?.files === files && generated.iconsOnly === iconsOnly;
  const cover = custom || (ready ? generated.cover?.url : undefined);
  const pending = reading || (!custom && !ready);
  const busy = reading || sending;
  const folderName = resolveFlashDraftPaths(
    files.map((file) => ({ relativePath: selectionPathOf(file) })),
  ).rootFolder;
  const title =
    folderName ||
    (files.length === 1 ? files[0]?.name : `${files[0]?.name} 等 ${files.length} 个文件`);
  useEffect(() => {
    if (custom || ready) return;
    const controller = new AbortController();
    void composeFlashCover(files, iconsOnly, controller.signal)
      .catch(() => null)
      .then((cover) => {
        if (!controller.signal.aborted) setGenerated({ files, iconsOnly, cover });
      });
    return () => controller.abort();
  }, [files, iconsOnly, custom, ready]);

  function appendFiles(picked: File[]) {
    if (!picked.length || busy) return;
    const seen = new Set(files.map(fileKey));
    const all = [...files];
    for (const file of picked) {
      const key = fileKey(file);
      if (!seen.has(key)) {
        seen.add(key);
        all.push(file);
      }
    }
    if (all.length > FLASH_TRANSFER_MAX_FILES) {
      setError(`每条闪传最多发送 ${FLASH_TRANSFER_MAX_FILES} 个文件。`);
      return;
    }
    setError('');
    setFiles(all);
  }

  async function replaceCover(file: File) {
    setReading(true);
    setError('');
    try {
      const type = await sniffCoverType(file);
      if (!type) throw new Error('请选用 PNG 或 JPEG 图片。');
      if (file.size > 1024 * 1024) {
        const scaled = await composeFlashCover([
          new File([file], file.name, { type: `image/${type}` }),
        ]);
        if (scaled?.kind !== '图片预览') throw new Error('无法读取这张封面。');
        setCustom(scaled.url);
      } else {
        const data = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result));
          reader.onerror = () => reject(new Error('无法读取这张封面。'));
          reader.onabort = reader.onerror;
          reader.readAsDataURL(file.slice(0, file.size, `image/${type}`));
        });
        setCustom(data);
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setReading(false);
    }
  }

  async function submit() {
    if (!canSend || sending || pending || !cover || !files.length) return;
    setSending(true);
    setError('');
    try {
      const rawDraft: FlashDraftFile[] = [];
      for (const file of files) {
        const item = await toDraft(file);
        if (!mounted.current) return;
        if (!item) throw new Error('无法读取文件，请重新选择。');
        rawDraft.push(item);
      }
      const { files: draft, rootFolder } = resolveFlashDraftPaths(rawDraft);
      const previewDataUrl =
        !custom && !iconsOnly && ready ? generated.cover?.previewDataUrl : undefined;
      await onSend({
        files: draft,
        name: name.trim(),
        ...(rootFolder ? { defaultName: rootFolder } : {}),
        validityDays,
        coverDataUrl: cover,
        ...(previewDataUrl ? { previewDataUrl } : {}),
      });
      if (mounted.current) onClose();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
      setSending(false);
    }
  }
  if (!active) return null;
  return createPortal(
    <div
      ref={dialog}
      className={cn('flash-lightbox', dragging && 'is-dragging')}
      style={{ zIndex }}
      role="dialog"
      aria-modal="true"
      aria-label="发送闪传"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !sending) onClose();
      }}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === 'Escape' && !event.nativeEvent.isComposing && !sending) {
          event.preventDefault();
          onClose();
        }
        if (
          event.key === 'Enter' &&
          event.target === titleInput.current &&
          !event.nativeEvent.isComposing
        ) {
          event.preventDefault();
          if (!event.repeat) void submit();
        }
        if (event.key === 'Tab') {
          const nodes = event.currentTarget.querySelectorAll<HTMLElement>(
            'button:not([disabled]),input:not([hidden]):not([disabled])',
          );
          const first = nodes[0],
            last = nodes[nodes.length - 1];
          if (event.shiftKey && event.target === first) {
            event.preventDefault();
            last?.focus();
          } else if (!event.shiftKey && event.target === last) {
            event.preventDefault();
            first?.focus();
          }
        }
      }}
      onDragOver={(event) => {
        event.stopPropagation();
        event.preventDefault();
        if (!busy && dataTransferHasFiles(event.dataTransfer)) {
          event.dataTransfer.dropEffect = 'copy';
          setDragging(true);
        }
      }}
      onDragLeave={(event) => {
        if (
          !(
            event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)
          )
        )
          setDragging(false);
      }}
      onDrop={(event) => {
        event.preventDefault();
        event.stopPropagation();
        setDragging(false);
        if (busy) return;
        const dropped = Array.from(event.dataTransfer.files);
        setReading(true);
        void collectEntries(event.dataTransfer.items)
          .then((items) => appendFiles(items.length ? items : dropped))
          .catch(() => setError('读取拖入的文件失败。'))
          .finally(() => setReading(false));
      }}
    >
      <OverlayLayerContext.Provider value={scope}>
        <div className="flash-lightbox-card">
          <header className="flash-lightbox-head">
            <Zap size={16} aria-hidden />
            <strong>QQ闪传</strong>
            <button
              className="flash-icon-button"
              type="button"
              aria-label="关闭闪传"
              disabled={sending}
              onClick={onClose}
            >
              <X size={17} />
            </button>
          </header>
          <div className="flash-lightbox-cover">
            {cover ? (
              <img alt="闪传封面预览" src={cover} />
            ) : pending ? (
              <Loader2 size={22} className="flash-spin" />
            ) : (
              <>
                <ImageOff size={22} strokeWidth={1.6} aria-hidden />
                <span>未能生成封面</span>
              </>
            )}
          </div>
          <div className="flash-lightbox-body">
            <div className="flash-cover-tools">
              <span>
                {pending
                  ? '正在处理…'
                  : !cover
                    ? null
                    : custom
                      ? '自选封面'
                      : generated?.cover?.kind}
              </span>
              <button type="button" disabled={busy} onClick={() => coverInput.current?.click()}>
                <ImagePlus size={14} />
                换封面
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setIconsOnly(!iconsOnly && !custom);
                  setCustom(undefined);
                  setError('');
                }}
              >
                {iconsOnly || custom ? '恢复默认' : '仅用图标'}
              </button>
            </div>
            <label className="flash-lightbox-row">
              <span className="flash-lightbox-label">标题</span>
              <input
                ref={titleInput}
                type="text"
                className="flash-lightbox-input"
                value={name}
                maxLength={120}
                placeholder={title}
                spellCheck={false}
                disabled={sending}
                onChange={(event) => setName(event.currentTarget.value)}
              />
            </label>
            <div className="flash-lightbox-row">
              <span className="flash-lightbox-label">有效期</span>
              <div className="flash-validity-options" role="group" aria-label="闪传有效期">
                {FLASH_TRANSFER_VALIDITY_DAYS.map((days) => (
                  <button
                    key={days}
                    type="button"
                    className={cn('flash-validity-option', validityDays === days && 'is-active')}
                    aria-pressed={validityDays === days}
                    disabled={busy}
                    onClick={() => setValidityDays(days)}
                  >
                    <NumericText>{days}</NumericText> 天
                  </button>
                ))}
              </div>
            </div>
            <div className="flash-lightbox-meta">
              <span>
                <NumericText>{flashDescOf(files, files.length, validityDays)}</NumericText>
              </span>
              <button type="button" disabled={busy} onClick={() => filesInput.current?.click()}>
                <FilePlus2 size={14} />
                加文件
              </button>
              <button type="button" disabled={busy} onClick={() => folderInput.current?.click()}>
                <FolderPlus size={14} />
                加文件夹
              </button>
            </div>
            <ul className="flash-lightbox-files">
              {files.map((file, index) => (
                <li key={fileKey(file)}>
                  <img src={fileIconUrl(fileExtIcon(file.name))} alt="" loading="lazy" />
                  <span title={file.name}>{file.name}</span>
                  <em>
                    <NumericText>{formatBytes(file.size)}</NumericText>
                  </em>
                  {files.length > 1 ? (
                    <button
                      type="button"
                      className="flash-icon-button"
                      disabled={busy}
                      aria-label={`移除 ${file.name}`}
                      onClick={() => {
                        setFiles(files.filter((_, i) => i !== index));
                        setError('');
                      }}
                    >
                      <X size={14} />
                    </button>
                  ) : null}
                </li>
              ))}
            </ul>
            {error ? (
              <span className="flash-error" role="alert">
                {error}
              </span>
            ) : null}
          </div>
          <div className="flash-lightbox-actions">
            <span>收件人可直接看到封面</span>
            <button type="button" className="flash-btn ghost" disabled={sending} onClick={onClose}>
              取消
            </button>
            <button
              type="button"
              className="flash-btn primary"
              title={canSend ? '发送闪传' : sendHint}
              disabled={sending || pending || !cover || !canSend}
              onClick={() => void submit()}
            >
              {sending ? (
                <Loader2 size={14} className="flash-spin" />
              ) : (
                <SendHorizontal size={14} />
              )}
              {sending ? '发送中…' : '发送'}
            </button>
          </div>
          <input
            type="file"
            ref={filesInput}
            multiple
            hidden
            onChange={(event) => {
              appendFiles(Array.from(event.currentTarget.files ?? []));
              event.currentTarget.value = '';
            }}
          />
          <input
            type="file"
            ref={folderInput}
            {...{ webkitdirectory: '' }}
            multiple
            hidden
            onChange={(event) => {
              appendFiles(Array.from(event.currentTarget.files ?? []));
              event.currentTarget.value = '';
            }}
          />
          <input
            type="file"
            ref={coverInput}
            accept="image/png,image/jpeg,.png,.jpg,.jpeg"
            hidden
            onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = '';
              if (file) void replaceCover(file);
            }}
          />
        </div>
      </OverlayLayerContext.Provider>
    </div>,
    document.body,
  );
}

export type { FlashDraftFile } from './flashComposer.shared';
