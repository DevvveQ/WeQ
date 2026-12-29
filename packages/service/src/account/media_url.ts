import { networkFetch } from '@weq/network';
import { chatFileThumbnailUrl } from './file_image';
/**
 * MediaUrlService — resolve download URLs for group/private voice, video, and
 * file elements via the OIDB/NTV2 protocol.
 *
 * `mediaNodeFromElement` converts a parsed message element into a
 * {@link MediaIndexNode} so callers don't need to do the field mapping.
 * `fileToken` (field 45503) on video/ptt elements is the `fileUuid` the
 * NTV2 request needs. For group files the `fileToken` acts as `fileId`.
 */

import type { AccountSession } from '@weq/account';
import { isGroupTempChatType } from '@weq/codec';
import type { NtHelperBinding } from '@weq/native';
import { createWriteStream, createReadStream, constants } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, link, unlink, lstat, copyFile } from 'node:fs/promises';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { dirname } from 'node:path';
import {
  GetGroupFileUrl,
  GetGroupPttUrl,
  GetGroupVideoCoverUrl,
  GetGroupVideoUrl,
  GetPrivateFileUrl,
  GetPrivatePttUrl,
  GetPrivateVideoCoverUrl,
  GetPrivateVideoUrl,
  composeGroupFileDownloadUrl,
  type GroupFileDownload,
  type MediaIndexNode,
  type VideoCoverNodeInput,
} from '@weqbot/protocol';

export type { GroupFileDownload } from '@weqbot/protocol';

/** Minimal element surface used to build a {@link MediaIndexNode}. Compatible
 *  with `VideoElement`, `PttElement`, and `FileElement` from `@weq/codec`. */
export interface MediaElement {
  kind: string;
  fileToken: string;
  /** 原消息已确认的私聊目标。没有 tempGroupId 表示明确的普通私聊。 */
  privateRoute?: { peerUid: string; tempGroupId?: number };
  fileName?: string;
  filePath?: string;
  fileThumbLocalPath?: string;
  fileSize?: number;
  /** Lowercase hex md5 (preferred over md5Bytes when present). */
  md5?: string;
  md5Bytes?: Uint8Array;
  md5Bytes2?: Uint8Array;
  contentHash?: Uint8Array;
  /** Private-file transfer blob (field 45504) — the OIDB 0xe37 `fileHash`. */
  transferFlag45504?: string;
  imgWidth?: number;
  imgHeight?: number;
  /** 视频封面（缩略图）的 fileToken；NTV2 封面下载节点要用（本地库字段 45510）。 */
  videoToken?: string;
  /** 封面文件名（可能和视频同名，手机转发时独立）。 */
  coverFileName?: string;
  videoWidth?: number;
  videoHeight?: number;
  fileFlag45415?: number;
  /** NTV2 storeId（老 wire 解码带出，优先于 fileFlag45415）。 */
  storeId?: number;
  /** 群文件 busId（老 wire 解码带出，缺省 102）。 */
  busId?: number;
  videoFlag45421?: Uint8Array;
  /** Duration in seconds (video / ptt). */
  videoDuration?: number;
  /** Clip duration in seconds (ptt only; NTV2 node 的 time 槽位）。 */
  pttDuration?: number;
  uploadTime?: number;
  fileTTL?: number;
  subType?: number;
  isOriginal?: boolean;
  channelParams?: Uint8Array;
  videoFlag45863?: number;
}

/**
 * 把缺失消息漫游缓存里的渲染元素（RenderElement）还原成 {@link MediaElement}，
 * 供 OIDB 下载 URL 解析。缺失消息不在本地 msg 表，媒体补全/下载回查时用它兜底。
 * 渲染元素只保留前端展示需要的字段，下载必需的 fileToken 等都在里面；私聊文件的
 * fileHash（transferFlag45504 / md5）在缺失消息解码链路里没有保留，这里如实缺省。
 */
