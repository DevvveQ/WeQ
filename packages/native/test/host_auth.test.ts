import { createHash, ECDH, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { authenticateNativeHost, verifyHostCapabilities } from '../src/loader';
import { verifyAddonBeforeRequire, verifyP256Signature } from '../src/provenance';

it('signs the native challenge and handles unavailable or rejected hosts', () => {
  const nonce = randomBytes(32);
  let issued: Buffer | undefined;
  const binding = {
    beginHostAuth(key: Buffer) {
      issued = key;
      return nonce;
    },
    authenticateHost(echo: Buffer, sig: Buffer) {
      return (
        !!issued &&
        echo.equals(nonce) &&
        verifyP256Signature(
          issued,
          Buffer.concat([Buffer.from('NBP-HOST-SESSION-V1:'), nonce, issued]),
          sig,
        )
      );
    },
  };
  expect(() => authenticateNativeHost(binding, true)).not.toThrow();
  expect(() => authenticateNativeHost({}, true)).toThrow(/unavailable/);
  expect(() => authenticateNativeHost({ ...binding, beginHostAuth: () => null }, true)).toThrow(
    /refused/,
  );
  expect(() => authenticateNativeHost({ ...binding, authenticateHost: () => false }, true)).toThrow(
    /failed/,
  );
});

it('authenticates the installed addon digest against the signed release bytes', () => {
  const root = mkdtempSync(join(tmpdir(), 'nbp-receipt-'));
  try {
    const bytes = Buffer.alloc(256);
    bytes.writeUInt32LE(0xfeedfacf);
    const path = join(root, 'nt_helper.node');
    writeFileSync(path, bytes);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const { x, y } = publicKey.export({ format: 'jwk' });
    const point = Buffer.concat([
      Buffer.from([4]),
      Buffer.from(x!, 'base64url'),
      Buffer.from(y!, 'base64url'),
    ]);
    const pub = ECDH.convertKey(point, 'prime256v1', undefined, 'hex', 'compressed') as string;
    const raw = Buffer.from(
      JSON.stringify({ tag: 'fixture', platforms: { 'darwin-arm64': { sha256 } } }),
    );
    const signature = sign('sha256', Buffer.concat([Buffer.from('NBP-MANIFEST-SIG-V1:'), raw]), {
      key: privateKey,
      dsaEncoding: 'ieee-p1363',
    });
    const releaseProof = {
      manifest: raw.toString('base64'),
      signature: `nbp-manifest-sig-v1:${pub}:${signature.toString('hex')}`,
    };
    const marker = {
      tag: 'fixture',
      files: [{ path: 'native/darwin/arm64/nt_helper.node', sha256 }],
      releaseProof,
    };
    const save = () => writeFileSync(join(root, '.installed.json'), JSON.stringify(marker));
    const verify = () =>
      verifyAddonBeforeRequire(path, root, {
        platform: 'darwin',
        arch: 'arm64',
        env: { NINEBIRD_ROOT_PUBKEY_HEX: pub },
      });
    save();
    expect(verify).not.toThrow();
    marker.files[0]!.sha256 = 'f'.repeat(64);
    save();
    expect(verify).toThrow(/Invalid install receipt/);
    marker.files[0]!.sha256 = sha256;
    releaseProof.manifest = Buffer.concat([raw, Buffer.from(' ')]).toString('base64');
    save();
    expect(verify).toThrow(/Invalid install receipt/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('校验握手后的宿主角色与能力，拒绝错角色和缺失 ABI', () => {
  const desktop = {
    apiVersion: 1,
    role: 'desktop' as const,
    authenticated: true,
    hostAuthorization: 'verified' as const,
    capabilities: ['desktop.all'],
  };
  const binding = { getHostCapabilities: () => desktop };
  expect(verifyHostCapabilities(binding, true)).toEqual(desktop);
  expect(() =>
    verifyHostCapabilities({ getHostCapabilities: () => ({ ...desktop, role: 'web' }) }, false),
  ).toThrow(/HOST_CONTRACT_MISMATCH/);
  const local = {
    apiVersion: 1,
    role: 'none' as const,
    authenticated: false,
    hostAuthorization: 'local' as const,
    capabilities: ['dev.local'],
  };
  expect(verifyHostCapabilities({ getHostCapabilities: () => local }, false)).toEqual(local);
  expect(() =>
    verifyHostCapabilities({ getHostCapabilities: () => ({ ...desktop, role: 'bot' }) }, true),
  ).toThrow(/HOST_CONTRACT_MISMATCH/);
  expect(() =>
    verifyHostCapabilities({ getHostCapabilities: () => ({ ...desktop, role: 'bot' }) }, false),
  ).toThrow(/HOST_CONTRACT_MISMATCH/);
  expect(() => verifyHostCapabilities({}, true)).toThrow(/HOST_CONTRACT_MISMATCH/);
  expect(verifyHostCapabilities({}, false)).toBeUndefined();
});

it('固定 Web 宿主路径优先于打包时被替换的 process.execPath', () => {
  const web = {
    apiVersion: 1,
    role: 'web' as const,
    authenticated: true,
    hostAuthorization: 'verified' as const,
    capabilities: ['web.all'],
  };
  const globals = globalThis as typeof globalThis & { __WEQ_FIXED_WEB_HOST__?: string };
  const previous = globals.__WEQ_FIXED_WEB_HOST__;
  try {
    globals.__WEQ_FIXED_WEB_HOST__ = '/opt/weq/weq-web';
    expect(verifyHostCapabilities({ getHostCapabilities: () => web }, true)).toEqual(web);
  } finally {
    if (previous === undefined) delete globals.__WEQ_FIXED_WEB_HOST__;
    else globals.__WEQ_FIXED_WEB_HOST__ = previous;
  }
});
