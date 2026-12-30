/**
 * compat 固定宿主的独立证明实现（与 F 的固定宿主脚本接口保持同名同语义）。
 *
 * 证明域与产物名由 E/API.md 固定：`WEQ-COMPAT-HOST-V1:` +
 * SHA-256(整个可执行文件)。签名覆盖原始 32 字节摘要，不是 hex 文本。
 * 不修改共享的 host-proof.mjs，避免和 F/release 改动冲突。
 */
import { createHash, sign, verify } from 'node:crypto';
import { closeSync, lstatSync, openSync, readFileSync, readSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  COMPAT_PROOF_DOMAIN,
  COMPAT_PROOF_FILE,
  compatHostName as hostNameForPlatform,
} from './compat-contract.mjs';
import keys from '../packages/network/src/release_keys.json' with { type: 'json' };

export { COMPAT_PROOF_DOMAIN, COMPAT_PROOF_FILE };
export function compatHostName(platform = process.platform) {
  return hostNameForPlatform(platform);
}

function assertRegularFile(path, label) {
  let entry;
  try {
    entry = lstatSync(path);
  } catch (error) {
    if (error?.code === 'ENOENT') throw new Error(`${label}缺失`);
    throw error;
  }
  if (!entry.isFile() || entry.isSymbolicLink()) throw new Error(`${label}必须是普通文件`);
  return entry;
}

function digestFile(file) {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(256 * 1024);
  const fd = openSync(file, 'r');
  try {
    for (;;) {
      const n = readSync(fd, buffer);
      if (!n) return hash.digest();
      hash.update(buffer.subarray(0, n));
    }
  } finally {
    closeSync(fd);
  }
}

function assertRole(role) {
  if (role !== 'compat') throw new Error('未知宿主类型');
}

export function hostMessage(root, role = 'compat', platform = process.platform) {
  assertRole(role);
  const image = join(root, compatHostName(platform));
  assertRegularFile(image, 'compat 宿主可执行文件');
  return Buffer.concat([Buffer.from(COMPAT_PROOF_DOMAIN, 'utf8'), digestFile(image)]);
}

export function signHost(root, role, privateKey, publicKeys = keys, platform = process.platform) {
  assertRole(role);
  if (!privateKey) throw new Error('缺少宿主签名密钥');
  const message = hostMessage(root, role, platform);
  const proof = sign(null, message, privateKey);
  if (proof.length !== 64 || !publicKeys.some((key) => verify(null, message, key, proof)))
    throw new Error('宿主签名密钥与客户端公钥不匹配');
  writeFileSync(join(root, COMPAT_PROOF_FILE), proof, { mode: 0o644 });
  return proof;
}

export function verifyHost(root, role = 'compat', publicKeys = keys, platform = process.platform) {
  assertRole(role);
  const image = join(root, compatHostName(platform));
  const proofPath = join(root, COMPAT_PROOF_FILE);
  assertRegularFile(image, 'compat 宿主可执行文件');
  const proofEntry = assertRegularFile(proofPath, 'compat 宿主证明文件');
  if (proofEntry.size !== 64 || proofEntry.size === 0) throw new Error('宿主签名验证失败');
  const proof = readFileSync(proofPath);
  if (proof.length !== 64) throw new Error('宿主签名验证失败');
  const message = hostMessage(root, role, platform);
  if (!publicKeys.some((key) => verify(null, message, key, proof)))
    throw new Error('宿主签名验证失败');
  return true;
}

/** 对内存中的镜像与证明做同一域校验，供固定 checker 在启动时自验。 */
export function verifyHostBytes({ image, proof, publicKeys = keys, role = 'compat' }) {
  assertRole(role);
  if (!Buffer.isBuffer(image) || !Buffer.isBuffer(proof) || proof.length !== 64) return false;
  const message = Buffer.concat([
    Buffer.from(COMPAT_PROOF_DOMAIN, 'utf8'),
    createHash('sha256').update(image).digest(),
  ]);
  return publicKeys.some((key) => verify(null, message, key, proof));
}

export function sha256File(file) {
  return digestFile(file).toString('hex');
}
