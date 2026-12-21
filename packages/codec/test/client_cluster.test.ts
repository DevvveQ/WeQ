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

    // 本地灰条（3）、自己转发（4/5）与不可靠类型（8/0 合并转发、11/0）必须排除
    expect(inferOfflineClientClusterFromBlob('c2c', android, 2, 1, 3)).toBeNull();
    expect(inferOfflineClientClusterFromBlob('c2c', android, 2, 1, 4)).toBeNull();
    expect(inferOfflineClientClusterFromBlob('c2c', android, 2, 1, 5)).toBeNull();
    expect(inferOfflineClientClusterFromBlob('c2c', android, 8, 0, 0)).toBeNull();
    expect(inferOfflineClientClusterFromBlob('c2c', android, 11, 0, 0)).toBeNull();

    // 私聊 41532 陷阱（缺 41519..41525）不可判 Android 或 iOS
    const c2c41532Trap = wrap40801([
      ...fieldVarint(41511, 0),
      ...fieldVarint(41512, 0),
      ...fieldVarint(41532, 0),
    ]);
    expect(inferOfflineClientClusterFromBlob('c2c', c2c41532Trap, 2, 1, 0)).toBeNull();
    expect(inferOfflineClientClusterFromBlob('c2c', c2c41532Trap, 2, 2, 2)).toBeNull();

    // 私聊 9/33 引用回复与 2/17 文本与表情支持三簇
    expect(inferOfflineClientClusterFromBlob('c2c', android, 9, 33, 0)).toMatchObject({
      kind: 'android-main',
      sampleLabel: '私聊收到引用回复',
    });
    expect(inferOfflineClientClusterFromBlob('c2c', ios, 9, 33, 0)?.kind).toBe('ios-ipad');
    expect(inferOfflineClientClusterFromBlob('c2c', desktop, 9, 33, 0)?.kind).toBe('desktop');
    expect(inferOfflineClientClusterFromBlob('c2c', android, 2, 17, 0)).toMatchObject({
      kind: 'android-main',
      sampleLabel: '私聊收到文本与表情',
    });
    expect(inferOfflineClientClusterFromBlob('c2c', desktop, 2, 17, 0)?.kind).toBe('desktop');

    // 私聊 6/0 语音：B 可同时缺 41511/41512（sendType=0）或仅含 41511（sendType=2）
    const emptyEntry = wrap40801(fieldVarint(41502, 0));
    expect(inferOfflineClientClusterFromBlob('c2c', android, 6, 0, 0)).toMatchObject({
      kind: 'android-main',
      sampleLabel: '私聊收到语音',
    });
    expect(inferOfflineClientClusterFromBlob('c2c', ios, 6, 0, 0)?.kind).toBe('ios-ipad');
    expect(inferOfflineClientClusterFromBlob('c2c', emptyEntry, 6, 0, 0)?.kind).toBe('desktop');
    expect(inferOfflineClientClusterFromBlob('c2c', desktop, 6, 0, 2)?.kind).toBe('desktop');

    // 私聊 2/2 图片、2/4096 表情包、2/16 表情、2/3 图文：保留 41511+41512 时判 A/C，缺 41512 撞脸返回 null
    expect(inferOfflineClientClusterFromBlob('c2c', android, 2, 2, 0)).toMatchObject({
      kind: 'android-main',
      sampleLabel: '私聊收到图片',
    });
    expect(inferOfflineClientClusterFromBlob('c2c', ios, 2, 2, 0)?.kind).toBe('ios-ipad');
    expect(inferOfflineClientClusterFromBlob('c2c', desktop, 2, 2, 0)).toBeNull();
    expect(inferOfflineClientClusterFromBlob('c2c', android, 2, 4096, 0)).toMatchObject({
      kind: 'android-main',
      sampleLabel: '私聊收到表情包',
    });
    expect(inferOfflineClientClusterFromBlob('c2c', desktop, 2, 4096, 0)).toBeNull();
    expect(inferOfflineClientClusterFromBlob('c2c', ios, 2, 16, 0)?.kind).toBe('ios-ipad');
    expect(inferOfflineClientClusterFromBlob('c2c', desktop, 2, 16, 0)).toBeNull();
    expect(inferOfflineClientClusterFromBlob('c2c', android, 2, 3, 0)).toMatchObject({
      kind: 'android-main',
      sampleLabel: '私聊收到图文混排',
    });
    expect(inferOfflineClientClusterFromBlob('c2c', desktop, 2, 3, 0)).toBeNull();
  });

  it('群聊先合并全部重复 40801 分项，A 需同时含 41511/41512/41521/41532，媒体用 41528/41531 判桌面端', () => {
    const badgeEntry = fieldVarint(41502, 2);
    const androidEntry = [
      ...fieldVarint(41502, 0),
      ...fieldVarint(41511, 0),
      ...fieldVarint(41512, 0),
      ...fieldVarint(41521, 0),
      ...fieldVarint(41532, 0),
    ];
    const iosWith41532Trap = [
      ...fieldVarint(41502, 0),
      ...fieldVarint(41511, 0),
      ...fieldVarint(41512, 0),
      ...fieldVarint(41532, 0),
    ];
    const iosWith41521No41532Trap = [
      ...fieldVarint(41502, 0),
      ...fieldVarint(41511, 0),
      ...fieldVarint(41512, 0),
      ...fieldVarint(41521, 1),
    ];
    const strange21Only = [...fieldVarint(41502, 0), ...fieldVarint(41521, 0)];
    const desktopEntry = [...fieldVarint(41502, 0), ...fieldVarint(41531, 0)];
    const desktopWith41528 = [...fieldVarint(41502, 0), ...fieldVarint(41528, 0)];
    const desktopEmpty = [
      ...fieldVarint(41502, 0),
      ...fieldVarint(41519, 0),
      ...fieldVarint(41523, 0),
    ];
    const ambiguous = [...fieldVarint(41502, 0), ...fieldVarint(41511, 0)];

    const groupAndroid = wrap40801(badgeEntry, androidEntry);
    const groupIosTrap = wrap40801(badgeEntry, iosWith41532Trap);
    const groupIosBubbleTrap = wrap40801(badgeEntry, iosWith41521No41532Trap);
    const groupStrange21Only = wrap40801(badgeEntry, strange21Only);
    const groupDesktop = wrap40801(badgeEntry, desktopEntry);
    const groupDesktop41528 = wrap40801(badgeEntry, desktopWith41528);
    const groupDesktopEmpty = wrap40801(badgeEntry, desktopEmpty);
    const groupAmbiguous = wrap40801(badgeEntry, ambiguous);
    const badgeOnly = wrap40801(badgeEntry);

    expect(parse40801MergedFields(groupAndroid).entryCount).toBe(2);
    expect(inferOfflineClientClusterFromBlob('group', groupAndroid, 2, 1, 0)?.kind).toBe(
      'android-main',
    );
    expect(inferOfflineClientClusterFromBlob('group', groupAndroid, 9, 33, 0)?.kind).toBe(
      'android-main',
    );
    expect(inferOfflineClientClusterFromBlob('group', groupAndroid, 2, 2, 0)).toMatchObject({
      kind: 'android-main',
      sampleLabel: '群聊收到图片',
    });
    expect(inferOfflineClientClusterFromBlob('group', groupAndroid, 2, 4096, 0)).toMatchObject({
      kind: 'android-main',
      sampleLabel: '群聊收到表情包',
    });
    expect(inferOfflineClientClusterFromBlob('group', groupAndroid, 2, 16, 0)?.kind).toBe(
      'android-main',
    );
    expect(inferOfflineClientClusterFromBlob('group', groupAndroid, 2, 17, 0)?.kind).toBe(
      'android-main',
    );
    expect(inferOfflineClientClusterFromBlob('group', groupAndroid, 2, 3, 0)?.kind).toBe(
      'android-main',
    );
    // 含 41532 缺 41521 或含 41521 缺 41532（如 iOS 特定付费气泡）均须判 iOS / iPad
    expect(inferOfflineClientClusterFromBlob('group', groupIosTrap, 2, 1, 0)?.kind).toBe(
      'ios-ipad',
    );
    expect(inferOfflineClientClusterFromBlob('group', groupIosTrap, 9, 33, 0)?.kind).toBe(
      'ios-ipad',
    );
    expect(inferOfflineClientClusterFromBlob('group', groupIosBubbleTrap, 2, 1, 0)?.kind).toBe(
      'ios-ipad',
    );
    expect(inferOfflineClientClusterFromBlob('group', groupIosTrap, 2, 2, 0)?.kind).toBe(
      'ios-ipad',
    );
    expect(inferOfflineClientClusterFromBlob('group', groupStrange21Only, 2, 1, 0)).toBeNull();
    // 群聊 2/1、9/33、2/17、2/3 均可仅凭缺 41511/41512/41521 判桌面端
    expect(inferOfflineClientClusterFromBlob('group', groupDesktop, 2, 1, 0)?.kind).toBe('desktop');
    expect(inferOfflineClientClusterFromBlob('group', groupDesktop, 9, 33, 0)?.kind).toBe(
      'desktop',
    );
    expect(inferOfflineClientClusterFromBlob('group', groupDesktopEmpty, 2, 17, 0)?.kind).toBe(
      'desktop',
    );
    expect(inferOfflineClientClusterFromBlob('group', groupDesktopEmpty, 2, 3, 0)?.kind).toBe(
      'desktop',
    );
    // 群聊 2/2、2/4096、2/16 仅在含 41528 或 41531 时判桌面端，否则因撞脸 iOS 返回 null
    expect(inferOfflineClientClusterFromBlob('group', groupDesktop, 2, 2, 0)?.kind).toBe('desktop');
    expect(inferOfflineClientClusterFromBlob('group', groupDesktop41528, 2, 2, 0)).toMatchObject({
      kind: 'desktop',
      basis: '合并分项缺 41511, 41512, 41521 且含 41528',
    });
    expect(inferOfflineClientClusterFromBlob('group', groupDesktop, 2, 4096, 0)?.kind).toBe(
      'desktop',
    );
    expect(inferOfflineClientClusterFromBlob('group', groupDesktop, 2, 16, 0)?.kind).toBe(
      'desktop',
    );
    expect(inferOfflineClientClusterFromBlob('group', groupDesktopEmpty, 2, 2, 0)).toBeNull();
    expect(inferOfflineClientClusterFromBlob('group', groupDesktopEmpty, 2, 4096, 0)).toBeNull();
    expect(inferOfflineClientClusterFromBlob('group', groupDesktopEmpty, 2, 16, 0)).toBeNull();
    // 群聊 6/0 语音暂缺桌面样本，只判 A/C
    expect(inferOfflineClientClusterFromBlob('group', groupAndroid, 6, 0, 0)?.kind).toBe(
      'android-main',
    );
    expect(inferOfflineClientClusterFromBlob('group', groupIosTrap, 6, 0, 0)?.kind).toBe(
      'ios-ipad',
    );
    expect(inferOfflineClientClusterFromBlob('group', groupDesktop, 6, 0, 0)).toBeNull();
    // 含 41511 缺 41512 的少数群消息（0.02%）、仅群名牌分项与合并转发/11/0 不强行归类
    expect(inferOfflineClientClusterFromBlob('group', groupAmbiguous, 2, 1, 0)).toBeNull();
    expect(inferOfflineClientClusterFromBlob('group', badgeOnly, 2, 1, 0)).toBeNull();
    expect(inferOfflineClientClusterFromBlob('group', groupDesktop, 8, 0, 0)).toBeNull();
    expect(inferOfflineClientClusterFromBlob('group', groupAndroid, 11, 0, 0)).toBeNull();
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
