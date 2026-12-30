import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { createSqliteStub, closeAllFixtureDbs } from '@weq/testkit';
import type { AccountSession } from '@weq/account';
import {
  decode,
  decodeMessage,
  encode,
  GetC2cHistory,
  PUSH_MSG_BODY,
  UPLOAD_MSG_INFO,
} from '@weqbot/protocol';
import { decodeSsoHistoryWindow } from '../src/account/sso_history_window';
import {
  GapHistoryService,
  toGapMessage,
  type GapFetchedMessage,
} from '../src/account/gap_history';
import { PROTOCOL_DECODE_VERSION, RoamMsgCacheDb } from '../src/account/roam_msg_cache';
import { renderDecodedElements } from '../src/account/msg_view';
import {
  mediaElementFromRenderElement,
  mediaNodeFromElement,
  videoCoverFromElement,
} from '../src/account/media_url';

const roots: string[] = [];
afterEach(() => {
  closeAllFixtureDbs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
async function openHistory(row: GapFetchedMessage) {
  const root = mkdtempSync(join(tmpdir(), 'weq-history-media-'));
  roots.push(root);
  const path = join(root, 'synthetic.db');
  const nt = createSqliteStub();
  const cache = new RoamMsgCacheDb(nt, path);
  const history = new GapHistoryService(
    nt,
    { msgDbPath: path } as AccountSession,
    () => {
      throw Error('offline');
    },
    path,
  );
  await cache.store([row]);
  return history;
}
function cacheRows(...elements: GapFetchedMessage['elements']) {
  return openHistory({
    kind: 'group',
    conv: '10001',
    msgId: '701',
    msgSeq: '41',
    senderUid: 'u_synthetic',
    senderUin: '10002',
    sendTime: '1700000000',
    elements,
  });
}

function protocolMessage(businessType: number, temporary = false): GapFetchedMessage {
  const group = businessType >= 20;
  const voice = businessType === 12 || businessType === 22;
  const file = (fileName: string, fileUuid: string, time: number, width = 0, height = 0) => ({
    index: {
      info: {
        fileName,
        fileSize: 12345,
        fileHash: 'ab'.repeat(16),
        fileSha1: 'cd'.repeat(20),
        time,
        width,
        height,
        original: 1,
      },
      fileUuid,
      storeId: 1,
      uploadTime: 1_700_000_000,
      ttl: 60,
      subType: 0,
    },
  });
  const pbElem = encode(UPLOAD_MSG_INFO, {
    msgInfoBody: voice
      ? [file('voice.amr', 'voice', 5)]
      : [file('movie.mp4', 'movie', 7, 720, 1280), file('cover.jpg', 'cover', 0, 180, 320)],
  });
  const raw = encode(PUSH_MSG_BODY, {
    contentHead: {
      msgType: group ? 82 : temporary ? 141 : 166,
      ...(temporary ? { newId: 900001n } : {}),
      sequence: 41,
      ntMsgSeq: group ? undefined : 110,
      timestamp: 1_700_000_000,
      msgId: 701,
    },
    responseHead: {
      fromUid: 'u_synthetic',
      fromUin: 10002,
      ...(temporary ? { forward: { tempGroupUin: 70001 } } : {}),
      ...(group ? { grp: { groupUin: 70001 } } : { toUid: 'u_self', toUin: 10001 }),
    },
    body: { richText: { elems: [{ commonElem: { serviceType: 48, businessType, pbElem } }] } },
  });
  return {
    ...toGapMessage(group ? 'group' : 'c2c', group ? '70001' : 'u_synthetic', decodeMessage(raw)),
    sourceFormat: 'protocol',
    protocolRaw: Buffer.from(raw).toString('base64'),
  };
}

it.each([11, 12, 14])(
  '临时会话历史 %i 保留本条来源群，兼容旧投影和服务端消息 ID',
  async (businessType) => {
    const old = protocolMessage(businessType, true);
    const msg = decode(PUSH_MSG_BODY, Buffer.from(old.protocolRaw!, 'base64'));
    const peer = { friendUid: 'u_synthetic' };
    const response = {
      peer,
      messages: [msg],
      rawResponse: encode(GetC2cHistory.respSchema, { ...peer, messages: [msg] }),
    };
    const decoded = decodeSsoHistoryWindow(
      response as Parameters<typeof decodeSsoHistoryWindow>[0],
      { kind: 'c2c', conv: 'u_synthetic', name: '合成会话' },
      '10001',
      { start: 110, end: 110 },
    );
    const row = decoded.messages[0]!;
    expect(row).toMatchObject({ msgId: '900001', msgRandom: '701', mediaTempGroupId: 70001 });
    const kind = businessType === 12 ? 'ptt' : 'video';
    const token = kind === 'video' ? 'movie' : 'voice';
    for (const input of [
      row,
      {
        ...old,
        msgId: row.msgId,
        mediaTempGroupId: undefined,
        decodeVersion: PROTOCOL_DECODE_VERSION - 1,
      },
      { ...row, protocolRaw: undefined },
    ]) {
      const history = await openHistory(input);
      const found = await history.findMediaElement(input.msgId, kind, token);
      expect(found?.element.privateRoute).toEqual({ peerUid: 'u_synthetic', tempGroupId: 70001 });
      if (kind === 'video')
        expect(
          (await history.findMediaElement(input.msgId, kind, 'cover', 'cover'))?.element
            .privateRoute,
        ).toEqual(found?.element.privateRoute);
    }
    const normal = protocolMessage(businessType);
    expect(normal.mediaTempGroupId).toBeNull();
    const friend = await openHistory(normal);
    expect(
      (await friend.findMediaElement(normal.msgId, kind, token))?.element.privateRoute,
    ).toEqual({ peerUid: 'u_synthetic' });
  },
);

it('旧缓存原包的目标、消息、时间或媒体标识冲突时保留已有媒体，不借用临时来源', async () => {
  const old = protocolMessage(11, true);
  const item = old.elements[0]!;
  if (item.type !== 'video') throw Error('缺少测试视频');
  delete item.data.imgWidth;
  for (const patch of [
    { msgId: '702' },
    { msgSeq: '111' },
    { sendTime: '1700000001' },
    { conv: 'u_other' },
    { senderUid: 'u_other' },
    { protocolRaw: '//8=' },
    { elements: [{ ...item, data: { ...item.data, videoToken: 'wrong' } }] },
  ]) {
    const row = {
      ...old,
      mediaTempGroupId: undefined,
      decodeVersion: PROTOCOL_DECODE_VERSION - 1,
      ...patch,
    };
    const history = await openHistory(row);
    const found = await history.findMediaElement(row.msgId, 'video', 'movie');
    expect(found?.element.fileToken).toBe('movie');
    expect(found?.element.privateRoute).toBeUndefined();
    expect(videoCoverFromElement(found!.element)).not.toHaveProperty('width');
  }
});

it.each([11, 21, 12, 22, 14])(
  '历史协议类型 %i 编解码并落盘后可精确定位播放节点',
  async (businessType) => {
    const message = protocolMessage(businessType);
    const history = await openHistory(message);
    const voice = businessType === 12 || businessType === 22;
    const kind = voice ? 'ptt' : 'video';
    const token = voice ? 'voice' : 'movie';
    const found = await history.findMediaElement(message.msgId, kind, token);
    expect(found).toMatchObject({
      conv: message.kind,
      element: { kind: businessType === 14 ? 'bubbleVideo' : kind },
    });
    expect(mediaNodeFromElement(found!.element)).toMatchObject({
      fileUuid: token,
      time: voice ? 5 : 7,
      fileHash: 'ab'.repeat(16),
      fileSha1: 'cd'.repeat(20),
      ...(voice ? {} : { width: 720, height: 1280 }),
    });
    expect(await history.findMediaElement(message.msgId, kind, 'foreign')).toBeNull();
    if (voice) return;
    const cover = await history.findMediaElement(message.msgId, 'video', 'cover');
    expect(videoCoverFromElement(cover!.element)).toMatchObject({
      fileUuid: 'cover',
      width: 180,
      height: 320,
      fileHash: 'ab'.repeat(16),
      fileSha1: 'cd'.repeat(20),
    });
  },
);
const video = (kind: 'video' | 'bubbleVideo', fileToken: string) => ({
  kind,
  fileToken,
  fileName: 'synthetic.mp4',
  fileSize: 12345,
  imgWidth: 180,
  imgHeight: 320,
  videoWidth: 720,
  videoHeight: 1280,
  videoDuration: 17,
  fileFlag45415: 7,
  videoToken: 'cover-' + fileToken,
  coverFileName: 'cover.jpg',
  md5Bytes: Uint8Array.of(0xab, 0xcd),
  contentHash: Uint8Array.of(0, 0xff),
  channelParams: Uint8Array.of(0x11, 0x22),
  videoFlag45421: Uint8Array.of(0xff, 0xee),
  templateName: 'circle',
  subType: 1,
});

it('语音时长按音频字段还原，缺省视频字段不能遮住时长或默认存储分区', () => {
  const [rendered] = renderDecodedElements([
    { kind: 'ptt', fileToken: 'voice', pttDuration: 5, waveform: [1, 2], md5: '01'.repeat(16) },
  ]);
  const restored = mediaElementFromRenderElement(rendered!);
  expect(mediaNodeFromElement(restored)).toMatchObject({
    time: 5,
    storeId: 1,
    fileHash: '01'.repeat(16),
    type: { type: 3, voiceFormat: 1 },
  });
  expect(mediaNodeFromElement({ ...restored, videoDuration: 0, storeId: 9 })).toMatchObject({
    time: 5,
    storeId: 9,
  });
});

it('视频本片和封面分开保留尺寸、时长、哈希与存储分区', () => {
  const [rendered] = renderDecodedElements([video('video', 'main')]);
  expect(rendered?.data).toMatchObject({
    imgWidth: 180,
    imgHeight: 320,
    videoWidth: 720,
    videoHeight: 1280,
  });
  const restored = mediaElementFromRenderElement(rendered!);
  expect(mediaNodeFromElement(restored)).toMatchObject({
    fileUuid: 'main',
    width: 720,
    height: 1280,
    time: 17,
    storeId: 7,
    fileHash: 'abcd',
    fileSha1: '00ff',
  });
  expect(videoCoverFromElement(restored)).toMatchObject({
    fileUuid: 'cover-main',
    width: 180,
    height: 320,
    storeId: 7,
    fileHash: '1122',
    fileSha1: 'ffee',
  });
});

it('泡泡视频经过漫游缓存仍能用本片和封面分别定位，哈希未丢失', async () => {
  const history = await cacheRows(...renderDecodedElements([video('bubbleVideo', 'bubble')]));
  for (const token of ['bubble', 'cover-bubble']) {
    const found = await history.findMediaElement('701', 'video', token);
    expect(found).toMatchObject({
      conv: 'group',
      element: { kind: 'bubbleVideo', fileToken: 'bubble' },
    });
    expect(mediaNodeFromElement(found!.element)).toMatchObject({
      fileUuid: 'bubble',
      width: 720,
      height: 1280,
      time: 17,
      fileHash: 'abcd',
      fileSha1: '00ff',
      type: { type: 2, videoFormat: 1 },
    });
    expect(videoCoverFromElement(found!.element)).toMatchObject({
      fileUuid: 'cover-bubble',
      width: 180,
      height: 320,
      fileHash: '1122',
      fileSha1: 'ffee',
    });
  }
});

it('同一条历史含多种媒体时按类型精确匹配，空标识兼容旧调用，错误标识不回退首项', async () => {
  const history = await cacheRows(
    ...renderDecodedElements([
      { ...video('video', 'first'), videoToken: 'second' },
      video('bubbleVideo', 'second'),
      { kind: 'ptt', fileToken: 'voice', pttDuration: 5 },
      { kind: 'file', fileName: 'a', fileToken: 'file-a' },
      { kind: 'file', fileName: 'b', fileToken: 'file-b' },
    ]),
  );
  for (const kind of ['video', 'ptt', 'file'] as const)
    expect(await history.findMediaElement('701', kind, 'unrelated')).toBeNull();
  expect(await history.findMediaElement('701', 'video', '')).toMatchObject({
    element: { fileToken: 'first' },
  });
  expect(await history.findMediaElement('701', 'video', 'cover-second')).toMatchObject({
    element: { kind: 'bubbleVideo', fileToken: 'second' },
  });
  expect(await history.findMediaElement('701', 'video', 'second')).toMatchObject({
    element: { kind: 'bubbleVideo', fileToken: 'second' },
  });
  expect(await history.findMediaElement('701', 'video', 'second', 'cover')).toMatchObject({
    element: { fileToken: 'first' },
  });
  expect(await history.findMediaElement('701', 'video', 'cover-second', 'original')).toBeNull();
  expect(await history.findMediaElement('701', 'video', 'cover-second', 'cover')).toMatchObject({
    element: { fileToken: 'second' },
  });
  expect(await history.findMediaElement('701', 'file', 'file-b')).toMatchObject({
    element: { fileName: 'b' },
  });
  expect(await history.findMediaElement('701', 'file', 'voice')).toBeNull();
  expect(await history.findMediaElement('701', 'ptt', '')).toMatchObject({
    element: { fileToken: 'voice', pttDuration: 5 },
  });
  expect(await history.findMediaElement('702', 'video', 'first')).toBeNull();
});

it('兼容旧泡泡缓存的序号字节表和 Buffer JSON，坏数据不生成伪造的哈希', () => {
  const legacy = mediaElementFromRenderElement({
    type: 'bubbleVideo',
    data: {
      fileToken: 'old',
      videoToken: 'cover-old',
      videoDuration: '8',
      imgWidth: 96,
      imgHeight: 88,
      md5Bytes: { 0: 1, 1: 255 },
      channelParams: { type: 'Buffer', data: [18, 52] },
      contentHash: { 1: 42 },
      videoFlag45421: 'xxff',
    },
  });
  expect(mediaNodeFromElement(legacy)).toMatchObject({
    fileHash: '01ff',
    fileSha1: '',
    time: 8,
    width: 96,
    height: 88,
  });
  expect(videoCoverFromElement(legacy)).toMatchObject({ fileHash: '1234' });
  expect(videoCoverFromElement(legacy)).not.toHaveProperty('fileSha1');
});

it.each([
  'matching',
  'wrong-cover',
  'wrong-video',
  'wrong-message',
  'wrong-group',
  'broken',
  'missing',
])(
  '旧投影缺少封面尺寸时仅在 parseProtocolMessage 重解中从相同消息、原片和封面恢复（%s）',
  async (scenario) => {
    const row: GapFetchedMessage = {
      ...protocolMessage(21),
      decodeVersion: PROTOCOL_DECODE_VERSION - 1,
    };
    const item = row.elements[0]!;
    if (item.type !== 'video') throw Error('缺少测试视频');
    delete item.data.imgWidth;
    delete item.data.imgHeight;
    if (scenario === 'wrong-cover') item.data.videoToken = 'other-cover';
    if (scenario === 'wrong-video') item.data.fileToken = 'other-video';
    if (scenario === 'wrong-message') row.msgId = '702';
    if (scenario === 'wrong-group') row.conv = '70002';
    if (scenario === 'broken') row.protocolRaw = '//8=';
    if (scenario === 'missing') delete row.protocolRaw;
    const history = await openHistory(row);
    const found = await history.findMediaElement(row.msgId, 'video', item.data.videoToken);
    expect(found?.element.fileToken).toBe(item.data.fileToken);
    const cover = videoCoverFromElement(found!.element);
    if (scenario === 'matching') {
      expect(cover).toMatchObject({ width: 180, height: 320 });
      expect((await history.findByMsgId(row.msgId))?.elements[0]?.data).toMatchObject({
        imgWidth: 180,
        imgHeight: 320,
      });
    } else {
      expect(cover).not.toHaveProperty('width');
      expect(cover).not.toHaveProperty('height');
      expect((await history.findByMsgId(row.msgId))?.elements[0]?.data).not.toHaveProperty(
        'imgWidth',
      );
    }
  },
);

it('旧群漫游缓存重解时从同群 protocolRaw 恢复机器人来源 3091，串群不误标', async () => {
  const raw = encode(PUSH_MSG_BODY, {
    responseHead: {
      fromUin: 10002,
      fromUid: 'u_bot',
      fromAppId: 3091,
      grp: { groupUin: 70001 },
    },
    contentHead: {
      msgType: 82,
      msgId: 701,
      sequence: 110,
      timestamp: 1_700_000_000,
    },
    body: {
      richText: {
        elems: [{ text: { str: 'bot reply' } }],
      },
    },
  });
  const base: GapFetchedMessage = {
    sourceFormat: 'protocol',
    kind: 'group',
    conv: '70001',
    msgId: '701',
    msgSeq: '110',
    senderUid: 'u_bot',
    senderUin: '10002',
    sendTime: '1700000000',
    elements: [{ type: 'text', data: { text: 'bot reply' } }],
    decodeVersion: PROTOCOL_DECODE_VERSION - 1,
    protocolRaw: Buffer.from(raw).toString('base64'),
  };
  const sameGroup = await openHistory(base);
  expect((await sameGroup.findByMsgId('701'))?.deviceSource).toEqual({ fromAppId: 3091 });

  const wrongGroup = await openHistory({ ...base, conv: '70002' });
  expect((await wrongGroup.findByMsgId('701'))?.deviceSource).toBeUndefined();
});
