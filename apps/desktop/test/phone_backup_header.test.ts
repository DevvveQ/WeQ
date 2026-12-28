// @vitest-environment node
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/main/context/app_context', () => ({
  getAppContext: () => ({}),
  requireBootstrap: () => ({}),
  requirePlatform: () => ({}),
}));
vi.mock('../src/main/capture_session', () => ({ resolveOnlineInstances: vi.fn() }));

import { inspectPhoneBackupDir, type PhoneBackupDbInfo } from '../src/main/phone_backup';

const roots: string[] = [];
function makeDir(): string {
  const root = mkdtempSync(join(tmpdir(), 'weq-phone-backup-header-'));
  roots.push(root);
  const dir = join(root, 'DDA34BB01EA7554DA41A8DF5A0EF737B');
  mkdirSync(dir, { recursive: true });
  return dir;
}

function baseHeader(): Buffer {
  const header = Buffer.alloc(1024);
  header.write('SQLite header 3\0', 0, 'latin1');
  header[0x10] = 0x04;
  header[0x11] = 0x00;
  header.write('MSG0', 0x20, 'latin1');
  return header;
}

function writeNtHeader(dir: string, name: string, keyMeta = 'a1'.repeat(64)): void {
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

function maskTdBytes(raw: Buffer): Buffer {
  const len = raw.length;
  const mask = 0xff ^ (len & 0xff) ^ ((len >> 8) & 0xff);
  const out = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i += 1) out[i] = raw[i]! ^ mask;
  return out;
}

function encodeTdString(text: string): Buffer {
  return maskTdBytes(Buffer.from(text, 'utf16le'));
}

type TdFieldFixture =
  | { kind: 0x01; name: string; value: number }
  | { kind: 0x08; name: string; value: string }
  | { kind: 0x09; name: string; value: Buffer }
  | { kind: number; name: string; rawValue: Buffer };

