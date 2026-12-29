import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { GrayTipRevokeMessage } from '../src/renderer/src/components/GrayTipRevokeMessage';
import { MessageRow } from '../src/renderer/src/im-template/template/messageRow';
import { grayTipOf } from '../src/renderer/src/im-template/template/messageRow.shared';
import { SetEmojiReactions } from '../src/renderer/src/components/SetEmojiReactions';
import {
  ShowMessageTimeContext,
  ShowMessageSeqContext,
  ShowMessageDateContext,
  ShowMessageRoamingContext,
} from '../src/renderer/src/components/MessageProvenance.shared';
import { SystemMessageContent } from '../src/renderer/src/components/MessageProvenance';
import { HoverTooltip } from '../src/renderer/src/components/HoverTooltip';
import { roamingMsgToWire } from '../src/main/ipc/roaming_message_wire';
import {
  elementText,
  messageToTemplate,
  resolveOrigSenderNick,
  resolveRecallRevokerName,
  toMessageWire,
} from '../src/renderer/src/views/workspace/messageProjection';
import { createTemplateDemoData } from './support/templateDemoData';

vi.mock('../src/renderer/src/trpc/client', () => {
  const proxy = (): unknown =>
    new Proxy(() => undefined, {
      get: (_target, key) => {
        if (key === 'useQuery') return () => ({ data: undefined, isLoading: false });
        if (key === 'useMutation') return () => ({ mutate: () => undefined, isLoading: false });
        return proxy();
      },
    });
  return { trpc: proxy(), client: proxy() };
});

const demo = createTemplateDemoData();
const user = { ...demo.user, id: 'self:10001', identityValue: '10001', uid: 'u_self' };
const group = demo.conversations.find((item) => item.type === 'group')!;
const direct = demo.conversations.find((item) => item.type === 'direct')!;
const message = { ...demo.messages[0]!, createdAt: '2026-10-16T23:35:11Z', msgSeq: '42' };
const text = (html: string) => new DOMParser().parseFromString(html, 'text/html').body.textContent;

it.each<{
  origin: string;
  retained?: true;
  localSent?: true;
  sentFromWeq?: true;
  livePush?: true;
  showsRoaming: boolean;
}>([
  { origin: '防撤回副本', retained: true, showsRoaming: false },
  { origin: '本机发送缓存', localSent: true, showsRoaming: false },
  { origin: '已对账的发送消息', sentFromWeq: true, showsRoaming: false },
  { origin: 'QQ 实时推送', livePush: true, showsRoaming: false },
  { origin: '拉取的历史', showsRoaming: true },
])('按实际来源标注消息（$origin）', (testCase) => {
  const { retained, localSent, sentFromWeq, livePush, showsRoaming } = testCase;
  const wire = roamingMsgToWire({
    sourceFormat: 'protocol',
    kind: 'c2c',
    conv: direct.id,
    msgId: '10',
    msgSeq: '42',
    senderUid: 'u_peer',
    senderUin: '10002',
    sendTime: '1700000000',
    ntSeqVerified: true,
    localSent,
    sentFromWeq,
    livePush,
    elements: [{ type: 'text', data: { textContent: '撤回前原文' } }],
    recall: {
      revokeUid: 'u_peer',
      sameSender: true,
      recallTs: 1700000001,
      retained,
    },
  });
  const projected = messageToTemplate(toMessageWire(wire), direct, user);
  const content = text(
    renderToStaticMarkup(
      createElement(
        ShowMessageRoamingContext.Provider,
        { value: 'always' },
        createElement(MessageRow, { message: projected, conversation: direct, user }),
      ),
    ),
  );
  expect(projected.id).toBe('roaming:protocol:42:10');
  expect(content).toContain('撤回前原文');
  expect(content).toContain('撤回了这条消息');
  expect(content.includes('漫游')).toBe(showsRoaming);
  const unparsed = messageToTemplate(toMessageWire({ ...wire, elements: [] }), direct, user);
  expect(unparsed.emptyKind).toBe('placeholder');
  expect(unparsed.body).toBe('[无正文占位]');
  const unparsedContent = text(
    renderToStaticMarkup(
      createElement(
        ShowMessageRoamingContext.Provider,
        { value: 'always' },
        createElement(MessageRow, { message: unparsed, conversation: direct, user }),
      ),
    ),
  );
  expect(unparsedContent).toContain('无正文占位');
  expect(unparsedContent.includes('漫游')).toBe(showsRoaming);
  const unknownProtocol = messageToTemplate(
    toMessageWire({
      ...wire,
      elements: [{ type: 'unknown', data: { elementType: 0, protocolTag: 'common:99/7' } }],
    }),
    direct,
    user,
  );
  expect(unknownProtocol.body).toBe('[暂未解析的协议元素]');
});

