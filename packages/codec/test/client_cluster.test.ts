import { describe, expect, it } from 'vitest';
import {
  inferLiveClientClusterFromElems,
  inferOfflineClientCluster,
  inferOfflineClientClusterFromBlob,
  parse40801MergedFields,
} from '../src/client_cluster';

function varint(value: number): number[] {
  const bytes: number[] = [];
  let v = value >>> 0;
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v > 0) byte |= 0x80;
    bytes.push(byte);
  } while (v > 0);
  return bytes;
}

function fieldVarint(tag: number, value: number): number[] {
  return [...varint((tag << 3) | 0), ...varint(value)];
}

function fieldLen(tag: number, payload: number[]): number[] {
  return [...varint((tag << 3) | 2), ...varint(payload.length), ...payload];
}

function wrap40801(...entries: number[][]): Uint8Array {
  return Uint8Array.from(entries.flatMap((entry) => fieldLen(40801, entry)));
}

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('hex');
}

describe('40801 离线端簇推断（合并重复分项）', () => {
  it('私聊 2/1 纯文本覆盖收到与本人发出（40013=0/1/2），排除转发/灰条与非文本', () => {
    const android = wrap40801([
      ...fieldVarint(41511, 0),
      ...fieldVarint(41512, 0),
      ...fieldVarint(41519, 0),
      ...fieldVarint(41523, 1),
    ]);
    const ios = wrap40801([...fieldVarint(41511, 0), ...fieldVarint(41512, 0)]);
    const desktop = wrap40801([...fieldVarint(41511, 0)]);

    expect(inferOfflineClientClusterFromBlob('c2c', android, 2, 1, 0)).toMatchObject({
      kind: 'android-main',
      shortLabel: 'Android',
      originLabel: '根据本地消息特征推断',
      sampleLabel: '私聊收到纯文本',
    });
    expect(inferOfflineClientClusterFromBlob('c2c', ios, 2, 1, 0)).toMatchObject({
      kind: 'ios-ipad',
      shortLabel: 'iOS / iPad',
      originLabel: '根据本地消息特征推断',
      sampleLabel: '私聊收到纯文本',
    });
    expect(inferOfflineClientClusterFromBlob('c2c', desktop, 2, 1, 0)).toMatchObject({
      kind: 'desktop',
      shortLabel: '桌面端',
      originLabel: '根据本地消息特征推断',
      sampleLabel: '私聊收到纯文本',
    });

    // 本机发送（40013=1）与本账号他端发送（40013=2）纳入识别；40013=2 命中簇 A 时附带 WeqBot 提醒
    expect(inferOfflineClientClusterFromBlob('c2c', android, 2, 1, 1)).toMatchObject({
      kind: 'android-main',
      sampleLabel: '私聊本机发出纯文本',
    });
    expect(inferOfflineClientClusterFromBlob('c2c', android, 2, 1, 1)?.note).not.toContain(
      'WeqBot',
    );
    const otherDeviceAndroid = inferOfflineClientClusterFromBlob('c2c', android, 2, 1, 2);
    expect(otherDeviceAndroid).toMatchObject({
      kind: 'android-main',
      sampleLabel: '私聊本账号他端发出纯文本',
    });
    expect(otherDeviceAndroid?.note).toContain('WeqBot');
    expect(inferOfflineClientClusterFromBlob('c2c', ios, 2, 1, 2)).toMatchObject({
      kind: 'ios-ipad',
      sampleLabel: '私聊本账号他端发出纯文本',
    });
    expect(inferOfflineClientClusterFromBlob('c2c', desktop, 2, 1, 2)).toMatchObject({
      kind: 'desktop',
      sampleLabel: '私聊本账号他端发出纯文本',
    });

    // 本地灰条（3）、自己转发（4/5）与私聊非纯文本（2/2 图片、9/33 引用）不用于私聊端簇推断
    expect(inferOfflineClientClusterFromBlob('c2c', android, 2, 1, 3)).toBeNull();
    expect(inferOfflineClientClusterFromBlob('c2c', android, 2, 1, 4)).toBeNull();
    expect(inferOfflineClientClusterFromBlob('c2c', android, 2, 1, 5)).toBeNull();
    expect(inferOfflineClientClusterFromBlob('c2c', android, 2, 2, 0)).toBeNull();
    expect(inferOfflineClientClusterFromBlob('c2c', android, 9, 33, 0)).toBeNull();
  });

  it('群聊先合并全部重复 40801 分项，支持 2/1 与 9/33 并忽略 41532 误导', () => {
    const badgeEntry = fieldVarint(41502, 2);
    const androidEntry = [
      ...fieldVarint(41502, 0),
      ...fieldVarint(41511, 0),
      ...fieldVarint(41512, 0),
      ...fieldVarint(41521, 0),
    ];
    const iosWith41532Trap = [
      ...fieldVarint(41502, 0),
      ...fieldVarint(41511, 0),
      ...fieldVarint(41512, 0),
      ...fieldVarint(41532, 0),
    ];
    const desktopEntry = [...fieldVarint(41502, 0), ...fieldVarint(41531, 0)];
    const ambiguous = [...fieldVarint(41502, 0), ...fieldVarint(41511, 0)];

    const groupAndroid = wrap40801(badgeEntry, androidEntry);
    const groupIosTrap = wrap40801(badgeEntry, iosWith41532Trap);
    const groupDesktop = wrap40801(badgeEntry, desktopEntry);
    const groupAmbiguous = wrap40801(badgeEntry, ambiguous);
    const badgeOnly = wrap40801(badgeEntry);

    expect(parse40801MergedFields(groupAndroid).entryCount).toBe(2);
    expect(inferOfflineClientClusterFromBlob('group', groupAndroid, 2, 1, 0)?.kind).toBe(
      'android-main',
    );
    expect(inferOfflineClientClusterFromBlob('group', groupAndroid, 9, 33, 0)?.kind).toBe(
      'android-main',
    );
    // 含 41532 但缺 41521 的群消息必须判 iOS / iPad（避免 57 条已知误判）
    expect(inferOfflineClientClusterFromBlob('group', groupIosTrap, 2, 1, 0)?.kind).toBe(
      'ios-ipad',
    );
    expect(inferOfflineClientClusterFromBlob('group', groupIosTrap, 9, 33, 0)?.kind).toBe(
      'ios-ipad',
    );
    expect(inferOfflineClientClusterFromBlob('group', groupDesktop, 2, 1, 0)?.kind).toBe('desktop');
    expect(inferOfflineClientClusterFromBlob('group', groupDesktop, 9, 33, 0)?.kind).toBe(
      'desktop',
    );
    // 含 41511 缺 41512 的少数群消息（0.02%）与仅群名牌分项不强行归类
    expect(inferOfflineClientClusterFromBlob('group', groupAmbiguous, 2, 1, 0)).toBeNull();
    expect(inferOfflineClientClusterFromBlob('group', badgeOnly, 2, 1, 0)).toBeNull();
    // 图片、表情包、合并转发等丢字段类型必须排除
    expect(inferOfflineClientClusterFromBlob('group', groupDesktop, 2, 2, 0)).toBeNull();
    expect(inferOfflineClientClusterFromBlob('group', groupDesktop, 2, 4096, 0)).toBeNull();
    expect(inferOfflineClientClusterFromBlob('group', groupDesktop, 8, 0, 0)).toBeNull();
  });

  it('机器人 52346.29101 位于后续重复分项时优先识别', () => {
    const bot = wrap40801(
      fieldVarint(41502, 2),
      [...fieldVarint(41502, 0), ...fieldVarint(41521, 0)],
      [...fieldVarint(41502, 22), ...fieldLen(52346, fieldVarint(29101, 1))],
    );
    expect(
      inferOfflineClientCluster('group_msg_table', {
        '40011': 2,
        '40012': 1,
        '40013': 0,
        '40801': { data: hex(bot) },
      }),
    ).toMatchObject({
      kind: 'bot',
      botType: 1,
      shortLabel: '机器人',
      label: '第三方机器人',
    });

    const xiaoQ = wrap40801([...fieldVarint(41502, 22), ...fieldLen(52346, fieldVarint(29101, 2))]);
    expect(inferOfflineClientClusterFromBlob('group', xiaoQ, 2, 2, 0)).toMatchObject({
      kind: 'bot',
      botType: 2,
      shortLabel: '小Q',
    });
  });

  it('实时 generalFlags + elemTags 区分私聊三端（含 commonElem），群聊避开服务端回填干扰', () => {
    const androidText = [
      {
        generalFlags: {
          bubbleDiyTextId: 0,
          flag16: 0,
          widgetId: 0,
          font: {
            flag41: 0,
            flag51: 0,
            flag52: 0,
            flag54: 0,
            flag55: 0,
            fontId1: 0,
            flag71: 0,
            flag72: 0,
            flag96: 0,
          },
        },
      },
      { bubble: { id: 0 } },
      { text: { str: 'hi' } },
    ];
    expect(inferLiveClientClusterFromElems('c2c', androidText)).toEqual({
      cluster: 'android-main',
      elemTags: [37, 9, 1],
      basis: 'generalFlags.19 含 41, 55',
    });

    const androidCommonElem = [
      { generalFlags: { flag16: 0, font: { flag41: 0, flag55: 0 } } },
      { bubble: { id: 0 } },
      { commonElem: { serviceType: 48 } },
    ];
    expect(inferLiveClientClusterFromElems('c2c', androidCommonElem)).toMatchObject({
      cluster: 'android-main',
      elemTags: [37, 9, 53],
    });

    const iosText = [
      { generalFlags: { bubbleDiyTextId: 0, flag16: 0, widgetId: 0, font: { flag96: 0 } } },
      { bubble: { id: 0 } },
      { text: { str: 'hi' } },
    ];
    expect(inferLiveClientClusterFromElems('c2c', iosText)).toMatchObject({
      cluster: 'ios-ipad',
      elemTags: [37, 9, 1],
    });

    const desktopText = [
      { text: { str: 'hi' } },
      { bubble: { id: 0 } },
      { generalFlags: { bubbleDiyTextId: 0, widgetId: 0, font: { fontId2: 0, flag25: 0 } } },
    ];
    expect(inferLiveClientClusterFromElems('c2c', desktopText)).toMatchObject({
      cluster: 'desktop',
      elemTags: [1, 9, 37],
    });

    // 非纯文本（含 commonElem 或 face 等额外元素）缺 41/55/16/96 时不猜测桌面端，仍保留 elemTags 供排障
    const unknownImage = [
      { commonElem: { serviceType: 48 } },
      { generalFlags: { bubbleDiyTextId: 0, font: { fontId2: 0 } } },
    ];
    expect(inferLiveClientClusterFromElems('c2c', unknownImage)).toEqual({
      cluster: null,
      elemTags: [53, 37],
      basis: null,
    });
    const textWithFace = [
      { text: { str: 'hi' } },
      { face: { index: 1 } },
      { generalFlags: { bubbleDiyTextId: 0, font: { fontId2: 0 } } },
    ];
    expect(inferLiveClientClusterFromElems('c2c', textWithFace)).toEqual({
      cluster: null,
      elemTags: [1, 2, 37],
      basis: null,
    });

    // 群聊服务端回填 51/52/54/56/71/72 但缺 41/55 时不可误判 Android
    const groupMacBackfill = [
      {
        generalFlags: {
          font: { flag51: 0, flag52: 16, flag54: 0, fontId1: 0, flag71: 0, flag72: 1 },
        },
      },
      { text: { str: 'hi' } },
    ];
    expect(inferLiveClientClusterFromElems('group', groupMacBackfill)).toEqual({
      cluster: null,
      elemTags: [37, 1],
      basis: null,
    });
  });
});
