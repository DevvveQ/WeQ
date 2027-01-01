import { bounded, networkFetch } from '@weq/network';
import { getDefaultClientIdentity } from '@weqbot/protocol';
import type { ForwardCacheKind } from '@weq/db';
import { forwardCacheKindInput } from '../shared/forward_cache';
/**
 * `weq-media://` — streams a chat message's on-disk media to the renderer.
 *
 * QQ keeps media under `nt_data/{Pic,Video,Ptt,File}` and store stickers under
 * `nt_data/Emoji/marketface` (encrypted). The renderer can't read those paths,
 * so it points `<img>/<audio>` at this protocol with just the lookup inputs;
 * the main process resolves the real file via the account services and streams
 * it back. Misses reply 404 so the renderer falls back to a placeholder.
 *
 *   weq-media://pic?t=<sendTimeMs>&name=<fileName>            → image bytes
 *   weq-media://pic?t=&name=&v=thumb                          → thumbnail bytes
 *   weq-media://video?t=&name=&v=thumb                        → cover image bytes
 *   weq-media://file?msgId=&name=&token=                      → MOV chat attachment playback
 *   weq-media://ptt?t=&name=                                  → decoded WAV bytes
 *   weq-media://mface?pack=<emojiPackId>&hash=<marketEmoticonIdHex> → sticker bytes
 *   weq-media://mface?pack=&hash=&enc=tea&key=<opt> → 商城表情包 CDN 加密流 QQTEA 解密后 GIF（解密失败回退明文 raw GIF/PNG）
 *   weq-media://agentvoice?persona=&id=<hash.ext>             → clone TTS audio bytes
 *   weq-media://avatar?scope=user&hash=<hash>&v=big|small     → local avatar-cache bytes
 *   weq-media://avatar?scope=user&uin=<qq>&fb=<cdnUrl>        → 本地 b_/s_ 取新者，过期则回源 CDN
 *   weq-media://avatar?scope=group&uid=<code>&fb=<cdnUrl>     → group avatar (uin==uid)
 *   weq-media://recording?id=<recordingId>                    → 通话录音 WAV（索引校验后按文件流回）
 *   weq-media://localfile?path=<absPath>                      → trusted local file bytes (media preview)
 *   weq-media://localfilevoice?path=<absPath>                 → trusted local voice (SILK 解码成 WAV)
 *   weq-media://localmedia?kind=pic&rel=<month/Ori/name>      → PhotoWall/Qzone/Pic/Video cache bytes
 *   weq-media://localvoice?rel=<month/Ori/name>               → decoded WAV for a Ptt cache clip
 *   weq-media://dress?src=<tianquanUrl>                       → 会员装扮资源(挂件/名片/浮屏/背景/气泡切片)
 *   weq-media://qqshow?src=<qqshowUrl>                       → QQ 秀形象图(透明全身像,落盘缓存)
 *   weq-media://dressfont?id=<itemId>                         → 已安装的装扮字体 ttf
 *   weq-media://dressbubble?id=<itemId>                       → 走 protocol 装的气泡九宫格(本地 PNG)
 *   weq-media://dressbubble?id=<itemId>&frame=<n>              → 同上,整泡帧动画的第 n 帧(n 从 1 开始)
 *   weq-media://dresspendant?id=<itemId>&frame=<n>             → 走 protocol 换的头像挂件动画帧(本地 PNG,n 从 1 开始)
 *   weq-media://dressbg?v=<stamp>                             → 用户自选的聊天背景(本地图片 / 视频)
 *   weq-media://linkpreview?id=<hash.ext>                     → 链接卡片封面(已落盘、验过魔数)
 *   weq-media://redbag?id=<skinId>                            → 红包皮肤封面(离线目录 → 在线现查 → aio 兜底，均落盘缓存)
 *
 * Like the other custom schemes: `registerMediaScheme()` runs before app
 * `ready`; `registerMediaProtocol()` runs after.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { toUSVString } from 'node:util';
import { networkScope, scopedNetworkAllowed, transferBehavior } from '@weq/service/network-scope';
import {
  allowPreviewAutoOriginal,
  effectivePreviewOriginalLimitMiB,
} from '@weq/service/data-saver';
import { preferenceDefaults } from '@weq/service/client-preferences';
import { hostDataSaver } from './data_saver';
import { chatStickerMd5 } from '../shared/chat_sticker';
import { ManagedDownload } from '@weq/service/managed-download';
import { flashCoverResponse } from './flash_cover';
import { avatarResponse } from './avatar_response';
import { serveCachedRemoteMedia } from './cdn_media_protocol';
import { aiImageAssetPath } from './ai_images';
import { viewerMedia } from './export_viewer';
import { fileResponse as streamFile, mediaDownloadName, mimeOf } from './file_response';
import { withCors } from './protocol_response';
import { decorationImageResponse } from './decoration_image_response';
import { chatImageResponse } from './chat_image_response';
import {
  MEDIA_REASON_HEADER,
  MEDIA_STATE_HEADER,
  type MediaOfflineReason,
} from '../shared/media_placeholder';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import {
  tryGetHost,
  PRIVATE_PTT_RKEY_TYPE,
  GROUP_PTT_RKEY_TYPE,
  managedMediaDownload as downloadUrlToFile,
  sniffImageExt,
  resolveChatpicFile,
  developmentDressToolsEnabled,
  mediaSignature,
  favoriteEmojiFileRevision,
  chatpicRelPaths,
  ttlForSubdir,
  type AvatarLocalFile,
  type MediaElement,
} from '@weq/service';
import { getAppContext, type AccountServices } from './context/app_context';
import { onAccountClosing } from './context/account_runtime';
import { autoOcrController } from './ocr/auto_ocr';
import { fullModeAllowed } from './context/full_mode';
import { redPackSkinField, resourceSkinCover } from './redpack_catalog';
import { CallRecordingStore, recordingsRootFor } from './call_recording_store';
import { videoPreviewResponse } from './video_preview_response';
import { discardVideoAssemblies } from './video_preview_assembly';
import { videoPreviewSource } from './video_preview_source';
import {
  elementFileMeta,
  resolveRecordedChatFile,
  resolveSavedMediaFile,
} from './message_media_local';
import { isMovFileName, isChatImageFileCandidate } from '@weq/service/message-filter';
import { cachedChatFileThumbnail, chatFileThumbnailCacheIdentity } from './chat_file_thumbnail';
import { taskMessageSourceInput } from './task_message_source';
import { observeDownload, transferIdInput } from './ipc/routers/transfer_progress';

/** rkey types accepted when downloading voice; ptt tries rkey first and falls
 *  back to OIDB when the local Ptt file is missing. */
const PTT_RKEY_TYPES = [PRIVATE_PTT_RKEY_TYPE, GROUP_PTT_RKEY_TYPE];
const mediaBinding = new AsyncLocalStorage<() => void>();
onAccountClosing(() => {
  void discardVideoAssemblies();
});

/** Stable cache path for an OIDB-downloaded original by its fileToken. */
function oidbCachePath(cacheDir: string, token: string, ext: string): string {
  const hash = createHash('sha1').update(token).digest('hex');
  return join(cacheDir, `${hash}${ext}`);
}

/** 群临时会话私聊媒体 OIDB 下载需要用对端 uid 反查 `recent_contact` 的来源群号（60001）。 */
async function resolveC2cPeerUid(
  services: AccountServices,
  conv: string,
  msgId: string,
  isForward: boolean,
  explicitPeerUid = '',
): Promise<string | undefined> {
  const explicit = explicitPeerUid.trim();
  if (explicit && !/^\d+$/.test(explicit)) return explicit;
  const trimmed = conv.trim();
  if (trimmed && !/^\d+$/.test(trimmed)) return trimmed;
  if (isForward || !/^\d+$/.test(msgId)) return undefined;
  try {
    const message = await services.msgs.getChatMessageForVoice?.(BigInt(msgId));
    return message && 'targetUid' in message && message.targetUid ? message.targetUid : undefined;
  } catch {
    return undefined;
  }
}

/** 仅按本地文件、rkey 本地缓存和 OIDB 缓存定位 SILK，避免为直连协商触发宿主下载。 */
async function resolveVoiceSilkUrl(
  services: AccountServices,
  input: {
    msgId: string;
    token: string;
    conv: string;
    peerUid?: string;
    fwdMsgId?: string;
    fwdKind?: ForwardCacheKind;
    fwdResId?: string;
  },
  check = () => mediaBinding.getStore()?.(),
): Promise<string | null> {
  const found = await findMediaElement(
    input.msgId,
    'ptt',
    input.token,
    input.fwdMsgId,
    input.fwdKind,
    input.fwdResId,
  );
  check();
  if (!found || found.element.fileToken !== input.token) return null;
  const groupId = Number(input.conv) || 0;
  const peerUid =
    found.conv === 'group'
      ? undefined
      : await resolveC2cPeerUid(
          services,
          input.conv,
          input.msgId,
          Boolean(input.fwdMsgId || input.fwdKind || input.fwdResId),
          input.peerUid,
        );
  check();
  try {
    const url =
      found.conv === null
        ? peerUid
          ? await services.mediaUrl.resolvePttUrlUnknownScene(groupId, found.element, { peerUid })
          : await services.mediaUrl.resolvePttUrlUnknownScene(groupId, found.element)
        : peerUid
          ? await services.mediaUrl.resolvePttUrl(found.conv, groupId, found.element, { peerUid })
          : await services.mediaUrl.resolvePttUrl(found.conv, groupId, found.element);
    check();
    return url || null;
  } catch (error) {
    console.error('[media] ptt OIDB resolve failed:', error);
    return null;
  }
}

/** 共用语音播放和转写的本地缓存、rkey 与在线补全。 */
export async function resolveVoiceSilk(
  services: AccountServices,
  input: {
    t: number;
    name: string;
    token: string;
    msgId: string;
    conv: string;
    peerUid?: string;
    fwdMsgId?: string;
    fwdKind?: ForwardCacheKind;
    fwdResId?: string;
  },
  check = () => mediaBinding.getStore()?.(),
  localOnly = false,
): Promise<string | null> {
  check();
  const { source } = await services.fileSearch.findFile(input.t, input.name, 'ptt');
  check();
  if (source) return source;
  if (!input.token) return null;
  const downloaded = await services.mediaDownload.download(input.token, {
    ext: '.silk',
    rkeyTypes: PTT_RKEY_TYPES,
    ...(localOnly ? { localOnly } : {}),
  });
  check();
  if (downloaded) return downloaded;
  const boot = getAppContext().bootstrap;
  if (!boot) return null;
  const path = oidbCachePath(join(boot.userConfig.cacheDir('media'), 'ptt'), input.token, '.silk');
  if (existsSync(path)) return path;
  if (localOnly) return null;
  const url = await resolveVoiceSilkUrl(services, input, check);
  if (!url) return null;
  const outcome = await downloadUrlToFile(url, path, { reportActivity: false });
  check();
  return outcome.ok ? path : null;
}

/**
 * Find the video / file / ptt element a chat media URL refers to by re-reading
 * its raw message. Returns the element plus the conversation kind so callers
 * can branch group vs c2c. Only legacy callers without a token may select
 * the first matching element. Cover requests must match the cover itself.
 *
 * `fwdMsgId` marks a merged-forward sub-message: its snapshot lives only in the
 * carrying message's 40900 cache (never in our own msg tables), so `msgId` is
 * the CARRIER and `fwdMsgId` the sub-message. Those resolve to `conv: null` —
 * a forwarded medium's original scene is unknowable, so the caller must try
 * both. See MediaUrlService.resolveVideoUrlUnknownScene.
 */
