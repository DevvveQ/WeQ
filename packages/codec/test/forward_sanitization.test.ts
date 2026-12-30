import { describe, expect, it } from 'vitest';
import {
  extractUsableForwardAvatarKey,
  hasSyntheticDstUinAvatar,
  isPlaceholderForwardAvatar,
  isPlaceholderForwardPeer,
  isPlaceholderForwardSender,
  PLACEHOLDER_FORWARD_AVATAR_ENCRYPTED_UIN,
  PLACEHOLDER_FORWARD_GROUP_PEER,
  PLACEHOLDER_FORWARD_NICK,
  PLACEHOLDER_FORWARD_SENDER_UID,
  PLACEHOLDER_FORWARD_SENDER_UIN,
  recordDisplayName,
  sanitizeForwardRecords,
  type SanitizableForwardRecord,
} from '../src';

describe('forward_sanitization 判定函数', () => {
  it('识别官方占位发送者与占位对端（含私聊 1094950020 与群聊 284840486）', () => {
    expect(isPlaceholderForwardSender(PLACEHOLDER_FORWARD_SENDER_UID, undefined)).toBe(true);
    expect(isPlaceholderForwardSender(undefined, PLACEHOLDER_FORWARD_SENDER_UIN)).toBe(true);
    expect(isPlaceholderForwardSender(undefined, 1094950020)).toBe(true);
    expect(isPlaceholderForwardSender(undefined, 1094950020n)).toBe(true);
    expect(isPlaceholderForwardSender('u_real', 123456)).toBe(false);

    expect(isPlaceholderForwardPeer(PLACEHOLDER_FORWARD_GROUP_PEER, undefined)).toBe(true);
    expect(isPlaceholderForwardPeer(undefined, 284840486)).toBe(true);
    expect(isPlaceholderForwardPeer(PLACEHOLDER_FORWARD_SENDER_UID, undefined)).toBe(true);
    expect(isPlaceholderForwardPeer(undefined, PLACEHOLDER_FORWARD_SENDER_UIN)).toBe(true);
    expect(isPlaceholderForwardPeer('u_real', 99887766)).toBe(false);
  });

  it('以权威 encryptedUin 判占位头像，不凭 s=40 误伤真人默认头像，并识别机器人 dst_uin', () => {
    expect(isPlaceholderForwardAvatar(PLACEHOLDER_FORWARD_AVATAR_ENCRYPTED_UIN)).toBe(true);
    expect(extractUsableForwardAvatarKey(PLACEHOLDER_FORWARD_AVATAR_ENCRYPTED_UIN)).toBeUndefined();

    // 真人 encryptedUin 即使 avatarUrl 带 s=40 也绝不误判为占位头像
    expect(
      isPlaceholderForwardAvatar(
        'real-enc-uin-default-avatar',
        'http://qh.qlogo.cn/g?b=oidb&ek=short73chars&s=40',
      ),
    ).toBe(false);
    expect(extractUsableForwardAvatarKey('real-enc-uin-default-avatar')).toBe(
      'real-enc-uin-default-avatar',
    );

    expect(
      hasSyntheticDstUinAvatar('https://q.qlogo.cn/headimg_dl?dst_uin=12345678&spec=640'),
    ).toBe(true);
    expect(hasSyntheticDstUinAvatar('http://qh.qlogo.cn/g?b=oidb&ek=abc&s=0')).toBe(false);
  });

  it('recordDisplayName 优先 sendNick 再回退 sendMemberName，不回退占位号字符串', () => {
    expect(recordDisplayName({ sendNick: ' 昵称 ', sendMemberName: '名片' })).toBe('昵称');
    expect(recordDisplayName({ sendNick: '  ', sendMemberName: ' 群名片 ' })).toBe('群名片');
    expect(
      recordDisplayName({ sendNick: PLACEHOLDER_FORWARD_SENDER_UIN, sendMemberName: '真名' }),
    ).toBe('真名');
    expect(
      recordDisplayName({
        sendNick: PLACEHOLDER_FORWARD_SENDER_UID,
        sendMemberName: PLACEHOLDER_FORWARD_SENDER_UIN,
      }),
    ).toBe('');
    expect(recordDisplayName({ sendNick: PLACEHOLDER_FORWARD_NICK })).toBe('QQ用户');
  });
});