export function mediaElementFromRenderElement(el: { type: string; data?: unknown }): MediaElement {
  const d = (el.data ?? {}) as Record<string, unknown>;
  const s = (k: string): string => (typeof d[k] === 'string' ? d[k] : '');
  // 未记录的数值须保留缺省，否则会遮住时长、尺寸、storeId 和 busId 的后备值。
  const n = (k: string): number | undefined => {
    const value = d[k];
    const parsed = typeof value === 'string' && value.trim() ? Number(value) : value;
    return typeof parsed === 'number' && Number.isFinite(parsed) ? parsed : undefined;
  };
  // 渲染 data 里的字节字段存的是小写 hex 字符串（msg_view.toHex），还原成 bytes。
  const bytes = (k: string): Uint8Array | undefined => {
    const v = d[k];
    if (v instanceof Uint8Array) return v;
    if (typeof v === 'string') {
      if (v.length % 2 || !/^[a-f\d]+$/i.test(v)) return undefined;
      return Uint8Array.from(Buffer.from(v, 'hex'));
    }
    // 旧泡泡视频直接序列化了 Uint8Array 或 Buffer。只接纳连续且有效的字节。
    if (el.type !== 'bubbleVideo' || !v || typeof v !== 'object') return undefined;
    const raw = v as Record<string, unknown>;
    const values =
      raw.type === 'Buffer' && Array.isArray(raw.data)
        ? raw.data
        : Object.keys(raw).every((key, i) => key === String(i))
          ? Object.values(raw)
          : [];
    return values.length &&
      values.every((value) => Number.isInteger(value) && value >= 0 && value <= 255)
      ? Uint8Array.from(values)
      : undefined;
  };
  return {
    kind: el.type,
    fileToken: s('fileToken'),
    fileName: s('fileName'),
    filePath: s('filePath'),
    ...(s('fileThumbLocalPath') ? { fileThumbLocalPath: s('fileThumbLocalPath') } : {}),
    fileSize: n('fileSize'),
    imgWidth: n('imgWidth'),
    imgHeight: n('imgHeight'),
    videoToken: s('videoToken') || undefined,
    coverFileName: s('coverFileName') || undefined,
    videoWidth: n('videoWidth'),
    videoHeight: n('videoHeight'),
    videoDuration: n('videoDuration'),
    pttDuration: n('pttDuration'),
    uploadTime: n('uploadTime'),
    fileTTL: n('fileTTL'),
    subType: n('subType'),
    isOriginal: Boolean(d.isOriginal),
    md5: /^[a-f\d]{32}$/i.test(s('md5')) ? s('md5').toLowerCase() : undefined,
    md5Bytes: bytes('md5Bytes'),
    md5Bytes2: bytes('md5Bytes2'),
    contentHash: bytes('contentHash'),
    channelParams: bytes('channelParams'),
    videoFlag45421: bytes('videoFlag45421'),
    videoFlag45863: n('videoFlag45863'),
    fileFlag45415: n('fileFlag45415'),
    storeId: n('storeId'),
    busId: n('busId'),
    transferFlag45504: s('transferFlag45504') || undefined,
  };
}

/** Bytes → lowercase hex. */
function hexOf(bytes: Uint8Array | undefined): string {
  if (!bytes?.length) return '';
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += bytes[i]!.toString(16).padStart(2, '0');
  return out;
}

function textOrHexOf(bytes: Uint8Array | undefined): string {
  if (!bytes?.length) return '';
  const text = new TextDecoder().decode(bytes);
  return /^[\x20-\x7e]+$/.test(text) ? text : hexOf(bytes);
}

/**
 * Build a {@link MediaIndexNode} from a parsed message element. Only
 * `fileUuid` (= `fileToken`) is required; the rest fills the NTV2 node's
 * optional fields and doesn't block the URL resolution.
 */
export function mediaNodeFromElement(el: MediaElement): MediaIndexNode {
  const fileHash = el.md5 || hexOf(el.md5Bytes);
  const fileSha1 = hexOf(el.contentHash);

  const isVideo = el.kind === 'video' || el.kind === 'bubbleVideo';
  const typeInfo: MediaIndexNode['type'] = isVideo
    ? { type: 2, videoFormat: 1 }
    : el.kind === 'ptt'
      ? { type: 3, voiceFormat: 1 }
      : {};

  return {
    fileUuid: el.fileToken,
    fileSize: el.fileSize ?? 0,
    fileHash,
    fileSha1,
    fileName: el.fileName ?? '',
    width: el.videoWidth ?? el.imgWidth ?? 0,
    height: el.videoHeight ?? el.imgHeight ?? 0,
    // ptt 的时长走 pttDuration（videoDuration 只在 video 元素上有）。
    time: (el.kind === 'ptt' ? el.pttDuration : el.videoDuration) ?? 0,
    original: el.isOriginal ? 1 : 0,
    storeId: el.storeId ?? (isVideo ? el.fileFlag45415 : 1),
    uploadTime: el.uploadTime ?? 0,
    ttl: el.fileTTL ?? 0,
    subType: el.subType ?? 0,
    type: typeInfo,
    videoExt: isVideo
      ? {
          channelParams: hexOf(el.channelParams),
          videoFlag45421: hexOf(el.videoFlag45421),
          videoFlag45863: el.videoFlag45863 ?? 0,
        }
      : undefined,
  };
}

