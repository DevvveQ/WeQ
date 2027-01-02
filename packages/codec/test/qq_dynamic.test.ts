import { describe, expect, it } from 'vitest';
import { BinaryWriter, WireType } from '@protobuf-ts/runtime';
import {
  ElementType,
  ProtoMsg,
  decodeElement,
  encodeElement,
  parseQqDynamicMiniCard,
  parseQqRichStatusText,
  qqDynamicContentText,
  qqDynamicSummaryText,
  resolveQqDynamicSubjects,
} from '../src';
import { MsgBody } from '../src/proto/msg/40800';

function buildVarintField(w: BinaryWriter, fieldNo: number, value: number | bigint) {
  w.tag(fieldNo, WireType.Varint).uint64(value);
}

function buildBytesField(w: BinaryWriter, fieldNo: number, bytes: Uint8Array) {
  w.tag(fieldNo, WireType.LengthDelimited).bytes(bytes);
}

function buildStringField(w: BinaryWriter, fieldNo: number, text: string) {
  w.tag(fieldNo, WireType.LengthDelimited).string(text);
}

function buildSyntheticMiniCardBase64(): string {
  const basic = new BinaryWriter();
  buildVarintField(basic, 1, 20);
  buildVarintField(basic, 2, 2);
  buildStringField(basic, 3, '合成大学');
  buildStringField(basic, 4, 'QQ群-合成交流群');
  buildVarintField(basic, 5, 3);

  const label1 = new BinaryWriter();
  buildStringField(label1, 1, '3个共同好友');
  const label2 = new BinaryWriter();
  buildStringField(label2, 1, '双鱼座');

  const qzone = new BinaryWriter();
  buildStringField(qzone, 1, '星海小站');
  buildStringField(qzone, 3, 'https://example.invalid/qzone-1.jpg');

  // RichStatus TLV: 0x91(4B) + 0x03(plain text) + 0x90(feedId, 应被忽略)
  const sigText = new TextEncoder().encode('穿行于合成星河');
  const feedId = new TextEncoder().encode('10002feedid');
  const richStatus = new Uint8Array(2 + 4 + 2 + sigText.length + 2 + feedId.length);
  let p = 0;
  richStatus[p++] = 0x91;
  richStatus[p++] = 4;
  p += 4;
  richStatus[p++] = 0x03;
  richStatus[p++] = sigText.length;
  richStatus.set(sigText, p);
  p += sigText.length;
  richStatus[p++] = 0x90;
  richStatus[p++] = feedId.length;
  richStatus.set(feedId, p);

  const quest = new BinaryWriter();
  buildStringField(quest, 1, 'U_internal_quest_id_001');
  buildStringField(quest, 2, '最喜欢的季节？');
  buildVarintField(quest, 4, 1778000000);
  buildStringField(quest, 5, '初秋傍晚吹过操场的风');

  const circle = new BinaryWriter();
  buildStringField(circle, 2, '{"qzone_first":true}');

  const root = new BinaryWriter();
  buildBytesField(root, 2, basic.finish());
  buildBytesField(root, 3, label1.finish());
  buildBytesField(root, 3, label2.finish());
  buildBytesField(root, 4, qzone.finish());
  buildBytesField(root, 6, richStatus);
  buildBytesField(root, 7, quest.finish());
  buildBytesField(root, 8, circle.finish());

  return Buffer.from(root.finish()).toString('base64');
}

