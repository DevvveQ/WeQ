/**
 * QQ 手机消息备份（msgbackup）导入与查看。
 *
 * 目录形如 `<账号>/nt_data/msgbackup/<32 位大写 hex>/`，包含若干「SQLite header 3」
 * 包装头的正式库（一个是消息/文件上下文库，其余是 resfile 附件库）。包装头自动识别：
 * 新 NT msgbackup（protobuf key_meta）与旧版 PCQQ TD/MSG0（`bufSvrSealEnc`）。导入流程：
 *
 *   1. 校验文件夹名与每个库的 1024 字节包装头，解析新格式 key_meta 或旧格式 seal；
 *   2. 逐个库用在线 QQ 换密钥：新格式走 `0xcde_2`，旧格式走 `sso_cryptsvr.0x12c`
 *      （一个失败立即中止，不落任何记录）；
 *   3. 调 nt_helper 的 XXTEA 页解密到 WeQ 缓存，落盘前 quick_check 自检；
 *   4. 扫描解密库里的会话表 / resfile，摘要与媒体副本全部留在 WeQ 自己的缓存目录。
 *
 * 绝不修改 QQ 原始备份目录；「删除记录」只删 WeQ 缓存。
 */

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { mkdir, open, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { ProtoField, ProtoMsg, decodeElement } from '@weq/codec';
import { MsgCache } from '@weq/codec/proto/msg/40900';
import { plainContentText } from '@weq/service/message-plain-text';
import {
  attachAndRegisterSsoSession,
  registerSsoSessionFromStored,
  requestDecryptKeyForLegacySeal,
  requestDecryptKeyForSalt,
  resolveChatpicFile,
  resolveDeviceGuid,
  toRenderElements,
  type RenderElement,
} from '@weq/service';
import type { NtHelperBinding, SqlValue } from '@weq/native';
import type { Platform } from '@weq/platform';
import { resolveOnlineInstances } from './capture_session';
import { getAppContext, requireBootstrap, requirePlatform } from './context/app_context';
import type { FileIdentityMeta } from './message_media_local';
import type { MediaSaveSource } from '../shared/media_save';
import { messageElementsToWire } from './ipc/serde';

const HASH_DIR_RE = /^[0-9A-F]{32}$/;
const HEADER_LEN = 1024;
const WRAPPER_MAGIC = Buffer.from('SQLite header 3\0', 'latin1');
const LEGACY_SEAL_LEN = 61;
const LEGACY_SEAL_XOR = 0xff ^ 0x3d; // bufSvrSealEnc 长度 0x3d → XOR 0xC2

export type PhoneBackupDbFormat = 'nt' | 'legacyTd';
export type PhoneBackupConversationKind = 'group' | 'direct';

export interface PhoneBackupDbInfo {
  name: string;
  path: string;
  size: number;
  format: PhoneBackupDbFormat;
  keyMeta: string;
  dbVersion: string;
  /** 旧版 TD 头 `bufSvrSealEnc` 按长度 XOR 解码后的 61 字节（hex）；新格式为空串。 */
  legacySeal: string;
}

export interface PhoneBackupDirInfo {
  dirPath: string;
  dirName: string;
  mtimeMs: number;
  sizeBytes: number;
  databaseCount: number;
  databases: PhoneBackupDbInfo[];
}

export interface PhoneBackupConversationSummary {
  chatUin: string;
  /** 群聊 / 私聊（从消息 40900 的 chatType 推导，旧记录在读取时补全）。 */
  kind: PhoneBackupConversationKind;
  /** 群聊为群号；私聊为对方 uid（若能解析）。 */
  peerUid: string;
  /** 群聊为群号；私聊为对方 QQ 号（若能解析）。 */
  peerUin: string;
  title: string;
  messageCount: number;
  firstTime: number;
  lastTime: number;
  lastPreview: string;
  lastSenderName: string;
}

export interface PhoneBackupRecord {
  id: string;
  ownerUin: string;
  ownerUid: string;
  dirPath: string;
  dirName: string;
  addedAt: number;
  backupTime: number;
  sizeBytes: number;
  databaseCount: number;
  totalMessages: number;
  totalMediaBytes: number;
  metaDbFile: string;
  dbFiles: Array<{
    name: string;
    decryptedName: string;
    pageCount: number;
    plaintextBytes: number;
    hasResfile: boolean;
  }>;
  conversations: PhoneBackupConversationSummary[];
  /** resId（filecontext.resId 的十进制字符串） → 相对记录目录的媒体路径。 */
  media: Record<string, string>;
}

export interface PhoneBackupRecordSummary {
  id: string;
  ownerUin: string;
  ownerUid: string;
  dirPath: string;
  dirName: string;
  addedAt: number;
  backupTime: number;
  sizeBytes: number;
  databaseCount: number;
  totalMessages: number;
  conversationCount: number;
  cachePresent: boolean;
}

export interface PhoneBackupCandidate {
  dirPath: string;
  dirName: string;
  mtimeMs: number;
  sizeBytes: number;
  databaseCount: number;
}

export interface PhoneBackupProgress {
  operationId: string;
  phase: 'prepare' | 'key' | 'decrypt' | 'verify' | 'index' | 'done' | 'error';
  percent: number;
  index: number;
  total: number;
  dbName?: string;
  message: string;
}

export interface PhoneBackupMessageWire {
  msgId: string;
  msgSeq: string;
  msgRandom: string;
  sendTime: string;
  senderUid: string;
  senderUin: string;
  senderName: string;
  body: string;
  elements: RenderElement[];
}

export interface PhoneBackupMessagesResult {
  record: PhoneBackupRecordSummary;
  conversation: PhoneBackupConversationSummary;
  ownerUin: string;
  ownerUid: string;
  messages: PhoneBackupMessageWire[];
}

export interface PhoneBackupOverview {
  account: { uin: string; uid: string; qqOnline: boolean };
  records: PhoneBackupRecordSummary[];
  activeId: string | null;
  active: {
    record: PhoneBackupRecordSummary;
    conversations: PhoneBackupConversationSummary[];
  } | null;
  current: {
    rootPaths: string[];
    candidates: PhoneBackupCandidate[];
  };
}

interface PhoneBackupState {
  version: 1;
  activeId: string | null;
  records: PhoneBackupRecord[];
}

interface AccountContext {
  platform: Platform;
  nt: NtHelperBinding;
  boot: ReturnType<typeof requireBootstrap>;
  services: NonNullable<ReturnType<typeof getAppContext>['services']>;
  uin: string;
  uid: string;
  configId: string;
  cacheRoot: string;
}

function getAccountContext(): AccountContext {
  const ctx = getAppContext();
  const services = ctx.services;
  if (!services) throw new Error('请先打开 QQ 账号。');
  const record = services.accountConfig.getRecord();
  if (!record) throw new Error('请先打开 QQ 账号。');
  const platform = requirePlatform();
  const boot = requireBootstrap();
  const cacheRoot = join(boot.userConfig.cacheDir('phone-backup'), record.configId);
  return {
    platform,
    nt: platform.native.ntHelper,
    boot,
    services,
    uin: record.uin,
    uid: record.uid ?? '',
    configId: record.configId,
    cacheRoot,
  };
}

// ─── 进度事件（同 operationId 广播 + 缓存最后一条，供晚订阅补发）──────────────

type ProgressListener = (event: PhoneBackupProgress) => void;
const progressListeners = new Map<string, Set<ProgressListener>>();
const latestProgress = new Map<string, PhoneBackupProgress>();

export function subscribePhoneBackupProgress(
  operationId: string,
  listener: ProgressListener,
): () => void {
  let set = progressListeners.get(operationId);
  if (!set) {
    set = new Set();
    progressListeners.set(operationId, set);
  }
  set.add(listener);
  const latest = latestProgress.get(operationId);
  if (latest) queueMicrotask(() => listener(latest));
  return () => {
    const current = progressListeners.get(operationId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) progressListeners.delete(operationId);
  };
}

function emitProgress(event: PhoneBackupProgress): void {
  latestProgress.set(event.operationId, event);
  for (const listener of progressListeners.get(event.operationId) ?? []) {
    try {
      listener(event);
    } catch {
      // 单个订阅者异常不影响导入流程。
    }
  }
  if (event.phase === 'done' || event.phase === 'error') {
    setTimeout(() => {
      if (latestProgress.get(event.operationId) === event) latestProgress.delete(event.operationId);
    }, 60_000).unref?.();
  }
}

// ─── 包装头解析 ──────────────────────────────────────────────────────────────

function readVarint(buf: Buffer, cursor: { pos: number }): number {
  let value = 0;
  let shift = 0;
  while (cursor.pos < buf.length) {
    const byte = buf[cursor.pos++]!;
    value += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) return value;
    shift += 7;
    if (shift > 49) break;
  }
  throw new Error('备份头 protobuf 截断');
}

