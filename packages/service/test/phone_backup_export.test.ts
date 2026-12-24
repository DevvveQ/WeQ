import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { ExportTaskManager } from '../src/account/export/task_manager';
import type { PhoneBackupExportDeps } from '../src/account/export/phone_backup_source';
import type { MsgService } from '../src/account/msg';

it('手机备份导出复用常规导出管线，只搬运备份附件且关闭本机/云端补全', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weq-phone-backup-export-'));
  try {
    const outDir = join(root, 'out');
    await mkdir(outDir, { recursive: true });
    const attachment = join(root, 'backup-photo.jpg');
    await writeFile(attachment, 'backup-image-bytes');

    const loadConversation = vi.fn(async () => [
      {
        msgId: '1001',
        msgSeq: '1',
        msgRandom: '42',
        sendTime: '1793800000',
        senderUid: 'u_peer',
        senderUin: '20002',
        senderName: '对方',
        elements: [
          { type: 'text', data: { textContent: '备份里的你好' } },
          {
            type: 'pic',
            data: {
              fileName: 'photo.jpg',
              subType: 0,
              imgWidth: 100,
              imgHeight: 100,
              fileSize: 18,
              fileToken: '',
              originalUrl: '',
              uploadTime: 0,
              uploadTimestamp: 0,
              fileTTL: 0,
            },
          },
        ],
        attachments: [{ index: 1, path: attachment }],
      },
    ]);
    const phoneBackup: PhoneBackupExportDeps = { loadConversation };
    // 主 MsgService 故意留空：备份导出只能走 phoneBackup 适配源。
    const manager = new ExportTaskManager({} as MsgService, join(root, 'cache'), {
      phoneBackup,
      exportSavePolicy: () => ({ mode: 'preset', directory: outDir }),
    });
    const id = await manager.startTask({
      kind: 'group',
      conv: '123456',
      name: '备份群聊',
      format: 'json',
      formats: ['json', 'txt'],
      total: 1,
      savePolicy: { mode: 'preset', directory: outDir },
      phoneBackup: {
        backupId: 'b1',
        chatUin: '123456',
        kind: 'group',
        peerUid: '123456',
        peerUin: '123456',
        title: '备份群聊',
        ownerUid: 'u_self',
        ownerUin: '10001',
      },
      media: {
        exportMedia: true,
        mediaKinds: { image: true, voice: true, video: true, file: true, sysface: false },
        completeMessages: true,
        completeMedia: true,
        downloadVideo: true,
        downloadFile: true,
        downloadPtt: true,
        transcribeVoice: true,
        onlineTranscribe: true,
        ocrImages: true,
        onlineOcr: true,
      },
    });
    await vi.waitFor(
      () => expect(manager.getTask(id)?.status, manager.getTask(id)?.error).toBe('completed'),
      { timeout: 10_000 },
    );

    const task = manager.getTask(id)!;
    expect(task.phoneBackup?.backupId).toBe('b1');
    expect(task.useRecordedSenderName).toBe(true);
    expect(task.media).toMatchObject({
      exportMedia: true,
      completeMessages: false,
      completeMedia: false,
      downloadVideo: false,
      downloadFile: false,
      downloadPtt: false,
      transcribeVoice: false,
      onlineTranscribe: false,
      ocrImages: false,
      onlineOcr: false,
      mediaKinds: { image: true, voice: true, video: true, file: true, sysface: false },
    });
    const stageKeys = task.stages.map((stage) => stage.key);
    expect(stageKeys).not.toContain('backfill');
    expect(stageKeys).not.toContain('image');
    expect(stageKeys).not.toContain('video');
    expect(stageKeys).not.toContain('file');
    expect(stageKeys).not.toContain('ptt');
    expect(stageKeys).not.toContain('transcribe');
    expect(stageKeys).not.toContain('ocr');
    expect(loadConversation).toHaveBeenCalledTimes(1);

    const bundleDir = task.bundleDir!;
    expect(await readFile(join(bundleDir, 'media', 'image', 'photo.jpg'), 'utf8')).toBe(
      'backup-image-bytes',
    );
    expect(await readFile(join(bundleDir, '备份群聊.txt'), 'utf8')).toContain('备份里的你好');
    expect(await readFile(join(bundleDir, '备份群聊.json'), 'utf8')).toContain('备份里的你好');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('手机备份私聊导出走 c2c 适配源，关闭媒体时输出单个文本文件', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weq-phone-backup-c2c-'));
  try {
    const manager = new ExportTaskManager({} as MsgService, join(root, 'cache'), {
      phoneBackup: {
        loadConversation: async () => [
          {
            msgId: '2001',
            msgSeq: '1',
            msgRandom: '7',
            sendTime: '1793800100',
            senderUid: 'u_peer',
            senderUin: '20002',
            senderName: '好友甲',
            elements: [{ type: 'text', data: { textContent: '私聊备份内容' } }],
          },
        ],
      },
    });
    const id = await manager.startTask({
      kind: 'c2c',
      conv: 'u_peer',
      name: '好友甲',
      format: 'txt',
      formats: ['txt'],
      total: 1,
      savePolicy: { mode: 'preset', directory: root },
      phoneBackup: {
        backupId: 'b2',
        chatUin: 'u_peer',
        kind: 'c2c',
        peerUid: 'u_peer',
        peerUin: '20002',
        title: '好友甲',
        ownerUid: 'u_self',
        ownerUin: '10001',
      },
      media: {
        exportMedia: false,
        completeMessages: false,
        completeMedia: false,
        downloadVideo: false,
        downloadFile: false,
        downloadPtt: false,
        transcribeVoice: false,
      },
    });
    await vi.waitFor(
      () => expect(manager.getTask(id)?.status, manager.getTask(id)?.error).toBe('completed'),
      { timeout: 10_000 },
    );
    const task = manager.getTask(id)!;
    expect(task.useRecordedSenderName).toBeUndefined();
    expect(task.bundleDir).toBeUndefined();
    expect(task.stages.map((stage) => stage.key)).not.toContain('media');
    expect(await readFile(task.filePath!, 'utf8')).toContain('私聊备份内容');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
