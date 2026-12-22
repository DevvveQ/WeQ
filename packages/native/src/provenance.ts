/**
 * Pre-`require()` Native Binary Provenance, Containment & `.nbp_sec` Seal Verifier.
 *
 * Ensures an untrusted or modified `nt_helper.node` is NEVER passed to `dlopen` /
 * `LoadLibrary` (which would execute `.init_array` / `DllMain` immediately).
 */

import {
  ECDH,
  createHash,
  createPublicKey,
  timingSafeEqual,
  verify as cryptoVerify,
} from 'node:crypto';
import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import releaseRoot from './release-root.json';
import { InitStatus } from './types';

/** Official NineBirdProtect P-256 compressed SEC1 root public key (hex). */
export const NINEBIRD_ROOT_PUBKEY_HEX = releaseRoot.compressedP256;

const SEAL_LOCATOR_MAGIC = Buffer.from([
  0x9b, 0x4e, 0x17, 0xc3, 0x5a, 0xe2, 0x81, 0x3d, 0x6f, 0x09, 0xb4, 0x72, 0xd8, 0x2c, 0xf1, 0x65,
]);
const SEAL_SLOT_SIZE = 1024;
const SEAL_CHUNKS = 16;
const SEAL_FLAG_ACTIVE = 1;

const DANGEROUS_NODE_OPTION_TOKENS = new Set([
  '-r',
  '--require',
  '--import',
  '--loader',
  '--experimental-loader',
  '--inspect',
  '--inspect-brk',
  '--inspect-port',
]);

/** Detect whether we are executing inside a packaged Electron application bundle. */
export function isPackagedElectronRuntime(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.WEQ_FORCE_PACKAGED_PROVENANCE === '1') return true;
  const proc = process as NodeJS.Process & { resourcesPath?: string; defaultApp?: boolean };
  if (!proc.resourcesPath || proc.defaultApp) return false;
  return existsSync(join(proc.resourcesPath, 'app.asar'));
}