/**
 * 从视频元素构造 NTV2 封面下载节点。
 *
 * 封面与视频本体共用一份 NTV2 富媒体记录，所以直接复用视频的 OIDB 命令
 * （群 0x11EA_200 / 私聊 0x11E9_200），只把 `download.node` 换成封面子文件：
 * `fileUuid = videoToken`（45510）、`subType = 100`、`type = { type: 1 }`。
 * 封面宽高取 `imgWidth/imgHeight`（45411/45412），md5/sha1 取
 * `channelParams`（本地库为封面 md5）与 `videoFlag45421`（封面 sha1）。
 */
export function videoCoverFromElement(el: MediaElement): VideoCoverNodeInput | null {
  const fileUuid = el.videoToken?.trim();
  if (!fileUuid) return null;
  const storeId =
    el.storeId !== undefined && el.storeId > 0
      ? el.storeId
      : el.fileFlag45415 !== undefined && el.fileFlag45415 > 0
        ? el.fileFlag45415
        : undefined;
  return {
    fileUuid,
    ...(el.coverFileName ? { fileName: el.coverFileName } : {}),
    ...(el.channelParams?.length ? { fileHash: hexOf(el.channelParams) } : {}),
    ...(el.videoFlag45421?.length ? { fileSha1: hexOf(el.videoFlag45421) } : {}),
    ...(el.imgWidth ? { width: el.imgWidth } : {}),
    ...(el.imgHeight ? { height: el.imgHeight } : {}),
    ...(storeId !== undefined ? { storeId } : {}),
    ...(el.uploadTime !== undefined ? { uploadTime: el.uploadTime } : {}),
    ...(el.fileTTL !== undefined ? { ttl: el.fileTTL } : {}),
  };
}

export class MediaUrlService {
  private readonly selfUid: string;
  private readonly selfUin: string;
  private readonly profileInfo: AccountSession['profileInfo'];
  private readonly recentContacts: AccountSession['recentContacts'];
  private resolvedSelfUid: string | undefined;

  constructor(
    private readonly nt: Pick<NtHelperBinding, 'sendOidbPacket'>,
    session: AccountSession,
    private readonly resolvePid: () => number,
  ) {
    // Resolved once at session open — `uidMap` never holds the owner's row.
    this.selfUid = session.selfUid;
    this.profileInfo = session.profileInfo;
    this.recentContacts = session.recentContacts;
    this.selfUin = session.context.uin;
  }

  /**
   * 从 `recent_contact` 查该 c2c 会话是否为群临时会话（严格要求 `chatType = 100`
   * 且 `tempSourceGroupCode > 0`），返回来源群号供私聊 NTV2 下载（0x126d / 0x11e9）使用。
   */
  async resolveTempGroupId(peerUid?: string): Promise<number | undefined> {
    const uid = peerUid?.trim();
    if (!uid || /^\d+$/.test(uid)) return undefined;
    try {
      const rows = await this.recentContacts?.getByTargetUids([uid], { summaryOnly: true });
      let groupId: number | undefined;
      for (const row of rows ?? []) {
        if (row.targetUid && row.targetUid !== uid) continue;
        // 名册只作后备。好友、未知来源或不同来源群并存时，无法据此确认旧消息来自哪一群。
        if (!isGroupTempChatType(row.chatType)) return undefined;
        const id = Number(row.tempSourceGroupCode);
        if (!Number.isSafeInteger(id) || id <= 0 || (groupId !== undefined && groupId !== id))
          return undefined;
        groupId = id;
      }
      return groupId;
    } catch {
      return undefined;
    }
  }

  private async getSelfUid(): Promise<string> {
    if (this.selfUid) return this.selfUid;
    if (this.resolvedSelfUid !== undefined) return this.resolvedSelfUid;
    this.resolvedSelfUid = /^\d+$/.test(this.selfUin)
      ? await this.profileInfo.getUidByUin(BigInt(this.selfUin))
      : '';
    return this.resolvedSelfUid;
  }

  // ─── group ───

  async getGroupVideoUrl(groupId: number, node: MediaIndexNode): Promise<string> {
    return GetGroupVideoUrl.invoke(this.nt, this.resolvePid(), { groupId, node });
  }

