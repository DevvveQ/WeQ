// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { GrayTipSubType } from '@weq/codec';
import { toRenderElements, type RenderElement } from '@weq/service';
import {
  elementToAiText,
  elementsToAiText,
  elementAiPayload,
  mediaForElement,
} from '../src/main/mcp/msg_rich';

function poke(data: Record<string, unknown>): RenderElement {
  return { type: 'grayTipPoke', data } as unknown as RenderElement;
}
describe('WeQ AI poke event text uses the ONE shared codec parser', () => {
  it('uses decoded initiator and target names', () => {
    expect(
      elementToAiText(
        poke({
          actionInitiator: { uid: 'u_sender', nickname: '甲同学' },
          actionTarget: { uid: 'u_receiver', nickname: '乙同学' },
        }),
      ),
    ).toBe('[戳一戳: 甲同学 戳了 乙同学]');
  });
  it('uses WeQ actionAttributes fallback instead of parsing them downstream', () => {
    expect(
      elementToAiText(
        poke({
          actionAttributes: [
            { key: 'nick_str1', value: '目标' },
            { key: 'nick_str2', value: '发起人' },
            { key: 'uin_str1', value: '1000001' },
            { key: 'uin_str2', value: '1000002' },
          ],
        }),
      ),
    ).toBe('[戳一戳: 发起人 戳了 目标]');
  });
  it('retains visible QQ-number identity when nicknames are absent', () => {
    expect(
      elementToAiText(
        poke({
          actionAttributes: [
            { key: 'uin_str1', value: '1000001' },
            { key: 'uin_str2', value: '1000002' },
          ],
        }),
      ),
    ).toBe('[戳一戳: 1000002 戳了 1000001]');
  });
  it('uses the actual direction in a live-style gray tip even when actionInitiator is the recipient', () => {
    const event = poke({
      actionInitiator: { uid: 'u_target', nickname: '乙' },
      grayTipXmlContent:
        '<gtip><qq uin="u_actor" nm="甲"/><nor txt="拍了拍"/><qq uin="u_target"/></gtip>',
    });
    expect(elementToAiText(event)).toBe('[戳一戳: 甲 戳了 乙]');
    expect(elementAiPayload(event)).toMatchObject({
      initiatorUid: 'u_actor',
      targetUid: 'u_target',
    });
  });

  it('retains the XML event discriminator and identities through native-to-render conversion', () => {
    const [event] = toRenderElements([
      {
        kind: 'grayTipXml',
        subType: GrayTipSubType.XML_MSG,
        detailId: 1061,
        grayTipXmlContent:
          '<gtip><qq uid="u_actor" nm="甲"/><nor txt="拍了拍"/><qq uid="u_target" nm="乙"/></gtip>',
        actionInitiator: { uid: 'u_target' },
      },
    ]);
    expect(elementToAiText(event!)).toBe('[戳一戳: 甲 戳了 乙]');
    expect(elementAiPayload(event!)).toMatchObject({
      initiatorUid: 'u_actor',
      targetUid: 'u_target',
    });
    expect(elementToAiText({ type: 'grayTipXml', data: { grayTipXmlContent: '<gtip/>' } })).toBe(
      '[群提示]',
    );
  });

  it('retains raw payload and exposes structured identities', () => {
    const tipJson = JSON.stringify({
      items: [
        { type: 'qq', uid: 'u_target' },
        { type: 'qq', uid: 'u_actor' },
      ],
    });
    expect(elementAiPayload(poke({ tipJson }))).toMatchObject({
      targetUid: 'u_target',
      initiatorUid: 'u_actor',
      tipJson,
    });
  });
  it('unknown or malformed event is an event, never fabricated user sender', () => {
    expect(elementToAiText(poke({ tipJson: '{invalid' }))).toBe('[戳一戳]');
    expect(elementToAiText(poke({}))).toBe('[戳一戳]');
  });
  it('does not classify a generic gray tip with text as a poke', () => {
    const tipJson = JSON.stringify({
      align: 'center',
      items: [
        { type: 'url', txt: '甲的消息', jp: 'mqqapi://private?token=hidden' },
        { type: 'nor', txt: '被设为了' },
        { type: 'url', txt: '精华消息', jp: 'https://private.invalid' },
      ],
    });
    const el = poke({ tipJson });
    expect(elementToAiText(el)).toBe('甲的消息被设为了精华消息');
    expect(elementAiPayload(el)).toEqual({ tipJson });
    expect(
      elementToAiText(poke({ detailedId: 1, actionInitiator: { uid: 'u_actor' }, tipJson })),
    ).toBe('甲的消息被设为了精华消息');
    expect(elementToAiText(poke({ grayTipPlainText: '群内系统提示' }))).toBe('群内系统提示');
    expect(elementToAiText(poke({ actionInitiator: { uid: 'u_actor' }, tipJson }))).toBe(
      '甲的消息被设为了精华消息',
    );
    expect(
      elementToAiText(
        poke({
          detailedId: 1061,
          tipJson: JSON.stringify({ items: [{ type: 'nor', txt: '戳了戳' }] }),
        }),
      ),
    ).toBe('[戳一戳]');
  });
  it('group tips keep known event text and XML text is only a poke when identified', () => {
    expect(
      elementToAiText({
        type: 'grayTipGroup',
        data: { groupTipType: 1, user1Nick: '甲' },
      } as RenderElement),
    ).toBe('甲 加入了群聊');
    expect(
      elementToAiText({
        type: 'grayTipXml',
        data: { grayTipXmlContent: '<gtip><nor txt="系统正文"/></gtip>' },
      } as RenderElement),
    ).toBe('系统正文');
    expect(
      elementToAiText({
        type: 'grayTipXml',
        data: {
          detailId: 1061,
          grayTipXmlContent: '<gtip><qq nm="甲"/><nor txt="拍了拍"/><qq nm="乙"/></gtip>',
        },
      } as RenderElement),
    ).toBe('[戳一戳: 甲 戳了 乙]');
  });
  it('preserves other AI message text around a poke', () => {
    const elements = [
      { type: 'text', data: { textContent: '系统记录' } },
      poke({
        actionInitiator: { uid: 'u_a', nickname: '甲' },
        actionTarget: { uid: 'u_b', nickname: '乙' },
      }),
    ] as unknown as RenderElement[];
    expect(elementsToAiText(elements)).toBe('系统记录 [戳一戳: 甲 戳了 乙]');
  });
});