type ParsedBackupHeader =
  | { format: 'nt'; keyMeta: string; dbVersion: string }
  | { format: 'legacyTd'; legacySeal: Buffer };

function parseHeaderProtobuf(pb: Buffer): ParsedBackupHeader {
  const cursor = { pos: 0 };
  let keyMeta = '';
  let dbVersion = '';
  while (cursor.pos < pb.length) {
    const key = readVarint(pb, cursor);
    const field = Math.floor(key / 8);
    const wire = key & 7;
    if (wire === 0) {
      readVarint(pb, cursor);
    } else if (wire === 1) {
      cursor.pos += 8;
    } else if (wire === 2) {
      const len = readVarint(pb, cursor);
      if (cursor.pos + len > pb.length) throw new Error('备份头 protobuf 截断');
      const value = pb.subarray(cursor.pos, cursor.pos + len);
      cursor.pos += len;
      if (field === 2) keyMeta = value.toString('utf8');
      else if (field === 3) dbVersion = value.toString('utf8');
    } else if (wire === 5) {
      cursor.pos += 4;
    } else {
      throw new Error(`不支持的备份头 protobuf wire ${wire}`);
    }
  }
  if (!/^[0-9a-fA-F]{128}$/.test(keyMeta)) throw new Error('备份头缺少 128 位 key_meta');
  return { format: 'nt', keyMeta, dbVersion };
}

function decodeLegacyTdUtf16(raw: Buffer, len: number): string {
  const key = 0xff ^ (len & 0xff);
  const decoded = Buffer.allocUnsafe(raw.length);
  for (let i = 0; i < raw.length; i += 1) decoded[i] = raw[i]! ^ key;
  return decoded.toString('utf16le');
}

function parseHeaderLegacyTd(pb: Buffer): ParsedBackupHeader {
  if (pb.length < 70 || pb[0] !== 0x54 || pb[1] !== 0x44) {
    throw new Error('TD 备份头过短或缺少 TD 魔数');
  }
  const firstLen = pb.readUInt16LE(7);
  if (firstLen !== 20 || 9 + firstLen > pb.length) throw new Error('TD 备份头首字段异常');
  const first = decodeLegacyTdUtf16(pb.subarray(9, 9 + firstLen), firstLen);
  if (first !== 'bValidInit') throw new Error('TD 备份头缺少 bValidInit 字段');

  const sealNameLen = pb.readUInt16LE(38);
  if (sealNameLen !== 26 || 40 + sealNameLen > pb.length) {
    throw new Error('TD 备份头 bufSvrSealEnc 字段名异常');
  }
  const sealName = decodeLegacyTdUtf16(pb.subarray(40, 40 + sealNameLen), sealNameLen);
  if (sealName !== 'bufSvrSealEnc') throw new Error('TD 备份头缺少 bufSvrSealEnc 字段');

  const sealLen = pb.readUInt32LE(66);
  if (sealLen !== LEGACY_SEAL_LEN) {
    throw new Error(`TD 备份头 bufSvrSealEnc 长度异常：${sealLen}（预期 ${LEGACY_SEAL_LEN}）`);
  }
  const sealEnd = 70 + sealLen;
  if (sealEnd > pb.length) throw new Error('TD 备份头 bufSvrSealEnc 截断');
  const rawSeal = pb.subarray(70, sealEnd);
  const legacySeal = Buffer.allocUnsafe(sealLen);
  for (let i = 0; i < rawSeal.length; i += 1) {
    legacySeal[i] = rawSeal[i]! ^ LEGACY_SEAL_XOR;
  }
  if (legacySeal[0] !== 0x03) throw new Error('TD 备份头 bufSvrSealEnc 内容异常');
  return { format: 'legacyTd', legacySeal };
}

async function readBackupHeader(path: string): Promise<ParsedBackupHeader> {
  const handle = await open(path, 'r');
  try {
    const buf = Buffer.alloc(HEADER_LEN);
    const { bytesRead } = await handle.read(buf, 0, HEADER_LEN, 0);
    if (bytesRead < HEADER_LEN) throw new Error('文件过短，不是 msgbackup 正式库');
    if (!buf.subarray(0, 16).equals(WRAPPER_MAGIC)) {
      throw new Error('不是 msgbackup 正式库（缺少 SQLite header 3 包装头）');
    }
    const headerSize = (buf[0x10]! << 8) | (buf[0x11]! << 16);
    if (headerSize !== HEADER_LEN) throw new Error(`包装头大小异常：${headerSize}`);
    if (buf.subarray(0x20, 0x24).toString('latin1') !== 'MSG0') {
      throw new Error('包装头缺少 MSG0 标记');
    }
    const pbLen = buf.readUInt32LE(0x24);
    if (0x28 + pbLen > HEADER_LEN) throw new Error('包装头 protobuf 长度越界');
    const pb = buf.subarray(0x28, 0x28 + pbLen);
    if (pb.length >= 2 && pb[0] === 0x54 && pb[1] === 0x44) {
      return parseHeaderLegacyTd(pb);
    }
    return parseHeaderProtobuf(pb);
  } finally {
    await handle.close();
  }
}

// ─── 文件夹扫描 ──────────────────────────────────────────────────────────────

async function dirSize(path: string): Promise<number> {
  let total = 0;
  const entries = await readdir(path, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const full = join(path, entry.name);
    if (entry.isDirectory()) total += await dirSize(full);
    else if (entry.isFile())
      total += await stat(full)
        .then((s) => s.size)
        .catch(() => 0);
  }
  return total;
}

