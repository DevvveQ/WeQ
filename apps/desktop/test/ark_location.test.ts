import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { toGapMessage } from '@weq/service/gap-history';
import {
  buildSendElems,
  decodeMessage,
  encode,
  MSG_PUSH_ENVELOPE,
  PUSH_MSG_BODY,
} from '@weqbot/protocol';
import { decodeLivePush } from '../src/main/qq_sync/live_messages';
import { QqMessageContent } from '../src/renderer/src/components/QqMessageContent';
import type { RenderElement } from '../src/renderer/src/components/QqMessageContent.shared';
import {
  arkCardSignature,
  buildLocationArkJson,
  isDecimalCoordinate,
} from '../src/renderer/src/im-template/template/arkCards';
import { locationPoint, readLocationArk } from '../src/renderer/src/lib/locationArk';

vi.mock('../src/renderer/src/trpc/client', () => ({ client: {}, trpc: {} }));
// 仅观察交给地图组件的坐标，禁止加载外部图像。
vi.mock('../src/renderer/src/components/CardPreviewImage', () => ({
  CardPreviewImage: ({ className, src }: { className: string; src: string }) =>
    h('span', { className, 'data-point': new URL(src).searchParams.get('center') }),
}));

const source = {
  address: '示例公园北门',
  region: '合成街区',
  latitude: '22.12000',
  longitude: '113.33000',
};
const outgoing = buildLocationArkJson(source);
const card = JSON.parse(outgoing);
const original = card.meta.LocationShare;
const url = 'https://example.invalid/place';
const mounted: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of mounted.splice(0)) cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function render(arkData: unknown) {
  return renderMessage([{ type: 'ark', data: { arkData } }]);
}

function renderMessage(elements: RenderElement[]) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  mounted.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  act(() =>
    root.render(
      h(QqMessageContent, { elements, msgId: '7', sendTimeMs: 1800000000000, isSender: false }),
    ),
  );
  return host;
}

