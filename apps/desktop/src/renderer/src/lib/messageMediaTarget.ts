import type { Message } from '../im-template/template/types';
import type { MessageMediaTarget } from '../../../shared/message_media';
import type { MediaSaveSource } from '../../../shared/media_save';
import { messageTransferTarget } from '../../../shared/transfer_progress';
import { localFileUrl, localVoiceFileUrl, mediaUrl } from './resourceUrl';
import { messageFavoriteEmojiUrl } from './messageFavoriteEmoji';
import { flashPicUrl } from './cdn';
import type { ForwardCarrier } from '../state/messageContext';
import { cleanNtPath } from '../components/mergeForward/model';
import { chatImageFileLocalPath, isChatImageFileCandidate } from '@weq/service/message-filter';

type ElementData = { type?: string; data?: Record<string, unknown> };
const kinds = new Set(['pic', 'video', 'bubbleVideo', 'ptt', 'file', 'mface']);
const SAVE_MEDIA_KIND = {
  pic: 'image',
  video: 'video',
  ptt: 'voice',
  emoji: 'emoji',
  mface: 'emoji',
} as const;

export function messageMediaKey(element: ElementData): string {
  const data = element.data ?? {};
  return JSON.stringify(
    [element.type, data.fileName, data.fileToken, data.emojiPackId, data.marketEmoticonIdHex].map(
      (value) => String(value ?? ''),
    ),
  );
}

export function messageMediaTarget(
  message: Message,
  target?: EventTarget | null,
  forward?: { carrier: ForwardCarrier; conv: string },
): MessageMediaTarget | undefined {
  if (target instanceof Element && target.closest('[data-forward-res-id]')) return undefined;
  const elements = (message.qqElements ?? []).filter((element) => kinds.has(element.type ?? ''));
  const key =
    target instanceof Element
      ? target.closest('[data-message-media-key]')?.getAttribute('data-message-media-key')
      : null;
  const element = key
    ? elements.find((item) => messageMediaKey(item) === key)
    : forward && target instanceof HTMLImageElement
      ? undefined
      : elements[0];
  if (!element) return undefined;
  const data = element.data ?? {};
  const name = String(data.fileName ?? '');
  const token = String(data.fileToken ?? '');
  const fileThumbLocalPath = chatImageFileLocalPath(element);
  let loadedFileImage: HTMLImageElement | null = null;
  if (target instanceof Element && isChatImageFileCandidate(element)) {
    const direct = target.closest('[data-file-image-ready]');
    if (direct) loadedFileImage = direct.querySelector<HTMLImageElement>('img.qq-media-image');
    if (!loadedFileImage) {
      const scope = target.closest('[data-message-id]') ?? target;
      const key = messageMediaKey(element);
      if (target instanceof HTMLElement && target.dataset.messageMediaKey === key) {
        loadedFileImage = target.querySelector<HTMLImageElement>(
          '[data-file-image-ready] img.qq-media-image',
        );
      }
      if (!loadedFileImage) {
        for (const wrapper of scope.querySelectorAll<HTMLElement>('[data-message-media-key]')) {
          if (wrapper.dataset.messageMediaKey !== key) continue;
          loadedFileImage = wrapper.querySelector<HTMLImageElement>(
            '[data-file-image-ready] img.qq-media-image',
          );
          if (loadedFileImage) break;
        }
      }
    }
  }
  const t = Date.parse(message.createdAt) || 0;
  const kind =
    element.type === 'bubbleVideo'
      ? 'video'
      : element.type === 'pic' && data.subType === 1
        ? 'emoji'
        : (element.type as MessageMediaTarget['kind']);
  const originalUrl = typeof data.originalUrl === 'string' ? data.originalUrl : '';
  const thumbnailUrl =
    kind === 'pic' &&
    typeof data.thumbnailUrl === 'string' &&
    data.thumbnailUrl &&
    data.thumbnailUrl !== originalUrl
      ? data.thumbnailUrl
      : '';
  const rawCover = typeof data.coverFileName === 'string' ? data.coverFileName : '';
  const coverHash =
    typeof data.channelParams === 'string' && /^[a-f0-9]{32}$/i.test(data.channelParams)
      ? data.channelParams
      : '';
  const coverName = kind === 'video' ? rawCover || coverHash : '';
  const videoToken = kind === 'video' && typeof data.videoToken === 'string' ? data.videoToken : '';
  const contentHash = String(data.contentHash ?? '');
  const md5 =
    String(data.md5 ?? '') ||
    String(data.md5Bytes2 ?? '') ||
    (kind === 'file' && /^[a-f0-9]{32}$/i.test(contentHash) ? contentHash : '');
  const sha1 = kind === 'file' && /^[a-f0-9]{40}$/i.test(contentHash) ? contentHash : undefined;
  const rawSize = Number(data.fileSize);
  const fileSize =
    kind === 'file' && Number.isSafeInteger(rawSize) && rawSize > 0 ? rawSize : undefined;
  const pack = String(data.emojiPackId ?? '');
  const hash = String(data.marketEmoticonIdHex ?? '');
  const msgId = forward ? forward.carrier.msgId : (message.msgId ?? '');
  const conv = forward?.conv ?? message.conversationId;
  const locator = forward ? { fwdMsgId: message.msgId || '', fwdKind: forward.carrier.kind } : {};
  const fwdResId = forward?.carrier.resId;
  const localPath =
    forward && typeof data.localPath === 'string' ? cleanNtPath(data.localPath) : '';
  const label =
    name ||
    `${{ pic: '图片', emoji: '表情', mface: '表情', video: '视频', ptt: '语音', file: '文件' }[kind]} ${elements.indexOf(element) + 1}`;
  const url =
    kind === 'file'
      ? loadedFileImage?.currentSrc ||
        loadedFileImage?.src ||
        (fileThumbLocalPath ? localFileUrl(fileThumbLocalPath) : undefined)
      : kind === 'mface'
        ? mediaUrl('mface', { pack, hash })
        : localPath
          ? kind === 'ptt'
            ? localVoiceFileUrl(localPath)
            : localFileUrl(localPath)
          : forward && kind === 'pic' && data.isFlash === true
            ? (flashPicUrl(token, 0) ?? undefined)
            : mediaUrl(kind === 'emoji' ? 'pic' : kind, {
                t,
                name,
                token,
                md5,
                orig: String(data.originalUrl ?? ''),
                recv: kind === 'emoji' ? 1 : 0,
                ...(kind === 'video' || kind === 'ptt'
                  ? {
                      msgId,
                      conv,
                      ...(forward
                        ? { fwdMsgId: message.msgId || '', fwdKind: forward.carrier.kind }
                        : {}),
                    }
                  : {}),
                ...(fwdResId && (kind === 'video' || kind === 'ptt') ? { fwdResId } : {}),
              });
  const favoriteUrl = messageFavoriteEmojiUrl({ ...message, qqElements: [element] });
  return {
    kind,
    t,
    name,
    token,
    md5,
    ...(sha1 ? { sha1 } : {}),
    ...(fileSize !== undefined ? { fileSize } : {}),
    ...(fileThumbLocalPath ? { fileThumbLocalPath } : {}),
    ...(thumbnailUrl ? { thumbnailUrl } : {}),
    ...(coverName ? { coverName } : {}),
    ...(videoToken ? { videoToken } : {}),
    ...(loadedFileImage?.currentSrc || loadedFileImage?.src
      ? { copyImageUrl: loadedFileImage.currentSrc || loadedFileImage.src }
      : {}),
    msgId,
    conv,
    ...locator,
    ...(fwdResId ? { fwdResId } : {}),
    pack,
    hash,
    url,
    label,
    favoriteUrl,
  };
}