describe('QQ_DYNAMIC (elementType=26 / TOFU)', () => {
  it('48182 按 uint64 解码不截断大号，48176 支持多段 repeated contentlist 往返', () => {
    const bigUin = 5000000001n;
    const msgCodec = new ProtoMsg(MsgBody);
    const encoded = msgCodec.encode({
      elements: [
        encodeElement({
          kind: 'qqDynamic',
          dynamicType: 22,
          dynamicId: '5000000001_100000002',
          dynamicFlag48174: 3,
          dynamicDesc: { mainDesc: '密友绑定提醒', subDesc: '#8C8C8C' },
          dynamicContents: [
            { mainDesc: '你们亲密度', subDesc: '#1A1C1E' },
            { mainDesc: '已超过 80% 用户', subDesc: '#FF6699' },
          ],
          dynamicCoverUrl: '',
          dynamicZoneLogoUrl: '',
          dynamicPublisherUin: [bigUin, 100000002n],
          dynamicMeta: '',
          dynamicTags: [],
        }),
      ],
    });

    const [wire] = msgCodec.decode(encoded).elements;
    expect(wire?.elementType).toBe(ElementType.QQ_DYNAMIC);
    const el = decodeElement(wire!);
    expect(el.kind).toBe('qqDynamic');
    if (el.kind !== 'qqDynamic') return;

    expect(el.dynamicPublisherUin).toEqual([bigUin, 100000002n]);
    expect(el.dynamicContents).toEqual([
      { mainDesc: '你们亲密度', subDesc: '#1A1C1E' },
      { mainDesc: '已超过 80% 用户', subDesc: '#FF6699' },
    ]);
    expect(el.dynamicDesc2).toEqual({ mainDesc: '你们亲密度', subDesc: '#1A1C1E' });
    expect(qqDynamicContentText(el)).toBe('你们亲密度已超过 80% 用户');
  });

  it('严格按 oidb_0xe9b 解析新好友迷你资料卡与 RichStatus 个签，不泄露内部 ID 和控制 JSON', () => {
    const meta = buildSyntheticMiniCardBase64();
    const card = parseQqDynamicMiniCard(meta);
    expect(card).toEqual({
      basic: {
        age: 20,
        gender: 'female',
        place: '合成大学',
        addFriendSource: 'QQ群-合成交流群',
        commonFriendCount: 3,
      },
      labels: ['3个共同好友', '双鱼座'],
      qzone: {
        spaceName: '星海小站',
        imageUrls: ['https://example.invalid/qzone-1.jpg'],
      },
      selectedPics: [],
      signatures: ['穿行于合成星河'],
      quests: [
        {
          id: 'U_internal_quest_id_001',
          question: '最喜欢的季节？',
          answer: '初秋傍晚吹过操场的风',
          time: 1778000000,
        },
      ],
      circleImages: [],
    });

    const summary = qqDynamicSummaryText({
      dynamicType: 11,
      dynamicFlag48174: 6,
      dynamicMeta: meta,
    });
    expect(summary).toContain('好友资料卡');
    expect(summary).toContain('合成大学');
    expect(summary).toContain('3个共同好友');
    expect(summary).toContain('个签「穿行于合成星河」');
    expect(summary).not.toContain('U_internal_quest_id_001');
    expect(summary).not.toContain('qzone_first');
    expect(summary).not.toContain('10002feedid');
  });

  it('RichStatus 解析对截断输入安全回退', () => {
    expect(parseQqRichStatusText(new Uint8Array([0x03, 0x10, 0x41]))).toBe('');
  });

  it('主体身份解析：busiid=11 不把 48182 里的自己当成对方，双人卡保留双方并把对方排前', () => {
    // MiniCard：48182 是自己，有会话 peer 时优先 peer
    expect(
      resolveQqDynamicSubjects({
        dynamicType: 11,
        dynamicFlag48174: 6,
        dynamicId: '207988066_3321266509',
        publisherUin: ['3321266509'],
        peer: { uin: '207988066', uid: 'u_peer_synthetic', name: '对方昵称' },
        selfUin: '3321266509',
      }),
    ).toEqual([{ uin: '207988066', uid: 'u_peer_synthetic', name: '对方昵称' }]);

    // MiniCard：无会话 peer 时从 dynamicId (<peer>_<self>) 提取对方，不误用自己
    expect(
      resolveQqDynamicSubjects({
        dynamicType: 11,
        dynamicFlag48174: 6,
        dynamicId: '207988066_3321266509',
        publisherUin: ['3321266509'],
        selfUin: '3321266509',
      }),
    ).toEqual([{ uin: '207988066' }]);

    // MiniCard：无会话 peer 且无 selfUin 时，用 48182([self]) 交叉排除 dynamicId(<self>_<peer>) 里的自己
    expect(
      resolveQqDynamicSubjects({
        dynamicType: 11,
        dynamicFlag48174: 6,
        dynamicId: '3321266509_207988066',
        publisherUin: ['3321266509'],
      }),
    ).toEqual([{ uin: '207988066' }]);

    // beancurstyle=9 / busiid=18 无 peer/selfUin 时不吞掉合法对方 uin
    expect(
      resolveQqDynamicSubjects({
        dynamicType: 18,
        dynamicFlag48174: 9,
        publisherUin: ['207988066'],
      }),
    ).toEqual([{ uin: '207988066' }]);

    // 双人卡：wire 上即使 [self, peer] 也能排成 [peer, self] 并保留双方
    expect(
      resolveQqDynamicSubjects({
        dynamicType: 22,
        dynamicFlag48174: 3,
        publisherUin: ['3321266509', '207988066'],
        selfUin: '3321266509',
      }),
    ).toEqual([{ uin: '207988066' }, { uin: '3321266509' }]);

    // 双人卡：缺 selfUin 但有 peer.uin 时同样把对方排前
    expect(
      resolveQqDynamicSubjects({
        dynamicType: 22,
        dynamicFlag48174: 3,
        publisherUin: ['3321266509', '207988066'],
        peer: { uin: '207988066', name: '对方' },
      }),
    ).toEqual([{ uin: '207988066', name: '对方' }, { uin: '3321266509' }]);
  });

  it('MiniCard 单个子块损坏不影响其余字段，encodeElement 忽略非法 uin 条目', () => {
    const basic = new BinaryWriter();
    buildStringField(basic, 3, '合成校区');
    const root = new BinaryWriter();
    buildBytesField(root, 2, basic.finish());
    // field 8 放损坏字节，应被局部捕获而不拖垮 field 2
    buildBytesField(root, 8, new Uint8Array([0xff, 0xff, 0xff]));
    const card = parseQqDynamicMiniCard(Buffer.from(root.finish()).toString('base64'));
    expect(card?.basic?.place).toBe('合成校区');

    const wire = encodeElement({
      kind: 'qqDynamic',
      dynamicType: 2,
      dynamicId: 'x',
      dynamicFlag48174: 1,
      dynamicCoverUrl: '',
      dynamicZoneLogoUrl: '',
      dynamicPublisherUin: ['', 'not-a-uin', '10002', -1, 10003n],
      dynamicMeta: '',
      dynamicTags: [],
    });
    expect(wire.dynamicPublisherUin).toEqual([10002n, 10003n]);
  });

  it('摘要不泄露 subDesc 十六进制色值', () => {
    const summary = qqDynamicSummaryText({
      dynamicType: 2,
      dynamicDesc: { mainDesc: '发布了动态', subDesc: '#8C8C8C' },
      dynamicContents: [{ mainDesc: '周末去海边吹风', subDesc: '#1A1C1E' }],
    });
    expect(summary).toBe('发布了动态：周末去海边吹风');
    expect(summary).not.toContain('#8C8C8C');
    expect(summary).not.toContain('#1A1C1E');
  });
});
