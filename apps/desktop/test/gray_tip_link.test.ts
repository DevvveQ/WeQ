import { act, createElement as h, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GrayTipPokeMessage } from '../src/renderer/src/components/GrayTipPokeMessage';
import { GrayTipXmlMessage } from '../src/renderer/src/components/GrayTipXmlMessage';
import { GroupResourceNavigationContext } from '../src/renderer/src/lib/conversationSettingsNavigation';
import {
  extractGrayTipJsonMsgSeq,
  extractGrayTipJsonUrl,
  extractGrayTipPersonUinFromUrl,
  parseGrayTipLink,
} from '../src/renderer/src/lib/grayTipLink';
import {
  GrayTipLinkNavigationContext,
  type GrayTipLinkNavigation,
} from '../src/renderer/src/lib/grayTipLinkNavigation';
import { grayTipJsonPersonParam } from '../src/renderer/src/lib/grayTipProfile';
import { GroupNoticeCardNavigationContext } from '../src/renderer/src/lib/groupNoticeNavigation';
import { ProfileNavigationContext } from '../src/renderer/src/lib/profileNavigation';
import { ReplyJumpContext } from '../src/renderer/src/state/messageContext';
import type { GroupMember } from '../src/renderer/src/im-template/template/types';
import { createTemplateDemoData } from './support/templateDemoData';

const openLinkMock = vi.hoisted(() => vi.fn(async () => true));
vi.mock('../src/renderer/src/lib/linkify', () => ({
  openLink: openLinkMock,
}));

const demo = createTemplateDemoData();
const peer = {
  ...demo.conversations.find((item) => item.type === 'direct')!.otherUser,
  id: 'u_peer',
  identityValue: '10002',
  displayName: '好友备注',
};
const directConv = {
  ...demo.conversations.find((item) => item.type === 'direct')!,
  id: peer.id,
  otherUser: peer,
};
const alice: GroupMember = {
  ...demo.user,
  id: 'u_alice',
  identityValue: '10002',
  displayName: '群友甲',
  role: 'member',
  joinedAt: '',
};
const baseGroup = demo.conversations.find((item) => item.type === 'group')!;
const groupConv = {
  ...baseGroup,
  id: '12345',
  group: { ...baseGroup.group, identityValue: '12345', name: '测试群' },
  members: [alice],
};
const self = { ...demo.user, id: 'self:10001', uid: 'u_self', identityValue: '10001' };

const cleanups: Array<() => void> = [];
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  openLinkMock.mockReset();
  openLinkMock.mockResolvedValue(true);
});
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function mount(
  content: ReactNode,
  options: {
    openProfile?: ReturnType<typeof vi.fn> | null;
    jump?: ReturnType<typeof vi.fn>;
    openGroupResource?: ReturnType<typeof vi.fn> | null;
    openGroupNotice?: ReturnType<typeof vi.fn> | null;
    grayTipNav?: GrayTipLinkNavigation | null;
  } = {},
) {
  const openProfile = options.openProfile === undefined ? vi.fn() : options.openProfile;
  const jump = options.jump ?? vi.fn();
  const openGroupResource =
    options.openGroupResource === undefined ? vi.fn(() => true) : options.openGroupResource;
  const openGroupNotice = options.openGroupNotice === undefined ? vi.fn() : options.openGroupNotice;
  const grayTipNav =
    options.grayTipNav === undefined
      ? {
          openGroupEssence: vi.fn(() => true),
          openGroupSign: vi.fn(() => true),
          openGroupNotifications: vi.fn(() => true),
          openMutualMark: vi.fn(() => true),
        }
      : options.grayTipNav;
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  act(() =>
    root.render(
      h(
        ProfileNavigationContext.Provider,
        { value: openProfile },
        h(
          ReplyJumpContext.Provider,
          { value: jump },
          h(
            GroupResourceNavigationContext.Provider,
            { value: openGroupResource },
            h(
              GroupNoticeCardNavigationContext.Provider,
              { value: openGroupNotice },
              h(GrayTipLinkNavigationContext.Provider, { value: grayTipNav }, content),
            ),
          ),
        ),
      ),
    ),
  );
  cleanups.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  return { host, openProfile, jump, openGroupResource, openGroupNotice, grayTipNav };
}

