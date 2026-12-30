/**
 * 账号发送子路由：消息发送、合并转发、文件/语音/闪传/AI 声聊、Ark 卡片与群报名。
 *
 * 通过 `sendProcedure` / `onlineOutgoingProcedure` 统一收敛 `outgoingProcedure`、
 * 临时会话路由校验、账号绑定与在线会话断言，并展开合并至 `accountRouter` 保持对外路由路径完全兼容。
 */

import { randomUUID } from 'node:crypto';
import { unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  OperationError,
  developmentDressToolsEnabled,
  fetchQqUrlInfo,
  getHost,
  prepareFavoriteEmojiElements,
} from '@weq/service';
import { z } from 'zod/v3';
import { pickedBrowserFiles } from '../../browser_files';
import { ChatFileForward } from '../../chat_file_forward';
import { getAppContext, requireBootstrap } from '../../context/app_context';
import { flashUploadImages, saveFlashCover } from '../../flash_cover';
import {
  BROWSER_FILE_CHUNK_BYTES,
  BROWSER_FILE_MAX_BYTES,
} from '../../../shared/browser_file_upload';
import { chatFileForwardInput } from '../../../shared/chat_file_forward';
import {
  FLASH_TRANSFER_DEFAULT_VALIDITY_DAYS,
  FLASH_TRANSFER_MAX_FILES,
  flashTransferValiditySeconds,
} from '../../../shared/flash_transfer';
import { qqActionUnavailableOn } from '../../../shared/qq_action_availability';
import { voiceFileHash } from '../../../shared/roaming_timeline';
import { outgoingControls, outgoingGuard } from '../outgoing_receipts';
import { elementsFromEditable } from '../serde';
import { procedure } from '../trpc';
import {
  browserFileBinding,
  browserFiles,
  onlineOutgoingProcedure,
  requireExpectedAccount,
  requireQqOnlineSession,
  requireServices,
  resumeBrowserFileInput,
  resumeBrowserUpload,
  sendProcedure,
  sendRouteInput,
} from './account_shared';
import { observeUpload, transferIdInput, updateFlashUpload } from './transfer_progress';

/** 未启用高级装扮工具时递归剥离合并转发节点里的 `dress`，保留普通聊天记录正常转发。 */
function stripForwardNodeDress(items: readonly unknown[], depth = 0): unknown[] {
  if (depth > 16) return [...items];
  return items.map((item) => {
    if (!item || typeof item !== 'object') return item;
    const node = item as Record<string, unknown>;
    const hasDress = 'dress' in node && node.dress !== undefined;
    const hasInner = Array.isArray(node.innerForward);
    if (!hasDress && !hasInner) return item;
    const next: Record<string, unknown> = { ...node };
    if (hasDress) delete next.dress;
    if (hasInner) {
      next.innerForward = stripForwardNodeDress(node.innerForward as unknown[], depth + 1);
    }
    return next;
  });
}

