import { describe, expect, it, vi } from 'vitest';
import type { AccountSession } from '@weq/account';
import { ChatType } from '@weq/codec';
import { decode, encode, message } from '@weqbot/protocol';
import { MediaUrlService, mediaNodeFromElement } from '../src/account/media_url';
import { chatFileThumbnailUrl } from '../src/account/file_image';

describe('mediaNodeFromElement', () => {
  it('ptt 缺省 storeId 为 1，显式值优先', () => {
    expect(mediaNodeFromElement({ kind: 'ptt', fileToken: 'x' }).storeId).toBe(1);
    expect(mediaNodeFromElement({ kind: 'ptt', fileToken: 'x', storeId: 7 }).storeId).toBe(7);
  });
});

const DOWNLOAD_RESP = message([
  {
    name: 'download',
    tag: 3,
    type: message([
      { name: 'rKeyParam', tag: 1, type: 'string' },
      {
        name: 'info',
        tag: 3,
        type: message([
          { name: 'domain', tag: 1, type: 'string' },
          { name: 'urlPath', tag: 2, type: 'string' },
        ]),
      },
    ]),
  },
]);

const C2C_SCENE_PROBE = message([
  {
    name: 'reqHead',
    tag: 1,
    type: message([
      {
        name: 'scene',
        tag: 2,
        type: message([
          {
            name: 'c2c',
            tag: 201,
            type: message([
              { name: 'accountType', tag: 1, type: 'uint32' },
              { name: 'targetUid', tag: 2, type: 'string' },
              { name: 'c2cRoutingHead', tag: 3, type: 'bytes' },
            ]),
          },
        ]),
      },
    ]),
  },
]);

const GRP_TMP_HEAD = message([
  {
    name: 'grpTmp',
    tag: 3,
    type: message([
      { name: 'groupUin', tag: 3, type: 'uint64' },
      { name: 'toUid', tag: 4, type: 'string' },
    ]),
  },
]);

function makeMediaUrlService(
  rows: Array<{ chatType: number | string; tempSourceGroupCode: bigint; targetUid?: string }>,
) {
  const calls: Array<{ command: number; subCommand: number; body: Buffer }> = [];
  const nt = {
    sendOidbPacket: vi.fn(
      async (_pid: number, command: number, subCommand: number, body: Buffer) => {
        calls.push({ command, subCommand, body });
        return Buffer.from(
          encode(DOWNLOAD_RESP, {
            download: {
              rKeyParam: '&rkey=TEST',
              info: { domain: 'multimedia.nt.qq.com.cn', urlPath: '/download?fileid=tok' },
            },
          }),
        );
      },
    ),
  };
  const session = {
    selfUid: 'u_me',
    context: { uin: '10001' },
    profileInfo: { getUidByUin: vi.fn(async () => 'u_me') },
    recentContacts: { getByTargetUids: vi.fn(async () => rows) },
  } as unknown as AccountSession;
  return { service: new MediaUrlService(nt, session, () => 42), calls };
}