async function candidateFromPath(
  dirPath: string,
  preferRealPath?: string,
): Promise<PhoneBackupDirInfo> {
  const abs = resolve(preferRealPath ?? dirPath);
  const st = await stat(abs).catch(() => null);
  if (!st?.isDirectory()) throw new Error('请选择手机备份文件夹（不是文件）');
  const dirName = basename(abs);
  if (dirName.toLowerCase() === 'temp') {
    throw new Error('不支持添加临时库（temp）；请选择已完成的 32 位大写备份文件夹。');
  }
  if (!HASH_DIR_RE.test(dirName)) {
    throw new Error(
      '请选择 32 位大写字母/数字的备份文件夹（例如 DDA34BB01EA7554DA41A8DF5A0EF737B）。',
    );
  }
  const entries = await readdir(abs, { withFileTypes: true });
  const fileEntries = entries
    .filter(
      (entry) => entry.isFile() && !entry.name.startsWith('.') && !entry.name.endsWith('-journal'),
    )
    .sort((a, b) => a.name.localeCompare(b.name));
  if (fileEntries.length === 0) throw new Error('该文件夹里没有数据库文件');
  const databases: PhoneBackupDbInfo[] = [];
  let sizeBytes = 0;
  for (const entry of fileEntries) {
    const path = join(abs, entry.name);
    const fileStat = await stat(path);
    let header: ParsedBackupHeader;
    try {
      header = await readBackupHeader(path);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(
        `文件 ${entry.name} 不是受支持的正式备份库（${detail}）；仅支持新版 NT msgbackup 与旧版 PCQQ TD/MSG0 正式库，不支持临时库或已解密文件。`,
      );
    }
    sizeBytes += fileStat.size;
    databases.push({
      name: entry.name,
      path,
      size: fileStat.size,
      format: header.format,
      keyMeta: header.format === 'nt' ? header.keyMeta : '',
      dbVersion: header.format === 'nt' ? header.dbVersion : '',
      legacySeal: header.format === 'legacyTd' ? header.legacySeal.toString('hex') : '',
    });
  }
  return {
    dirPath: abs,
    dirName,
    mtimeMs: st.mtimeMs,
    sizeBytes,
    databaseCount: databases.length,
    databases,
  };
}

export async function inspectPhoneBackupDir(dirPath: string): Promise<PhoneBackupDirInfo> {
  return candidateFromPath(dirPath);
}

export async function listCurrentAccountBackups(
  platform: Platform,
  uin: string,
): Promise<{
  rootPaths: string[];
  candidates: PhoneBackupCandidate[];
}> {
  const candidateRoots: string[] = [];
  const ntData = platform.ntDataDir(uin);
  if (ntData) candidateRoots.push(join(ntData, 'msgbackup'));
  const accountDir = platform.accountDir(uin);
  if (accountDir) candidateRoots.push(join(accountDir, 'MsgBackup'));

  const rootPaths: string[] = [];
  const seenRoots = new Set<string>();
  const candidates: PhoneBackupCandidate[] = [];
  for (const rootPath of candidateRoots) {
    const rootKey = platform.kind === 'win32' ? rootPath.toLowerCase() : rootPath;
    if (seenRoots.has(rootKey)) continue;
    seenRoots.add(rootKey);
    const st = await stat(rootPath).catch(() => null);
    if (!st?.isDirectory()) continue;
    rootPaths.push(rootPath);
    const entries = await readdir(rootPath, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory() || !HASH_DIR_RE.test(entry.name)) continue;
      const dirPath = join(rootPath, entry.name);
      const info = await stat(dirPath).catch(() => null);
      if (!info) continue;
      const files = await readdir(dirPath, { withFileTypes: true }).catch(() => []);
      const databaseCount = files.filter(
        (f) => f.isFile() && !f.name.startsWith('.') && !f.name.endsWith('-journal'),
      ).length;
      candidates.push({
        dirPath,
        dirName: entry.name,
        mtimeMs: info.mtimeMs,
        sizeBytes: await dirSize(dirPath),
        databaseCount,
      });
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return { rootPaths, candidates };
}

// ─── 持久化状态（仅 WeQ 缓存）───────────────────────────────────────────────

function statePath(ctx: AccountContext): string {
  return join(ctx.cacheRoot, 'state.json');
}

function loadState(ctx: AccountContext): PhoneBackupState {
  try {
    const raw = JSON.parse(readFileSync(statePath(ctx), 'utf8')) as Partial<PhoneBackupState>;
    return {
      version: 1,
      activeId: typeof raw.activeId === 'string' ? raw.activeId : null,
      records: Array.isArray(raw.records) ? (raw.records as PhoneBackupRecord[]) : [],
    };
  } catch {
    return { version: 1, activeId: null, records: [] };
  }
}

function saveState(ctx: AccountContext, state: PhoneBackupState): void {
  mkdirSync(ctx.cacheRoot, { recursive: true });
  const target = statePath(ctx);
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
  renameSync(tmp, target);
}

function recordDir(ctx: AccountContext, id: string): string {
  return join(ctx.cacheRoot, id);
}

function recordSummary(ctx: AccountContext, record: PhoneBackupRecord): PhoneBackupRecordSummary {
  return {
    id: record.id,
    ownerUin: record.ownerUin,
    ownerUid: record.ownerUid,
    dirPath: record.dirPath,
    dirName: record.dirName,
    addedAt: record.addedAt,
    backupTime: record.backupTime,
    sizeBytes: record.sizeBytes,
    databaseCount: record.databaseCount,
    totalMessages: record.totalMessages,
    conversationCount: record.conversations.length,
    cachePresent: existsSync(recordDir(ctx, record.id)),
  };
}

// ─── 在线会话与 0xcde_2 ──────────────────────────────────────────────────────

async function ensureOnlineSso(ctx: AccountContext): Promise<number> {
  const instances = await resolveOnlineInstances(ctx.boot, ctx.platform);
  const target = instances.find((item) => item.uin === ctx.uin);
  if (!target) {
    throw new Error(`需要当前账号（${ctx.uin}）的 QQ 在线才能添加手机备份。`);
  }
  const nt = ctx.nt;
  const guid = resolveDeviceGuid(nt, ctx.platform);
  if (!guid) throw new Error('读取设备 guid 失败，无法向在线 QQ 请求备份密钥。');
  const stored = ctx.boot.userConfig.listAccountConfigs().find((item) => item.uin === ctx.uin);
  const reused = await registerSsoSessionFromStored(nt, ctx.platform, target.pid, target.uin, {
    material: stored?.session,
    pid: stored?.qqPid ?? null,
    uid: stored?.uid ?? target.uid,
    guid: stored?.guid ?? guid,
  });
  if (reused) return target.pid;
  if (!ctx.boot.attachHook) throw new Error('当前环境不支持附加在线 QQ 读取会话物料。');
  const { registered } = await attachAndRegisterSsoSession(
    nt,
    ctx.platform,
    ctx.boot.attachHook,
    target.pid,
    target.uin,
    { uid: target.uid, guid },
  );
  if (!registered) {
    throw new Error(
      '无法登记在线 QQ 会话物料（缺少账号 uid 或设备 guid），请确认 QQ 已登录后重试。',
    );
  }
  return target.pid;
}

// ─── 解码备份额外 ────────────────────────────────────────────────────────────

const extensionSchema = {
  row: ProtoField(5, () => MsgCache, { optional: true }),
} as const;
const extensionCodec = new ProtoMsg(extensionSchema as never);

function asBytes(value: SqlValue | undefined): Buffer | null {
  if (value instanceof Uint8Array)
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  if (Buffer.isBuffer(value)) return value;
  return null;
}

function toRenderElementsSafe(elements: unknown[]): RenderElement[] {
  try {
    return toRenderElements(elements as never[]);
  } catch {
    return [];
  }
}

function decodeExtension(blob: Uint8Array | null): {
  row: Record<string, unknown> | null;
  elements: unknown[];
} {
  if (!blob || blob.length === 0) return { row: null, elements: [] };
  let decoded: { row?: Record<string, unknown> | null };
  try {
    decoded = extensionCodec.decode(blob as never) as { row?: Record<string, unknown> | null };
  } catch {
    return { row: null, elements: [] };
  }
  const row = decoded.row ?? null;
  const wires = Array.isArray(row?.elements) ? (row.elements as unknown[]) : [];
  const elements: unknown[] = [];
  for (const wire of wires) {
    try {
      elements.push(decodeElement(wire as never));
    } catch {
      elements.push({ kind: 'unknown', raw: wire });
    }
  }
  return { row, elements };
}

function sniffExtension(bytes: Buffer): string {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
    return 'jpg';
  if (
    bytes.length >= 8 &&
    bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  )
    return 'png';
  if (bytes.length >= 6 && bytes.subarray(0, 4).toString('latin1') === 'GIF8') return 'gif';
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString('latin1') === 'RIFF' &&
    bytes.subarray(8, 12).toString('latin1') === 'WEBP'
  )
    return 'webp';
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return 'bmp';
  if (bytes.length >= 6 && bytes.subarray(4, 8).toString('latin1') === 'ftyp') return 'mp4';
  if (bytes.length >= 6 && bytes.subarray(0, 6).toString('latin1') === 'SILK v') return 'silk';
  if (bytes.length >= 4 && bytes.subarray(0, 4).toString('latin1') === '%PDF') return 'pdf';
  if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b) return 'zip';
  return 'bin';
}

