/**
 * FlashTransferService 的**发送时序回归**：封面必须在 0x93d7 发消息之前报备并上传完。
 *
 * 实机抓包（2026-10-10，含时间线）里 QQ 是「传完才发」：
 *
 *   0x93cf → 0x93d0 → 0x93db → 0x12a9（封面/主文件 prepare+apply+分片）→ 0x93d1
 *   →（约 25 秒后）0x93d7
 *
 * WeQ 曾经把 0x93d7 提到上传之前（「先发后传」）：对端一收到消息就拉 fileset，此时封面
 * 还没登记，卡片只显示默认封面，且客户端不会再重拉 —— 这条测试把它钉死，防止再回退。
 *
 * native 打桩：0x12a9 的 prepare 响应**不带 rkey**（秒传命中）⇒ 不传字节、不连网络，
 * 只记账真正上 wire 的 OIDB 顺序。
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ApplyFileset,
  ApplyUpload,
  CommitFile,
  decode,
  encode,
  PrepareUpload,
} from '@weqbot/protocol';
import type { AccountSession } from '@weq/account';
import { FlashTransferService } from '../src/account/flash_transfer';

const PID = 4321;
const FILESET = '11111111-2222-3333-4444-555555555555';
/** apply 响应里服务端规范化的 filesetWrap 原始字节（sliceupload 原样回带的那个）。 */
const FILESET_REF = new Uint8Array([0x0a, 0x02, 0x01, 0x02]);

/** 最小合法 PNG：签名 + IHDR（256×256）。prepareThumbnail 只校验签名/IHDR/宽高。 */
function tinyPng(): Buffer {
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from([0x00, 0x00, 0x00, 0x0d]),
    Buffer.from('IHDR', 'ascii'),
    Buffer.from([0x00, 0x00, 0x01, 0x00]), // width 256
    Buffer.from([0x00, 0x00, 0x01, 0x00]), // height 256
    Buffer.from([0x08, 0x06, 0x00, 0x00, 0x00]),
    Buffer.from([0, 0, 0, 0]), // crc（不校验）
  ]);
}

interface OidbCall {
  pid: number;
  command: number;
  subCommand: number;
  body: Uint8Array;
  isUid: boolean;
}

function fakeNative() {
  const calls: OidbCall[] = [];
  return {
    calls,
    sendOidbPacket: async (
      pid: number,
      command: number,
      subCommand: number,
      body: Buffer,
      isUid: boolean,
    ): Promise<Buffer> => {
      calls.push({ pid, command, subCommand, body: new Uint8Array(body), isUid });
      if (command === 0x93cf) {
        return Buffer.from(
          encode(ApplyFileset.respSchema, {
            filesetUuid: FILESET,
            uploadKey: FILESET,
            uploadUrl: 'https://qfile.qq.com/q/test',
          }),
        );
      }
      if (command === 0x12a9 && subCommand === 100) {
        const { head } = decode(PrepareUpload.reqSchema, body) as {
          head: { config: { field103: number } };
        };
        const index = {
          fileUuid: 'server-index-' + head.config.field103,
          storeId: 1,
          uploadTime: 1800000000,
          ttl: head.config.field103 === 22 ? 1209598 : 8985599,
        };
        return Buffer.from(
          encode(PrepareUpload.respSchema, {
            upload: { msgInfo: { msgInfoBody: [{ index, fileExist: true }] } },
          }),
        );
      }
      if (command === 0x12a9 && subCommand === 103) {
        return Buffer.from(
          encode(ApplyUpload.respSchema, { payload: { filesetWrap: FILESET_REF } }),
        );
      }
      if (command === 0x93d7) return Buffer.from('0a101a0e0801120a0a08755f667269656e64', 'hex');
      // 其余（0x93d0/0x93db/0x93d1）空 ack；0x12a9_100 不带 rkey ⇒ 秒传命中，
      // 跳过 sliceupload，不需要网络。
      return Buffer.alloc(0);
    },
  };
}

