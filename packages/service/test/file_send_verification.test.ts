import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccountSession } from '@weq/account';
import type { NtHelperBinding } from '@weq/native';

const protocolMock = vi.hoisted(() => ({
  sendGroupFile: vi.fn(),
  sendPrivateFile: vi.fn(),
  sendDatalineFile: vi.fn(),
}));

vi.mock('@weqbot/protocol', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@weqbot/protocol')>();
  return {
    ...actual,
    sendGroupFile: protocolMock.sendGroupFile,
    sendPrivateFile: protocolMock.sendPrivateFile,
    sendDatalineFile: protocolMock.sendDatalineFile,
  };
});

import { MessageSendService } from '../src/account/message_send';

let dir = '';

beforeEach(() => {
  vi.clearAllMocks();
  dir = mkdtempSync(join(tmpdir(), 'weq-file-verify-'));
});

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = '';
});

function createService() {
  const session = {
    context: { uin: '10000' },
    selfUid: 'u_self',
    readOnly: false,
    uidMap: {
      uidByUin: () => 'u_peer',
      uinByUid: () => 20000n,
    },
    profileInfo: {},
  } as unknown as AccountSession;
  const nt = {} as NtHelperBinding;
  return new MessageSendService(nt, session, () => 1234);
}

describe('文件上传核验失败显式暴露', () => {
  it('文件在上传期间发生变化（如活动 SQLite 库写入）时在发布前中止并抛出明确核验错误', async () => {
    const filePath = join(dir, 'live.db');
    writeFileSync(filePath, 'initial-sqlite-pages');
    protocolMock.sendGroupFile.mockImplementationOnce(
      async (_nt: unknown, _pid: number, params: { onUploaded?: () => void }) => {
        // 模拟上传过程中文件被并发修改
        writeFileSync(filePath, 'mutated-sqlite-pages-longer');
        params.onUploaded?.();
        return {
          fileId: '/mutated',
          fileName: 'live.db',
          fileSize: 20,
          md5Hex: createHash('md5').update('initial-sqlite-pages').digest('hex'),
          sha1Hex: '',
          fastUpload: false,
          published: true,
        };
      },
    );

    const svc = createService();
    await expect(
      svc.sendFile({ peerType: 'group', targetId: '777', path: filePath }),
    ).rejects.toThrow(/上传核验失败.*被修改/);
  });

  it('上传返回后若本地文件 MD5 与申报哈希不一致（非秒传），返回 ok=false 与核验失败原因', async () => {
    const filePath = join(dir, 'changed.db');
    writeFileSync(filePath, 'actual-disk-content');
    protocolMock.sendGroupFile.mockResolvedValueOnce({
      fileId: '/mismatch',
      fileName: 'changed.db',
      fileSize: 19,
      md5Hex: createHash('md5').update('stale-pre-upload-content').digest('hex'),
      sha1Hex: '',
      fastUpload: false,
      published: true,
    });

    const svc = createService();
    const outcome = await svc.sendFile({ peerType: 'group', targetId: '777', path: filePath });
    expect(outcome.ok).toBe(false);
    expect(outcome.sent).toBe(false);
    expect(outcome.errMsg).toMatch(/上传核验失败.*内容发生变化/);
  });

  it('私聊文件 finalize 未通过且服务端未分配消息序号时显式失败，不再静默标为成功', async () => {
    const filePath = join(dir, 'doc.bin');
    const content = 'stable-content';
    writeFileSync(filePath, content);
    protocolMock.sendPrivateFile.mockResolvedValueOnce({
      fileId: 'uuid-1',
      fileHash: '',
      fileName: 'doc.bin',
      fileSize: content.length,
      md5Hex: createHash('md5').update(content).digest('hex'),
      fastUpload: false,
      finalized: false,
      sent: true,
      receipt: {
        ok: true,
        result: 0,
        errMsg: '',
        random: 99,
        privateSequence: 0,
        timestamp: 1760000000,
      },
    });

    const svc = createService();
    const outcome = await svc.sendFile({ peerType: 'c2c', targetId: 'u_peer', path: filePath });
    expect(outcome.ok).toBe(false);
    expect(outcome.sent).toBe(false);
    expect(outcome.errMsg).toMatch(/finalize 未通过/);
  });
});
