/**
 * 桌面端与 MCP 共用的聊天语音转写入口。
 *
 * 统一处理：
 * - 按 `engine`（`auto` / `online` / `local`）与全局优先级排列 QQ 官方在线 / 本地模型顺序；
 * - 在线通道优先复用 QQ 同步代理推送流或已武装会话，MCP 可关闭 `allowCaptureElevation` 避免静默弹窗；
 * - 本地通道统一走 `resolveVoiceSilk`（要求毫秒时间戳 `t`），缺失缓存时按 rkey / OIDB 补拉。
 */

import type { ForwardCacheKind } from '@weq/db';
import {
  findChatVoiceRef,
  getVoiceModel,
  toOnlineVoiceRequest,
  type RenderC2cMsg,
  type RenderGroupMsg,
} from '@weq/service';
import { transferRestricted } from '@weq/service/transfer-policy';
import type { AccountServices, AppContext, TranscribeSilkResult } from './context/app_context';
import { fullModeAllowed } from './context/full_mode';
import type { TranscribeResult } from './transcribe/engine';

export type VoiceTranscribeEngine = 'auto' | 'online' | 'local';

export interface VoiceTranscribeOutcome extends TranscribeResult {
  deferred?: boolean;
  source?: 'local' | 'qq';
  cancelled?: boolean;
}

export interface VoiceTranscribeInput {
  ctx: AppContext;
  services: AccountServices;
  /** 消息发送时间（Unix 毫秒）。 */
  t: number;
  name: string;
  token: string;
  msgId: bigint | null;
  msgIdStr: string;
  conv?: string;
  peerUid?: string;
  forward?: {
    carrierId: string;
    kind: ForwardCacheKind;
    conv: string;
    resId?: string;
  };
  engine?: VoiceTranscribeEngine;
  automatic?: boolean;
  allowCaptureElevation?: boolean;
  loadOnlineMessage?: () => Promise<RenderC2cMsg | RenderGroupMsg | null>;
  transcribeLocalFile?: (silkPath: string) => Promise<TranscribeSilkResult>;
  checkSource: () => void;
  signal?: AbortSignal;
}

function isAbortLikeError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

async function safeProbeCaptureBackend() {
  try {
    const { probeCaptureBackend } = await import('./capture_session');
    return probeCaptureBackend();
  } catch {
    return null;
  }
}

