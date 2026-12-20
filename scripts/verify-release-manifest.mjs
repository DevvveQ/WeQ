import { ECDH, createPublicKey, verify as cryptoVerify } from 'node:crypto';
import releaseRoot from '../packages/native/src/release-root.json' with { type: 'json' };

/** 使用受信任的 P-256 公钥校验发布清单的原始字节。 */
export function verifyManifestSig(rawBytes, sigText, expectedPubHex = releaseRoot.compressedP256) {
  const trimmed = sigText.trim();
  const prefix = 'nbp-manifest-sig-v1:';
  if (!trimmed.startsWith(prefix)) return false;
  const fields = trimmed.slice(prefix.length).split(':');
  const [pubHex, sigHex] = fields;
  if (
    fields.length !== 2 ||
    !/^(02|03)[a-f0-9]{64}$/i.test(pubHex) ||
    !/^[a-f0-9]{128}$/i.test(sigHex)
  )
    return false;
  if (pubHex.toLowerCase() !== expectedPubHex.toLowerCase()) return false;
  const uncompressed = ECDH.convertKey(
    Buffer.from(pubHex, 'hex'),
    'prime256v1',
    undefined,
    undefined,
    'uncompressed',
  );
  const pubKey = createPublicKey({
    key: {
      kty: 'EC',
      crv: 'P-256',
      x: uncompressed.subarray(1, 33).toString('base64url'),
      y: uncompressed.subarray(33, 65).toString('base64url'),
    },
    format: 'jwk',
  });
  const payload = Buffer.concat([Buffer.from('NBP-MANIFEST-SIG-V1:', 'utf8'), rawBytes]);
  return cryptoVerify(
    'sha256',
    payload,
    { key: pubKey, dsaEncoding: 'ieee-p1363' },
    Buffer.from(sigHex, 'hex'),
  );
}