describe('parseGrayTipLink', () => {
  it('识别 show_pslcard、群精华消息与各类内置跳转地址', () => {
    expect(
      extractGrayTipPersonUinFromUrl(
        'mqqapi://card/show_pslcard?src_type=internal&source=MutualMarkGrayTips&version=1&uin=10002',
      ),
    ).toBe('10002');
    expect(
      extractGrayTipPersonUinFromUrl(
        'mqqapi://card/show_pslcard?src_type=internal&card_type=group&uin=12345',
      ),
    ).toBe('');
    expect(
      parseGrayTipLink({
        url: 'mqqapi://NTGroup/essence?businessid=1&groupCode=12345&msgSeq=174',
      }),
    ).toEqual({ kind: 'message', seq: '174', groupCode: '12345' });
    expect(
      parseGrayTipLink({
        url: 'https://qun.qq.com/essence/index?gc=12345&seq=174&random=999&_wv=3',
      }),
    ).toMatchObject({ kind: 'group-essence', groupCode: '12345', seq: '174' });
    expect(
      parseGrayTipLink({
        url: 'https://ti.qq.com/interactive_new/index/?source=1&target_uin=10002&mutualmark_id=4',
      }),
    ).toMatchObject({ kind: 'mutual-mark', uin: '10002', markId: '4' });
    expect(
      parseGrayTipLink({
        url: 'https://ti.qq.com/interactive_logo/word?target_uin=10002&auto_take=1',
      }),
    ).toMatchObject({ kind: 'friend-lucky-word', uin: '10002' });
    expect(
      parseGrayTipLink({
        url: 'https://qun.qq.com/v2/luckyword/index?source=aio&qunid=12345',
      }),
    ).toMatchObject({ kind: 'group-lucky-word', groupCode: '12345' });
    expect(parseGrayTipLink({ url: 'https://example.invalid/page?a=1' })).toEqual({
      kind: 'external',
      href: 'https://example.invalid/page?a=1',
    });
  });

  it('拦截未登记私有协议与危险协议，并兼容 param.url / jp / param[0]', () => {
    expect(parseGrayTipLink({ url: 'mqqapi://o3/report?gray_tip_id=1&token=abc' })).toBeNull();
    expect(parseGrayTipLink({ url: 'mqqapi://wallet/open?listid=12345' })).toBeNull();
    expect(parseGrayTipLink({ url: 'javascript:alert(1)' })).toBeNull();
    expect(parseGrayTipLink({ url: 'file:///etc/passwd' })).toBeNull();
    expect(parseGrayTipLink({ url: 'https://user:pass@example.invalid/' })).toBeNull();
    expect(extractGrayTipJsonMsgSeq({ local_jp: 58, param: { seq: 59041 } })).toBe(59041);
    expect(
      parseGrayTipLink({ url: 'mqqapi://trooptogether/open?src_type=internal&version=1' }),
    ).toEqual({
      kind: 'group-sign',
    });
    expect(
      parseGrayTipLink({
        url: 'mqqapi://group/troop_notification?version=1&src_type=internal&tab=1',
      }),
    ).toEqual({ kind: 'group-notifications' });
    expect(
      parseGrayTipLink({
        url: 'https://web.qun.qq.com/mannounce/detail.html?_wv=3&_bid=148#fid=notice_1&gc=12345&bulletinType=1',
      }),
    ).toMatchObject({ kind: 'group-notice', groupCode: '12345', noticeId: 'notice_1' });
    expect(
      parseGrayTipLink({
        url: 'mqqapi://relation/addfriend?uin=10002&uid=u_peer&sourceID=1',
      }),
    ).toEqual({ kind: 'person', uin: '10002', uid: 'u_peer', keepLabel: true });
    expect(
      parseGrayTipLink({
        url: 'mqqapi://group/graytip_addfriend?uin=10002&troop_code=12345',
      }),
    ).toEqual({ kind: 'person', uin: '10002', keepLabel: true });
    expect(
      parseGrayTipLink({
        url: 'https://web.qun.qq.com/qunrobot/data.html?gc=12345&robot_uin=2854196310',
      }),
    ).toMatchObject({ kind: 'person', uin: '2854196310', keepLabel: true });

    expect(
      extractGrayTipJsonUrl({
        param: { url: 'https://ti.qq.com/interactive_new/index/?target_uin=10002' },
      }),
    ).toBe('https://ti.qq.com/interactive_new/index/?target_uin=10002');
    expect(
      grayTipJsonPersonParam({
        type: 'url',
        param: { url: 'mqqapi://card/show_pslcard?version=1&uin=10002' },
      }),
    ).toBe('10002');
    expect(
      grayTipJsonPersonParam({
        type: 'url',
        jp: 'mqqapi://card/show_pslcard?version=1&uin=10002',
        param: '',
      }),
    ).toBe('10002');
  });
});