// ─── 媒体双路查找：备份附件 → 本地账号缓存/已保存文件 ───────────────────────

const BACKUP_IMAGE_EXT_RE = /\.(?:jpe?g|png|gif|webp|bmp|avif|heic|heif)$/i;
const BACKUP_VIDEO_EXT_RE = /\.(?:mp4|m4v|mov|webm|mkv|avi)$/i;

interface PhoneBackupResourceRow {
  resId: string;
  msgType: number;
  msgSubType: number;
  fileSize: number;
}

type PhoneBackupMediaKind = 'pic' | 'emoji' | 'ptt' | 'video' | 'file';

function mediaKindForRenderedElement(element: RenderElement): PhoneBackupMediaKind | null {
  const type = (element as { type?: string }).type;
  const data = ((element as unknown as { data?: Record<string, unknown> }).data ?? {}) as Record<
    string,
    unknown
  >;
  if (type === 'pic') return Number(data.subType) === 1 ? 'emoji' : 'pic';
  if (type === 'ptt') return 'ptt';
  if (type === 'video' || type === 'bubbleVideo') return 'video';
  if (type === 'file') return 'file';
  return null;
}

function backupResourceTypesForMedia(kind: PhoneBackupMediaKind): number[] {
  switch (kind) {
    case 'pic':
    case 'emoji':
      return [1, 4];
    case 'ptt':
      return [3];
    case 'video':
      return [2, 7];
    case 'file':
      return [5];
  }
}

function hexIdentityField(value: unknown, length: number): string {
  return typeof value === 'string' && value.length === length && /^[a-f0-9]+$/i.test(value)
    ? value.toLowerCase()
    : '';
}

async function existingLocalFile(path: string | null | undefined): Promise<string | null> {
  if (!path) return null;
  const cleaned = path.replace(/^::NTOSFull::/, '');
  if (!cleaned || !isAbsolute(cleaned)) return null;
  try {
    const info = await stat(cleaned);
    return info.isFile() && info.size > 0 ? cleaned : null;
  } catch {
    return null;
  }
}

async function firstExistingLocalFile(
  paths: Array<string | null | undefined>,
): Promise<string | null> {
  for (const path of paths) {
    const found = await existingLocalFile(path);
    if (found) return found;
  }
  return null;
}

async function resolveSavedBackupMedia(
  ctx: AccountContext,
  source: MediaSaveSource,
  meta: FileIdentityMeta,
): Promise<{ path: string } | null> {
  try {
    const { resolveSavedMediaFile } = await import('./message_media_local');
    const saved = await resolveSavedMediaFile(ctx.services, source, meta);
    return saved ? { path: saved.path } : null;
  } catch {
    return null;
  }
}

async function resolveLocalBackupMedia(
  ctx: AccountContext,
  input: {
    kind: PhoneBackupMediaKind;
    sendTime: number;
    fileName: string;
    md5: string;
    token: string;
    msgId: string;
    conv: string;
    fileSize?: number;
  },
): Promise<{ source?: string; thumb?: string }> {
  const services = ctx.services;
  const timeMs = input.sendTime > 0 ? input.sendTime * 1000 : 0;
  const fileName = input.fileName.trim();
  const token = input.token.trim();
  const md5 = hexIdentityField(input.md5, 32);
  const sources: Array<string | null | undefined> = [];
  const thumbs: Array<string | null | undefined> = [];
  try {
    if (input.kind === 'file') {
      if (/^\d+$/.test(input.msgId)) {
        const info = await services.fileAssistant
          .getFileInfoByMsgId(BigInt(input.msgId))
          .catch(() => null);
        if (info && (!fileName || !info.fileName || info.fileName === fileName)) {
          sources.push(info.localPath);
        }
      }
      if (token) {
        sources.push(services.mediaDownload.sentMedia?.find('file', token, md5, fileName));
        sources.push(
          await services.fileResource.resolveSentFile(token, fileName).catch(() => null),
        );
      }
      if (token || md5) {
        const saved = await resolveSavedBackupMedia(
          ctx,
          { kind: 'chat-file', msgId: input.msgId, name: fileName, token, conv: input.conv },
          {
            ...(md5 ? { md5 } : {}),
            ...(input.fileSize && input.fileSize > 0 ? { size: input.fileSize } : {}),
          },
        );
        if (saved) sources.push(saved.path);
      }
      if (fileName) {
        const search = await services.fileSearch.findFile(timeMs, fileName, 'file');
        sources.push(search.source);
      }
    } else {
      const sentKind = input.kind === 'emoji' ? ('pic' as const) : input.kind;
      if (token) {
        const ext = input.kind === 'video' ? '.mp4' : input.kind === 'ptt' ? '.silk' : '';
        sources.push(services.mediaDownload.cachedFile(token, ext));
        sources.push(services.mediaDownload.sentMedia?.find(sentKind, token, md5, fileName));
      }
      if (input.kind === 'emoji' && md5) {
        thumbs.push(services.mediaDownload.cachedChatSticker(md5));
      }
      if (input.kind === 'pic' && md5) {
        try {
          const cfg = ctx.boot.userConfig.getSettings().externalChatpic;
          if (cfg?.enabled && cfg.dir) sources.push(resolveChatpicFile(cfg.dir, md5));
        } catch {
          // 外部 chatpic 设置不可用时跳过。
        }
      }
      if (fileName || md5) {
        const search = await services.fileSearch.findFile(
          timeMs,
          fileName,
          input.kind === 'emoji' ? 'emoji' : input.kind,
          md5 || undefined,
        );
        if (search.source) sources.push(search.source);
        if (search.thumb) thumbs.push(search.thumb);
      }
    }
  } catch {
    // 本地账号缓存读取失败不影响备份内容展示。
  }
  const source = await firstExistingLocalFile(sources);
  const thumb = await firstExistingLocalFile(thumbs);
  return {
    ...(source ? { source } : {}),
    ...(thumb ? { thumb } : {}),
  };
}

