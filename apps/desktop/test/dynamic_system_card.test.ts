import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { MessageRow } from '../src/renderer/src/im-template/template/messageRow';
import { createTemplateDemoData } from './support/templateDemoData';
import { QzoneCardNavigationContext } from '../src/renderer/src/lib/qzoneNavigation';

const profile = vi.hoisted(() => vi.fn(async () => null));
vi.mock('../src/renderer/src/trpc/client', () => ({
  client: { account: { getProfileByUin: { query: profile } } },
  trpc: {},
}));
afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it.each([' 幸福常在 ', ' '])('个签卡片使用原消息正文并省去不可操作的互动项（%j）', (body) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const demo = createTemplateDemoData();
  const conversation = demo.conversations.find((row) => row.type === 'direct')!;
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    act(() =>
      root.render(
        h(MessageRow, {
          message: {
            id: 'synthetic-signature',
            conversationId: conversation.id,
            senderId: 'u_peer',
            createdAt: new Date(0).toISOString(),
            qqElements: [
              {
                type: 'qqDynamic',
                data: {
                  dynamicType: 1,
                  dynamicDesc: { mainDesc: '更新了个签' },
                  dynamicDesc2: { mainDesc: body },
                  dynamicTags: [{ tagId: 76, tagContent: '点个赞' }],
                },
              },
            ],
          },
          conversation,
          user: demo.user,
        }),
      ),
    );
    expect(host.textContent).toContain(body.trim() || '原消息未保存个签内容');
    expect(host.textContent).not.toContain('点个赞');
  } finally {
    act(() => root.unmount());
  }
});

const meta = (appid = '311') =>
  JSON.stringify({
    jump_schema: `mqqapi://qzoneschema/?schema=${encodeURIComponent(btoa(`mqzone://arouse/detail?appid=${appid}&uin=10001&cellid=synthetic_post&loginfrom=synthetic`))}`,
  });

it.each(['qqElements', 'elements'])(
  '%s 系统消息分支保留完整动态载荷，鼠标和键盘均能内部定位',
  async (field) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const demo = createTemplateDemoData(),
      conversation = demo.conversations.find((row) => row.type === 'direct')!;
    const element = {
      type: 'qqDynamic',
      data: {
        dynamicType: 2,
        dynamicMeta: meta(),
        dynamicPublisherUin: [10001],
        dynamicDesc2: { mainDesc: '合成动态摘要' },
        dynamicTags: [{ tagId: 1, tagContent: '合成标签' }],
      },
    };
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host),
      navigate = vi.fn();
    try {
      await act(async () =>
        root.render(
          h(
            QzoneCardNavigationContext.Provider,
            { value: navigate },
            h(MessageRow, {
              message: {
                id: 'synthetic-msg',
                msgSeq: '734',
                conversationId: conversation.id,
                senderId: 'u_peer',
                createdAt: new Date(0).toISOString(),
                [field]: [element],
              },
              conversation,
              user: demo.user,
            }),
          ),
        ),
      );
      const link = host.querySelector<HTMLElement>('[role="link"]');
      expect(link).not.toBeNull();
      expect(host.textContent).toContain('说说动态');
      expect(host.textContent).toContain('合成动态摘要');
      expect(host.textContent).toContain('合成标签');
      expect(profile).toHaveBeenCalledWith({ uin: '10001' });
      act(() => link!.click());
      act(() => link!.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Enter' })));
      act(() => link!.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: ' ' })));
      expect(navigate.mock.calls).toEqual(
        Array.from({ length: 3 }, () => [{ kind: 'post', uin: '10001', tid: 'synthetic_post' }]),
      );
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  },
);

it('未知动态详情不从发布者或外层会话猜成主页或说说', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const demo = createTemplateDemoData(),
    conversation = demo.conversations.find((row) => row.type === 'direct')!;
  const host = document.createElement('div'),
    root = createRoot(host),
    navigate = vi.fn();
  try {
    await act(async () =>
      root.render(
        h(
          QzoneCardNavigationContext.Provider,
          { value: navigate },
          h(MessageRow, {
            message: {
              id: 'synthetic',
              conversationId: conversation.id,
              senderId: 'u_peer',
              createdAt: new Date(0).toISOString(),
              qqElements: [
                {
                  type: 'qqDynamic',
                  data: { dynamicType: 2, dynamicMeta: meta('4'), dynamicPublisherUin: [10001] },
                },
              ],
            },
            conversation,
            user: demo.user,
          }),
        ),
      ),
    );
    expect(host.querySelector('[role="link"]')).toBeNull();
    act(() => host.querySelector<HTMLElement>('.weq-dynamic-container')!.click());
    expect(navigate).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
  }
});

