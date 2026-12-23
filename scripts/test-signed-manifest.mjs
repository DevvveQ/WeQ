// Ephemeral signer for offline installer fixtures.
import { ECDH, generateKeyPairSync, sign } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const { x, y } = publicKey.export({ format: 'jwk' });
const point = Buffer.concat([
  Buffer.from([4]),
  Buffer.from(x, 'base64url'),
  Buffer.from(y, 'base64url'),
]);
const pin = ECDH.convertKey(point, 'prime256v1', undefined, 'hex', 'compressed');
export const signedFixtureEnv = { ...process.env, NINEBIRD_ROOT_PUBKEY_HEX: pin };

export async function writeSignedManifest(directory, manifest) {
  const bytes = Buffer.from(JSON.stringify(manifest));
  const signature = sign('sha256', Buffer.concat([Buffer.from('NBP-MANIFEST-SIG-V1:'), bytes]), {
    key: privateKey,
    dsaEncoding: 'ieee-p1363',
  });
  await writeFile(join(directory, 'manifest.json'), bytes);
  const sidecar = `nbp-manifest-sig-v1:${pin}:${signature.toString('hex')}\n`;
  await writeFile(join(directory, 'manifest.json.sig'), sidecar);
  return { manifest: bytes.toString('base64'), signature: sidecar };
}