function encodeTdFields(
  fields: TdFieldFixture[],
  version: [number, number] = [0x01, 0x01],
): Buffer {
  const countBuf = Buffer.alloc(2);
  countBuf.writeUInt16LE(fields.length, 0);
  const chunks: Buffer[] = [Buffer.from('TD', 'latin1'), Buffer.from(version), countBuf];
  for (const field of fields) {
    const encodedName = encodeTdString(field.name);
    const nameLenBuf = Buffer.alloc(2);
    nameLenBuf.writeUInt16LE(encodedName.length, 0);
    let rawValue: Buffer;
    if ('rawValue' in field) {
      rawValue = field.rawValue;
    } else if (field.kind === 0x01) {
      rawValue = Buffer.alloc(4);
      rawValue.writeUInt32LE(field.value, 0);
    } else if (field.kind === 0x08) {
      rawValue = encodeTdString(field.value);
    } else {
      rawValue = maskTdBytes(field.value);
    }
    const valLenBuf = Buffer.alloc(4);
    valLenBuf.writeUInt32LE(rawValue.length, 0);
    chunks.push(Buffer.from([field.kind]), nameLenBuf, encodedName, valLenBuf, rawValue);
  }
  return Buffer.concat(chunks);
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

function writeLegacyTdPayload(dir: string, name: string, pb: Buffer): void {
  const header = baseHeader();
  header.writeUInt32LE(pb.length, 0x24);
  pb.copy(header, 0x28);
  writeFileSync(join(dir, name), header);
}

function writeLegacyTdHeader(dir: string, name: string, seal: Buffer): void {
  writeLegacyTdPayload(
    dir,
    name,
    encodeTdFields([
      { kind: 0x01, name: 'bValidInit', value: 1 },
      { kind: 0x09, name: 'bufSvrSealEnc', value: seal },
    ]),
  );
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('phone backup header auto detection', () => {
  it('parses new NT protobuf wrapper headers', async () => {
    const dir = makeDir();
    const keyMeta = 'ab'.repeat(64);
    writeNtHeader(dir, 'D1', keyMeta);
    const info = await inspectPhoneBackupDir(dir);
    const db = info.databases[0] as PhoneBackupDbInfo;
    expect(db).toMatchObject({
      name: 'D1',
      format: 'nt',
      keyMeta,
      dbVersion: '1',
      legacySeal: '',
    });
  });

  it('parses legacy PCQQ TD/MSG0 headers and decodes bufSvrSealEnc', async () => {
    const dir = makeDir();
    const seal = legacySealFixture();
    writeLegacyTdHeader(dir, '603C1CED0C524F6A1B94F0E057B593CE', seal);
    const info = await inspectPhoneBackupDir(dir);
    const db = info.databases[0] as PhoneBackupDbInfo;
    expect(db).toMatchObject({
      name: '603C1CED0C524F6A1B94F0E057B593CE',
      format: 'legacyTd',
      keyMeta: '',
      dbVersion: '',
      legacySeal: seal.toString('hex'),
    });
  });

  it('parses 3-field TD/MSG0 headers when bSysLocalHash precedes bValidInit', async () => {
    const dir = makeDir();
    const seal = legacySealFixture();
    writeLegacyTdPayload(
      dir,
      '56807AC5665FA086CAC50DF2FE04684D',
      encodeTdFields([
        { kind: 0x01, name: 'bSysLocalHash', value: 1 },
        { kind: 0x01, name: 'bValidInit', value: 1 },
        { kind: 0x09, name: 'bufSvrSealEnc', value: seal },
      ]),
    );
    const info = await inspectPhoneBackupDir(dir);
    expect(info.databases[0]).toMatchObject({
      name: '56807AC5665FA086CAC50DF2FE04684D',
      format: 'legacyTd',
      legacySeal: seal.toString('hex'),
    });
  });

  it('parses TD/MSG0 headers regardless of field order or extra metadata fields', async () => {
    const dir = makeDir();
    const seal = legacySealFixture();
    writeLegacyTdPayload(
      dir,
      'A1B2C3D4E5F60718293A4B5C6D7E8F90',
      encodeTdFields([
        { kind: 0x08, name: 'strExtraNote', value: 'x'.repeat(140) },
        { kind: 0x09, name: 'bufSvrSealEnc', value: seal },
        { kind: 0x01, name: 'dwFlag', value: 42 },
      ]),
    );
    const info = await inspectPhoneBackupDir(dir);
    expect(info.databases[0]).toMatchObject({
      format: 'legacyTd',
      legacySeal: seal.toString('hex'),
    });
  });

  it('reports field summary when TD/MSG0 header lacks bufSvrSealEnc', async () => {
    const dir = makeDir();
    writeLegacyTdPayload(
      dir,
      'MISSING_SEAL',
      encodeTdFields([
        { kind: 0x01, name: 'bSysLocalHash', value: 1 },
        { kind: 0x01, name: 'bValidInit', value: 1 },
      ]),
    );
    await expect(inspectPhoneBackupDir(dir)).rejects.toThrow(
      /TD 备份头缺少 bufSvrSealEnc 字段（已有字段：bSysLocalHash, bValidInit）/,
    );
  });

  it('reports unsupported TD header version and invalid seal byte clearly', async () => {
    const dir1 = makeDir();
    writeLegacyTdPayload(
      dir1,
      'BAD_VER',
      encodeTdFields(
        [{ kind: 0x09, name: 'bufSvrSealEnc', value: legacySealFixture() }],
        [0x02, 0x01],
      ),
    );
    await expect(inspectPhoneBackupDir(dir1)).rejects.toThrow(/TD 备份头版本不受支持：0x02 0x01/);

    const dir2 = makeDir();
    const badSeal = legacySealFixture();
    badSeal[0] = 0x02;
    writeLegacyTdHeader(dir2, 'BAD_SEAL', badSeal);
    await expect(inspectPhoneBackupDir(dir2)).rejects.toThrow(
      /TD 备份头 bufSvrSealEnc 内容异常（首字节 0x02，预期 0x03）/,
    );
  });
});
