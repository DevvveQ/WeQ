import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AccountSession } from '@weq/account';
import { afterEach, describe, expect, it } from 'vitest';
import { AccountConfigService } from '../src/account/user_config';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'weq-account-config-meta-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('AccountConfigService anti-risk metadata setters', () => {
  it('writes pid/timestamp metadata and clears packetSequence cleanly', () => {
    const appDataRoot = makeTempDir();
    const session = {
      context: { uin: '10001', dbKey: '', algos: {} },
    } as unknown as AccountSession;
    const service = new AccountConfigService(session, appDataRoot);
    service.save({ dataDir: '/fixture/data' });

    service.setRkeys([{ rkey: '&rkey=abc', type: 10, ttlSeconds: 3600, createTime: 100 }], 42);
    service.setClientKey(
      { clientKey: 'ck', keyIndex: '1', ttlSeconds: 1800, fetchedAt: 200_000 },
      42,
    );
    service.setHomeDress(
      { widgetUrl: 'w', cardUrl: '', cardVideoUrl: '', screenUrl: '', tags: [] },
      300_000,
      42,
    );
    service.setVipInfo({ tier: 'svip', year: true, level: 8 }, 400_000, 42);
    service.setPacketSequence({ pid: 42, last: 12345, updatedAt: 500_000 });

    const rec = service.getRecord();
    expect(rec?.rkeyPid).toBe(42);
    expect(rec?.clientKeyPid).toBe(42);
    expect(rec?.homeDressCheckedAt).toBe(300_000);
    expect(rec?.homeDressCheckedPid).toBe(42);
    expect(rec?.vipCheckedAt).toBe(400_000);
    expect(rec?.vipCheckedPid).toBe(42);
    expect(rec?.packetSequence).toEqual({ pid: 42, last: 12345, updatedAt: 500_000 });

    service.setPacketSequence(undefined);
    expect(service.getRecord()?.packetSequence).toBeUndefined();

    const filePath = join(appDataRoot, 'config', 'accounts', `${service.getConfigId()}.json`);
    const raw = JSON.parse(readFileSync(filePath, 'utf-8')) as Record<string, unknown>;
    expect('packetSequence' in raw).toBe(false);
  });
});
