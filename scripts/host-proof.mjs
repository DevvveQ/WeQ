import { createHash, sign, verify } from 'node:crypto';
import { closeSync, lstatSync, openSync, readSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import keys from '../packages/network/src/release_keys.json' with { type: 'json' };

export const webHostName = process.platform === 'win32' ? 'weq-web.exe' : 'weq-web';
export const botHostName = process.platform === 'win32' ? 'weq-bot.exe' : 'weq-bot';

function hostName(role) {
  if (role === 'web') return webHostName;
  if (role === 'bot') return botHostName;
  if (role === 'desktop') return process.platform === 'win32' ? 'weQ.exe' : 'weq';
  throw new Error('未知宿主类型');
}

function regularFile(path, label) {
  const stat = lstatSync(path);
  if (!stat.isFile()) throw new Error(`${label}必须是普通文件`);
  return path;
}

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
    return Buffer.concat([
      Buffer.from('WEQ-WEB-HOST-V1:'),
      digest(regularFile(join(root, webHostName), 'Web 可执行文件')),
    ]);
  if (role === 'bot')
    return Buffer.concat([
      Buffer.from('WEQ-BOT-HOST-V1:'),
      digest(regularFile(join(root, botHostName), 'Bot 可执行文件')),
    ]);
  if (role !== 'desktop') throw new Error('未知宿主类型');
  return Buffer.concat([
    Buffer.from('WEQ-DESKTOP-HOST-V1:'),
    digest(regularFile(join(root, hostName('desktop')), '桌面可执行文件')),
    digest(regularFile(join(root, 'resources/app.asar'), 'app.asar')),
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
  const proof = readFileSync(regularFile(join(root, `weq-${role}.sig`), '宿主证明文件'));
  const message = hostMessage(root, role);
  if (proof.length !== 64 || !publicKeys.some((key) => verify(null, message, key, proof)))
    throw new Error('宿主签名验证失败');
}