function fakeSession(): AccountSession {
  return {
    context: { uin: 10001 },
    uidMap: {
      uidByUin: (uin: bigint) => (uin === 20002n ? 'u_friend' : undefined),
      uinByUid: (uid: string) => (uid === 'u_friend' ? 20002n : undefined),
    },
  } as unknown as AccountSession;
}

const label = (c: OidbCall) => `0x${c.command.toString(16)}_${c.subCommand}`;

describe('FlashTransferService 发送时序', () => {
  let dir = '';
  let coverPath = '';
  let mainPath = '';

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'weq-flash-order-'));
    coverPath = join(dir, 'cover.png');
    mainPath = join(dir, 'passwd');
    await writeFile(coverPath, tinyPng());
    await writeFile(mainPath, Buffer.alloc(2429, 7));
  });

  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it.each(['photo.jpg', 'photo.PNG'])(
    '单图 %s 等原图确认后再投递，一次上传只发一张卡片',
    async (name) => {
      const nt = fakeNative();
      const svc = new FlashTransferService(nt, fakeSession(), () => PID);
      const stages: string[] = [];
      const cached: string[] = [];
      const result = await svc.sendFlashTransfer({
        beforePublish: async (id) => {
          await Promise.resolve();
          expect(nt.calls.map(label).at(-1)).toBe('0x93d1_1');
          cached.push(id);
        },
        files: [{ path: mainPath, name }],
        peerType: 'c2c',
        targetId: '20002',
        thumbPath: coverPath,
        uploader: { uin: '10001', nickname: 'me', uid: 'u_me' },
        onUpload: (_, stage) => stages.push(stage),
      });
      await result.uploaded;
      expect(nt.calls.map(label)).toEqual([
        '0x93cf_1',
        '0x93d0_1',
        '0x93db_1',
        '0x12a9_100',
        '0x12a9_103',
        '0x12a9_100',
        '0x12a9_103',
        '0x93d1_1',
        '0x93d7_1',
      ]);
      expect(cached).toEqual([result.filesetUuid]);
      expect(stages.at(-1)).toBe('done');
    },
  );
  it('单图分别注册文件集封面及与原图同 UUID 的详情预览，两个阶段的角色一致', async () => {
    const nt = fakeNative();
    const svc = new FlashTransferService(nt, fakeSession(), () => PID);
    // JPEG SOF：320 × 240，仅用于离线读取文件头。
    const previewJpeg = Buffer.from('ffd8ffc000110800f0014003011100021100031100ffd9', 'hex');
    await svc.sendFlashTransfer({
      files: [{ path: mainPath, name: 'image.jpg', previewJpeg }],
      peerType: 'c2c',
      targetId: '20002',
      thumbPath: coverPath,
      uploader: { uin: '10001', nickname: 'me', uid: 'u_me' },
    });
    expect(
      nt.calls
        .filter((c) => c.command === 0x12a9 && c.subCommand === 103)
        .map(
          (c) =>
            (decode(ApplyUpload.reqSchema, c.body) as { payload: { wrapper: unknown } }).payload
              .wrapper,
        ),
    ).toMatchObject(
      [23, 22, 24].map((role) => ({
        fileId: 'server-index-' + role,
        field3: 1,
        field4: 1800000000,
        field5: role === 22 ? 1209598 : 8985599,
      })),
    );
    expect(nt.calls.slice(-8).map(label)).toEqual([
      '0x12a9_100',
      '0x12a9_103',
      '0x12a9_100',
      '0x12a9_103',
      '0x12a9_100',
      '0x12a9_103',
      '0x93d1_1',
      '0x93d7_1',
    ]);
    for (const spec of [PrepareUpload, ApplyUpload]) {
      const uploads = nt.calls
        .filter((c) => c.command === spec.command && c.subCommand === spec.subCommand)
        .map(
          (c) =>
            decode(spec.reqSchema, c.body) as {
              head: { config: { field103: number } };
              payload: {
                filesetWrap: { fileUuid: string };
                wrapper: { fileInfo: { fileName: string } };
              };
            },
        );
      expect(uploads.map((u) => u.head.config.field103)).toEqual([23, 22, 24]);
      const [cover, original, preview] = uploads.map((u) => u.payload.filesetWrap);
      expect(cover).toMatchObject({ field4: 2, field5: 1, field6: 0, field7: 26 });
      expect(cover!.fileUuid).not.toEqual(original!.fileUuid);
      expect(preview).toMatchObject({
        field4: 3,
        field5: 0,
        field6: 1,
        field7: 26,
        fileUuid: original!.fileUuid,
      });
      expect(uploads[0]!.payload.wrapper.fileInfo.fileName).toMatch(/_one\.png$/);
      expect(uploads[2]!.payload.wrapper.fileInfo).toMatchObject({
        fileName: expect.stringMatching(/^[a-f0-9]{32}\.jpg$/),
        field6: 320,
        field7: 240,
      });
    }
  });

  it('准备响应没有文件索引时不得随机生成 ID 或投递不可用卡片', async () => {
    const nt = fakeNative();
    const send = nt.sendOidbPacket;
    nt.sendOidbPacket = async (...args: Parameters<typeof send>) =>
      args[1] === 0x12a9 && args[2] === 100 ? Buffer.alloc(0) : send(...args);
    const svc = new FlashTransferService(nt, fakeSession(), () => PID);
    await expect(
      svc.sendFlashTransfer({
        files: [{ path: mainPath, name: 'image.jpg' }],
        peerType: 'c2c',
        targetId: '20002',
        thumbPath: coverPath,
        uploader: { uin: '10001', nickname: 'me', uid: 'u_me' },
      }),
    ).rejects.toThrow('文件索引');
    expect(nt.calls.some((c) => c.command === 0x93d7 || c.subCommand === 103)).toBe(false);
  });
  it('预览注册失败时不投递缺图卡片', async () => {
    const nt = fakeNative();
    const svc = new FlashTransferService(nt, fakeSession(), () => PID);
    await expect(
      svc.sendFlashTransfer({
        files: [{ path: mainPath, name: 'image.jpg', previewJpeg: tinyPng() }],
        peerType: 'c2c',
        targetId: '20002',
        thumbPath: coverPath,
        uploader: { uin: '10001', nickname: 'me', uid: 'u_me' },
      }),
    ).rejects.toThrow('JPEG');
    expect(nt.calls.some((c) => c.command === 0x93d7)).toBe(false);
  });

  it('单图上传确认失败时不发送空卡片，错误返回给调用方', async () => {
    const nt = fakeNative();
    const send = nt.sendOidbPacket;
    nt.sendOidbPacket = async (...args: Parameters<typeof send>) => {
      if (args[1] === 0x93d1) throw new Error('模拟确认失败');
      return send(...args);
    };
    const svc = new FlashTransferService(nt, fakeSession(), () => PID);
    const stages: string[] = [];
    await expect(
      svc.sendFlashTransfer({
        files: [{ path: mainPath, name: 'picture.jpg' }],
        peerType: 'group',
        targetId: '20002',
        thumbPath: coverPath,
        uploader: { uin: '10001', nickname: 'me', uid: 'u_me' },
        onUpload: (_, stage) => stages.push(stage),
      }),
    ).rejects.toThrow('模拟确认失败');
    expect(stages.at(-1)).toBe('failed');
    expect(nt.calls.some((c) => c.command === 0x93d7)).toBe(false);
  });

  it('封面在 0x93d7 之前传完，主文件留在发送之后', async () => {
    const nt = fakeNative();
    const svc = new FlashTransferService(nt, fakeSession(), () => PID);

    const result = await svc.sendFlashTransfer({
      files: [{ path: mainPath }],
      peerType: 'c2c',
      targetId: '20002',
      thumbPath: coverPath,
      uploader: { uin: '10001', nickname: 'me', uid: 'u_me' },
    });
    await result.uploaded;

    expect(result.filesetUuid).toBe(FILESET);

    // 全序列逐条钉死：封面（0x12a9 第一对）必须在 0x93d7 之前，
    // 主文件（0x12a9 第二对）与 0x93d1 在 0x93d7 之后。
    expect(nt.calls.map(label)).toEqual([
      '0x93cf_1',
      '0x93d0_1',
      '0x93db_1',
      '0x12a9_100', // 封面 prepare
      '0x12a9_103', // 封面 apply（报备进 fileset）
      '0x93d7_1', // 发消息 —— 必须晚于封面
      '0x12a9_100', // 主文件 prepare
      '0x12a9_103', // 主文件 apply
      '0x93d1_1', // fileset 状态
    ]);

    const send = nt.calls.findIndex((c) => c.command === 0x93d7);
    const coverPrepares = nt.calls
      .map((c, i) => ({ c, i }))
      .filter(({ c }) => c.command === 0x12a9);
    const coverApply = coverPrepares[1]!; // 第二笔 0x12a9 = 封面 apply
    const firstMain = coverPrepares[2]!; // 第三笔 0x12a9 = 主文件 prepare

    expect(send).toBeGreaterThan(coverApply.i);
    expect(firstMain.i).toBeGreaterThan(send);
    expect(nt.calls.every((c) => c.pid === PID)).toBe(true);
  });

  it('封面报备带 fileset 标记（payload.f2=1 / filesetWrap.f5=1），主文件不带', async () => {
    const nt = fakeNative();
    const svc = new FlashTransferService(nt, fakeSession(), () => PID);
    const result = await svc.sendFlashTransfer({
      files: [{ path: mainPath }],
      peerType: 'c2c',
      targetId: '20002',
      thumbPath: coverPath,
      uploader: { uin: '10001', nickname: 'me', uid: 'u_me' },
    });
    await result.uploaded;

    const prep = nt.calls.filter((c) => c.command === 0x12a9 && c.subCommand === 100);
    const roleOf = (body: Uint8Array) =>
      (decode(PrepareUpload.reqSchema, body) as { payload: { field2: number } }).payload.field2;

    expect(roleOf(prep[0]!.body)).toBe(1); // 封面
    expect(roleOf(prep[1]!.body)).toBe(0); // 主文件
  });

  it('透传嵌套相对路径与 90 天有效期到 0x93cf / 0x93d0', async () => {
    const nt = fakeNative();
    const svc = new FlashTransferService(nt, fakeSession(), () => PID);
    const result = await svc.sendFlashTransfer({
      files: [{ path: mainPath, name: 'a.txt', relativePath: 'folder/a.txt' }],
      peerType: 'c2c',
      targetId: '20002',
      validitySeconds: 90 * 86400,
      uploader: { uin: '10001', nickname: 'me', uid: 'u_me' },
    });
    await result.uploaded;

    const applyBody = nt.calls.find((c) => c.command === 0x93cf)!.body;
    const applyReq = decode(ApplyFileset.reqSchema, applyBody) as {
      fileInfo: { fileName: string; fileCount: number; field16: number };
      validitySeconds: number;
    };
    expect(applyReq.fileInfo).toMatchObject({ fileName: 'a.txt', fileCount: 1, field16: 2 });
    expect(applyReq.validitySeconds).toBe(7776000);

    const commitBody = nt.calls.find((c) => c.command === 0x93d0)!.body;
    const commit = decode(CommitFile.reqSchema, commitBody) as {
      commitInfo: Array<Record<string, unknown>>;
    };
    expect(commit.commitInfo).toHaveLength(2);
    expect(commit.commitInfo[0]).toMatchObject({
      field3: 1,
      formatCode: 25,
      fileName: 'folder',
      field5: 1,
      field6: 1,
      field12: 1,
      field24: '',
      field4: '',
    });
    expect(commit.commitInfo[1]).toMatchObject({
      field3: 0,
      fileName: 'a.txt',
      field4: commit.commitInfo[0]!.fileUuid,
      field5: 2,
      field6: 2,
      field12: 0,
      field24: '1_',
    });
  });
});
