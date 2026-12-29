import { describe, expect, it } from 'vitest';
import { matchesMediaElement, matchesMediaElementKind } from '../src/common/media_match';
import {
  createGrayTipPersonKey,
  extractGrayTipJsonMsgSeq,
  extractGrayTipJsonUrl,
  extractGrayTipPersonUinFromUrl,
  grayTipJsonPersonParam,
  normalizePositiveSeq,
  parseGrayTipLink,
  resolveTipImgRef,
} from '../src/common/gray_tip_link';
import { locationCoordinate, locationPoint, readLocationArk } from '../src/common/arkCards';

describe('media_match', () => {
  it('统一匹配 codec Element 与 RenderElement 的 video / bubbleVideo / file / ptt 与 videoPart', () => {
    const rawVideo = { kind: 'bubbleVideo', fileToken: 'vid-1', videoToken: 'cov-1' };
    const renderVideo = { type: 'video', data: { fileToken: 'vid-2', videoToken: 'cov-2' } };
    const renderFile = { type: 'file', data: { fileToken: 'file-1' } };
    const rawPtt = { kind: 'ptt', fileToken: 'ptt-1' };

    expect(matchesMediaElementKind(rawVideo, 'video')).toBe(true);
    expect(matchesMediaElementKind(rawVideo, 'file')).toBe(false);
    expect(matchesMediaElement(rawVideo, 'video', 'vid-1', 'original')).toBe(true);
    expect(matchesMediaElement(rawVideo, 'video', 'vid-1', 'cover')).toBe(false);
    expect(matchesMediaElement(rawVideo, 'video', 'cov-1', 'cover')).toBe(true);
    expect(matchesMediaElement(rawVideo, 'video', 'cov-1', 'original')).toBe(false);
    expect(matchesMediaElement(rawVideo, 'video', 'cov-1')).toBe(true);
    expect(matchesMediaElement(rawVideo, 'video', '')).toBe(true);

    expect(matchesMediaElement(renderVideo, 'video', 'vid-2', 'original')).toBe(true);
    expect(matchesMediaElement(renderVideo, 'video', 'cov-2', 'cover')).toBe(true);
    expect(matchesMediaElement(renderVideo, 'video', 'other')).toBe(false);

    expect(matchesMediaElement(renderFile, 'file', 'file-1')).toBe(true);
    expect(matchesMediaElement(renderFile, 'ptt', 'file-1')).toBe(false);
    expect(matchesMediaElement(rawPtt, 'ptt', 'ptt-1')).toBe(true);
    expect(matchesMediaElement(null, 'video', 'vid-1')).toBe(false);
  });
});

describe('gray_tip_link & location_ark', () => {
  it('解析灰条链接、消息序号、人物参数与内置图标', () => {
    expect(normalizePositiveSeq('00123')).toBe('');
    expect(normalizePositiveSeq('9007199254740993123')).toBe('9007199254740993123');
    expect(normalizePositiveSeq(42n)).toBe('42');
    expect(normalizePositiveSeq(0)).toBe('');

    expect(
      parseGrayTipLink({ url: 'mqqapi://ntgroup/essence?msgSeq=88&groupCode=123456' }),
    ).toEqual({ kind: 'message', seq: '88', groupCode: '123456' });
    expect(
      parseGrayTipLink({ url: 'https://qun.qq.com/essence/index?gc=123456&seq=99' }),
    ).toMatchObject({ kind: 'group-essence', groupCode: '123456', seq: '99' });
    expect(
      parseGrayTipLink({
        url: 'mqqapi://card/show_pslcard?src_type=internal&uin=10001000',
      }),
    ).toEqual({ kind: 'person', uin: '10001000' });
    expect(
      extractGrayTipPersonUinFromUrl('mqqapi://card/show_pslcard?card_type=group&uin=10001000'),
    ).toBe('');
    expect(extractGrayTipJsonUrl({ param: { url: 'https://example.com/a' }, jp: '5' })).toBe(
      'https://example.com/a',
    );
    expect(extractGrayTipJsonMsgSeq({ local_jp: 58, param: { seq: '777' } })).toBe('777');
    expect(grayTipJsonPersonParam({ type: 'url', jp: '5', param: ['123456'] })).toBe('123456');

    const nextKey = createGrayTipPersonKey();
    expect(nextKey(['u_a'], 'A')).toBe('["u_a"]:0');
    expect(nextKey(['u_a'], 'A')).toBe('["u_a"]:1');

    expect(
      resolveTipImgRef('http://tianquan.gtimg.cn/nudgeaction/item/123/expression.jpg'),
    ).toEqual({ src: 'https://tianquan.gtimg.cn/nudgeaction/item/123/expression.jpg' });
    expect(resolveTipImgRef('qqwallet_custom_tips_icon.png')).toEqual({
      src: 'qqwallet_custom_tips_icon.png',
      localKey: 'qqwallet_custom_tips_icon.png',
    });
    expect(resolveTipImgRef('unknown_relative.png')).toBeNull();
  });

  it('解析位置 ARK 卡片并拒绝非法坐标或含凭据链接', () => {
    expect(locationCoordinate('39.9042', 90)).toBeCloseTo(39.9042);
    expect(locationCoordinate('0x10', 90)).toBeNull();
    expect(locationPoint(39.9, 116.4)).toEqual({ lat: 39.9, lng: 116.4 });
    expect(locationPoint(91, 116.4)).toBeNull();

    expect(
      readLocationArk({
        app: 'com.tencent.map',
        view: 'LocationShare',
        meta: {
          LocationShare: {
            lat: '31.2304',
            lng: '121.4737',
            name: '人民广场',
            address: '上海市黄浦区',
            jumpUrl: 'https://map.qq.com/?q=1',
          },
        },
      }),
    ).toEqual({
      point: { lat: 31.2304, lng: 121.4737 },
      name: '人民广场',
      address: '上海市黄浦区',
      jump: 'https://map.qq.com/?q=1',
    });

    expect(
      readLocationArk({
        app: 'com.tencent.map',
        meta: {
          LocationShare: {
            lat: 31.23,
            lng: 121.47,
            jumpUrl: 'https://user:pass@map.qq.com/',
          },
        },
      })?.jump,
    ).toBeUndefined();
  });
});
