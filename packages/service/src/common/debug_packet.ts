/**
 * 协议发包调试的纯共享逻辑（零 Node 依赖，供桌面主进程、渲染层与 CLI 脚本共用）。
 *
 * 覆盖：命令字解析、hex/base64 解码、4 字节长度前缀与外层 OIDB 信封自动剥离、
 * 常用调试预设及跨层结果类型。
 */

export const MAX_DEBUG_PACKET_BODY_BYTES = 1024 * 1024;
export const MAX_DEBUG_PACKET_REPLY_BYTES = 256 * 1024;
export const DEFAULT_DEBUG_PACKET_TIMEOUT_MS = 15_000;
export const MAX_DEBUG_PACKET_TIMEOUT_MS = 60_000;

export type DebugPacketKind = 'auto' | 'oidb' | 'raw';
export type DebugPacketBodyEncoding = 'auto' | 'hex' | 'base64';
export type DebugPacketSignMode = 'auto' | 'sign' | 'unsigned';
export type DebugPacketVmMode = 2 | 3;
export type DebugPacketRuleSource = 'sign-rules' | 'unconfirmed' | 'unregistered';

export interface ParsedOidbCommand {
  kind: 'oidb';
  command: number;
  subCommand: number;
  wireCommand: string;
  warnings: string[];
}

export interface ParsedRawCommand {
  kind: 'raw';
  cmd: string;
  wireCommand: string;
  warnings: string[];
}

export type ParsedDebugPacketCommand = ParsedOidbCommand | ParsedRawCommand;

export interface DebugPacketBodyPlan {
  body: Uint8Array;
  notes: string[];
  warnings: string[];
}

export interface DebugPacketSignInfo {
  wireCommand: string;
  needSign: boolean;
  mode: DebugPacketVmMode;
  overridden: boolean;
  ruleSource: DebugPacketRuleSource;
  ruleNote?: string;
}

export interface DebugPacketSendResult {
  ok: boolean;
  commandKind: 'oidb' | 'raw';
  wireCommand: string;
  requestBodyBytes: number;
  elapsedMs: number;
  sign: DebugPacketSignInfo;
  notes: string[];
  warnings: string[];
  replyBytes: number;
  replyHex: string;
  replyBase64: string;
  truncated: boolean;
  error?: string;
}

export interface DebugPacketPreset {
  id: string;
  label: string;
  kind: 'oidb' | 'raw';
  cmd: string;
  isUid: boolean;
  signMode: DebugPacketSignMode;
  note: string;
  bodyHex?: string;
}

/** 常用只读／待核协议模板（不预填任何真实账号、群号或未实证写请求载荷）。 */
export const DEBUG_PACKET_PRESETS: readonly DebugPacketPreset[] = [
  {
    id: 'fd4-1',
    label: '0xfd4_1 好友列表 / 亲密度',
    kind: 'oidb',
    cmd: 'OidbSvcTrpcTcp.0xfd4_1',
    isUid: false,
    signMode: 'auto',
    note: '只读；需填写 protobuf 请求体（可对比 type=6 密友值 / type=8 亲密度包裹层，当前表规则 macOS 签名）。',
  },
  {
    id: '91c0-0',
    label: '0x91c0_0 群异常成员',
    kind: 'oidb',
    cmd: 'OidbSvcTrpcTcp.0x91c0_0',
    isUid: true,
    signMode: 'auto',
    note: '只读；请求体为 tag 1 = uint64 groupCode（varint，前缀 08）。建议分别测不签名与强制签名。',
  },
  {
    id: '8bb-2',
    label: '0x8bb_2 群成员关注/屏蔽读',
    kind: 'oidb',
    cmd: 'OidbSvc.0x8bb_2',
    isUid: false,
    signMode: 'auto',
    note: '只读探测前先核对 Android 9.3.90 与 9.3.75 的 cmd0x8bb 结构差异，确认载荷后填入。',
  },
  {
    id: 'summary-card',
    label: 'SummaryCard.ReqSummaryCard',
    kind: 'raw',
    cmd: 'SummaryCard.ReqSummaryCard',
    isUid: false,
    signMode: 'auto',
    note: 'Raw JCE；用于排查桌面端返回 151（secureSig 与 eComeFrom 参数），不套 OIDB 信封。',
  },
];

