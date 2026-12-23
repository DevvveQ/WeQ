/**
 * FlashTransferService — QQ 闪传（flash transfer / fileset）分享链接 + 群反馈上传。
 *
 * 与 PeerStatsService 同构：注入发生在账号 bootstrap，这里只负责在已注入的
 * 在线 pid 上发包。QQ 离线 / 风控失败原样上抛，由 router 统一转成用户提示。
 *
 * 发送前完成文件清单登记和封面上传。单张图片还要等主文件确认后再投递卡片，
 * 避免接收端首次读取文件集时只能拿到占位图。其他文件保留后台上传和进度回调。
 */
import type { AccountSession } from '@weq/account';
import type { NtHelperBinding } from '@weq/native';
import { isDatalineUid } from '@weq/codec';
import {
  createFlashFileset,
  GetFilesetChangeRecords,
  GetFilesetDetail,
  SendFlashMsg,
  SendTuwenArk,
  stageFlashFileset,
  uploadFlashMainFiles,
  type FlashChangeRecord,
  type FlashUploadItem,
  type FlashUploadOptions,
  type FlashUploaderInfo,
  type SendTuwenArkResult,
} from '@weqbot/protocol';
import { getLogger } from '../common/logger';

const logger = getLogger().child({ scope: 'flash-transfer' });

export class FlashTransferService {
  constructor(
    private readonly nt: Pick<NtHelperBinding, 'sendOidbPacket'>,
    private readonly session: AccountSession,
    private readonly resolvePid: () => number,
  ) {}

  /**
   * 发一条闪传（fileset）消息给私聊 / 群聊 —— 输入框「闪传」用的通用路径。
   *
   * 单图等待上传确认，其余文件可通过返回的 uploaded 等待收尾。
   *
   * 与 `uploadBundleToGroup` 的差别只有目标与命名：这条接受任意私聊 / 群聊目标，
   * 且可以由调用方给封面 PNG / JPEG 路径（`thumbPath`）。
   */
  async sendFlashTransfer(params: {
    files: FlashUploadItem[];
    /** `c2c` = 私聊（可给 QQ 号或 uid），`group` = 群聊（群号）。 */
    peerType: 'c2c' | 'group';
    targetId: string;
    /** 群临时会话的来源群号；0x93d7_1 协议仅支持普通私聊与群聊，传入时明确拒绝。 */
    tempGroupCode?: string | number;
    /** fileset 标题（卡片名）；缺省单文件用文件名、多文件用「<首文件>等N个文件」。 */
    name?: string;
    /** 可选封面：PNG / JPEG 路径。 */
    thumbPath?: string;
    /** 可选有效期（秒）；缺省沿用 weqbot 默认 14 天，支持 14/90/180 天。 */
    validitySeconds?: number;
    /** 在发消息前准备本地预览，避免接收回显比发送回执更早。 */
    beforePublish?: (filesetUuid: string) => Promise<void>;
    beforeSend?: (command?: string) => void;
    uploader: FlashUploaderInfo;
    onUpload?: (
      filesetUuid: string,
      stage: 'preparing' | 'upload' | 'confirming' | 'done' | 'failed',
      received: number | undefined,
      total: number | undefined,
      shareUrl: string,
    ) => void;
  }): Promise<{
    filesetUuid: string;
    shareUrl: string;
    uploaded: Promise<void>;
    uploadPending?: boolean;
  }> {
    if (params.tempGroupCode !== undefined && String(params.tempGroupCode).trim() !== '') {
      throw new Error('群临时会话暂不支持发送闪传。');
    }
    const pid = this.resolvePid();
    const nt = params.beforeSend
      ? {
          sendOidbPacket: (...args: Parameters<typeof this.nt.sendOidbPacket>) => {
            params.beforeSend?.();
            return this.nt.sendOidbPacket(...args);
          },
        }
      : this.nt;
    params.beforeSend?.();
    const pending = await createFlashFileset(nt, pid, params.files, {
      ...(params.name?.trim() ? { name: params.name.trim() } : {}),
      ...(params.thumbPath ? { thumbPath: params.thumbPath } : {}),
      ...(params.validitySeconds !== undefined ? { validitySeconds: params.validitySeconds } : {}),
      uploader: params.uploader,
    });

    // 先登记清单、上传封面，避免接收端首次拉取时只有占位图。
    params.beforeSend?.();
    await stageFlashFileset(nt, pid, pending);

    const { filesetUuid, shareUrl } = pending;
    const groupId = params.peerType === 'group' ? Number(params.targetId.trim()) : undefined;
    if (groupId !== undefined && (!Number.isSafeInteger(groupId) || groupId <= 0)) {
      throw new Error(`群号不合法：${params.targetId}`);
    }
    const recipient =
      groupId === undefined ? { targetUid: this.resolveUid(params.targetId) } : { groupId };
    const send = async () => {
      params.beforeSend?.();
      await params.beforePublish?.(filesetUuid);
      params.beforeSend?.('OidbSvcTrpcTcp.0x93d7_1');
      return SendFlashMsg.invoke(nt, pid, { filesetUuid, ...recipient });
    };
    const upload = async () => {
      params.beforeSend?.();
      params.onUpload?.(filesetUuid, 'preparing', undefined, undefined, shareUrl);
      try {
        await uploadFlashMainFiles(nt, pid, pending, (received, total) => {
          params.beforeSend?.();
          params.onUpload?.(
            filesetUuid,
            total ? 'upload' : 'confirming',
            received,
            total,
            shareUrl,
          );
        });
        params.onUpload?.(filesetUuid, 'done', undefined, undefined, shareUrl);
      } catch (error) {
        const cancelled =
          error instanceof Error && (error.name === 'AbortError' || error.message === '已取消发送');
        params.onUpload?.(
          filesetUuid,
          cancelled ? 'done' : 'failed',
          undefined,
          undefined,
          shareUrl,
        );
        throw error;
      }
    };

    // 图片类型码为 26。手机 QQ 在消息送达时就取预览，先等主图状态确认再发卡。
    if (pending.items.length === 1 && pending.items[0]?.formatCode === 26) {
      await upload();
      await send();
      return { filesetUuid, shareUrl, uploaded: Promise.resolve(), uploadPending: false };
    }
    await send();
    const uploaded = upload().catch((error: unknown) => {
      if (error instanceof Error && (error.name === 'AbortError' || error.message === '已取消发送'))
        return;
      logger.error('flash upload failed in background', {
        event: 'flash-upload-failed',
        filesetUuid: pending.filesetUuid,
        error: error instanceof Error ? (error.stack ?? error.message) : String(error),
      });
    });

    return { filesetUuid, shareUrl, uploaded, uploadPending: true };
  }