/** Reject dangerous JS-layer runtime injection (`NODE_OPTIONS="-r hook.js"`) in packaged runs. */
export function assertCleanHostEnvironment(env: NodeJS.ProcessEnv = process.env): void {
  if (!isPackagedElectronRuntime(env)) return;
  const nodeOpts = env.NODE_OPTIONS;
  if (nodeOpts && nodeOpts.trim().length > 0) {
    for (const token of nodeOpts.split(/[\s="']+/).filter(Boolean)) {
      if (DANGEROUS_NODE_OPTION_TOKENS.has(token.toLowerCase())) {
        throw new Error(
          `nt_helper initialization failed: [${InitStatus.Tampered}] Unsafe NODE_OPTIONS injection rejected`,
        );
      }
    }
  }
}

/**
 * In packaged Electron runs, `WEQ_NATIVE_DIR` is legitimately passed by WeQ's main
 * process to its own `ELECTRON_RUN_AS_NODE=1` background workers, so we allow it
 * ONLY when its canonical realpath resides strictly within the packaged app install root.
 */
export function validateNativeDirOverride(
  overridePath: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (!existsSync(overridePath)) {
    throw new Error(`WEQ_NATIVE_DIR points at non-existent directory: ${overridePath}`);
  }
  if (!isPackagedElectronRuntime(env)) {
    return overridePath;
  }
  const proc = process as NodeJS.Process & { resourcesPath?: string };
  const resourcesReal =
    proc.resourcesPath && existsSync(proc.resourcesPath) ? realpathSync(proc.resourcesPath) : null;
  const appRootReal = resourcesReal ? dirname(resourcesReal) : null;
  const targetReal = realpathSync(overridePath);

  if (!appRootReal || !isSubPath(appRootReal, targetReal)) {
    throw new Error(
      `nt_helper initialization failed: [${InitStatus.Tampered}] WEQ_NATIVE_DIR points outside packaged application root`,
    );
  }
  return targetReal;
}

function isSubPath(rootDir: string, candidate: string): boolean {
  const rel = relative(resolve(rootDir), resolve(candidate));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** Verify P-256 ECDSA signature using a 33-byte compressed SEC1 public key & 64-byte IEEE-P1363 `(r||s)` signature. */
export function verifyP256Signature(
  compressedSec1Pubkey: Buffer,
  message: Buffer,
  sig64: Buffer,
): boolean {
  try {
    if (compressedSec1Pubkey.length !== 33 || sig64.length !== 64) return false;
    const uncompressed = ECDH.convertKey(
      compressedSec1Pubkey,
      'prime256v1',
      undefined,
      undefined,
      'uncompressed',
    ) as Buffer;
    if (uncompressed.length !== 65 || uncompressed[0] !== 0x04) return false;
    const x = uncompressed.subarray(1, 33).toString('base64url');
    const y = uncompressed.subarray(33, 65).toString('base64url');
    const pubKey = createPublicKey({
      key: { kty: 'EC', crv: 'P-256', x, y },
      format: 'jwk',
    });
    return cryptoVerify('sha256', message, { key: pubKey, dsaEncoding: 'ieee-p1363' }, sig64);
  } catch {
    return false;
  }
}

/** Verify a `manifest.json.sig` detached P-256 signature (`nbp-manifest-sig-v1:<pub_hex>:<sig_hex>`). */
export function verifyManifestSignatureBuffer(
  manifestBytes: Buffer,
  sigText: string,
  expectedPubkeyHex: string = NINEBIRD_ROOT_PUBKEY_HEX,
): boolean {
  const trimmed = sigText.trim();
  const prefix = 'nbp-manifest-sig-v1:';
  if (!trimmed.startsWith(prefix)) return false;
  const parts = trimmed.slice(prefix.length).split(':');
  if (parts.length !== 2) return false;
  const [pubHex, sigHex] = parts;
  if (!pubHex || !sigHex || !/^[a-f0-9]{128}$/i.test(sigHex)) return false;
  if (
    !/^(02|03)[a-f0-9]{64}$/i.test(expectedPubkeyHex) ||
    pubHex.toLowerCase() !== expectedPubkeyHex.toLowerCase()
  ) {
    return false;
  }
  const pubBuf = Buffer.from(pubHex, 'hex');
  const sigBuf = Buffer.from(sigHex, 'hex');
  const payload = Buffer.concat([Buffer.from('NBP-MANIFEST-SIG-V1:', 'utf8'), manifestBytes]);
  return verifyP256Signature(pubBuf, payload, sigBuf);
}

/** Locate executable `.text` file offset & size matching `ninebird_core::seal::locate_executable_text`. */
function locateExecutableTextFileSpan(data: Buffer): { fileOffset: number; size: number } | null {
  if (data.length < 64) return null;
  const magicLe = data.readUInt32LE(0);

  // 1. Mach-O 64-bit LE (0xFEEDFACF)
  if (magicLe === 0xfeedfacf) {
    const ncmds = data.readUInt32LE(16);
    const sizeofcmds = data.readUInt32LE(20);
    if (data.length < 32 + sizeofcmds) return null;
    let cursor = 32;
    for (let i = 0; i < ncmds; i++) {
      if (cursor + 8 > data.length) return null;
      const cmd = data.readUInt32LE(cursor);
      const cmdsize = data.readUInt32LE(cursor + 4);
      if (cmdsize < 8 || cursor + cmdsize > data.length) return null;
      if (cmd === 0x19 && cmdsize >= 72) {
        const segname = trimNulAscii(data.subarray(cursor + 8, cursor + 24));
        if (segname === '__TEXT') {
          const nsects = data.readUInt32LE(cursor + 64);
          let sectOff = cursor + 72;
          for (let s = 0; s < nsects; s++) {
            if (sectOff + 80 > cursor + cmdsize) break;
            const sectname = trimNulAscii(data.subarray(sectOff, sectOff + 16));
            if (sectname === '__text') {
              const size = Number(data.readBigUInt64LE(sectOff + 40));
              const offset = data.readUInt32LE(sectOff + 48);
              return { fileOffset: offset, size };
            }
            sectOff += 80;
          }
        }
      }
      cursor += cmdsize;
    }
    return null;
  }

  // 2. ELF 64-bit LE
  if (
    data[0] === 0x7f &&
    data[1] === 0x45 &&
    data[2] === 0x4c &&
    data[3] === 0x46 &&
    data[4] === 2 &&
    data[5] === 1
  ) {
    const phoff = Number(data.readBigUInt64LE(32));
    const phentsize = data.readUInt16LE(54);
    const phnum = data.readUInt16LE(56);
    const tableEnd = phoff + phentsize * phnum;
    if (phentsize < 56 || phnum === 0 || tableEnd > data.length) return null;
    for (let i = 0; i < phnum; i++) {
      const p = phoff + i * phentsize;
      const pType = data.readUInt32LE(p);
      const pFlags = data.readUInt32LE(p + 4);
      if (pType === 1 && (pFlags & 1) !== 0 && (pFlags & 2) === 0) {
        let fileOff = Number(data.readBigUInt64LE(p + 8));
        let size = Number(data.readBigUInt64LE(p + 32));
        if (fileOff === 0 && tableEnd < size) {
          fileOff += tableEnd;
          size -= tableEnd;
        }
        return size > 0 ? { fileOffset: fileOff, size } : null;
      }
    }
    return null;
  }

  // 3. Windows PE32+ ("MZ")
  if (data[0] === 0x4d && data[1] === 0x5a) {
    const peOff = data.readUInt32LE(0x3c);
    if (
      peOff + 24 > data.length ||
      data.subarray(peOff, peOff + 4).toString('ascii') !== 'PE\0\0'
    ) {
      return null;
    }
    const numSections = data.readUInt16LE(peOff + 6);
    const optSize = data.readUInt16LE(peOff + 20);
    const sectTable = peOff + 24 + optSize;
    if (sectTable + numSections * 40 > data.length) return null;
    for (let i = 0; i < numSections; i++) {
      const s = sectTable + i * 40;
      const name = trimNulAscii(data.subarray(s, s + 8));
      const chars = data.readUInt32LE(s + 36);
      if (name === '.text' || ((chars & 0x20000000) !== 0 && (chars & 0x80000000) === 0)) {
        const vsize = data.readUInt32LE(s + 8);
        const rsize = data.readUInt32LE(s + 16);
        const rptr = data.readUInt32LE(s + 20);
        const eff = vsize > 0 ? Math.min(vsize, rsize) : rsize;
        if (eff > 0) return { fileOffset: rptr, size: eff };
      }
    }
  }
  return null;
}

function trimNulAscii(buf: Buffer): string {
  const zero = buf.indexOf(0);
  return (zero >= 0 ? buf.subarray(0, zero) : buf).toString('ascii');
}

/** Verify embedded `.nbp_sec` seal signature & `.text` Merkle root if active on the binary. */
export function verifyEmbeddedNbpSeal(
  binary: Buffer,
  expectedPubkeyHex: string = NINEBIRD_ROOT_PUBKEY_HEX,
): { active: boolean; valid: boolean; reason?: string } {
  let slotOff = -1;
  let searchFrom = 0;
  while (searchFrom < binary.length) {
    const idx = binary.indexOf(SEAL_LOCATOR_MAGIC, searchFrom);
    if (idx < 0) break;
    if (idx + SEAL_SLOT_SIZE <= binary.length && binary.readUInt32LE(idx + 16) === 1) {
      if (slotOff >= 0) {
        return { active: true, valid: false, reason: 'ambiguous .nbp_sec seal slots' };
      }
      slotOff = idx;
    }
    searchFrom = idx + 1;
  }
  if (slotOff < 0) {
    return { active: false, valid: true };
  }

  const slot = binary.subarray(slotOff, slotOff + SEAL_SLOT_SIZE);
  const flags = slot.readUInt32LE(20);
  if ((flags & SEAL_FLAG_ACTIVE) === 0) {
    return { active: false, valid: true };
  }

  const textSize = Number(slot.readBigUInt64LE(48));
  const merkleRoot = slot.subarray(56, 88);
  const chunkHashesBuf = slot.subarray(88, 600);
  const pubkey = slot.subarray(600, 633);
  const sig64 = slot.subarray(633, 697);

  if (!/^(02|03)[a-f0-9]{64}$/i.test(expectedPubkeyHex)) {
    return { active: true, valid: false, reason: 'missing trusted seal key' };
  }
  if (!timingSafeEqual(pubkey, Buffer.from(expectedPubkeyHex, 'hex'))) {
    return { active: true, valid: false, reason: '.nbp_sec public key mismatch' };
  }

  // Reconstruct 96-byte signing transcript matching `ParsedSealBlock::signing_transcript`
  const transcript = Buffer.alloc(96);
  Buffer.from('NBP-SEAL-SIG-V01', 'ascii').copy(transcript, 0);
  slot.subarray(20, 56).copy(transcript, 16); // flags(4) + build_ts(8) + validity(8) + rva(8) + size(8)
  merkleRoot.copy(transcript, 52);
  const chunkFold = createHash('sha256').update(chunkHashesBuf).digest();
  chunkFold.subarray(0, 12).copy(transcript, 84);

  if (!verifyP256Signature(pubkey, transcript, sig64)) {
    return { active: true, valid: false, reason: '.nbp_sec ECDSA signature invalid' };
  }

  // Verify live `.text` bytes on disk match the signed 16-chunk Merkle root!
  const span = locateExecutableTextFileSpan(binary);
  if (!span || span.size !== textSize || span.fileOffset + span.size > binary.length) {
    return { active: true, valid: false, reason: '.text section span mismatch' };
  }
  const textSlice = binary.subarray(span.fileOffset, span.fileOffset + span.size);
  const rootHasher = createHash('sha256');
  rootHasher.update(Buffer.from('NBP-TEXT-MERKLE-V1', 'ascii'));
  const lenBuf = Buffer.alloc(8);
  lenBuf.writeBigUInt64LE(BigInt(textSlice.length), 0);
  rootHasher.update(lenBuf);

  for (let idx = 0; idx < SEAL_CHUNKS; idx++) {
    const start = Math.floor((textSlice.length * idx) / SEAL_CHUNKS);
    const end = Math.max(start, Math.floor((textSlice.length * (idx + 1)) / SEAL_CHUNKS));
    const ch = createHash('sha256')
      .update(Buffer.from([0xa5, idx]))
      .update(textSlice.subarray(start, end))
      .digest();
    const recorded = chunkHashesBuf.subarray(idx * 32, (idx + 1) * 32);
    if (!timingSafeEqual(ch, recorded)) {
      return { active: true, valid: false, reason: `.text chunk ${idx} tampered` };
    }
    rootHasher.update(ch);
  }
  const computedRoot = rootHasher.digest();
  if (!timingSafeEqual(computedRoot, merkleRoot)) {
    return { active: true, valid: false, reason: '.text Merkle root tampered' };
  }

  return { active: true, valid: true };
}

function checkPlatformMagic(header: Buffer, platform: NodeJS.Platform): boolean {
  if (header.length < 16) return false;
  if (platform === 'win32') {
    return header[0] === 0x4d && header[1] === 0x5a; // "MZ"
  }
  if (platform === 'linux') {
    return header[0] === 0x7f && header[1] === 0x45 && header[2] === 0x4c && header[3] === 0x46; // "\x7FELF"
  }
  if (platform === 'darwin') {
    const m = header.readUInt32LE(0);
    return m === 0xfeedfacf || m === 0xbebafeca || m === 0xcafebabe;
  }
  return false;
}

function readPinnedSha256(file: string, platform: string, arch: string): string | undefined {
  if (!existsSync(file)) return undefined;
  const pin = JSON.parse(readFileSync(file, 'utf8'));
  const sha = pin.platforms?.[`${platform}-${arch}`]?.sha256;
  return typeof sha === 'string' && /^[a-f0-9]{64}$/i.test(sha) ? sha.toLowerCase() : undefined;
}

// Installation time and local cache metadata can change. Only a digest contained
// in the original signed release bytes can authenticate an installed addon.
function installedSha256(
  nativeRoot: string,
  platform: string,
  arch: string,
  pubkey: string,
): string | undefined {
  const path = join(nativeRoot, '.installed.json');
  if (!existsSync(path)) return undefined;
  const marker = JSON.parse(readFileSync(path, 'utf8'));
  if (!Object.hasOwn(marker, 'releaseProof')) return undefined;
  const fail = () =>
    new Error(`nt_helper initialization failed: [${InitStatus.Tampered}] Invalid install receipt`);
  const proof = marker.releaseProof;
  if (typeof proof?.manifest !== 'string' || typeof proof.signature !== 'string') throw fail();
  const raw = Buffer.from(proof.manifest, 'base64');
  if (!verifyManifestSignatureBuffer(raw, proof.signature, pubkey)) throw fail();
  const manifest = JSON.parse(raw.toString('utf8'));
  const signed = manifest.platforms?.[`${platform}-${arch}`]?.sha256;
  const expectedPath = `native/${platform}/${arch}/nt_helper.node`;
  const entries = Array.isArray(marker.files)
    ? marker.files.filter(
        (entry: { path?: string }) =>
          typeof entry?.path === 'string' && entry.path.replaceAll('\\', '/') === expectedPath,
      )
    : [];
  if (
    marker.tag !== manifest.tag ||
    marker.commit !== manifest.commit ||
    typeof signed !== 'string' ||
    !/^[a-f0-9]{64}$/i.test(signed) ||
    entries.length !== 1 ||
    entries[0].sha256 !== signed
  )
    throw fail();
  return signed.toLowerCase();
}

function localDevBuildSha256(
  nativeRoot: string,
  platform: string,
  arch: string,
): string | undefined {
  const path = join(nativeRoot, '.installed.json');
  if (!existsSync(path)) return undefined;
  const marker = JSON.parse(readFileSync(path, 'utf8'));
  if (
    marker?.localBuild?.isDev !== true ||
    marker?.localBuild?.platform !== `${platform}-${arch}`
  ) {
    return undefined;
  }
  const expectedPath = `native/${platform}/${arch}/nt_helper.node`;
  const entries = Array.isArray(marker.files)
    ? marker.files.filter(
        (entry: { path?: string }) =>
          typeof entry?.path === 'string' && entry.path.replaceAll('\\', '/') === expectedPath,
      )
    : [];
  const sha = entries.length === 1 ? entries[0]?.sha256 : undefined;
  return typeof sha === 'string' && /^[a-f0-9]{64}$/i.test(sha) ? sha.toLowerCase() : undefined;
}

/**
 * Full pre-`require()` provenance & integrity check on `nt_helper.node`.
 * Throws with `[InitStatus.Damaged]` or `[InitStatus.Tampered]` BEFORE `dlopen`
 * can execute a single instruction of a corrupt or malicious addon.
 */
export function verifyAddonBeforeRequire(
  ntHelperPath: string,
  nativeRoot: string,
  opts: {
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    arch?: string;
    expectedPubkeyHex?: string;
  } = {},
): { sealActive: boolean } {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const packaged = isPackagedElectronRuntime(env);

  assertCleanHostEnvironment(env);

  const st = lstatSync(ntHelperPath);
  if (!st.isFile()) {
    throw new Error(
      `nt_helper initialization failed: [${InitStatus.Tampered}] Addon must be a regular file, not a symlink`,
    );
  }
  if (st.size < 256) {
    throw new Error(
      `nt_helper initialization failed: [${InitStatus.Damaged}] Binary file damaged (truncated)`,
    );
  }

  // Read file once via single file descriptor to avoid TOCTOU between header, seal, and SHA-256 checks.
  const fd = openSync(ntHelperPath, 'r');
  let binary: Buffer;
  try {
    binary = Buffer.allocUnsafe(st.size);
    const bytesRead = readSync(fd, binary, 0, st.size, 0);
    if (bytesRead !== st.size) {
      throw new Error(
        `nt_helper initialization failed: [${InitStatus.Damaged}] Short read while verifying native binary`,
      );
    }
  } finally {
    closeSync(fd);
  }

  if (!checkPlatformMagic(binary, platform)) {
    throw new Error(
      `nt_helper initialization failed: [${InitStatus.Damaged}] Invalid executable header magic for ${platform}`,
    );
  }

  // 1. Verify embedded NineBirdProtect `.nbp_sec` P-256 ECDSA seal & `.text` Merkle tree if active
  const pubkeyHex =
    opts.expectedPubkeyHex ??
    (packaged
      ? NINEBIRD_ROOT_PUBKEY_HEX
      : env.NINEBIRD_ROOT_PUBKEY_HEX?.trim() || NINEBIRD_ROOT_PUBKEY_HEX);
  const sealVerdict = verifyEmbeddedNbpSeal(binary, pubkeyHex);
  if (sealVerdict.active && !sealVerdict.valid) {
    throw new Error(
      `nt_helper initialization failed: [${InitStatus.Tampered}] Binary seal verification failed: ${sealVerdict.reason}`,
    );
  }

  const localDev = packaged ? undefined : localDevBuildSha256(nativeRoot, platform, arch);
  const receipt = localDev ? undefined : installedSha256(nativeRoot, platform, arch, pubkeyHex);
  const pin = packaged
    ? resolvePackagedPinnedSha256(platform, arch)
    : localDev
      ? undefined
      : readPinnedSha256(join(nativeRoot, 'pinned.json'), platform, arch);
  if (packaged && pin && receipt && pin !== receipt)
    throw new Error(
      `nt_helper initialization failed: [${InitStatus.Tampered}] Install receipt conflicts with pinned hash`,
    );
  const expected = localDev ?? receipt ?? pin;
  // macOS 打包签名（@electron/osx-sign）会改写 Mach-O 的 LC_CODE_SIGNATURE 导致整文件 SHA-256 变化，
  // 但不会修改 __TEXT,__text 与 __DATA,__nbp_sec；打包态已通过 .nbp_sec ECDSA + Merkle 校验的 macOS 产物跳过整文件哈希比对。
  const skipWholeFileShaForSignedMacSeal =
    packaged && platform === 'darwin' && sealVerdict.active && sealVerdict.valid;
  if (expected && !skipWholeFileShaForSignedMacSeal) {
    const actualSha = createHash('sha256').update(binary).digest('hex');
    if (actualSha !== expected) {
      throw new Error(
        `nt_helper initialization failed: [${InitStatus.Tampered}] Binary SHA-256 mismatch against native manifest`,
      );
    }
  } else if (!expected && !sealVerdict.active) {
    throw new Error(
      `nt_helper initialization failed: [${InitStatus.Tampered}] Missing trusted native hash or seal`,
    );
  }
  return { sealActive: sealVerdict.active };
}

function resolvePackagedPinnedSha256(platform: string, arch: string): string | null {
  const proc = process as NodeJS.Process & { resourcesPath?: string };
  if (!proc.resourcesPath) return null;
  return readPinnedSha256(join(proc.resourcesPath, 'native-pinned.json'), platform, arch) ?? null;
}
