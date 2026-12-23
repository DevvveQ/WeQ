import { createHash, sign, verify } from 'node:crypto';
import { closeSync, openSync, readSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import keys from '../packages/network/src/release_keys.json' with { type: 'json' };

export const webHostName = process.platform === 'win32' ? 'weq-web.exe' : 'weq-web';

function digest(file) {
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

// 与 ninebird-sensor 的 signed_host.rs 保持一致，不接受任意待签消息。
export function hostMessage(root, role) {
  if (role === 'web')
    return Buffer.concat([Buffer.from('WEQ-WEB-HOST-V1:'), digest(join(root, webHostName))]);
  if (role !== 'desktop') throw new Error('未知宿主类型');
  return Buffer.concat([
    Buffer.from('WEQ-DESKTOP-HOST-V1:'),
    digest(join(root, process.platform === 'win32' ? 'weQ.exe' : 'weq')),
    digest(join(root, 'resources/app.asar')),
  ]);
}

export function signHost(root, role, privateKey, publicKeys = keys) {
  if (!privateKey) throw new Error('缺少宿主签名密钥');
  const message = hostMessage(root, role);
  const proof = sign(null, message, privateKey);
  if (proof.length !== 64 || !publicKeys.some((key) => verify(null, message, key, proof)))
    throw new Error('宿主签名密钥与客户端公钥不匹配');
  writeFileSync(join(root, `weq-${role}.sig`), proof);
}

export function verifyHost(root, role, publicKeys = keys) {
  const proof = readFileSync(join(root, `weq-${role}.sig`));
  const message = hostMessage(root, role);
  if (proof.length !== 64 || !publicKeys.some((key) => verify(null, message, key, proof)))
    throw new Error('宿主签名验证失败');
}