  /** 分享已有文件集；与 Android 的转发入口相同，不下载、重传或自行拼 Markdown。 */
  async forwardFlashTransfer(params: {
    peerType: 'c2c' | 'group';
    targetId: string;
    fileSetId: string;
    tempGroupCode?: string | number;
    beforeSend?: (command?: string) => void;
  }): Promise<{ ok: true; fileSetId: string }> {
    const fileSetId = params.fileSetId.trim();
    if (!fileSetId) throw new Error('闪传卡片缺少文件集身份。');
    if (params.tempGroupCode !== undefined && String(params.tempGroupCode).trim() !== '') {
      throw new Error('群临时会话暂不支持转发闪传。');
    }
    if (isDatalineUid(params.targetId.trim())) throw new Error('设备会话暂不支持转发闪传。');
    const pid = this.resolvePid();
    if (params.peerType === 'group') {
      const groupId = Number(params.targetId.trim());
      if (!Number.isSafeInteger(groupId) || groupId <= 0) {
        throw new Error(`群号不合法：${params.targetId}`);
      }
      params.beforeSend?.('OidbSvcTrpcTcp.0x93d7_1');
      await SendFlashMsg.invoke(this.nt, pid, { filesetUuid: fileSetId, groupId });
    } else {
      const targetUid = this.resolveUid(params.targetId);
      params.beforeSend?.('OidbSvcTrpcTcp.0x93d7_1');
      await SendFlashMsg.invoke(this.nt, pid, {
        filesetUuid: fileSetId,
        targetUid,
      });
    }
    return { ok: true, fileSetId };
  }

  /**
   * 私聊目标 → uid。
   *
   * 纯数字按 QQ 号去本地目录（`nt_uid_mapping_table`）换 uid —— 闪传的发送接口只吃
   * uid，给 QQ 号是发不出去的；非纯数字原样当 uid。查不到直接报错而不是拿号码硬发。
   */
  private resolveUid(target: string): string {
    const text = target.trim();
    if (!text) throw new Error('私聊闪传需要对方的 QQ 号或 uid。');
    if (!/^\d+$/.test(text)) return text;
    const uid = this.session.uidMap.uidByUin(BigInt(text));
    if (!uid) throw new Error(`本地目录里查不到 ${text} 的 uid，无法发私聊闪传。`);
    return uid;
  }

