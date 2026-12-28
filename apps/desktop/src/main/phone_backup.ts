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
import { classifyChatType } from '@weq/codec';
import { plainContentText } from '@weq/service/message-plain-text';
import {
  attachAndRegisterSsoSession,
  registerSsoSessionFromStored,
  requestDecryptKeyForLegacySeal,
  requestDecryptKeyForSalt,
  resolveChatpicFile,
  resolveDeviceGuid,
  type ExportFormat,
  type ExportSavePolicy,
  type PhoneBackupExportTaskMeta,
  type RenderElement,
} from '@weq/service';
import type { NtHelperBinding, SqlValue } from '@weq/native';
import type { Platform } from '@weq/platform';
import { resolveOnlineInstances } from './capture_session';
import { getAppContext, requireBootstrap, requirePlatform } from './context/app_context';
import type { FileIdentityMeta } from './message_media_local';
import type { MediaSaveSource } from '../shared/media_save';
import { messageElementsToWire } from './ipc/serde';
import {
  BACKUP_IMAGE_EXT_RE,
  asBytes,
  decodeExtension,
  hexIdentityField,
  mediaKindForRenderedElement,
  optionalNumeric,
  optionalString,
  selectBackupMediaForKind,
  toRenderElementsSafe,
  type PhoneBackupMediaKind,
  type PhoneBackupResourceRow,
} from './phone_backup_decode';

const HASH_DIR_RE = /^[0-9A-F]{32}$/;
const MSG_TABLE_RE = /^msg_(\d+)_(\d+)$/;
const HEADER_LEN = 1024;
const WRAPPER_MAGIC = Buffer.from('SQLite header 3\0', 'latin1');
const LEGACY_SEAL_LEN = 61;
const LEGACY_TD_KIND_BUFFER = 0x09;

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
  /** 群聊 / 私聊（含临时会话），从消息的 chatType 推导，旧记录在读取时补全。 */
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
  /** 解密消息库里的会话表名（群聊 `msg_1_<群号>`、私聊/临时会话 `msg_3_<对方QQ>`）。 */
  msgTable?: string;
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
  /** 已验证过的备份库密钥缓存；键按来源前缀隔离，值为小写十六进制密钥。 */
  keys: Record<string, string>;
}

export type PhoneBackupKeySource = 'cde' | '12c';

/**
 * 生成备份库密钥缓存键，显式区分密钥来源：
 * - 新版 NT 包装头 key_meta 经 `0xcde_2` 获取 → `cde:<key_meta 小写>`
 * - 旧版 PCQQ TD 包装头 legacySeal 经 `sso_cryptsvr.0x12c` 获取 → `12c:<seal hex 小写>`
 */
export function phoneBackupKeyCacheKey(format: PhoneBackupDbFormat, headerId: string): string {
  const source: PhoneBackupKeySource = format === 'nt' ? 'cde' : '12c';
  return `${source}:${headerId.trim().toLowerCase()}`;
}

export function phoneBackupDbKeyCacheKey(
  db: Pick<PhoneBackupDbInfo, 'format' | 'keyMeta' | 'legacySeal'>,
): string {
  return db.format === 'legacyTd'
    ? phoneBackupKeyCacheKey('legacyTd', db.legacySeal)
    : phoneBackupKeyCacheKey('nt', db.keyMeta);
}

export function normalizePhoneBackupKey(key: string): string {
  return key.trim().toLowerCase();
}

function normalizeCachedKeyName(key: string): string {
  const match = /^(cde|12c):(.*)$/i.exec(key.trim());
  return match ? `${match[1]!.toLowerCase()}:${match[2]!.toLowerCase()}` : key;
}

function sanitizeKeyCache(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const keys: Record<string, string> = {};
  for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!name || typeof value !== 'string') continue;
    const normalized = normalizePhoneBackupKey(value);
    if (!normalized) continue;
    keys[normalizeCachedKeyName(name)] = normalized;
  }
  return keys;
}

function getCachedPhoneBackupKey(
  keys: Readonly<Record<string, string>>,
  db: Pick<PhoneBackupDbInfo, 'format' | 'keyMeta' | 'legacySeal'>,
): { cacheKey: string; key: string } | null {
  const cacheKey = phoneBackupDbKeyCacheKey(db);
  if (!Object.hasOwn(keys, cacheKey)) return null;
  const key = normalizePhoneBackupKey(keys[cacheKey] ?? '');
  return key ? { cacheKey, key } : null;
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

function unmaskLegacyTd(raw: Buffer): Buffer {
  const len = raw.length;
  const mask = 0xff ^ (len & 0xff) ^ ((len >> 8) & 0xff);
  const decoded = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i += 1) decoded[i] = raw[i]! ^ mask;
  return decoded;
}