export const accountSendProcedures = {
  /**
   * 发送一条合并转发（`trpc.group.long_msg_interface.MsgService.SsoSendLongMsg`）。
   *
   * 节点里的图片 / 语音 / 视频 / 文件字段保持与发单条消息一致的本地路径或内存字节，
   * 服务层按目标场景做 NTV2 上传。需要 QQ 在线且未开完全离线模式。
   */
  sendForward: sendProcedure
    .input(
      z.object({
        peerType: z.enum(['c2c', 'group']),
        targetId: z.string().min(1),
        title: z.string().optional(),
        nodes: z.array(z.any()).min(1),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const { services, checkSession } = ctx.accountSend;
      const nodes = developmentDressToolsEnabled()
        ? input.nodes
        : stripForwardNodeDress(input.nodes);
      return services.messageSend.sendForward({
        beforeSend: (command?: string) => checkSession(command, '账号已切换，未继续发送。'),
        peerType: input.peerType,
        targetId: input.targetId,
        ...(input.tempGroupCode !== undefined ? { tempGroupCode: input.tempGroupCode } : {}),
        title: input.title,
        nodes: nodes as never,
      });
    }),

  /** 转发已经存在的聊天附件；只有明确确认的文件可走下载重传。 */
  forwardChatFiles: sendProcedure
    .input(
      browserFileBinding.extend({
        peerType: z.enum(['c2c', 'group']),
        targetId: z.string().min(1),
        confirmed: z.array(z.string().max(12000)).max(500).default([]),
        content: z.discriminatedUnion('mode', [
          z.object({ mode: z.literal('single'), source: chatFileForwardInput }),
          z.object({
            mode: z.literal('merged'),
            title: z.string().optional(),
            nodes: z.array(z.any()).min(1),
          }),
        ]),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const { content } = input;
      const { services, checkCurrentWithPid } = ctx.accountSend;
      const task = new ChatFileForward(
        services,
        input,
        new Set(input.confirmed),
        (command?: string) => checkCurrentWithPid(command, '账号数据源已切换，已停止转发'),
      );
      try {
        if (content.mode === 'single') return await task.sendFile(content.source);
        const nodes = developmentDressToolsEnabled()
          ? content.nodes
          : stripForwardNodeDress(content.nodes);
        return await task.sendCard(nodes, content.title);
      } finally {
        await task.dispose();
      }
    }),

  prepareChatFont: procedure
    .input(sendRouteInput)
    .input(
      z.object({
        peerType: z.enum(['c2c', 'group']),
        targetId: z.string().min(1),
        expectedAccountUin: z.string().min(1),
        expectedAccountConfigId: z.string().min(1).optional(),
      }),
    )
    .query(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      requireQqOnlineSession(services);
      const font = await services.messageSend.prepareChatFont(input);
      if (
        requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !== services
      )
        throw new Error('账号数据源已切换，已停止发送');
      return font;
    }),

  /** 回读前的装扮快照；字体与发送请求共用原值，气泡先使用账号配置。 */
  prepareChatDecoration: procedure
    .input(sendRouteInput)
    .input(
      z.object({
        peerType: z.enum(['c2c', 'group']),
        targetId: z.string().min(1),
        expectedAccountUin: z.string().min(1),
        expectedAccountConfigId: z.string().min(1).optional(),
        hasText: z.boolean(),
      }),
    )
    .query(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      requireQqOnlineSession(services);
      const decoration = await services.messageSend.prepareChatDecoration(input);
      if (
        requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !== services
      )
        throw new Error('账号数据源已切换，已停止发送');
      return decoration;
    }),

  sendElements: sendProcedure
    .input(
      z.object({
        peerType: z.enum(['c2c', 'group']),
        targetId: z.string().min(1),
        transferId: transferIdInput,
        random: z.number().int().positive().max(0x7fff_ffff).optional(),
        elements: z.array(z.any()).min(1),
        allowBareReply: z.boolean().optional(),
        dress: z.any().optional(),
        preparedChatFont: z
          .object({
            fontId: z.number().int().nonnegative().max(0xffff),
            fontId2Raw: z.number().int().positive().max(0xffff_ffff),
            fontSizeRaw: z.literal(2000).optional(),
          })
          .refine(
            (font) =>
              font.fontId ===
                (((font.fontId2Raw & 0xff) << 8) | ((font.fontId2Raw >>> 8) & 0xff)) &&
              (font.fontId > 0 || font.fontSizeRaw === 2000 || font.fontId2Raw >>> 24 === 1) &&
              !(font.fontSizeRaw === 2000 && font.fontId2Raw >>> 24 === 1),
          )
          .nullable()
          .optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const { services, checkCurrent } = ctx.accountSend;
      const elements = await prepareFavoriteEmojiElements(
        elementsFromEditable(input.elements) as unknown[],
        {
          listRows: () => services.emoji.listFavEmojiRows(),
          resolveFile: (...args) => services.customEmoji.resolveFile(...args),
          resolveCachedFavorite: (file) => services.emoji.resolveCachedFavorite(file),
          resolveCachedFavoriteByHash: (hash) => services.emoji.resolveCachedFavoriteByHash(hash),
          ensureCachedFavoriteByHash: (hash) =>
            services.emoji.ensureFavoriteEmojiCachedByHash(hash),
          checkCurrent,
        },
      );
      checkCurrent();
      if (!developmentDressToolsEnabled() && input.preparedChatFont) {
        const font = input.preparedChatFont;
        if (font.fontId2Raw >>> 24 === 1 || font.fontSizeRaw === 2000) {
          throw new Error('当前未启用高级装扮工具');
        }
        const ownFontId = services.accountConfig.getRecord()?.homeDress?.fontId;
        const defaultFont = getAppContext().bootstrap?.userConfig.getSetting('defaultMessageFont');
        if (
          font.fontId > 0 &&
          (defaultFont !== 'account' || !ownFontId || font.fontId !== ownFontId)
        ) {
          throw new Error('当前未启用高级装扮工具');
        }
      }
      const allowedDress = developmentDressToolsEnabled() ? input.dress : undefined;
      return observeUpload(services, input.transferId, (update) =>
        services.messageSend.sendElements({
          peerType: input.peerType,
          targetId: input.targetId,
          ...(input.tempGroupCode !== undefined ? { tempGroupCode: input.tempGroupCode } : {}),
          elements: elements as never,
          random: input.random,
          isStagedSource: (path) => pickedBrowserFiles.ownsCompletePath(services, path),
          ...(input.preparedChatFont !== undefined
            ? { preparedChatFont: input.preparedChatFont }
            : {}),
          ...(input.allowBareReply ? { allowBareReply: true } : {}),
          ...(allowedDress ? { dress: allowedDress as never } : {}),
          beforeSend: checkCurrent,
          ...(input.transferId
            ? {
                onUploadProgress: ({ index, count, received, total }) =>
                  update({
                    phase: 'upload',
                    ...(count === 1 ? { received, total } : { processed: index, items: count }),
                  }),
                onUploaded: () => update({ phase: 'confirming' }),
              }
            : {}),
        }),
      );
    }),

  browserFileStart: procedure
    .input(browserFileBinding.extend({ size: z.number().int().min(1).max(BROWSER_FILE_MAX_BYTES) }))
    .mutation(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      requireQqOnlineSession(services);
      return {
        ...(await browserFiles.start(services, input.size)),
        binaryChunks: true as const,
      };
    }),

  browserFileResume: procedure.input(resumeBrowserFileInput).mutation(async ({ input }) => {
    const resumed = await resumeBrowserUpload(browserFiles, input);
    return resumed ? { ...resumed, binaryChunks: true as const } : null;
  }),

  browserFileChunk: procedure
    .input(
      browserFileBinding.extend({
        uploadId: z.string().uuid(),
        offset: z.number().int().nonnegative(),
        base64: z
          .string()
          .min(1)
          .max(Math.ceil(BROWSER_FILE_CHUNK_BYTES / 3) * 4),
      }),
    )
    .mutation(({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      const bytes = Buffer.from(input.base64, 'base64');
      if (bytes.toString('base64') !== input.base64) throw new Error('附件分段编码无效');
      return browserFiles.append(services, input.uploadId, input.offset, bytes);
    }),

  browserFileDiscard: procedure
    .input(browserFileBinding.extend({ uploadId: z.string().uuid() }))
    .mutation(({ input }) =>
      browserFiles.discard(
        requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId),
        input.uploadId,
      ),
    ),

  /** 桌面文件走原路径；浏览器附件使用已完整接收、绑定当前账号的暂存句柄。 */
  sendFile: sendProcedure
    .input(
      z
        .object({
          peerType: z.enum(['c2c', 'group']),
          targetId: z.string().min(1),
          expectedAccountUin: z.string().min(1).optional(),
          expectedAccountConfigId: z.string().min(1).optional(),
          transferId: transferIdInput,
          path: z.string().min(1).optional(),
          uploadId: z.string().uuid().optional(),
          fileName: z.string().min(1).optional(),
          folderId: z.string().optional(),
        })
        .refine((input) => Boolean(input.path) !== Boolean(input.uploadId), '请选择一个文件来源')
        .refine(
          (input) =>
            !input.uploadId || Boolean(input.expectedAccountUin && input.expectedAccountConfigId),
          '浏览器附件必须绑定账号',
        ),
    )
    .mutation(async ({ input, ctx }) => {
      const { services, checkCurrentWithPid } = ctx.accountSend;
      const path = input.uploadId
        ? await browserFiles.consume(services, input.uploadId)
        : input.path!;
      const managed =
        Boolean(input.uploadId) || pickedBrowserFiles.ownsCompletePath(services, path);
      const staged = managed
        ? await services.mediaDownload.sentMedia?.stage(path, true).catch((error: unknown) => {
            console.warn('[发送附件] 保留宿主暂存失败', error);
          })
        : undefined;
      let retainedForRetry = false;
      try {
        const host = input.uploadId ? null : getHost();
        const keepSource =
          host?.canReveal && !host.remoteClient && !pickedBrowserFiles.hasPath(path.trim());
        const outcome = await observeUpload(services, input.transferId, (update) =>
          services.messageSend.sendFile({
            peerType: input.peerType,
            targetId: input.targetId,
            ...(input.tempGroupCode !== undefined ? { tempGroupCode: input.tempGroupCode } : {}),
            path: staged?.path ?? path,
            rememberLocalPath: Boolean(keepSource),
            ...(input.fileName ? { fileName: input.fileName } : {}),
            ...(input.folderId ? { folderId: input.folderId } : {}),
            ...(input.transferId
              ? {
                  onProgress: (received, total) => update({ phase: 'upload', received, total }),
                  onUploaded: () => update({ phase: 'confirming' }),
                }
              : {}),
            beforeSend: (command?: string) =>
              checkCurrentWithPid(command, '账号数据源已切换，已停止发送文件'),
          }),
        );
        if (outcome.ok && staged)
          await staged
            .publish('file', outcome.md5Hex, [outcome.fileId], outcome.fileName)
            .catch((error: unknown) => {
              console.warn('[发送附件] 已发缓存写入失败', error);
            });
        if (outcome.ok && keepSource)
          services.fileResource.rememberSentFile(
            outcome.fileId,
            outcome.fileName,
            outcome.fileSize,
            path.trim(),
          );
        if (!outcome.ok && input.uploadId && (outcome.scene === 'group' || outcome.result)) {
          try {
            await browserFiles.releaseRejected(services, input.uploadId);
            retainedForRetry = true;
          } catch (error) {
            console.warn('[发送附件] 保留重试暂存失败', error);
          }
        }
        return outcome;
      } finally {
        await staged?.discard();
        if (input.uploadId && !retainedForRetry)
          await browserFiles.discard(services, input.uploadId, true).catch((error: unknown) => {
            console.warn('[发送附件] 暂存回收失败', error);
          });
      }
    }),

  /** 发语音（录制 / 本机 TTS）：将 IPC 传来的 WAV（或已暂存的二进制 WAV 路径）转 SILK 并附真实波形发送。 */
  sendVoice: sendProcedure
    .input(
      z.object({
        peerType: z.enum(['c2c', 'group']),
        targetId: z.string().min(1),
        wav: z.any().optional(),
        wavPath: z.string().min(1).optional(),
        random: z.number().int().positive().max(0x7fff_ffff).optional(),
        durationSec: z.number().min(0).max(3600).optional(),
        fileName: z.string().min(1).optional(),
        /** 变声标记（协议已实现的 `extBizInfo.ptt.changeVoice`）。 */
        voiceChanged: z.boolean().optional(),
        voiceTranscript: z.string().max(200).optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const { services, checkSession } = ctx.accountSend;
      let tempPath: string;
      let ownsTempPath = false;
      if (input.wavPath) {
        tempPath = pickedBrowserFiles.requirePath(services, input.wavPath);
      } else {
        const wav = elementsFromEditable(input.wav) as Uint8Array;
        if (!(wav instanceof Uint8Array) || wav.byteLength === 0) {
          throw new Error('语音数据为空，无法发送。');
        }
        // 临时文件：`encodeFileToSilk` 按路径读；放系统临时目录，转完即删。
        tempPath = join(tmpdir(), `weq-voice-${randomUUID()}.wav`);
        await writeFile(tempPath, wav);
        ownsTempPath = true;
      }
      try {
        // 动态 import：voice.ts 依赖 app_context，静态引入会把 wasm 拉进启动路径。
        const { encodeFileToSilk } = await import('../../voice');
        const silk = await encodeFileToSilk(tempPath);
        if (requireServices() !== services) throw new Error('账号已切换，未发送语音。');
        const outcome = await services.messageSend.sendMedia({
          peerType: input.peerType,
          targetId: input.targetId,
          ...(input.tempGroupCode !== undefined ? { tempGroupCode: input.tempGroupCode } : {}),
          kind: 'record',
          beforeSend: (command?: string) => checkSession(command, '账号已切换，未继续发送。'),
          random: input.random,
          source: silk.silk,
          durationSec: input.durationSec ?? silk.durationSec,
          ...(silk.wav ? { waveform: { wav: silk.wav } } : {}),
          ...(input.fileName ? { fileName: input.fileName } : {}),
          ...(input.voiceChanged ? { voiceChanged: true } : {}),
          ...(input.voiceTranscript ? { voiceTranscript: input.voiceTranscript } : {}),
        });
        const seq = input.peerType === 'group' ? outcome.groupSequence : outcome.privateSequence;
        if (outcome.ok && seq > 0 && input.voiceTranscript) {
          services.sentVoiceTranscripts?.remember({
            kind: input.peerType,
            conv: input.peerType === 'group' ? outcome.targetId : outcome.uid || outcome.targetId,
            seq: String(seq),
            random: String(outcome.random),
            at: Date.now(),
            hash: '',
            text: input.voiceTranscript,
          });
        }
        return outcome;
      } finally {
        if (ownsTempPath) await unlink(tempPath).catch(() => undefined);
      }
    }),

  /** 分享已有闪传文件集，由服务端生成新卡片，不走普通 Markdown 消息。 */
  forwardFlashTransfer: sendProcedure
    .input(
      z.object({
        peerType: z.enum(['c2c', 'group']),
        targetId: z.string().min(1),
        fileSetId: z.string().trim().min(1),
        expectedAccountUin: z.string().min(1),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const { services, checkCurrent } = ctx.accountSend;
      return services.flashTransfer.forwardFlashTransfer({
        ...input,
        beforeSend: checkCurrent,
      });
    }),

  /** 闪传（fileset）：把一组本地文件 + 可选封面发成一条闪传消息。 */
  sendFlashTransfer: sendProcedure
    .input(
      z.object({
        peerType: z.enum(['c2c', 'group']),
        targetId: z.string().min(1),
        files: z
          .array(
            z.object({
              path: z.string().min(1),
              name: z.string().optional(),
              /** 相对 fileset 根的路径（目录层级用 `/` 分隔），由文件选择时的相对路径剥离共同根目录得到。 */
              relativePath: z.string().max(4096).optional(),
            }),
          )
          .min(1)
          .max(FLASH_TRANSFER_MAX_FILES),
        /** 有效期天数：14 / 90 / 180，缺省 14 天。 */
        validityDays: z.union([z.literal(14), z.literal(90), z.literal(180)]).optional(),
        /** fileset 标题（卡片名）；缺省由服务层按文件名 / 数量拼。 */
        name: z.string().max(120).optional(),
        /** 封面 PNG / JPEG（可带 data URL 前缀），≤ 1 MB。 */
        coverBase64: z.string().max(1_400_000).optional(),
        previewBase64: z.string().max(1_400_000).optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const { services, checkSession } = ctx.accountSend;
      const record = services.accountConfig.getRecord();

      if (input.previewBase64 && input.files.length !== 1)
        throw new Error('文件预览只适用于单张图片。');
      const { cover: coverBytes, previewJpeg } = await flashUploadImages(input);
      const coverPath = coverBytes ? join(tmpdir(), `weq-flash-cover-${randomUUID()}.png`) : null;
      if (coverPath && coverBytes) await writeFile(coverPath, coverBytes, { mode: 0o600 });

      const uploads = services.flashTransfer.sendFlashTransfer({
        beforeSend: (command?: string) => checkSession(command, '账号已切换，未继续发送闪传。'),
        files: previewJpeg ? [{ ...input.files[0]!, previewJpeg }] : input.files,
        peerType: input.peerType,
        targetId: input.targetId,
        ...(input.tempGroupCode !== undefined ? { tempGroupCode: input.tempGroupCode } : {}),
        ...(input.name?.trim() ? { name: input.name.trim() } : {}),
        ...(coverPath ? { thumbPath: coverPath } : {}),
        validitySeconds: flashTransferValiditySeconds(
          input.validityDays ?? FLASH_TRANSFER_DEFAULT_VALIDITY_DAYS,
        ),
        beforePublish: async (filesetUuid) => {
          // 真消息可能只回默认图。缓存本次实际上传的封面，缓存失败不阻断发送。
          if (coverBytes && record?.configId) {
            try {
              await saveFlashCover(
                requireBootstrap().userConfig.cacheDir('media'),
                record.configId,
                filesetUuid,
                coverBytes,
              );
            } catch {
              // 预览服务不可用时沿用服务端返回的封面。
            }
          }
        },
        onUpload: (fileset, phase, received, total, shareUrl) => {
          if (input.outgoingId)
            outgoingControls.upload(input.outgoingId, phase !== 'done' && phase !== 'failed');
          const shortCode = shareUrl.match(/^https?:\/\/qfile\.qq\.com\/q\/([\w-]+)/i)?.[1];
          updateFlashUpload(services, fileset, phase, received, total, shortCode, input.outgoingId);
        },
        uploader: {
          uin: record?.uin ?? '',
          nickname: record?.displayName ?? '',
          uid: record?.uid ?? '',
        },
      });

      try {
        const result = await uploads;
        // 单图此时已上传完成，其他文件在后台上传结束后清理临时封面。
        if (coverPath) {
          const path = coverPath;
          void result.uploaded.finally(() => unlink(path).catch(() => undefined));
        }
        return {
          filesetUuid: result.filesetUuid,
          shareUrl: result.shareUrl,
          uploadPending: result.uploadPending,
        };
      } catch (err) {
        // 登记、上传或投递失败，直接清理临时封面。
        if (coverPath) await unlink(coverPath).catch(() => undefined);
        throw err;
      }
    }),

  /** AI 声聊（TTS）：`0x929b_0` 合成即发送（只支持群聊）。 */
  sendAiVoice: onlineOutgoingProcedure
    .input(
      z.object({
        groupId: z.string().min(1),
        voiceId: z.string().min(1),
        text: z.string().min(1),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const { services, checkSession } = ctx.accountSend;
      const at = Date.now();
      const latest = services.sentVoiceTranscripts
        ? await services.msgs
            .getGroupLatest(input.groupId, 1, { deferReplyMedia: true })
            .catch(() => [])
        : [];
      if (requireServices() !== services) throw new Error('账号已切换，未发送 AI 声聊。');
      const outcome = await services.messageSend.sendAiVoice({
        ...input,
        beforeSend: (command?: string) => checkSession(command, '账号已切换，未继续发送。'),
      });
      const hash = voiceFileHash({ md5: outcome.fileHash, fileName: outcome.fileName });
      if (outcome.ok && hash) {
        services.sentVoiceTranscripts?.remember({
          kind: 'group',
          conv: outcome.groupId,
          seq: String(latest[0]?.msgSeq ?? 0n),
          at,
          hash,
          text: input.text,
        });
      }
      return outcome;
    }),

  // ---- Ark 卡片（输入框「Ark 卡片」面板）----

  /** 发一张任意自定义 ark 卡片（lightApp 元素）。 */
  sendArkCard: sendProcedure
    .input(
      z.object({
        peerType: z.enum(['c2c', 'group']),
        targetId: z.string().min(1),
        arkData: z.string().min(1).max(200_000),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const { services } = ctx.accountSend;
      return services.messageSend.sendArkCard({
        ...input,
        beforeSend: outgoingGuard(input.outgoingId),
      });
    }),

  /** 图文卡片面板的网页预览：调 QQ 的 `get_urlinfoForQQV2` 取标题 / 简介 / 预览图。 */
  tuwenUrlInfo: procedure
    .input(z.object({ url: z.string().trim().min(1).max(512) }))
    .mutation(({ input }) => fetchQqUrlInfo(input.url)),

  /** 发一张图文 Ark 卡片（OIDB 0xdc2_34）；经 `sendProcedure` 统一补齐临时会话校验与账号绑定。 */
  sendTuwenArk: sendProcedure
    .input(
      z.object({
        peerType: z.enum(['c2c', 'group']),
        /** 私聊 = 对方 QQ 号，群聊 = 群号（都是纯数字）。 */
        targetId: z.string().regex(/^\d+$/),
        title: z.string().min(1).max(80),
        desc: z.string().max(200).optional(),
        jumpUrl: z.string().url().max(512),
        previewUrl: z.string().max(512).optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const unavailable = qqActionUnavailableOn('sendTuwenArk', process.platform);
      if (unavailable) throw new OperationError(unavailable, 'expected');
      const { services, checkSession } = ctx.accountSend;
      const targetId = Number(input.targetId);
      if (!Number.isSafeInteger(targetId) || targetId <= 0) {
        throw new Error(`图文卡片的目标不合法：${input.targetId}`);
      }
      const result = await services.flashTransfer.sendTuwenArk({
        beforeSend: (command?: string) => checkSession(command, '账号已切换，未继续发送卡片。'),
        targetId,
        peerType: input.peerType === 'group' ? 1 : 0,
        title: input.title.trim(),
        desc: (input.desc ?? '').trim(),
        jumpUrl: input.jumpUrl.trim(),
        previewUrl: (input.previewUrl ?? '').trim(),
      });
      const ok = result.errorCode === 0;
      return {
        ok,
        errorCode: result.errorCode,
        errMsg: result.errorMessage,
        ...(ok
          ? {}
          : {
              hint:
                `服务端拒绝下发（errorCode=${result.errorCode}）：${result.errorMessage}` +
                (result.detail?.message ? `；${result.detail.message}` : ''),
            }),
      };
    }),

  /** 发「推荐好友 / 推荐群」卡片（0x12b6_0 / 0x8b7_5）。 */
  sendContactArkCard: sendProcedure
    .input(
      z.object({
        peerType: z.enum(['c2c', 'group']),
        targetId: z.string().min(1),
        kind: z.enum(['qq', 'group']),
        contactId: z.number().int().positive(),
        phoneNumber: z.string().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const { services, checkSession } = ctx.accountSend;
      return services.messageSend.sendContactCard({
        ...input,
        beforeSend: (command?: string) => checkSession(command, '账号已切换，未继续发送卡片。'),
      });
    }),

  /** 发一张群报名 / 群收集表卡片（OIDB 0x921b_0）。 */
  sendGroupSignup: onlineOutgoingProcedure
    .input(
      z.object({
        groupCode: z.string().regex(/^\d+$/),
        title: z.string().min(1).max(100),
        detail: z.string().min(1).max(4000),
        deadline: z.number().int().positive().optional(),
        method: z.enum(['direct', 'image']).default('direct'),
        maxCount: z.number().int().positive().max(200).default(200),
        imageUrl: z.string().url().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const unavailable = qqActionUnavailableOn('sendGroupSignup', process.platform);
      if (unavailable) throw new OperationError(unavailable, 'expected');
      const { services, checkSession } = ctx.accountSend;
      const result = await services.interaction.sendGroupSignup({
        beforeSend: (command?: string) => checkSession(command, '账号已切换，未继续发送。'),
        groupCode: input.groupCode,
        title: input.title.trim(),
        detail: input.detail.trim(),
        ...(input.deadline ? { deadline: input.deadline } : {}),
        method: input.method === 'image' ? 2 : 1,
        maxCount: input.maxCount,
        ...(input.imageUrl ? { imageUrl: input.imageUrl } : {}),
      });
      return { ok: true as const, ...(result.image ? { image: result.image } : {}) };
    }),
};