  async getGroupVideoUrlFromElement(groupId: number, element: MediaElement): Promise<string> {
    return this.getGroupVideoUrl(groupId, mediaNodeFromElement(element));
  }

  /** 封面与视频本体共用一次 NTV2 下载，只是节点换成封面子文件。 */
  async getGroupVideoCoverUrl(groupId: number, cover: VideoCoverNodeInput): Promise<string> {
    return GetGroupVideoCoverUrl.invoke(this.nt, this.resolvePid(), { groupId, cover });
  }

  async getGroupVideoCoverUrlFromElement(
    groupId: number,
    element: MediaElement,
  ): Promise<string | null> {
    const cover = videoCoverFromElement(element);
    return cover ? this.getGroupVideoCoverUrl(groupId, cover) : null;
  }

  async getGroupPttUrl(groupId: number, node: MediaIndexNode): Promise<string> {
    return GetGroupPttUrl.invoke(this.nt, this.resolvePid(), { groupId, node });
  }

  async getGroupPttUrlFromElement(groupId: number, element: MediaElement): Promise<string> {
    return this.getGroupPttUrl(groupId, mediaNodeFromElement(element));
  }

  /**
   * Returns {@link GroupFileDownload}; caller composes:
   * `https://${d.dns}/ftn_handler/${d.urlHex}/?fname=${encodeURIComponent(fileId)}`
   */
  async getGroupFileDownload(
    groupId: number,
    fileId: string,
    busId = 102,
  ): Promise<GroupFileDownload> {
    return GetGroupFileUrl.invoke(this.nt, this.resolvePid(), { groupId, fileId, busId });
  }

  /** `fileName` 落到 URL 的 `?fname=` 上,决定浏览器/下载器看到的文件名。 */
  async getGroupFileUrl(
    groupId: number,
    fileId: string,
    busId = 102,
    fileName = '',
  ): Promise<string> {
    const download = await this.getGroupFileDownload(groupId, fileId, busId);
    const name = download.saveFileName || fileName;
    return `${composeGroupFileDownloadUrl(download)}${encodeURIComponent(name)}`;
  }

  async getGroupFileUrlFromElement(
    groupId: number,
    element: MediaElement,
    busId = 102,
  ): Promise<string> {
    return this.getGroupFileUrl(groupId, element.fileToken, element.busId ?? busId);
  }

  // ─── private / c2c ───

  async getPrivateVideoUrl(
    node: MediaIndexNode,
    tempGroupId?: number,
    peerUid?: string,
  ): Promise<string> {
    const selfUid = await this.getSelfUid();
    if (!selfUid) throw new Error('selfUid unavailable — uid map may not cover own uin');
    return GetPrivateVideoUrl.invoke(this.nt, this.resolvePid(), {
      selfUid,
      node,
      ...(tempGroupId && Number.isSafeInteger(tempGroupId) && tempGroupId > 0
        ? { tempGroupId }
        : {}),
      ...(peerUid?.trim() ? { peerUid: peerUid.trim() } : {}),
    });
  }

  async getPrivateVideoUrlFromElement(
    element: MediaElement,
    tempGroupId?: number,
    peerUid?: string,
  ): Promise<string> {
    return this.getPrivateVideoUrl(mediaNodeFromElement(element), tempGroupId, peerUid);
  }

  async getPrivateVideoCoverUrl(
    cover: VideoCoverNodeInput,
    tempGroupId?: number,
    peerUid?: string,
  ): Promise<string> {
    const selfUid = await this.getSelfUid();
    if (!selfUid) throw new Error('selfUid unavailable — uid map may not cover own uin');
    return GetPrivateVideoCoverUrl.invoke(this.nt, this.resolvePid(), {
      selfUid,
      cover,
      ...(tempGroupId && Number.isSafeInteger(tempGroupId) && tempGroupId > 0
        ? { tempGroupId }
        : {}),
      ...(peerUid?.trim() ? { peerUid: peerUid.trim() } : {}),
    });
  }

  async getPrivateVideoCoverUrlFromElement(
    element: MediaElement,
    tempGroupId?: number,
    peerUid?: string,
  ): Promise<string | null> {
    const cover = videoCoverFromElement(element);
    return cover ? this.getPrivateVideoCoverUrl(cover, tempGroupId, peerUid) : null;
  }

  async getPrivatePttUrlFromElement(
    element: MediaElement,
    tempGroupId?: number,
    peerUid?: string,
  ): Promise<string> {
    return this.getPrivatePttUrl(mediaNodeFromElement(element), tempGroupId, peerUid);
  }