export function messageMediaSaveSource(target: MessageMediaTarget): MediaSaveSource | null {
  if (target.kind === 'file')
    return (target.fwdResId && target.token) ||
      (/^\d+$/.test(target.msgId) && (!target.fwdKind || /^\d+$/.test(target.fwdMsgId ?? '')))
      ? {
          kind: 'chat-file',
          msgId: /^\d+$/.test(target.msgId) ? target.msgId : '0',
          name: target.name,
          token: target.token,
          conv: target.conv,
          ...(target.fwdKind
            ? {
                fwdMsgId: /^\d+$/.test(target.fwdMsgId ?? '') ? target.fwdMsgId : undefined,
                fwdKind: target.fwdKind,
                fwdResId: target.fwdResId,
              }
            : {}),
        }
      : null;
  if (!target.url) return null;
  const progressTarget =
    target.kind === 'pic' || target.kind === 'video'
      ? messageTransferTarget(target.kind, target.msgId, target.token, target.name, target)
      : undefined;
  return {
    kind: 'url',
    url: target.url,
    name: target.name || undefined,
    mediaKind: SAVE_MEDIA_KIND[target.kind],
    ...(progressTarget ? { progressTarget } : {}),
  };
}

/** 语音原始 SILK 文件保存来源（独立于现有 WAV 转码保存）。 */
export function messageRawVoiceSaveSource(target: MessageMediaTarget): MediaSaveSource | null {
  if (target.kind !== 'ptt' || !target.url) return null;
  try {
    const parsed = new URL(target.url, 'http://127.0.0.1');
    const isPtt =
      (parsed.protocol === 'weq-media:' && parsed.hostname === 'ptt') ||
      parsed.pathname === '/_media/ptt';
    if (!isPtt) return null;
    parsed.searchParams.set('format', 'raw');
    const url = target.url.startsWith('/') ? `${parsed.pathname}${parsed.search}` : parsed.href;
    return {
      kind: 'url',
      url,
      name: target.name || undefined,
      mediaKind: 'voice',
    };
  } catch {
    return null;
  }
}
