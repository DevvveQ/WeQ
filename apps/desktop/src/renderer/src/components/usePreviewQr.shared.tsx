import { useEffect, useRef, useState } from 'react';
import { Loader2, QrCode } from 'lucide-react';
import type { QrDecodeResult } from '../../../shared/qr_decode';
import { getCachedQrResult, scanImageQrCodes } from '../lib/qrImageScan';
import { ToolbarLabel } from './CompactToolbar';
import { useDialog } from './Dialog.shared';
import { QrResultPanel } from './QrResultPanel';
import { useToastApi } from './Toast.shared';

export interface PreviewQrOriginalFallback {
  sizeLabel: string;
  dataSaver: boolean;
  downloading: boolean;
  loadOriginal: () => Promise<string | null>;
}

type AutoScanState = 'idle' | 'scanning' | 'hit' | 'empty' | 'skipped' | 'error';

/** 每次预览独立持有二维码识别状态，打开大图时静默探测本地像素，命中才突出显示入口。 */
export function usePreviewQr(
  src: string,
  getImage: () => HTMLImageElement | null,
  ownerDocument: Document,
  options?: {
    itemKey?: string;
    originalFallback?: PreviewQrOriginalFallback;
    ready?: boolean;
  },
) {
  const notificationToast = useToastApi();
  const [result, setResult] = useState<QrDecodeResult | null>(() =>
    src ? getCachedQrResult(src, true) : null,
  );
  const [autoState, setAutoState] = useState<AutoScanState>(() => {
    if (!src) return 'idle';
    const cached = getCachedQrResult(src, true);
    if (!cached) return 'idle';
    return cached.codes.length > 0 ? 'hit' : 'empty';
  });
  const [busyStage, setBusyStage] = useState<'scanning' | 'downloading' | null>(null);
  const [panel, setPanel] = useState(false);
  const generation = useRef(0);
  const busy = busyStage !== null;
  const resetKey = options?.itemKey ?? src;
  const ready = options?.ready ?? true;
  const hasFallback = Boolean(options?.originalFallback);

  useEffect(() => {
    generation.current += 1;
    const cached = src ? getCachedQrResult(src, true) : null;
    setResult(cached);
    setAutoState(cached ? (cached.codes.length > 0 ? 'hit' : 'empty') : 'idle');
    setBusyStage(null);
    setPanel(false);
    return () => {
      generation.current += 1;
    };
  }, [resetKey, src]);

  useEffect(() => {
    if (!ready || !src) return;
    const cached = getCachedQrResult(src, true);
    if (cached) {
      setResult(cached);
      setAutoState(cached.codes.length > 0 ? 'hit' : 'empty');
      return;
    }
    const request = ++generation.current;
    setAutoState('scanning');
    void scanImageQrCodes({
      src,
      localOnly: true,
      previewImage: getImage(),
      ownerDocument,
    })
      .then((value) => {
        if (request !== generation.current) return;
        if (value.skipped) {
          setAutoState('skipped');
          return;
        }
        setResult(value);
        setAutoState(value.codes.length > 0 ? 'hit' : 'empty');
      })
      .catch(() => {
        if (request !== generation.current) return;
        setAutoState('error');
      });
  }, [ready, src, resetKey, getImage, ownerDocument]);

  async function run() {
    if (busy || !src) return;
    if (result && result.codes.length > 0) {
      setPanel(true);
      return;
    }
    const request = ++generation.current;
    setBusyStage('scanning');
    try {
      // 如果本地自动探测已确认当前图无码（且非 skipped），点按钮直接进入原图回退，避免重复扫缩略图。
      let value: QrDecodeResult;
      if (autoState === 'empty' && result && options?.originalFallback) {
        value = result;
      } else {
        value = await scanImageQrCodes({
          src,
          previewImage: getImage(),
          ownerDocument,
        });
        if (request !== generation.current) return;
      }
      const fallback = options?.originalFallback;
      if (!value.codes.length && fallback) {
        if (fallback.dataSaver && !fallback.downloading) {
          setBusyStage(null);
          const confirmed = await useDialog
            .getState()
            .confirm(
              '下载原图以识别二维码？',
              `缩略图未识别到二维码。当前已开启省流量模式，是否下载原图${fallback.sizeLabel}后继续识别？`,
              {
                tone: 'info',
                okLabel: '下载原图并识别',
                cancelLabel: '取消',
                ownerDocument,
              },
            );
          if (request !== generation.current) return;
          if (!confirmed) {
            setResult(value);
            setAutoState('empty');
            setPanel(false);
            return;
          }
        }
        setBusyStage('downloading');
        const originalSrc = await fallback.loadOriginal();
        if (request !== generation.current) return;
        if (!originalSrc) throw new Error('原图下载失败，无法识别二维码');
        setBusyStage('scanning');
        value = await scanImageQrCodes({
          src: originalSrc,
          previewImage: getImage(),
          ownerDocument,
        });
        if (request !== generation.current) return;
      }
      setResult(value);
      setAutoState(value.codes.length > 0 ? 'hit' : 'empty');
      if (!value.codes.length) {
        setPanel(false);
        notificationToast.push({
          tone: 'info',
          durationKind: 'success',
          title: '未识别到二维码',
        });
        return;
      }
      setPanel(true);
    } catch (error) {
      if (request === generation.current) {
        notificationToast.push({
          tone: 'error',
          title: '二维码识别失败',
          message: error instanceof Error ? error.message : String(error),
        });
      }
    } finally {
      if (request === generation.current) setBusyStage(null);
    }
  }

  return {
    overlay(width: number, height: number) {
      if (
        !result?.codes.length ||
        !panel ||
        !width ||
        !height ||
        !result.imageWidth ||
        !result.imageHeight
      ) {
        return null;
      }
      const sx = width / result.imageWidth;
      const sy = height / result.imageHeight;
      return (
        <div className="weq-qr-overlay" aria-hidden="true">
          {result.codes.map((code, index) => (
            <span
              className="weq-qr-box"
              key={`${code.bounds.x}:${code.bounds.y}:${code.bounds.width}:${code.bounds.height}:${code.data}`}
              style={{
                left: code.bounds.x * sx,
                top: code.bounds.y * sy,
                width: Math.max(12, code.bounds.width * sx),
                height: Math.max(12, code.bounds.height * sy),
              }}
            >
              {result.codes.length > 1 ? (
                <span className="weq-qr-box-index weq-number weq-number-inherit">{index + 1}</span>
              ) : null}
            </span>
          ))}
        </div>
      );
    },
    busy: busy ? (
      <div className="weq-ocr-busy" role="status">
        <Loader2 className="weq-spin" />
        <span>{busyStage === 'downloading' ? '正在下载原图并识别二维码…' : '正在识别二维码…'}</span>
      </div>
    ) : null,
    controls(isReady: boolean) {
      const hasResult = Boolean(result?.codes.length);
      // 完整图片自动探测确认无码后隐藏入口，避免常规照片到处挂着无用按钮；
      // 缩略图无码时保留低干扰的「原图识码」入口；未缓存/加载中不闪烁。
      if (!busy && !hasResult) {
        if (!isReady || !src) return null;
        if (autoState === 'empty' && !hasFallback) return null;
        if (autoState === 'idle' || autoState === 'scanning') return null;
      }
      const isThumbRetry = !busy && !hasResult && autoState === 'empty' && hasFallback;
      const isSubtle = !busy && !hasResult && (isThumbRetry || autoState === 'skipped');
      const count = result?.codes.length ?? 0;
      const label = hasResult
        ? count > 1
          ? `二维码 ${count}`
          : '二维码'
        : isThumbRetry
          ? '原图识码'
          : '识别二维码';
      const title = hasResult
        ? `已识别到 ${count} 个二维码/条码，点击查看`
        : isThumbRetry
          ? '缩略图未发现二维码，点击可下载原图重试识别'
          : '识别图片中的二维码或条码';
      return (
        <button
          className={`weq-lightbox-action${hasResult ? ' is-detected' : isSubtle ? ' is-subtle' : ''}`}
          type="button"
          title={title}
          aria-label={hasResult ? '查看二维码结果' : '识别二维码'}
          aria-pressed={hasResult && panel ? true : undefined}
          disabled={!isReady || busy || !src}
          onClick={() => void run()}
        >
          {busy ? <Loader2 className="weq-spin" size={15} /> : <QrCode size={15} aria-hidden />}
          <ToolbarLabel>{label}</ToolbarLabel>
        </button>
      );
    },
    panel:
      panel && result && result.codes.length > 0 ? (
        <QrResultPanel
          codes={result.codes}
          onClose={() => {
            setPanel(false);
          }}
        />
      ) : null,
  };
}