  async getPrivatePttUrl(
    node: MediaIndexNode,
    tempGroupId?: number,
    peerUid?: string,
  ): Promise<string> {
    const selfUid = await this.getSelfUid();
    if (!selfUid) throw new Error('selfUid unavailable — uid map may not cover own uin');
    return GetPrivatePttUrl.invoke(this.nt, this.resolvePid(), {
      selfUid,
      node,
      ...(tempGroupId && Number.isSafeInteger(tempGroupId) && tempGroupId > 0
        ? { tempGroupId }
        : {}),
      ...(peerUid?.trim() ? { peerUid: peerUid.trim() } : {}),
    });
  }

  async getPrivateFileUrl(fileId: string, fileHash: string): Promise<string> {
    const selfUid = await this.getSelfUid();
    if (!selfUid) throw new Error('selfUid unavailable — uid map may not cover own uin');
    return GetPrivateFileUrl.invoke(this.nt, this.resolvePid(), {
      selfUid,
      fileId,
      fileHash,
    });
  }

  async getPrivateFileUrlFromElement(element: MediaElement): Promise<string> {
    // OIDB 0xe37_1200 wants the 45504 transfer blob as the fileHash (verified
    // against real rows); md5 is only a fallback for older rows lacking it.
    const fileHash =
      element.transferFlag45504 ||
      textOrHexOf(element.md5Bytes2) ||
      element.md5 ||
      hexOf(element.md5Bytes);
    if (!fileHash) throw new Error('private file element missing transferFlag45504/md5');
    return this.getPrivateFileUrl(element.fileToken, fileHash);
  }

  // ─── high-level resolvers (kind-aware; non-group ⇒ private/c2c) ───

  /**
   * Resolve a video element's download URL, branching on conversation kind.
   * Non-group conversations are all treated as private (c2c). `groupId` is only
   * read for the group branch.
   */
  async resolveVideoUrl(
    kind: 'group' | 'c2c',
    groupId: number,
    element: MediaElement,
    options?: { peerUid?: string; tempGroupId?: number },
  ): Promise<string> {
    if (kind === 'group') return this.getGroupVideoUrlFromElement(groupId, element);
    const route = await this.privateMediaRoute(element, options);
    return this.getPrivateVideoUrlFromElement(element, route.tempGroupId, route.peerUid);
  }

  private async privateMediaRoute(
    element: MediaElement,
    options?: { peerUid?: string; tempGroupId?: number },
  ) {
    if (element.privateRoute) {
      if (options?.peerUid && options.peerUid !== element.privateRoute.peerUid)
        throw new Error('私聊媒体与所选会话不一致。');
      return element.privateRoute;
    }
    return {
      peerUid: options?.peerUid,
      tempGroupId: options?.tempGroupId ?? (await this.resolveTempGroupId(options?.peerUid)),
    };
  }

  /**
   * Resolve a video cover (thumbnail) URL, branching on conversation kind.
   * 封面和原片共用同一个 NTV2 下载命令，节点换成封面子文件。
   */
  async resolveVideoCoverUrl(
    kind: 'group' | 'c2c',
    groupId: number,
    element: MediaElement,
    options?: { peerUid?: string; tempGroupId?: number },
  ): Promise<string | null> {
    if (kind === 'group') return this.getGroupVideoCoverUrlFromElement(groupId, element);
    const route = await this.privateMediaRoute(element, options);
    return this.getPrivateVideoCoverUrlFromElement(element, route.tempGroupId, route.peerUid);
  }

  /**
   * 封面下载 URL（原始会话未知时）：先试群、再私聊。
   * 合并转发快照不带 chatType，与 {@link resolveVideoUrlUnknownScene} 相同不能猜场景。
   */
  async resolveVideoCoverUrlUnknownScene(
    groupId: number,
    element: MediaElement,
    options?: { peerUid?: string; tempGroupId?: number },
  ): Promise<string | null> {
    const tempGroupId = options?.tempGroupId ?? (await this.resolveTempGroupId(options?.peerUid));
    const attempts: Array<() => Promise<string | null>> = [
      ...(groupId > 0 ? [() => this.getGroupVideoCoverUrlFromElement(groupId, element)] : []),
      ...(tempGroupId
        ? [() => this.getPrivateVideoCoverUrlFromElement(element, tempGroupId, options?.peerUid)]
        : []),
      () => this.getPrivateVideoCoverUrlFromElement(element),
    ];
    for (const attempt of attempts) {
      try {
        const url = await attempt();
        if (url) return url;
      } catch {
        /* 试下一个场景 */
      }
    }
    return null;
  }