describe('撤回灰条的精确身份', () => {
  it.each(['u_self', '10001', 'self:10001'])('自己的 %s 不依赖群成员缓存或昵称', (id) => {
    const html = renderToStaticMarkup(
      createElement(GrayTipRevokeMessage, {
        user,
        conversation: { ...group, members: [] },
        element: {
          type: 'grayTipRevoke',
          data: { recallSenderUid: id, recallRevokeUid: id, recallDisplayText: '并抱了你一下' },
        },
      }),
    );
    expect(text(html)).toBe('你撤回了一条消息并抱了你一下');
  });
  it('自己的 UID 与 UIN 混用仍认作同一人，私聊同样成立', () => {
    const html = renderToStaticMarkup(
      createElement(GrayTipRevokeMessage, {
        user,
        conversation: direct,
        element: {
          type: 'grayTipRevoke',
          data: { recallSenderUid: 'u_self', recallRevokeUid: '10001' },
        },
      }),
    );
    expect(text(html)).toBe('你撤回了一条消息');
  });
  it('不同 UID 即使同名也不当作自己撤回自己，未知身份不伪称管理员', () => {
    const different = renderToStaticMarkup(
      createElement(GrayTipRevokeMessage, {
        user,
        conversation: group,
        element: {
          type: 'grayTipRevoke',
          data: {
            recallSenderUid: 'u_other',
            recallRevokeUid: 'u_self',
            recallSenderNick: '同名',
            recallRevokeNick: '同名',
          },
        },
      }),
    );
    expect(text(different)).toBe('你撤回了一条群成员同名的消息');
    const unknown = renderToStaticMarkup(
      createElement(GrayTipRevokeMessage, { element: { type: 'grayTipRevoke', data: {} } }),
    );
    expect(text(unknown)).not.toContain('管理员');
  });
});