  /** 用 filesetUuid 换取闪传分享链接（拿不到时为 ''）。 */
  async getShareLink(filesetUuid: string): Promise<string> {
    const entries = await GetFilesetDetail.invoke(this.nt, this.resolvePid(), {
      filesetUuid,
    });
    return entries.find((entry) => entry.shareUrl !== '')?.shareUrl ?? '';
  }

  /** 拉取文件集的添加 / 删除 / 管理变更记录（含操作人昵称与头像）。 */
  async getChangeRecords(filesetUuid: string): Promise<FlashChangeRecord[]> {
    const id = filesetUuid.trim();
    if (!id) throw new Error('闪传卡片缺少文件集身份。');
    return GetFilesetChangeRecords.invoke(this.nt, this.resolvePid(), {
      filesetUuid: id,
    });
  }

  /**
   * 群反馈：把一组本地文件（正文 + 日志）以闪传形式发到群聊。
   *
   * 与通用路径同一条时序（封面传完才发、主文件后台传，见 `sendFlashTransfer`）：
   * 0x93cf 申请 → commit/complete → 封面传完 → 0x93d7 发消息并返回 → 主文件上传在
   * 后台跑。上传结果只记日志（失败则对端暂时无法下载该 fileset）。
   */
  async uploadBundleToGroup(params: {
    files: FlashUploadItem[];
    options: FlashUploadOptions;
    groupId: number;
  }): Promise<{
    filesetUuid: string;
    shareUrl: string;
    uploaded: Promise<void>;
    uploadPending?: boolean;
  }> {
    // 与通用路径同一套时序（只差目标固定成群）。
    return this.sendFlashTransfer({
      files: params.files,
      peerType: 'group',
      targetId: String(params.groupId),
      ...(params.options.name ? { name: params.options.name } : {}),
      ...(params.options.thumbPath ? { thumbPath: params.options.thumbPath } : {}),
      ...(params.options.validitySeconds !== undefined
        ? { validitySeconds: params.options.validitySeconds }
        : {}),
      uploader: params.options.uploader,
    });
  }

  /**
   * 发一张**图文 Ark 卡片**（0xdc2_34）：服务端按标题/描述/跳转链接/预览图生成卡片
   * 直接下发到私聊或群聊。**输入框「图文」也走这条路** —— 同群反馈的 GitHub
   * issue/PR 卡片（见 {@link sendTuwenArkToGroup}）是同一条协议，而不是客户端自己
   * 拼一段 ark JSON 当 `lightApp` 元素发出去。
   *
   * 返回服务端的下发结果 —— **必须检查 `result.errorCode`**：OIDB 外层
   * errorCode=0 不代表卡片发出去了，例如 PC/Linux 端用 Android 的 appId 会拿到
   * 901501(`rule type not match appid`)。调用方不要再当它是 void。
   */
  async sendTuwenArk(params: {
    beforeSend?: (command?: string) => void;
    /** 私聊 = 对方 QQ 号（peerType 0）；群聊 = 群号（peerType 1）。 */
    targetId: number;
    /** 0 = 私聊（C2C），1 = 群聊。 */
    peerType: 0 | 1;
    title: string;
    desc: string;
    jumpUrl: string;
    previewUrl: string;
    /** 会话列表外显文案；缺省 `[分享]`（与 SnowLuma / 群反馈卡片一致）。 */
    summary?: string;
  }): Promise<SendTuwenArkResult> {
    params.beforeSend?.('OidbSvcTrpcTcp.0xdc2_34');
    return SendTuwenArk.invoke(this.nt, this.resolvePid(), {
      targetId: params.targetId,
      peerType: params.peerType,
      title: params.title,
      desc: params.desc,
      summary: params.summary?.trim() || '[分享]',
      jumpUrl: params.jumpUrl,
      previewUrl: params.previewUrl,
    });
  }

  /**
   * 群反馈：把已有 GitHub issue/PR 以图文 Ark 卡片发到群聊（0xdc2_34）。
   *
   * 与 {@link sendTuwenArk} 同一条协议，只是固定群聊 + 标题/预览图的调用方约定。
   * 同样**必须检查 `result.errorCode`**（详见 {@link sendTuwenArk}）。
   */
  async sendTuwenArkToGroup(params: {
    groupId: number;
    /** 卡片标题（如 `Issue #123` / `PR #45`）。 */
    cardTitle: string;
    /** 卡片描述（issue/PR 原标题）。 */
    desc: string;
    jumpUrl: string;
    previewUrl: string;
  }): Promise<SendTuwenArkResult> {
    return this.sendTuwenArk({
      targetId: params.groupId,
      peerType: 1,
      title: params.cardTitle,
      desc: params.desc,
      jumpUrl: params.jumpUrl,
      previewUrl: params.previewUrl,
    });
  }
}