it('文件图片结构化标记不泄露原始路径，媒体详情只返回已验证的本机缩略图', async () => {
  const el = {
    type: 'file',
    data: {
      fileName: 'sample.png',
      fileSize: 42,
      fileToken: 'file-token',
      imgWidth: 1900,
      imgHeight: 2600,
      fileThumbLocalPath: '::NTOSFull::/synthetic/nt_data/File/Thumb/sample_750.jpg',
    },
  } as RenderElement;
  expect(elementAiPayload(el)).toEqual({ thumbnailDeclared: true });
  const checked: string[] = [];
  const result = await mediaForElement(
    {
      findFile: async () => ({ source: null, thumb: null }),
      resolveLocalFile: async (path) => {
        checked.push(path);
        return '/synthetic/nt_data/File/Thumb/sample_750.jpg';
      },
    },
    1,
    el,
  );
  expect(checked).toEqual(['/synthetic/nt_data/File/Thumb/sample_750.jpg']);
  expect(result).toMatchObject({
    kind: 'file',
    fileName: 'sample.png',
    width: 1900,
    height: 2600,
    thumbnailPath: '/synthetic/nt_data/File/Thumb/sample_750.jpg',
    foundLocally: true,
  });
  expect(result?.localPath).toBeUndefined();
  expect(
    elementAiPayload({ type: 'file', data: { fileName: 'sample.pdf' } } as RenderElement),
  ).toEqual({});

  // 无 QQ 声明路径但带 fileToken 的文件图片：标记为可补取，不冒充 thumbnailDeclared；
  // 媒体详情仅读已有本机缩略图缓存，不把缩略图写进 localPath。
  const tokenOnly = {
    type: 'file',
    data: {
      fileName: 'token-only.png',
      fileSize: 84,
      fileToken: 'file-token-2',
      imgWidth: 1200,
      imgHeight: 800,
    },
  } as RenderElement;
  expect(elementAiPayload(tokenOnly)).toEqual({ thumbnailFetchable: true });
  const cacheChecked: string[] = [];
  const tokenResult = await mediaForElement(
    {
      findFile: async () => ({ source: null, thumb: null }),
      resolveFileThumbnailCache: async (element) => {
        cacheChecked.push(String(element.data.fileToken ?? ''));
        return '/synthetic/cache/file-thumb/cached.jpg';
      },
    },
    1,
    tokenOnly,
  );
  expect(cacheChecked).toEqual(['file-token-2']);
  expect(tokenResult).toMatchObject({
    kind: 'file',
    fileName: 'token-only.png',
    width: 1200,
    height: 800,
    widthHeightLabel: '1200×800',
    thumbnailPath: '/synthetic/cache/file-thumb/cached.jpg',
    foundLocally: true,
  });
  expect(tokenResult?.localPath).toBeUndefined();
});

it('elementsToAiText merges Adelie streaming markdown chunks and drops partial fallback text', () => {
  expect(
    elementsToAiText([
      { type: 'actionBar', data: { rows: [[{ label: '点赞' }, { label: '点踩' }]] } },
      { type: 'markdown', data: { markdownContent: '蔗蓝是网', markdownTextSummary: '' } },
      { type: 'text', data: { textContent: '\n' } },
      { type: 'text', data: { textContent: '蔗蓝是网' } },
      {
        type: 'markdown',
        data: { markdownContent: '名啦，我们喜欢用这样的名字呢喵~', markdownTextSummary: '' },
      },
      { type: 'text', data: { textContent: '' } },
    ]),
  ).toBe('蔗蓝是网名啦，我们喜欢用这样的名字呢喵~');
});

it('renders recalled poke tips without classifying them as active poke events', () => {
  const compatOnly = poke({
    tipType: 1061,
    grayTipFlag48272: false,
    tipJson: JSON.stringify({
      align: 'center',
      items: [{ type: 'nor', txt: '若对方QQ版本过低，可能无法撤回。' }],
    }),
  });
  expect(elementToAiText(compatOnly)).toBe('[你撤回了一条戳一戳]');
  expect(elementAiPayload(compatOnly)).toEqual({
    recalledPoke: true,
    text: '你撤回了一条戳一戳',
    tipJson: JSON.stringify({
      align: 'center',
      items: [{ type: 'nor', txt: '若对方QQ版本过低，可能无法撤回。' }],
    }),
  });

  const withOriginal = poke({
    recalledPoke: true,
    recalledPokeHasOriginal: true,
    detailedId: 1061,
    tipJson: JSON.stringify({
      align: 'center',
      items: [
        { type: 'qq', uid: 'u_a', nm: '甲' },
        { type: 'nor', txt: '拍了拍' },
        { type: 'qq', uid: 'u_b', nm: '乙' },
      ],
    }),
  });
  expect(elementToAiText(withOriginal)).toBe('[甲拍了拍乙（已撤回）]');
});
