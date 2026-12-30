import { ECDH, generateKeyPairSync, sign } from 'node:crypto';

export interface WorkerHostAuthBinding {
  beginHostAuth?(publicKey: Buffer): Buffer | null;
  authenticateHost?(nonce: Buffer, signature: Buffer): boolean;
  getHostCapabilities?(): { role?: string } | undefined;
}

/**
 * 固定打包离线 worker 的进程内握手。
 *
 * 只使用原生 `beginHostAuth/authenticateHost` 的挑战应答，不读取父进程认证、
 * 环境变量或脚本自报角色；原生侧仍会独立核对 desktop 证明、固定 worker 入口与
 * 已签名 app.asar 内容。旧原生没有握手接口时保持兼容，由具体受保护调用自行拒绝。
 */
export function authenticateWorkerHost(binding: WorkerHostAuthBinding): void {
  if (
    typeof binding.beginHostAuth !== 'function' ||
    typeof binding.authenticateHost !== 'function'
  ) {
    return;
  }
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-65);
  const key = ECDH.convertKey(raw, 'prime256v1', undefined, undefined, 'compressed') as Buffer;
  const nonce = binding.beginHostAuth(key);
  if (nonce == null) {
    if (binding.getHostCapabilities?.()?.role === 'worker') {
      throw new Error('Native worker host authentication refused');
    }
    return;
  }
  if (!Buffer.isBuffer(nonce) || nonce.length !== 32) {
    throw new Error('Native worker host authentication refused');
  }
  const signature = sign(
    'sha256',
    Buffer.concat([Buffer.from('NBP-HOST-SESSION-V1:'), nonce, key]),
    { key: privateKey, dsaEncoding: 'ieee-p1363' },
  );
  if (!binding.authenticateHost(nonce, signature)) {
    throw new Error('Native worker host authentication failed');
  }
}
