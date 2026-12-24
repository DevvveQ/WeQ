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
});
