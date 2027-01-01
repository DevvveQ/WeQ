/**
 * 聊天实况剧场脱敏适配（复用 mergeForward/anonymize.ts）与自包含离线 HTML 导出单测。
 *
 * 严格验证：
 * 1. 默认原样保留真实昵称、群名、装饰与原文；
 * 2. 代号脱敏（alias）与彻底匿名（anonymous）模式下，正文称呼、@、引用、撤回者、群名、
 *    群号、UID/UIN、头像与装扮全部被剥离或映射，导出离线 HTML 中零真实身份泄露；
 * 3. 离线 HTML 自包含零外部依赖，安全转义 `</script>` 防止脚本注入，并正确写入彩蛋/冷场开关配置。
 */

import { describe, expect, it } from 'vitest';
import type { TheaterPacket } from '@weq/service';
import {
  anonymizeTheaterPacket,
  privacyModeLabel,
} from '../src/renderer/src/components/chatTheater/anonymizeTheater';
import { buildOfflineTheaterHtml } from '../src/renderer/src/components/chatTheater/exportOfflineHtml';

function makeSamplePacket(): TheaterPacket {
  return {
    kind: 'group',
    conv: '987654321',
    title: '绝密项目讨论群',
    sourceMode: 'highlight',
    startTime: 1_710_000_100,
    endTime: 1_710_000_320,
    selfUid: 'u_real_self_uid_001',
    selfUin: '123456789',
    participants: [
      { uid: 'u_real_alice_002', uin: '234567890', name: '张晓明', isSelf: false, messageCount: 2 },
      {
        uid: 'u_real_self_uid_001',
        uin: '123456789',
        name: '李华本尊',
        isSelf: true,
        messageCount: 1,
      },
    ],
    messages: [
      {
        id: '7001',
        msgSeq: '101',
        sendTime: 1_710_000_100,
        senderUid: 'u_real_alice_002',
        senderUin: '234567890',
        senderName: '张晓明',
        senderRole: 'owner',
        senderTitle: '保密组长',
        avatarUrl: 'weq-media://avatar?uin=234567890',
        isSelf: false,
        isGrayTip: false,
        plainText:
          '欢迎李华本尊加入绝密项目讨论群，群号 987654321，</script><img onerror=alert(1)>',
        elements: [
          {
            type: 'text',
            data: {
              textContent:
                '欢迎李华本尊加入绝密项目讨论群，群号 987654321，</script><img onerror=alert(1)>',
            },
          },
          {
            type: 'at',
            data: { textContent: '@李华本尊', atTargetUid: 'u_real_self_uid_001' },
          },
        ],
        reactions: [{ emojiId: '66', count: 3, isSelfSet: true }],
        decoration: { bubbleId: 3021, fontId: 405, widgetId: 99 },
      },
      {
        id: '7002',
        msgSeq: '102',
        sendTime: 1_710_000_260,
        senderUid: 'u_real_self_uid_001',
        senderUin: '123456789',
        senderName: '李华本尊',
        avatarUrl: 'weq-media://avatar?uin=123456789',
        isSelf: true,
        isGrayTip: false,
        plainText: '收到张晓明！刚才发错了赶紧撤回',
        elements: [{ type: 'text', data: { textContent: '收到张晓明！刚才发错了赶紧撤回' } }],
        reply: {
          origMsgSeq: '101',
          origSenderUid: 'u_real_alice_002',
          origSenderUin: '234567890',
          origSenderName: '张晓明',
          summary: '欢迎李华本尊加入绝密项目讨论群',
        },
        reactions: [],
        recall: {
          revokeUid: 'u_real_alice_002',
          revokeName: '张晓明',
          sameSender: false,
          recallTs: 1_710_000_265,
          hasOriginal: true,
          retained: true,
        },
        grayTipText: '张晓明 撤回了 李华本尊 的一条消息',
      },
    ],
    stats: {
      totalMessages: 2,
      participantCount: 2,
      reactionCount: 3,
      recallCount: 1,
      durationSec: 160,
    },
  };
}

describe('chatTheater anonymize & offline HTML export', () => {
  it('原样模式透传原包且标签正确', () => {
    const packet = makeSamplePacket();
    const view = anonymizeTheaterPacket(packet, 'original');
    expect(privacyModeLabel('original')).toBe('原样回放');
    expect(view.packet).toBe(packet);
    expect(view.warnings).toHaveLength(0);
  });

  it('代号脱敏模式复用 mergeForward/anonymize.ts 彻底隔离真实身份，离线 HTML 零泄露', () => {
    const packet = makeSamplePacket();
    const view = anonymizeTheaterPacket(packet, 'alias');
    expect(privacyModeLabel('alias')).toBe('代号脱敏');
    expect(view.packet.title).not.toContain('绝密项目讨论群');
    expect(view.packet.conv).toBe('');
    expect(view.packet.messages[0]!.senderName).toBe('参与者 A');
    expect(view.packet.messages[1]!.senderName).toBe('参与者 B');
    expect(view.packet.messages[0]!.decoration).toBeUndefined();
    expect(view.packet.messages[0]!.avatarUrl).toBeNull();
    expect(view.packet.messages[1]!.recall?.revokeName).toBe('参与者 A');
    expect(view.packet.messages[1]!.grayTipText).toBe('参与者 A 撤回了 参与者 B 的一条消息');

    const html = buildOfflineTheaterHtml(view.packet, {
      privacyMode: 'alias',
      antiRecallEasterEgg: true,
      compressColdGaps: true,
      coldGapThresholdSec: 120,
      inlinedAvatars: {
        // 即使调用方误传真实头像，脱敏模式下也必须被忽略
        u_real_alice_002: 'data:image/png;base64,LEAKED_AVATAR_BYTES',
      },
    });

    // 零真实身份泄露断言
    for (const forbidden of [
      '张晓明',
      '李华本尊',
      '绝密项目讨论群',
      '987654321',
      '234567890',
      '123456789',
      'u_real_alice_002',
      'u_real_self_uid_001',
      '保密组长',
      'LEAKED_AVATAR_BYTES',
    ]) {
      expect(html).not.toContain(forbidden);
    }

    // 自包含零外部依赖 & XSS 防护
    expect(html).not.toMatch(/<script[^>]+src=/i);
    expect(html).not.toMatch(/<link[^>]+rel=["']stylesheet["']/i);
    expect(html).not.toContain('</script><img');
    expect(html).toContain('\\u003c/script\\u003e');
    expect(html).toContain('"antiRecallEasterEgg":true');
    expect(html).toContain('"compressColdGaps":true');
    expect(html).toContain('参与者 A');
    expect(html).toContain('参与者 B');
  });

  it('彻底匿名模式将全员映射为「QQ用户」且离线 HTML 零泄露', () => {
    const packet = makeSamplePacket();
    const view = anonymizeTheaterPacket(packet, 'anonymous');
    expect(privacyModeLabel('anonymous')).toBe('彻底匿名');
    expect(view.packet.messages.every((m) => m.senderName === 'QQ用户')).toBe(true);
    expect(view.packet.messages[1]!.recall?.revokeName).toBe('QQ用户');

    const html = buildOfflineTheaterHtml(view.packet, {
      privacyMode: 'anonymous',
      antiRecallEasterEgg: false,
      compressColdGaps: true,
    });
    expect(html).not.toContain('张晓明');
    expect(html).not.toContain('李华本尊');
    expect(html).not.toContain('绝密项目讨论群');
    expect(html).toContain('"antiRecallEasterEgg":false');
    expect(html).toContain('QQ用户');
  });
});