async function applyBackupMediaFallback(
  ctx: AccountContext,
  dir: string,
  record: PhoneBackupRecord,
  elements: RenderElement[],
  info: { msgSeq: string; msgRandom: string; sendTime: number; msgId: string; conv: string },
  resourcesByMessage: Map<string, PhoneBackupResourceRow[]>,
): Promise<RenderElement[]> {
  const resourceRows = resourcesByMessage.get(`${info.msgSeq}:${info.msgRandom}`) ?? [];
  if (!elements.some((element) => mediaKindForRenderedElement(element))) return elements;
  const mediaPathByResId = new Map<string, string>();
  for (const row of resourceRows) {
    const relative = record.media?.[row.resId];
    if (!relative) continue;
    const file = await existingLocalFile(join(dir, relative));
    if (file) mediaPathByResId.set(row.resId, file);
  }
  const usedResIds = new Set<string>();
  const result: RenderElement[] = [];
  for (const element of elements) {
    const kind = mediaKindForRenderedElement(element);
    if (!kind) {
      result.push(element);
      continue;
    }
    const data = ((element as unknown as { data?: Record<string, unknown> }).data ?? {}) as Record<
      string,
      unknown
    >;
    try {
      const fileName = optionalString(data.fileName);
      const token = optionalString(data.fileToken);
      const md5 =
        hexIdentityField(data.md5, 32) ||
        hexIdentityField(data.md5Bytes2, 32) ||
        hexIdentityField(data.md5Bytes, 32) ||
        hexIdentityField(data.contentHash, 32);
      const allowedTypes = backupResourceTypesForMedia(kind);
      const candidates = resourceRows
        .filter((row) => !usedResIds.has(row.resId) && allowedTypes.includes(row.msgType))
        .map((row) => ({ ...row, path: mediaPathByResId.get(row.resId) }))
        .filter((row): row is PhoneBackupResourceRow & { path: string } => Boolean(row.path));

      const takeLargest = (rows: typeof candidates) =>
        rows.toSorted((a, b) => b.fileSize - a.fileSize)[0];

      let backupSource: string | undefined;
      let backupThumb: string | undefined;
      if (kind === 'pic' || kind === 'emoji') {
        const image = takeLargest(candidates.filter((row) => BACKUP_IMAGE_EXT_RE.test(row.path)));
        if (image) {
          backupSource = image.path;
          usedResIds.add(image.resId);
        }
      } else if (kind === 'ptt') {
        const voice = takeLargest(candidates);
        if (voice) {
          backupSource = voice.path;
          usedResIds.add(voice.resId);
        }
      } else if (kind === 'video') {
        const source = takeLargest(candidates.filter((row) => BACKUP_VIDEO_EXT_RE.test(row.path)));
        if (source) {
          backupSource = source.path;
          usedResIds.add(source.resId);
        }
        const thumb = takeLargest(
          candidates.filter(
            (row) => row.resId !== source?.resId && BACKUP_IMAGE_EXT_RE.test(row.path),
          ),
        );
        if (thumb) {
          backupThumb = thumb.path;
          usedResIds.add(thumb.resId);
        }
      } else if (kind === 'file') {
        const file = takeLargest(candidates);
        if (file) {
          backupSource = file.path;
          usedResIds.add(file.resId);
        }
      }

      let localSource: string | undefined;
      let localThumb: string | undefined;
      if (!backupSource || (kind === 'video' && !backupThumb)) {
        const local = await resolveLocalBackupMedia(ctx, {
          kind,
          sendTime: info.sendTime,
          fileName,
          md5,
          token,
          msgId: info.msgId,
          conv: info.conv,
          fileSize: optionalNumeric(data.fileSize),
        });
        localSource = local.source;
        localThumb = local.thumb;
      }
      const source = backupSource ?? localSource;
      const thumb = backupThumb ?? localThumb;
      const patch: Record<string, unknown> = {};
      if (kind === 'pic' || kind === 'emoji') {
        const path = source ?? thumb;
        if (path) patch.localPath = path;
      } else if (kind === 'ptt') {
        if (source) {
          patch.localPath = source;
          patch.filePath = source;
        }
      } else if (kind === 'video') {
        if (source) patch.localPath = source;
        if (thumb) patch.thumbLocalPath = thumb;
      } else if (kind === 'file') {
        if (source) {
          patch.localPath = source;
          patch.filePath = source;
          if (BACKUP_IMAGE_EXT_RE.test(source)) patch.fileThumbLocalPath = source;
        } else if (thumb) {
          patch.fileThumbLocalPath = thumb;
        }
      }
      for (const path of [
        patch.localPath,
        patch.filePath,
        patch.thumbLocalPath,
        patch.fileThumbLocalPath,
      ]) {
        if (typeof path !== 'string') continue;
        try {
          ctx.services.fileResource.trustPath(path);
        } catch {
          // 信任路径登记失败不影响读取预览。
        }
      }
      result.push(
        Object.keys(patch).length > 0
          ? ({ ...element, data: { ...data, ...patch } } as RenderElement)
          : element,
      );
    } catch {
      result.push(element);
    }
  }
  return result;
}

async function listTables(nt: NtHelperBinding, dbPath: string): Promise<string[]> {
  const rows = await nt.executeSql(
    dbPath,
    "SELECT name FROM sqlite_master WHERE type='table'",
    null,
  );
  return rows.map((row) => String(row[0] ?? '')).filter(Boolean);
}

// ─── 会话身份补全（复用账号本地资料库）────────────────────────────────────

function optionalNumeric(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'string' && /^\d+$/.test(value)) return Number(value);
  return undefined;
}

function optionalString(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'bigint' || typeof value === 'number') return String(value);
  return '';
}

