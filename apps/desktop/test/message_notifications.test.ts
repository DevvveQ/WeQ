// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { groupKeywordNotificationIncluded } from '../src/main/notification_content';
import {
  incomingImportantEvents,
  incomingNoticeEligible,
  incomingMessageDigestCopy,
  incomingMessageCopy,
  applicationBadgeBitmap,
} from '../src/shared/message_notifications';
import {
  mergeMessageDigest,
  pickMessageDigest,
  trimMessageDigestForRead,
} from '../src/shared/message_notification_digest';
import { RedbagType } from '@weq/codec';
import { preferenceDefaults, validatePreferencePatch } from '@weq/service/client-preferences';
import { NEW_CONV_FRESH_SEC } from '@weq/service/live-message';
import { notificationOverrideKey } from '@weq/service/notification-settings';

const message = {
  kind: 'c2c' as const,
  conv: 'u_peer',
  msgId: '1',
  msgSeq: '2',
  senderUid: 'u_peer',
  senderUin: '10002',
  sendTime: '1000',
};
const options = {
  selfUin: '10001',
  selfUid: 'u_self',
  openedAt: 990,
  observedAt: 1000,
  freshSeconds: NEW_CONV_FRESH_SEC,
  reading: false,
};
describe('普通消息通知与应用角标', () => {
  it('宿主按群关键词的会话范围和 QQ 提醒状态筛选', async () => {
    const getByTargetUids = vi.fn().mockResolvedValue([{ chatType: 2, notifyLevel: 1 }]);
    const listGroupDirectory = vi.fn().mockResolvedValue([{ groupCode: '10003', notifyLevel: 4 }]);
    const directory = { recentContacts: { getByTargetUids }, groupInfo: { listGroupDirectory } };
    const included = (mode: string, targets: string[] = []) =>
      groupKeywordNotificationIncluded(directory, '10003', { keyword: { mode, targets } });
    expect(await included('selected', ['group:10004'])).toBe(false);
    expect(await included('selected', ['group:10003'])).toBe(true);
    expect(getByTargetUids).not.toHaveBeenCalled();
    expect(await included('nonMuted')).toBe(false);
    expect(await included('nonGroupAssistant')).toBe(true);
    listGroupDirectory.mockResolvedValue([{ groupCode: '10003', notifyLevel: 2 }]);
    expect(await included('nonGroupAssistant')).toBe(false);
    listGroupDirectory.mockResolvedValue([]);
    expect(await included('nonMuted')).toBe(true);
    expect(listGroupDirectory).toHaveBeenLastCalledWith(10003n);
    const key = notificationOverrideKey('keyword', 'group:10003');
    getByTargetUids.mockClear();
    expect(
      await groupKeywordNotificationIncluded(directory, '10003', {
        keyword: { mode: 'selected', targets: [] },
        [key]: true,
      }),
    ).toBe(true);
    expect(
      await groupKeywordNotificationIncluded(directory, '10003', {
        keyword: { mode: 'nonMuted', targets: [] },
        [key]: false,
      }),
    ).toBe(false);
    expect(getByTargetUids).not.toHaveBeenCalled();
  });
  it('通知默认关闭、角标默认开启，两个共享值独立校验', () => {
    expect(preferenceDefaults.messageNotifications).toBe(false);
    expect(preferenceDefaults.applicationBadge).toBe(true);
    expect(() =>
      validatePreferencePatch({ messageNotifications: true, applicationBadge: false }),
    ).not.toThrow();
    expect(() => validatePreferencePatch({ messageNotifications: 'true' })).toThrow();
  });
  it('从实时消息识别真实提及和红包，排除转账、发给别人的专属红包与引用', () => {
    expect([
      ...incomingImportantEvents(
        [
          { type: 'text', data: { textContent: '@全体成员' } },
          { type: 'reply', data: { origSenderUid: 'u_peer' } },
          { type: 'wallet', data: { walletRedbagType: RedbagType.TRANSFER } },
          {
            type: 'wallet',
            data: { walletRedbagType: RedbagType.DESIGNATED, walletDesignatedUin: 10002 },
          },
        ],
        options.selfUin,
        options.selfUid,
      ),
    ]).toEqual([]);
    expect([
      ...incomingImportantEvents(
        [
          { type: 'at', data: { atTargetUid: 'all' } },
          { type: 'at', data: { atTargetUid: options.selfUid } },
          { type: 'wallet', data: { walletRedbagType: RedbagType.LUCKY } },
        ],
        options.selfUin,
        options.selfUid,
      ),
    ]).toEqual(['mentionAll', 'mentionMe', 'redPacket']);
  });
  it('只接实时他人消息，排除旧导入、自己、漫游与前台阅读', () => {
    expect(incomingNoticeEligible(message, options)).toBe(true);
    for (const patch of [
      { sendTime: '900' },
      { senderUin: options.selfUin },
      { senderUid: options.selfUid },
      { source: 'roaming' },
      { msgSeq: '0' },
    ])
      expect(incomingNoticeEligible({ ...message, ...patch }, options)).toBe(false);
    expect(incomingNoticeEligible(message, { ...options, reading: true })).toBe(false);
    expect(incomingNoticeEligible({ ...message, senderUid: 'unverified' }, options)).toBe(false);
    expect(incomingNoticeEligible({ ...message, kind: 'group', conv: '10003' }, options)).toBe(
      true,
    );
  });
  it('回复预览不把引用原文放在新回复前，红包优先显示祝福语', () => {
    const options = { name: '摄影群', sender: '林林', count: 1 };
    expect(
      incomingMessageCopy({
        ...options,
        event: 'replyMe',
        elements: [
          { type: 'reply', data: { origText: '很长的原文，请勿显示' } },
          { type: 'text', data: { textContent: '我会参加' } },
        ],
      }),
    ).toMatchObject({ title: '回复你：摄影群', body: '林林：我会参加' });
    expect(
      incomingMessageCopy({
        ...options,
        event: 'redPacket',
        elements: [{ type: 'wallet', data: { walletDetail: { redbagTitle: '开工大吉' } } }],
      }),
    ).toMatchObject({ title: '红包：摄影群', body: '林林：开工大吉' });
  });
  it('原生数字图标尺寸固定，零值透明，数字与 99+ 均有真实像素', () => {
    const red = Uint8Array.of(220, 38, 38, 255),
      white = Uint8Array.of(255, 255, 255, 255);
    expect(applicationBadgeBitmap(0, red, white).some(Boolean)).toBe(false);
    for (const count of [1, 25, 1000]) {
      const pixels = applicationBadgeBitmap(count, red, white);
      expect(pixels.length).toBe(16 * 16 * 4);
      expect(pixels[3]).toBe(0);
      expect(pixels.filter((value) => value === 255).length).toBeGreaterThan(100);
    }
    expect(applicationBadgeBitmap(100, red, white)).toEqual(
      applicationBadgeBitmap(10000, red, white),
    );
    expect(applicationBadgeBitmap(1, red, white)).not.toEqual(
      applicationBadgeBitmap(2, red, white),
    );
  });
  it('单条会话摘要沿用原样，多条才追加共 N 条并保留最高优先级代表与最新一条', () => {
    const base = {
      name: '摄影群',
      sender: '林林',
      elements: [{ type: 'text', data: { textContent: '第一条' } }],
      event: 'groupMessage' as const,
      count: 1,
    };
    expect(incomingMessageDigestCopy(base)).toEqual(incomingMessageCopy(base));
    expect(incomingMessageDigestCopy({ ...base, count: 2 })).toMatchObject({
      title: '摄影群（共 2 条新消息）',
      body: '林林：第一条',
    });
    expect(
      incomingMessageDigestCopy({
        ...base,
        count: 3,
        event: 'mentionMe',
        elements: [{ type: 'text', data: { textContent: '请确认报名' } }],
        latest: {
          sender: '周周',
          elements: [{ type: 'text', data: { textContent: '收到' } }],
          event: 'groupMessage',
        },
      }),
    ).toMatchObject({
      title: '@你：摄影群（共 3 条新消息）',
      body: '林林：请确认报名\n最新：周周：收到',
    });
  });
  it('摘要按序号合并去重，按最高优先级取代表消息，并随已读只扣掉已读部分', () => {
    const entry = (
      identity: string,
      seq: string,
      reasons: ('groupMessage' | 'mentionMe' | 'replyMe')[],
    ) => ({
      identity,
      seq,
      reasons,
    });
    const merged = mergeMessageDigest(
      [entry('b', '20', ['groupMessage'])],
      [
        entry('a', '10', ['groupMessage']),
        entry('c', '30', ['groupMessage', 'mentionMe']),
        entry('b', '20', ['groupMessage']),
      ],
    );
    expect(merged.map((item) => item.seq)).toEqual(['10', '20', '30']);
    expect(pickMessageDigest(merged)).toMatchObject({ topEvent: 'mentionMe', count: 3 });
    expect(pickMessageDigest(merged)?.topEntry.identity).toBe('c');
    const latestOrdinary = mergeMessageDigest(merged, [entry('d', '40', ['groupMessage'])]);
    expect(pickMessageDigest(latestOrdinary)).toMatchObject({ topEvent: 'mentionMe', count: 4 });
    expect(pickMessageDigest(latestOrdinary)?.topEntry.identity).toBe('c');
    expect(pickMessageDigest(latestOrdinary)?.latestEntry.identity).toBe('d');
    expect(trimMessageDigestForRead(merged, { readSeq: '20' }).map((item) => item.seq)).toEqual([
      '30',
    ]);
    expect(
      trimMessageDigestForRead(
        [entry('r1', '50', ['replyMe']), entry('m', '51', ['groupMessage'])],
        { readSeq: '49', viewedReplySeqs: ['50'] },
      ).map((item) => item.identity),
    ).toEqual(['m']);
    expect(trimMessageDigestForRead(merged, { readError: true, readSeq: '99' })).toHaveLength(3);
    expect(
      trimMessageDigestForRead(
        [
          entry('a', '42', ['replyMe']),
          entry('b', '43', ['groupMessage']),
          entry('c', '44', ['replyMe']),
        ],
        { readError: true, readSeq: '999', viewedReplySeqs: ['42', '43'] },
      ).map((item) => item.identity),
    ).toEqual(['b', 'c']);
  });

  it('同一消息以多个原因再次到达时只保留一条摘要记录，并保留全部原因', () => {
    const merged = mergeMessageDigest(
      [{ identity: 'm1', seq: '10', reasons: ['groupMessage'] }],
      [{ identity: 'm1', seq: '10', reasons: ['mentionMe'] }],
    );
    expect(merged).toEqual([{ identity: 'm1', seq: '10', reasons: ['groupMessage', 'mentionMe'] }]);
    expect(pickMessageDigest(merged)).toMatchObject({
      topEvent: 'mentionMe',
      count: 1,
      topEntry: { identity: 'm1' },
      latestEntry: { identity: 'm1' },
    });
  });

  it('已撤回戳一戳与兼容提示灰条不触发戳一戳重点提醒', () => {
    expect([
      ...incomingImportantEvents(
        [
          {
            type: 'grayTipPoke',
            data: {
              tipType: 1061,
              grayTipFlag48272: false,
              tipJson: JSON.stringify({
                align: 'center',
                items: [{ type: 'nor', txt: '若对方QQ版本过低，可能无法撤回。' }],
              }),
            },
          },
          {
            type: 'grayTipPoke',
            data: {
              recalledPoke: true,
              recalledPokeHasOriginal: true,
              actionInitiator: { uid: 'u_peer', nickname: '朋友' },
              actionTarget: { uid: options.selfUid, nickname: '我' },
            },
          },
        ],
        options.selfUin,
        options.selfUid,
      ),
    ]).toEqual([]);
  });
});