export async function runVoiceTranscription(
  input: VoiceTranscribeInput,
): Promise<VoiceTranscribeOutcome> {
  const {
    ctx,
    services,
    t,
    name,
    token,
    msgId,
    msgIdStr,
    conv,
    peerUid,
    forward,
    engine = 'auto',
    automatic = false,
    allowCaptureElevation = true,
    loadOnlineMessage,
    transcribeLocalFile,
    checkSource,
    signal,
  } = input;
  const boot = ctx.bootstrap;

  const recognizeOnline = async (): Promise<
    TranscribeResult & { deferred?: boolean; cancelled?: boolean }
  > => {
    checkSource();
    if (automatic && transferRestricted()) {
      return { success: false, deferred: true, error: '省流量模式已暂缓自动转写' };
    }
    const record = services.accountConfig.getRecord();
    if (!record?.uin || !record.qqOnline || !record.qqPid || !fullModeAllowed(ctx)) {
      return { success: false, error: 'QQ 在线转写未就绪' };
    }
    const { onlineTranscriber } = await import('./online_transcribe');
    checkSource();
    const qqSyncReady = await onlineTranscriber.canUseQqSync(record.uin);
    const borrowed = onlineTranscriber.isArmed() && onlineTranscriber.armedUin() === record.uin;
    const captureSupport = qqSyncReady || borrowed ? null : await safeProbeCaptureBackend();
    const captureReady = Boolean(
      captureSupport?.available && (allowCaptureElevation || captureSupport.elevated),
    );
    if (!qqSyncReady && !borrowed && !captureReady) {
      return {
        success: false,
        error:
          !allowCaptureElevation && captureSupport?.available && !captureSupport.elevated
            ? 'QQ 在线转写未就绪（免提权模式下需连接 QQ 同步代理或已具备抓包权限）'
            : 'QQ 在线转写未就绪',
      };
    }
    if (msgId === null || !loadOnlineMessage) {
      return { success: false, error: '此语音可用本地模型转写' };
    }
    const message = await loadOnlineMessage();
    checkSource();
    const ref = message && findChatVoiceRef(message, name, token);
    const request = ref && toOnlineVoiceRequest(ref);
    if (!request) return { success: false, error: '此语音可用本地模型转写' };
    const text = await onlineTranscriber.transcribeOne(record.uin, request, checkSource, {
      allowCaptureElevation,
    });
    return text === undefined
      ? { success: false, error: 'QQ 在线转写未返回结果' }
      : { success: true, text };
  };

  const recognizeLocal = async (): Promise<
    TranscribeResult & { deferred?: boolean; cancelled?: boolean }
  > => {
    checkSource();
    const localOnly = Boolean(automatic && transferRestricted());
    let model: ReturnType<typeof getVoiceModel> | undefined;
    let modelId: string | null = null;
    if (boot && typeof boot.userConfig?.getLocalModelId === 'function') {
      modelId = boot.userConfig.getLocalModelId('voice');
      if (!modelId) return { success: false, error: '请先下载本地语音模型' };
      model = getVoiceModel(modelId);
      if (!model) return { success: false, error: '转录模型不存在' };
      const status = boot.voiceTranscribe.getModelStatus(modelId);
      if (!status?.downloaded) return { success: false, error: '转录模型未下载' };
    } else if (!transcribeLocalFile) {
      return { success: false, error: '原生组件未就绪' };
    }

    const { resolveVoiceSilk } = await import('./media_protocol');
    const silk = await resolveVoiceSilk(
      services,
      {
        t,
        name,
        token,
        msgId: forward?.carrierId ?? msgIdStr,
        conv: forward?.conv ?? conv ?? '',
        ...(peerUid ? { peerUid } : {}),
        ...(forward
          ? {
              fwdMsgId: msgIdStr,
              fwdKind: forward.kind,
              fwdResId: forward.resId,
            }
          : {}),
      },
      checkSource,
      localOnly,
    );
    checkSource();
    if (!silk) {
      return localOnly
        ? { success: false, deferred: true, error: '省流量模式已暂缓自动转写' }
        : { success: false, error: '未找到语音文件' };
    }

    if (transcribeLocalFile) {
      const res = await transcribeLocalFile(silk);
      checkSource();
      return res.ok
        ? {
            success: true,
            text: res.text ?? '',
            emotion: res.emotion ?? null,
            events: res.events ?? [],
          }
        : { success: false, error: res.error ?? '语音转写失败' };
    }

    if (!boot || !modelId || !model) return { success: false, error: '原生组件未就绪' };
    const { decodeSilkToWav16kBuffer } = await import('./voice');
    const wav = await decodeSilkToWav16kBuffer(silk);
    checkSource();
    if (!wav) return { success: false, error: '语音解码失败' };

    const paths = boot.voiceTranscribe.resolveModelPaths(modelId);
    if (!paths.model || !paths.tokens) return { success: false, error: '模型文件缺失' };

    const { transcribeWav } = await import('./transcribe/engine');
    return transcribeWav(
      wav,
      { model: paths.model, tokens: paths.tokens },
      { engine: model.engine, languages: model.languages, signal },
    );
  };

  const priority =
    typeof boot?.userConfig?.getSetting === 'function'
      ? boot.userConfig.getSetting('voiceTranscribe')?.priority
      : undefined;
  const order: ReadonlyArray<'qq' | 'local'> =
    engine === 'online'
      ? ['qq']
      : engine === 'local'
        ? ['local']
        : msgId === null || forward
          ? ['local']
          : priority === 'qq'
            ? ['qq', 'local']
            : ['local', 'qq'];

  const errors: string[] = [];
  let deferredError: string | undefined;
  let source: 'local' | 'qq' = order[0]!;
  let result: TranscribeResult & { deferred?: boolean; cancelled?: boolean } = {
    success: false,
  };
  for (const candidate of order) {
    if (signal?.aborted) return { success: false, cancelled: true, error: '已取消转写' };
    try {
      checkSource();
      result = await (candidate === 'qq' ? recognizeOnline() : recognizeLocal());
    } catch (error) {
      if (signal?.aborted || isAbortLikeError(error)) {
        return { success: false, cancelled: true, error: '已取消转写' };
      }
      result = {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    if (signal?.aborted) return { success: false, cancelled: true, error: '已取消转写' };
    if (result.deferred) {
      deferredError ??= result.error;
      continue;
    }
    if (result.success) {
      source = candidate;
      break;
    }
    if (result.error) errors.push(result.error);
  }
  if (signal?.aborted) return { success: false, cancelled: true, error: '已取消转写' };
  if (!result.success && deferredError) {
    return { success: false, deferred: true, error: deferredError };
  }
  if (!result.success) return { success: false, error: errors.join('。') || '识别失败' };
  return { ...result, source };
}