describe('MediaUrlService 群临时会话 NTV2 下载', () => {
  it('仅在同一人、来源有效且唯一时使用近期名册，好友残留或来源冲突均不猜测', async () => {
    const valid = { chatType: 100, tempSourceGroupCode: 70001n, targetUid: 'u_peer' };
    const friend = { ...valid, chatType: 1 };
    const other = { ...valid, tempSourceGroupCode: 70002n };
    for (const rows of [
      [friend, valid],
      [valid, friend],
      [valid, other],
      [other, valid],
      [valid, { ...valid, tempSourceGroupCode: 0n }],
      [{ ...valid, targetUid: 'u_other' }],
    ]) {
      const { service } = makeMediaUrlService(rows);
      expect(await service.resolveTempGroupId('u_peer')).toBeUndefined();
    }
    const { service } = makeMediaUrlService([valid, valid, { ...other, targetUid: 'u_other' }]);
    expect(await service.resolveTempGroupId('u_peer')).toBe(70001);
  });

  it('原消息已确认来源时语音、视频与封面均不借用最近会话，明确好友不带群号', async () => {
    const { service, calls } = makeMediaUrlService([
      { chatType: 100, tempSourceGroupCode: 70002n },
    ]);
    const recent = vi.spyOn(service, 'resolveTempGroupId');
    const video = vi.spyOn(service, 'getPrivateVideoUrlFromElement').mockResolvedValue('');
    const cover = vi.spyOn(service, 'getPrivateVideoCoverUrlFromElement').mockResolvedValue('');
    const voice = vi.spyOn(service, 'getPrivatePttUrlFromElement').mockResolvedValue('');
    const peerUid = 'u_peer';
    for (const tempGroupId of [70001, undefined]) {
      const element = {
        kind: 'video',
        fileToken: 'movie',
        videoToken: 'cover',
        privateRoute: { peerUid, tempGroupId },
      };
      await service.resolveVideoUrl('c2c', 0, element);
      await service.resolveVideoCoverUrl('c2c', 0, element, { peerUid });
      await service.resolvePttUrl(
        'c2c',
        0,
        { ...element, kind: 'ptt', fileToken: 'voice' },
        { peerUid },
      );
      for (const fn of [video, cover, voice])
        expect(fn).toHaveBeenLastCalledWith(expect.anything(), tempGroupId, peerUid);
      await expect(
        service.resolveVideoUrl('c2c', 0, element, { peerUid: 'u_other' }),
      ).rejects.toThrow('会话不一致');
    }
    expect(recent).not.toHaveBeenCalled();
    expect(video).toHaveBeenCalledTimes(2);
    expect(calls).toHaveLength(0);
  });

  it('chatType=100 且 60001 非零时，语音/视频私聊 OIDB 自动携带 grpTmp 路由头', async () => {
    const { service, calls } = makeMediaUrlService([
      { chatType: ChatType.KCHATTYPETEMPC2CFROMGROUP, tempSourceGroupCode: 2863253201n },
    ]);

    const pttUrl = await service.resolvePttUrl(
      'c2c',
      0,
      { kind: 'ptt', fileToken: 'ptt-tok' },
      { peerUid: 'u_temp_peer' },
    );
    const videoUrl = await service.resolveVideoUrl(
      'c2c',
      0,
      { kind: 'video', fileToken: 'vid-tok' },
      { peerUid: 'u_temp_peer' },
    );

    expect(pttUrl).toContain('multimedia.nt.qq.com.cn');
    expect(videoUrl).toContain('multimedia.nt.qq.com.cn');
    expect(calls.map((c) => c.command)).toEqual([0x126d, 0x11e9]);
    for (const call of calls) {
      const parsed = decode(C2C_SCENE_PROBE, call.body) as {
        reqHead?: { scene?: { c2c?: { targetUid?: string; c2cRoutingHead?: Uint8Array } } };
      };
      expect(parsed.reqHead?.scene?.c2c?.targetUid).toBe('u_me');
      expect(parsed.reqHead?.scene?.c2c?.c2cRoutingHead).toBeInstanceOf(Uint8Array);
      const head = decode(GRP_TMP_HEAD, parsed.reqHead!.scene!.c2c!.c2cRoutingHead!) as {
        grpTmp?: { groupUin?: bigint; toUid?: string };
      };
      expect(head.grpTmp).toEqual({ groupUin: 2863253201n, toUid: 'u_temp_peer' });
    }
  });

  it('反例：已转为普通好友（chatType=1）即使残留 60001 也不写 grpTmp 路由头', async () => {
    const { service, calls } = makeMediaUrlService([
      { chatType: ChatType.KCHATTYPEC2C, tempSourceGroupCode: 2863253201n },
    ]);

    await service.resolvePttUrl(
      'c2c',
      0,
      { kind: 'ptt', fileToken: 'ptt-tok' },
      { peerUid: 'u_now_friend' },
    );
    const parsed = decode(C2C_SCENE_PROBE, calls[0]!.body) as {
      reqHead?: { scene?: { c2c?: { c2cRoutingHead?: Uint8Array } } };
    };
    expect(parsed.reqHead?.scene?.c2c?.c2cRoutingHead).toBeUndefined();
  });
});

it('私聊和群文件缩略图保留签名查询串并分别使用已实测参数', () => {
  const privateUrl =
    'http://fixture.test:80/qqdownloadftnv5?openid=a%2Fb&rkey=abc%2B123&isthumb=0#part';
  expect(chatFileThumbnailUrl(privateUrl, 'c2c')).toBe(
    'http://fixture.test:80/qqdownloadftnv5?openid=a%2Fb&rkey=abc%2B123&isthumb=1&size=750*750#part',
  );
  const groupUrl = 'https://fixture.test/ftn_handler/ABC/?fname=a%20b.png&size=64*64&isthumb=1';
  expect(chatFileThumbnailUrl(groupUrl, 'group', 320)).toBe(
    'https://fixture.test/ftn_handler/ABC/?fname=a%20b.png&size=320*320',
  );
  expect(() => chatFileThumbnailUrl(privateUrl, 'c2c', 123)).toThrow('尺寸档位');
});
it('缩略图服务按已知场景改签名 URL，未知场景先试群再试私聊且保留各自参数', async () => {
  const { service } = makeMediaUrlService([]);
  const element = { kind: 'file', fileToken: 'fixture' };
  const resolve = vi
    .spyOn(service, 'resolveFileUrl')
    .mockImplementation(async (kind) =>
      kind === 'group'
        ? 'https://fixture.test/ftn_handler/ABC/?fname=sample.png'
        : 'http://fixture.test:80/file?isthumb=0',
    );
  expect(await service.resolveFileThumbnailUrl('c2c', 0, element, 'sample.png')).toBe(
    'http://fixture.test:80/file?isthumb=1&size=750*750',
  );
  expect(await service.resolveFileThumbnailUrlUnknownScene(123, element, 'sample.png')).toBe(
    'https://fixture.test/ftn_handler/ABC/?fname=sample.png&size=750*750',
  );
  resolve.mockImplementation(async (kind) => {
    if (kind === 'group') throw new Error('group unavailable');
    return 'http://fixture.test:80/file?isthumb=0';
  });
  expect(await service.resolveFileThumbnailUrlUnknownScene(123, element, 'sample.png')).toBe(
    'http://fixture.test:80/file?isthumb=1&size=750*750',
  );
});

