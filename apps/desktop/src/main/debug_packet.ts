/**
 * 开发版协议发包调试的主进程共用入口（tRPC 与 MCP 共用）。
 *
 * 复用当前已打开账号登记在 `setSsoSession` 里的会话物料，不修改或清空凭据；
 * 仅在未打包开发版且当前账号处于在线／完整能力档位时允许发送。
 */

import {
  developmentPacketToolsEnabled,
  getLogger,
  requireDevelopmentPacketTools,
  sendDebugPacket,
} from '@weq/service';
import type {
  DebugPacketBodyEncoding,
  DebugPacketKind,
  DebugPacketSendResult,
  DebugPacketSignMode,
  DebugPacketVmMode,
} from '@weq/service/debug-packet';
import { getAppContext } from './context/app_context';
import { fullModeAllowed } from './context/full_mode';

const logger = getLogger().child({ scope: 'debug-packet' });

export interface DebugPacketStatus {
  enabled: boolean;
  ready: boolean;
  uin: string | null;
  pid: number | null;
  ssoRegistered: boolean;
  reason: string | null;
}

export interface DebugPacketRequest {
  cmd: string;
  kind?: DebugPacketKind;
  body?: string;
  encoding?: DebugPacketBodyEncoding;
  isUid?: boolean;
  stripEnvelope?: boolean;
  signMode?: DebugPacketSignMode;
  vmMode?: DebugPacketVmMode;
  timeoutMs?: number;
}

export async function getDebugPacketStatus(): Promise<DebugPacketStatus> {
  if (!developmentPacketToolsEnabled()) {
    return {
      enabled: false,
      ready: false,
      uin: null,
      pid: null,
      ssoRegistered: false,
      reason: '协议发包调试仅在本机开发版可用。',
    };
  }
  const initialCtx = getAppContext();
  const initialAccount = initialCtx.account;
  const initialRecord = initialCtx.services?.accountConfig.getRecord();
  const uin = initialAccount?.context.uin ?? null;
  const configId = initialRecord?.configId ?? null;
  const pid = initialRecord?.qqPid ?? null;
  const nt = initialCtx.platform?.native.ntHelper;

  if (!initialAccount || !initialCtx.services || !nt || !uin) {
    return {
      enabled: true,
      ready: false,
      uin: null,
      pid: null,
      ssoRegistered: false,
      reason: '请先打开一个 QQ 账号。',
    };
  }
  if (initialCtx.accountIsStatic || initialRecord?.static) {
    return {
      enabled: true,
      ready: false,
      uin,
      pid: null,
      ssoRegistered: false,
      reason: '静态数据来源不支持在线发包。',
    };
  }
  if (!initialRecord?.qqOnline || !pid) {
    return {
      enabled: true,
      ready: false,
      uin,
      pid: null,
      ssoRegistered: false,
      reason: '需要先登录该账号的 QQ 客户端。',
    };
  }
  if (!fullModeAllowed(initialCtx, initialAccount)) {
    return {
      enabled: true,
      ready: false,
      uin,
      pid,
      ssoRegistered: false,
      reason: '请先将 QQ 能力档位切到「在线模式」或「完整模式」。',
    };
  }
  let ssoRegistered = true;
  if (typeof nt.hasSsoSession === 'function') {
    try {
      ssoRegistered = await nt.hasSsoSession(pid);
    } catch {
      ssoRegistered = false;
    }
  }
  // await 后再次核对账号与 PID 快照，避免切号后误向旧账号发包。
  const latestCtx = getAppContext();
  const latestRecord = latestCtx.services?.accountConfig.getRecord();
  if (
    latestCtx.account !== initialAccount ||
    (latestRecord?.configId ?? null) !== configId ||
    latestRecord?.qqPid !== pid ||
    !latestRecord?.qqOnline ||
    latestCtx.accountIsStatic ||
    latestRecord?.static ||
    !fullModeAllowed(latestCtx, initialAccount)
  ) {
    return {
      enabled: true,
      ready: false,
      uin: latestCtx.account?.context.uin ?? null,
      pid: null,
      ssoRegistered: false,
      reason: '账号或在线状态已切换，请刷新状态后重试。',
    };
  }
  return {
    enabled: true,
    ready: ssoRegistered,
    uin,
    pid,
    ssoRegistered,
    reason: ssoRegistered
      ? null
      : '当前 QQ 进程尚未登记 SSO 会话（等待在线能力就绪或重新授权读取会话）。',
  };
}

export async function executeDebugPacket(
  input: DebugPacketRequest,
  source: 'ui' | 'mcp',
): Promise<DebugPacketSendResult> {
  requireDevelopmentPacketTools();
  const initialCtx = getAppContext();
  const initialAccount = initialCtx.account;
  const initialConfigId = initialCtx.services?.accountConfig.getRecord()?.configId ?? null;
  const status = await getDebugPacketStatus();
  if (!status.ready || !status.pid || !initialAccount) {
    throw new Error(status.reason ?? '当前账号尚未就绪，无法发包。');
  }
  const latestCtx = getAppContext();
  const latestRecord = latestCtx.services?.accountConfig.getRecord();
  const nt = latestCtx.platform?.native.ntHelper;
  if (
    !nt ||
    latestCtx.account !== initialAccount ||
    (latestRecord?.configId ?? null) !== initialConfigId ||
    latestRecord?.qqPid !== status.pid ||
    !latestRecord?.qqOnline ||
    latestCtx.accountIsStatic ||
    latestRecord?.static ||
    !fullModeAllowed(latestCtx, initialAccount)
  ) {
    throw new Error('账号或在线状态已切换，未发送本次请求。');
  }

  const result = await sendDebugPacket({
    nt,
    pid: status.pid,
    cmd: input.cmd,
    kind: input.kind,
    body: input.body,
    encoding: input.encoding,
    isUid: input.isUid,
    stripEnvelope: input.stripEnvelope,
    signMode: input.signMode,
    vmMode: input.vmMode,
    timeoutMs: input.timeoutMs,
  });

  // 仅记录命令与字节长度，不写入任何会话凭据或完整载荷正文。
  logger.info('debug packet executed', {
    event: 'debug-packet-send',
    source,
    commandKind: result.commandKind,
    wireCommand: result.wireCommand,
    requestBodyBytes: result.requestBodyBytes,
    needSign: result.sign.needSign,
    signMode: result.sign.mode,
    signOverridden: result.sign.overridden,
    ok: result.ok,
    replyBytes: result.replyBytes,
    elapsedMs: result.elapsedMs,
    ...(result.error ? { error: result.error } : {}),
  });

  return result;
}
