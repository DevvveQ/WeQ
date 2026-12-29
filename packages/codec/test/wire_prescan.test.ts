import { describe, expect, it } from 'vitest';
import {
  BOT_MSG_EXT_WIRE_KEY,
  BOT_MSG_EXT_WIRE_KEY_HEX,
  BOT_PROFILE_MARK_WIRE_KEY,
  BOT_PROFILE_MARK_WIRE_KEY_HEX,
  ElementType,
  GRAY_TIP_GROUP_SUBTYPE_WIRE_BYTES,
  GROUP_HONOR_ICON_URLS,
  GROUP_HONOR_NAMES,
  GROUP_TIP_MEMBER_ADD_WIRE_BYTES,
  GrayTipSubType,
  ProtoMsg,
  TipGroupElementType,
  containsWireBytes,
  mayContainGroupInvitationGrayTip,
} from '../src';
import { MsgBody } from '../src/proto/msg/40800';
import { MsgDressBody } from '../src/proto/msg/40801';
import { ProfileExtBody } from '../src/proto/profile/21000';

const msgBodyCodec = new ProtoMsg(MsgBody);
const msgDressCodec = new ProtoMsg(MsgDressBody);
const profileExtCodec = new ProtoMsg(ProfileExtBody);

describe('wire_prescan 常量与群邀请灰条线格式预判', () => {
  it('52346 与 29100 的 wire 常量和十六进制表示与真实 Protobuf 编码完全一致', () => {
    expect(Buffer.from(BOT_MSG_EXT_WIRE_KEY).toString('hex').toUpperCase()).toBe(
      BOT_MSG_EXT_WIRE_KEY_HEX,
    );
    expect(Buffer.from(BOT_PROFILE_MARK_WIRE_KEY).toString('hex').toUpperCase()).toBe(
      BOT_PROFILE_MARK_WIRE_KEY_HEX,
    );

    const encoded40801 = msgDressCodec.encode({
      dress: { botInfo: { botType: 1 } },
    });
    expect(containsWireBytes(encoded40801, BOT_MSG_EXT_WIRE_KEY)).toBe(true);

    const encoded21000 = profileExtCodec.encode({
      ext: { miscFlags: { botMark: { botType: 2 } } },
    });
    expect(containsWireBytes(encoded21000, BOT_PROFILE_MARK_WIRE_KEY)).toBe(true);
  });

  it('精确匹配 KMEMBERADD 结构化入群灰条，拒绝仅含单字节 0x04 的非入群灰条', () => {
    const memberAddBlob = msgBodyCodec.encode({
      elements: [
        {
          elementType: ElementType.GRAY_TIP,
          subType: GrayTipSubType.GROUP_TIP,
          groupTipType: TipGroupElementType.KMEMBERADD,
          user1Uid: 'u_newcomer',
        },
      ],
    });
    expect(containsWireBytes(memberAddBlob, GRAY_TIP_GROUP_SUBTYPE_WIRE_BYTES)).toBe(true);
    expect(containsWireBytes(memberAddBlob, GROUP_TIP_MEMBER_ADD_WIRE_BYTES)).toBe(true);
    expect(mayContainGroupInvitationGrayTip(memberAddBlob)).toBe(true);
    expect(
      mayContainGroupInvitationGrayTip(memberAddBlob, { includeStructuredGroupTip: false }),
    ).toBe(false);

    // 禁言灰条同样是 subType=4，但 groupTipType=8 (KSHUTUP)，不得被预筛放行。
    const shutupBlob = msgBodyCodec.encode({
      elements: [
        {
          elementType: ElementType.GRAY_TIP,
          subType: GrayTipSubType.GROUP_TIP,
          groupTipType: TipGroupElementType.KSHUTUP,
        },
      ],
    });
    expect(mayContainGroupInvitationGrayTip(shutupBlob)).toBe(false);

    // 撤回灰条或任意含 0x04 长度字节的普通灰条不得被误判（修复旧 bytes.includes(4) Bug）。
    const revokeWithByte04 = msgBodyCodec.encode({
      elements: [
        {
          elementType: ElementType.GRAY_TIP,
          subType: GrayTipSubType.REVOKE,
          textContent: 'abcd', // length 4 -> contains byte 0x04
        },
      ],
    });
    expect(revokeWithByte04.includes(0x04)).toBe(true);
    expect(mayContainGroupInvitationGrayTip(revokeWithByte04)).toBe(false);
  });

  it('XML/JSON 含「加入」或实体/Unicode 转义的邀请灰条均能放行', () => {
    const xmlInvite = msgBodyCodec.encode({
      elements: [
        {
          elementType: ElementType.GRAY_TIP,
          subType: GrayTipSubType.XML_MSG,
          grayTipXmlContent:
            '<gtip><qq uid="u_a"/><nor txt="邀请"/><qq uid="u_b"/><nor txt="加入了群聊"/></gtip>',
        },
      ],
    });
    const xmlEntity = msgBodyCodec.encode({
      elements: [
        {
          elementType: ElementType.GRAY_TIP,
          subType: GrayTipSubType.XML_MSG,
          grayTipXmlContent: '<gtip><nor txt="&#21152;&#20837;"/></gtip>',
        },
      ],
    });
    const jsonUnicode = msgBodyCodec.encode({
      elements: [
        {
          elementType: ElementType.GRAY_TIP,
          subType: GrayTipSubType.JSON,
          tipJson: '{"items":[{"type":"nor","txt":"\\u52a0\\u5165"}]}',
        },
      ],
    });
    expect(mayContainGroupInvitationGrayTip(xmlInvite, { includeStructuredGroupTip: false })).toBe(
      true,
    );
    expect(mayContainGroupInvitationGrayTip(xmlEntity, { includeStructuredGroupTip: false })).toBe(
      true,
    );
    expect(
      mayContainGroupInvitationGrayTip(jsonUnicode, { includeStructuredGroupTip: false }),
    ).toBe(true);
    expect(mayContainGroupInvitationGrayTip(null)).toBe(false);
    expect(mayContainGroupInvitationGrayTip(new Uint8Array())).toBe(false);
  });

  it('群荣誉静态字典已迁至 @weq/codec 并导出', () => {
    expect(GROUP_HONOR_NAMES[1]).toBe('龙王');
    expect(GROUP_HONOR_ICON_URLS[1]).toContain('dragonking');
  });
});
