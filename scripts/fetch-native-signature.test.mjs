import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { ECDH, generateKeyPairSync, sign } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

test('远程清单必须有可信签名，按原始字节验签', async (t) => {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const { x, y } = publicKey.export({ format: 'jwk' });
  const point = Buffer.concat([
    Buffer.from([4]),
    Buffer.from(x, 'base64url'),
    Buffer.from(y, 'base64url'),
  ]);
  const pub = ECDH.convertKey(point, 'prime256v1', undefined, 'hex', 'compressed');
  const platform = `${process.platform}-${process.arch}`;
  const manifest = JSON.stringify({
    tag: 'fixture',
    platforms: { [platform]: { asset: 'fixture.node', size: 3, sha256: '0'.repeat(64) } },
  });
  const sig = sign('sha256', Buffer.from(`NBP-MANIFEST-SIG-V1:${manifest}`), {
    key: privateKey,
    dsaEncoding: 'ieee-p1363',
  }).toString('hex');
  let body = manifest;
  let sidecar;
  const server = createServer((req, res) => {
    if (req.url.endsWith('/manifest.json')) return res.end(body);
    if (sidecar && req.url.endsWith('/manifest.json.sig')) return res.end(sidecar);
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const root = await mkdtemp(join(tmpdir(), 'native-manifest-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const run = () =>
    promisify(execFile)(
      process.execPath,
      [
        fileURLToPath(new URL('./fetch-native.mjs', import.meta.url)),
        '--root',
        root,
        '--version',
        'fixture',
        '--dry-run',
        '--no-authorization',
      ],
      {
        env: {
          ...process.env,
          NO_PROXY: '127.0.0.1',
          NT_HELPER_RELEASE_BASE_URL: `http://127.0.0.1:${server.address().port}`,
          NINEBIRD_ROOT_PUBKEY_HEX: pub,
        },
      },
    );
  await assert.rejects(run(), /HTTP 404/);
  sidecar = `nbp-manifest-sig-v1:${pub}:${sig}`;
  assert.match((await run()).stdout, /nt_helper.node/);
  body += ' ';
  await assert.rejects(run(), /签名校验失败/);
});
