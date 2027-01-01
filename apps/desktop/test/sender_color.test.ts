// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  BUBBLE_LAYOUT_PREFERENCE_DEFAULTS,
  shouldShowBubbleAvatar,
  type BubbleLayoutPreferenceValues,
} from '../src/renderer/src/lib/bubbleLayoutPreferences';
import {
  hashSenderColorIndex,
  resolveSenderColorIndex,
  resolveSenderColorKey,
  SENDER_COLOR_COUNT,
} from '../src/renderer/src/lib/senderColor';
import {
  classifyBubbleContentKind,
  resolveBubbleLayoutState,
} from '../src/renderer/src/im-template/template/messageBubble.shared';
import { resolveBaseScrollPaddingBottom } from '../src/renderer/src/im-template/template/chatTimelineModel';

describe('senderColor 稳定哈希色板', () => {
  it('按 uid > uin > senderId > name 优先级生成稳定身份键，忽略 0 与占位符', () => {
    expect(resolveSenderColorKey({ uid: 'u_abc123', uin: '10001', senderId: '999' })).toBe(
      'uid:u_abc123',
    );
    expect(resolveSenderColorKey({ uid: '', uin: 123456, senderId: '999' })).toBe('uin:123456');
    expect(resolveSenderColorKey({ uid: '0', uin: '0', senderId: '888888' })).toBe('uin:888888');
    expect(resolveSenderColorKey({ uid: '0', uin: '0', senderId: '', name: 'Alice' })).toBe(
      'name:Alice',
    );
    expect(resolveSenderColorKey({ uid: '', uin: '0', senderId: '0', name: '  ' })).toBeNull();
  });

  it('气泡发送者与引用块被引用者使用同一身份键得到相同色槽', () => {
    const msgIndex = resolveSenderColorIndex({
      uid: 'u_group_member_42',
      uin: '420001',
      senderId: 'u_group_member_42',
      name: '群友甲',
    });
    const quoteIndex = resolveSenderColorIndex({
      uid: 'u_group_member_42',
      uin: 420001,
      name: '群友甲',
    });
    expect(msgIndex).not.toBeNull();
    expect(msgIndex).toBe(quoteIndex);
    expect(msgIndex!).toBeGreaterThanOrEqual(0);
    expect(msgIndex!).toBeLessThan(SENDER_COLOR_COUNT);
  });

  it('确定性哈希在多名成员间分布合理且始终落在 [0, SENDER_COLOR_COUNT - 1]', () => {
    const seen = new Set<number>();
    for (let i = 1; i <= 40; i++) {
      const idx = hashSenderColorIndex(`uid:u_member_${i}`);
      expect(idx).toBeGreaterThanOrEqual(0);
      expect(idx).toBeLessThan(SENDER_COLOR_COUNT);
      expect(hashSenderColorIndex(`uid:u_member_${i}`)).toBe(idx);
      seen.add(idx);
    }
    expect(seen.size).toBeGreaterThanOrEqual(6);
  });
});

describe('shouldShowBubbleAvatar 头像显示范围', () => {
  it('按 all / others / group-others 准确判定显示与隐藏', () => {
    expect(shouldShowBubbleAvatar({ scope: 'all', mine: true, conversationType: 'group' })).toBe(
      true,
    );
    expect(shouldShowBubbleAvatar({ scope: 'all', mine: false, conversationType: 'direct' })).toBe(
      true,
    );

    expect(shouldShowBubbleAvatar({ scope: 'others', mine: true, conversationType: 'group' })).toBe(
      false,
    );
    expect(
      shouldShowBubbleAvatar({ scope: 'others', mine: false, conversationType: 'direct' }),
    ).toBe(true);
    expect(
      shouldShowBubbleAvatar({ scope: 'others', mine: false, conversationType: 'group' }),
    ).toBe(true);

    expect(
      shouldShowBubbleAvatar({ scope: 'group-others', mine: true, conversationType: 'group' }),
    ).toBe(false);
    expect(
      shouldShowBubbleAvatar({ scope: 'group-others', mine: false, conversationType: 'group' }),
    ).toBe(true);
    expect(
      shouldShowBubbleAvatar({ scope: 'group-others', mine: false, conversationType: 'direct' }),
    ).toBe(false);
    expect(
      shouldShowBubbleAvatar({ scope: 'group-others', mine: true, conversationType: 'direct' }),
    ).toBe(false);
  });
});

