// @vitest-environment node
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getAppContext: vi.fn(),
  requireBootstrap: vi.fn(),
  requirePlatform: vi.fn(),
  resolveOnlineInstances: vi.fn(),
  registerSsoSessionFromStored: vi.fn(),
  attachAndRegisterSsoSession: vi.fn(),
  resolveDeviceGuid: vi.fn(),
  resolveChatpicFile: vi.fn(),
  requestDecryptKeyForSalt: vi.fn(),
  requestDecryptKeyForLegacySeal: vi.fn(),
}));

vi.mock('../src/main/context/app_context', () => ({
  getAppContext: h.getAppContext,
  requireBootstrap: h.requireBootstrap,
  requirePlatform: h.requirePlatform,
}));
vi.mock('../src/main/capture_session', () => ({
  resolveOnlineInstances: h.resolveOnlineInstances,
}));
vi.mock('@weq/service', () => ({
  attachAndRegisterSsoSession: h.attachAndRegisterSsoSession,
  registerSsoSessionFromStored: h.registerSsoSessionFromStored,
  requestDecryptKeyForLegacySeal: h.requestDecryptKeyForLegacySeal,
  requestDecryptKeyForSalt: h.requestDecryptKeyForSalt,
  resolveChatpicFile: h.resolveChatpicFile,
  resolveDeviceGuid: h.resolveDeviceGuid,
  toRenderElements: (elements: unknown[]) => elements,
  classifyLocalEmptyMessage: () => null,
  forwardCacheIdentity: () => null,
}));
vi.mock('@weq/service/message-plain-text', () => ({
  plainContentText: () => '',
}));

import {
  addPhoneBackup,
  phoneBackupDbKeyCacheKey,
  phoneBackupKeyCacheKey,
  type PhoneBackupDbInfo,
} from '../src/main/phone_backup';

const KEY_META = 'ab'.repeat(64);
const SALT_KEY = 'AB'.repeat(16);
const LEGACY_KEY = 'CD'.repeat(16);
const roots: string[] = [];

function baseHeader(): Buffer {
  const header = Buffer.alloc(1024);
  header.write('SQLite header 3\0', 0, 'latin1');
  header[0x10] = 0x04;
  header[0x11] = 0x00;
  header.write('MSG0', 0x20, 'latin1');
  return header;
}

function writeNtHeader(dir: string, name: string, keyMeta: string): void {
  const header = baseHeader();
  const pb = Buffer.concat([
    Buffer.from([0x12, 0x80, 0x01]),
    Buffer.from(keyMeta, 'latin1'),
    Buffer.from([0x1a, 0x01, 0x31]),
  ]);
  header.writeUInt32LE(pb.length, 0x24);
  pb.copy(header, 0x28);
  writeFileSync(join(dir, name), header);
}

function encodeTdString(text: string, len: number): Buffer {
  const raw = Buffer.alloc(len);
  raw.write(text, 0, 'utf16le');
  const key = 0xff ^ len;
  for (let i = 0; i < raw.length; i += 1) raw[i] = raw[i]! ^ key;
  return raw;
}

function legacySealFixture(): Buffer {
  const seal = Buffer.alloc(61);
  seal[0] = 0x03;
  seal[1] = 0x01;
  seal[2] = 0x03;
  seal[3] = 0x00;
  seal[4] = 0x00;
  for (let i = 5; i < seal.length; i += 1) seal[i] = i;
  return seal;
}

const LEGACY_SEAL = legacySealFixture();

function writeLegacyTdHeader(dir: string, name: string, seal: Buffer): void {
  const header = baseHeader();
  const rawSeal = Buffer.from(seal);
  for (let i = 0; i < rawSeal.length; i += 1) rawSeal[i] = rawSeal[i]! ^ 0xc2;
  const pb = Buffer.concat([
    Buffer.from('TD', 'latin1'),
    Buffer.from([0x01, 0x01, 0x02, 0x00, 0x01]),
    Buffer.from([0x14, 0x00]),
    encodeTdString('bValidInit', 20),
    Buffer.from([0x04, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x09]),
    Buffer.from([0x1a, 0x00]),
    encodeTdString('bufSvrSealEnc', 26),
    Buffer.from([0x3d, 0x00, 0x00, 0x00]),
    rawSeal,
  ]);
  header.writeUInt32LE(pb.length, 0x24);
  pb.copy(header, 0x28);
  writeFileSync(join(dir, name), header);
}

interface SetupOptions {
  seedState?: unknown;
  online?: boolean;
}

