import { QrCode } from 'lucide-react';
import type { MessageMediaTarget } from '../../../shared/message_media';
import { dataSaverActive } from '../lib/dataSaver';
import { useRenderDocument } from '../lib/renderDocument';
import { useDialog } from './Dialog.shared';
import { MessageMenuButton } from './MessageMenuButton';
import { openQrResultModal } from './qrResultModal.shared';
import { useToastApi } from './Toast.shared';

function formatOriginalSize(bytes?: number): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return '';
  const mib = bytes / 1024 ** 2;
  return `（${mib < 0.01 ? '<0.01' : mib.toFixed(2)} MiB）`;
}

function withQueryParams(rawUrl: string, params: Record<string, string>): string | null {
  try {
    const parsed = new URL(rawUrl, document.baseURI);
    const isMediaPic =
      (parsed.protocol === 'weq-media:' && parsed.hostname === 'pic') ||
      parsed.pathname === '/_media/pic';
    if (!isMediaPic) return null;
    for (const [key, value] of Object.entries(params)) parsed.searchParams.set(key, value);
    return parsed.protocol === 'weq-media:' ? parsed.href : `${parsed.pathname}${parsed.search}`;
  } catch {
    return null;
  }
}

export function ImageQrMenuAction({
  target,
  onClose,
}: {
  target: MessageMediaTarget;
  onClose?: () => void;
}) {
  const ownerDocument = useRenderDocument();
  const toast = useToastApi();
  if ((target.kind !== 'pic' && target.kind !== 'file') || !target.url) return null;

  const url = target.url;
  const run = async () => {
    onClose?.();
    try {
      const { scanImageQrCodes } = await import('../lib/qrImageScan');
      const localOriginalUrl =
        target.kind === 'pic' ? withQueryParams(url, { v: 'original', localOnly: '1' }) : null;
      const localThumbUrl =
        target.kind === 'pic' ? withQueryParams(url, { v: 'thumb', localOnly: '1' }) : null;
      const interactiveOriginalUrl =
        target.kind === 'pic'
          ? withQueryParams(url, {
              v: 'original',
              intent: 'interactive',
            })
          : null;
      let result = null;
      if (localOriginalUrl && interactiveOriginalUrl) {
        let hasLocalOriginal = false;
        try {
          result = await scanImageQrCodes({ src: localOriginalUrl, ownerDocument });
          hasLocalOriginal = true;
        } catch {
          /* 本地无原图缓存时再尝试本地缩略图。 */
        }
        if (!hasLocalOriginal && localThumbUrl) {
          try {
            result = await scanImageQrCodes({ src: localThumbUrl, ownerDocument });
          } catch {
            /* 本地无缩略图缓存时继续走原图下载。 */
          }
        }
        if (!hasLocalOriginal && !result?.codes.length) {
          if (dataSaverActive()) {
            const confirmed = await useDialog
              .getState()
              .confirm(
                '下载原图以识别二维码？',
                `${result ? '缩略图未识别到二维码。' : '本地尚未缓存原图。'}当前已开启省流量模式，是否下载原图${formatOriginalSize(target.fileSize)}后继续识别？`,
                {
                  tone: 'info',
                  okLabel: '下载原图并识别',
                  cancelLabel: '取消',
                  ownerDocument,
                },
              );
            if (!confirmed) return;
          }
          result = await scanImageQrCodes({ src: interactiveOriginalUrl, ownerDocument });
        }
      } else {
        result = await scanImageQrCodes({ src: url, ownerDocument });
      }
      if (!result?.codes.length) {
        toast.push({ tone: 'info', durationKind: 'success', title: '未识别到二维码' });
        return;
      }
      openQrResultModal({ codes: result.codes, ownerDocument });
    } catch (error) {
      toast.push({
        tone: 'error',
        title: '二维码识别失败',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  };

  return (
    <MessageMenuButton
      type="button"
      aria-label="识别二维码"
      title="识别图片中的二维码"
      onClick={() => void run()}
    >
      <QrCode size={18} strokeWidth={1.75} aria-hidden />
      <span>识别二维码</span>
    </MessageMenuButton>
  );
}
