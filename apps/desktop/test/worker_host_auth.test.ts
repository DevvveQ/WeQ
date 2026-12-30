// @vitest-environment node
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { verifyP256Signature } from '@weq/native';
import { authenticateWorkerHost } from '../src/main/worker_host_auth';

describe('packaged worker host authentication', () => {
  it('signs the native challenge with an ephemeral P-256 key', () => {
    const nonce = randomBytes(32);
    let issued: Buffer | undefined;
    const binding = {
      getHostCapabilities: () => ({ role: 'worker' }),
      beginHostAuth(key: Buffer) {
        issued = key;
        return nonce;
      },
      authenticateHost(echo: Buffer, signature: Buffer) {
        return (
          !!issued &&
          echo.equals(nonce) &&
          verifyP256Signature(
            issued,
            Buffer.concat([Buffer.from('NBP-HOST-SESSION-V1:'), nonce, issued]),
            signature,
          )
        );
      },
    };
    expect(() => authenticateWorkerHost(binding)).not.toThrow();
  });

  it('keeps legacy bindings compatible and fails closed on refused or rejected auth', () => {
    expect(() => authenticateWorkerHost({})).not.toThrow();
    expect(() =>
      authenticateWorkerHost({ beginHostAuth: () => null, authenticateHost: () => true }),
    ).not.toThrow();
    expect(() =>
      authenticateWorkerHost({
        getHostCapabilities: () => ({ role: 'worker' }),
        beginHostAuth: () => null,
        authenticateHost: () => true,
      }),
    ).toThrow(/refused/);
    expect(() =>
      authenticateWorkerHost({
        beginHostAuth: () => Buffer.alloc(32),
        authenticateHost: () => false,
      }),
    ).toThrow(/failed/);
  });
});