  /**
   * Resolve a ptt (voice) element's download URL, branching on conversation
   * kind — SnowLuma 同款 NTV2 0x126E_200 / 0x126D_200。`groupId` 只在群聊分支用。
   */
  async resolvePttUrl(
    kind: 'group' | 'c2c',
    groupId: number,
    element: MediaElement,
    options?: { peerUid?: string; tempGroupId?: number },
  ): Promise<string> {
    if (kind === 'group') return this.getGroupPttUrlFromElement(groupId, element);
    const route = await this.privateMediaRoute(element, options);
    return this.getPrivatePttUrlFromElement(element, route.tempGroupId, route.peerUid);
  }

  /**
   * Ptt counterpart of {@link resolveVideoUrlUnknownScene}: merged-forward voice
   * snapshots (40900) carry no chatType, so try the group scene first (when a
   * groupId is known) and fall back to c2c.
   */
  async resolvePttUrlUnknownScene(
    groupId: number,
    element: MediaElement,
    options?: { peerUid?: string; tempGroupId?: number },
  ): Promise<string> {
    const tempGroupId = options?.tempGroupId ?? (await this.resolveTempGroupId(options?.peerUid));
    return firstResolved([
      ...(groupId > 0 ? [() => this.getGroupPttUrlFromElement(groupId, element)] : []),
      ...(tempGroupId
        ? [() => this.getPrivatePttUrlFromElement(element, tempGroupId, options?.peerUid)]
        : []),
      () => this.getPrivatePttUrlFromElement(element),
    ]);
  }

  /**
   * Resolve a file element's download URL, branching on conversation kind. The
   * group branch composes the URL then appends the encoded file name (QQ's
   * ftn_handler URL leaves `?fname=` empty).
   */
  async resolveFileUrl(
    kind: 'group' | 'c2c',
    groupId: number,
    element: MediaElement,
    fileName: string,
  ): Promise<string> {
    if (kind === 'group') {
      const base = await this.getGroupFileUrlFromElement(groupId, element);
      return `${base}${encodeURIComponent(fileName)}`;
    }
    return this.getPrivateFileUrlFromElement(element);
  }

  /** 已签原文件 URL → 同一场景的缩略图 URL，不修改原文件下载入口。 */
  async resolveFileThumbnailUrl(
    kind: 'group' | 'c2c',
    groupId: number,
    element: MediaElement,
    fileName: string,
    size = 750,
  ): Promise<string> {
    return chatFileThumbnailUrl(
      await this.resolveFileUrl(kind, groupId, element, fileName),
      kind,
      size,
    );
  }

  /** 合并转发场景未知时分别尝试群、私聊，不能把私聊参数套到群 URL。 */
  async resolveFileThumbnailUrlUnknownScene(
    groupId: number,
    element: MediaElement,
    fileName: string,
    size = 750,
  ): Promise<string> {
    return firstResolved([
      ...(groupId > 0
        ? [
            async () =>
              chatFileThumbnailUrl(
                await this.resolveFileUrl('group', groupId, element, fileName),
                'group',
                size,
              ),
          ]
        : []),
      async () =>
        chatFileThumbnailUrl(
          await this.resolveFileUrl('c2c', groupId, element, fileName),
          'c2c',
          size,
        ),
    ]);
  }

  // ─── unknown-scene resolvers (合并转发) ───

  /**
   * Resolve a video URL when the media's ORIGINAL conversation is unknown.
   *
   * NTV2's scene must match where the media was uploaded, not where we're
   * viewing it — a video sent in a private chat and then forwarded into a group
   * still belongs to the c2c scene. Merged-forward snapshots (40900) carry no
   * chatType, so the only reliable move is to try both and keep the first that
   * answers. `groupId` 0 makes the group attempt pointless, so it's skipped.
   */
  async resolveVideoUrlUnknownScene(
    groupId: number,
    element: MediaElement,
    options?: { peerUid?: string; tempGroupId?: number },
  ): Promise<string> {
    const tempGroupId = options?.tempGroupId ?? (await this.resolveTempGroupId(options?.peerUid));
    return firstResolved([
      ...(groupId > 0 ? [() => this.getGroupVideoUrlFromElement(groupId, element)] : []),
      ...(tempGroupId
        ? [() => this.getPrivateVideoUrlFromElement(element, tempGroupId, options?.peerUid)]
        : []),
      () => this.getPrivateVideoUrlFromElement(element),
    ]);
  }