describe('classifyBubbleContentKind 与 resolveBubbleLayoutState 边界判定', () => {
  const tgPrefs: BubbleLayoutPreferenceValues = {
    bubbleSenderNamePlacement: 'inside',
    coloredGroupSenderName: true,
    messageTimePlacement: 'inside',
    bubbleAvatarScope: 'group-others',
    bubbleAvatarAlign: 'bottom',
    quoteBlockStyle: 'accent-bar',
    reactionPlacement: 'inside',
  };

  it('区分常规气泡、无底框纯媒体与独立卡片/语音条', () => {
    expect(classifyBubbleContentKind({ body: 'hello' })).toBe('bubble');
    expect(
      classifyBubbleContentKind({
        body: '[图片]',
        qqElements: [{ type: 'pic', data: { fileName: 'a.jpg' } }],
      }),
    ).toBe('borderless-media');
    expect(
      classifyBubbleContentKind({
        body: '[视频]',
        qqElements: [{ type: 'video', data: { fileName: 'v.mp4' } }],
      }),
    ).toBe('borderless-media');
    expect(
      classifyBubbleContentKind({
        body: '[动画表情]',
        qqElements: [
          { type: 'mface', data: { faceName: '开心' } },
          { type: 'text', data: { textContent: '[开心]' } },
        ],
      }),
    ).toBe('borderless-media');
    expect(
      classifyBubbleContentKind({
        body: '[表情]',
        qqElements: [{ type: 'face', data: { faceId: 14, subType: 1 } }],
      }),
    ).toBe('bubble');
    expect(
      classifyBubbleContentKind({
        body: '[超级表情]',
        qqElements: [{ type: 'face', data: { faceId: 394, subType: 3 } }],
      }),
    ).toBe('borderless-media');
    expect(
      classifyBubbleContentKind({
        body: '[语音]',
        qqElements: [{ type: 'ptt', data: {} }],
      }),
    ).toBe('standalone-card');
    expect(
      classifyBubbleContentKind({
        body: '[卡片]',
        qqElements: [{ type: 'ark', data: { arkData: '{}' } }],
      }),
    ).toBe('standalone-card');
    expect(
      classifyBubbleContentKind({
        body: '附带图片',
        qqElements: [
          { type: 'pic', data: {} },
          { type: 'text', data: { textContent: '拍得不错' } },
        ],
      }),
    ).toBe('bubble');
    expect(
      classifyBubbleContentKind({
        body: '回复图片',
        qqElements: [
          { type: 'reply', data: { origMsgSeq: '1' } },
          { type: 'pic', data: {} },
        ],
      }),
    ).toBe('bubble');
  });

  it('QQ 个性装扮气泡（dressed）强制回退为外置排版', () => {
    const state = resolveBubbleLayoutState({
      preferences: tgPrefs,
      conversationType: 'group',
      mine: false,
      visualMine: false,
      align: 'auto',
      variant: 'timeline',
      metaPlacement: 'side',
      dressed: true,
      isCustomRenderer: false,
      contentKind: 'bubble',
      senderNameVisible: true,
      hasGroupBadge: true,
      isLongMessageCollapsed: false,
      hasReactions: true,
    });
    expect(state.senderNameInside).toBe(false);
    expect(state.timeInside).toBe(false);
    expect(state.timeInsideMode).toBe('none');
    expect(state.reactionsInside).toBe(false);
  });

  it('纯图/视频/贴纸保留昵称与表态在外部，内嵌时间走 media 胶囊模式', () => {
    const state = resolveBubbleLayoutState({
      preferences: tgPrefs,
      conversationType: 'group',
      mine: false,
      visualMine: false,
      align: 'auto',
      variant: 'timeline',
      metaPlacement: 'side',
      dressed: false,
      isCustomRenderer: false,
      contentKind: 'borderless-media',
      senderNameVisible: true,
      hasGroupBadge: false,
      isLongMessageCollapsed: false,
      hasReactions: true,
    });
    expect(state.senderNameInside).toBe(false);
    expect(state.timeInside).toBe(true);
    expect(state.timeInsideMode).toBe('media');
    expect(state.reactionsInside).toBe(false);
  });

  it('折叠长消息时内嵌时间走 collapsed 固定底角、表态回退外置不被截断', () => {
    const state = resolveBubbleLayoutState({
      preferences: tgPrefs,
      conversationType: 'group',
      mine: false,
      visualMine: false,
      align: 'auto',
      variant: 'timeline',
      metaPlacement: 'side',
      dressed: false,
      isCustomRenderer: false,
      contentKind: 'bubble',
      senderNameVisible: true,
      hasGroupBadge: false,
      isLongMessageCollapsed: true,
      hasReactions: true,
    });
    expect(state.senderNameInside).toBe(true);
    expect(state.timeInside).toBe(true);
    expect(state.timeInsideMode).toBe('collapsed');
    expect(state.reactionsInside).toBe(false);
  });

  it('合组消息贴底对齐时仅组末行渲染原位头像，默认偏好与现状完全一致', () => {
    const bottomFirst = resolveBubbleLayoutState({
      preferences: tgPrefs,
      conversationType: 'group',
      mine: false,
      visualMine: false,
      align: 'auto',
      variant: 'timeline',
      metaPlacement: 'side',
      dressed: false,
      isCustomRenderer: false,
      contentKind: 'bubble',
      groupPosition: 'first',
      senderNameVisible: true,
      hasGroupBadge: false,
      isLongMessageCollapsed: false,
      hasReactions: false,
    });
    const bottomLast = resolveBubbleLayoutState({
      preferences: tgPrefs,
      conversationType: 'group',
      mine: false,
      visualMine: false,
      align: 'auto',
      variant: 'timeline',
      metaPlacement: 'side',
      dressed: false,
      isCustomRenderer: false,
      contentKind: 'bubble',
      groupPosition: 'last',
      senderNameVisible: true,
      hasGroupBadge: false,
      isLongMessageCollapsed: false,
      hasReactions: false,
    });
    expect(bottomFirst.renderAvatarOnRow).toBe(false);
    expect(bottomFirst.senderNameInside).toBe(true);
    expect(bottomLast.renderAvatarOnRow).toBe(true);
    expect(bottomLast.senderNameInside).toBe(false);

    const defaults = resolveBubbleLayoutState({
      preferences: BUBBLE_LAYOUT_PREFERENCE_DEFAULTS,
      conversationType: 'group',
      mine: true,
      visualMine: true,
      align: 'auto',
      variant: 'timeline',
      metaPlacement: 'side',
      dressed: false,
      isCustomRenderer: false,
      contentKind: 'bubble',
      groupPosition: 'first',
      senderNameVisible: true,
      hasGroupBadge: false,
      isLongMessageCollapsed: false,
      hasReactions: true,
    });
    expect(defaults).toEqual({
      showAvatar: true,
      avatarAlign: 'top',
      renderAvatarOnRow: true,
      senderNameInside: false,
      hideOutsideOwnGroupName: false,
      timeInside: false,
      timeInsideMode: 'none',
      reactionsInside: false,
    });
  });

  it('resolveBaseScrollPaddingBottom 准确扣除移动端抽屉附加高度，仅保留基础 padding-bottom', () => {
    expect(resolveBaseScrollPaddingBottom({ rawPaddingBottom: 20, panelExtraRaw: '' })).toBe(20);
    expect(resolveBaseScrollPaddingBottom({ rawPaddingBottom: 12, panelExtraRaw: '0px' })).toBe(12);
    expect(
      resolveBaseScrollPaddingBottom({
        rawPaddingBottom: 360,
        panelExtraRaw: '348px',
        singleLayout: true,
      }),
    ).toBe(12);
    expect(
      resolveBaseScrollPaddingBottom({
        rawPaddingBottom: 360,
        panelExtraRaw:
          'max(0px, calc(var(--mobile-composer-panel-height) - var(--composer-height)))',
        resolvedPanelExtraPx: 348,
        singleLayout: true,
      }),
    ).toBe(12);
    expect(
      resolveBaseScrollPaddingBottom({
        rawPaddingBottom: 360,
        panelExtraRaw:
          'max(0px, calc(var(--mobile-composer-panel-height) - var(--composer-height)))',
        resolvedPanelExtraPx: 0,
        singleLayout: true,
      }),
    ).toBe(12);
  });
});
