import { createHash, generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  signReleaseIndex,
  verifyReleaseIndex,
  type ReleaseIndex,
} from '../src/release_metadata.mjs';

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
function fixture(): ReleaseIndex {
  const text = JSON.stringify({ schemaVersion: 1 });
  return {
    schemaVersion: 1,
    kind: 'release-index',
    repository: 'weq-devs/WeQ',
    generatedAt: '2026-11-16T00:00:00Z',
    releases: [
      {
        tag: 'v2.7.2',
        version: '2.7.2',
        prerelease: false,
        publishedAt: '2026-11-15T00:00:00Z',
        assets: [
          {
            name: 'enhancement-packs-darwin-arm64.json',
            size: Buffer.byteLength(text),
            sha256: createHash('sha256').update(text).digest('hex'),
          },
        ],
        catalogs: { 'enhancement-packs-darwin-arm64.json': text },
      },
    ],
  };
}
describe('可经镜像传输的发布身份', () => {
  it('验签保留版本、文件身份及原始描述', () => {
    const index = fixture();
    expect(
      verifyReleaseIndex(signReleaseIndex(index, privatePem), index.repository, [publicPem]),
    ).toEqual(index);
  });
  it('拒绝修改正文、替换签名、错误来源和未知签名者', () => {
    const index = fixture();
    const signed = signReleaseIndex(index, privatePem);
    expect(() =>
      verifyReleaseIndex(
        { ...signed, payload: Buffer.from('{}').toString('base64') },
        index.repository,
        [publicPem],
      ),
    ).toThrow();
    expect(() =>
      verifyReleaseIndex(
        { ...signed, signature: Buffer.alloc(64).toString('base64') },
        index.repository,
        [publicPem],
      ),
    ).toThrow();
    expect(() => verifyReleaseIndex(signed, 'weq-devs/dress-resources', [publicPem])).toThrow();
    expect(() => verifyReleaseIndex(signed, 'evil/WeQ', [publicPem])).toThrow();
    expect(() => verifyReleaseIndex(signed, index.repository, [])).toThrow();
  });
  it('官方组织改名后双组织验签互通且拒绝第三方伪造组织', () => {
    const legacy = fixture();
    const signedLegacy = signReleaseIndex(legacy, privatePem);
    expect(verifyReleaseIndex(signedLegacy, 'DevvveQ/WeQ', [publicPem])).toEqual(legacy);

    const current: ReleaseIndex = { ...legacy, repository: 'DevvveQ/WeQ' };
    const signedCurrent = signReleaseIndex(current, privatePem);
    expect(verifyReleaseIndex(signedCurrent, 'weq-devs/WeQ', [publicPem])).toEqual(current);
    expect(verifyReleaseIndex(signedCurrent, 'DevvveQ/WeQ', [publicPem])).toEqual(current);
    expect(() => verifyReleaseIndex(signedCurrent, 'other-org/WeQ', [publicPem])).toThrow();
  });
  it('签名不能掩盖资产或摘要的格式错误', () => {
    for (const change of [
      (index: ReleaseIndex) => {
        index.releases[0]!.assets[0]!.sha256 = 'a'.repeat(64);
      },
      (index: ReleaseIndex) => {
        index.releases[0]!.assets.push(index.releases[0]!.assets[0]!);
      },
      (index: ReleaseIndex) => {
        index.releases[0]!.assets[0]!.name = '../file';
      },
      (index: ReleaseIndex) => {
        index.releases[0]!.summary = '不是\n单行摘要';
      },
    ]) {
      const index = fixture();
      change(index);
      expect(() => signReleaseIndex(index, privatePem)).toThrow();
    }
  });
});