  /**
   * File counterpart of {@link resolveVideoUrlUnknownScene}. The two scenes use
   * entirely different commands (group 0x6D6_2 → ftn_handler, private
   * 0xE37_1200) and different hash inputs, so each attempt has to stand alone.
   */
  async resolveFileUrlUnknownScene(
    groupId: number,
    element: MediaElement,
    fileName: string,
  ): Promise<string> {
    return firstResolved([
      ...(groupId > 0
        ? [
            async () => {
              const base = await this.getGroupFileUrlFromElement(groupId, element);
              return `${base}${encodeURIComponent(fileName)}`;
            },
          ]
        : []),
      () => this.getPrivateFileUrlFromElement(element),
    ]);
  }
}

/**
 * Run each resolver in order, returning the first non-empty URL. Throws with
 * every attempt's error when they all fail — a single scene's message ("group
 * file not found") would be misleading when the other scene was tried too.
 */
async function firstResolved(attempts: Array<() => Promise<string>>): Promise<string> {
  const errors: string[] = [];
  for (const attempt of attempts) {
    try {
      const url = await attempt();
      if (url) return url;
      errors.push('empty url');
    } catch (e) {
      errors.push(e instanceof Error ? e.message : String(e));
    }
  }
  throw new Error(`all scenes failed: ${errors.join(' | ')}`);
}

// ─── streamed download (shared by export pipeline + chat-view completion) ───

/** Successful download evidence; it does not prove that a server supplied the original variant. */
export type DownloadOutcome =
  | { ok: true; bytes: number; sha256: string; contentType: string; finalUrl?: string }
  | { ok: false; reason: string };

export interface DownloadOptions {
  signal?: AbortSignal;
  expectedKind?: 'image' | 'video';
  expectedSize?: number;
  expectedSha256?: string;
  expectedMd5?: string;
  maxBytes?: number;
  timeoutMs?: number;
  idleTimeoutMs?: number;
  /** 生成成果的静态依赖可包含样式及脚本；聊天媒体默认仍拒绝文本响应。 */
  allowText?: boolean;
  /** 宿主网络栈（桌面沿用 Electron 代理）；缺省使用当前 fetch。 */
  fetcher?: (
    url: string,
    options: { signal: AbortSignal; headers?: Record<string, string> },
  ) => Promise<Response>;
  onProgress?: (downloadedBytes: number, totalBytes: number) => void;
  attempts?: number;
}

export function mediaSignature(bytes: Buffer, kind: 'image' | 'video'): boolean {
  const png = bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const jpeg = bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
  const gif = /^(GIF87a|GIF89a)/.test(bytes.toString('ascii', 0, 6));
  const webp =
    bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
  const bmp = bytes.toString('ascii', 0, 2) === 'BM';
  const ftyp = bytes.toString('ascii', 4, 8) === 'ftyp';
  const brand = bytes.toString('ascii', 8, 12);
  const avif = ftyp && /^(avif|avis|heic|heix|mif1)$/.test(brand);
  const webm = bytes.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
  return kind === 'image' ? png || jpeg || gif || webp || bmp || avif : (ftyp && !avif) || webm;
}

async function waitRetry(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const finish = () => {
      signal?.removeEventListener('abort', abort);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    const abort = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      reject(signal?.reason);
    };
    signal?.addEventListener('abort', abort, { once: true });
  });
}

