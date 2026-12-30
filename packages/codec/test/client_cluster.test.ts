import { describe, expect, it } from 'vitest';
import {
  analyzeOfflineClientCluster,
  analyzeOfflineClientClusterFromBlob,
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
  it('私聊兼容提示与双序号为 1 的首条文本不作为桌面证据', () => {
    const desktop = wrap40801(fieldVarint(41511, 0));
    const flash = '[闪照]请使用新版手机QQ查看闪照。';
    function check(text: string, seq = 5, clientSeq = 9) {
      const body = fieldLen(40800, [
        ...fieldVarint(45002, 1),
        ...fieldLen(45101, [...Buffer.from(text)]),
      ]);
      const offline = inferOfflineClientCluster('c2c_msg_table', {
        '40003': String(seq),
        '40005': BigInt(clientSeq),
        '40011': 2,
        '40012': 1,
        '40013': 0,
        '40800': { data: hex(Uint8Array.from(body)) },
        '40801': desktop,
      });
      const live = inferLiveClientClusterFromElems(
        'c2c',
        [{ text: { str: text } }, { generalFlags: { font: { fontId2: 0 } } }],
        { seq, clientSeq },
      );
      expect(live.elemTags).toEqual([1, 37]);
      expect(live.cluster).toBe(offline?.kind ?? null);
      return live.cluster;
    }
    expect(check(flash)).toBeNull();
    expect(check('[戳一戳]请使用最新版手机QQ体验新功能')).toBeNull();
    expect(check('请求添加你为好友')).toBeNull();
    expect(check('我们已成功添加为好友，现在可以开始聊天啦～', 2, 10)).toBeNull();
    expect(check('我们已成功添加为好友，现在可以开始聊天啦～', 2, 0)).toBeNull();
    expect(check('[位置共享]请在新版手机QQ查看。', 20, 12775)).toBeNull();
    expect(check('发送了一条泡泡消息，请在最新版本手机QQ查看。', 21, 2250)).toBeNull();
    expect(check('请查看群内的班级作业 (系统发送的提醒，无需回复)', 22, 3300)).toBeNull();
    expect(check('自定义验证', 1, 1)).toBeNull();
    // 普通聊天碰巧走到 clientSeq=10 不应误杀
    expect(check('这个可以无限用', 9152, 10)).toBe('desktop');
    expect(check('你好', 1, 42)).toBe('desktop');
    expect(check('你好', 42, 1)).toBe('desktop');
    expect(check('提示内容是' + flash)).toBe('desktop');
    // 重加好友验证上下文显式撤回桌面推断
    const verifyBody = fieldLen(40800, [
      ...fieldVarint(45002, 1),
      ...fieldLen(45101, [...Buffer.from('自定义重加验证')]),
    ]);
    expect(
      analyzeOfflineClientCluster(
        'c2c_msg_table',
        {
          '40003': '51',
          '40005': 1n,
          '40011': 2,
          '40012': 1,
          '40013': 0,
          '40800': { data: hex(Uint8Array.from(verifyBody)) },
          '40801': desktop,
        },
        { friendVerifyContext: true },
      ).hint,
    ).toBeNull();
  });

  it('实时私聊区分 3233/3130 系统代发、NT 桌面 1,9,37 与经典 PCQQ 1,37,9', () => {
    const elems1379 = [
      { text: { str: '普通文本' } },
      { generalFlags: { font: { fontId2: 0 } } },
      { bubble: {} },
    ];
    const elems1937 = [
      { text: { str: '普通文本' } },
      { bubble: {} },
      { generalFlags: { font: { fontId2: 0 } } },
    ];
    // 3233 / 3130 系统通道一律不推端簇，但保留 elemTags 排障
    expect(
      inferLiveClientClusterFromElems('c2c', elems1379, { seq: 51, clientSeq: 1, fromAppId: 3233 }),
    ).toEqual({ cluster: null, elemTags: [1, 37, 9], basis: null });
    expect(
      inferLiveClientClusterFromElems('c2c', elems1937, {
        seq: 10,
        clientSeq: 20,
        fromAppId: 3130,
      }),
    ).toEqual({ cluster: null, elemTags: [1, 9, 37], basis: null });
    // NT 桌面（fromAppId=1001）要求 bubble 不在 generalFlags 之后，拒绝 1,37,9，放行 1,9,37 与 1,45,9,37
    expect(
      inferLiveClientClusterFromElems('c2c', elems1379, {
        seq: 20,
        clientSeq: 30,
        fromAppId: 1001,
      }),
    ).toMatchObject({ cluster: null, elemTags: [1, 37, 9] });
    expect(
      inferLiveClientClusterFromElems('c2c', elems1937, {
        seq: 20,
        clientSeq: 30,
        fromAppId: 1001,
      }),
    ).toMatchObject({ cluster: 'desktop', elemTags: [1, 9, 37] });
    expect(
      inferLiveClientClusterFromElems(
        'c2c',
        [
          { text: { str: '回复' } },
          { replyElement: {} },
          { bubble: {} },
          { generalFlags: { font: { fontId2: 0 } } },
        ],
        { seq: 21, clientSeq: 31, fromAppId: 1001 },
      ),
    ).toMatchObject({ cluster: 'desktop', elemTags: [1, 45, 9, 37] });
    // 经典 PCQQ（fromAppId=1）实测私聊会发 1,37,9，保留 desktop 以支撑相邻图片 sequenceHint
    expect(
      inferLiveClientClusterFromElems('c2c', elems1379, {
        seq: 10594,
        clientSeq: 21882,
        fromAppId: 1,
      }),
    ).toMatchObject({ cluster: 'desktop', elemTags: [1, 37, 9] });
    // 其他非 1001/1 业务 fromAppId 不参与私聊桌面端簇推断
    expect(
      inferLiveClientClusterFromElems('c2c', elems1937, {
        seq: 20,
        clientSeq: 30,
        fromAppId: 3214,
      }),
    ).toMatchObject({ cluster: null, elemTags: [1, 9, 37] });
  });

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

  it('群聊 Android 四项联合，非纯文本不套用苹果和桌面组合', () => {
    const badge = fieldVarint(41502, 2);
    const entry = fieldVarint(41502, 0);
    const four = [41511, 41512, 41521, 41532];
    const blob = (tags: number[]) =>
      wrap40801(badge, [...entry, ...tags.flatMap((tag) => fieldVarint(tag, 0))]);
    const android = blob(four);
    expect(parse40801MergedFields(android).entryCount).toBe(2);
    const types = [
      [2, 1],
      [9, 33],
      [2, 17],
      [2, 3],
      [2, 2],
      [2, 4096],
      [2, 16],
      [6, 0],
    ] as const;
    for (const [type, sub] of types) {
      const infer = (b: Uint8Array) => inferOfflineClientClusterFromBlob('group', b, type, sub, 0);
      expect(infer(android)?.kind).toBe('android-main');
      for (const tag of four) expect(infer(blob(four.filter((t) => t !== tag)))).toBeNull();
      for (const bubble of [0, 1]) {
        for (const keys of [[], [41511, 41512], [41511], [41512]]) {
          for (const extra of [[], [41528], [41531], [41528, 41531]]) {
            const result = infer(
              wrap40801(badge, [
                ...entry,
                ...fieldVarint(41510, bubble),
                ...[...keys, ...extra].flatMap((tag) => fieldVarint(tag, 0)),
              ]),
            );
            if (type === 2 && sub === 1 && keys.length === 2 && extra.includes(41528))
              expect(result?.kind).toBe('ios-ipad');
            else if (type === 2 && sub === 1 && !keys.length && extra.length === 2)
              expect(result?.kind).toBe('desktop');
            else expect(result).toBeNull();
          }
        }
      }
    }
    for (const [type, sub] of [
      [8, 0],
      [11, 0],
    ] as const)
      expect(inferOfflineClientClusterFromBlob('group', android, type, sub, 0)).toBeNull();
  });

  it('群纯文本的六项字段全部 64 种组合在实时和落库后结果一致', () => {
    // 位顺序：气泡文字、子气泡、会员标记、子字体、挂件、字体。
    const expected = new Map<number, string>();
    for (const mask of [15, 31, 47, 63]) expected.set(mask, 'android-main');
    for (const mask of [19, 23, 27, 43, 51, 55, 59]) expected.set(mask, 'ios-ipad');
    expected.set(48, 'desktop');
    for (let mask = 0; mask < 64; mask++) {
      const has = (bit: number) => Boolean(mask & (1 << bit));
      const flags = {
        ...(has(0) && { bubbleDiyTextId: 0 }),
        ...(has(1) && { flag16: 0 }),
        ...(has(4) && { widgetId: 0 }),
        font: {
          ...(has(2) && { flag55: 0 }),
          ...(has(3) && { flag41: 0 }),
          ...(has(5) && { fontId2: 0 }),
        },
      };
      const elems = [
        { text: {} },
        { bubble: { id: 1 } },
        { generalFlags: flags },
        { extraInfo: {} },
      ];
      const live = inferLiveClientClusterFromElems('group', elems);
      const tags = [41511, 41512, 41521, 41532, 41528, 41531].filter((_, i) => has(i));
      const blob = wrap40801(
        fieldVarint(41502, 2),
        fieldVarint(41510, 1),
        tags.flatMap((tag) => fieldVarint(tag, 0)),
      );
      const offline = inferOfflineClientClusterFromBlob('group', blob, 2, 1, 0);
      expect(offline?.kind, String(mask)).toBe(expected.get(mask));
      expect(live.cluster, String(mask)).toBe(expected.get(mask) ?? null);
      expect(live.elemTags).toEqual([1, 9, 37, 16]);
      // 非纯文本沿用实时双项规则，不使用群纯文本的苹果或桌面分支。
      const nonText = has(2) && has(3) ? 'android-main' : null;
      expect(
        inferLiveClientClusterFromElems('group', [...elems, { replyElement: {} }]).cluster,
      ).toBe(nonText);
      expect(
        inferLiveClientClusterFromElems('group', [{ generalFlags: flags }, { commonElem: {} }])
          .cluster,
      ).toBe(nonText);
    }
  });

  it('实时仅有子字体或 55 时两端都不猜，保留元素顺序', () => {
    for (const scope of ['group', 'c2c'] as const) {
      for (const font of [{ flag41: 0 }, { flag55: 1 }]) {
        expect(
          inferLiveClientClusterFromElems(scope, [
            { text: {} },
            { generalFlags: { flag16: 0, font: { ...font, flag96: 0 } } },
          ]),
        ).toEqual({ cluster: null, elemTags: [1, 37], basis: null });
      }
    }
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

    const aiAgent = wrap40801([
      ...fieldVarint(41502, 22),
      ...fieldLen(52346, fieldVarint(29101, 2)),
    ]);
    expect(inferOfflineClientClusterFromBlob('group', aiAgent, 2, 2, 0)).toMatchObject({
      kind: 'bot',
      botType: 2,
      botSource: 'ai-agent',
      shortLabel: 'AI 智能体',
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
      rule: 'gf-41-55',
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
      rule: 'gf-41-55',
      elemTags: [37, 9, 53],
    });

    const iosText = [
      { generalFlags: { bubbleDiyTextId: 0, flag16: 0, widgetId: 0, font: { flag96: 0 } } },
      { bubble: { id: 0 } },
      { text: { str: 'hi' } },
    ];
    expect(inferLiveClientClusterFromElems('c2c', iosText)).toMatchObject({
      cluster: 'ios-ipad',
      rule: 'c2c-gf-16-96',
      elemTags: [37, 9, 1],
    });

    const desktopText = [
      { text: { str: 'hi' } },
      { bubble: { id: 0 } },
      { generalFlags: { bubbleDiyTextId: 0, widgetId: 0, font: { fontId2: 0, flag25: 0 } } },
    ];
    expect(inferLiveClientClusterFromElems('c2c', desktopText)).toMatchObject({
      cluster: 'desktop',
      rule: 'c2c-elem-order-desktop',
      elemTags: [1, 9, 37],
    });
    const desktopReply = [
      { replyElement: { replayMsgSeq: 1 } },
      { text: { str: 'hi' } },
      { bubble: { id: 0 } },
      { generalFlags: { bubbleDiyTextId: 0, widgetId: 0, font: { fontId2: 0, flag25: 0 } } },
    ];
    expect(inferLiveClientClusterFromElems('c2c', desktopReply)).toMatchObject({
      cluster: 'desktop',
      elemTags: [45, 1, 9, 37],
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

  it('私聊图片与表情包缺 41512 / 19.96 时按 40800.45424 与 extBizInfo.1.11.31 弱推断 iOS/iPad', () => {
    const md5Lower = [...Buffer.from('cb05f44501a7d3d6c2ed7e626071df60', 'ascii')];
    const md5Upper = [...Buffer.from('9AB7E00A7890D85EC99B3FA4F362EB4B', 'ascii')];
    const wrap40800Pic = (md5?: number[]) =>
      Uint8Array.from(
        fieldLen(40800, [
          ...fieldVarint(45002, 2),
          ...(md5 !== undefined ? fieldLen(45424, md5) : []),
        ]),
      );
    const wrapCommonElemPic = (md5?: number[]) =>
      Uint8Array.from(
        fieldLen(2, fieldLen(1, fieldLen(11, md5 !== undefined ? fieldLen(31, md5) : []))),
      );
    const nonAndroid40801 = wrap40801([...fieldVarint(41511, 0), ...fieldVarint(41531, 65536)]);
    const android40801 = wrap40801([
      ...fieldVarint(41511, 0),
      ...fieldVarint(41512, 0),
      ...fieldVarint(41519, 0),
    ]);
    const trap41532 = wrap40801([...fieldVarint(41511, 0), ...fieldVarint(41532, 0)]);
    const bot40801 = wrap40801([
      ...fieldVarint(41502, 22),
      ...fieldLen(52346, fieldVarint(29101, 1)),
    ]);

    // 离线 40800.45424：仅私聊 2/2、2/4096 且 sendType=0/2 生效；空串、缺失、非 32-hex 保持 null
    expect(
      inferOfflineClientClusterFromBlob('c2c', nonAndroid40801, 2, 2, 0, wrap40800Pic(md5Lower)),
    ).toMatchObject({
      kind: 'ios-ipad',
      shortLabel: 'iOS / iPad',
      note: expect.stringContaining('转发'),
    });
    expect(
      inferOfflineClientClusterFromBlob('c2c', nonAndroid40801, 2, 2, 2, wrap40800Pic(md5Lower)),
    ).toMatchObject({ kind: 'ios-ipad' });
    expect(
      inferOfflineClientClusterFromBlob('c2c', nonAndroid40801, 2, 4096, 0, wrap40800Pic(md5Upper)),
    ).toMatchObject({ kind: 'ios-ipad' });
    expect(
      inferOfflineClientClusterFromBlob('c2c', nonAndroid40801, 2, 2, 0, wrap40800Pic([])),
    ).toBeNull();
    expect(
      inferOfflineClientClusterFromBlob('c2c', nonAndroid40801, 2, 2, 0, wrap40800Pic(undefined)),
    ).toBeNull();
    expect(
      inferOfflineClientClusterFromBlob(
        'c2c',
        nonAndroid40801,
        2,
        2,
        0,
        wrap40800Pic([...Buffer.from('not-a-hex-string', 'ascii')]),
      ),
    ).toBeNull();
    expect(
      inferOfflineClientClusterFromBlob('c2c', nonAndroid40801, 2, 2, 1, wrap40800Pic(md5Lower)),
    ).toBeNull();
    expect(
      inferOfflineClientClusterFromBlob('c2c', trap41532, 2, 2, 0, wrap40800Pic(md5Lower)),
    ).toBeNull();
    expect(
      inferOfflineClientClusterFromBlob('c2c', android40801, 2, 2, 0, wrap40800Pic(md5Lower))?.kind,
    ).toBe('android-main');
    expect(
      inferOfflineClientClusterFromBlob('c2c', bot40801, 2, 2, 0, wrap40800Pic(md5Lower))?.kind,
    ).toBe('bot');
    expect(
      inferOfflineClientClusterFromBlob('group', nonAndroid40801, 2, 2, 0, wrap40800Pic(md5Lower)),
    ).toBeNull();
    expect(
      inferOfflineClientCluster('c2c_msg_table', {
        '40011': 2,
        '40012': 2,
        '40013': 2,
        '40801': { data: hex(nonAndroid40801) },
        '40800': { data: hex(wrap40800Pic(md5Lower)) },
      })?.kind,
    ).toBe('ios-ipad');

    // 实时 extBizInfo.1.11.31：空串（桌面端）保持 null，32 位 hex 非空且排除 Android 时弱推断 iOS/iPad
    const liveIosPic = [
      { commonElem: { serviceType: 48, businessType: 10, pbElem: wrapCommonElemPic(md5Lower) } },
      { bubble: { id: 0 } },
      { generalFlags: { bubbleDiyTextId: 0, widgetId: 0, font: { fontId2: 0 } } },
    ];
    expect(inferLiveClientClusterFromElems('c2c', liveIosPic)).toMatchObject({
      cluster: 'ios-ipad',
      rule: 'c2c-pic-md5',
      elemTags: [53, 9, 37],
    });
    const liveDesktopPic = [
      { commonElem: { serviceType: 48, businessType: 10, pbElem: wrapCommonElemPic([]) } },
      { bubble: { id: 0 } },
      { generalFlags: { bubbleDiyTextId: 0, widgetId: 0, font: { fontId2: 0 } } },
    ];
    expect(inferLiveClientClusterFromElems('c2c', liveDesktopPic)).toEqual({
      cluster: null,
      elemTags: [53, 9, 37],
      basis: null,
    });
    const matchedGroup = analyzeOfflineClientClusterFromBlob(
      'group',
      wrap40801([
        ...fieldVarint(41511, 0),
        ...fieldVarint(41512, 0),
        ...fieldVarint(41521, 0),
        ...fieldVarint(41532, 0),
      ]),
      2,
      1,
      0,
    );
    expect(matchedGroup.hint?.kind).toBe('android-main');
    expect(matchedGroup.diagnostic.presentTags).toEqual([41511, 41512, 41521, 41532]);
    expect(matchedGroup.diagnostic.missingTags).toEqual([41528, 41531]);
    const matchedC2c = analyzeOfflineClientClusterFromBlob(
      'c2c',
      wrap40801([...fieldVarint(41511, 0), ...fieldVarint(41512, 0)]),
      2,
      1,
      0,
    );
    expect(matchedC2c.hint?.kind).toBe('ios-ipad');
    expect(matchedC2c.diagnostic.presentTags).toEqual([41511, 41512]);
    expect(matchedC2c.diagnostic.missingTags).toEqual([
      41519, 41520, 41521, 41522, 41523, 41524, 41525, 41532,
    ]);
    const liveAndroidFlag = [
      { commonElem: { serviceType: 48, businessType: 10, pbElem: wrapCommonElemPic(md5Lower) } },
      { generalFlags: { font: { flag51: 0 } } },
    ];
    expect(inferLiveClientClusterFromElems('c2c', liveAndroidFlag).cluster).toBeNull();
    expect(inferLiveClientClusterFromElems('group', liveIosPic).cluster).toBeNull();
  });

  it('区分缺字段、规则不适用、跨平台重合与有效特征', () => {
    const emptyGroupReply = wrap40801([
      ...fieldVarint(41502, 0),
      ...fieldVarint(41510, 0),
      ...fieldVarint(41519, 337),
      ...fieldVarint(41522, 0),
    ]);
    const replyAnalysis = analyzeOfflineClientClusterFromBlob('group', emptyGroupReply, 9, 33, 0);
    expect(replyAnalysis.diagnostic.status).toBe('unmatched');
    expect(replyAnalysis.hint).toBeNull();
    expect(replyAnalysis.diagnostic.reason).toContain('6 个字段均未出现');
    expect(replyAnalysis.diagnostic.missingTags).toEqual([
      41511, 41512, 41521, 41528, 41531, 41532,
    ]);

    const groupIosOnReply = wrap40801([
      ...fieldVarint(41502, 0),
      ...fieldVarint(41511, 0),
      ...fieldVarint(41512, 0),
      ...fieldVarint(41528, 0),
    ]);
    const disabledAnalysis = analyzeOfflineClientClusterFromBlob(
      'group',
      groupIosOnReply,
      9,
      33,
      0,
    );
    expect(disabledAnalysis.diagnostic.status).toBe('ambiguous');
    expect(disabledAnalysis.hint).toBeNull();
    expect(disabledAnalysis.diagnostic.reason).toContain('引用回复（9/33）');
    expect(disabledAnalysis.diagnostic.reason).toContain('未启用该推断');

    const groupPartial = wrap40801([
      ...fieldVarint(41502, 0),
      ...fieldVarint(41511, 0),
      ...fieldVarint(41512, 0),
      ...fieldVarint(41521, 0),
    ]);
    const partialAnalysis = analyzeOfflineClientClusterFromBlob('group', groupPartial, 2, 1, 0);
    expect(partialAnalysis.hint).toBeNull();
    expect(partialAnalysis.diagnostic.reason).toContain('41521 与 41532 未同时出现');

    const no40801 = analyzeOfflineClientCluster('group_msg_table', {
      '40011': 2,
      '40012': 1,
      '40013': 1,
    });
    expect(no40801.diagnostic.status).toBe('no-fields');
    expect(no40801.hint).toBeNull();
    expect(no40801.diagnostic.reason).toContain('没有 40801');

    const forwardCopy = analyzeOfflineClientClusterFromBlob('group', emptyGroupReply, 2, 1, 4);
    expect(forwardCopy.hint).toBeNull();
    expect(forwardCopy.diagnostic.reason).toContain('转发副本');
    expect(forwardCopy.diagnostic.reason).toContain('透传');

    const mergedForward = analyzeOfflineClientClusterFromBlob('c2c', emptyGroupReply, 8, 0, 0);
    expect(mergedForward.diagnostic.status).toBe('unsupported');
    expect(mergedForward.hint).toBeNull();
    expect(mergedForward.diagnostic.reason).toContain('合并转发（8/0）');

    const c2cTrap = wrap40801([
      ...fieldVarint(41502, 0),
      ...fieldVarint(41511, 0),
      ...fieldVarint(41532, 0),
    ]);
    const trapAnalysis = analyzeOfflineClientClusterFromBlob('c2c', c2cTrap, 2, 1, 0);
    expect(trapAnalysis.hint).toBeNull();
    expect(trapAnalysis.diagnostic.reason).toContain('含 41532');

    const c2cPicNoMd5 = wrap40801([...fieldVarint(41502, 0), ...fieldVarint(41511, 0)]);
    const picAnalysis = analyzeOfflineClientClusterFromBlob('c2c', c2cPicNoMd5, 2, 2, 0);
    expect(picAnalysis.hint).toBeNull();
    expect(picAnalysis.diagnostic.reason).toContain('40800.45424');

    const stickerAnalysis = analyzeOfflineClientClusterFromBlob('c2c', c2cPicNoMd5, 2, 4096, 0);
    expect(stickerAnalysis.hint).toBeNull();

    expect(picAnalysis.diagnostic.reason).toContain('约两成');
    expect(stickerAnalysis.diagnostic.reason).toContain('5/208');
    expect(no40801.messageType).toBe('纯文本');
    expect(
      analyzeOfflineClientClusterFromBlob('group', new Uint8Array([1]), 2, 1, 0).diagnostic.status,
    ).toBe('unparsed');
    const noVipGroupReply = wrap40801([...fieldVarint(41502, 0), ...fieldVarint(41510, 0)]);
    const noVipAnalysis = analyzeOfflineClientClusterFromBlob('group', noVipGroupReply, 9, 33, 0);
    expect(noVipAnalysis.diagnostic.reason).not.toContain('基础会员/铭牌');

    const groupDesktop = wrap40801([
      ...fieldVarint(41502, 0),
      ...fieldVarint(41528, 0),
      ...fieldVarint(41531, 0),
    ]);
    const desktopAnalysis = analyzeOfflineClientClusterFromBlob('group', groupDesktop, 2, 1, 0);
    expect(desktopAnalysis.diagnostic.status).toBe('matched');
    expect(desktopAnalysis.hint?.kind).toBe('desktop');

    const otherTable = analyzeOfflineClientCluster('data_line_msg_table', {});
    expect(otherTable.hint).toBeNull();
    expect(otherTable.diagnostic.reason).toContain('data_line_msg_table');
  });
});