export async function findMediaElement(
  msgId: string,
  kind: 'video' | 'file' | 'ptt',
  token: string,
  fwdMsgId = '',
  fwdKind?: ForwardCacheKind,
  fwdResId?: string,
  fileName?: string,
  videoPart?: 'original' | 'cover',
): Promise<{ element: MediaElement; conv: 'group' | 'c2c' | null } | null> {
  mediaBinding.getStore()?.();
  const services = getAppContext().services;
  if (!services) return null;
  const matchesToken = (el: { fileToken?: string; videoToken?: string }): boolean =>
    (videoPart !== 'cover' && el.fileToken === token) ||
    (videoPart !== 'original' && kind === 'video' && el.videoToken === token);
  if (fwdMsgId || fwdKind || fwdResId) {
    if (/^[1-9]\d{0,19}$/.test(msgId) && (token || /^\d{1,20}$/.test(fwdMsgId))) {
      const el = (await services.msgs
        .findForwardedMediaElement(
          fwdKind ?? 'c2c',
          BigInt(msgId),
          /^\d{1,20}$/.test(fwdMsgId) ? BigInt(fwdMsgId) : 0n,
          kind,
          token,
          videoPart,
        )
        .catch(() => null)) as MediaElement | null;
      mediaBinding.getStore()?.();
      if (el && (!token || matchesToken(el as { fileToken?: string; videoToken?: string })))
        return { element: el, conv: null };
    }
    const cached =
      fwdResId && token
        ? services.forwardMsgs.getFetchedMedia(fwdResId, fwdMsgId, kind, token, videoPart)
        : undefined;
    return cached && matchesToken(cached) ? { element: cached, conv: null } : null;
  }
  if (!msgId) return null;
  let raw: Awaited<ReturnType<typeof services.msgs.getRawElements>>;
  try {
    raw = await services.msgs.getRawElements(BigInt(msgId));
  } catch {
    return null;
  }
  if (!raw) {
    // 缺失消息弹窗拉到的漫游消息不在本地 msg 表（getRawElements 查不到），
    // 回退到漫游缓存按 msgId 定位媒体元素。
    return services.gapHistory.findMediaElement(msgId, kind, token, videoPart);
  }
  const el = raw.elements.find(
    (e) =>
      (e.kind === kind || (kind === 'video' && e.kind === 'bubbleVideo')) &&
      (fileName === undefined || (e as { fileName?: string }).fileName === fileName) &&
      (!token || matchesToken(e as { fileToken?: string; videoToken?: string })),
  );
  if (!el) return null;
  return { element: el as unknown as MediaElement, conv: raw.kind };
}

/**
 * 外部安卓 chatpic 目录兜底：设置里导入了完整的 chatpic 备份且开关开启时，
 * 按 picElement 的 md5 在 chatraw/chatimg/chatthumb 里寻址。找不到返回 null，
 * 调用方继续走 rkey / CDN 下载。
 */
function resolveChatpicFallback(md5: string, originalOnly = false): string | null {
  if (!md5) return null;
  const boot = getAppContext().bootstrap;
  const cfg = boot?.userConfig.getSettings().externalChatpic;
  if (!cfg?.enabled || !cfg.dir) return null;
  const path = resolveChatpicFile(cfg.dir, md5);
  return originalOnly && path !== join(cfg.dir, chatpicRelPaths(md5).chatraw) ? null : path;
}

export const MEDIA_SCHEME = 'weq-media';

export const MEDIA_PRIVILEGED_SCHEME = {
  scheme: MEDIA_SCHEME,
  privileges: {
    standard: true,
    secure: true,
    supportFetchAPI: true,
    stream: true,
    // dev 模式下渲染页是 `http://localhost:5173`，`weq-media://` 属于**跨源**：
    // `<img>/<video>` 这类 no-cors 请求照样能过，但字体（CORS-mode 的 fetch）
    // 会被 Chromium 直接拦成 "blocked by CORS policy"。生产走 `file://` 时不触发
    // 跨源检查，所以这个坑只在 dev 里出现 —— 两处都要：这里的特权声明 + 下面的
    // 响应头（缺 ACAO 时即使放行也拿不到字体）。
    corsEnabled: true,
  },
} as const;

function notFound(reason: string): Response {
  return new Response(reason, { status: 404, headers: { 'Cache-Control': 'no-store' } });
}

/**
 * The in-flight request, so {@link fileResponse} can honor `Range` without
 * threading a parameter through all ~24 call sites below.
 */
const currentRequest = new AsyncLocalStorage<Request>();

function fileResponse(path: string): Promise<Response> {
  return streamFile(path, currentRequest.getStore());
}

/** 按内容寻址或只读不变的本地媒体（如商城表情、收藏表情），允许各端强缓存并在过期后 304 复验。 */
function cachedMediaFileResponse(path: string): Promise<Response> {
  return streamFile(path, currentRequest.getStore(), { maxAge: 86400, private: true });
}

const MAX_FILE_IMAGE_PREVIEW_BYTES = 32 * 1024 * 1024;

function deferredMediaResponse(): Response {
  return new Response('省流量模式：点击加载', {
    status: 409,
    headers: {
      'Cache-Control': 'no-store',
      [MEDIA_STATE_HEADER]: 'deferred',
      'Access-Control-Expose-Headers': MEDIA_STATE_HEADER,
    },
  });
}

function offlineMediaResponse(reason: MediaOfflineReason): Response {
  return new Response('本地未缓存，当前无法在线获取', {
    status: 404,
    headers: {
      'Cache-Control': 'no-store',
      [MEDIA_STATE_HEADER]: 'offline',
      [MEDIA_REASON_HEADER]: reason,
      'Access-Control-Expose-Headers': `${MEDIA_STATE_HEADER}, ${MEDIA_REASON_HEADER}`,
    },
  });
}

function resolveAccountOfflineReason(
  context: ReturnType<typeof getAppContext>,
  services: NonNullable<ReturnType<typeof getAppContext>['services']>,
): MediaOfflineReason | null {
  const onlineAllowed = services.mediaDownload?.isOnlineAllowed?.() ?? true;
  if (!onlineAllowed) return context.accountIsStatic ? 'static' : 'online-disabled';
  if (context.accountIsStatic) return 'static';
  return null;
}

async function detectFileImageMime(
  handle: Awaited<ReturnType<typeof open>>,
): Promise<string | null> {
  const head = Buffer.alloc(32);
  const { bytesRead } = await handle.read(head, 0, head.length, 0);
  const sample = head.subarray(0, bytesRead);
  const image = sniffImageExt(sample);
  if (image) return mimeOf(`image${image}`);
  if (bytesRead >= 12 && sample.toString('ascii', 4, 8) === 'ftyp') {
    const brand = sample.toString('ascii', 8, 12);
    if (brand === 'avif' || brand === 'avis') return 'image/avif';
    if (['heic', 'heix', 'hevc', 'hevx'].includes(brand)) return 'image/heic';
    if (brand === 'mif1' || brand === 'msf1') return 'image/heif';
  }
  return null;
}

async function fileImageOriginalResponse(path: string, request: Request): Promise<Response | null> {
  const handle = await open(path, 'r').catch(() => null);
  if (!handle) return null;
  let transferred = false;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size <= 0 || info.size > MAX_FILE_IMAGE_PREVIEW_BYTES) return null;
    const type = await detectFileImageMime(handle);
    if (!type?.startsWith('image/') || type === 'image/svg+xml') return null;
    const { Readable } = await import('node:stream');
    // 复用同一文件描述符完成大小、魔数校验与流式读取，避免校验后路径被替换。
    const rangeHeader = request.headers.get('range');
    const match = rangeHeader ? /^bytes=(\d+)-(\d*)$/.exec(rangeHeader.trim()) : null;
    const start = match ? Number(match[1]) : 0;
    const end =
      match && match[2] !== '' ? Math.min(Number(match[2]), info.size - 1) : info.size - 1;
    if (
      match &&
      (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= info.size)
    )
      return null;
    const stream = handle.createReadStream({
      start,
      end,
      autoClose: true,
    });
    transferred = true;
    const headers = new Headers({
      'Content-Type': type,
      'Content-Length': String(end - start + 1),
      'Accept-Ranges': 'bytes',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cache-Control': 'no-store',
    });
    if (match) headers.set('Content-Range', `bytes ${start}-${end}/${info.size}`);
    return new Response(Readable.toWeb(stream) as ReadableStream, {
      status: match ? 206 : 200,
      headers,
    });
  } catch {
    return null;
  } finally {
    if (!transferred) await handle.close().catch(() => {});
  }
}

function movPlaybackResponse(response: Response): Response {
  if (!response.ok) return response;
  const headers = new Headers(response.headers);
  headers.set('Content-Type', 'video/quicktime');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Content-Security-Policy', "default-src 'none'; sandbox");
  headers.set('Cache-Control', 'no-store');
  return new Response(response.body, { status: response.status, headers });
}

async function voiceResponse(
  path: string,
  kind: 'ptt' | 'localvoice' | 'localfilevoice',
  request: Request,
): Promise<Response> {
  const check = () => {
    request.signal.throwIfAborted();
    mediaBinding.getStore()?.();
  };
  check();
  const { decodeSilkToWav, isSilkFile } = await import('./voice');
  check();
  if (kind === 'localfilevoice') {
    const silk = await isSilkFile(path, request.signal);
    check();
    if (!silk) return fileResponse(path);
  }
  const wav = await bounded(decodeSilkToWav(path), request.signal);
  check();
  return wav ? fileResponse(wav) : notFound(`${kind} decode failed`);
}

/** 媒体在原路径被覆盖时要求重新校验，不让浏览器按原 URL 保留旧内容。 */
function revalidatingFileResponse(path: string): Promise<Response> {
  return streamFile(path, currentRequest.getStore(), { revalidate: true });
}

/**
 * 在线现查红包皮肤封面（`SsoGetSkinInfo`）—— `weq-media://redbag` 回退链的第 2 档。
 *
 * 只在该皮肤不在离线目录、且**有已打开的账号会话、QQ 在线、且未开完全离线模式**时才
 * 尝试。任何一步不满足、或服务端没给封面，都静默返回 null 让调用方走下一档 ——
 * 这条链是「尽力而为」，取不到封面不该让整张卡片挂掉。
 */
/**
 * 录音根目录：设置里指定了就用它，否则 `<appDataRoot>/recordings/<本机 QQ 号>`。
 *
 * 账号没打开时（例如用户切号后回看历史）拿不到 uin，就退回不带 uin 的那一层
 * —— 只有默认目录下才可能命中，指定过目录的用户不受影响。
 */
function recordingRoot(): string | null {
  const ctx = getAppContext();
  const platform = ctx.platform;
  if (!platform) return null;
  const settings = ctx.bootstrap?.userConfig.getSettings().callRecording;
  if (settings?.dir) return settings.dir;
  const uin = ctx.account?.context.uin;
  return uin ? recordingsRootFor(platform.appDataRoot(), String(uin)) : null;
}

async function onlineRedbagCover(skinId: string): Promise<string | null> {
  const ctx = getAppContext();
  const services = ctx.services;
  if (!services) return null;
  if (!fullModeAllowed(ctx)) return null;
  const record = services.accountConfig.getRecord();
  if (!record?.qqOnline || !record.qqPid) return null;
  try {
    return await services.redbag.skinCoverUrl(Number(skinId), record.qqPid);
  } catch {
    return null;
  }
}

/**
 * CDN fallback for an avatar the local cache didn't have — or one whose local
 * copy is out of date. Routes through the shared {@link AvatarCacheService}
 * disk cache (so the fetched bytes warm the same cache the rest of the app
 * reads), returning 404 on any failure so the renderer shows its glyph.
 *
 * `refresh` forces an upstream re-fetch (`ttl = 0`). `notOlderThanMs` refreshes
 * only when the cached copy is older than that timestamp — the "local file is
 * newer than the cached CDN copy" case: the avatar changed and our disk cache
 * is holding a previous picture. Either way a failed refresh keeps serving the
 * existing entry rather than dropping the avatar.
 *
 * Short `max-age`: the disk cache is the real cache (and applies its own TTL),
 * so a long browser cache would only delay a changed avatar from showing.
 */