/** Stream to a private temporary file, verify, then publish without replacing existing media. */
export async function downloadUrlToFile(
  url: string,
  dest: string,
  options: DownloadOptions = {},
): Promise<DownloadOutcome> {
  const attempts = Math.min(4, Math.max(1, Math.trunc(options.attempts ?? 4)));
  for (let attempt = 0; attempt < attempts; attempt++) {
    const temporary = `${dest}.${randomUUID()}.part`;
    const controller = new AbortController();
    const cancel = () => controller.abort(options.signal?.reason);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const armTimeout = (ms: number) => {
      clearTimeout(timer);
      timer = setTimeout(() => controller.abort(new Error('媒体下载超时。')), ms);
    };
    armTimeout(options.timeoutMs ?? 15_000);
    options.signal?.addEventListener('abort', cancel, { once: true });
    let retry = true;
    try {
      options.signal?.throwIfAborted();
      const res = await (options.fetcher ?? networkFetch)(url, { signal: controller.signal });
      armTimeout(options.idleTimeoutMs ?? 30_000);
      const ct = (res.headers.get('content-type') ?? '').toLowerCase();
      const mime = (ct.split(';', 1)[0] ?? '').trim();
      const isRejectedTextType =
        mime.startsWith('text/') ||
        mime === 'application/json' ||
        mime.endsWith('+json') ||
        mime === 'application/xml' ||
        mime.endsWith('+xml');
      if (!res.ok || !res.body || (!options.allowText && isRejectedTextType)) {
        await res.body?.cancel();
        retry = res.status === 429 || res.status >= 500;
        if (!retry || attempt === attempts - 1)
          return { ok: false, reason: `HTTP ${res.status} ct=${ct || 'n/a'}` };
      } else {
        const maxBytes = options.maxBytes ?? Number.MAX_SAFE_INTEGER;
        const length = Number(res.headers.get('content-length') ?? 0);
        const encoding = res.headers.get('content-encoding');
        const transferTotal =
          options.expectedSize ??
          ((!encoding || encoding === 'identity') && Number.isSafeInteger(length) ? length : 0);
        if (length > maxBytes) {
          retry = false;
          await res.body.cancel();
          throw new Error('媒体超过大小上限。');
        }
        await mkdir(dirname(dest), { recursive: true });
        const hash = createHash('sha256');
        const md5 = options.expectedMd5 ? createHash('md5') : undefined;
        let bytes = 0;
        let prefix = Buffer.alloc(0);
        const inspect = new Transform({
          transform(chunk: Buffer, _encoding, done) {
            armTimeout(options.idleTimeoutMs ?? 30_000);
            bytes += chunk.length;
            if (bytes > maxBytes) {
              retry = false;
              done(new Error('媒体超过大小上限。'));
              return;
            }
            hash.update(chunk);
            md5?.update(chunk);
            options.onProgress?.(bytes, transferTotal);
            if (prefix.length < 512)
              prefix = Buffer.concat([prefix, chunk.subarray(0, 512 - prefix.length)]);
            done(null, chunk);
          },
        });
        await pipeline(
          Readable.fromWeb(res.body as WebReadableStream<Uint8Array>),
          inspect,
          createWriteStream(temporary, { flags: 'wx' }),
          { signal: controller.signal },
        );
        clearTimeout(timer);
        retry = false;
        const sha256 = hash.digest('hex');
        if (
          !bytes ||
          (!options.allowText && /^\s*(?:<!doctype|<html|<\?xml)/i.test(prefix.toString('utf8')))
        )
          throw new Error('媒体为空或返回了错误页面。');
        if (options.expectedKind && !mediaSignature(prefix, options.expectedKind))
          throw new Error('媒体格式与期望不符，可能返回了错误页面。');
        if (options.expectedSize !== undefined && bytes !== options.expectedSize)
          throw new Error('媒体大小与来源记录不符。');
        if (options.expectedSha256 && sha256 !== options.expectedSha256.toLowerCase())
          throw new Error('媒体哈希与来源记录不符。');
        if (md5 && md5.digest('hex') !== options.expectedMd5?.toLowerCase())
          throw new Error('文件内容与来源记录不符。');
        try {
          try {
            await link(temporary, dest);
          } catch (error) {
            if (
              !['ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'EXDEV'].includes(
                (error as NodeJS.ErrnoException).code ?? '',
              )
            )
              throw error;
            // Filesystems without hard links still get verified, exclusive publication.
            await copyFile(temporary, dest, constants.COPYFILE_EXCL);
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          const info = await lstat(dest);
          if (!info.isFile() || info.isSymbolicLink() || info.size !== bytes)
            throw new Error('目标已有不同内容，已保留原文件。');
          const existing = createHash('sha256');
          for await (const chunk of createReadStream(dest)) {
            controller.signal.throwIfAborted();
            existing.update(chunk);
          }
          if (existing.digest('hex') !== sha256)
            throw new Error('目标已有不同内容，已保留原文件。');
        }
        return {
          ok: true,
          bytes,
          sha256,
          contentType: ct,
          ...(options.allowText ? { finalUrl: res.url } : {}),
        };
      }
    } catch (error) {
      if (options.signal?.aborted || attempt === attempts - 1 || !retry)
        return { ok: false, reason: error instanceof Error ? error.message : String(error) };
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', cancel);
      await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
    }
    try {
      await waitRetry(300 * 2 ** attempt, options.signal);
    } catch {
      return { ok: false, reason: '媒体下载已取消。' };
    }
  }
  return { ok: false, reason: '媒体下载失败。' };
}