describe('MediaUrlService 视频封面节点', () => {
  it('videoCoverFromElement 提取封面 token、md5/sha1、宽高与 storeId', async () => {
    const { videoCoverFromElement } = await import('../src/account/media_url');
    expect(
      videoCoverFromElement({
        kind: 'video',
        fileToken: 'video-tok',
        videoToken: 'cover-tok',
        coverFileName: 'poster_0.png',
        channelParams: Uint8Array.from([0xab, 0xcd]),
        videoFlag45421: Uint8Array.from([0xef]),
        imgWidth: 640,
        imgHeight: 1138,
        fileFlag45415: 7,
        uploadTime: 123,
        fileTTL: 604800,
      }),
    ).toEqual({
      fileUuid: 'cover-tok',
      fileName: 'poster_0.png',
      fileHash: 'abcd',
      fileSha1: 'ef',
      width: 640,
      height: 1138,
      storeId: 7,
      uploadTime: 123,
      ttl: 604800,
    });
    expect(videoCoverFromElement({ kind: 'video', fileToken: 'video-tok' })).toBeNull();
  });

  it('私聊封面请求走 0x11e9_200，节点为 subType=100 / type=1', async () => {
    const { service, calls } = makeMediaUrlService([]);
    const url = await service.resolveVideoCoverUrl('c2c', 0, {
      kind: 'video',
      fileToken: 'video-tok',
      videoToken: 'cover-tok',
      imgWidth: 640,
      imgHeight: 1138,
    });
    expect(url).toContain('multimedia.nt.qq.com.cn');
    expect(calls.map((c) => [c.command, c.subCommand])).toEqual([[0x11e9, 200]]);
    const probe = message([
      {
        name: 'download',
        tag: 3,
        type: message([
          {
            name: 'node',
            tag: 1,
            type: message([
              { name: 'fileUuid', tag: 2, type: 'string' },
              { name: 'subType', tag: 6, type: 'uint32' },
              {
                name: 'info',
                tag: 1,
                type: message([
                  {
                    name: 'type',
                    tag: 5,
                    type: message([{ name: 'type', tag: 1, type: 'uint32' }]),
                  },
                ]),
              },
            ]),
          },
        ]),
      },
    ]);
    const parsed = decode(probe, calls[0]!.body) as {
      download?: {
        node?: { fileUuid?: string; subType?: number; info?: { type?: { type?: number } } };
      };
    };
    expect(parsed.download?.node?.fileUuid).toBe('cover-tok');
    expect(parsed.download?.node?.subType).toBe(100);
    expect(parsed.download?.node?.info?.type?.type).toBe(1);
  });

  it('群聊封面请求走 0x11ea_200', async () => {
    const { service, calls } = makeMediaUrlService([]);
    const url = await service.resolveVideoCoverUrl('group', 123456, {
      kind: 'video',
      fileToken: 'video-tok',
      videoToken: 'cover-tok',
    });
    expect(url).toContain('/download?fileid=tok');
    expect(calls.map((c) => c.command)).toEqual([0x11ea]);
  });

  it('未知场景先试群再试私聊', async () => {
    const { service } = makeMediaUrlService([]);
    const groupCover = vi
      .spyOn(service, 'getGroupVideoCoverUrlFromElement')
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce('https://fixture.test/group-cover');
    const privateCover = vi
      .spyOn(service, 'getPrivateVideoCoverUrlFromElement')
      .mockResolvedValueOnce('https://fixture.test/private-cover');
    const element = { kind: 'video', fileToken: 'video-tok', videoToken: 'cover-tok' };
    expect(await service.resolveVideoCoverUrlUnknownScene(123456, element)).toBe(
      'https://fixture.test/private-cover',
    );
    expect(await service.resolveVideoCoverUrlUnknownScene(123456, element)).toBe(
      'https://fixture.test/group-cover',
    );
    expect(groupCover).toHaveBeenCalledTimes(2);
    expect(privateCover).toHaveBeenCalledTimes(1);
  });
});
