import { useEffect, useState } from 'react';
import { QrCode } from 'lucide-react';
import type { QrDecodeResult } from '../../../shared/qr_decode';
import type { MessageMediaTarget } from '../../../shared/message_media';
import { dataSaverActive } from '../lib/dataSaver';
import { captureOverlayScopeChain } from '../lib/overlayStack';
import { getCachedQrResult, scanImageQrCodes } from '../lib/qrImageScan';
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

type ProbeState =
  | { status: 'probing' }
  | { status: 'hit'; result: QrDecodeResult }
  | { status: 'empty-original' }
  | { status: 'empty-thumb' }
  | { status: 'skipped' };

export function ImageQrMenuAction({
  target,
  onClose,
}: {
  target: MessageMediaTarget;
  onClose?: () => void;
}) {
  const ownerDocument = useRenderDocument();
  const toast = useToastApi();
  const enabled = (target.kind === 'pic' || target.kind === 'file') && Boolean(target.url);
  const url = target.url ?? '';
  const localOriginalUrl =
    enabled && target.kind === 'pic'
      ? withQueryParams(url, { v: 'original', localOnly: '1' })
      : null;
  const localThumbUrl =
    enabled && target.kind === 'pic' ? withQueryParams(url, { v: 'thumb', localOnly: '1' }) : null;

  const [probe, setProbe] = useState<ProbeState>(() => {
    if (!enabled) return { status: 'empty-original' };
    const origHit = localOriginalUrl ? getCachedQrResult(localOriginalUrl, true) : null;
    if (origHit) {
      return origHit.codes.length > 0
        ? { status: 'hit', result: origHit }
        : { status: 'empty-original' };
    }
    const thumbHit = localThumbUrl ? getCachedQrResult(localThumbUrl, true) : null;
    if (thumbHit?.codes.length) return { status: 'hit', result: thumbHit };
    const directHit = getCachedQrResult(url, true);
    if (directHit) {
      return directHit.codes.length > 0
        ? { status: 'hit', result: directHit }
        : { status: 'empty-original' };
    }
    return { status: 'probing' };
  });

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    const runProbe = async () => {
      try {
        if (localOriginalUrl) {
          const orig = await scanImageQrCodes({
            src: localOriginalUrl,
            localOnly: true,
            ownerDocument,
          });
          if (cancelled) return;
          if (!orig.skipped) {
            setProbe(
              orig.codes.length > 0
                ? { status: 'hit', result: orig }
                : { status: 'empty-original' },
            );
            return;
          }
          if (localThumbUrl) {
            const thumb = await scanImageQrCodes({
              src: localThumbUrl,
              localOnly: true,
              ownerDocument,
            });
            if (cancelled) return;
            if (!thumb.skipped) {
              setProbe(
                thumb.codes.length > 0
                  ? { status: 'hit', result: thumb }
                  : { status: 'empty-thumb' },
              );
              return;
            }
          }
          setProbe({ status: 'skipped' });
          return;
        }
        const direct = await scanImageQrCodes({ src: url, localOnly: true, ownerDocument });
        if (cancelled) return;
        if (direct.skipped) {
          setProbe({ status: 'skipped' });
          return;
        }
        setProbe(
          direct.codes.length > 0
            ? { status: 'hit', result: direct }
            : { status: 'empty-original' },
        );
      } catch {
        if (!cancelled) setProbe({ status: 'skipped' });
      }
    };
    void runProbe();
    return () => {
      cancelled = true;
    };
  }, [enabled, url, localOriginalUrl, localThumbUrl, ownerDocument]);

  if (!enabled) return null;
  // 探测中与已确认无码时不渲染，避免普通图片右键菜单先闪出按钮再消失造成跳动。
  if (probe.status === 'probing' || probe.status === 'empty-original') return null;

  const run = async (trigger: EventTarget | null) => {
    const parentScopeChain = captureOverlayScopeChain(trigger);
    onClose?.();
    if (probe.status === 'hit') {
      openQrResultModal({ codes: probe.result.codes, ownerDocument, parentScopeChain });
      return;
    }
    try {
      const interactiveOriginalUrl =
        target.kind === 'pic'
          ? withQueryParams(url, {
              v: 'original',
              intent: 'interactive',
            })
          : null;
      let result: QrDecodeResult | null = null;
      if (localOriginalUrl && interactiveOriginalUrl) {
        let hasLocalOriginal = false;
        try {
          const origProbe = await scanImageQrCodes({ src: localOriginalUrl, ownerDocument });
          if (!origProbe.skipped) {
            result = origProbe;
            hasLocalOriginal = true;
          }
        } catch {
          /* 本地无原图缓存时再尝试本地缩略图。 */
        }
        if (!hasLocalOriginal && localThumbUrl && probe.status !== 'empty-thumb') {
          try {
            const thumbProbe = await scanImageQrCodes({ src: localThumbUrl, ownerDocument });
            if (!thumbProbe.skipped) result = thumbProbe;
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
                `${result || probe.status === 'empty-thumb' ? '缩略图未识别到二维码。' : '本地尚未缓存原图。'}当前已开启省流量模式，是否下载原图${formatOriginalSize(target.fileSize)}后继续识别？`,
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
      openQrResultModal({ codes: result.codes, ownerDocument, parentScopeChain });
    } catch (error) {
      toast.push({
        tone: 'error',
        title: '二维码识别失败',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const count = probe.status === 'hit' ? probe.result.codes.length : 0;
  const label =
    probe.status === 'hit'
      ? count > 1
        ? `识别二维码（${count}）`
        : '识别二维码'
      : probe.status === 'empty-thumb'
        ? '用原图识别二维码'
        : '识别二维码';

  return (
    <MessageMenuButton
      type="button"
      aria-label="识别二维码"
      title={
        probe.status === 'hit'
          ? `已检测到 ${count} 个二维码/条码`
          : probe.status === 'empty-thumb'
            ? '缩略图未发现二维码，点击下载原图重试'
            : '识别图片中的二维码或条码'
      }
      onClick={(event) => void run(event.currentTarget)}
    >
      <QrCode size={18} strokeWidth={1.75} aria-hidden />
      <span>{label}</span>
    </MessageMenuButton>
  );
}