it('dynamicType=11 新好友资料卡展示会话对方而非 48182 里的自己，且结构化展示资料不泄露内部字段', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const demo = createTemplateDemoData();
  const baseDirect = demo.conversations.find((row) => row.type === 'direct')!;
  const conversation = {
    ...baseDirect,
    otherUser: {
      ...baseDirect.otherUser,
      id: 'u_peer_card',
      uin: '20002',
      identityLabel: 'QQ',
      identityValue: '20002',
      displayName: '合成好友',
      username: '合成好友',
    },
  };
  const selfUser = {
    ...demo.user,
    id: 'u_self_card',
    uid: 'u_self_card',
    uin: '10001',
    identityLabel: 'QQ',
    identityValue: '10001',
    displayName: '我自己',
    username: '我自己',
  };

  // 构造最小 oidb_0xe9b$RspBody：basic(place=合成学院) + label(2个共同好友) + RichStatus(晴朗午后) + QCircle.ext(内部JSON)
  const enc = (s: string) => new TextEncoder().encode(s);
  const lenField = (tag: number, bytes: Uint8Array) =>
    new Uint8Array([(tag << 3) | 2, bytes.length, ...bytes]);
  const basic = lenField(3, enc('合成学院'));
  const label = lenField(1, enc('2个共同好友'));
  const sigText = enc('晴朗午后');
  const richStatus = new Uint8Array([0x03, sigText.length, ...sigText, 0x90, 2, 0x69, 0x64]);
  const circle = lenField(2, enc('{"qzone_first":true}'));
  const payload = new Uint8Array([
    ...lenField(2, basic),
    ...lenField(3, label),
    ...lenField(6, richStatus),
    ...lenField(8, circle),
  ]);
  const miniMeta = btoa(String.fromCharCode(...payload));

  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        h(MessageRow, {
          message: {
            id: 'synthetic-minicard',
            conversationId: conversation.id,
            senderId: '0',
            createdAt: new Date(0).toISOString(),
            qqElements: [
              {
                type: 'qqDynamic',
                data: {
                  dynamicType: 11,
                  dynamicFlag48174: 6,
                  dynamicId: '20002_10001',
                  dynamicPublisherUin: ['10001'],
                  dynamicMeta: miniMeta,
                },
              },
            ],
          },
          conversation,
          user: selfUser,
        }),
      ),
    );
    expect(host.textContent).toContain('好友资料卡');
    expect(host.textContent).not.toContain('互动认证');
    expect(host.textContent).toContain('合成好友');
    expect(host.textContent).not.toContain('我自己');
    expect(host.textContent).not.toContain('10001');
    expect(host.textContent).toContain('合成学院');
    expect(host.textContent).toContain('2个共同好友');
    expect(host.textContent).toContain('晴朗午后');
    expect(host.textContent).not.toContain('qzone_first');
    expect(profile).not.toHaveBeenCalledWith({ uin: '10001' });
  } finally {
    act(() => root.unmount());
  }
});

it('双人卡同时展示双方并把对方排前，多段 dynamicContents 完整渲染且非空间图标不硬写 QQ 空间', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  profile.mockImplementation(async ({ uin }: { uin: string }) =>
    uin === '20002' ? { nick: '对方昵称' } : uin === '10001' ? { nick: '自己昵称' } : null,
  );
  const demo = createTemplateDemoData();
  const conversation = demo.conversations.find((row) => row.type === 'direct')!;
  // 贴合真实运行态 `currentUser()` 形状：无 user.uin，使用 identityLabel: 'UIN'
  const selfUser = {
    ...demo.user,
    uin: undefined,
    identityLabel: 'UIN',
    identityValue: '10001',
  };
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        h(MessageRow, {
          message: {
            id: 'synthetic-dual',
            conversationId: conversation.id,
            senderId: '0',
            createdAt: new Date(0).toISOString(),
            qqElements: [
              {
                type: 'qqDynamic',
                data: {
                  dynamicType: 22,
                  dynamicFlag48174: 3,
                  dynamicDesc: { mainDesc: '密友绑定提醒' },
                  dynamicContents: [{ mainDesc: '亲密度' }, { mainDesc: '已超 80%' }],
                  dynamicPublisherUin: ['10001', '20002'],
                  dynamicZoneLogoUrl: 'https://example.invalid/icon.png',
                },
              },
            ],
          },
          conversation,
          user: selfUser,
        }),
      ),
    );
    const text = host.textContent ?? '';
    expect(text).toContain('对方昵称');
    expect(text).toContain('自己昵称');
    expect(text.indexOf('对方昵称')).toBeLessThan(text.indexOf('自己昵称'));
    expect(text).toContain('亲密度已超 80%');
    expect(text).not.toContain('QQ 空间');
  } finally {
    act(() => root.unmount());
  }
});