function setup(options: SetupOptions = {}) {
  const root = mkdtempSync(join(tmpdir(), 'weq-phone-backup-keys-'));
  roots.push(root);
  const cacheBase = join(root, 'cache');
  const backupDir = join(root, 'DDA34BB01EA7554DA41A8DF5A0EF737B');
  mkdirSync(backupDir, { recursive: true });
  writeNtHeader(backupDir, 'NT_DB', KEY_META);
  writeLegacyTdHeader(backupDir, 'TD_DB', LEGACY_SEAL);

  const stateDir = join(cacheBase, 'phone-backup', 'config-1');
  const statePath = join(stateDir, 'state.json');
  if (options.seedState !== undefined) {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(statePath, JSON.stringify(options.seedState), { mode: 0o600 });
  }

  let failKey: string | null = null;
  const decryptCalls: Array<{ input: string; output: string; key: string }> = [];
  const decryptMsgBackupDatabase = vi.fn(async (input: string, output: string, key: string) => {
    decryptCalls.push({ input, output, key });
    if (failKey && key.toLowerCase() === failKey) throw new Error('bad cached key');
    return {
      pageCount: 1,
      pageSize: 8192,
      plaintextBytes: 4096,
      quickCheck: 'ok',
      keyMeta: '',
    };
  });
  const nt = {
    decryptMsgBackupDatabase,
    executeSql: vi.fn(async (_dbPath: string, sql: string) => {
      if (sql.includes('sqlite_master')) return [['msg_1_12345']];
      if (sql.includes('COUNT(*)')) return [[0, 0, 0]];
      if (sql.includes('ORDER BY msgTime')) return [];
      return [];
    }),
    closeDb: vi.fn(),
  };
  const services = {
    accountConfig: {
      getRecord: () => ({ configId: 'config-1', uin: '10001', uid: 'u_10001' }),
    },
    groupInfo: { getGroupDetail: vi.fn(async () => ({ groupName: '测试群' })) },
    profile: {
      getProfile: vi.fn(async () => null),
      getProfileByUin: vi.fn(async () => null),
    },
  };
  h.getAppContext.mockReturnValue({ services });
  h.requirePlatform.mockReturnValue({ kind: 'win32', native: { ntHelper: nt } });
  h.requireBootstrap.mockReturnValue({
    userConfig: {
      cacheDir: (name: string) => join(cacheBase, name),
      listAccountConfigs: () => [],
      getSettings: () => ({}),
    },
    attachHook: null,
  });
  h.resolveOnlineInstances.mockResolvedValue(
    options.online === false ? [] : [{ uin: '10001', pid: 4321, uid: 'u_10001' }],
  );
  h.resolveDeviceGuid.mockReturnValue('device-guid');
  h.registerSsoSessionFromStored.mockResolvedValue(true);
  h.attachAndRegisterSsoSession.mockResolvedValue({ registered: true });
  h.requestDecryptKeyForSalt.mockResolvedValue(SALT_KEY);
  h.requestDecryptKeyForLegacySeal.mockResolvedValue(LEGACY_KEY);
  h.resolveChatpicFile.mockReturnValue('');

  return {
    backupDir,
    statePath,
    decryptCalls,
    setFailKey(key: string | null) {
      failKey = key ? key.toLowerCase() : null;
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('phone backup key cache keys', () => {
  it('区分 cde 与 12c 来源并归一化头标识大小写', () => {
    const upperMeta = 'AB'.repeat(64);
    const upperSeal = 'CD'.repeat(61);
    expect(phoneBackupKeyCacheKey('nt', upperMeta)).toBe(`cde:${upperMeta.toLowerCase()}`);
    expect(phoneBackupKeyCacheKey('legacyTd', upperSeal)).toBe(`12c:${upperSeal.toLowerCase()}`);
    expect(phoneBackupKeyCacheKey('nt', upperMeta)).not.toBe(
      phoneBackupKeyCacheKey('legacyTd', upperMeta),
    );
    const ntDb: Pick<PhoneBackupDbInfo, 'format' | 'keyMeta' | 'legacySeal'> = {
      format: 'nt',
      keyMeta: upperMeta,
      legacySeal: '',
    };
    const legacyDb: Pick<PhoneBackupDbInfo, 'format' | 'keyMeta' | 'legacySeal'> = {
      format: 'legacyTd',
      keyMeta: '',
      legacySeal: upperSeal,
    };
    expect(phoneBackupDbKeyCacheKey(ntDb)).toBe(`cde:${upperMeta.toLowerCase()}`);
    expect(phoneBackupDbKeyCacheKey(legacyDb)).toBe(`12c:${upperSeal.toLowerCase()}`);
  });
});

describe('phone backup key cache flow', () => {
  const ntCacheKey = `cde:${KEY_META.toLowerCase()}`;
  const legacyCacheKey = `12c:${LEGACY_SEAL.toString('hex').toLowerCase()}`;
  const normalizedSaltKey = SALT_KEY.toLowerCase();
  const normalizedLegacyKey = LEGACY_KEY.toLowerCase();

  it('首次在线取密钥后落盘，第二次按格式命中缓存且无需在线', async () => {
    const f = setup({
      // 旧版 state 没有 keys 字段，仍应正常加载并在保存时补上缓存。
      seedState: { version: 1, activeId: null, records: [] },
    });
    const first = await addPhoneBackup(f.backupDir, 'op-first');
    expect(first.databaseCount).toBe(2);
    expect(h.requestDecryptKeyForSalt).toHaveBeenCalledTimes(1);
    expect(h.requestDecryptKeyForLegacySeal).toHaveBeenCalledTimes(1);
    // 两个库共用一次在线 SSO 建立。
    expect(h.resolveOnlineInstances).toHaveBeenCalledTimes(1);

    const state1 = JSON.parse(readFileSync(f.statePath, 'utf8')) as {
      records: unknown[];
      keys: Record<string, string>;
    };
    expect(state1.keys).toEqual({
      [ntCacheKey]: normalizedSaltKey,
      [legacyCacheKey]: normalizedLegacyKey,
    });
    expect(state1.records).toHaveLength(1);
    expect(f.decryptCalls.map((call) => call.key)).toEqual([
      normalizedSaltKey,
      normalizedLegacyKey,
    ]);

    h.requestDecryptKeyForSalt.mockClear();
    h.requestDecryptKeyForLegacySeal.mockClear();
    h.resolveOnlineInstances.mockClear();
    h.registerSsoSessionFromStored.mockClear();

    const second = await addPhoneBackup(f.backupDir, 'op-second');
    expect(second.id).toBe(first.id);
    expect(h.requestDecryptKeyForSalt).not.toHaveBeenCalled();
    expect(h.requestDecryptKeyForLegacySeal).not.toHaveBeenCalled();
    expect(h.resolveOnlineInstances).not.toHaveBeenCalled();
    expect(h.registerSsoSessionFromStored).not.toHaveBeenCalled();

    const state2 = JSON.parse(readFileSync(f.statePath, 'utf8')) as {
      records: unknown[];
      keys: Record<string, string>;
    };
    expect(state2.keys).toEqual(state1.keys);
    expect(state2.records).toHaveLength(1);
  });

  it('缓存密钥解密失败时在线重新获取一次并更新缓存', async () => {
    const staleKey = '00'.repeat(16);
    const freshKey = 'AA'.repeat(16);
    const f = setup({
      seedState: {
        version: 1,
        activeId: null,
        records: [],
        keys: { [ntCacheKey]: staleKey },
      },
    });
    f.setFailKey(staleKey);
    h.requestDecryptKeyForSalt.mockResolvedValue(freshKey);

    const summary = await addPhoneBackup(f.backupDir, 'op-refresh');
    expect(summary.databaseCount).toBe(2);
    expect(h.requestDecryptKeyForSalt).toHaveBeenCalledTimes(1);
    expect(h.requestDecryptKeyForLegacySeal).toHaveBeenCalledTimes(1);

    const ntCalls = f.decryptCalls.filter((call) => call.input.includes('NT_DB'));
    expect(ntCalls.map((call) => call.key)).toEqual([staleKey, freshKey.toLowerCase()]);
    const legacyCalls = f.decryptCalls.filter((call) => call.input.includes('TD_DB'));
    expect(legacyCalls.map((call) => call.key)).toEqual([normalizedLegacyKey]);

    const state = JSON.parse(readFileSync(f.statePath, 'utf8')) as {
      keys: Record<string, string>;
    };
    expect(state.keys[ntCacheKey]).toBe(freshKey.toLowerCase());
    expect(state.keys[legacyCacheKey]).toBe(normalizedLegacyKey);
  });

  it('缓存密钥失效且离线时明确报错，不破坏已有 state', async () => {
    const staleKey = '00'.repeat(16);
    const initialState = {
      version: 1,
      activeId: null,
      records: [],
      keys: { [ntCacheKey]: staleKey },
    };
    const f = setup({ seedState: initialState, online: false });
    f.setFailKey(staleKey);

    await expect(addPhoneBackup(f.backupDir, 'op-offline')).rejects.toThrow(
      /缓存密钥不可用.*重新获取在线密钥失败/,
    );
    expect(h.requestDecryptKeyForSalt).not.toHaveBeenCalled();
    expect(h.requestDecryptKeyForLegacySeal).not.toHaveBeenCalled();
    expect(JSON.parse(readFileSync(f.statePath, 'utf8'))).toEqual(initialState);
  });
});
