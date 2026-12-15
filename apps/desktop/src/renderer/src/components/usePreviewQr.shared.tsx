import { useEffect, useRef, useState } from 'react';
import { Loader2, QrCode } from 'lucide-react';
import type { QrDecodeResult } from '../../../shared/qr_decode';
import { scanImageQrCodes } from '../lib/qrImageScan';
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

/** 每次预览独立持有二维码识别状态，切换图片后作废未完成的识别。 */
export function usePreviewQr(
  src: string,
  getImage: () => HTMLImageElement | null,
  ownerDocument: Document,
  options?: {
    itemKey?: string;
    originalFallback?: PreviewQrOriginalFallback;
  },
) {
  const notificationToast = useToastApi();
  const [result, setResult] = useState<QrDecodeResult | null>(null);
  const [busyStage, setBusyStage] = useState<'scanning' | 'downloading' | null>(null);
  const [panel, setPanel] = useState(false);
  const generation = useRef(0);
  const busy = busyStage !== null;
  const resetKey = options?.itemKey ?? src;

  useEffect(() => {
    generation.current += 1;
    setResult(null);
    setBusyStage(null);
    setPanel(false);
    return () => {
      generation.current += 1;
    };
  }, [resetKey]);

  async function run() {
    if (busy || !src) return;
    if (result && result.codes.length > 0) {
      setPanel(true);
      return;
    }
    const request = ++generation.current;
    setBusyStage('scanning');
    try {
      let value = await scanImageQrCodes({
        src,
        previewImage: getImage(),
        ownerDocument,
      });
      if (request !== generation.current) return;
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
    controls(ready: boolean) {
      const hasResult = Boolean(result?.codes.length);
      return (
        <button
          className="weq-lightbox-action"
          type="button"
          title={hasResult ? '查看已识别的二维码' : '识别图片中的二维码'}
          aria-label={hasResult ? '查看二维码结果' : '识别二维码'}
          aria-pressed={hasResult && panel ? true : undefined}
          disabled={!ready || busy || !src}
          onClick={() => void run()}
        >
          {busy ? <Loader2 className="weq-spin" size={15} /> : <QrCode size={15} aria-hidden />}
          <ToolbarLabel>{hasResult ? '二维码' : '识别二维码'}</ToolbarLabel>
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