/** `0xe07_0` / `OidbSvc.0xe07_0` / `OidbSvcTrpcTcp.0xe07_0`。 */
const OIDB_WITH_PREFIX = /^(?:oidbsvc(?:trpctcp)?\.)?0x([0-9a-f]{1,8})(?:_(\d{1,10}))?$/i;
/** 缺 `0x` 前缀的写法：`9067_202` / `9067`。 */
const OIDB_BARE = /^([0-9]{1,5})(?:_([0-9]{1,10}))?$/;

const hexOf = (value: number): string => value.toString(16);

export function formatOidbWireCommand(command: number, subCommand: number): string {
  return `OidbSvcTrpcTcp.0x${hexOf(command)}_${subCommand}`;
}

export function parseDebugPacketCommand(
  raw: string,
  kind: DebugPacketKind = 'auto',
): ParsedDebugPacketCommand {
  const text = raw.trim();
  if (!text) throw new Error('命令字不能为空。');

  if (kind === 'raw') {
    return { kind: 'raw', cmd: text, wireCommand: text, warnings: [] };
  }

  const prefixed = OIDB_WITH_PREFIX.exec(text);
  if (prefixed) {
    const command = Number.parseInt(prefixed[1]!, 16);
    const subCommand = prefixed[2] ? Number(prefixed[2]) : 0;
    return {
      kind: 'oidb',
      command,
      subCommand,
      wireCommand: formatOidbWireCommand(command, subCommand),
      warnings: [],
    };
  }

  const bare = OIDB_BARE.exec(text);
  if (bare) {
    const command = Number.parseInt(bare[1]!, 16);
    const subCommand = bare[2] ? Number(bare[2]) : 0;
    const warnings =
      kind === 'auto'
        ? [
            `命令 ${text} 没有 0x 前缀，按十六进制 OIDB 命令解析为 0x${hexOf(command)}_${subCommand}（若不是 OIDB，请改选 Raw 模式或填完整命令串）`,
          ]
        : [];
    return {
      kind: 'oidb',
      command,
      subCommand,
      wireCommand: formatOidbWireCommand(command, subCommand),
      warnings,
    };
  }

  if (kind === 'oidb') {
    throw new Error(
      `无法将「${text}」解析为 OIDB 命令（示例：0x91c0_0 或 OidbSvcTrpcTcp.0xfd4_1）。`,
    );
  }

  return { kind: 'raw', cmd: text, wireCommand: text, warnings: [] };
}

export function describeDebugPacketCommand(cmd: ParsedDebugPacketCommand): string {
  if (cmd.kind === 'raw') return `Raw SSO「${cmd.cmd}」（不套 OIDB 信封）`;
  return `OIDB 0x${hexOf(cmd.command)}_${cmd.subCommand}（${cmd.wireCommand}）`;
}

export function debugBytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