describe('位置卡片发送预览、接收显示和对账', () => {
  it.each([82, 166, 141])('合成位置卡片的实时消息与历史回显一致，类型 %i', (msgType) => {
    const group = msgType === 82;
    const arkData = JSON.stringify({
      ...card,
      meta: { extra: null, LocationShare: { ...original, lat: 22.12, lng: 113.33, jump_url: url } },
    });
    // 仅构造下行卡片元素，静态位置的上行另由位置服务生成。
    const elems = buildSendElems([{ kind: 'ark', arkData }], { includeDefaultDress: false });
    const input = {
      contentHead: {
        msgType,
        sequence: 43,
        msgId: 7,
        timestamp: 1800000000,
        ...(group ? {} : { ntMsgSeq: 110 }),
      },
      responseHead: {
        fromUid: 'u_peer',
        fromUin: 10002,
        ...(group ? { grp: { groupUin: 70001 } } : { toUid: 'u_self', toUin: 10001 }),
        ...(msgType === 141 ? { forward: { tempGroupUin: 70001 } } : {}),
      },
      body: { richText: { elems } },
    };
    const [live] = decodeLivePush(
      encode(MSG_PUSH_ENVELOPE, { messages: [input] }),
      'u_self',
      '10001',
      1800000000000,
    ).rows;
    const history = toGapMessage(
      group ? 'group' : 'c2c',
      group ? '70001' : 'u_peer',
      decodeMessage(encode(PUSH_MSG_BODY, input)),
    );
    expect(live?.elements).toEqual(history.elements);
    if (msgType === 141)
      expect(live?.livePeer).toMatchObject({ temporary: true, tempSourceGroupCode: '70001' });
    const host = renderMessage(
      history.elements.map(({ type, data }) => ({ type, data: { ...data } })),
    );
    expect(host.querySelector('.weq-ark-title')?.textContent).toBe(source.address);
    expect(host.querySelector('[data-point]')?.getAttribute('data-point')).toBe('22.12,113.33');
    expect(host.querySelector('[role="link"]')?.getAttribute('title')).toBe(url);
  });
  it('使用位置块的文案与链接，不取附加字段', () => {
    const received = {
      ...card,
      meta: {
        other: { lat: 12, lng: 36, jumpUrl: url },
        LocationShare: { title: source.address, desc: source.region, lat: ' 22.12 ', lng: 113.33 },
      },
    };
    expect(arkCardSignature(JSON.stringify(received))).toBe(arkCardSignature(outgoing));
    const host = render(received);
    expect(host.querySelector('.weq-ark-title')?.textContent).toBe(source.address);
    expect(host.querySelector('.weq-ark-desc')?.textContent).toBe(source.region);
    expect(host.querySelector('[role=link]')).toBeNull();
  });

  it('视图命中的别名块、旧卡片和单轴零值都可以显示', () => {
    for (const input of [
      { view: 'spot', meta: { side: null, spot: { lat: 0, lng: '-180' } } },
      { meta: { legacy: { lat: '+0', lng: -180 } } },
    ]) {
      expect(arkCardSignature(JSON.stringify(input))).toBe('loc:0.00000,-180.00000');
      expect(render(input).querySelector('[data-point]')?.getAttribute('data-point')).toBe(
        '0,-180',
      );
    }
    expect(locationPoint(-90, '+180')).toEqual({ lat: -90, lng: 180 });
    expect(isDecimalCoordinate(' .5 ', 90)).toBe(true);
    expect(
      arkCardSignature(JSON.stringify({ meta: { LocationShare: { lat: 0, lng: 0 } } })),
    ).not.toContain('loc:');
  });

  it('鼠标与键盘共用同一跳转', () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const host = render({ ...card, meta: { LocationShare: { ...original, jumpUrl: url } } });
    const button = host.querySelector<HTMLElement>('[role=link]')!;
    expect(button.tabIndex).toBe(0);
    button.focus();
    expect(document.activeElement).toBe(button);
    for (const key of ['Enter', ' ', 'Escape']) {
      button.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key }));
    }
    button.click();
    expect(open.mock.calls).toEqual(Array.from({ length: 3 }, () => [url, '_blank']));
  });

  it('跳转与坐标各自校验，坐标缺失时只保留文字', () => {
    const make = (lat: unknown, jumpUrl: string) => ({
      ...card,
      meta: { LocationShare: { ...original, lat, jumpUrl, url } },
    });
    for (const link of [
      'mqqapi://example',
      'file:///example',
      'https://',
      'https://example.invalid@other.invalid/',
    ])
      expect(readLocationArk(make(1, link))?.jump).toBeUndefined();
    for (const value of ['', '0x10', '1e2', 'NaN', '90.0001'])
      expect(isDecimalCoordinate(value, 90)).toBe(false);
    const received = make('', url);
    const host = render(received);
    expect(host.querySelector('.weq-ark-map-view, [role=link]')).toBeNull();
    expect(host.textContent).toContain(source.address);
    expect(host.textContent).toContain('地图坐标不可用');
    expect(arkCardSignature(JSON.stringify(received))).not.toMatch(/^loc:/);
  });

  it('不跨块拼接坐标或从空值、布尔、数组猜位置', () => {
    expect(readLocationArk({ meta: { a: { lat: 35 }, b: { lng: 120 } } })).toBeUndefined();
    for (const lng of [null, undefined, false, [], {}, Infinity, 180.0001]) {
      expect(locationPoint(35, lng)).toBeNull();
    }
  });

  it('图文卡片的附加位置字段不能接管正文、跳转和对账', () => {
    const input = {
      app: 'com.tencent.tuwen.lua',
      view: 'news',
      meta: {
        LocationShare: { ...original, jumpUrl: 'https://example.invalid/elsewhere' },
        news: { title: '图文正文', jumpUrl: url, lat: 30, lng: 113 },
      },
    };
    const host = render(input);
    expect(host.querySelector('.weq-ark-map-view')).toBeNull();
    expect(host.textContent).toContain('图文正文');
    expect(arkCardSignature(JSON.stringify(input))).toBe(`tuwen:${url}`);
  });

  it('位置卡丢失一轴时保留地点文字，不退化为相同链接的图文卡', () => {
    const input = {
      app: 'com.tencent.map',
      meta: { spot: { lat: 1, title: '地点文字', jumpUrl: url } },
    };
    const host = render(input);
    expect(host.textContent).toContain('地点文字');
    expect(host.querySelector('.weq-ark-map-view, [role=link]')).toBeNull();
    expect(arkCardSignature(JSON.stringify(input))).toMatch(/^ark:/);
  });
});
