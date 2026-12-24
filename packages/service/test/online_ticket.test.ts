import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { encode, RequestDecryptKey } from '@weqbot/protocol';
import type { NtHelperBinding } from '@weq/native';
import {
  requestDecryptKeyFromInstance,
  requestDecryptKeyForLegacySeal,
} from '../src/account/online_ticket';

describe('requestDecryptKeyFromInstance', () => {
  it('reads the header salt at 0x2f..0xaf and sends OIDB 0xCDE_2', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'weq-ticket-'));
    const dbPath = join(dir, 'nt_msg.db');
    try {
      const salt = 'a1'.repeat(64);
      const header = Buffer.alloc(0xaf);
      header.write(salt, 0x2f, 'ascii');
      writeFileSync(dbPath, header);

      const sent: unknown[] = [];
      const nt = {
        sendOidbPacket: async (
          pid: number,
          command: number,
          subCommand: number,
          body: Buffer,
          isUid: boolean,
        ): Promise<Buffer> => {
          sent.push({ pid, command, subCommand, body: Buffer.from(body), isUid });
          return Buffer.from(encode(RequestDecryptKey.respSchema, { info: { dbKey: 'deadbeef' } }));
        },
      } as Pick<NtHelperBinding, 'sendOidbPacket'>;

      await expect(requestDecryptKeyFromInstance(nt, 4321, dbPath)).resolves.toBe('deadbeef');
      expect(sent).toEqual([
        {
          pid: 4321,
          command: 0xcde,
          subCommand: 2,
          body: Buffer.from(
            encode(
              RequestDecryptKey.reqSchema,
              RequestDecryptKey.serialize({ dbSalt: salt.toUpperCase() }),
            ),
          ),
          isUid: false,
        },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects a header whose salt is not 128 hex chars', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'weq-ticket-'));
    const dbPath = join(dir, 'nt_msg.db');
    try {
      const header = Buffer.alloc(0xaf);
      writeFileSync(dbPath, header);
      const nt = {
        sendOidbPacket: async (): Promise<Buffer> => Buffer.alloc(0),
      } as Pick<NtHelperBinding, 'sendOidbPacket'>;
      await expect(requestDecryptKeyFromInstance(nt, 1, dbPath)).rejects.toThrow('Invalid db_salt');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('requestDecryptKeyForLegacySeal', () => {
  const seal = Buffer.concat([Buffer.from([0x03, 0x01, 0x03, 0x00, 0x00]), Buffer.alloc(56)]);

  it('passes bufSvrSealEnc to native 0x12c and returns lowercase hex key', async () => {
    const calls: Array<{ pid: number; seal: Buffer }> = [];
    const nt = {
      requestDecryptKey12C: async (pid: number, input: Buffer): Promise<string> => {
        calls.push({ pid, seal: Buffer.from(input) });
        return 'BD760000177F00007A2F0000B34D0000';
      },
    } as Pick<NtHelperBinding, 'requestDecryptKey12C'>;

    await expect(requestDecryptKeyForLegacySeal(nt, 7, seal)).resolves.toBe(
      'bd760000177f00007a2f0000b34d0000',
    );
    expect(calls).toEqual([{ pid: 7, seal }]);
  });

  it('maps 0x12c timeout to an account-owner hint', async () => {
    const nt = {
      requestDecryptKey12C: async (): Promise<string> => {
        throw new Error('sso_request_outcome_unknown_timeout: sso_cryptsvr.0x12c (seq=1)');
      },
    } as Pick<NtHelperBinding, 'requestDecryptKey12C'>;
    await expect(requestDecryptKeyForLegacySeal(nt, 7, seal)).rejects.toThrow(
      '该备份不属于当前登录的 QQ 账号',
    );
  });

  it('rejects invalid seal length before calling native', async () => {
    let called = false;
    const nt = {
      requestDecryptKey12C: async (): Promise<string> => {
        called = true;
        return '';
      },
    } as Pick<NtHelperBinding, 'requestDecryptKey12C'>;
    await expect(requestDecryptKeyForLegacySeal(nt, 7, Buffer.alloc(60))).rejects.toThrow(
      'bufSvrSealEnc 长度无效',
    );
    expect(called).toBe(false);
  });

  it('reports old native builds without the 0x12c export', async () => {
    await expect(requestDecryptKeyForLegacySeal({}, 7, seal)).rejects.toThrow(
      '当前 nt_helper 构建过旧',
    );
  });
});
