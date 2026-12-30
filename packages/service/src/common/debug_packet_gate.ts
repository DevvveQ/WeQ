/**
 * 开发版协议发包调试闸门与执行封装（Node 侧）。
 *
 * 仅在未打包的开发版运行环境（`!getHost().isPackaged()`）开启；
 * 打包版、生产 Web 以及未安装 HostBridge 的环境默认一律关闭。
 */

import {
  getDefaultSignPolicy,
  resolveSign,
  sendOidb,
  sendPacket,
  SIGN_RULES,
  UNCONFIRMED_SIGN_COMMANDS,
  type PacketNative,
  type ResolvedSign,
  type SignPolicyView,
} from '@weqbot/protocol';
import { viewForPidSignPolicy } from '../bootstrap/sign_policy_runtime';
import {
  debugBytesToBase64,
  debugBytesToHex,
  decodeDebugPacketBody,
  DEFAULT_DEBUG_PACKET_TIMEOUT_MS,
  MAX_DEBUG_PACKET_REPLY_BYTES,
  MAX_DEBUG_PACKET_TIMEOUT_MS,
  parseDebugPacketCommand,
  planDebugPacketBody,
  type DebugPacketBodyEncoding,
  type DebugPacketKind,
  type DebugPacketRuleSource,
  type DebugPacketSendResult,
  type DebugPacketSignInfo,
  type DebugPacketSignMode,
  type DebugPacketVmMode,
  type ParsedDebugPacketCommand,
} from './debug_packet';
import { tryGetHost } from './host';

/** 仅本机开发版（未打包且非 Remote）允许启用协议发包调试工具与对应 MCP 入口。 */
export function developmentPacketToolsEnabled(): boolean {
  const host = tryGetHost();
  return Boolean(host && !host.isPackaged() && !host.remoteClient);
}

export function requireDevelopmentPacketTools(): void {
  if (!developmentPacketToolsEnabled()) {
    throw new Error('协议发包调试仅在开发版可用。');
  }
}

export function describeDebugPacketSign(
  cmd: ParsedDebugPacketCommand,
  options: {
    signMode?: DebugPacketSignMode;
    vmMode?: DebugPacketVmMode;
    platform?: NodeJS.Platform;
    /** 调用方固定下来的当前策略视图；自动预览与实际发包必须共用它。 */
    view?: SignPolicyView;
  } = {},
): DebugPacketSignInfo {
  const platform = options.platform ?? process.platform;
  const signMode = options.signMode ?? 'auto';
  const wire = cmd.wireCommand;
  const view = options.view;
  const resolved = view ? view.resolve(wire) : resolveSign(wire, platform);
  const inRules = Object.hasOwn(SIGN_RULES, wire);
  const unconfirmedNote = Object.hasOwn(UNCONFIRMED_SIGN_COMMANDS, wire)
    ? UNCONFIRMED_SIGN_COMMANDS[wire]
    : undefined;
  const ruleSource: DebugPacketRuleSource = inRules
    ? 'sign-rules'
    : unconfirmedNote
      ? 'unconfirmed'
      : 'unregistered';
  const policySource = view?.source;
  const snapshot = view?.snapshot;
  const matched = snapshot
    ? snapshot.mode2.includes(wire) || snapshot.mode3.includes(wire)
    : resolved.needSign;

  let needSign = resolved.needSign;
  let mode: DebugPacketVmMode = resolved.mode;
  let overridden = false;

  if (signMode === 'unsigned') {
    needSign = false;
    mode = 3;
    overridden = true;
  } else if (signMode === 'sign') {
    needSign = true;
    mode = platform === 'linux' ? 3 : (options.vmMode ?? resolved.mode);
    overridden = true;
  } else if (options.vmMode !== undefined && needSign && platform !== 'linux') {
    mode = options.vmMode;
    overridden = true;
  }

  return {
    wireCommand: wire,
    needSign,
    mode,
    overridden,
    ruleSource,
    registered: inRules,
    matched,
    ...(policySource ? { policySource } : {}),
    ...(view ? { snapshotTarget: view.target } : {}),
    ...(view?.wrapperSha256 ? { wrapperSha256: view.wrapperSha256 } : {}),
    ...(snapshot ? { mode2Count: snapshot.mode2.length, mode3Count: snapshot.mode3.length } : {}),
    ...(unconfirmedNote ? { ruleNote: unconfirmedNote } : {}),
  };
}

function currentDebugPolicyView(pid: number): SignPolicyView | undefined {
  const runtimeView = viewForPidSignPolicy(pid);
  if (runtimeView) return runtimeView;
  const policy = getDefaultSignPolicy();
  if (!policy) return undefined;
  const binding = policy.getSessionBinding(pid);
  return binding ? policy.viewFor(binding) : undefined;
}