export function debugBytesToBase64(bytes: Uint8Array): string {
  if (bytes.length === 0) return '';
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function parseHexStrict(raw: string): Uint8Array {
  const cleaned = raw.replace(/0[xX]/g, '').replace(/[\s,;:_|-]+/g, '');
  if (cleaned.length === 0) return new Uint8Array(0);
  const bad = /[^0-9a-fA-F]/.exec(cleaned);
  if (bad) throw new Error(`请求体不是合法 hex（非法字符 ${JSON.stringify(bad[0])}）。`);
  if (cleaned.length % 2 !== 0) {
    throw new Error(`请求体 hex 长度为奇数（${cleaned.length}），少了半个字节。`);
  }
  const byteLen = cleaned.length / 2;
  if (byteLen > MAX_DEBUG_PACKET_BODY_BYTES) {
    throw new Error(`请求体超过上限（${byteLen} > ${MAX_DEBUG_PACKET_BODY_BYTES} 字节）。`);
  }
  const out = new Uint8Array(byteLen);
  for (let i = 0; i < byteLen; i++) {
    out[i] = Number.parseInt(cleaned.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function parseBase64Strict(raw: string): Uint8Array {
  const compact = raw.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  if (!compact) return new Uint8Array(0);
  if (/[^A-Za-z0-9+/=]/.test(compact) || compact.length % 4 === 1) {
    throw new Error('请求体不是合法 base64。');
  }
  const padded = compact.padEnd(compact.length + ((4 - (compact.length % 4)) % 4), '=');
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    throw new Error('请求体不是合法 base64。');
  }
  if (binary.length > MAX_DEBUG_PACKET_BODY_BYTES) {
    throw new Error(`请求体超过上限（${binary.length} > ${MAX_DEBUG_PACKET_BODY_BYTES} 字节）。`);
  }
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export function decodeDebugPacketBody(
  raw: string,
  encoding: DebugPacketBodyEncoding = 'auto',
): Uint8Array {
  if (!raw.trim()) return new Uint8Array(0);
  if (encoding === 'hex') return parseHexStrict(raw);
  if (encoding === 'base64') return parseBase64Strict(raw);
  const trimmed = raw.trim();
  const hasHexHint = /0[xX]|[\s,;:_|-]/.test(trimmed);
  const cleanedHex = trimmed.replace(/0[xX]/g, '').replace(/[\s,;:_|-]+/g, '');
  const hasBase64Hint = /[=g-zG-Z+/]/.test(cleanedHex);
  if (
    !hasBase64Hint &&
    cleanedHex.length > 0 &&
    cleanedHex.length % 2 === 0 &&
    /^[0-9a-fA-F]+$/.test(cleanedHex)
  ) {
    if (
      !hasHexHint &&
      cleanedHex.length >= 4 &&
      cleanedHex.length % 4 === 0 &&
      /[A-F]/.test(cleanedHex) &&
      !/[a-f]/.test(cleanedHex)
    ) {
      throw new Error('输入同时符合 hex 与 base64 格式，请显式选择 HEX 或 BASE64。');
    }
    return parseHexStrict(raw);
  }
  return parseBase64Strict(raw);
}

class MiniProtoReader {
  private offset = 0;

  constructor(private readonly buf: Uint8Array) {}

  get done(): boolean {
    return this.offset >= this.buf.length;
  }

  varint(): number | null {
    let value = 0;
    let scale = 1;
    for (let i = 0; i < 10; i++) {
      if (this.offset >= this.buf.length) return null;
      const byte = this.buf[this.offset++]!;
      value += (byte & 0x7f) * scale;
      if ((byte & 0x80) === 0) return value;
      scale *= 128;
    }
    return null;
  }

  bytes(length: number): Uint8Array | null {
    if (length < 0 || this.offset + length > this.buf.length) return null;
    const slice = this.buf.subarray(this.offset, this.offset + length);
    this.offset += length;
    return slice;
  }

  tag(): { field: number; wire: number } | null {
    const key = this.varint();
    if (key === null) return null;
    return { field: Math.floor(key / 8), wire: key % 8 };
  }
}

export interface ParsedOidbEnvelope {
  command: number;
  subCommand: number;
  reserved?: number;
  body: Uint8Array;
  extras: string[];
}

function describeExtra(field: number, payload: Uint8Array): string {
  let printable = payload.length > 0;
  let text = '';
  for (let i = 0; i < payload.length; i++) {
    const b = payload[i]!;
    if (b < 0x20 || b >= 0x7f) {
      printable = false;
      break;
    }
    text += String.fromCharCode(b);
  }
  if (printable) return `字段 ${field} = ${JSON.stringify(text)}`;
  return payload.length > 0
    ? `字段 ${field} (${payload.length} 字节 = ${debugBytesToHex(payload)})`
    : `字段 ${field}`;
}

export function parseOidbEnvelope(buf: Uint8Array): ParsedOidbEnvelope | null {
  const reader = new MiniProtoReader(buf);
  const first = reader.tag();
  if (first?.field !== 1 || first.wire !== 0) return null;
  const command = reader.varint();
  if (command === null) return null;
  const second = reader.tag();
  if (second?.field !== 2 || second.wire !== 0) return null;
  const subCommand = reader.varint();
  if (subCommand === null) return null;

  let reserved: number | undefined;
  let body: Uint8Array | null = null;
  const extras: string[] = [];
  let guard = 0;
  while (!reader.done) {
    if (guard++ > 64) return null;
    const tag = reader.tag();
    if (!tag) return null;
    if (tag.field === 3 && tag.wire === 0) {
      const value = reader.varint();
      if (value === null) return null;
      reserved = value;
      continue;
    }
    if (tag.field === 4 && tag.wire === 2 && body === null) {
      const length = reader.varint();
      if (length === null) return null;
      const slice = reader.bytes(length);
      if (!slice) return null;
      body = slice;
      continue;
    }
    if (tag.wire === 0) {
      const value = reader.varint();
      if (value === null) return null;
      extras.push(`字段 ${tag.field} (varint) = ${value}`);
    } else if (tag.wire === 2) {
      const length = reader.varint();
      if (length === null) return null;
      const payload = reader.bytes(length);
      if (!payload) return null;
      extras.push(describeExtra(tag.field, payload));
    } else if (tag.wire === 1) {
      if (reader.bytes(8) === null) return null;
      extras.push(`字段 ${tag.field} (fixed64)`);
    } else if (tag.wire === 5) {
      if (reader.bytes(4) === null) return null;
      extras.push(`字段 ${tag.field} (fixed32)`);
    } else {
      return null;
    }
  }
  if (!body) return null;
  return { command, subCommand, ...(reserved !== undefined ? { reserved } : {}), body, extras };
}

function readUint32BE(buf: Uint8Array): number {
  return ((buf[0]! << 24) | (buf[1]! << 16) | (buf[2]! << 8) | buf[3]!) >>> 0;
}

/**
 * 把用户输入归一成交给 native 的内层 body：
 * - 开启 `stripEnvelope`（默认）时剥掉 4 字节大端长度前缀与匹配的 OIDB 信封；
 * - 关闭时原样发送。
 */
export function planDebugPacketBody(
  input: Uint8Array,
  cmd: ParsedDebugPacketCommand,
  options: { isUid?: boolean; stripEnvelope?: boolean } = {},
): DebugPacketBodyPlan {
  const isUid = options.isUid ?? false;
  const stripEnvelope = options.stripEnvelope ?? true;
  const notes: string[] = [];
  const warnings: string[] = [];

  if (!stripEnvelope) {
    notes.push('已关闭自动剥信封，body 按原样发送');
    return { body: input, notes, warnings };
  }

  if (cmd.kind === 'raw') {
    notes.push('Raw SSO 命令：body 原样发送，不自动剥离长度前缀或 OIDB 信封');
    return { body: input, notes, warnings };
  }

  let buf = input;
  let strippedPrefix: { prefix: number; remaining: number } | null = null;
  if (buf.length >= 4) {
    const prefix = readUint32BE(buf);
    if (prefix === buf.length || prefix === buf.length - 4) {
      const candidate = buf.subarray(4);
      const afterPrefix = parseOidbEnvelope(candidate);
      if (
        afterPrefix &&
        afterPrefix.command === cmd.command &&
        afterPrefix.subCommand === cmd.subCommand
      ) {
        strippedPrefix = { prefix, remaining: candidate.length };
        buf = candidate;
      }
    }
  }

  const envelope = parseOidbEnvelope(buf);
  if (envelope && envelope.command === cmd.command && envelope.subCommand === cmd.subCommand) {
    if (strippedPrefix) {
      notes.push(
        `剥掉开头 4 字节大端长度前缀（0x${hexOf(strippedPrefix.prefix)} = ${strippedPrefix.prefix}），剩 ${strippedPrefix.remaining} 字节`,
      );
    }
    notes.push(
      `剥掉 OIDB 信封（命令 0x${hexOf(envelope.command)}_${envelope.subCommand}），内层 body ${envelope.body.length} 字节`,
    );
    if (envelope.reserved !== undefined) {
      const matches = (envelope.reserved === 1) === isUid;
      notes.push(
        `信封 reserved=${envelope.reserved}（本次 isUid=${isUid}${matches ? '，一致' : '，不一致'}）`,
      );
      if (!matches) {
        warnings.push(
          `信封 reserved=${envelope.reserved} 与 isUid=${isUid} 不一致：native 会写 reserved=${isUid ? 1 : 0}，如需原样重放请${isUid ? '取消' : '勾选'} isUid。`,
        );
      }
    }
    for (const extra of envelope.extras) {
      warnings.push(`信封里还有 native 组包不会带上的 ${extra}，重放会丢掉该字段。`);
    }
    return { body: envelope.body, notes, warnings };
  }

  if (envelope && envelope.command >= 0x100) {
    warnings.push(
      `输入看起来是 OIDB 信封 0x${hexOf(envelope.command)}_${envelope.subCommand}，与当前命令 0x${hexOf(cmd.command)}_${cmd.subCommand} 不一致 —— 仍按内层 body 原样发送。`,
    );
  } else {
    notes.push('未识别出外层 OIDB 信封，按内层 body 原样发送');
  }
  return { body: buf, notes, warnings };
}