describe('灰条链接交互', () => {
  it('好友互动标识灰条的人名打开名片，标识文案打开内置互动标识弹窗', () => {
    const tipJson = JSON.stringify({
      align: 'center',
      items: [
        { type: 'nor', txt: '你与', col: '1' },
        {
          type: 'url',
          txt: '旧昵称',
          col: '3',
          local_jp: 3,
          param: {
            url: 'mqqapi://card/show_pslcard?src_type=internal&source=MutualMarkGrayTips&version=1&uin=10002',
          },
        },
        { type: 'nor', txt: '成为好友并互发消息获得', col: '1' },
        {
          type: 'url',
          txt: '小幸运',
          col: '3',
          local_jp: 1,
          param: {
            url: 'https://ti.qq.com/interactive_new/index/?source=1&target_uin=10002&mutualmark_id=4',
          },
        },
        { type: 'nor', txt: '。连续互发消息7天，将获得', col: '1' },
        {
          type: 'url',
          txt: '友谊三叶草',
          col: '3',
          local_jp: 1,
          param: {
            url: 'https://ti.qq.com/interactive_new/index/?source=1&target_uin=10002&mutualmark_id=4',
          },
        },
      ],
    });
    const f = mount(
      h(GrayTipPokeMessage, {
        conversation: directConv,
        user: self,
        element: { type: 'grayTipPoke', data: { tipJson } },
      }),
    );
    const buttons = [...f.host.querySelectorAll<HTMLButtonElement>('button')];
    expect(buttons.map((b) => b.textContent)).toEqual(['好友备注', '小幸运', '友谊三叶草']);

    act(() => buttons[0]!.click());
    expect(f.openProfile).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'u_peer', identityValue: '10002' }),
      expect.anything(),
      undefined,
    );

    act(() => buttons[1]!.click());
    expect(f.grayTipNav?.openMutualMark).toHaveBeenCalledWith({
      uin: '10002',
      name: '好友备注',
      markId: '4',
    });
    expect(openLinkMock).not.toHaveBeenCalled();
  });

  it('群精华灰条同时支持原消息跳转与打开内置群精华页', () => {
    const tipJson = JSON.stringify({
      align: 'center',
      items: [
        {
          type: 'url',
          txt: '群友甲的消息',
          jp: 'mqqapi://NTGroup/essence?businessid=1&groupCode=12345&msgSeq=174',
        },
        { type: 'nor', txt: '被设为了' },
        {
          type: 'url',
          txt: '精华消息',
          jp: 'https://qun.qq.com/essence/index?gc=12345&seq=174&random=123',
        },
      ],
    });
    const f = mount(
      h(GrayTipPokeMessage, {
        conversation: groupConv,
        user: self,
        element: { type: 'grayTipPoke', data: { tipJson } },
      }),
    );
    const jumpBtn = f.host.querySelector<HTMLButtonElement>('button[title="跳转到原消息"]');
    const essenceBtn = f.host.querySelector<HTMLButtonElement>('button[title="查看群精华"]');
    expect(jumpBtn?.textContent).toBe('群友甲的消息');
    expect(essenceBtn?.textContent).toBe('精华消息');

    act(() => jumpBtn!.click());
    expect(f.jump).toHaveBeenCalledWith({ seq: '174' });

    act(() => essenceBtn!.click());
    expect(f.grayTipNav?.openGroupEssence).toHaveBeenCalledWith(
      { groupCode: '12345', seq: '174' },
      essenceBtn,
    );
  });

  it('群精华灰条跨群时不误跳当前群序号', () => {
    const tipJson = JSON.stringify({
      items: [
        {
          type: 'url',
          txt: '他群消息',
          jp: 'mqqapi://NTGroup/essence?groupCode=99999&msgSeq=174',
        },
      ],
    });
    const f = mount(
      h(GrayTipPokeMessage, {
        conversation: groupConv,
        element: { type: 'grayTipPoke', data: { tipJson } },
      }),
    );
    expect(f.host.querySelector('button')).toBeNull();
    expect(f.host.textContent).toBe('他群消息');
  });

  it('私聊与群幸运字符灰条分别打开内置幸运字符窗口', () => {
    const friendTip = mount(
      h(GrayTipPokeMessage, {
        conversation: directConv,
        user: self,
        element: {
          type: 'grayTipPoke',
          data: {
            tipJson: JSON.stringify({
              items: [
                {
                  type: 'url',
                  txt: '幸运字符',
                  jp: 'https://ti.qq.com/interactive_logo/word?target_uin=10002&auto_take=1',
                },
              ],
            }),
          },
        },
      }),
    );
    const friendBtn = friendTip.host.querySelector<HTMLButtonElement>(
      'button[title="查看私聊幸运字符"]',
    );
    expect(friendBtn?.textContent).toBe('幸运字符');
    act(() => friendBtn!.click());
    expect(friendTip.openGroupResource).toHaveBeenCalledWith({
      kind: 'friend-lucky-word',
      groupCode: '10002',
      groupName: '好友备注',
    });

    const groupTip = mount(
      h(GrayTipXmlMessage, {
        conversation: groupConv,
        user: self,
        element: {
          type: 'grayTipXml',
          data: {
            grayTipXmlContent:
              '<gtip><nor txt="点亮了群幸运字符，"/><url jp="https://qun.qq.com/v2/luckyword/index?source=aio&amp;qunid=12345" txt="查看详情"/></gtip>',
          },
        },
      }),
    );
    const groupBtn = groupTip.host.querySelector<HTMLButtonElement>(
      'button[title="查看群幸运字符"]',
    );
    expect(groupBtn?.textContent).toBe('查看详情');
    act(() => groupBtn!.click());
    expect(groupTip.openGroupResource).toHaveBeenCalledWith({
      kind: 'lucky-word',
      groupCode: '12345',
      groupName: '测试群',
    });
  });

  it('普通 https 灰条链接走安全外链打开，未知私有协议保持不可点文本', () => {
    const f = mount(
      h(GrayTipXmlMessage, {
        conversation: directConv,
        element: {
          type: 'grayTipXml',
          data: {
            grayTipXmlContent:
              '<gtip><url jp="https://h5.qzone.qq.com/v2/vip/page?id=1" txt="立即领取"/><nor txt=" · "/><url jp="mqqapi://o3/report?gray_tip_id=1&amp;token=tok" txt="立即核实&gt;"/></gtip>',
          },
        },
      }),
    );
    const anchor = f.host.querySelector<HTMLAnchorElement>('a.weq-graytip-message-link');
    expect(anchor?.textContent).toBe('立即领取');
    expect(anchor?.getAttribute('href')).toBe('https://h5.qzone.qq.com/v2/vip/page?id=1');
    expect(f.host.querySelector('button')).toBeNull();
    expect(f.host.textContent).toBe('立即领取 · 立即核实>');

    const bubble = vi.fn();
    document.body.addEventListener('click', bubble);
    cleanups.push(() => document.body.removeEventListener('click', bubble));
    act(() => anchor!.click());
    expect(openLinkMock).toHaveBeenCalledWith('https://h5.qzone.qq.com/v2/vip/page?id=1', document);
    expect(bubble).not.toHaveBeenCalled();
  });

  it('宿主未提供内置弹窗或打开失败时回退到安全外链', () => {
    const f = mount(
      h(GrayTipPokeMessage, {
        conversation: directConv,
        element: {
          type: 'grayTipPoke',
          data: {
            tipJson: JSON.stringify({
              items: [
                {
                  type: 'url',
                  txt: '小幸运',
                  jp: 'https://ti.qq.com/interactive_new/index/?target_uin=10002&mutualmark_id=4',
                },
              ],
            }),
          },
        },
      }),
      { grayTipNav: null },
    );
    const anchor = f.host.querySelector<HTMLAnchorElement>('a.weq-graytip-message-link');
    expect(anchor?.textContent).toBe('小幸运');
    act(() => anchor!.click());
    expect(openLinkMock).toHaveBeenCalledWith(
      'https://ti.qq.com/interactive_new/index/?target_uin=10002&mutualmark_id=4',
      document,
    );
  });

  it('新版群精华灰条通过 local_jp=58 的 param.seq 跳转到原消息', () => {
    const tipJson = JSON.stringify({
      align: 'center',
      items: [
        { type: 'url', txt: '群友甲', col: '3', local_jp: 58, param: { seq: 59041 } },
        { type: 'url', txt: '的消息', col: '3', local_jp: 58, param: { seq: 59041 } },
        { type: 'nor', txt: '被设为了', col: '1' },
        {
          type: 'url',
          txt: '精华消息',
          col: '3',
          local_jp: 1,
          param: { url: 'https://qun.qq.com/essence/index?gc=12345&seq=59041' },
        },
      ],
    });
    const f = mount(
      h(GrayTipPokeMessage, {
        conversation: groupConv,
        user: self,
        element: { type: 'grayTipPoke', data: { tipJson } },
      }),
    );
    const jumpBtns = [
      ...f.host.querySelectorAll<HTMLButtonElement>('button[title="跳转到原消息"]'),
    ];
    expect(jumpBtns.map((b) => b.textContent)).toEqual(['群友甲', '的消息']);
    act(() => jumpBtns[0]!.click());
    expect(f.jump).toHaveBeenCalledWith({ seq: '59041' });
  });

  it('群打卡、群公告与群通知灰条分别拉起内置界面', () => {
    const sign = mount(
      h(GrayTipXmlMessage, {
        conversation: groupConv,
        element: {
          type: 'grayTipXml',
          data: {
            grayTipXmlContent:
              '<gtip><nor txt="今日已打卡 "/><url jp="mqqapi://trooptogether/open?src_type=internal&amp;version=1" col="3" txt="我也要打卡"/></gtip>',
          },
        },
      }),
    );
    const signBtn = sign.host.querySelector<HTMLButtonElement>('button[title="打开群打卡"]');
    expect(signBtn?.textContent).toBe('我也要打卡');
    act(() => signBtn!.click());
    expect(sign.grayTipNav?.openGroupSign).toHaveBeenCalledWith('12345', signBtn);

    const notice = mount(
      h(GrayTipXmlMessage, {
        conversation: groupConv,
        element: {
          type: 'grayTipXml',
          data: {
            grayTipXmlContent:
              '<gtip><nor txt="已有 11 人确认了你的"/><url jp="https://web.qun.qq.com/mannounce/detail.html?_wv=3&amp;_bid=148#fid=notice_1&amp;gc=12345&amp;bulletinType=1" col="3" txt="群公告"/></gtip>',
          },
        },
      }),
    );
    const noticeBtn = notice.host.querySelector<HTMLButtonElement>('button[title="查看群公告"]');
    expect(noticeBtn?.textContent).toBe('群公告');
    act(() => noticeBtn!.click());
    expect(notice.openGroupNotice).toHaveBeenCalledWith(
      { groupCode: '12345', noticeId: 'notice_1' },
      noticeBtn,
    );

    const notif = mount(
      h(GrayTipXmlMessage, {
        conversation: groupConv,
        element: {
          type: 'grayTipXml',
          data: {
            grayTipXmlContent:
              '<gtip><nor>有新成员申请加入群聊 </nor><url jp="mqqapi://group/troop_notification?version=1&amp;src_type=internal&amp;tab=1" col="3" txt="去处理"/></gtip>',
          },
        },
      }),
    );
    const notifBtn = notif.host.querySelector<HTMLButtonElement>('button[title="查看群通知"]');
    expect(notifBtn?.textContent).toBe('去处理');
    act(() => notifBtn!.click());
    expect(notif.grayTipNav?.openGroupNotifications).toHaveBeenCalledTimes(1);
  });

  it('加好友与群机器人链接保留原按钮文案并打开对应名片', () => {
    const addFriend = mount(
      h(GrayTipPokeMessage, {
        conversation: directConv,
        user: self,
        element: {
          type: 'grayTipPoke',
          data: {
            tipJson: JSON.stringify({
              items: [
                { type: 'nor', txt: '对方还不是你的好友，' },
                {
                  type: 'url',
                  txt: '添加对方为好友',
                  jp: 'mqqapi://relation/addfriend?uin=10002&uid=u_peer',
                },
              ],
            }),
          },
        },
      }),
    );
    const addBtn = addFriend.host.querySelector<HTMLButtonElement>('button');
    expect(addBtn?.textContent).toBe('添加对方为好友');
    act(() => addBtn!.click());
    expect(addFriend.openProfile).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'u_peer', identityValue: '10002' }),
      expect.anything(),
      undefined,
    );

    const bot = mount(
      h(GrayTipXmlMessage, {
        conversation: groupConv,
        element: {
          type: 'grayTipXml',
          data: {
            grayTipXmlContent:
              '<gtip><nor txt="邀请机器人"/><url txt="示例BOT" col="3" jp="https://web.qun.qq.com/qunrobot/data.html?gc=12345&amp;robot_uin=2854196310"/><nor txt="加入了群聊"/></gtip>',
          },
        },
      }),
    );
    const botBtn = bot.host.querySelector<HTMLButtonElement>('button');
    expect(botBtn?.textContent).toBe('示例BOT');
    act(() => botBtn!.click());
    expect(bot.openProfile).toHaveBeenCalledWith(
      expect.objectContaining({ identityLabel: 'QQ', identityValue: '2854196310' }),
      expect.anything(),
      { code: '12345', name: '测试群' },
    );
  });
});