function inferPhoneBackupConversationIdentity(
  chatUin: string,
  row?: Record<string, unknown> | null,
): { kind: PhoneBackupConversationKind; peerUid: string; peerUin: string } {
  const chatType = optionalNumeric(row?.chatType);
  const peerUid = optionalString(row?.peerUid);
  const isUid = (value: string) => /^u_/i.test(value);
  if (chatType === 2) {
    const code = /^\d+$/.test(peerUid) ? peerUid : chatUin;
    return { kind: 'group', peerUid: code, peerUin: code };
  }
  if (chatType === 1) {
    const peer = peerUid || chatUin;
    return {
      kind: 'direct',
      peerUid: isUid(peer) ? peer : isUid(chatUin) ? chatUin : '',
      peerUin: /^\d+$/.test(chatUin) ? chatUin : /^\d+$/.test(peer) ? peer : '',
    };
  }
  if (isUid(peerUid) || isUid(chatUin)) {
    return {
      kind: 'direct',
      peerUid: isUid(peerUid) ? peerUid : chatUin,
      peerUin: /^\d+$/.test(chatUin) ? chatUin : '',
    };
  }
  const numeric = /^\d+$/.test(peerUid) ? peerUid : chatUin;
  return { kind: 'group', peerUid: numeric, peerUin: numeric };
}

async function resolvePhoneBackupConversationTitle(
  ctx: AccountContext,
  chatUin: string,
  identity: { kind: PhoneBackupConversationKind; peerUid: string; peerUin: string },
  previousTitle?: string,
): Promise<string> {
  try {
    if (identity.kind === 'group' && /^\d+$/.test(chatUin)) {
      const detail = await ctx.services.groupInfo.getGroupDetail(BigInt(chatUin));
      const name = detail?.groupName?.trim();
      if (name) return name;
    } else if (identity.kind === 'direct') {
      let profile = identity.peerUid
        ? await ctx.services.profile.getProfile(identity.peerUid).catch(() => null)
        : null;
      if (!profile && /^\d+$/.test(identity.peerUin)) {
        profile = await ctx.services.profile
          .getProfileByUin(BigInt(identity.peerUin))
          .catch(() => null);
      }
      if (!profile && /^\d+$/.test(chatUin)) {
        profile = await ctx.services.profile.getProfileByUin(BigInt(chatUin)).catch(() => null);
      }
      const remark = optionalString(profile?.remark);
      const nick = optionalString(profile?.nick);
      const qid = optionalString(profile?.qid);
      const name = remark || nick || qid;
      if (name) return name;
    }
  } catch {
    // 本地资料库读取失败时保留备份里的标题口径。
  }
  if (previousTitle && !/^(?:群聊|好友|QQ)\s/.test(previousTitle)) return previousTitle;
  return identity.kind === 'group' ? `群聊 ${chatUin}` : `好友 ${chatUin}`;
}

async function readPhoneBackupSampleRow(
  ctx: AccountContext,
  metaDbPath: string,
  chatUin: string,
): Promise<Record<string, unknown> | null> {
  const safe = chatUin.replaceAll('"', '""');
  let rows: SqlValue[][] = [];
  try {
    rows = await ctx.nt.executeSql(
      metaDbPath,
      `SELECT extensionData FROM "msg_1_${safe}" ORDER BY _id DESC LIMIT 16`,
      null,
    );
  } catch {
    return null;
  }
  for (const row of rows) {
    const blob = asBytes(row[0]);
    if (!blob || blob.length === 0) continue;
    const { row: decoded } = decodeExtension(blob);
    if (decoded) return decoded;
  }
  return null;
}

/** 旧版 record.json 没有 kind / peer 字段：读取时从解密库补全，不要求重新导入。 */
async function resolveRecordConversations(
  ctx: AccountContext,
  record: PhoneBackupRecord,
): Promise<PhoneBackupConversationSummary[]> {
  const metaDbPath = join(recordDir(ctx, record.id), 'decrypted', record.metaDbFile);
  const hasMeta = existsSync(metaDbPath);
  return Promise.all(
    record.conversations.map(async (conversation) => {
      const partial = conversation as Partial<PhoneBackupConversationSummary>;
      let identity: { kind: PhoneBackupConversationKind; peerUid: string; peerUin: string };
      if (partial.kind === 'group' || partial.kind === 'direct') {
        identity = {
          kind: partial.kind,
          peerUid: partial.peerUid || conversation.chatUin,
          peerUin: partial.peerUin || conversation.chatUin,
        };
      } else {
        const sample = hasMeta
          ? await readPhoneBackupSampleRow(ctx, metaDbPath, conversation.chatUin)
          : null;
        identity = inferPhoneBackupConversationIdentity(conversation.chatUin, sample);
      }
      const title = await resolvePhoneBackupConversationTitle(
        ctx,
        conversation.chatUin,
        identity,
        conversation.title,
      );
      return { ...conversation, ...identity, title };
    }),
  );
}

// ─── 导入 ────────────────────────────────────────────────────────────────────

