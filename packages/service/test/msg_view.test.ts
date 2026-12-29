import { describe, expect, it } from 'vitest';
import { ElementType, TipGroupElementType, type Element } from '@weq/codec';
import { renderDecodedElements, toRenderElements } from '../src/account/msg_view';

describe('msg_view RenderElement 源头去 BigInt 与非 JSON 归一化', () => {
  it('将 elementId / origMsgId / replyOrigMsgIdRef / muteInfo.timestamp / surpriseId 统一归一化为 string', () => {
    const elements: Element[] = [
      {
        kind: 'text',
        elementType: ElementType.TEXT,
        elementId: 9007199254740993123n,
        isSender: true,
        subType: 0,
        textContent: 'hello',
      } as unknown as Element,
      {
        kind: 'face',
        elementType: ElementType.FACE,
        elementId: 42n,
        isSender: false,
        subType: 3,
        faceId: 497,
        faceText: '超级表情',
        surpriseId: Uint8Array.of(0x0a, 0xbc, 0x01),
      } as unknown as Element,
      {
        kind: 'reply',
        elementType: ElementType.REPLY,
        elementId: 99n,
        isSender: false,
        subType: 0,
        origSenderUid: 'u_peer',
        origMsgSeq: 12,
        origSenderUin: 10001,
        origMsgTime: 1700000000,
        origMsgId: 7312345678901234567n,
        origMsgIndex: 0,
        origElements: [],
        replyOrigMsgIdRef: 7312345678901234568n,
      } as unknown as Element,
      {
        kind: 'grayTipGroup',
        elementType: ElementType.GRAY_TIP,
        elementId: 100n,
        isSender: false,
        subType: 4,
        groupTipType: TipGroupElementType.KSHUTUP,
        muteInfo: {
          operator: { uid: 'u_admin' },
          mutedUser: { uid: 'u_member', groupNick: '成员' },
          timestamp: 1700001234n,
          duration: 600,
        },
      } as unknown as Element,
    ];

    const rendered = toRenderElements(elements);
    expect(() => JSON.stringify(rendered)).not.toThrow();

    expect(rendered[0]).toMatchObject({
      type: 'text',
      data: { elementId: '9007199254740993123', textContent: 'hello' },
    });
    expect(rendered[1]).toMatchObject({
      type: 'face',
      data: { elementId: '42', surpriseId: '0abc01' },
    });
    expect(rendered[2]).toMatchObject({
      type: 'reply',
      data: {
        elementId: '99',
        origMsgId: '7312345678901234567',
        replyOrigMsgIdRef: '7312345678901234568',
      },
    });
    expect(rendered[3]).toMatchObject({
      type: 'grayTipGroup',
      data: {
        elementId: '100',
        muteInfo: {
          timestamp: '1700001234',
          duration: 600,
        },
      },
    });
  });

  it('renderDecodedElements 同样将嵌套 reply 与 bubbleVideo 的 BigInt 归一化为 string', () => {
    const rendered = renderDecodedElements([
      {
        kind: 'reply',
        elementId: 5n,
        origMsgId: 1234567890123456789n,
        replyOrigMsgIdRef: 1234567890123456790n,
        origElements: [{ kind: 'text', elementId: 6n, textContent: 'quoted' }],
      },
      {
        kind: 'bubbleVideo',
        elementId: 7n,
        fileToken: 'v1',
        videoToken: 'c1',
      },
    ]);
    expect(() => JSON.stringify(rendered)).not.toThrow();
    expect(rendered[0]).toMatchObject({
      type: 'reply',
      data: {
        elementId: '5',
        origMsgId: '1234567890123456789',
        replyOrigMsgIdRef: '1234567890123456790',
        origElements: [{ type: 'text', data: { elementId: '6', textContent: 'quoted' } }],
      },
    });
    expect(rendered[1]).toMatchObject({
      type: 'bubbleVideo',
      data: { elementId: '7', fileToken: 'v1', videoToken: 'c1' },
    });
  });
});
