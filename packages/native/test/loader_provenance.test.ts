import { createHash, ECDH, generateKeyPairSync, sign } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  assertCleanHostEnvironment,
  validateNativeDirOverride,
  verifyAddonBeforeRequire,
} from '../src/provenance';

function fakePlatformBinaryHeader(platform: NodeJS.Platform): Buffer {
  const buf = Buffer.alloc(1024, 0x90);
  if (platform === 'darwin') {
    buf.writeUInt32LE(0xfeedfacf, 0);
  } else if (platform === 'linux') {
    Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1]).copy(buf, 0);
  } else if (platform === 'win32') {
    buf.write('MZ', 0, 'ascii');
  }
  return buf;
}

describe('NineBirdProtect pre-require provenance verification', () => {
  it('verifies matching SHA-256 and rejects 1-byte tampering before require()', () => {
    const dir = mkdtempSync(join(tmpdir(), 'weq-prov-test-'));
    try {
      const nativeRoot = join(dir, 'native');
      const platDir = join(nativeRoot, 'darwin', 'arm64');
      mkdirSync(platDir, { recursive: true });
      const addonPath = join(platDir, 'nt_helper.node');
      const validBytes = fakePlatformBinaryHeader('darwin');
      writeFileSync(addonPath, validBytes);

      const sha = createHash('sha256').update(validBytes).digest('hex');
      writeFileSync(
        join(nativeRoot, 'pinned.json'),
        JSON.stringify({
          tag: 'nt-helper-test',
          platforms: { 'darwin-arm64': { sha256: sha } },
        }),
      );

      expect(
        verifyAddonBeforeRequire(addonPath, nativeRoot, {
          platform: 'darwin',
          arch: 'arm64',
          env: {},
        }),
      ).toEqual({ sealActive: false });

      // Tamper 1 byte -> rejected BEFORE dlopen/require!
      const tampered = Buffer.from(validBytes);
      tampered[512] ^= 0xff;
      writeFileSync(addonPath, tampered);
      expect(() =>
        verifyAddonBeforeRequire(addonPath, nativeRoot, {
          platform: 'darwin',
          arch: 'arm64',
          env: {},
        }),
      ).toThrow(/\[-201\].*SHA-256 mismatch/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('requires independent trust for an unsigned packaged addon', () => {
    const root = mkdtempSync(join(tmpdir(), 'weq-prov-missing-'));
    try {
      const bytes = fakePlatformBinaryHeader('darwin');
      const addon = join(root, 'nt_helper.node');
      writeFileSync(addon, bytes);
      writeFileSync(
        join(root, '.installed.json'),
        JSON.stringify({
          files: [
            {
              path: 'native/darwin/arm64/nt_helper.node',
              sha256: createHash('sha256').update(bytes).digest('hex'),
            },
          ],
        }),
      );
      expect(() =>
        verifyAddonBeforeRequire(addon, root, {
          platform: 'darwin',
          arch: 'arm64',
          env: { WEQ_FORCE_PACKAGED_PROVENANCE: '1' },
        }),
      ).toThrow(/Missing trusted native hash or seal/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects symlink addon replacement and dangerous NODE_OPTIONS in packaged runtime', () => {
    const dir = mkdtempSync(join(tmpdir(), 'weq-prov-pack-'));
    try {
      const target = join(dir, 'real.node');
      const link = join(dir, 'nt_helper.node');
      writeFileSync(target, fakePlatformBinaryHeader('darwin'));
      symlinkSync(target, link);

      expect(() =>
        verifyAddonBeforeRequire(link, dir, {
          platform: 'darwin',
          arch: 'arm64',
          env: {},
        }),
      ).toThrow(/\[-201\].*regular file/);

      expect(() =>
        assertCleanHostEnvironment({
          WEQ_FORCE_PACKAGED_PROVENANCE: '1',
          NODE_OPTIONS: '--require /tmp/hook.js',
        }),
      ).toThrow(/\[-201\].*NODE_OPTIONS/);

      expect(() =>
        validateNativeDirOverride(dir, {
          WEQ_FORCE_PACKAGED_PROVENANCE: '1',
        }),
      ).toThrow(/\[-201\].*outside packaged application root/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('allows matching local weq-dev build in unpackaged mode but rejects it when tampered or packaged', () => {
    const dir = mkdtempSync(join(tmpdir(), 'weq-prov-localdev-'));
    try {
      const nativeRoot = join(dir, 'native');
      const platDir = join(nativeRoot, 'darwin', 'arm64');
      mkdirSync(platDir, { recursive: true });
      const addonPath = join(platDir, 'nt_helper.node');
      const bytes = fakePlatformBinaryHeader('darwin');
      writeFileSync(addonPath, bytes);
      const sha = createHash('sha256').update(bytes).digest('hex');

      // Stale release pin differs from local dev build
      writeFileSync(
        join(nativeRoot, 'pinned.json'),
        JSON.stringify({
          tag: 'nt-helper-old',
          platforms: { 'darwin-arm64': { sha256: '0'.repeat(64) } },
        }),
      );
      writeFileSync(
        join(nativeRoot, '.installed.json'),
        JSON.stringify({
          localBuild: { isDev: true, platform: 'darwin-arm64', profile: 'weq-dev' },
          files: [{ path: 'native/darwin/arm64/nt_helper.node', sha256: sha }],
        }),
      );

      // Unpackaged dev accepts matching local build
      expect(
        verifyAddonBeforeRequire(addonPath, nativeRoot, {
          platform: 'darwin',
          arch: 'arm64',
          env: {},
        }),
      ).toEqual({ sealActive: false });

      // Packaged mode STILL ignores localBuild and rejects
      expect(() =>
        verifyAddonBeforeRequire(addonPath, nativeRoot, {
          platform: 'darwin',
          arch: 'arm64',
          env: { WEQ_FORCE_PACKAGED_PROVENANCE: '1' },
        }),
      ).toThrow(/Missing trusted native hash or seal/);

      // Tampering 1 byte in local dev build is still rejected
      const tampered = Buffer.from(bytes);
      tampered[400] ^= 1;
      writeFileSync(addonPath, tampered);
      expect(() =>
        verifyAddonBeforeRequire(addonPath, nativeRoot, {
          platform: 'darwin',
          arch: 'arm64',
          env: {},
        }),
      ).toThrow(/\[-201\].*SHA-256 mismatch/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('allows macOS packaged binary re-signed after seal when .nbp_sec and __text stay intact', () => {
    const dir = mkdtempSync(join(tmpdir(), 'weq-prov-mac-resign-'));
    try {
      const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      const { x, y } = publicKey.export({ format: 'jwk' });
      const uncompressed = Buffer.concat([
        Buffer.from([4]),
        Buffer.from(x!, 'base64url'),
        Buffer.from(y!, 'base64url'),
      ]);
      const pubBuf = ECDH.convertKey(
        uncompressed,
        'prime256v1',
        undefined,
        undefined,
        'compressed',
      ) as Buffer;
      const pubHex = pubBuf.toString('hex');

      // Minimal 64-bit Mach-O with LC_SEGMENT_64 (__TEXT / __text) + 1024-byte .nbp_sec slot + trailing signature area
      const textOff = 256;
      const textSize = 512;
      const sealOff = 1024;
      const binary = Buffer.alloc(sealOff + 1024 + 128, 0);
      binary.writeUInt32LE(0xfeedfacf, 0); // MH_MAGIC_64
      binary.writeUInt32LE(1, 16); // ncmds = 1
      binary.writeUInt32LE(152, 20); // sizeofcmds = 72 (seg64) + 80 (sect64)
      binary.writeUInt32LE(0x19, 32); // LC_SEGMENT_64
      binary.writeUInt32LE(152, 36); // cmdsize
      binary.write('__TEXT', 40, 'ascii');
      binary.writeUInt32LE(1, 32 + 64); // nsects = 1
      binary.write('__text', 32 + 72, 'ascii');
      binary.writeBigUInt64LE(BigInt(textSize), 32 + 72 + 40);
      binary.writeUInt32LE(textOff, 32 + 72 + 48);
      binary.fill(0xc3, textOff, textOff + textSize);

      const textSlice = binary.subarray(textOff, textOff + textSize);
      const chunkHashes = Buffer.alloc(16 * 32);
      const rootHasher = createHash('sha256');
      rootHasher.update(Buffer.from('NBP-TEXT-MERKLE-V1', 'ascii'));
      const lenBuf = Buffer.alloc(8);
      lenBuf.writeBigUInt64LE(BigInt(textSize), 0);
      rootHasher.update(lenBuf);
      for (let i = 0; i < 16; i++) {
        const start = Math.floor((textSize * i) / 16);
        const end = Math.max(start, Math.floor((textSize * (i + 1)) / 16));
        const ch = createHash('sha256')
          .update(Buffer.from([0xa5, i]))
          .update(textSlice.subarray(start, end))
          .digest();
        ch.copy(chunkHashes, i * 32);
        rootHasher.update(ch);
      }
      const merkleRoot = rootHasher.digest();

      const slot = binary.subarray(sealOff, sealOff + 1024);
      Buffer.from([
        0x9b, 0x4e, 0x17, 0xc3, 0x5a, 0xe2, 0x81, 0x3d, 0x6f, 0x09, 0xb4, 0x72, 0xd8, 0x2c, 0xf1,
        0x65,
      ]).copy(slot, 0);
      slot.writeUInt32LE(1, 16); // version
      slot.writeUInt32LE(1, 20); // SEAL_FLAG_ACTIVE
      slot.writeBigUInt64LE(BigInt(1_800_000_000), 24);
      slot.writeBigUInt64LE(BigInt(5_184_000), 32);
      slot.writeBigUInt64LE(BigInt(textOff), 40);
      slot.writeBigUInt64LE(BigInt(textSize), 48);
      merkleRoot.copy(slot, 56);
      chunkHashes.copy(slot, 88);
      pubBuf.copy(slot, 600);

      const transcript = Buffer.alloc(96);
      Buffer.from('NBP-SEAL-SIG-V01', 'ascii').copy(transcript, 0);
      slot.subarray(20, 56).copy(transcript, 16);
      merkleRoot.copy(transcript, 52);
      createHash('sha256').update(chunkHashes).digest().subarray(0, 12).copy(transcript, 84);
      const sig64 = sign('sha256', transcript, { key: privateKey, dsaEncoding: 'ieee-p1363' });
      sig64.copy(slot, 633);

      const preSignSha = createHash('sha256').update(binary).digest('hex');
      const rawManifest = Buffer.from(
        JSON.stringify({
          tag: 'fixture',
          commit: 'a'.repeat(40),
          platforms: { 'darwin-arm64': { sha256: preSignSha } },
        }),
      );
      const manifestSig = sign(
        'sha256',
        Buffer.concat([Buffer.from('NBP-MANIFEST-SIG-V1:'), rawManifest]),
        { key: privateKey, dsaEncoding: 'ieee-p1363' },
      );

      const nativeRoot = join(dir, 'native');
      const platDir = join(nativeRoot, 'darwin', 'arm64');
      mkdirSync(platDir, { recursive: true });
      const addonPath = join(platDir, 'nt_helper.node');
      writeFileSync(
        join(nativeRoot, '.installed.json'),
        JSON.stringify({
          tag: 'fixture',
          commit: 'a'.repeat(40),
          files: [{ path: 'native/darwin/arm64/nt_helper.node', sha256: preSignSha }],
          releaseProof: {
            manifest: rawManifest.toString('base64'),
            signature: `nbp-manifest-sig-v1:${pubHex}:${manifestSig.toString('hex')}`,
          },
        }),
      );

      // Simulate @electron/osx-sign rewriting trailing LC_CODE_SIGNATURE bytes without touching __text or .nbp_sec
      const resigned = Buffer.from(binary);
      resigned[resigned.length - 1] ^= 0x5a;
      writeFileSync(addonPath, resigned);

      // Packaged macOS with valid .nbp_sec seal accepts post-sign LC_CODE_SIGNATURE byte changes
      expect(
        verifyAddonBeforeRequire(addonPath, nativeRoot, {
          platform: 'darwin',
          arch: 'arm64',
          env: { WEQ_FORCE_PACKAGED_PROVENANCE: '1' },
          expectedPubkeyHex: pubHex,
        }),
      ).toEqual({ sealActive: true });

      // Unpackaged mode still enforces exact whole-file SHA-256
      expect(() =>
        verifyAddonBeforeRequire(addonPath, nativeRoot, {
          platform: 'darwin',
          arch: 'arm64',
          env: { NINEBIRD_ROOT_PUBKEY_HEX: pubHex },
        }),
      ).toThrow(/\[-201\].*SHA-256 mismatch/);

      // Tampering __text fails even in packaged macOS mode
      const textTampered = Buffer.from(resigned);
      textTampered[textOff + 10] ^= 0xff;
      writeFileSync(addonPath, textTampered);
      expect(() =>
        verifyAddonBeforeRequire(addonPath, nativeRoot, {
          platform: 'darwin',
          arch: 'arm64',
          env: { WEQ_FORCE_PACKAGED_PROVENANCE: '1' },
          expectedPubkeyHex: pubHex,
        }),
      ).toThrow(/\[-201\].*Binary seal verification failed/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