export interface SendDebugPacketInput {
  nt: PacketNative;
  pid: number;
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

/** native 发包无取消句柄；按 pid 跟踪在途请求直到真实 settle，防超时后并发重发。 */
const inFlightByPid = new Set<number>();

class DebugPacketTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`发包超时（${timeoutMs}ms）：底层发包未取消，结果未知，请勿盲目重试有副作用的命令。`);
  }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new DebugPacketTimeoutError(timeoutMs));
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export async function sendDebugPacket(input: SendDebugPacketInput): Promise<DebugPacketSendResult> {
  const cmd = parseDebugPacketCommand(input.cmd, input.kind ?? 'auto');
  const rawBody = decodeDebugPacketBody(input.body ?? '', input.encoding ?? 'auto');
  const isUid = input.isUid ?? false;
  const plan = planDebugPacketBody(rawBody, cmd, {
    isUid,
    stripEnvelope: input.stripEnvelope ?? true,
  });
  // 预览与实际发包固定使用同一份当前策略视图，避免扫描表刚切换时预览用
  // 内置表、或反过来用旧值覆盖动态结果。
  const policyView = currentDebugPolicyView(input.pid);
  const sign = describeDebugPacketSign(cmd, {
    signMode: input.signMode ?? 'auto',
    vmMode: input.vmMode,
    ...(policyView ? { view: policyView } : {}),
  });
  const timeoutMs = Math.min(
    MAX_DEBUG_PACKET_TIMEOUT_MS,
    Math.max(1_000, Math.round(input.timeoutMs ?? DEFAULT_DEBUG_PACKET_TIMEOUT_MS)),
  );
  const warnings = [...cmd.warnings, ...plan.warnings];
  const override: Partial<ResolvedSign> | undefined = sign.overridden
    ? { needSign: sign.needSign, mode: sign.mode }
    : undefined;

  if (inFlightByPid.has(input.pid)) {
    return {
      ok: false,
      commandKind: cmd.kind,
      wireCommand: cmd.wireCommand,
      requestBodyBytes: plan.body.length,
      elapsedMs: 0,
      sign,
      notes: plan.notes,
      warnings,
      replyBytes: 0,
      replyHex: '',
      replyBase64: '',
      truncated: false,
      error: '上一笔调试发包仍在等待底层返回（超时不等于已取消），请等它结束后再发送。',
    };
  }

  const startedAt = Date.now();
  inFlightByPid.add(input.pid);
  const rawPromise =
    cmd.kind === 'oidb'
      ? sendOidb(
          input.nt,
          input.pid,
          {
            command: cmd.command,
            subCommand: cmd.subCommand,
            body: plan.body,
            isUid,
          },
          override,
          policyView,
        )
      : sendPacket(input.nt, input.pid, cmd.cmd, plan.body, override, policyView);
  // 只有底层 promise 真正结束才释放锁，避免超时后重叠重发。
  rawPromise.then(
    () => {
      inFlightByPid.delete(input.pid);
    },
    () => {
      inFlightByPid.delete(input.pid);
    },
  );

  try {
    const rawReply = await withTimeout(rawPromise, timeoutMs);
    const elapsedMs = Date.now() - startedAt;
    const truncated = rawReply.length > MAX_DEBUG_PACKET_REPLY_BYTES;
    const preview = truncated ? rawReply.subarray(0, MAX_DEBUG_PACKET_REPLY_BYTES) : rawReply;
    if (rawReply.length === 0) {
      warnings.push('回包为空（0 字节）：服务端可能静默拒绝了命令、参数或签名策略。');
    }
    if (truncated) {
      warnings.push(
        `回包共 ${rawReply.length} 字节，已截断至前 ${MAX_DEBUG_PACKET_REPLY_BYTES} 字节展示。`,
      );
    }
    return {
      ok: true,
      commandKind: cmd.kind,
      wireCommand: cmd.wireCommand,
      requestBodyBytes: plan.body.length,
      elapsedMs,
      sign,
      notes: plan.notes,
      warnings,
      replyBytes: rawReply.length,
      replyHex: debugBytesToHex(preview),
      replyBase64: debugBytesToBase64(preview),
      truncated,
    };
  } catch (error) {
    if (error instanceof DebugPacketTimeoutError) {
      warnings.push('底层请求仍在运行，若后续成功仍可能在服务端生效。');
    }
    return {
      ok: false,
      commandKind: cmd.kind,
      wireCommand: cmd.wireCommand,
      requestBodyBytes: plan.body.length,
      elapsedMs: Date.now() - startedAt,
      sign,
      notes: plan.notes,
      warnings,
      replyBytes: 0,
      replyHex: '',
      replyBase64: '',
      truncated: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