describe('系统消息共用行', () => {
  it('无效时间不生成提示，漫游来源标记仅在常驻时显示且无悬停淡入', () => {
    const html = renderToStaticMarkup(
      createElement(
        ShowMessageTimeContext.Provider,
        { value: 'always' },
        createElement(
          ShowMessageRoamingContext.Provider,
          { value: 'always' },
          createElement(
            SystemMessageContent,
            {
              message: { createdAt: 'invalid', source: 'roaming', sourceFormat: 'protocol' },
            },
            '合成系统消息',
          ),
        ),
      ),
    );
    const line = new DOMParser()
      .parseFromString(html, 'text/html')
      .querySelector('.weq-system-message-content');
    expect(line?.hasAttribute('title')).toBe(false);
    expect(line?.hasAttribute('tabindex')).toBe(false);
    expect(line?.textContent).toBe('合成系统消息漫游');
    const hoverHtml = renderToStaticMarkup(
      createElement(
        ShowMessageRoamingContext.Provider,
        { value: 'hover' },
        createElement(
          SystemMessageContent,
          { message: { createdAt: 'invalid', source: 'roaming', sourceFormat: 'protocol' } },
          '合成系统消息',
        ),
      ),
    );
    expect(hoverHtml).not.toContain('漫游');
    expect(hoverHtml).not.toContain('weq-meta-hover');
  });
  it('共用浮层支持悬停及键盘聚焦，点击人物和右键菜单不被时间提示吞掉', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.useFakeTimers();
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const click = vi.fn(),
      menu = vi.fn();
    try {
      act(() =>
        root.render(
          createElement(
            ShowMessageTimeContext.Provider,
            { value: 'always' },
            createElement(
              'div',
              { onContextMenu: menu },
              createElement(
                SystemMessageContent,
                { message },
                createElement('button', { onClick: click }, '人物'),
              ),
              createElement(HoverTooltip),
            ),
          ),
        ),
      );
      const line = host.querySelector<HTMLElement>('.weq-system-message-content')!;
      await act(async () => {
        line.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
        vi.advanceTimersByTime(500);
      });
      expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(
        '2026-10-17 07:35:11（北京时间）',
      );
      act(() => host.querySelector('button')!.click());
      expect(click).toHaveBeenCalledOnce();
      act(() =>
        line.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })),
      );
      expect(menu).toHaveBeenCalledOnce();
      await act(async () => {
        line.dispatchEvent(new PointerEvent('pointerout', { bubbles: true }));
        document.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Tab' }));
        line.focus();
        vi.advanceTimersByTime(500);
      });
      expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(
        '2026-10-17 07:35:11（北京时间）',
      );
    } finally {
      act(() => root.unmount());
      host.remove();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
  it('灰条保留完整时间提示，不增加独立键盘停靠点或输出 seq', () => {
    const system = {
      ...message,
      qqElements: [
        { type: 'grayTipRevoke', data: { recallSenderUid: 'u_self', recallRevokeUid: 'u_self' } },
      ],
    };
    const html = renderToStaticMarkup(
      createElement(
        ShowMessageSeqContext.Provider,
        { value: 'always' },
        createElement(
          ShowMessageTimeContext.Provider,
          { value: 'always' },
          createElement(MessageRow, { message: system, conversation: group, user }),
        ),
      ),
    );
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const line = doc.querySelector('.weq-system-message-content');
    expect(line?.querySelector('.weq-graytip')).not.toBeNull();
    expect(line?.querySelector('time')).toBeNull();
    expect(line?.getAttribute('title')).toBe('2026-10-17 07:35:11（北京时间）');
    expect(line?.getAttribute('tabindex')).toBeNull();
    expect(line?.hasAttribute('data-time-detail')).toBe(false);
    expect(doc.querySelector('.weq-message-seq')).toBeNull();
  });
  it('灰条行在有右键菜单且非多选模式时启用触屏长按菜单标记', () => {
    const system = { ...message, qqElements: [{ type: 'grayTipRevoke', data: {} }] };
    const normal = new DOMParser().parseFromString(
      renderToStaticMarkup(
        createElement(MessageRow, {
          message: system,
          conversation: group,
          user,
          onContextMenu: () => {},
        }),
      ),
      'text/html',
    );
    expect(
      normal.querySelector('.weq-system-message-row')?.hasAttribute('data-weq-touch-context'),
    ).toBe(true);
    const selecting = new DOMParser().parseFromString(
      renderToStaticMarkup(
        createElement(MessageRow, {
          message: system,
          conversation: group,
          user,
          selectionMode: true,
          onContextMenu: () => {},
        }),
      ),
      'text/html',
    );
    expect(
      selecting.querySelector('.weq-system-message-row')?.hasAttribute('data-weq-touch-context'),
    ).toBe(false);
  });
  it('未开启日期和时间时不增加时间提示或键盘停靠点，日期单独开启也可查看完整时间', () => {
    const system = { ...message, qqElements: [{ type: 'grayTipRevoke', data: {} }] };
    for (const showDate of [false, true]) {
      const html = renderToStaticMarkup(
        createElement(
          ShowMessageTimeContext.Provider,
          { value: 'off' },
          createElement(
            ShowMessageDateContext.Provider,
            { value: showDate ? 'always' : 'off' },
            createElement(MessageRow, { message: system, conversation: group, user }),
          ),
        ),
      );
      const line = new DOMParser()
        .parseFromString(html, 'text/html')
        .querySelector('.weq-system-message-content');
      expect(line?.hasAttribute('title')).toBe(showDate);
      expect(line?.getAttribute('tabindex')).toBeNull();
      expect(line?.querySelector('time')).toBeNull();
    }
  });
  it.each([
    'grayTipRevoke',
    'grayTipPoke',
    'grayTipGroup',
    'grayTipXml',
    'grayTipFileRecv',
    'grayTipTempSession',
    'qqDynamic',
  ])('动作禁用沿用灰条分类 %s', (type) => {
    expect(grayTipOf({ qqElements: [{ type, data: {} }] })).not.toBeNull();
  });
  it('grayTipPoke 投影提取可读正文，不泄露原始 JSON/XML', () => {
    const tipJson = JSON.stringify({
      items: [
        { type: 'url', txt: '甲的消息', jp: 'mqqapi://private?token=hidden' },
        { type: 'nor', txt: '被设为了精华消息' },
      ],
    });
    expect(elementText({ type: 'grayTipPoke', data: { tipJson } })).toBe(
      '甲的消息被设为了精华消息',
    );
    expect(
      elementText({
        type: 'grayTipPoke',
        data: { grayTipXmlContent: '<gtip><qq nm="甲"/><nor txt="拍了拍"/><qq nm="乙"/></gtip>' },
      }),
    ).toBe('甲拍了拍乙');
    expect(elementText({ type: 'grayTipPoke', data: {} })).toBe('[Poke]');
  });
});

