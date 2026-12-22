import { createHash } from 'node:crypto';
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
});