describe('sanitizeForwardRecords', () => {
  it('Rule 1 递归剥离官方占位发送者并准确区分 identity / full 与非占位 senderAvatarKey', () => {
    const input: SanitizableForwardRecord[] = [
      // L1：真名 + 真人加密头像
      {
        senderUid: PLACEHOLDER_FORWARD_SENDER_UID,
        senderUin: 1094950020,
        sendNick: '甲',
        senderInfo: { avatar: { encryptedUin: 'enc-a' } },
      },
      // L2_nick_only：「QQ用户」+ 真人加密头像 -> identity（仍可按头像区分）
      {
        senderUid: PLACEHOLDER_FORWARD_SENDER_UID,
        senderUin: 1094950020,
        sendNick: PLACEHOLDER_FORWARD_NICK,
        senderInfo: { avatar: { encryptedUin: 'enc-b' } },
      },
      // iOS 中间态：空 sendNick + 真名 sendMemberName + 占位头像 -> identity 且无 senderAvatarKey
      {
        senderUid: PLACEHOLDER_FORWARD_SENDER_UID,
        senderUin: 1094950020,
        sendNick: '',
        sendMemberName: '群友丙',
        senderInfo: { avatar: { encryptedUin: PLACEHOLDER_FORWARD_AVATAR_ENCRYPTED_UIN } },
      },
      // L2_full：「QQ用户」+ 占位头像 -> full 且无 senderAvatarKey
      {
        senderUid: PLACEHOLDER_FORWARD_SENDER_UID,
        senderUin: 1094950020,
        sendNick: PLACEHOLDER_FORWARD_NICK,
        senderInfo: { avatar: { encryptedUin: PLACEHOLDER_FORWARD_AVATAR_ENCRYPTED_UIN } },
      },
      // 第三方机器人合成转发带 dst_uin=：同样走 Rule 1 剥离，绝不反解 dst_uin
      {
        senderUid: PLACEHOLDER_FORWARD_SENDER_UID,
        senderUin: 1094950020,
        sendNick: '机器人',
        senderInfo: {
          avatar: { avatarUrl: 'https://q.qlogo.cn/headimg_dl?dst_uin=88888888&spec=640' },
        },
      },
    ];

    const out = sanitizeForwardRecords(input);
    // 不修改入参
    expect(input[0]?.senderUin).toBe(1094950020);

    expect(out[0]).toMatchObject({
      sendNick: '甲',
      senderSanitization: 'identity',
      senderAvatarKey: 'enc-a',
    });
    expect(out[0]?.senderUid).toBeUndefined();
    expect(out[0]?.senderUin).toBeUndefined();

    expect(out[1]).toMatchObject({
      sendNick: 'QQ用户',
      senderSanitization: 'identity',
      senderAvatarKey: 'enc-b',
    });

    expect(out[2]).toMatchObject({
      sendMemberName: '群友丙',
      senderSanitization: 'identity',
    });
    expect(out[2]?.senderAvatarKey).toBeUndefined();

    expect(out[3]).toMatchObject({
      sendNick: 'QQ用户',
      senderSanitization: 'full',
    });
    expect(out[3]?.senderAvatarKey).toBeUndefined();

    expect(out[4]).toMatchObject({
      sendNick: '机器人',
      senderSanitization: 'identity',
    });
    expect(out[4]?.senderUin).toBeUndefined();

    // 幂等性
    expect(sanitizeForwardRecords(out)).toEqual(out);
  });

  it('Rule 2a/2b/2c 严格在同级兄弟数组聚类，不跨 subMsgs 误伤嵌套引用快照，且保留同好友多历史昵称', () => {
    // 2a：多非占位头像
    const r2a = sanitizeForwardRecords([
      {
        senderUid: 'u_dup',
        senderUin: 20001,
        sendNick: '甲',
        senderInfo: { avatar: { encryptedUin: 'enc-1' } },
      },
      {
        senderUid: 'u_dup',
        senderUin: 20001,
        sendNick: '乙',
        senderInfo: { avatar: { encryptedUin: 'enc-2' } },
      },
    ]);
    expect(r2a.every((r) => r.senderSanitization === 'identity' && !r.senderUin)).toBe(true);

    // 2b：占位头像配多真名
    const r2b = sanitizeForwardRecords([
      {
        senderUid: 'u_dup2',
        senderUin: 20002,
        sendNick: '甲',
        senderInfo: { avatar: { encryptedUin: PLACEHOLDER_FORWARD_AVATAR_ENCRYPTED_UIN } },
      },
      {
        senderUid: 'u_dup2',
        senderUin: 20002,
        sendNick: '乙',
      },
    ]);
    expect(r2b.every((r) => r.senderSanitization === 'identity' && !r.senderUid)).toBe(true);

    // 2c：无头像多真名 + 无有效 UID 或等于 selfUin
    const r2cNoUid = sanitizeForwardRecords([
      { senderUin: 20003, sendNick: '甲' },
      { senderUin: 20003, sendNick: '乙' },
    ]);
    expect(r2cNoUid.every((r) => r.senderSanitization === 'identity' && !r.senderUin)).toBe(true);

    const r2cSelf = sanitizeForwardRecords(
      [
        { senderUid: 'u_self', senderUin: 10001, sendNick: '甲' },
        { senderUid: 'u_self', senderUin: 10001, sendNick: '乙' },
      ],
      { selfUin: '10001', selfUid: 'u_self' },
    );
    expect(r2cSelf.every((r) => r.senderSanitization === 'identity' && !r.senderUin)).toBe(true);

    // 同好友单非占位头像多历史昵称：不剥离
    const sameFriend = sanitizeForwardRecords([
      {
        senderUid: 'u_friend',
        senderUin: 10002,
        sendNick: '旧昵称',
        senderInfo: { avatar: { encryptedUin: 'enc-friend' } },
      },
      {
        senderUid: 'u_friend',
        senderUin: 10002,
        sendNick: '新昵称',
        senderInfo: { avatar: { encryptedUin: 'enc-friend' } },
      },
    ]);
    expect(sameFriend[0]).toMatchObject({
      senderUid: 'u_friend',
      senderUin: 10002,
      senderAvatarKey: 'enc-friend',
    });
    expect(sameFriend[0]?.senderSanitization).toBeUndefined();

    // 严禁跨 subMsgs 压平聚类误伤嵌套引用快照
    const nestedQuote = sanitizeForwardRecords([
      {
        senderUid: 'u_friend',
        senderUin: 10002,
        sendNick: '好友',
        senderInfo: { avatar: { encryptedUin: 'enc-a' } },
        subMsgs: [
          {
            senderUid: 'u_friend',
            senderUin: 10002,
            sendNick: '引用里的好友',
            senderInfo: { avatar: { encryptedUin: 'enc-b' } },
          },
        ],
      },
    ]);
    expect(nestedQuote[0]?.senderSanitization).toBeUndefined();
    expect(nestedQuote[0]?.senderUin).toBe(10002);
    const child = (nestedQuote[0]?.subMsgs as SanitizableForwardRecord[] | undefined)?.[0];
    expect(child?.senderSanitization).toBeUndefined();
    expect(child?.senderUin).toBe(10002);
  });
});