function summarizeLegacyTdFieldName(name: string, nameLen: number): string {
  return name && /^[\x20-\x7e]+$/.test(name) ? name : `<len=${nameLen}>`;
}

/**
 * 解析旧版 PCQQ `TD\x01\x01`（`CTxData` 键值字典）扩展头并提取 `bufSvrSealEnc`。
 *
 * 字典布局：`TD\x01\x01` + `count: u16LE`，随后 `count` 项统一为
 * `[kind: u8][nameLen: u16LE][rawName][valLen: u32LE][rawVal]`。
 * 键名（UTF-16LE）与变长值均按 `0xff ^ (len & 0xff) ^ ((len >> 8) & 0xff)` 单字节异或混淆。
 * 不同 PCQQ 版本或备份路径写入的字段数量与顺序不同（如首字段可能是 `bSysLocalHash`
 * 而非 `bValidInit`），因此必须按字典条目遍历查找，不能写死偏移。
 */
function parseHeaderLegacyTd(pb: Buffer): ParsedBackupHeader {
  if (pb.length < 6 || pb[0] !== 0x54 || pb[1] !== 0x44) {
    throw new Error('TD 备份头过短或缺少 TD 魔数');
  }
  if (pb[2] !== 0x01 || pb[3] !== 0x01) {
    const v1 = pb[2]!.toString(16).padStart(2, '0');
    const v2 = pb[3]!.toString(16).padStart(2, '0');
    throw new Error(`TD 备份头版本不受支持：0x${v1} 0x${v2}（预期 0x01 0x01）`);
  }
  const fieldCount = pb.readUInt16LE(4);
  if (fieldCount === 0) throw new Error('TD 备份头没有任何字段');

  let cursor = 6;
  const seenFields: string[] = [];
  let rawSeal: Buffer | null = null;
  let sealKind: number | null = null;

  for (let index = 0; index < fieldCount; index += 1) {
    if (cursor + 3 > pb.length) {
      throw new Error(`TD 备份头第 ${index + 1} 个字段头截断`);
    }
    const kind = pb[cursor]!;
    const nameLen = pb.readUInt16LE(cursor + 1);
    cursor += 3;
    if (nameLen === 0 || nameLen % 2 !== 0 || cursor + nameLen + 4 > pb.length) {
      throw new Error(`TD 备份头第 ${index + 1} 个字段名长度异常（${nameLen}）`);
    }
    const name = unmaskLegacyTd(pb.subarray(cursor, cursor + nameLen)).toString('utf16le');
    cursor += nameLen;
    const valueLen = pb.readUInt32LE(cursor);
    cursor += 4;
    if (cursor + valueLen > pb.length) {
      const label = summarizeLegacyTdFieldName(name, nameLen);
      throw new Error(`TD 备份头字段 ${label} 值截断`);
    }
    const rawValue = pb.subarray(cursor, cursor + valueLen);
    cursor += valueLen;
    if (seenFields.length < 8) {
      seenFields.push(summarizeLegacyTdFieldName(name, nameLen));
    }
    if (name === 'bufSvrSealEnc') {
      rawSeal = rawValue;
      sealKind = kind;
    }
  }

  if (!rawSeal) {
    const suffix = fieldCount > seenFields.length ? ` 等 ${fieldCount} 项` : '';
    const summary = seenFields.length > 0 ? `${seenFields.join(', ')}${suffix}` : '无';
    throw new Error(`TD 备份头缺少 bufSvrSealEnc 字段（已有字段：${summary}）`);
  }
  if (sealKind !== LEGACY_TD_KIND_BUFFER) {
    const hexKind = sealKind!.toString(16).padStart(2, '0');
    throw new Error(`TD 备份头 bufSvrSealEnc 字段类型异常：0x${hexKind}（预期 0x09）`);
  }
  if (rawSeal.length !== LEGACY_SEAL_LEN) {
    throw new Error(
      `TD 备份头 bufSvrSealEnc 长度异常：${rawSeal.length}（预期 ${LEGACY_SEAL_LEN}）`,
    );
  }
  const legacySeal = unmaskLegacyTd(rawSeal);
  if (legacySeal[0] !== 0x03) {
    const firstByte = legacySeal[0]!.toString(16).padStart(2, '0');
    throw new Error(`TD 备份头 bufSvrSealEnc 内容异常（首字节 0x${firstByte}，预期 0x03）`);
  }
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
      keys: sanitizeKeyCache(raw.keys),
    };
  } catch {
    return { version: 1, activeId: null, records: [], keys: {} };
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
      const candidates = resourceRows.flatMap((row) => {
        const path = mediaPathByResId.get(row.resId);
        return path ? [{ ...row, path }] : [];
      });
      const selected = selectBackupMediaForKind(kind, candidates, usedResIds);
      const backupSource = selected.source?.path;
      const backupThumb = selected.thumb?.path;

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
          patch.localPathTrusted = true;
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

/** 备份库消息表前缀：1 = 群聊，3 = 私聊 / 临时会话。 */
const MSG_TABLE_PREFIX_KIND: Readonly<Record<string, PhoneBackupConversationKind>> = {
  '1': 'group',
  '3': 'direct',
};

export function parsePhoneBackupMessageTable(name: string): {
  chatUin: string;
  tableKind: PhoneBackupConversationKind;
} | null {
  const match = MSG_TABLE_RE.exec(name);
  if (!match) return null;
  const tableKind = MSG_TABLE_PREFIX_KIND[match[1]!];
  if (!tableKind) return null;
  return { chatUin: match[2]!, tableKind };
}

function isMessageTable(name: string): boolean {
  return parsePhoneBackupMessageTable(name) !== null;
}

function resTableForMessageTable(msgTable: string): string {
  return msgTable.startsWith('msg_') ? `res_${msgTable.slice('msg_'.length)}` : msgTable;
}

function sameBackupFolder(
  a: { dirPath: string; dirName: string },
  b: { dirPath: string; dirName: string },
): boolean {
  return a.dirPath === b.dirPath || a.dirName.toUpperCase() === b.dirName.toUpperCase();
}

export function inferPhoneBackupConversationIdentity(
  chatUin: string,
  row?: Record<string, unknown> | null,
  tableKind?: PhoneBackupConversationKind,
): { kind: PhoneBackupConversationKind; peerUid: string; peerUin: string } {
  const peerUidValue = optionalString(row?.peerUid);
  const chatType = optionalNumeric(row?.chatType);
  const classified = chatType !== undefined ? classifyChatType(chatType) : null;
  const isUid = (value: string) => /^u_/i.test(value);
  const kind: PhoneBackupConversationKind =
    classified === 'group'
      ? 'group'
      : classified === 'direct'
        ? 'direct'
        : (tableKind ?? (isUid(peerUidValue) || isUid(chatUin) ? 'direct' : 'group'));
  if (kind === 'group') {
    const code = /^\d+$/.test(peerUidValue) ? peerUidValue : chatUin;
    return { kind, peerUid: code, peerUin: code };
  }
  return {
    kind,
    peerUid: isUid(peerUidValue) ? peerUidValue : isUid(chatUin) ? chatUin : '',
    peerUin: /^\d+$/.test(chatUin) ? chatUin : /^\d+$/.test(peerUidValue) ? peerUidValue : '',
  };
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
      const name = detail?.remark?.trim() || detail?.groupName?.trim();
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
  msgTable: string,
): Promise<Record<string, unknown> | null> {
  const safe = msgTable.replaceAll('"', '""');
  let rows: SqlValue[][] = [];
  try {
    rows = await ctx.nt.executeSql(
      metaDbPath,
      `SELECT extensionData FROM "${safe}" ORDER BY _id DESC LIMIT 16`,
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

/** 扫描解密库里的全部会话表（群聊 msg_1_* 与私聊/临时会话 msg_3_*）。 */
async function scanPhoneBackupConversations(
  ctx: AccountContext,
  metaDbPath: string,
  messageTables: string[],
): Promise<PhoneBackupConversationSummary[]> {
  const conversations: PhoneBackupConversationSummary[] = [];
  for (const msgTable of messageTables) {
    const table = parsePhoneBackupMessageTable(msgTable);
    if (!table) continue;
    const { chatUin, tableKind } = table;
    const quoted = `"${msgTable.replaceAll('"', '""')}"`;
    const agg = await ctx.nt.executeSql(
      metaDbPath,
      `SELECT COUNT(*), COALESCE(MIN(msgTime), 0), COALESCE(MAX(msgTime), 0) FROM ${quoted}`,
      null,
    );
    const count = Number(agg[0]?.[0] ?? 0);
    const firstTime = Number(agg[0]?.[1] ?? 0);
    const lastTime = Number(agg[0]?.[2] ?? 0);
    const latestRows = await ctx.nt.executeSql(
      metaDbPath,
      `SELECT msgTime, msgSeq, msgRandom, extensionData FROM ${quoted} ORDER BY msgTime DESC, msgSeq DESC, _id DESC LIMIT 16`,
      null,
    );
    const latestDecoded = decodeExtension(asBytes(latestRows[0]?.[3]));
    let sampleRow = latestDecoded.row;
    if (!sampleRow) {
      for (const row of latestRows.slice(1)) {
        const decoded = decodeExtension(asBytes(row[3])).row;
        if (decoded) {
          sampleRow = decoded;
          break;
        }
      }
    }
    const rendered = toRenderElementsSafe(latestDecoded.elements);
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
      typeof latestDecoded.row?.sendNick === 'string' && latestDecoded.row.sendNick.trim()
        ? latestDecoded.row.sendNick.trim()
        : '';
    const identity = inferPhoneBackupConversationIdentity(chatUin, sampleRow, tableKind);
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
      msgTable,
    });
  }
  conversations.sort((a, b) => b.lastTime - a.lastTime);
  return conversations;
}

/**
 * 读取记录对应的会话列表。旧版 record.json 没有 msgTable 且漏掉了 msg_3_* 私聊/临时会话表：
 * 发现与解密库里的消息表不一致时自动重新扫描补全，不要求用户重新添加。
 */
async function resolveRecordConversations(
  ctx: AccountContext,
  record: PhoneBackupRecord,
): Promise<{ conversations: PhoneBackupConversationSummary[]; repaired: boolean }> {
  const metaDbPath = join(recordDir(ctx, record.id), 'decrypted', record.metaDbFile);
  if (!existsSync(metaDbPath)) {
    return { conversations: record.conversations, repaired: false };
  }
  let msgTables: string[] = [];
  try {
    const tables = await listTables(ctx.nt, metaDbPath);
    msgTables = tables
      .filter(isMessageTable)
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  } catch {
    msgTables = [];
  }
  const tableSet = new Set(msgTables);
  const stored = record.conversations;
  const storedTableNames = new Set(
    stored.map((item) => item.msgTable).filter((name): name is string => Boolean(name)),
  );
  const storedComplete =
    msgTables.length > 0 &&
    stored.length === msgTables.length &&
    storedTableNames.size === msgTables.length &&
    stored.every((item) => Boolean(item.msgTable && tableSet.has(item.msgTable)));
  if (storedComplete) {
    const conversations = await Promise.all(
      stored.map(async (conversation) => {
        const identity = {
          kind: conversation.kind,
          peerUid: conversation.peerUid,
          peerUin: conversation.peerUin,
        };
        const title = await resolvePhoneBackupConversationTitle(
          ctx,
          conversation.chatUin,
          identity,
          conversation.title,
        );
        return { ...conversation, ...identity, title };
      }),
    );
    return { conversations, repaired: false };
  }
  if (msgTables.length > 0) {
    return {
      conversations: await scanPhoneBackupConversations(ctx, metaDbPath, msgTables),
      repaired: true,
    };
  }
  // 解密库读取失败或无消息表时保留旧记录字段，尽量从单张表补全身份。
  const conversations = await Promise.all(
    stored.map(async (conversation) => {
      const partial = conversation as Partial<PhoneBackupConversationSummary>;
      const msgTable =
        partial.msgTable ??
        `${partial.kind === 'direct' ? 'msg_3' : 'msg_1'}_${conversation.chatUin}`;
      let identity: { kind: PhoneBackupConversationKind; peerUid: string; peerUin: string };
      if (partial.kind === 'group' || partial.kind === 'direct') {
        identity = {
          kind: partial.kind,
          peerUid: partial.peerUid || conversation.chatUin,
          peerUin: partial.peerUin || conversation.chatUin,
        };
      } else {
        const sample = await readPhoneBackupSampleRow(ctx, metaDbPath, msgTable);
        const tableKind = parsePhoneBackupMessageTable(msgTable)?.tableKind;
        identity = inferPhoneBackupConversationIdentity(conversation.chatUin, sample, tableKind);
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
  return { conversations, repaired: false };
}

// ─── 导入 ────────────────────────────────────────────────────────────────────

export async function addPhoneBackup(
  dirPath: string,
  operationId: string,
): Promise<PhoneBackupRecordSummary> {
  const totalHint = 1;
  let stagingDir: string | null = null;
  let finalDir: string | null = null;
  let previousDir: string | null = null;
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
    emit('prepare', 2, '检查备份文件夹与数据库密钥缓存');
    const info = await candidateFromPath(dirPath);
    const total = info.databases.length;
    const nt = ctx.nt;
    const decryptMsgBackupDatabase = nt.decryptMsgBackupDatabase;
    if (typeof decryptMsgBackupDatabase !== 'function') {
      throw new Error('当前 nt_helper 构建过旧，不支持手机备份解密；请更新 native 模块后重试。');
    }
    const initialState = loadState(ctx);
    const matchingRecords = initialState.records.filter((item) => sameBackupFolder(item, info));
    const existingRecord = matchingRecords[0];
    const id = existingRecord?.id ?? randomUUID();
    mkdirSync(ctx.cacheRoot, { recursive: true });
    stagingDir = join(ctx.cacheRoot, `.staging-${id}`);
    const decryptedDir = join(stagingDir, 'decrypted');
    const mediaDir = join(stagingDir, 'media');
    await mkdir(decryptedDir, { recursive: true });
    await mkdir(mediaDir, { recursive: true });

    const dbFiles: PhoneBackupRecord['dbFiles'] = [];
    const verifiedKeys: Record<string, string> = {};
    let onlinePid: number | null = null;
    const ensureOnlinePid = async (): Promise<number> => {
      if (onlinePid === null) onlinePid = await ensureOnlineSso(ctx);
      return onlinePid;
    };
    let messageDbFile: string | null = null;
    let lastPercent = 5;
    for (let index = 0; index < info.databases.length; index += 1) {
      const db = info.databases[index]!;
      const base = 5 + (90 * index) / total;
      const span = 90 / total;
      const dbLabel = `${db.name}`;
      const cacheKey = phoneBackupDbKeyCacheKey(db);
      const cached = getCachedPhoneBackupKey(initialState.keys, db);
      const decryptedName = `${db.name}.sqlite`;
      const outPath = join(decryptedDir, decryptedName);
      let key: string | null = null;
      let report: Awaited<
        ReturnType<NonNullable<NtHelperBinding['decryptMsgBackupDatabase']>>
      > | null = null;
      let cachedFailure: string | null = null;

      const attemptDecrypt = async (
        candidateKey: string,
      ): Promise<
        | {
            report: Awaited<ReturnType<NonNullable<NtHelperBinding['decryptMsgBackupDatabase']>>>;
          }
        | { error: string }
      > => {
        try {
          const result = await decryptMsgBackupDatabase(db.path, outPath, candidateKey);
          if (result.quickCheck.toLowerCase() !== 'ok') {
            return { error: `数据库 ${db.name} 解密后自检失败：${result.quickCheck}` };
          }
          return { report: result };
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          return { error: `数据库 ${db.name} 解密失败：${detail}` };
        }
      };

      if (cached) {
        emit(
          'decrypt',
          base + span * 0.35,
          `使用缓存密钥解密数据库 ${index + 1}/${total}：${dbLabel}`,
          { index, total, dbName: db.name },
        );
        const cachedAttempt = await attemptDecrypt(cached.key);
        if ('report' in cachedAttempt) {
          key = cached.key;
          report = cachedAttempt.report;
        } else {
          cachedFailure = cachedAttempt.error;
          await rm(outPath, { force: true }).catch(() => {});
        }
      }

      if (!key || !report) {
        emit('key', base + span * 0.12, `获取密钥 ${index + 1}/${total}：${dbLabel}`, {
          index,
          total,
          dbName: db.name,
        });
        let fetchedKey: string;
        try {
          const pid = await ensureOnlinePid();
          const rawKey =
            db.format === 'legacyTd'
              ? await requestDecryptKeyForLegacySeal(nt, pid, Buffer.from(db.legacySeal, 'hex'))
              : await requestDecryptKeyForSalt(nt, pid, db.keyMeta);
          fetchedKey = normalizePhoneBackupKey(rawKey);
          if (!fetchedKey) throw new Error('在线返回的数据库密钥为空');
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          if (cachedFailure) {
            throw new Error(
              `数据库 ${db.name} 缓存密钥不可用（${cachedFailure}），且重新获取在线密钥失败：${detail}`,
            );
          }
          throw new Error(`数据库 ${db.name} 取密钥失败：${detail}`);
        }
        emit('decrypt', base + span * 0.35, `解密数据库 ${index + 1}/${total}：${dbLabel}`, {
          index,
          total,
          dbName: db.name,
        });
        const fetchedAttempt = await attemptDecrypt(fetchedKey);
        if (!('report' in fetchedAttempt)) throw new Error(fetchedAttempt.error);
        key = fetchedKey;
        report = fetchedAttempt.report;
      }
      if (!key || !report) throw new Error(`数据库 ${db.name} 解密未完成`);
      emit('verify', base + span * 0.8, `校验数据库 ${index + 1}/${total}：${dbLabel}`, {
        index,
        total,
        dbName: db.name,
      });
      let tables: string[] = [];
      try {
        tables = await listTables(nt, outPath);
      } catch {
        tables = [];
      }
      if (tables.some(isMessageTable)) messageDbFile = decryptedName;
      dbFiles.push({
        name: db.name,
        decryptedName,
        pageCount: report.pageCount,
        plaintextBytes: report.plaintextBytes,
        hasResfile: tables.includes('resfile'),
      });
      verifiedKeys[cacheKey] = key;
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
      .filter(isMessageTable)
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    if (msgTables.length === 0) {
      throw new Error(
        '解密后的消息库中没有找到 msg_<类型>_<会话> 会话表，可能不是有效的 msgbackup 正式库',
      );
    }
    const conversations = await scanPhoneBackupConversations(ctx, metaDbPath, msgTables);
    const totalMessages = conversations.reduce((sum, item) => sum + item.messageCount, 0);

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
    for (const matched of matchingRecords) {
      const matchedDir = recordDir(ctx, matched.id);
      for (const file of matched.dbFiles) {
        try {
          nt.closeDb(join(matchedDir, 'decrypted', file.decryptedName));
        } catch {
          // 旧缓存不存在或连接已释放时忽略。
        }
      }
    }
    const targetDir = recordDir(ctx, id);
    if (existsSync(targetDir)) {
      previousDir = join(ctx.cacheRoot, `.previous-${id}-${Date.now()}`);
      await rename(targetDir, previousDir);
    }
    try {
      await rename(stagingDir, targetDir);
      stagingDir = null;
      finalDir = targetDir;
    } catch (error) {
      if (previousDir) {
        await rename(previousDir, targetDir).catch(() => {});
        previousDir = null;
      }
      throw error;
    }
    const state = loadState(ctx);
    const superseded = state.records.filter(
      (item) => sameBackupFolder(item, info) && item.id !== id,
    );
    state.records = [record, ...state.records.filter((item) => !sameBackupFolder(item, info))];
    state.keys = { ...initialState.keys, ...state.keys, ...verifiedKeys };
    if (state.activeId && superseded.some((item) => item.id === state.activeId)) {
      state.activeId = id;
    }
    saveState(ctx, state);
    if (previousDir) {
      await rm(previousDir, { recursive: true, force: true }).catch(() => {});
      previousDir = null;
    }
    for (const item of superseded) {
      await rm(recordDir(ctx, item.id), { recursive: true, force: true }).catch(() => {});
    }
    emit(
      'done',
      100,
      `${existingRecord ? '更新' : '添加'}完成：${conversations.length} 个会话，${totalMessages} 条消息`,
      { index: total, total },
    );
    return recordSummary(ctx, record);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    emit('error', 100, message);
    if (stagingDir) await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    if (finalDir) {
      await rm(finalDir, { recursive: true, force: true }).catch(() => {});
      if (previousDir) {
        await rename(previousDir, finalDir).catch(() => {});
        previousDir = null;
      }
    }
    throw error;
  }
}

// ─── 历史 / 打开 / 删除 / 消息 ───────────────────────────────────────────────

export async function phoneBackupOverview(): Promise<PhoneBackupOverview> {
  const ctx = getAccountContext();
  const state = loadState(ctx);
  let activeId = state.activeId;
  let active: PhoneBackupOverview['active'] = null;
  const activeRecord = activeId
    ? state.records.find((record) => record.id === activeId)
    : undefined;
  if (activeRecord && existsSync(recordDir(ctx, activeRecord.id))) {
    const resolved = await resolveRecordConversations(ctx, activeRecord);
    if (resolved.repaired) {
      activeRecord.conversations = resolved.conversations;
      saveState(ctx, state);
    }
    active = {
      record: recordSummary(ctx, activeRecord),
      conversations: resolved.conversations,
    };
  } else if (activeId) {
    activeId = null;
  }
  const records = state.records.map((record) => recordSummary(ctx, record));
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
  const { conversations } = await resolveRecordConversations(ctx, record);
  const conversation = conversations.find((item) => item.chatUin === chatUin);
  if (!conversation) throw new Error('备份中没有这个会话。');
  const dir = recordDir(ctx, record.id);
  const metaDbPath = join(dir, 'decrypted', record.metaDbFile);
  if (!existsSync(metaDbPath)) throw new Error('这条手机备份的解密缓存已不存在，请重新添加。');
  const nt = ctx.nt;
  const msgTable =
    conversation.msgTable ?? `${conversation.kind === 'direct' ? 'msg_3' : 'msg_1'}_${chatUin}`;
  const quotedMsg = `"${msgTable.replaceAll('"', '""')}"`;
  const quotedRes = `"${resTableForMessageTable(msgTable).replaceAll('"', '""')}"`;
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
 * 把一份备份里的全部会话交给常规导出任务管线：只解密缓存 + 备份内附件，
 * 不补全本机账号/云端媒体，也不写入当前账号的聊天数据库。
 */
export async function startPhoneBackupExport(opts: {
  backupId: string;
  formats: Array<Exclude<ExportFormat, 'vcard'>>;
  exportMedia: boolean;
  savePolicy?: ExportSavePolicy;
}): Promise<{ taskIds: string[] }> {
  const ctx = getAccountContext();
  const state = loadState(ctx);
  const record = state.records.find((item) => item.id === opts.backupId);
  if (!record) throw new Error('这条手机备份记录不存在。');
  if (!existsSync(recordDir(ctx, record.id))) {
    throw new Error('这条手机备份的解密缓存已不存在，请重新添加。');
  }
  const formats = [...new Set(opts.formats)];
  if (formats.length === 0) throw new Error('请至少选择一种导出格式。');
  const { conversations: resolvedConversations } = await resolveRecordConversations(ctx, record);
  const conversations = resolvedConversations.filter(
    (conversation) => conversation.messageCount > 0,
  );
  if (conversations.length === 0) throw new Error('这份备份里没有可导出的消息。');

  const manager = ctx.services.exportManager;
  const taskIds: string[] = [];
  const media = opts.exportMedia
    ? {
        exportMedia: true,
        mediaKinds: { image: true, voice: true, video: true, file: true, sysface: false },
        completeMessages: false,
        completeMedia: false,
        downloadVideo: false,
        downloadFile: false,
        downloadPtt: false,
        transcribeVoice: false,
      }
    : {
        exportMedia: false,
        completeMessages: false,
        completeMedia: false,
        downloadVideo: false,
        downloadFile: false,
        downloadPtt: false,
        transcribeVoice: false,
      };
  for (const conversation of conversations) {
    const kind = conversation.kind === 'group' ? 'group' : 'c2c';
    const meta: PhoneBackupExportTaskMeta = {
      backupId: record.id,
      chatUin: conversation.chatUin,
      msgTable: conversation.msgTable,
      kind,
      peerUid: conversation.peerUid,
      peerUin: conversation.peerUin,
      title: conversation.title,
      ownerUid: record.ownerUid,
      ownerUin: record.ownerUin,
    };
    const conv =
      kind === 'group'
        ? conversation.chatUin || conversation.peerUid
        : conversation.peerUid || conversation.chatUin;
    const fallbackName =
      kind === 'group'
        ? `群聊 ${conversation.chatUin}`
        : `好友 ${conversation.peerUin || conversation.chatUin}`;
    const taskId = await manager.startTask({
      kind,
      conv,
      name: conversation.title?.trim() || fallbackName,
      format: formats[0]!,
      formats,
      total: conversation.messageCount,
      savePolicy: opts.savePolicy,
      phoneBackup: meta,
      media,
    });
    taskIds.push(taskId);
  }
  return { taskIds };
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