export async function addPhoneBackup(
  dirPath: string,
  operationId: string,
): Promise<PhoneBackupRecordSummary> {
  const totalHint = 1;
  let stagingDir: string | null = null;
  let finalDir: string | null = null;
  const ctx = getAccountContext();
  const emit = (
    phase: PhoneBackupProgress['phase'],
    percent: number,
    message: string,
    patch: Partial<PhoneBackupProgress> = {},
  ): void => {
    emitProgress({
      operationId,
      phase,
      percent: Math.max(0, Math.min(100, Math.round(percent))),
      index: patch.index ?? 0,
      total: patch.total ?? totalHint,
      dbName: patch.dbName,
      message,
    });
  };
  try {
    emit('prepare', 2, '检查备份文件夹与在线 QQ');
    const info = await candidateFromPath(dirPath);
    const total = info.databases.length;
    const pid = await ensureOnlineSso(ctx);
    const nt = ctx.nt;
    if (typeof nt.decryptMsgBackupDatabase !== 'function') {
      throw new Error('当前 nt_helper 构建过旧，不支持手机备份解密；请更新 native 模块后重试。');
    }
    const id = randomUUID();
    mkdirSync(ctx.cacheRoot, { recursive: true });
    stagingDir = join(ctx.cacheRoot, `.staging-${id}`);
    const decryptedDir = join(stagingDir, 'decrypted');
    const mediaDir = join(stagingDir, 'media');
    await mkdir(decryptedDir, { recursive: true });
    await mkdir(mediaDir, { recursive: true });

    const dbFiles: PhoneBackupRecord['dbFiles'] = [];
    let messageDbFile: string | null = null;
    let lastPercent = 5;
    for (let index = 0; index < info.databases.length; index += 1) {
      const db = info.databases[index]!;
      const base = 5 + (90 * index) / total;
      const span = 90 / total;
      const dbLabel = `${db.name}`;
      emit('key', base + span * 0.12, `获取密钥 ${index + 1}/${total}：${dbLabel}`, {
        index,
        total,
        dbName: db.name,
      });
      let key: string;
      try {
        key =
          db.format === 'legacyTd'
            ? await requestDecryptKeyForLegacySeal(nt, pid, Buffer.from(db.legacySeal, 'hex'))
            : await requestDecryptKeyForSalt(nt, pid, db.keyMeta);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(`数据库 ${db.name} 取密钥失败：${detail}`);
      }
      emit('decrypt', base + span * 0.35, `解密数据库 ${index + 1}/${total}：${dbLabel}`, {
        index,
        total,
        dbName: db.name,
      });
      const decryptedName = `${db.name}.sqlite`;
      const outPath = join(decryptedDir, decryptedName);
      let report: Awaited<ReturnType<NonNullable<NtHelperBinding['decryptMsgBackupDatabase']>>>;
      try {
        report = await nt.decryptMsgBackupDatabase(db.path, outPath, key);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(`数据库 ${db.name} 解密失败：${detail}`);
      }
      emit('verify', base + span * 0.8, `校验数据库 ${index + 1}/${total}：${dbLabel}`, {
        index,
        total,
        dbName: db.name,
      });
      if (report.quickCheck.toLowerCase() !== 'ok') {
        throw new Error(`数据库 ${db.name} 解密后自检失败：${report.quickCheck}`);
      }
      let tables: string[] = [];
      try {
        tables = await listTables(nt, outPath);
      } catch {
        tables = [];
      }
      if (tables.some((name) => /^msg_1_\d+$/.test(name))) messageDbFile = decryptedName;
      dbFiles.push({
        name: db.name,
        decryptedName,
        pageCount: report.pageCount,
        plaintextBytes: report.plaintextBytes,
        hasResfile: tables.includes('resfile'),
      });
      lastPercent = base + span;
      emit('verify', lastPercent, `已完成 ${index + 1}/${total}：${dbLabel}`, {
        index: index + 1,
        total,
        dbName: db.name,
      });
    }

    emit('index', 94, '读取会话与附件索引', { index: total, total });
    const metaEntry =
      (messageDbFile ? dbFiles.find((file) => file.decryptedName === messageDbFile) : undefined) ??
      dbFiles.find((file) => file.hasResfile === false) ??
      dbFiles[0];
    if (!metaEntry) throw new Error('备份里没有可用的数据库');
    const metaDbPath = join(decryptedDir, metaEntry.decryptedName);

    // 附件：先收齐所有 resfile blob，再经 filecontext.resId → dbfileResid 建立映射。
    const blobByResid = new Map<string, Buffer>();
    for (const file of dbFiles) {
      if (!file.hasResfile) continue;
      const rows = await nt.executeSql(
        join(decryptedDir, file.decryptedName),
        'SELECT CAST(resId AS TEXT), filedata FROM resfile',
        null,
      );
      for (const row of rows) {
        const resid = String(row[0] ?? '');
        const data = asBytes(row[1]);
        if (resid && data && data.length > 0) blobByResid.set(resid, data);
      }
    }
    const fileContextRows = await nt
      .executeSql(
        metaDbPath,
        'SELECT CAST(resId AS TEXT), CAST(dbfileResid AS TEXT) FROM filecontext',
        null,
      )
      .catch(() => []);
    const media: Record<string, string> = {};
    const blobPaths = new Map<string, string>();
    let totalMediaBytes = 0;
    for (const row of fileContextRows) {
      const resId = String(row[0] ?? '');
      const dbfileResid = String(row[1] ?? '');
      if (!resId || !dbfileResid) continue;
      let relative = blobPaths.get(dbfileResid);
      if (!relative) {
        const data = blobByResid.get(dbfileResid);
        if (!data) continue;
        const ext = sniffExtension(data);
        const fileName = `${dbfileResid}.${ext}`;
        await writeFile(join(mediaDir, fileName), data);
        relative = `media/${fileName}`;
        blobPaths.set(dbfileResid, relative);
        totalMediaBytes += data.length;
      }
      media[resId] = relative;
    }

    const metaTables = await listTables(nt, metaDbPath);
    const msgTables = metaTables
      .filter((name) => /^msg_1_\d+$/.test(name))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    if (msgTables.length === 0) {
      throw new Error(
        '解密后的消息库中没有找到 msg_1_<uin> 会话表，可能不是有效的 msgbackup 正式库',
      );
    }
    const conversations: PhoneBackupConversationSummary[] = [];
    let totalMessages = 0;
    for (const msgTable of msgTables) {
      const chatUin = msgTable.slice('msg_1_'.length);
      const quoted = `"${msgTable.replaceAll('"', '""')}"`;
      const agg = await nt.executeSql(
        metaDbPath,
        `SELECT COUNT(*), COALESCE(MIN(msgTime), 0), COALESCE(MAX(msgTime), 0) FROM ${quoted}`,
        null,
      );
      const count = Number(agg[0]?.[0] ?? 0);
      const firstTime = Number(agg[0]?.[1] ?? 0);
      const lastTime = Number(agg[0]?.[2] ?? 0);
      totalMessages += count;
      const latestRows = await nt.executeSql(
        metaDbPath,
        `SELECT msgTime, msgSeq, msgRandom, extensionData FROM ${quoted} ORDER BY msgTime DESC, msgSeq DESC, _id DESC LIMIT 1`,
        null,
      );
      const latest = latestRows[0];
      const blob = asBytes(latest?.[3]);
      const { row, elements } = decodeExtension(blob);
      const rendered = toRenderElementsSafe(elements);
      let preview = '';
      try {
        preview = plainContentText(rendered as never[])
          .replace(/\s+/g, ' ')
          .trim();
      } catch {
        preview = '';
      }
      if (!preview) preview = count > 0 ? '[消息]' : '';
      const senderName =
        typeof row?.sendNick === 'string' && row.sendNick.trim() ? row.sendNick.trim() : '';
      const identity = inferPhoneBackupConversationIdentity(chatUin, row);
      const title = await resolvePhoneBackupConversationTitle(ctx, chatUin, identity);
      conversations.push({
        chatUin,
        ...identity,
        title,
        messageCount: count,
        firstTime,
        lastTime,
        lastPreview: preview.slice(0, 240),
        lastSenderName: senderName,
      });
    }
    conversations.sort((a, b) => b.lastTime - a.lastTime);

    const record: PhoneBackupRecord = {
      id,
      ownerUin: ctx.uin,
      ownerUid: ctx.uid,
      dirPath: info.dirPath,
      dirName: info.dirName,
      addedAt: Date.now(),
      backupTime: Math.round(info.mtimeMs),
      sizeBytes: info.sizeBytes,
      databaseCount: info.databaseCount,
      totalMessages,
      totalMediaBytes,
      metaDbFile: metaEntry.decryptedName,
      dbFiles,
      conversations,
      media,
    };
    finalDir = recordDir(ctx, id);
    emit('index', 98, '保存到 WeQ 添加历史', { index: total, total });
    await writeFile(
      join(stagingDir, 'record.json'),
      JSON.stringify({ ...record, media: undefined }),
      { mode: 0o600 },
    );
    // 释放索引阶段缓存的只读连接；随后目录改名，避免 native 连接池仍指向旧路径。
    for (const file of dbFiles) {
      try {
        nt.closeDb(join(decryptedDir, file.decryptedName));
      } catch {
        // 关闭失败不阻塞发布；连接会在空闲后回收。
      }
    }
    await rename(stagingDir, finalDir);
    stagingDir = null;
    const state = loadState(ctx);
    state.records = [record, ...state.records.filter((item) => item.id !== id)];
    saveState(ctx, state);
    emit('done', 100, `添加完成：${conversations.length} 个会话，${totalMessages} 条消息`, {
      index: total,
      total,
    });
    return recordSummary(ctx, record);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    emit('error', 100, message);
    if (stagingDir) await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    if (finalDir) await rm(finalDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

// ─── 历史 / 打开 / 删除 / 消息 ───────────────────────────────────────────────

export async function phoneBackupOverview(): Promise<PhoneBackupOverview> {
  const ctx = getAccountContext();
  const state = loadState(ctx);
  const records = state.records.map((record) => recordSummary(ctx, record));
  let activeId = state.activeId;
  let active: PhoneBackupOverview['active'] = null;
  const activeRecord = activeId
    ? state.records.find((record) => record.id === activeId)
    : undefined;
  if (activeRecord && existsSync(recordDir(ctx, activeRecord.id))) {
    const summary = recordSummary(ctx, activeRecord);
    active = {
      record: summary,
      conversations: await resolveRecordConversations(ctx, activeRecord),
    };
  } else if (activeId) {
    activeId = null;
  }
  const { rootPaths, candidates } = await listCurrentAccountBackups(ctx.platform, ctx.uin);
  const recordConfig = ctx.services.accountConfig.getRecord();
  return {
    account: {
      uin: ctx.uin,
      uid: ctx.uid,
      qqOnline: Boolean(recordConfig?.qqOnline && recordConfig.qqPid),
    },
    records,
    activeId,
    active,
    current: { rootPaths, candidates },
  };
}

export async function setActivePhoneBackup(id: string): Promise<PhoneBackupRecordSummary> {
  const ctx = getAccountContext();
  const state = loadState(ctx);
  const record = state.records.find((item) => item.id === id);
  if (!record) throw new Error('这条手机备份记录不存在。');
  if (!existsSync(recordDir(ctx, record.id))) {
    throw new Error('这条手机备份的解密缓存已不存在，请重新添加。');
  }
  state.activeId = id;
  saveState(ctx, state);
  return recordSummary(ctx, record);
}

export async function removePhoneBackup(id: string): Promise<void> {
  const ctx = getAccountContext();
  const state = loadState(ctx);
  const record = state.records.find((item) => item.id === id);
  if (!record) return;
  const dir = recordDir(ctx, record.id);
  for (const file of record.dbFiles) {
    try {
      ctx.nt.closeDb(join(dir, 'decrypted', file.decryptedName));
    } catch {
      // 没有缓存连接时忽略。
    }
  }
  if (existsSync(dir)) await rm(dir, { recursive: true, force: true });
  state.records = state.records.filter((item) => item.id !== id);
  if (state.activeId === id) state.activeId = null;
  saveState(ctx, state);
}

export async function readPhoneBackupMessages(
  backupId: string,
  chatUin: string,
): Promise<PhoneBackupMessagesResult> {
  const ctx = getAccountContext();
  const state = loadState(ctx);
  const record = state.records.find((item) => item.id === backupId);
  if (!record) throw new Error('这条手机备份记录不存在。');
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(chatUin)) throw new Error('会话标识无效。');
  const conversations = await resolveRecordConversations(ctx, record);
  const conversation = conversations.find((item) => item.chatUin === chatUin);
  if (!conversation) throw new Error('备份中没有这个会话。');
  const dir = recordDir(ctx, record.id);
  const metaDbPath = join(dir, 'decrypted', record.metaDbFile);
  if (!existsSync(metaDbPath)) throw new Error('这条手机备份的解密缓存已不存在，请重新添加。');
  const nt = ctx.nt;
  const safeChat = chatUin.replaceAll('"', '""');
  const quotedMsg = `"msg_1_${safeChat}"`;
  const quotedRes = `"res_1_${safeChat}"`;
  const resRows = await nt
    .executeSql(
      metaDbPath,
      `SELECT CAST(msgSeq AS TEXT), CAST(msgRandom AS TEXT), CAST(resinfoId AS TEXT), msgType, msgSubType, fileSize FROM ${quotedRes} ORDER BY rowid ASC`,
      null,
    )
    .catch(() => []);
  const resourcesByMessage = new Map<string, PhoneBackupResourceRow[]>();
  for (const row of resRows) {
    const key = `${String(row[0] ?? '')}:${String(row[1] ?? '')}`;
    const resId = String(row[2] ?? '');
    if (!resId) continue;
    const resource: PhoneBackupResourceRow = {
      resId,
      msgType: Number(row[3] ?? 0),
      msgSubType: Number(row[4] ?? 0),
      fileSize: Number(row[5] ?? 0),
    };
    const list = resourcesByMessage.get(key);
    if (list) list.push(resource);
    else resourcesByMessage.set(key, [resource]);
  }
  const rows = await nt.executeSql(
    metaDbPath,
    `SELECT _id, CAST(msgTime AS TEXT), CAST(msgSeq AS TEXT), CAST(msgRandom AS TEXT), extensionData FROM ${quotedMsg} ORDER BY msgTime ASC, msgSeq ASC, _id ASC`,
    null,
  );
  const messages: PhoneBackupMessageWire[] = [];
  for (const row of rows) {
    const sqlTime = String(row[1] ?? '0');
    const sqlSeq = String(row[2] ?? '0');
    const sqlRandom = String(row[3] ?? '0');
    const blob = asBytes(row[4]);
    const { row: decoded, elements } = decodeExtension(blob);
    const msgId =
      decoded?.msgId !== undefined && decoded?.msgId !== null
        ? String(decoded.msgId)
        : String(row[0] ?? '');
    const renderedBase = toRenderElementsSafe(elements);
    const rendered = await applyBackupMediaFallback(
      ctx,
      dir,
      record,
      renderedBase,
      {
        msgSeq: sqlSeq,
        msgRandom: sqlRandom,
        sendTime: Number(decoded?.sendTime ?? sqlTime) || Number(sqlTime) || 0,
        msgId,
        conv: chatUin,
      },
      resourcesByMessage,
    );
    let body = '';
    try {
      body = plainContentText(rendered as never[]);
    } catch {
      body = '';
    }
    if (!body) body = '[消息]';
    const senderUid = typeof decoded?.senderUid === 'string' ? decoded.senderUid : '';
    const senderUin =
      decoded?.senderUin !== undefined && decoded?.senderUin !== null
        ? String(decoded.senderUin)
        : '';
    const senderName =
      typeof decoded?.sendNick === 'string' && decoded.sendNick.trim()
        ? decoded.sendNick.trim()
        : '';
    messages.push({
      msgId,
      msgSeq: decoded?.msgSeq !== undefined ? String(decoded.msgSeq) : sqlSeq,
      msgRandom: decoded?.msgRandom !== undefined ? String(decoded.msgRandom) : sqlRandom,
      sendTime: decoded?.sendTime !== undefined ? String(decoded.sendTime) : sqlTime,
      senderUid,
      senderUin,
      senderName,
      body,
      elements: rendered,
    });
  }
  return {
    record: recordSummary(ctx, record),
    conversation,
    ownerUin: record.ownerUin,
    ownerUid: record.ownerUid,
    messages,
  };
}

/**
 * 备份消息元素走和其他消息路由相同的 IPC 清洗：把 protobuf 实例、bigint 与
 * 字节数组（含 Node Buffer）转成普通 JSON 形状，避免 superjson 反序列化失败。
 */
export function phoneBackupMessagesToWire(
  result: PhoneBackupMessagesResult,
): PhoneBackupMessagesResult {
  return {
    ...result,
    messages: result.messages.map((message) => ({
      ...message,
      elements: messageElementsToWire(message.elements) as unknown as RenderElement[],
    })),
  };
}