async function avatarFallbackResponse(
  src: string,
  refresh: boolean | { notOlderThanMs: number } = false,
): Promise<Response> {
  if (!/^https?:\/\//i.test(src)) return notFound('avatar fallback needs http url');
  const cache = getAppContext().bootstrap?.avatarCache;
  if (!cache) return notFound('avatar cache unavailable');
  let force = refresh === true;
  if (!force && typeof refresh === 'object') {
    const cachedAt = await cache.cachedAt(src, 'avatar').catch(() => null);
    force = cachedAt !== null && cachedAt < refresh.notOlderThanMs;
  }
  const respond = (blob: { data: Buffer; contentType: string }): Response | null =>
    // Defensive: a broken (empty) cache entry must never become a 200 empty body.
    blob.data.length === 0 ? null : avatarResponse(blob, currentRequest.getStore());
  try {
    const res = respond(await cache.get(src, 'avatar', force ? 0 : undefined));
    if (res) return res;
    if (!force) return notFound('avatar fallback empty');
  } catch {
    if (!force) return notFound('avatar fallback failed');
    // 强制回源失败（离线）→ 退回磁盘上的上一版，别把头像清空。
  }
  try {
    const res = respond(await cache.get(src, 'avatar', undefined));
    return res ?? notFound('avatar fallback empty');
  } catch {
    return notFound('avatar fallback failed');
  }
}

/**
 * 闪照（老式 offpic）的代理。
 *
 * 闪照的 `fileToken` 是 `/uin-图片id-MD5` 这种**路径**而不是凭据，拼出来的是
 * `c2cpicdw.qpic.cn/offpic_new/…` 直链。渲染进程直连它会被 CORS 挡掉（响应不带
 * `Access-Control-Allow-Origin`，而 `<img>` 一旦需要读像素 / 被上游跳转就会退化成
 * CORS 请求），所以和群相册一样由主进程代取。
 *
 * 与 `album` 的差别：这里只认我们自己拼的 offpic 形状，不接受任意 URL ——
 * 否则这条路由就成了任意地址的出口。
 */
async function flashPicResponse(
  token: string,
  spec: string,
  direct?: DirectMode,
): Promise<Response> {
  const url = flashPicUpstreamUrl(token, spec);
  if (!url) return notFound('flash pic needs offpic token');
  const cache = getAppContext().bootstrap?.avatarCache;
  if (!cache) return notFound('flash pic cache unavailable');
  const cached = await cache.getCached?.(url, 'avatar');
  if (cached) {
    return new Response(new Uint8Array(cached.data), {
      status: 200,
      headers: { 'Content-Type': cached.contentType, 'Cache-Control': 'public, max-age=86400' },
    });
  }
  if (direct) {
    if (!scopedNetworkAllowed())
      return direct === 'only' ? notFound('flash pic direct deferred') : deferredMediaResponse();
    return directResponse(url, 'image');
  }
  try {
    const blob = await cache.get(url, 'avatar');
    return new Response(new Uint8Array(blob.data), {
      status: 200,
      headers: { 'Content-Type': blob.contentType, 'Cache-Control': 'public, max-age=86400' },
    });
  } catch {
    return notFound('flash pic fetch failed');
  }
}

/** offpic 三档：0 原图 / 198 预览 / 720 大图（实测非法档位回 400）。 */
const FLASH_PIC_SPECS = new Set(['0', '198', '720']);

/**
 * 把闪照的 `fileToken` 拼成 offpic 上游地址；形状不对返回 null。
 *
 * `fileToken` 自带前导 `/`，与固定前缀拼起来是**连续两个斜杠**——CDN 就是这么认的，
 * 不要「修正」成一个。
 */
function flashPicUpstreamUrl(token: string, spec: string): string | null {
  if (!FLASH_PIC_SPECS.has(spec)) return null;
  // 只放行 `/数字-数字-十六进制MD5` 这一段，杜绝把任意路径塞进上游 URL。
  if (!/^\/\d+-\d+-[0-9A-Fa-f]{32}$/.test(token)) return null;
  return `https://c2cpicdw.qpic.cn/offpic_new/${token}/${spec}`;
}

async function albumRemoteResponse(
  src: string,
  direct?: DirectMode,
  mediaKindHint?: 'image' | 'video',
): Promise<Response> {
  if (!/^https?:\/\//i.test(src)) return notFound('album image needs remote url');
  const target = new URL(src);
  const host = target.hostname.toLowerCase();
  const isVideoHost = host.endsWith('.photo.qq.com') || host.endsWith('.video.qq.com');
  const isPhotoStoreHost = host === 'photo.store.qq.com' || host.endsWith('.photo.store.qq.com');
  const allowed =
    host === 'imgcache.qq.com' ||
    host === 'p.qpic.cn' ||
    host.endsWith('.qpic.cn') ||
    isPhotoStoreHost ||
    // 群相册视频走视频 CDN,和图片不同域。实测直链域是
    // groupvideo.photo.qq.com(属于 *.photo.qq.com),还有 .video.qq.com。
    isVideoHost ||
    host.endsWith('.gtimg.com') ||
    host.endsWith('.qzone.qq.com') ||
    // 群精华消息图片（腾讯云 COS）
    host.endsWith('.myqcloud.com') ||
    // 群公告图片
    host === 'gdynamic.qpic.cn';
  if (!allowed) return notFound('album image host not allowed');
  // 视频（含 moov 在文件尾部的非 faststart mp4）要能 seek，必须把 Chromium 发来的
  // Range 转发给上游（否则一律回 200 全量 = 不可 seek 流，demuxer 打不开 moov 在
  // 末尾的文件，报 DEMUXER_ERROR_COULD_NOT_OPEN）。上游 CDN 支持 206。
  const incoming = currentRequest.getStore();
  const range = incoming?.headers.get('range');
  const cache = getAppContext().bootstrap?.avatarCache;
  const local = !range && (await cache?.getLocal(src, 'album'));
  if (local)
    return new Response(new Uint8Array(local.data), {
      headers: { 'Content-Type': local.contentType, 'Cache-Control': 'public, max-age=86400' },
    });
  if (!scopedNetworkAllowed()) return deferredMediaResponse();
  if (direct) {
    // 空间图片接口仍常返回 http://*.photo.store.qq.com；实测 photogz/photogzmaz/photonjmaz 均支持有效 TLS 直连，其余 http 域名（如 ugc.qpic.cn）留在宿主。
    // 群相册图片常带 `#sce=...` 客户端片段（HTTP 请求本身不发送），仅对直连地址剥离片段，不改宿主缓存键。
    const stripped = src.split('#', 1)[0]!;
    const directUrl =
      target.port === '' && !target.username && !target.password
        ? target.protocol === 'https:'
          ? stripped
          : target.protocol === 'http:' && isPhotoStoreHost
            ? `https://${stripped.slice(7)}`
            : null
        : null;
    const directKind: 'image' | 'video' | null =
      mediaKindHint === 'video'
        ? isVideoHost
          ? 'video'
          : null
        : mediaKindHint === 'image'
          ? isVideoHost
            ? null
            : 'image'
          : isVideoHost
            ? 'video'
            : 'image';
    if (directUrl && directKind) return directResponse(directUrl, directKind);
    if (direct === 'only') return notFound('unsupported album source');
  }
  const headers: Record<string, string> = {
    // Referer 的协议必须跟目标一致：Chromium 禁止 https→http 的 referrer 降级,
    // 撞上就是 ERR_BLOCKED_BY_CLIENT(资料卡精选图片走的 ugc.qpic.cn 只有 http)。
    Referer: `${target.protocol}//user.qzone.qq.com/`,
    'User-Agent': getDefaultClientIdentity().userAgent,
  };
  if (range) headers.Range = range;
  const res = await networkFetch(src, { headers, signal: incoming?.signal });
  if (!res.ok) return new Response(`album image http ${res.status}`, { status: res.status });
  const contentType = res.headers.get('content-type') ?? '';
  // 视频原样回传：要保留 range 支持（上游 206 + content-range 直接透传），
  // 且不能把整段 mp4 读进内存。
  if (!contentType.startsWith('image/')) {
    const responseHeaders = new Headers(res.headers);
    const connectionHeaders = (responseHeaders.get('connection') ?? '').split(',');
    for (const name of [
      ...connectionHeaders.map((value) => value.trim()).filter(Boolean),
      'connection',
      'keep-alive',
      'proxy-authenticate',
      'proxy-authorization',
      'te',
      'trailer',
      'transfer-encoding',
      'upgrade',
    ])
      responseHeaders.delete(name);
    return new Response(res.body, { status: res.status, headers: responseHeaders });
  }
  // 图片则重新组装：qpic 带 `connection: keep-alive` 这类逐跳头,原样回传会让
  // Chromium 的协议处理器直接 ERR_UNEXPECTED。只挑必要的头。
  const body = await res.arrayBuffer();
  const bytes = Buffer.from(body);
  if (cache && res.status === 200 && !range && mediaSignature(bytes, 'image'))
    await cache.storeAlbumImage(src, bytes, contentType);
  return new Response(body, {
    status: 200,
    headers: { 'Content-Type': contentType, 'Cache-Control': 'public, max-age=86400' },
  });
}

/**
 * QQ 会员装扮资源(挂件/名片/浮屏/聊天背景)的落盘缓存代理。
 *
 * 渲染进程不直连 tianquan CDN:一来每次渲染都要重拉,二来那样得为它撕开 CSP。这里主进程
 * 代取 + 落盘,渲染进程只见 `weq-media://dress?src=<upstream>`。
 *
 * 图片(挂件 APNG / 浮屏 PNG / 背景 PNG)走 {@link AvatarCacheService},和头像共用同一套
 * 磁盘缓存;名片视频(mp4,实测 2.4MB)体积大且要支持 range 播放,单独落到 media/dress 下
 * 再按文件流回 —— 走 avatarCache 会把整段读进内存,不划算。
 */
async function dressRemoteResponse(src: string, request: Request): Promise<Response> {
  if (!/^https:\/\//i.test(src)) return notFound('dress asset needs https url');
  const url = new URL(src);
  const host = url.hostname.toLowerCase();

  // QQ 会员「没开装扮」时接口回默认款,素材是官方推广图(实测 card/item/0/new1.png)。
  // 那是广告不是这个人的装扮,直接 404 拦截(渲染层 CardBackdrop 会隐藏自身)。
  if (url.pathname === '/card/item/0/new1.png') {
    return notFound('dress ad blocked');
  }
  if (host !== 'tianquan.gtimg.cn') return notFound('dress host not allowed');

  // 名片视频:按 url 哈希落盘,命中直接文件流(支持 range),未命中先下再流。
  if (/\.mp4($|\?)/i.test(src)) {
    const boot = getAppContext().bootstrap;
    if (!boot) return notFound('dress cache unavailable');
    const dir = join(boot.userConfig.cacheDir('media'), 'dress');
    const path = join(dir, `${createHash('sha1').update(src).digest('hex')}.mp4`);
    if (existsSync(path)) return fileResponse(path);
    const outcome = await downloadUrlToFile(src, path, { reportActivity: false });
    return outcome.ok ? fileResponse(path) : notFound(`dress video failed: ${outcome.reason}`);
  }

  // 图片一律走装扮缓存（独立子目录，30天TTL）。注意聊天背景的 aioImage 没有扩展名、
  // Content-Type 是 application/octet-stream,但内容就是 PNG,浏览器按魔数认,不影响渲染。
  const cache = getAppContext().bootstrap?.avatarCache;
  if (!cache) return notFound('dress cache unavailable');
  const response = await serveCachedRemoteMedia(request, {
    cache,
    url: src,
    subdir: 'dress',
    resource: 'dress',
  });
  return response ?? notFound('dress asset fetch failed');
}

/**
 * QQ 秀形象图(images.qqshow.gtimg.com)的落盘缓存代理。
 *
 * 与 dress 同款思路:渲染进程不直连 CDN,主进程代取 + 落盘,只放行 qqshow 域名。
 * 图片地址可能不变，磁盘有效期跟随 QQ 秀设置，浏览器每次加载需重新验证。
 */
async function qqshowRemoteResponse(src: string, request: Request): Promise<Response> {
  if (!/^https:\/\//i.test(src)) return notFound('qqshow asset needs https url');
  const host = new URL(src).hostname.toLowerCase();
  const allowed =
    host === 'qqshow.gtimg.com' ||
    host === 'images.qqshow.gtimg.com' ||
    host.endsWith('.qqshow.gtimg.com');
  if (!allowed) return notFound('qqshow host not allowed');
  const bootstrap = getAppContext().bootstrap;
  const cache = bootstrap?.avatarCache;
  if (!cache || !bootstrap) return notFound('qqshow cache unavailable');
  const response = await serveCachedRemoteMedia(request, {
    cache,
    url: src,
    subdir: 'qqshow',
    resource: 'dress',
    ttl: bootstrap.userConfig.getSettings().qqShowCacheMinutes * 60_000,
    staleWhileOffline: true,
    cacheControl: 'private, no-cache',
  });
  return response ?? notFound('qqshow asset fetch failed');
}

/**
 * 礼物商城图片(`tianquan / qzonestyle / sola` 等 gtimg CDN)。
 *
 * 和装扮图同一套思路:渲染进程不直连 CDN,主进程代取 + 落进头像缓存(独立 namespace),
 * 于是不用为礼物再放开一片 CSP,滚回去的卡片也不用重新拉。只放行 `*.gtimg.cn`,
 * 不能拿它当任意 URL 的代理。
 */
async function giftRemoteResponse(src: string, request: Request): Promise<Response> {
  if (!/^https:\/\//i.test(src)) return notFound('gift asset needs https url');
  const host = new URL(src).hostname.toLowerCase();
  if (host !== 'gtimg.cn' && !host.endsWith('.gtimg.cn')) {
    return notFound('gift host not allowed');
  }
  const cache = getAppContext().bootstrap?.avatarCache;
  if (!cache) return notFound('gift cache unavailable');
  const response = await serveCachedRemoteMedia(request, {
    cache,
    url: src,
    subdir: 'gift',
    resource: 'dress',
  });
  return response ?? notFound('gift asset fetch failed');
}

/**
 * Serve one `weq-media://` request. Pure `Request`→`Response`, so the web app
 * can mount it on a plain HTTP route (see `apps/web`) without Electron.
 */
export async function resolveChatImageFile(
  q: URLSearchParams,
  check = () => mediaBinding.getStore()?.(),
  signal?: AbortSignal,
  direct?: DirectMode,
) {
  const resolved = await resolveChatImageFileInner(q, check, signal, direct);
  if (resolved.path) {
    autoOcrController.observeCachedImage({
      path: resolved.path,
      variant: resolved.variant,
      isSticker: q.get('recv') === '1',
      md5: q.get('md5'),
      fileName: q.get('name'),
    });
  }
  return resolved;
}

function previewOriginalPreferences() {
  const prefs = getAppContext().bootstrap?.userConfig.getSharedPreference?.('client');
  const maxMiB = prefs?.autoDownloadPreviewOriginalMaxMiB;
  return {
    enabled:
      typeof prefs?.autoDownloadPreviewOriginal === 'boolean'
        ? prefs.autoDownloadPreviewOriginal
        : preferenceDefaults.autoDownloadPreviewOriginal,
    maxMiB:
      typeof maxMiB === 'number' && Number.isInteger(maxMiB) && maxMiB >= 0
        ? maxMiB
        : preferenceDefaults.autoDownloadPreviewOriginalMaxMiB,
  };
}

async function resolveChatImageFileInner(
  q: URLSearchParams,
  check = () => mediaBinding.getStore()?.(),
  signal?: AbortSignal,
  direct?: DirectMode,
  allowAutoOriginalInDataSaver = true,
) {
  check();
  const context = getAppContext();
  const services = context.services;
  if (!services) throw new Error('账号尚未打开');
  const picType = q.get('recv') === '1' ? 'emoji' : 'pic';
  const name = q.get('name') ?? '';
  const md5 = q.get('md5');
  const stickerMd5 = picType === 'emoji' ? chatStickerMd5(md5, name) : undefined;
  const sharedSticker = stickerMd5 ? services.mediaDownload.cachedChatSticker(stickerMd5) : null;
  if (sharedSticker) return { path: sharedSticker, variant: 'downloaded' as const };
  const { source, thumb } = await services.fileSearch.findFile(
    Number(q.get('t') ?? '0'),
    name,
    picType,
    stickerMd5 ?? md5 ?? undefined,
  );
  check();
  const originalOnly = q.get('v') === 'original' && picType !== 'emoji';
  const previewOnly = q.get('preview') === '1' && picType === 'pic';
  const path = previewOnly
    ? thumb
    : q.get('v') === 'thumb'
      ? (thumb ?? source)
      : originalOnly
        ? source
        : (source ?? thumb);
  if (path) return { path, variant: path === source ? ('original' as const) : ('thumb' as const) };
  const backup = resolveChatpicFallback(q.get('md5') ?? '', originalOnly);
  if (backup) return { path: backup, variant: 'unknown' as const };
  const token = q.get('token') ?? '';
  const sent = services.mediaDownload.sentMedia?.find('pic', token, md5 ?? '');
  if (sent) return { path: sent, variant: 'original' as const };
  if (previewOnly) {
    const small = q.get('small');
    const thumbnail =
      small && small !== q.get('orig')
        ? await services.mediaDownload.thumbnail?.(small, false, signal)
        : null;
    check();
    return { path: thumbnail ?? null, variant: 'thumb' as const };
  }
  const cached = services.mediaDownload.cachedFile(token);
  if (cached) {
    if (stickerMd5) await services.mediaDownload.rememberChatSticker(stickerMd5, cached, signal);
    check();
    return { path: cached, variant: 'downloaded' as const };
  }
  if (q.get('localOnly') === '1') return { path: null, variant: 'unknown' as const };
  const scene = q.get('scene');
  const rkeyTypes = scene === 'group' ? [20, 10] : scene === 'c2c' ? [10, 20] : undefined;
  const small = q.get('small') ?? '';
  const orig = q.get('orig') ?? '';
  const canTryThumb =
    q.get('v') === 'thumb' &&
    picType === 'pic' &&
    !originalOnly &&
    Boolean(small) &&
    small !== orig;
  const onlineAllowed = services.mediaDownload.isOnlineAllowed?.() ?? true;
  if (!onlineAllowed) {
    const localThumb =
      !originalOnly && picType !== 'emoji' && small
        ? await services.mediaDownload.thumbnail?.(small, true, signal)
        : null;
    if (localThumb) return { path: localThumb, variant: 'thumb' as const };
    return {
      path: null,
      variant: 'unknown' as const,
      offlineReason: context.accountIsStatic ? ('static' as const) : ('online-disabled' as const),
    };
  }
  if (context.accountIsStatic) {
    const staticOffline = services.mediaDownload.onlineUnavailableReason?.({
      fileToken: token,
      originalUrl: orig,
      thumbnailUrl: canTryThumb ? small : undefined,
      rkeyTypes,
    });
    if (staticOffline) {
      const localThumb =
        !originalOnly && picType !== 'emoji' && small
          ? await services.mediaDownload.thumbnail?.(small, true, signal)
          : null;
      if (localThumb) return { path: localThumb, variant: 'thumb' as const };
      return { path: null, variant: 'unknown' as const, offlineReason: 'static' as const };
    }
  }
  const restricted = await hostDataSaver(q.get('ds') === '1', q.get('cid') ?? undefined);
  check();
  const behavior = transferBehavior();
  if (direct === 'only' && restricted) return { path: null, variant: 'unknown' as const };
  let autoOriginalMaxBytes: number | undefined;
  if (q.get('autoOriginal') === '1' && restricted) {
    if (!allowAutoOriginalInDataSaver)
      return { path: null, variant: 'unknown' as const, deferred: true };
    const declaredBytes = Number(q.get('size'));
    const sizeBytes =
      Number.isFinite(declaredBytes) && declaredBytes > 0 ? declaredBytes : undefined;
    const normal = previewOriginalPreferences();
    if (!allowPreviewAutoOriginal(true, sizeBytes, normal.enabled, normal.maxMiB, behavior))
      return { path: null, variant: 'unknown' as const, deferred: true };
    const limitMiB = effectivePreviewOriginalLimitMiB(
      true,
      normal.enabled,
      normal.maxMiB,
      behavior,
    );
    if (limitMiB && limitMiB > 0) autoOriginalMaxBytes = Math.floor(limitMiB * 1024 * 1024);
  }
  if (
    q.get('intent') !== 'interactive' &&
    restricted &&
    (q.get('cacheOnly') === '1' ||
      (picType === 'emoji' ? !behavior.dataSaverEmoji : behavior.dataSaverImageLoading === 'none'))
  ) {
    const localThumb = q.get('small')
      ? await services.mediaDownload.thumbnail?.(q.get('small')!, true, signal)
      : null;
    return localThumb
      ? { path: localThumb, variant: 'thumb' as const }
      : { path: null, variant: 'unknown' as const, deferred: true };
  }
  if (
    q.get('intent') !== 'interactive' &&
    restricted &&
    picType !== 'emoji' &&
    behavior.dataSaverImageLoading !== 'original'
  ) {
    const small = q.get('small');
    if (!small || small === q.get('orig'))
      return { path: null, variant: 'unknown' as const, deferred: true };
    const thumbnail = await services.mediaDownload.thumbnail?.(small, false, signal);
    if (thumbnail) return { path: thumbnail, variant: 'thumb' as const };
    const offline = services.mediaDownload.onlineUnavailableReason?.({
      thumbnailUrl: small,
      thumbnailOnly: true,
    });
    return offline
      ? {
          path: null,
          variant: 'thumb' as const,
          offlineReason: context.accountIsStatic ? ('static' as const) : offline,
        }
      : { path: null, variant: 'thumb' as const };
  }
  const transfer = originalOnly
    ? transferIdInput.safeParse(q.get('transferId') ?? undefined)
    : null;
  // 非省流量模式下请求聊天缩略图时，优先拉取消息自带的官方小图（198/720），避免为缩略图等待整张原图下载。
  const triedThumb = canTryThumb && q.get('autoOriginal') !== '1' && !transfer?.success;
  if (triedThumb) {
    const thumbnail = await services.mediaDownload.thumbnail?.(small, false, signal);
    check();
    if (thumbnail) return { path: thumbnail, variant: 'thumb' as const };
  }
  if (direct && !restricted) {
    const directUrl = services.mediaDownload.directImageUrl(token, rkeyTypes);
    if (directUrl || direct === 'only')
      return { path: null, variant: 'unknown' as const, directUrl };
  }
  const opts = {
    originalUrl: q.get('orig') ?? '',
    signal,
    rkeyTypes,
    reportActivity: Boolean(transfer?.success && transfer.data && q.get('autoOriginal') !== '1'),
    ...(autoOriginalMaxBytes ? { maxBytes: autoOriginalMaxBytes } : {}),
  };
  const page = transferIdInput.safeParse(q.get('pageId') ?? undefined);
  const downloaded =
    transfer?.success && transfer.data
      ? await observeDownload(services, transfer.data, (update, setResume) => {
          let paused = false;
          const pageId = opts.reportActivity && page.success ? page.data : undefined;
          const messageSource = pageId
            ? taskMessageSourceInput.safeParse({
                kind: 'conversation',
                conv: q.get('taskConv'),
                conversationKind: q.get('taskPeer'),
                msgId: q.get('taskMsgId'),
              }).data
            : undefined;
          return services.mediaDownload.download(
            token,
            {
              ...opts,
              activityMessageSource: messageSource,
              activity: pageId
                ? {
                    pageId,
                    onState(state, resume) {
                      paused = state.paused;
                      setResume(resume);
                      update({
                        phase: 'download',
                        received: state.received,
                        total: state.total,
                        paused,
                      });
                    },
                  }
                : undefined,
            },
            (received, total) => update({ phase: 'download', received, total, paused }),
          );
        })
      : await services.mediaDownload.download(token, opts);
  if (downloaded && stickerMd5)
    await services.mediaDownload.rememberChatSticker(stickerMd5, downloaded, signal);
  check();
  if (!downloaded) {
    const offline = services.mediaDownload.onlineUnavailableReason?.({
      fileToken: token,
      originalUrl: orig,
      thumbnailUrl: triedThumb ? small : undefined,
      rkeyTypes,
    });
    if (offline) {
      return {
        path: null,
        variant: 'downloaded' as const,
        offlineReason: context.accountIsStatic ? ('static' as const) : offline,
      };
    }
  }
  return { path: downloaded, variant: 'downloaded' as const };
}

/** OCR 只补取原图；缩略图由调用方保留作回退。 */
export function resolveOcrChatImageFile(
  source: URLSearchParams,
  autoDownloadOriginal: boolean,
  check?: () => void,
  signal?: AbortSignal,
) {
  const q = new URLSearchParams(source);
  q.set('v', 'original');
  q.delete('preview');
  q.delete('transferId');
  q.delete('pageId');
  q.delete('intent');
  q.delete('localOnly');
  q.delete('autoOriginal');
  if (networkScope.getStore()?.restricted) q.set('ds', '1');
  q.set(autoDownloadOriginal ? 'autoOriginal' : 'localOnly', '1');
  return resolveChatImageFileInner(q, check, signal, undefined, false);
}

type DirectMode = 'prefer' | 'only';
type DirectMedia = { url: string; kind: 'image' | 'video' | 'voice' };
const DIRECT_TYPE = 'application/x-weq-direct+json';

function directResponse(url: string, kind: DirectMedia['kind']) {
  return Response.json(
    { url, kind },
    { headers: { 'Content-Type': DIRECT_TYPE, 'Cache-Control': 'no-store' } },
  );
}

/** 保存前只查本地缓存和临时链接。命中缓存或不支持时交给已有保存任务。 */
export async function resolveDirectMedia(
  request: Request,
  check: () => void,
): Promise<DirectMedia | null> {
  const url = new URL(request.url);
  if (
    url.protocol !== 'weq-media:' ||
    !(
      ['pic', 'video', 'flashpic', 'album'].includes(url.hostname) ||
      (url.hostname === 'ptt' && url.searchParams.get('format') === 'raw')
    )
  )
    return null;
  const response = await handleMediaRequest(request, check, {
    cacheVideo: false,
    directOnly: true,
  });
  if (response.headers.get('content-type') !== DIRECT_TYPE) {
    await response.body?.cancel();
    return null;
  }
  const result = (await response.json()) as DirectMedia;
  check();
  return result;
}

export async function handleMediaRequest(
  request: Request,
  check?: () => void,
  options?: { cacheVideo?: boolean; directOnly?: boolean },
): Promise<Response> {
  try {
    const query = new URL(request.url).searchParams;
    const kind = new URL(request.url).hostname;
    const restricted = await hostDataSaver(query.get('ds') === '1', query.get('cid') ?? undefined);
    const direct =
      (options?.directOnly || request.headers.get('x-weq-direct') === '1') &&
      !restricted &&
      tryGetHost()?.remoteClient &&
      (kind === 'video' ||
        kind === 'flashpic' ||
        kind === 'album' ||
        (kind === 'ptt' && query.get('format') === 'raw') ||
        (kind === 'pic' &&
          query.get('v') !== 'thumb' &&
          query.get('recv') !== '1' &&
          query.get('preview') !== '1')) &&
      query.get('localOnly') !== '1' &&
      query.get('cacheOnly') !== '1' &&
      getAppContext().bootstrap?.userConfig.getSettings().preferRemoteCdn;
    if (options?.directOnly && !direct) return new Response(null, { status: 204 });
    const intent =
      query.get('intent') === 'interactive'
        ? 'interactive'
        : (kind === 'avatar' && query.get('v') === 'small') ||
            (kind === 'pic' && query.get('v') === 'thumb') ||
            (kind === 'video' && query.get('v') === 'thumb') ||
            kind === 'filethumb'
          ? 'thumbnail'
          : 'prefetch';
    const serve = () =>
      networkScope.run(
        {
          restricted,
          intent,
          clientId: query.get('cid') ?? undefined,
          resource:
            kind === 'avatar'
              ? 'avatar'
              : kind === 'video' && query.get('v') === 'thumb'
                ? 'video-cover'
                : kind === 'mface' || (kind === 'pic' && query.get('recv') === '1')
                  ? 'emoji'
                  : kind === 'pic' ||
                      kind === 'filethumb' ||
                      (kind === 'file' &&
                        isChatImageFileCandidate({
                          type: 'file',
                          data: { fileName: query.get('name') ?? '' },
                        }))
                    ? 'image'
                    : kind.startsWith('dress') || kind === 'qqshow' || kind === 'redbag'
                      ? 'dress'
                      : undefined,
        },
        () =>
          currentRequest.run(request, async () => {
            const response = await routeMediaRequest(
              request,
              options?.cacheVideo,
              direct ? (options?.directOnly ? 'only' : 'prefer') : undefined,
            );
            if (response.headers.get('content-type') === DIRECT_TYPE) return response;
            return withCors(
              request.headers.get('x-weq-web') === '1'
                ? new ManagedDownload().response(response)
                : response,
            );
          }),
      );
    return await (check ? mediaBinding.run(check, serve) : serve());
  } catch (e) {
    // 路由内部已经有 try/catch；这里兜住「连 AppContext 都还没初始化」这类
    // 早期错误 —— 否则响应连跨源头都没有，dev 里会被误报成 CORS 失败。
    console.error('[media] request failed:', e);
    return withCors(new Response('media error', { status: 500 }));
  }
}

async function routeMediaRequest(
  request: Request,
  cacheVideo?: boolean,
  direct?: DirectMode,
): Promise<Response> {
  {
    const url = new URL(request.url);
    const kind = url.hostname;
    const q = url.searchParams;

    if (kind === 'exportviewer') {
      const path = await viewerMedia(q.get('id') ?? '', q.get('path') ?? '');
      if (!path) return notFound('export media unavailable');
      const response = await streamFile(path, request, { sniffMediaType: true });
      const headers = new Headers(response.headers);
      if (response.ok && q.get('download') === '1') {
        const name = mediaDownloadName(path, headers.get('Content-Type') ?? '');
        const filename = encodeURIComponent(toUSVString(name)).replace(
          /['()*]/g,
          (char) => `%${char.charCodeAt(0).toString(16)}`,
        );
        headers.set('Content-Disposition', `attachment; filename*=UTF-8''${filename}`);
      }
      headers.set('Content-Security-Policy', "default-src 'none'; sandbox");
      headers.set('X-Content-Type-Options', 'nosniff');
      headers.set('Cache-Control', 'no-store');
      return new Response(response.body, { status: response.status, headers });
    }

    // 装扮资源只依赖 bootstrap 的缓存,不需要打开的账号 —— 放在 services 断言之前。
    if (kind === 'dress') {
      try {
        return await dressRemoteResponse(q.get('src') ?? '', request);
      } catch (e) {
        console.error('[media] dress failed:', e);
        return new Response('media error', { status: 500 });
      }
    }

    // 礼物商城图片:只放行 gtimg CDN,同样主进程代取 + 落盘。
    if (kind === 'gift') {
      try {
        if (q.get('v') === 'animation') {
          const { giftAnimationResponse } = await import('./gift_animation');
          return await giftAnimationResponse(q.get('src') ?? '', request.signal);
        }
        return await giftRemoteResponse(q.get('src') ?? '', request);
      } catch (e) {
        console.error('[media] gift failed:', e);
        return new Response('media error', { status: 500 });
      }
    }

    // QQ 秀形象图:同装扮一样只放行 qqshow CDN,主进程代取 + 落盘缓存。
    if (kind === 'qqshow') {
      try {
        return await qqshowRemoteResponse(q.get('src') ?? '', request);
      } catch (e) {
        console.error('[media] qqshow failed:', e);
        return new Response('media error', { status: 500 });
      }
    }

    // 链接卡片的封面图：字节是 LinkPreviewService 抓来验过魔数后落的盘,只按 id 取,
    // 不接受 url —— 渲染层无法用它当任意 URL 的代理。同样不需要打开的账号。
    if (kind === 'linkpreview') {
      const svc = getAppContext().bootstrap?.linkPreview;
      const blob = svc ? await svc.readImage(q.get('id') ?? '') : null;
      if (!blob) return notFound('link preview image not found');
      return new Response(new Uint8Array(blob.data), {
        status: 200,
        headers: { 'Content-Type': blob.contentType, 'Cache-Control': 'public, max-age=86400' },
      });
    }

    // 红包皮肤封面：按「更可靠的来源优先」逐档回退，第一个拿到字节的胜出；全部失败才 404
    // （渲染层据此回退默认封面图）。每一档都走 avatarCache 落盘缓存（都是公开 CDN 图）：
    //   1. 离线目录（resources/redpack/skins.json 记的 preview）—— 多数皮肤封面并不在
    //      固定路径下，硬拼 aio.png 会 404；这一步不联网、不依赖在线实例。
    //   2. 在线现查（SsoGetSkinInfo）—— **只在离线目录没记 / 取字节失败时**才发；
    //      要求有账号会话、QQ 在线、且未开完全离线模式。
    //   3. aio 硬拼（redpackSkin/<id>/aio.png）—— 老客户端路径，现查也没结果时的兜底。
    //
    // 惰性很关键：在线那档是按需 `await`，不被命中前面的档时调用 —— 否则每渲染一张
    // 红包卡片都会白发一次服务端请求（离线目录本来就覆盖了绝大多数皮肤）。
    if (kind === 'redbag') {
      const skinId = q.get('id') ?? '';
      if (!/^\d+$/.test(skinId)) return notFound('invalid skin id');
      const cache = getAppContext().bootstrap?.avatarCache;
      if (!cache) return notFound('redbag skin cache unavailable');

      const variant = q.get('v');
      // 展柜仅使用目录记录的大图及封面。旧皮肤的 popup 可能已从 CDN 下线。
      let attempts: Array<() => string | null | Promise<string | null>>;
      if (variant === 'large') {
        const fields = ['popup', 'image', 'preview', 'background'] as const;
        attempts = fields.map((field) => () => redPackSkinField(skinId, field));
      } else if (
        variant === 'preview' ||
        variant === 'popup' ||
        variant === 'background' ||
        variant === 'image'
      ) {
        attempts = [() => redPackSkinField(skinId, variant)];
      } else {
        attempts = [
          () => resourceSkinCover(skinId),
          () => onlineRedbagCover(skinId),
          () => `https://moggy-1251316161.file.myqcloud.com/redpackSkin/${skinId}/aio.png`,
        ];
      }
      for (const resolve of attempts) {
        const src = await resolve();
        if (!src) continue;
        const response = await serveCachedRemoteMedia(request, {
          cache,
          url: src,
          subdir: 'redpack',
          resource: 'dress',
        });
        if (response) return response;
      }
      return notFound('redbag skin fetch failed');
    }

    // 通话录音：只依赖全局设置与平台路径，不需要账号会话（关掉账号后仍要能回放
    // 已经录下来的文件）。走 `call_recording_store.resolve`，它自己校验索引里的
    // 文件名没有逃出录音根。
    if (kind === 'recording') {
      const id = q.get('id') ?? '';
      if (!id) return notFound('recording needs id');
      const root = recordingRoot();
      if (!root) return notFound('recording store unavailable');
      const path = await new CallRecordingStore(root).resolve(id);
      return path ? fileResponse(path) : notFound('recording not found');
    }

    // 走到这里的 kind 都需要账号会话（离线查看等免账号分支已在上面提前返回）。
    // 未知 kind 也走这条断言，随后由下面的 switch default 报「unknown media kind」。
    // 没有账号会话（含 AppContext 尚未初始化）→ 统一 404。别让 getAppContext
    // 的 assert 冒出去：协议层抛异常时 Chromium 只会看到一个没有 CORS 头的失败，
    // 排查时会被误读成跨源问题。
    let services: ReturnType<typeof getAppContext>['services'];
    try {
      mediaBinding.getStore()?.();
      services = getAppContext().services;
    } catch {
      return notFound('no account session');
    }
    if (!services) return notFound('no account session');
    if (kind === 'ai-image') {
      return fileResponse(aiImageAssetPath(q.get('id') ?? ''));
    }

    // 装扮字体:清单里记的 ttf 绝对路径。放在这里(而不是 weq-asset)是因为
    // weq-asset 只服务仓库的 resources/ 树,读不了账号缓存目录。
    // `revalidate`：这两个文件是**就地重写**的（升级后字体被重新派生、帧图重导出，
    // 路径/文件名都不变），默认的裸响应会让渲染进程拿着上一版字节。带 `no-cache` +
    // `Last-Modified` 后 Chromium 用 `If-Modified-Since` 重问，文件没变答 304（几乎零成本），
    // 变了就拿到新字节。渲染侧另外给 url 拼了派生版本戳（见 resourceUrl），两者互补：
    // 版本戳解决“同一会话里已注册的 face/已解码的图片 ”这种 http 缓存之外的身份问题。
    if (kind === 'dressfont') {
      const id = Number(q.get('id') ?? '0');
      const path = id ? services.dressInstall.fontFile(id) : null;
      return path ? revalidatingFileResponse(path) : notFound('dress font not installed');
    }

    // 字体的 eimg 炫彩帧(炫彩/场景字体独有,见服务侧 fontFrameFile)。与 dressbubble
    // 同构:一个 `frame` 取一帧,帧序按 sidecar 里的变体分组展开。
    if (kind === 'dressfontfx') {
      const id = Number(q.get('id') ?? '0');
      const frame = Number(q.get('frame') ?? '0');
      const path = id && frame > 0 ? services.dressInstall.fontFrameFile(id, frame) : null;
      return path
        ? decorationImageResponse(path, currentRequest.getStore(), true)
        : notFound('dress font fx frame not available');
    }

    // 走 protocol 兜底装上的气泡:九宫格 PNG 是从 static.zip 解出来的本地文件,
    // 上面的 `dress` 分支只放行 tianquan.gtimg.cn,所以本地这条要单独一支。
    // `frame` 有值时取整泡帧动画的某一帧(other.zip 解出来的,见 bubbleFrameFile)。
    if (kind === 'dressbubble') {
      const id = Number(q.get('id') ?? '0');
      const frame = Number(q.get('frame') ?? '0');
      const path = !id
        ? null
        : frame > 0
          ? services.dressInstall.bubbleFrameFile(id, frame)
          : services.dressInstall.bubbleFile(id);
      return path
        ? decorationImageResponse(path, currentRequest.getStore())
        : notFound('dress bubble not installed');
    }

    // 走 protocol 换的头像挂件动画帧:other.zip → aio_file.zip 解出的逐帧 PNG,
    // 由服务侧 DressService.resolvePendantAnimation 落盘。没有「不带 frame 取静态
    // 图」这一档 —— 挂件不设中间的静态兜底。
    if (kind === 'dresspendant') {
      const id = Number(q.get('id') ?? '0');
      const frame = Number(q.get('frame') ?? '0');
      const path = id && frame > 0 ? services.dressInstall.pendantFrameFile(id, frame) : null;
      return path
        ? decorationImageResponse(path, currentRequest.getStore())
        : notFound('dress pendant frame not available');
    }

    // 用户自选的聊天背景:已拷进本账号的装扮目录,路径由清单给 —— 不接受 url 传路径,
    // 免得变成一个能读任意本地文件的口子。
    if (kind === 'dressbg') {
      const conv = q.get('conv');
      const conversationKind = q.get('kind');
      const path = conv
        ? conversationKind === 'group' || conversationKind === 'c2c'
          ? services.dressConversations.backgroundFile(
              { kind: conversationKind, conv },
              q.get('v') ?? '',
            )
          : null
        : services.dressInstall.backgroundFile();
      return path ? fileResponse(path) : notFound('custom background not set');
    }

    const name = q.get('name') ?? '';
    const tMs = Number(q.get('t') ?? '0');
    const wantThumb = q.get('v') === 'thumb';
    // CDN fallback token: pic/ptt = fileToken; video thumb = videoToken; video
    // original = fileToken. Supplied by the renderer from the message element.
    const token = q.get('token') ?? '';

    try {
      switch (kind) {
        case 'pic': {
          // pic subType 1 = received animated emoji: lives under Emoji/emoji-recv
          // with no "original"; the displayable image comes back as `thumb`.
          const picType = q.get('recv') === '1' ? 'emoji' : 'pic';
          const context = getAppContext();
          const services = context.services;
          const configId = services?.accountConfig?.getRecord()?.configId;
          const scope =
            (direct || request.headers.get('x-weq-web') === '1') && configId && context.account
              ? JSON.stringify([String(context.account.context.uin), configId])
              : undefined;
          const scopedUrl = q.get('cacheScope');
          if (scopedUrl && scopedUrl !== scope) return notFound('image account changed');
          const check = () => {
            request.signal.throwIfAborted();
            mediaBinding.getStore()?.();
            if (
              scope &&
              (getAppContext().services !== services ||
                services?.accountConfig.getRecord()?.configId !== configId)
            )
              throw new Error('账号数据源已切换');
          };
          const { path, deferred, offlineReason, directUrl } = await bounded(
            resolveChatImageFile(q, check, request.signal, direct),
            request.signal,
          );
          check();
          if (directUrl) return directResponse(directUrl, 'image');
          const thumbCacheRoot = context.platform?.appDataRoot();
          const thumbCacheDir = thumbCacheRoot
            ? join(thumbCacheRoot, 'cache', 'chat-thumbs')
            : undefined;
          const respond = (path: string) =>
            wantThumb && picType !== 'emoji'
              ? chatImageResponse(
                  path,
                  currentRequest.getStore(),
                  check,
                  q.get('ds') === '1' || q.get('poster') === '1',
                  scope,
                  Boolean(scopedUrl),
                  thumbCacheDir,
                )
              : picType === 'emoji'
                ? cachedMediaFileResponse(path)
                : streamFile(path, currentRequest.getStore(), { sniffImageType: true });
          if (deferred) return deferredMediaResponse();
          if (offlineReason) return offlineMediaResponse(offlineReason);
          return path ? await respond(path) : notFound('pic not found');
        }
        case 'file':
        case 'video': {
          const attachment = kind === 'file';
          const imageFile =
            attachment && isChatImageFileCandidate({ type: 'file', data: { fileName: name } });
          if (attachment && !isMovFileName(name) && !imageFile)
            return notFound('unsupported file preview');
          // ?v=thumb → cover image (rkey is fine for covers); otherwise →
          // original mp4, completed via OIDB (rkey doesn't work for video
          // originals, so it's intentionally not attempted).
          if (!attachment && wantThumb) {
            const cover = q.get('cover');
            const coverMsgId = q.get('msgId') ?? '';
            const coverConv = q.get('conv') ?? '';
            const coverPeerUid = q.get('peerUid') ?? '';
            const coverFwdMsgId = q.get('fwdMsgId') ?? '';
            const coverFwdKind = forwardCacheKindInput.safeParse(q.get('fwdKind')).data;
            const coverFwdResId = q.get('fwdResId') ?? undefined;
            const coverGroupId = Number(coverConv) || 0;
            const accountServices = services;
            const configId = accountServices.accountConfig?.getRecord()?.configId;
            const checkCover = () => {
              request.signal.throwIfAborted();
              mediaBinding.getStore()?.();
              if (
                getAppContext().services !== accountServices ||
                accountServices.accountConfig?.getRecord()?.configId !== configId
              )
                throw new Error('账号数据源已切换');
            };
            checkCover();
            // 有消息定位和明确封面标识时，先确认它们属于同一元素。不能先按文件名
            // 命中另一段视频，也不能把本片的 fileToken 当作封面的 videoToken。
            const scopedCover =
              token && (coverMsgId || coverFwdMsgId || coverFwdKind || coverFwdResId);
            const found = scopedCover
              ? await findMediaElement(
                  coverMsgId,
                  'video',
                  token,
                  coverFwdMsgId,
                  coverFwdKind,
                  coverFwdResId,
                  undefined,
                  'cover',
                )
              : null;
            checkCover();
            if (scopedCover && found?.element.videoToken !== token)
              return notFound('video cover not found');
            const digest = found?.element.channelParams;
            const coverHash =
              digest instanceof Uint8Array && digest.length === 16
                ? Buffer.from(digest).toString('hex')
                : undefined;
            const names = found
              ? [found.element.coverFileName, coverHash, found.element.fileName]
              : [cover, name];
            for (const candidate of new Set(names)) {
              if (!candidate) continue;
              const { thumb } = await services.fileSearch.findFile(tMs, candidate, 'video');
              checkCover();
              if (thumb) return fileResponse(thumb);
            }
            if (!token) return notFound('video cover not found');
            const boot = getAppContext().bootstrap;
            if (!boot) return notFound('video cover cache unavailable');
            const coverCacheDir = join(boot.userConfig.cacheDir('media'), 'video-cover');
            const coverCachePath = oidbCachePath(coverCacheDir, token, '.jpg');
            if (existsSync(coverCachePath)) {
              const cachedResponse = await fileResponse(coverCachePath);
              checkCover();
              return cachedResponse;
            }
            const coverOffline = resolveAccountOfflineReason(getAppContext(), accountServices);
            if (coverOffline) return offlineMediaResponse(coverOffline);
            if (!scopedNetworkAllowed('video-cover')) return deferredMediaResponse();
            // 封面不是独立文件，而是视频 NTV2 富媒体记录的 files[1] 子文件：
            // 用 videoToken 走与原片同一组 OIDB 命令，节点 subType=100 / type=1。
            const element =
              found?.element ??
              ({ kind: 'video', fileToken: '', videoToken: token } as MediaElement);
            const coverScene = q.get('scene');
            const convKind: 'group' | 'c2c' =
              found?.conv ??
              (coverScene === 'group'
                ? 'group'
                : coverScene === 'c2c'
                  ? 'c2c'
                  : /^\d+$/.test(coverConv)
                    ? 'group'
                    : 'c2c');
            const peerUid =
              convKind === 'group'
                ? undefined
                : await resolveC2cPeerUid(
                    accountServices,
                    coverConv,
                    coverMsgId,
                    Boolean(coverFwdMsgId || coverFwdKind || coverFwdResId),
                    coverPeerUid,
                  );
            checkCover();
            let coverUrl: string | null = null;
            try {
              const options = peerUid ? { peerUid } : undefined;
              coverUrl =
                found?.conv === null
                  ? await accountServices.mediaUrl.resolveVideoCoverUrlUnknownScene(
                      coverGroupId,
                      element,
                      options,
                    )
                  : await accountServices.mediaUrl.resolveVideoCoverUrl(
                      convKind,
                      coverGroupId,
                      element,
                      options,
                    );
            } catch (error) {
              console.error('[media] video cover OIDB resolve failed:', error);
              return notFound('video cover not found');
            }
            checkCover();
            if (!coverUrl) return notFound('video cover not found');
            if (direct && coverUrl.startsWith('https://')) return directResponse(coverUrl, 'image');
            if (direct === 'only') return notFound('unsupported cover source');
            const coverDownload = await bounded(
              downloadUrlToFile(coverUrl, coverCachePath, { reportActivity: false }),
              request.signal,
            );
            checkCover();
            return coverDownload.ok
              ? fileResponse(coverCachePath)
              : notFound('video cover not found');
          }
          if (!attachment) {
            const { source } = await services.fileSearch.findFile(tMs, name, 'video');
            mediaBinding.getStore()?.();
            const local = source ?? services.mediaDownload?.sentMedia?.find('video', token);
            if (local) return fileResponse(local);
          }

          const msgId = q.get('msgId') ?? '';
          const conv = q.get('conv') ?? '';
          const explicitPeerUid = q.get('peerUid') ?? '';
          const fwdMsgId = q.get('fwdMsgId') ?? '';
          const fwdKind = forwardCacheKindInput.safeParse(q.get('fwdKind')).data;
          const fwdResId = q.get('fwdResId') ?? undefined;
          const groupId = Number(conv) || 0;
          const accountServices = services;
          const configId = accountServices.accountConfig?.getRecord()?.configId;
          const scope = JSON.stringify([getAppContext().account?.context.uin, configId]);
          const checkAccount = () => {
            if (
              getAppContext().services !== accountServices ||
              accountServices.accountConfig?.getRecord()?.configId !== configId
            )
              throw new Error('账号数据源已切换');
          };
          const checkBinding = () => {
            mediaBinding.getStore()?.();
            checkAccount();
          };
          const checkPlayback = () => {
            request.signal.throwIfAborted();
            checkBinding();
          };
          checkPlayback();
          const file = attachment
            ? await findMediaElement(msgId, 'file', token, fwdMsgId, fwdKind, fwdResId, name)
            : null;
          checkPlayback();
          if (attachment) {
            if (
              !file ||
              file.element.fileName !== name ||
              (token && file.element.fileToken !== token)
            )
              return notFound('video attachment not found');
            const chatSource = {
              kind: 'chat-file' as const,
              msgId,
              name,
              token,
              conv,
              fwdMsgId,
              fwdKind,
              fwdResId,
            };
            const local =
              (await resolveRecordedChatFile(services, chatSource, file, { exact: true })) ??
              (await resolveSavedMediaFile(services, chatSource, elementFileMeta(file.element)));
            checkPlayback();
            if (imageFile) {
              if (local) {
                const response = await fileImageOriginalResponse(local.path, request);
                if (response) return response;
              }
              const boot = getAppContext().bootstrap;
              const cachePath = boot
                ? oidbCachePath(
                    join(boot.userConfig.cacheDir('media'), 'file-orig'),
                    JSON.stringify([
                      'file-orig',
                      scope,
                      msgId,
                      groupId,
                      fwdMsgId,
                      fwdKind,
                      fwdResId,
                      token,
                      name,
                    ]),
                    '.img',
                  )
                : null;
              if (cachePath && existsSync(cachePath)) {
                const response = await fileImageOriginalResponse(cachePath, request);
                if (response) return response;
              }
              if (q.get('localOnly') === '1') return notFound('file original not cached');
              let previewMaxBytes = MAX_FILE_IMAGE_PREVIEW_BYTES;
              if (q.get('autoOriginal') === '1' && networkScope.getStore()?.restricted) {
                const normal = previewOriginalPreferences();
                const behavior = transferBehavior();
                const sizeBytes =
                  typeof file.element.fileSize === 'number' && file.element.fileSize > 0
                    ? file.element.fileSize
                    : undefined;
                if (
                  !allowPreviewAutoOriginal(
                    true,
                    sizeBytes,
                    normal.enabled,
                    normal.maxMiB,
                    behavior,
                  )
                )
                  return deferredMediaResponse();
                const limitMiB = effectivePreviewOriginalLimitMiB(
                  true,
                  normal.enabled,
                  normal.maxMiB,
                  behavior,
                );
                if (limitMiB && limitMiB > 0)
                  previewMaxBytes = Math.min(
                    MAX_FILE_IMAGE_PREVIEW_BYTES,
                    Math.floor(limitMiB * 1024 * 1024),
                  );
              }
              if (!boot || !cachePath) return notFound('file image cache unavailable');
              if (file.element.fileSize && file.element.fileSize > MAX_FILE_IMAGE_PREVIEW_BYTES)
                return notFound('file image too large for preview');
              const signed = await bounded(
                file.conv === null
                  ? accountServices.mediaUrl.resolveFileUrlUnknownScene(groupId, file.element, name)
                  : accountServices.mediaUrl.resolveFileUrl(file.conv, groupId, file.element, name),
                request.signal,
              ).catch(() => '');
              checkPlayback();
              if (!signed) return notFound('file image url unavailable');
              const downloaded = await downloadUrlToFile(signed, cachePath, {
                signal: request.signal,
                expectedKind: 'image',
                maxBytes: previewMaxBytes,
                attempts: 1,
                reportActivity: false,
              });
              checkPlayback();
              if (!downloaded.ok) return notFound('file image download failed');
              return (
                (await fileImageOriginalResponse(cachePath, request)) ??
                notFound('file image invalid')
              );
            }
            if (local) return movPlaybackResponse(await fileResponse(local.path));
          }
          // 本地缺片时现签 URL 并按播放器 Range 流式读取；完整收取后才发布缓存。
          const boot = getAppContext().bootstrap;
          if (!boot || (!file && !token)) return notFound('video not found');
          const cacheDir = join(boot.userConfig.cacheDir('media'), 'video');
          const identity = JSON.stringify([
            scope,
            token,
            msgId,
            groupId,
            fwdMsgId,
            fwdKind,
            fwdResId,
          ]);
          const key = file ? JSON.stringify(['file', identity, name]) : identity;
          const cachePath = oidbCachePath(cacheDir, file ? key : token, file ? '.mov' : '.mp4');
          if (existsSync(cachePath)) {
            const response = await fileResponse(cachePath);
            return file ? movPlaybackResponse(response) : response;
          }
          const videoOffline = resolveAccountOfflineReason(getAppContext(), accountServices);
          if (videoOffline) return offlineMediaResponse(videoOffline);
          // 渲染端失败后探针（HEAD）仅用于区分离线不可获取，不重新触发 OIDB 签名与流式下载。
          if (request.method === 'HEAD') return notFound('video not found');
          const sign = async () => {
            if (file) {
              return file.conv === null
                ? accountServices.mediaUrl.resolveFileUrlUnknownScene(groupId, file.element, name)
                : accountServices.mediaUrl.resolveFileUrl(file.conv, groupId, file.element, name);
            }
            const found = await findMediaElement(
              msgId,
              'video',
              token,
              fwdMsgId,
              fwdKind,
              fwdResId,
              undefined,
              'original',
            );
            checkAccount();
            if (!found || found.element.fileToken !== token) return null;
            const peerUid =
              found.conv === 'group'
                ? undefined
                : await resolveC2cPeerUid(
                    accountServices,
                    conv,
                    msgId,
                    Boolean(fwdMsgId || fwdKind || fwdResId),
                    explicitPeerUid,
                  );
            checkAccount();
            try {
              return found.conv === null
                ? peerUid
                  ? await accountServices.mediaUrl.resolveVideoUrlUnknownScene(
                      groupId,
                      found.element,
                      { peerUid },
                    )
                  : await accountServices.mediaUrl.resolveVideoUrlUnknownScene(
                      groupId,
                      found.element,
                    )
                : peerUid
                  ? await accountServices.mediaUrl.resolveVideoUrl(
                      found.conv,
                      groupId,
                      found.element,
                      { peerUid },
                    )
                  : await accountServices.mediaUrl.resolveVideoUrl(
                      found.conv,
                      groupId,
                      found.element,
                    );
            } catch (error) {
              console.error('[media] video OIDB resolve failed:', error);
              return null;
            }
          };
          const play = async (url: Promise<string | null>) => {
            const signed = await bounded(url, request.signal);
            checkPlayback();
            if (!signed) return notFound('video OIDB returned empty url');
            if (direct && signed.startsWith('https://')) return directResponse(signed, 'video');
            if (direct === 'only') return notFound('unsupported video source');
            const response = await videoPreviewResponse(
              signed,
              cachePath,
              request,
              checkBinding,
              cacheVideo,
              scope,
            );
            return file ? movPlaybackResponse(response) : response;
          };
          if (cacheVideo === false) return await play(sign());
          const signed = videoPreviewSource(accountServices, key, sign);
          const response = await play(signed.url);
          if (!signed.reused || response.status !== 502) return response;
          await response.body?.cancel();
          checkPlayback();
          signed.invalidate();
          return await play(videoPreviewSource(accountServices, key, sign).url);
        }
        case 'filethumb': {
          const msgId = q.get('msgId') ?? '';
          const token = q.get('token') ?? '';
          const name = q.get('name') ?? '';
          const conv = q.get('conv') ?? '';
          const fwdMsgId = q.get('fwdMsgId') ?? '';
          const fwdKind = forwardCacheKindInput.safeParse(q.get('fwdKind')).data;
          const fwdResId = q.get('fwdResId') ?? undefined;
          if (!msgId || !token || !name)
            return notFound('file thumbnail needs message, token and name');
          const accountServices = services;
          const bootstrap = getAppContext().bootstrap;
          if (!bootstrap) return notFound('file thumbnail cache unavailable');
          const check = () => {
            mediaBinding.getStore()?.();
            if (getAppContext().services !== accountServices) throw new Error('账号数据源已切换');
          };
          const found = await findMediaElement(
            msgId,
            'file',
            token,
            fwdMsgId,
            fwdKind,
            fwdResId,
            name,
          );
          check();
          if (
            !found ||
            found.element.fileToken !== token ||
            found.element.fileName !== name ||
            !isChatImageFileCandidate({ type: 'file', data: { fileName: name } })
          )
            return notFound('file image not found');
          const groupId = Number(conv) || 0;
          const scope = networkScope.getStore();
          const offlineOnly =
            q.get('localOnly') === '1' ||
            (Boolean(scope?.restricted) &&
              scope?.intent !== 'interactive' &&
              transferBehavior().dataSaverImageLoading === 'none');
          const path = await cachedChatFileThumbnail({
            cacheDir: bootstrap.userConfig.cacheDir('media'),
            identity: chatFileThumbnailCacheIdentity({
              accountUin: getAppContext().account?.context.uin,
              msgId,
              fileToken: token,
              fileName: name,
              fwdMsgId,
              fwdKind,
              fwdResId,
            }),
            signal: request.signal,
            check,
            offlineOnly,
            resolveUrl: () =>
              found.conv === null
                ? accountServices.mediaUrl.resolveFileThumbnailUrlUnknownScene(
                    groupId,
                    found.element,
                    name,
                  )
                : accountServices.mediaUrl.resolveFileThumbnailUrl(
                    found.conv,
                    groupId,
                    found.element,
                    name,
                  ),
          });
          return path
            ? streamFile(path, request, { sniffMediaType: true })
            : notFound('file thumbnail not found');
        }
        case 'ptt': {
          const voiceInput = {
            t: tMs,
            name,
            token,
            msgId: q.get('msgId') ?? '',
            conv: q.get('conv') ?? '',
            peerUid: q.get('peerUid') ?? undefined,
            fwdMsgId: q.get('fwdMsgId') ?? undefined,
            fwdResId: q.get('fwdResId') ?? undefined,
            fwdKind: forwardCacheKindInput.safeParse(q.get('fwdKind')).data,
          };
          if (q.get('format') === 'raw') {
            const check = () => {
              request.signal.throwIfAborted();
              mediaBinding.getStore()?.();
            };
            const localSilk = await resolveVoiceSilk(services, voiceInput, check, true);
            if (localSilk) return streamFile(localSilk, request);
            if (direct) {
              const voiceUrl = token
                ? await resolveVoiceSilkUrl(services, voiceInput, check)
                : null;
              if (voiceUrl?.startsWith('https://')) return directResponse(voiceUrl, 'voice');
              if (direct === 'only') return notFound('unsupported voice source');
            }
            const silk = await resolveVoiceSilk(services, voiceInput, check, false);
            return silk ? streamFile(silk, request) : notFound('ptt not found');
          }
          const silk = await resolveVoiceSilk(services, voiceInput);
          if (!silk) return notFound('ptt not found');
          return await voiceResponse(silk, kind, request);
        }
        case 'mface': {
          const pack = q.get('pack') ?? '';
          const hash = q.get('hash') ?? '';
          if (!pack || !hash) return notFound('mface needs pack+hash');
          const context = getAppContext();
          const onlineAllowed = services.mediaDownload?.isOnlineAllowed?.() ?? true;
          // enc=tea → 商城表情包浏览器：下载 CDN 加密流，用 packId 恢复的 QQTEA
          // 密钥（或前端手动输入时间戳派生的 key）解密成 GIF。解密失败时回退到
          // 明文 CDN（raw GIF / PNG）与本地缓存路径，保证贴纸仍可显示。
          if (q.get('enc') === 'tea') {
            const key = developmentDressToolsEnabled() ? (q.get('key') ?? '') : '';
            if (!onlineAllowed) {
              const local = await services.emoji.getMarketFace(pack, hash, true);
              if (local) return cachedMediaFileResponse(local);
              return offlineMediaResponse(context.accountIsStatic ? 'static' : 'online-disabled');
            }
            let path = await services.emoji.getMarketPackImage(pack, hash, key || undefined);
            if (!path) path = await services.emoji.getMarketFace(pack, hash);
            return path ? cachedMediaFileResponse(path) : notFound('mface not found');
          }
          if (!onlineAllowed) {
            const local = await services.emoji.getMarketFace(pack, hash, true);
            if (local) return cachedMediaFileResponse(local);
            return offlineMediaResponse(context.accountIsStatic ? 'static' : 'online-disabled');
          }
          if (!scopedNetworkAllowed('emoji')) {
            const local = await services.emoji.getMarketFace(pack, hash, true);
            return local ? cachedMediaFileResponse(local) : deferredMediaResponse();
          }
          const path = await services.emoji.getMarketFace(pack, hash);
          return path ? cachedMediaFileResponse(path) : notFound('mface not found');
        }
        case 'sticker': {
          // AgentLab 克隆体的自定义表情包（蒸馏期缓存到 agentlab/stickers/<md5>.png）。
          const persona = q.get('persona') ?? '';
          const md5 = q.get('md5') ?? '';
          if (!persona || !md5) return notFound('sticker needs persona+md5');
          const path = services.agentLab.getStickerPath(persona, md5);
          return path ? fileResponse(path) : notFound('sticker not found');
        }
        case 'agentvoice': {
          // AgentLab 克隆体合成的语音（agentlab/agentvoice/<hash>.<ext>）。
          const id = q.get('id') ?? '';
          if (!id) return notFound('agentvoice needs id');
          const path = services.agentLab.getAgentVoicePath(id);
          return path ? fileResponse(path) : notFound('agentvoice not found');
        }
        case 'avatar': {
          // Local avatar cache (nt_data/avatar/{user,group,cover}). Three ways in:
          //   hash=<hash>    — an explicit file (本地资源 → 头像 browser)
          //   uid=<peer uid> — compute the file hash from the uid formula
          //   uin=<peer qq>  — same, translating uin→uid (group uin == uid)
          // `v=big|small` picks the resolution (the other is tried as backup).
          // `fb=<enc cdn url>` is the guaranteed fallback: on a local miss we
          // serve (and disk-cache) the CDN avatar, so the renderer needs only one
          // <img src> and its onError is the final glyph net.
          const scope = q.get('scope') ?? '';
          const hash = q.get('hash') ?? '';
          const uid = q.get('uid') ?? '';
          const uin = q.get('uin') ?? '';
          const variant = q.get('v') === 'small' ? 'small' : 'big';
          const fb = q.get('fb') ?? '';
          if (scope !== 'user' && scope !== 'group' && scope !== 'cover') {
            return notFound('avatar needs scope=user|group|cover');
          }
          // 三个来源（QQ 的 b_/s_、WeQ 的 CDN 磁盘缓存、CDN 本身）里取最新的一版：
          // 换头像后 QQ 往往只刷新缩略图，`b_` 会停在几个月前 —— 照旧无条件优先大图
          // 会永远显示旧头像（见 AvatarResourceService.resolveByUidFile 的实测）。
          //
          // 显式刷新（用户刚换过头像）跳过本地判定，强制回源；失败了再往下走本地兜底。
          const refresh = q.get('_weq_avatar_remote') === '1';
          if (fb && refresh) {
            const fresh = await avatarFallbackResponse(fb, true);
            if (fresh.ok || fresh.status === 304) return fresh;
          }
          // QQ 本地头像没有扩展名，Web 头像缓存仍需真实的图片 Content-Type。
          const serveLocalAvatar = (path: string) =>
            streamFile(path, request, { revalidate: true, sniffImageType: true });
          let local: AvatarLocalFile | null = null;
          if (hash) {
            // 本地资源浏览器按 hash 直取，没有「哪个更新」的语义。
            const path = await services.avatarResource.resolveFile(scope, hash, variant);
            local = path ? { path, variant, stale: false, mtimeMs: 0 } : null;
          } else if (uid) {
            local = await services.avatarResource.resolveByUidFile(scope, uid, variant);
          } else if (uin) {
            local = await services.avatarResource.resolveByUinFile(scope, uin, variant);
          }
          // 仅当 WeQ 磁盘缓存仍在有效期内且比本地文件新（例如刚显式回源刷新）时，才优先使用缓存；
          // 已过期的磁盘缓存不再反超本地文件，避免 CDN 边缘旧图覆盖 QQ 已更新的本地头像。
          const cachedAt =
            local && fb
              ? await getAppContext()
                  .bootstrap?.avatarCache.cachedAt(fb, 'avatar')
                  .catch(() => null)
              : null;
          const cacheFresh =
            local != null &&
            cachedAt != null &&
            cachedAt > local.mtimeMs &&
            Date.now() - cachedAt <= ttlForSubdir('avatar');
          if (local && !local.stale && !cacheFresh) return serveLocalAvatar(local.path);

          // 本地大图过期（只有缩略图是新的）或本地干脆没有 → 回源 CDN：它既比旧大图
          // 新，又比缩略图清晰。缓存比本地文件旧时强制重拉，否则直接用缓存字节。
          if (fb) {
            const fresh = await avatarFallbackResponse(
              fb,
              local ? { notOlderThanMs: local.mtimeMs } : false,
            );
            if (fresh.ok || fresh.status === 304) return fresh;
          }
          // CDN 拿不到（离线 / 无网）→ 至少显示当前头像的缩略图，别退回旧大图。
          if (local) return serveLocalAvatar(local.path);
          return notFound('avatar not found');
        }
        case 'cemoji': {
          // Custom-emoji cache (nt_data/Emoji/emoji-recv/<month> + personal_emoji).
          // scope+bucket+v pick the Ori/Thumb sub-dir; `file` is the exact on-disk
          // name (extension / `_size` suffix vary), and bytes stream off disk.
          const scope = q.get('scope') ?? '';
          const bucket = q.get('bucket') ?? '';
          const file = q.get('file') ?? '';
          const variant = q.get('v') === 'ori' ? 'ori' : 'thumb';
          const revision = q.get('previewRevision');
          const serve = (path: string) => {
            if (!revision || request.headers.get('x-weq-web') !== '1') return fileResponse(path);
            return streamFile(path, request, {
              sniffImageType: true,
              privateCache: {
                maxAge: 86_400,
                revision: (stat) =>
                  favoriteEmojiFileRevision(path, stat) === revision ? revision : null,
              },
            });
          };
          if (scope === 'favorite') {
            const path =
              bucket === '' && variant === 'ori'
                ? services.emoji.resolveCachedFavorite(file)
                : null;
            return path ? serve(path) : notFound('favorite emoji not found');
          }
          if (scope === 'favorite-remote') {
            if (bucket !== '' || variant !== 'ori' || !/^[0-9a-f]{32}$/i.test(file)) {
              return notFound('favorite emoji not found');
            }
            const path =
              services.emoji.resolveCachedFavoriteByHash(file) ??
              (await services.emoji.ensureFavoriteEmojiCachedByHash(file, request.signal));
            mediaBinding.getStore()?.();
            if (getAppContext().services !== services) return notFound('favorite emoji not found');
            return path ? serve(path) : notFound('favorite emoji not found');
          }
          if (scope !== 'recv' && scope !== 'personal') {
            return notFound('cemoji needs scope=recv|personal');
          }
          if (!file) return notFound('cemoji needs file');
          const path = await services.customEmoji.resolveFile(scope, bucket, variant, file);
          return path ? serve(path) : notFound('cemoji not found');
        }
        case 'relemoji': {
          // Related-emoji cache (nt_data/Emoji/emoji-related/emoji/<md5>/<gif>).
          // hash is the keyword's md5 dir; `file` is one plaintext gif in it.
          const hash = q.get('hash') ?? '';
          const file = q.get('file') ?? '';
          if (!hash || !file) return notFound('relemoji needs hash+file');
          const path = await services.relatedEmoji.resolveFile(hash, file);
          return path ? fileResponse(path) : notFound('relemoji not found');
        }
        case 'localfile': {
          // Media preview for a trusted local file: either under the account's
          // nt_data tree (QQ 自己的媒体缓存) or a file the user just picked in one
          // of our dialogs. The service re-validates the path AND that it's a real
          // file, so a crafted `path` can't read arbitrary files. Bytes stream off
          // disk (Range is honored, so local videos play / seek).
          const path = q.get('path') ?? '';
          if (!path) return notFound('localfile needs path');
          const resolved = await services.fileResource.resolveLocalFile(path);
          return resolved ? fileResponse(resolved) : notFound('localfile not found');
        }
        case 'localfilevoice': {
          // 同上，但语音：选进来的可能是 SILK（浏览器放不了），解码成缓存 WAV 再回；
          // 已经是可播格式（wav/mp3/m4a…）时 decode 失败，原样按后缀 MIME 流出。
          const path = q.get('path') ?? '';
          if (!path) return notFound('localfilevoice needs path');
          const resolved = await services.fileResource.resolveLocalFile(path);
          if (!resolved) return notFound('localfilevoice not found');
          return await voiceResponse(resolved, kind, request);
        }
        case 'localmedia': {
          // Local media caches (PhotoWall / Qzone / Pic / Video). `kind` picks the
          // tree; `rel` is the path relative to its root (bucket/name, or
          // month/Ori|Thumb/name). The service re-validates rel stays inside the
          // tree AND is a real file, so a crafted `rel` can't escape. Bytes (incl.
          // range requests for <video>) stream off disk.
          const mkind = q.get('kind') ?? '';
          const rel = q.get('rel') ?? '';
          if (!rel) return notFound('localmedia needs rel');
          const path = await services.mediaResource.resolveFile(mkind, rel);
          return path ? fileResponse(path) : notFound('localmedia not found');
        }
        case 'localvoice': {
          // Voice clip from the Ptt cache (本地资源 → 语音). `rel` is the path
          // relative to the Ptt root (`<month>/Ori/<name>`); the service
          // re-validates it stays inside the tree. The file is SILK, which no
          // browser plays, so it's decoded to a cached WAV before streaming.
          const rel = q.get('rel') ?? '';
          if (!rel) return notFound('localvoice needs rel');
          const silk = await services.mediaResource.resolveFile('ptt', rel);
          if (!silk) return notFound('localvoice not found');
          return await voiceResponse(silk, kind, request);
        }
        case 'album': {
          const kindHint = q.get('kind');
          return albumRemoteResponse(
            q.get('src') ?? '',
            direct,
            kindHint === 'video' ? 'video' : kindHint === 'image' ? 'image' : undefined,
          );
        }
        case 'flashcover': {
          const root = getAppContext().bootstrap?.userConfig.cacheDir('media');
          const account = services.accountConfig.getRecord()?.configId;
          if (!root || !account) return notFound('flash cover cache unavailable');
          return flashCoverResponse(
            services.flashTransferFiles.client,
            root,
            account,
            request,
            () => {
              mediaBinding.getStore()?.();
              if (
                getAppContext().services !== services ||
                services.accountConfig.getRecord()?.configId !== account
              )
                throw new Error('闪传预览账号已切换');
            },
          );
        }
        case 'flashpic': {
          // 闪照：`token` 是老式 offpic 路径，`spec` 是 0/198/720 三档。
          return flashPicResponse(q.get('token') ?? '', q.get('spec') ?? '198', direct);
        }
        default:
          return notFound(`unknown media kind: ${kind}`);
      }
    } catch (e) {
      if (request.signal.aborted) return new Response(null, { status: 499 });
      console.error(`[media] ${kind} failed:`, e);
      return new Response('media error', { status: 500 });
    }
  }
}