describe('撤回自己的贴表情', () => {
  it('回应条仅撤回自己的回应，离线时保留查看名单但不提交请求', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const onChange = vi.fn();
    const render = (blockedReason?: string) =>
      act(() =>
        root.render(
          createElement(SetEmojiReactions, {
            groupId: '10001',
            sequence: 42,
            list: [
              { emojiId: '14', setNum: 2, isSelfSet: true },
              { emojiId: '76', setNum: 1, isSelfSet: false },
            ],
            interaction: { onChange, blockedReason },
          }),
        ),
      );
    try {
      render();
      const own = host.querySelector<HTMLButtonElement>('[aria-label="撤回贴表情 14"]')!;
      expect(own).not.toBeNull();
      expect(host.querySelector('[aria-label="撤回贴表情 76"]')).toBeNull();
      expect(host.querySelector('[aria-label="跟贴表情 76"]')).not.toBeNull();
      act(() => own.click());
      expect(onChange).toHaveBeenLastCalledWith('14', false);
      onChange.mockClear();
      render('QQ 未在线');
      const offline = host.querySelector<HTMLButtonElement>('[aria-label="查看 14 的回应人"]')!;
      expect(offline.title).toBe('QQ 未在线');
      act(() => offline.click());
      expect(onChange).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });

  it('群聊引用抬头优先显示自己的群名片，未命中成员表时回落本地备注，撤回者同步回落本地资料', () => {
    const demo = createTemplateDemoData();
    const group = demo.conversations.find((item) => item.type === 'group')!;
    const selfUser = {
      ...demo.currentUser,
      uid: 'u_self',
      identityValue: '10001',
      displayName: '全局昵称',
    };
    const memberMap = new Map([
      [
        'u_self',
        {
          ...group.members[0]!,
          id: 'u_self',
          uin: '10001',
          identityValue: '10001',
          card: '本群群名片',
          nick: '全局昵称',
          displayName: '本群群名片',
        },
      ],
    ]);
    const profiles = new Map([
      ['u_friend', { remark: '好友备注', nick: '好友昵称' }],
      ['u_admin', { remark: '管理备注', nick: '管理昵称' }],
    ]);
    expect(
      resolveOrigSenderNick(
        { origSenderUid: 'u_self', origSenderUin: '10001' },
        group,
        selfUser,
        memberMap,
        profiles,
      ),
    ).toBe('本群群名片');
    expect(
      resolveOrigSenderNick(
        { origSenderUid: 'u_friend', origSenderUin: '10002' },
        group,
        selfUser,
        memberMap,
        profiles,
      ),
    ).toBe('好友备注');
    expect(
      resolveRecallRevokerName(
        {
          msgId: '1',
          msgSeq: '1',
          senderUid: 'u_self',
          senderUin: '10001',
          sendTime: '1700000000',
          elements: [],
          recall: { revokeUid: 'u_admin', sameSender: false, revokeTime: '1700000001' },
        },
        group,
        memberMap,
        profiles,
      ),
    ).toBe('管理备注');
  });
});
