import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AccountSession } from '@weq/account';
import type { UnreadInfoSnapshot, UnreadReadChange } from '@weq/db';
import { databaseRequestSignal, withDatabasePriority } from '@weq/db';
import { closeAllFixtureDbs, createSqliteStub } from '@weq/testkit';
import { afterEach, expect, it, vi } from 'vitest';
import { UnreadInfoService, type UnreadSequenceRange } from '../src/account/unread_info';
import type { GapFetchedMessage } from '../src/account/gap_history';
import { RecallArchive } from '../src/account/recall_archive';
import { RoamMsgCacheDb } from '../src/account/roam_msg_cache';

const services: UnreadInfoService[] = [];
afterEach(async () => {
  for (const service of services.splice(0)) await service.dispose();
  vi.useRealTimers();
});
const target = { chatType: 2, uid: '70001' };
const row = (extra: Partial<UnreadInfoSnapshot> = {}): UnreadInfoSnapshot => ({
  ...target,
  peer: '2_70001',
  msgSeq: 90,
  latestSeq: '100',
  ...extra,
});
function fixture(
  readOnly = false,
  unreadSentSequences?: (ranges: UnreadSequenceRange[]) => Promise<Map<string, string[]>>,
  recallArchive?: RecallArchive,
) {
  let rows = [row()];
  let original = row();
  const signals: Array<AbortSignal | undefined> = [];
  const all = vi.fn(async () => {
    signals.push(databaseRequestSignal());
    return rows.map((r) => ({ ...r }));
  });
  const targeted = vi.fn(async (targets: { chatType: number; uid: string }[]) =>
    rows
      .filter((row) => targets.some((t) => t.chatType === row.chatType && t.uid === row.uid))
      .map((row) => ({ ...row })),
  );
  const setReadState = vi.fn(
    async (
      chatType: number,
      uid: string,
      readSeq: string,
      _through: string,
      unread: boolean,
    ): Promise<UnreadReadChange> => {
      original = rows.find((row) => row.uid === uid && row.chatType === chatType)!;
      rows = rows.map((r) =>
        r.uid !== uid
          ? r
          : { ...r, msgSeq: unread ? r.msgSeq : Number(readSeq), markUnread: unread },
      );
      return {
        chatType,
        uid,
        existed: true,
        before: new Uint8Array([1]),
        after: new Uint8Array([2]),
        afterReadSeq: readSeq,
      };
    },
  );
  const undoReadState = vi.fn(async ({ chatType, uid }: UnreadReadChange) => {
    rows = rows.map((row) =>
      row.chatType === chatType && row.uid === uid
        ? { ...row, msgSeq: original.msgSeq, markUnread: original.markUnread }
        : row,
    );
    return true;
  });
  const markRead = vi.fn(async (_chatType: number, _uid: string, sequence: string) => {
    rows = [{ ...rows[0]!, msgSeq: Number(sequence), markUnread: false }];
    return true;
  });
  const session = {
    context: { uin: '10001' },
    selfUid: 'u_self',
    msgDbPath: '/synthetic/small-unread.db',
    unreadInfo: {
      getAllUnreadInfos: all,
      getUnreadInfos: targeted,
      setReadState,
      undoReadState,
      markRead,
    },
  } as unknown as AccountSession;
  const service = new UnreadInfoService(
    session,
    undefined,
    readOnly || unreadSentSequences || recallArchive
      ? { statePath: '', readOnly, unreadSentSequences, recallArchive }
      : undefined,
  );
  services.push(service);
  return {
    service,
    all,
    targeted,
    signals,
    setReadState,
    markRead,
    undoReadState,
    query: (fast = false) => service.getUnreadInfos([target], fast),
    update: (next: UnreadInfoSnapshot[], notify = true) => {
      rows = next;
      if (notify) service.invalidate();
    },
  };
}

it('跨端已读覆盖当前末条时直接收敛，较旧推送和手动未读不会被覆盖', async () => {
  const { service, all, update, markRead } = fixture();
  await service.getUnreadInfos([target]);
  const readsBefore = all.mock.calls.length;
  service.observeProxyReads([{ ...target, sequence: '100' }]);
  service.observeProxyReads([{ ...target, sequence: '95' }]);
  expect((await service.getUnreadInfos([target], false, true))[0]).toMatchObject({
    readSeq: '100',
    unreadCount: 0,
  });
  expect(all).toHaveBeenCalledTimes(readsBefore);
  expect(markRead).not.toHaveBeenCalled();

  update([row({ markUnread: true })]);
  expect((await service.getUnreadInfos([target], false, true))[0]?.markUnread).toBe(true);
  await service.setReadState([target], true);
  expect((await service.getUnreadInfos([target], false, true))[0]?.markUnread).toBe(true);
});

it('跨端部分已读只补读目标会话，关闭代理后清掉临时水位', async () => {
  const { service, all, update } = fixture();
  await service.getUnreadInfos([target]);
  const readsBefore = all.mock.calls.length;
  service.observeProxyReads([{ ...target, sequence: '95' }]);
  update([row({ msgSeq: 95 })], false);
  await vi.waitFor(async () =>
    expect((await service.getUnreadInfos([target], false, true))[0]?.readSeq).toBe('95'),
  );
  expect(all).toHaveBeenCalledTimes(readsBefore);
  service.observeProxyReads([{ ...target, sequence: '100' }]);
  service.clearProxyReads();
  expect((await service.getUnreadInfos([target], false, true))[0]?.readSeq).toBe('95');
});

it('完整已读推送覆盖待校准的部分水位时取消重复读库', async () => {
  const { service, targeted } = fixture();
  await service.getUnreadInfos([target]);
  vi.useFakeTimers();
  const readsBefore = targeted.mock.calls.length;
  const publish = vi.fn();
  service.onCountsChanged(publish);
  service.observeProxyReads([{ ...target, sequence: '95' }]);
  service.observeProxyReads([{ ...target, sequence: '100' }]);
  await vi.advanceTimersByTimeAsync(300);
  expect(targeted).toHaveBeenCalledTimes(readsBefore);
  expect(publish.mock.calls).toEqual([[[target]]]);
  expect((await service.getUnreadInfos([target], false, true))[0]).toMatchObject({
    readSeq: '100',
    unreadCount: 0,
  });
});

it('代理未读叠加已确认快照，合并重放和随后到来的 QQ 落库', async () => {
  const { service, update, markRead } = fixture();
  await service.getUnreadInfos([target]);
  service.observeLiveUnread(target, ['101', '101']);
  expect((await service.getUnreadInfos([target], false, true))[0]?.unreadCount).toBe(11);
  const seen = await service.visibleReadSequence(2, target.uid, [
    '91',
    '92',
    '93',
    '94',
    '95',
    '96',
    '97',
    '98',
    '99',
    '100',
    '101',
  ]);
  expect(seen).toBe('101');
  expect((await service.markReadAndReport(2, target.uid, seen)).changed).toBe(true);
  expect(markRead).not.toHaveBeenCalled();
  update([row({ latestSeq: '101' })]);
  await service.getUnreadInfos([target]);
  await vi.waitFor(() => expect(markRead).toHaveBeenCalledWith(2, target.uid, '101'));
  expect((await service.getUnreadInfos([target], false, true))[0]?.unreadCount).toBe(0);
});

it('逐条查看回复只发布对应会话，不推进水位或清除中间未读', async () => {
  const { service, markRead } = fixture();
  const [before] = await service.getUnreadInfos([target]);
  const changed = vi.fn();
  const stop = service.onCountsChanged(changed);
  try {
    service.recordReplyViews(target.uid, ['100', '100']);
    service.recordReplyViews(target.uid, ['100']);
    expect(service.getViewedReplySeqs(target.uid)).toEqual(['100']);
    expect(service.getViewedReplySeqs('another-group')).toBeUndefined();
    expect(changed.mock.calls).toEqual([[[target]]]);
    expect((await service.getUnreadInfos([target]))[0]).toBe(before);
    expect(markRead).not.toHaveBeenCalled();
  } finally {
    stop();
  }
});

it('不同批次和兼容轻量请求共用初始化快照，后续读取不发 SQL', async () => {
  const f = fixture();
  const [a, b] = await Promise.all([f.query(), f.query(true)]);
  expect(a).toEqual(b);
  expect(a[0]?.unreadCount).toBe(10);
  for (let i = 0; i < 20; i++) expect((await f.query())[0]).toBe(a[0]);
  expect(f.all).toHaveBeenCalledOnce();
});

it('未读字段等值时保留原结果，同水位仍发布提醒内容变更', async () => {
  const f = fixture();
  await f.query();
  const highlight = {
    kind: 'atMe' as const,
    rawKind: 1000,
    msgSeq: 91,
    senderUid: 'u_peer',
    sendTime: 1,
    text: '旧提醒',
  };
  const initial = row({ decreasedSeqs: ['93'], highlights: [highlight] });
  f.update([initial], false);
  await f.service.compareQqCounts();
  const [before] = await f.query();
  const changed = vi.fn();
  const stop = f.service.onCountsChanged(changed);
  try {
    f.update(
      [
        {
          highlights: [{ ...highlight }],
          decreasedSeqs: ['93'],
          latestSeq: '100',
          msgSeq: 90,
          peer: initial.peer,
          ...target,
          localReadSeq: undefined,
        },
      ],
      false,
    );
    await f.service.compareQqCounts();
    expect(changed).not.toHaveBeenCalled();
    expect((await f.query())[0]).toBe(before);
    f.update(
      [row({ decreasedSeqs: ['93'], highlights: [{ ...highlight, text: '新提醒' }] })],
      false,
    );
    await f.service.compareQqCounts();
    expect(changed).toHaveBeenCalledOnce();
    expect(changed).toHaveBeenCalledWith([target]);
    expect((await f.query())[0]?.highlights?.[0]?.text).toBe('新提醒');
  } finally {
    stop();
  }
});

it('小表全部命中在自动已读及手动已读清理前归档，列表不增加历史查询', async () => {
  const f = fixture();
  const highlights: NonNullable<UnreadInfoSnapshot['highlights']> = [101, 102].map((msgSeq) => ({
    kind: 'atMe',
    rawKind: 1000,
    msgSeq,
    senderUid: 'u_peer',
    sendTime: 1,
    text: '',
  }));
  f.update([row({ latestSeq: '102', highlights })]);
  await f.query();
  await f.service.markRead(2, target.uid, '102');
  f.update([row({ latestSeq: '102', msgSeq: 102 })]);
  const page = await f.service.listImportantMessages({ ...target, limit: 50 });
  expect(page.items.map((item) => item.msgSeq)).toEqual(['102', '101']);
  expect(page.items.every((item) => !item.unread)).toBe(true);
  f.update([
    row({ latestSeq: '103', msgSeq: 102, highlights: [{ ...highlights[0]!, msgSeq: 103 }] }),
  ]);
  await f.service.setReadState([target], false);
  f.update([row({ latestSeq: '103', msgSeq: 103 })]);
  expect((await f.service.listImportantMessages({ ...target, limit: 50 })).items).toHaveLength(3);
});
it.each([1, 2])('类型 %s 的跨端自发消息在 QQ 减项到达前后都不增加未读', async (chatType) => {
  const f = fixture();
  await f.query();
  const identity = { chatType, uid: target.uid, peer: `${chatType}_${target.uid}` };
  const query = () => f.service.getUnreadInfos([identity]);
  f.update([row({ ...identity, msgSeq: 100, latestSenderUid: 'u_peer' })]);
  expect((await query())[0]?.unreadCount).toBe(0);
  f.update([row({ ...identity, msgSeq: 100, latestSeq: '101', latestSenderUid: 'u_self' })]);
  expect((await query())[0]?.unreadCount).toBe(0);
  f.update([row({ ...identity, msgSeq: 100, latestSeq: '102', latestSenderUid: 'u_peer' })]);
  expect((await query())[0]?.unreadCount).toBe(1);
  f.update([
    row({
      ...identity,
      msgSeq: 100,
      latestSeq: '102',
      latestSenderUid: 'u_peer',
      decreasedSeqs: ['101'],
    }),
  ]);
  expect((await query())[0]?.unreadCount).toBe(1);
  f.update([
    row({
      ...identity,
      msgSeq: 100,
      latestSeq: '103',
      latestSenderUid: 'u_self',
      decreasedSeqs: ['101'],
    }),
  ]);
  expect((await query())[0]?.unreadCount).toBe(1);
  expect(f.markRead).not.toHaveBeenCalled();
  expect(f.setReadState).not.toHaveBeenCalled();
});
it('代理留存的撤回在 QQ 小表未变时清除 @全体 未读，重开后仍保留原阅读水位', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weq-unread-retained-recall-'));
  const path = join(root, 'retained.db');
  const nt = createSqliteStub();
  const archive = new RecallArchive(
    nt,
    path,
    () => true,
    (message) => {
      f.service.invalidateRecall(message.kind, message.conv);
    },
  );
  const f = fixture(false, undefined, archive);
  const unread = row({
    msgSeq: 100,
    latestSeq: '101',
    latestSenderUid: 'u_peer',
    highlights: [
      { kind: 'atAll', rawKind: 2000, msgSeq: 101, senderUid: 'u_peer', sendTime: 1, text: '' },
    ],
  });
  try {
    await f.query();
    f.update([unread]);
    await archive.observe([
      {
        kind: 'group',
        conv: target.uid,
        msgId: '9001',
        msgSeq: '101',
        senderUid: 'u_peer',
        senderUin: '20002',
        sendTime: '1',
        ntSeqVerified: true,
        elements: [{ type: 'text', data: { textContent: '@全体 测试' } }],
      },
    ]);
    expect((await f.query())[0]).toMatchObject({ unreadCount: 1, highlights: unread.highlights });

    await archive.observe(
      [],
      [
        {
          kind: 'group',
          conv: target.uid,
          sequence: 101,
          senderUid: 'u_peer',
          revokeUid: 'u_peer',
          at: Math.floor(Date.now() / 1000),
        },
      ],
    );
    const [recalled] = await f.query();
    expect(recalled).toMatchObject({ unreadCount: 0, readSeq: '100', recalledSeqs: ['101'] });
    expect(recalled?.highlights).toBeUndefined();
    expect(f.markRead).not.toHaveBeenCalled();
    expect(f.setReadState).not.toHaveBeenCalled();

    await archive.close();
    const reopened = new RecallArchive(nt, path, () => false, vi.fn());
    const fresh = fixture(false, undefined, reopened);
    await fresh.query();
    fresh.update([unread]);
    expect((await fresh.query())[0]).toMatchObject({ unreadCount: 0, readSeq: '100' });
    fresh.update([{ ...unread, latestSeq: '102', decreasedSeqs: ['101'] }]);
    expect((await fresh.query())[0]?.unreadCount).toBe(1);
    await fresh.service.dispose();
    await reopened.close();
  } finally {
    await f.service.dispose();
    closeAllFixtureDbs();
    rmSync(root, { recursive: true, force: true });
  }
});
it('戳一戳推进小表时扣除已确认自发序号，并在缓存晚到时重算原快照', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weq-unread-sent-'));
  const cache = new RoamMsgCacheDb(createSqliteStub(), join(root, 'cache.db'));
  const sent: GapFetchedMessage = {
    kind: 'c2c',
    conv: 'u_peer',
    msgId: '64',
    msgSeq: '18064',
    senderUid: 'u_self',
    senderUin: '10001',
    sendTime: '1700000000',
    sourceFormat: 'protocol',
    ntSeqVerified: true,
    localSent: true,
    elements: [{ type: 'text', data: { textContent: '原文' } }],
  };
  const readSent = vi.fn((ranges: UnreadSequenceRange[]) =>
    cache.unreadSentSequences('u_self', ranges),
  );
  const direct = { chatType: 1, uid: sent.conv, peer: '1_u_peer' };
  const f = fixture(false, readSent);
  const query = () => f.service.getUnreadInfos([direct]);
  try {
    await f.query();
    await cache.store([
      sent,
      { ...sent, msgId: '65', msgSeq: '18065' },
      { ...sent, msgId: '66', msgSeq: '18066', ntSeqVerified: false },
      { ...sent, msgId: '166', msgSeq: '18066', senderUid: 'u_other' },
    ]);
    f.update([row({ ...direct, msgSeq: 18063, latestSeq: '18065', latestSeqNonMessage: true })]);
    expect((await query())[0]).toMatchObject({ unreadCount: 0, readSeq: '18063' });
    f.update([row({ ...direct, msgSeq: 18063, latestSeq: '18066', latestSenderUid: 'u_peer' })]);
    expect((await query())[0]?.unreadCount).toBe(1);
    f.update([row({ ...direct, msgSeq: 18063, latestSeq: '18067', latestSenderUid: 'u_peer' })]);
    expect((await query())[0]?.unreadCount).toBe(2);
    readSent.mockClear();
    f.service.invalidate();
    expect((await query())[0]?.unreadCount).toBe(2);
    expect(readSent).not.toHaveBeenCalled();

    const changed = vi.fn();
    const stop = f.service.onCountsChanged(changed);
    try {
      await cache.store([{ ...sent, msgId: '66', msgSeq: '18066' }]);
      f.service.invalidateSent('c2c', sent.conv);
      await vi.waitFor(() =>
        expect(changed).toHaveBeenCalledWith([{ chatType: 1, uid: sent.conv }]),
      );
      expect((await query())[0]?.unreadCount).toBe(1);
    } finally {
      stop();
    }
    expect(f.markRead).not.toHaveBeenCalled();
  } finally {
    await f.service.dispose();
    closeAllFixtureDbs();
    rmSync(root, { recursive: true, force: true });
  }
});
it('共享初始化不继承单个页面取消，账号关闭才取消底层读取', async () => {
  const f = fixture();
  await f.query();
  const controller = new AbortController();
  controller.abort();
  expect(
    (await withDatabasePriority('interactive', () => f.query(), controller.signal))[0]?.unreadCount,
  ).toBe(10);
  expect(f.signals.every((signal) => signal && !signal.aborted)).toBe(true);
  await f.service.dispose();
  expect((await f.query())[0]?.readError).toBe(true);
});
it('数据库读取失败或单行损坏保留已有角标，不交付假零；恢复后直接采用新值', async () => {
  const f = fixture();
  await f.query();
  f.update([row({ readError: true })]);
  expect((await f.query())[0]?.unreadCount).toBe(10);
  f.all.mockRejectedValueOnce(new Error('busy'));
  f.service.invalidate();
  expect((await f.query())[0]?.unreadCount).toBe(10);
  f.update([row({ latestSeq: '102' })]);
  expect((await f.query())[0]?.unreadCount).toBe(12);
});
it('首次失败返回 readError，不把未获得的计数按零发布；后续可以恢复', async () => {
  const f = fixture();
  await f.query();
  f.all.mockRejectedValueOnce(new Error('busy'));
  const absent = { chatType: 1, uid: 'missing' };
  expect((await f.service.getUnreadInfos([absent]))[0]).toMatchObject({ readError: true });
  f.update([row({ ...absent, peer: '1_missing' })]);
  expect((await f.service.getUnreadInfos([absent]))[0]?.unreadCount).toBe(10);
});
it('订阅者共享 1.5 秒补查，纯阅读变化通知；最后一个退出后停止', async () => {
  vi.useFakeTimers();
  const f = fixture();
  await f.query();
  const a = vi.fn(),
    b = vi.fn(),
    stopA = f.service.onCountsChanged(a),
    stopB = f.service.onCountsChanged(b);
  await vi.advanceTimersByTimeAsync(50);
  f.all.mockClear();
  f.update([row({ msgSeq: 95 })]);
  await vi.advanceTimersByTimeAsync(50);
  expect(a).toHaveBeenCalledWith([expect.objectContaining(target)]);
  expect(b).toHaveBeenCalledWith([expect.objectContaining(target)]);
  expect((await f.query())[0]?.unreadCount).toBe(5);
  f.all.mockClear();
  stopA();
  await vi.advanceTimersByTimeAsync(1500);
  expect(f.all).toHaveBeenCalledOnce();
  f.all.mockClear();
  stopB();
  await vi.advanceTimersByTimeAsync(5000);
  expect(f.all).not.toHaveBeenCalled();
});
it('密集文件通知只合并小表读取，未变会话不发布，变化会话单独通知', async () => {
  vi.useFakeTimers();
  const f = fixture();
  await f.query();
  const changed = vi.fn();
  f.service.onCountsChanged(changed);
  await vi.advanceTimersByTimeAsync(50);
  changed.mockClear();
  f.all.mockClear();
  for (let i = 0; i < 100; i++) f.service.invalidate();
  await vi.advanceTimersByTimeAsync(50);
  expect(f.all).toHaveBeenCalledOnce();
  expect(changed).not.toHaveBeenCalled();
  f.update([row({ decreasedSeqs: ['99'] })]);
  await vi.advanceTimersByTimeAsync(50);
  expect(changed).toHaveBeenCalledOnce();
  expect((await f.query())[0]?.unreadCount).toBe(9);
});
it('群接收方式独立变化时按会话发布快照，即使未读数和水位未变', async () => {
  vi.useFakeTimers();
  const f = fixture();
  expect((await f.query())[0]?.unreadCount).toBe(10);
  const changed = vi.fn();
  const stop = f.service.onCountsChanged(changed);
  try {
    for (const groupNotifyLevel of [1, 4, 2, 1]) {
      changed.mockClear();
      f.update([row({ groupNotifyLevel })]);
      await vi.advanceTimersByTimeAsync(50);
      expect(changed).toHaveBeenCalledOnce();
      expect(changed).toHaveBeenCalledWith([target]);
      expect((await f.query())[0]).toMatchObject({ groupNotifyLevel, unreadCount: 10 });
    }
  } finally {
    stop();
  }
});
it('文件监听接管快捷刷新，定时任务低频对账，解除监听后恢复原周期', async () => {
  vi.useFakeTimers();
  const f = fixture();
  await f.query();
  const detach = f.service.attachMessageFileWatch();
  const changed = vi.fn();
  f.service.onCountsChanged(changed);
  await vi.advanceTimersByTimeAsync(50);
  f.all.mockClear();
  await vi.advanceTimersByTimeAsync(5950);
  expect(f.all).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1500);
  expect(f.all).toHaveBeenCalledOnce();
  f.all.mockClear();
  f.update([row({ msgSeq: 95 })]);
  await vi.advanceTimersByTimeAsync(50);
  expect(f.all).toHaveBeenCalledOnce();
  expect(changed).toHaveBeenCalledWith([expect.objectContaining(target)]);
  expect((await f.query())[0]?.unreadCount).toBe(5);
  detach();
  await vi.advanceTimersByTimeAsync(50);
  f.all.mockClear();
  await vi.advanceTimersByTimeAsync(1500);
  expect(f.all).toHaveBeenCalledOnce();
});
it('读取期间到达的文件变动在完成后补一次，不等定时对账', async () => {
  vi.useFakeTimers();
  const f = fixture();
  await f.query();
  f.service.attachMessageFileWatch();
  f.service.onCountsChanged(() => {});
  await vi.advanceTimersByTimeAsync(50);
  let release: ((rows: UnreadInfoSnapshot[]) => void) | undefined;
  f.all.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  f.all.mockClear();
  f.service.invalidate();
  await vi.advanceTimersByTimeAsync(50);
  expect(f.all).toHaveBeenCalledOnce();
  f.update([row({ msgSeq: 95 })]);
  await vi.advanceTimersByTimeAsync(100);
  expect(f.all).toHaveBeenCalledOnce();
  release?.([row()]);
  await vi.advanceTimersByTimeAsync(50);
  expect(f.all).toHaveBeenCalledTimes(2);
  expect((await f.query())[0]?.unreadCount).toBe(5);
});
const fileChange = () => ({
  dbPath: '/synthetic/small-unread.db',
  at: Date.now(),
  prevTotal: 1,
  total: 2,
  delta: 1,
  files: [],
});
it('observeNewMessages 携带具体会话时直接增量读取目标，绕过 750ms 整快照节流且不覆盖更新的已读写入', async () => {
  vi.useFakeTimers({
    toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
  });
  const f = fixture();
  await f.query();
  const changed = vi.fn();
  const stop = f.service.onCountsChanged(changed);
  try {
    f.service.attachMessageFileWatch();
    await vi.advanceTimersByTimeAsync(800);
    f.all.mockClear();
    f.targeted.mockClear();
    changed.mockClear();

    // 模拟一次不透明文件变化刚进入 750ms 冷却窗口
    const file = fileChange();
    f.service.invalidateMessageFile(file);
    await vi.advanceTimersByTimeAsync(50);
    expect(f.all).toHaveBeenCalledTimes(1);
    f.all.mockClear();
    f.targeted.mockClear();
    changed.mockClear();

    // 冷却窗口内收到具体群会话新消息：50ms 内即通过定向 getUnreadInfos 更新，无需等待 750ms 或整表重查
    f.update([row({ latestSeq: '101' })], false);
    await f.service.observeNewMessages({
      file: fileChange(),
      c2c: [],
      group: [{ targetGroupCode: '70001' } as never],
    });
    await vi.advanceTimersByTimeAsync(60);
    expect(f.all).not.toHaveBeenCalled();
    expect(f.targeted).toHaveBeenCalledOnce();
    expect(f.targeted).toHaveBeenCalledWith([{ chatType: 2, uid: '70001' }]);
    expect(changed).toHaveBeenCalledWith([target]);
    expect(f.service.getCachedUnreadInfos([target])[0]?.unreadCount).toBe(11);
  } finally {
    stop();
  }

  // 最后一个监听退出（空闲）后，observeNewMessages 不主动发起定向数据库读取，保留 dirty 待下次查询补读
  f.all.mockClear();
  f.targeted.mockClear();
  f.update([row({ latestSeq: '102' })], false);
  await f.service.observeNewMessages({
    file: fileChange(),
    c2c: [],
    group: [{ targetGroupCode: '70001' } as never],
  });
  await vi.advanceTimersByTimeAsync(200);
  expect(f.targeted).not.toHaveBeenCalled();
  expect(f.all).not.toHaveBeenCalled();
  expect((await f.query())[0]?.unreadCount).toBe(12);
});

it('一次库文件变化及迟到消息通知共用已经完成的快照', async () => {
  vi.useFakeTimers({
    toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
  });
  const f = fixture();
  await f.query();
  f.service.attachMessageFileWatch();
  f.service.onCountsChanged(() => {});
  await vi.advanceTimersByTimeAsync(800);
  f.all.mockClear();
  const file = fileChange();
  f.service.invalidateMessageFile(file);
  await vi.advanceTimersByTimeAsync(800);
  expect(f.all).toHaveBeenCalledOnce();
  await f.service.observeNewMessages({ file, c2c: [], group: [] });
  await vi.advanceTimersByTimeAsync(800);
  expect(f.all).toHaveBeenCalledOnce();
});
it('连续 WAL 变化合并全量读取，本地写入仍优先校准', async () => {
  vi.useFakeTimers({
    toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
  });
  const f = fixture();
  await f.query();
  f.service.attachMessageFileWatch();
  f.service.onCountsChanged(() => {});
  await vi.advanceTimersByTimeAsync(800);
  f.all.mockClear();
  f.service.invalidateMessageFile(fileChange());
  await vi.advanceTimersByTimeAsync(50);
  expect(f.all).toHaveBeenCalledOnce();
  for (let i = 0; i < 6; i++) {
    f.service.invalidateMessageFile(fileChange());
    await vi.advanceTimersByTimeAsync(100);
  }
  expect(f.all).toHaveBeenCalledOnce();
  f.update([row({ msgSeq: 95 })], false);
  await vi.advanceTimersByTimeAsync(150);
  expect(f.all).toHaveBeenCalledTimes(2);
  expect((await f.query())[0]?.unreadCount).toBe(5);
  f.service.invalidateMessageFile(fileChange());
  f.update([row({ msgSeq: 98 })]);
  await vi.advanceTimersByTimeAsync(50);
  expect(f.all).toHaveBeenCalledTimes(3);
  expect((await f.query())[0]?.unreadCount).toBe(2);
});
it('只读账号阅读和撤销不写 QQ，后来的新消息仍显示', async () => {
  const f = fixture(true);
  await f.query();
  const change = await f.service.setReadState([target], false);
  expect(change.rows[0]?.unreadCount).toBe(0);
  f.update([row({ latestSeq: '102' })]);
  expect((await f.query())[0]?.unreadCount).toBe(2);
  expect((await f.service.undoReadState(change.undoToken)).rows[0]?.unreadCount).toBe(12);
  expect(f.setReadState).not.toHaveBeenCalled();
});
it('手动已读、未读和撤销均只操作字段，不降低阅读水位制造历史未读', async () => {
  const f = fixture();
  const read = await f.service.setReadState([target, target], false);
  expect(read.rows[0]?.unreadCount).toBe(0);
  expect(f.setReadState).toHaveBeenCalledTimes(1);
  expect((await f.service.undoReadState(read.undoToken)).rows[0]?.unreadCount).toBe(10);
  const unread = await f.service.setReadState([target], true);
  expect(f.setReadState).toHaveBeenLastCalledWith(2, '70001', '90', '100', true);
  expect(unread.rows[0]?.unreadCount).toBe(10);
});
it('可写批量标记只显示实际保存的结果，撤销不包含失败会话', async () => {
  vi.useFakeTimers();
  const f = fixture();
  await f.query();
  f.setReadState.mockRejectedValueOnce(new Error('busy'));
  const other = row({ uid: '70002', peer: '2_70002' });
  f.update([other, row()]);
  const result = await f.service.setReadState([other, target], false);
  expect(result.failed).toBe(1);
  expect(result.rows.map((row) => row.unreadCount)).toEqual([10, 0]);
  await vi.advanceTimersByTimeAsync(5000);
  expect(f.setReadState).toHaveBeenCalledTimes(2);
  expect((await f.service.undoReadState(result.undoToken)).restored).toBe(1);
  expect(f.undoReadState).toHaveBeenCalledWith(expect.objectContaining(target));
});
it('自动阅读写库失败不清角标，按原位置重试成功后才更新', async () => {
  vi.useFakeTimers();
  const f = fixture();
  await f.query();
  f.markRead.mockRejectedValueOnce(new Error('busy'));
  expect(await f.service.markRead(2, '70001', '100')).toBe(false);
  f.update([row({ latestSeq: '102' })]);
  expect((await f.query())[0]?.unreadCount).toBe(12);
  await vi.advanceTimersByTimeAsync(1000);
  expect(f.setReadState).toHaveBeenLastCalledWith(2, '70001', '100', '100', false);
  expect((await f.query())[0]?.unreadCount).toBe(2);
});
it('QQ 已先清除文件提醒时，自动标已读即使无需写入也立即回读旧缓存', async () => {
  vi.useFakeTimers();
  const f = fixture();
  await f.query();
  f.update([
    row({
      highlights: [
        {
          kind: 'newFile',
          rawKind: 2004,
          msgSeq: 99,
          senderUid: 'u_peer',
          sendTime: 1,
          text: '',
        },
      ],
    }),
  ]);
  expect((await f.query())[0]?.highlights?.[0]?.kind).toBe('newFile');
  f.all.mockClear();
  const unsubscribe = f.service.onCountsChanged(() => {});
  try {
    f.update([row({ msgSeq: 100 })]);
    f.markRead.mockResolvedValueOnce(false);
    expect(await f.service.markRead(2, target.uid, '100')).toBe(false);
    expect((await f.query())[0]).toMatchObject({ readSeq: '100', unreadCount: 0 });
    expect((await f.query())[0]?.highlights).toBeUndefined();
    expect(f.all).not.toHaveBeenCalled();
  } finally {
    unsubscribe();
  }
});
it('1300 会话一次加载，查询接口不逐会话统计', async () => {
  const f = fixture();
  await f.query();
  const rows = Array.from({ length: 1300 }, (_, i) => row({ uid: String(i), peer: `2_${i}` }));
  f.update(rows);
  f.all.mockClear();
  const result = await f.service.getUnreadInfos(rows);
  expect(result).toHaveLength(1300);
  expect(result.every((r) => r.unreadCount === 10)).toBe(true);
  expect(f.all).toHaveBeenCalledOnce();
});

it('小表确认缺行后缓存空快照，目录缺行不导致每次读取都重查', async () => {
  const f = fixture();
  await f.query();
  const absent = { chatType: 2, uid: 'not-in-either-table' };
  expect((await f.service.getUnreadInfos([absent]))[0]).toMatchObject({ unreadCount: 0 });
  f.all.mockClear();
  for (let i = 0; i < 50; i++) await f.service.getUnreadInfos([absent, target], i % 2 === 0);
  expect(f.all).not.toHaveBeenCalled();
});

it('同会话旧写入执行中收到新操作时串行写入，不让迟到已读覆盖新未读', async () => {
  const f = fixture();
  await f.query();
  const original = f.setReadState.getMockImplementation()!;
  let release!: () => void;
  f.setReadState.mockImplementationOnce(async (...args) => {
    await new Promise<void>((done) => {
      release = done;
    });
    return original(...args);
  });
  const old = f.service.setReadState([target], false);
  await vi.waitFor(() => expect(release).toBeTypeOf('function'));
  const next = f.service.setReadState([target], true);
  await new Promise<void>((done) => setTimeout(done, 10));
  expect(f.setReadState).toHaveBeenCalledOnce();
  release();
  await Promise.all([old, next]);
  expect(f.setReadState).toHaveBeenLastCalledWith(2, '70001', '90', '100', true);
  expect((await f.query())[0]?.unreadCount).toBe(1);
});

it('撤销写库暂时失败自动重试原撤销，不用普通已读写入冒充降低水位', async () => {
  vi.useFakeTimers();
  const f = fixture();
  const change = await f.service.setReadState([target], false);
  f.undoReadState.mockRejectedValueOnce(new Error('busy'));
  expect(await f.service.undoReadState(change.undoToken)).toMatchObject({
    restored: 0,
    pending: 1,
  });
  await vi.advanceTimersByTimeAsync(1000);
  expect(f.undoReadState).toHaveBeenCalledTimes(2);
  expect((await f.query())[0]?.unreadCount).toBe(10);
});

it('getAllUnreadInfos 首次失败抛出，成功后复用内存快照且包含实时未读', async () => {
  const all = vi
    .fn<() => Promise<UnreadInfoSnapshot[]>>()
    .mockRejectedValueOnce(new Error('busy'))
    .mockResolvedValue([row()]);
  const session = {
    context: { uin: '10001' },
    selfUid: 'u_self',
    msgDbPath: '/synthetic/small-unread.db',
    unreadInfo: {
      getAllUnreadInfos: all,
      getUnreadInfos: vi.fn(async () => [row()]),
      setReadState: vi.fn(),
      undoReadState: vi.fn(),
      markRead: vi.fn(),
    },
  } as unknown as AccountSession;
  const service = new UnreadInfoService(session);
  services.push(service);
  await expect(service.getAllUnreadInfos(true)).rejects.toThrow('busy');
  const first = await service.getAllUnreadInfos(true);
  expect(first).toHaveLength(1);
  expect(first[0]?.unreadCount).toBe(10);
  all.mockClear();
  service.onCountsChanged(() => {});
  service.observeLiveUnread(target, ['101']);
  const live = await service.getAllUnreadInfos(true);
  expect(all).not.toHaveBeenCalled();
  expect(live[0]?.unreadCount).toBe(11);
});

it('observeLiveUnread 支持缺行新会话即时叠加，并在首轮快照未完时暂存不发假基数', async () => {
  const f = fixture();
  const cold = { chatType: 2, uid: '79999' };
  const changed = vi.fn();
  const stop = f.service.onCountsChanged(changed);
  try {
    // 尚无小表基线：只暂存并触发快照，不提前推送无基线目标。
    f.service.observeLiveUnread(cold, ['501']);
    expect(changed).not.toHaveBeenCalled();
    await f.query();
    // 确认缺行（latestSeq: null）的新会话：推送后立即按 1 条未读计算。
    const fresh = { chatType: 2, uid: '78888' };
    f.update([row(), { ...fresh, peer: '2_78888', latestSeq: null }]);
    await f.service.getUnreadInfos([fresh]);
    changed.mockClear();
    f.service.observeLiveUnread(fresh, ['50001']);
    expect(changed).toHaveBeenCalledWith([fresh]);
    expect(f.service.getCachedUnreadInfos([fresh], true)[0]?.unreadCount).toBe(1);
    // 已有基线的 cold 收到落库后与暂存不重复计数。
    f.update([row(), { ...cold, peer: '2_79999', msgSeq: 500, latestSeq: '500' }]);
    await f.service.getUnreadInfos([cold]);
    expect(f.service.getCachedUnreadInfos([cold], true)[0]?.unreadCount).toBe(1);
    // 非法序号忽略。
    changed.mockClear();
    f.service.observeLiveUnread(fresh, ['0', 'bad']);
    expect(changed).not.toHaveBeenCalled();
    // 有 readSeq 但 latestSeq 为空时，不把已读序号塞进待叠加集合。
    const readOnly = { chatType: 2, uid: '77777' };
    f.update([row(), { ...readOnly, peer: '2_77777', msgSeq: 50000, latestSeq: null }]);
    await f.service.getUnreadInfos([readOnly]);
    changed.mockClear();
    f.service.observeLiveUnread(readOnly, ['50000', '49999']);
    expect(changed).not.toHaveBeenCalled();
  } finally {
    stop();
  }
});

it('异步跨库补查串行合并，且不因无关会话写入丢弃修正', async () => {
  vi.useFakeTimers({
    toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
  });
  const other = row({ uid: '70002', peer: '2_70002' });
  const resolvers: Array<(value: Map<string, string[]>) => void> = [];
  const readSent = vi.fn(
    () =>
      new Promise<Map<string, string[]>>((resolve) => {
        resolvers.push(resolve);
      }),
  );
  const f = fixture(false, readSent);
  const initialPromise = f.query();
  await vi.waitFor(() => expect(resolvers).toHaveLength(1));
  resolvers.shift()!(new Map());
  await initialPromise;

  const changed = vi.fn();
  const stop = f.service.onCountsChanged(changed);
  try {
    f.service.attachMessageFileWatch();
    f.update([row(), other], false);
    await vi.advanceTimersByTimeAsync(50);
    await vi.waitFor(() => expect(resolvers).toHaveLength(1));
    resolvers.shift()!(new Map());
    await vi.advanceTimersByTimeAsync(800);
    changed.mockClear();
    readSent.mockClear();
    resolvers.length = 0;

    // 第一次后台更新启动跨库补查，尚未返回。
    f.update([row({ latestSeq: '101' }), other], false);
    f.service.invalidateMessageFile(fileChange());
    await vi.advanceTimersByTimeAsync(800);
    expect(readSent).toHaveBeenCalledOnce();
    expect(f.service.getCachedUnreadInfos([target])[0]?.unreadCount).toBe(11);

    // 补查期间标记无关会话 other 已读，抬高全局 manualRevision；不影响 target 的在途补查。
    await f.service.setReadState([other], false);
    await vi.advanceTimersByTimeAsync(50);
    expect(readSent).toHaveBeenCalledOnce();
    resolvers.shift()!(new Map([[row().peer, ['101']]]));
    await vi.waitFor(() =>
      expect(f.service.getCachedUnreadInfos([target])[0]?.unreadCount).toBe(10),
    );

    // 下一轮后台补查在途时连续到达 102 与 103，单飞行合并只补跑最新状态 103。
    readSent.mockClear();
    resolvers.length = 0;
    f.update([row({ latestSeq: '102' }), { ...other, msgSeq: 100 }], false);
    f.service.invalidateMessageFile(fileChange());
    await vi.advanceTimersByTimeAsync(800);
    expect(readSent).toHaveBeenCalledOnce();
    f.update([row({ latestSeq: '103' }), { ...other, msgSeq: 100 }], false);
    f.service.invalidateMessageFile(fileChange());
    await vi.advanceTimersByTimeAsync(800);
    f.update([row({ latestSeq: '104' }), { ...other, msgSeq: 100 }], false);
    f.service.invalidateMessageFile(fileChange());
    await vi.advanceTimersByTimeAsync(800);
    expect(readSent).toHaveBeenCalledOnce();

    resolvers.shift()!(new Map([[row().peer, ['101']]]));
    await vi.waitFor(() => expect(readSent).toHaveBeenCalledTimes(2));
    expect(readSent.mock.calls[1]?.[0]).toEqual([
      expect.objectContaining({ peer: row().peer, through: 104n }),
    ]);
    resolvers.shift()!(new Map([[row().peer, ['101', '104']]]));
    await vi.waitFor(() =>
      expect(f.service.getCachedUnreadInfos([target])[0]?.unreadCount).toBe(12),
    );
  } finally {
    stop();
  }
});

it('已建立快照的会话刷新先发布小表未读，跨库减项异步修正且无变化不重复发布', async () => {
  vi.useFakeTimers({
    toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
  });
  let releaseSent!: (value: Map<string, string[]>) => void;
  const readSent = vi.fn(
    () =>
      new Promise<Map<string, string[]>>((resolve) => {
        releaseSent = resolve;
      }),
  );
  const f = fixture(false, readSent);
  const initialPromise = f.query();
  await vi.waitFor(() => expect(releaseSent).toBeTypeOf('function'));
  releaseSent(new Map());
  await initialPromise;

  const changed = vi.fn();
  const stop = f.service.onCountsChanged(changed);
  try {
    f.service.attachMessageFileWatch();
    await vi.advanceTimersByTimeAsync(800);
    changed.mockClear();
    readSent.mockClear();
    let releaseFollowUp!: (value: Map<string, string[]>) => void;
    readSent.mockImplementationOnce(
      () =>
        new Promise<Map<string, string[]>>((resolve) => {
          releaseFollowUp = resolve;
        }),
    );
    f.update([row({ latestSeq: '101' })], false);
    f.service.invalidateMessageFile(fileChange());
    await vi.advanceTimersByTimeAsync(800);
    // 跨库查询尚未返回，小表未读已经发布。
    expect(changed).toHaveBeenCalledOnce();
    expect(changed).toHaveBeenCalledWith([target]);
    expect(f.service.getCachedUnreadInfos([target])[0]?.unreadCount).toBe(11);
    expect(readSent).toHaveBeenCalledOnce();
    // 异步补查发现 101 是自发消息，再发布一次修正。
    changed.mockClear();
    releaseFollowUp(new Map([[row().peer, ['101']]]));
    await vi.waitFor(() => expect(changed).toHaveBeenCalledOnce());
    expect(f.service.getCachedUnreadInfos([target])[0]?.unreadCount).toBe(10);

    // 下一轮新消息无新增自发/撤回减项，异步补查结束后不重复发布。
    changed.mockClear();
    readSent.mockImplementationOnce(async () => new Map([[row().peer, ['101']]]));
    f.update([row({ latestSeq: '102' })], false);
    f.service.invalidateMessageFile(fileChange());
    await vi.advanceTimersByTimeAsync(800);
    expect(changed).toHaveBeenCalledOnce();
    expect(f.service.getCachedUnreadInfos([target])[0]?.unreadCount).toBe(11);
    await Promise.resolve();
    await Promise.resolve();
    expect(changed).toHaveBeenCalledOnce();
  } finally {
    stop();
  }
});

it('代理未读在 readThrough 越过小表末条时立即清零，保留后续新推送并支持缺行新会话', async () => {
  const { service, update, markRead } = fixture();
  await service.getUnreadInfos([target]);
  service.observeLiveUnread(target, ['101']);
  update([
    row({
      highlights: [
        { kind: 'atMe', rawKind: 1000, msgSeq: 99, senderUid: 'u_peer', sendTime: 1, text: '' },
      ],
    }),
  ]);
  await service.getUnreadInfos([target]);
  expect((await service.getUnreadInfos([target], false, true))[0]?.unreadCount).toBe(11);
  expect((await service.markReadAndReport(2, target.uid, '101')).changed).toBe(true);
  expect(markRead).not.toHaveBeenCalled();
  // 未等 QQ 落库 101，返回快照已直接归零并清掉 <= 101 的提醒。
  const afterRead = (await service.getUnreadInfos([target], false, true))[0];
  expect(afterRead?.unreadCount).toBe(0);
  expect(afterRead?.highlights).toBeUndefined();
  // 期间再收到 102，仅计 1 条未读。
  service.observeLiveUnread(target, ['102']);
  expect((await service.getUnreadInfos([target], false, true))[0]?.unreadCount).toBe(1);

  // 缺行新会话在小表 latestSeq 为 null 时也能先记录 readThrough 并归零；有跳号缺口时不得越过未读。
  const gapped = { chatType: 2, uid: '78890' };
  update([row(), { ...gapped, peer: '2_78890', latestSeq: null }]);
  await service.getUnreadInfos([gapped]);
  service.observeLiveUnread(gapped, ['501', '503']);
  expect((await service.getUnreadInfos([gapped], false, true))[0]?.unreadCount).toBe(2);
  expect((await service.markReadAndReport(2, gapped.uid, '503')).changed).toBe(false);
  expect((await service.getUnreadInfos([gapped], false, true))[0]?.unreadCount).toBe(2);

  const fresh = { chatType: 2, uid: '78889' };
  update([row(), { ...fresh, peer: '2_78889', latestSeq: null }]);
  await service.getUnreadInfos([fresh]);
  service.observeLiveUnread(fresh, ['501']);
  expect((await service.getUnreadInfos([fresh], false, true))[0]?.unreadCount).toBe(1);
  expect((await service.markReadAndReport(2, fresh.uid, '501')).changed).toBe(true);
  expect((await service.getUnreadInfos([fresh], false, true))[0]?.unreadCount).toBe(0);
  update([row(), { ...fresh, peer: '2_78889', msgSeq: 500, latestSeq: '501' }]);
  await service.getUnreadInfos([fresh]);
  await vi.waitFor(() => expect(markRead).toHaveBeenCalledWith(2, fresh.uid, '501'));
});

it('QQ 离线期间自动已读暂存上报，恢复在线补报且手动标未读后取消补报', async () => {
  let pid: number | null = null;
  const sendPacket = vi.fn(async () => new Uint8Array(0));
  const onAcknowledged = vi.fn();
  const rows = [
    row({ uid: '70001', peer: '2_70001', msgSeq: 90, latestSeq: '100' }),
    row({ uid: '70002', peer: '2_70002', msgSeq: 90, latestSeq: '100' }),
  ];
  const session = {
    context: { uin: '10001' },
    selfUid: 'u_self',
    msgDbPath: '/synthetic/deferred-report.db',
    unreadInfo: {
      getAllUnreadInfos: vi.fn(async () => rows.map((item) => ({ ...item }))),
      getUnreadInfos: vi.fn(async (targets: { chatType: number; uid: string }[]) =>
        rows
          .filter((item) => targets.some((t) => t.chatType === item.chatType && t.uid === item.uid))
          .map((item) => ({ ...item })),
      ),
      setReadState: vi.fn(
        async (
          chatType: number,
          uid: string,
          readSeq: string,
          _through: string,
          unread: boolean,
        ) => {
          const index = rows.findIndex((item) => item.chatType === chatType && item.uid === uid);
          if (index >= 0)
            rows[index] = {
              ...rows[index]!,
              msgSeq: unread ? rows[index]!.msgSeq : Number(readSeq),
              markUnread: unread,
            };
          return {
            chatType,
            uid,
            existed: true,
            before: new Uint8Array([1]),
            after: new Uint8Array([2]),
            afterReadSeq: readSeq,
          };
        },
      ),
      undoReadState: vi.fn(async () => true),
      markRead: vi.fn(async (chatType: number, uid: string, sequence: string) => {
        const index = rows.findIndex((item) => item.chatType === chatType && item.uid === uid);
        if (index >= 0)
          rows[index] = { ...rows[index]!, msgSeq: Number(sequence), markUnread: false };
        return true;
      }),
    },
  } as unknown as AccountSession;
  const service = new UnreadInfoService(session, {
    nt: { sendPacket, hasSsoSession: vi.fn(async () => pid !== null) },
    resolvePid: () => pid,
    onAcknowledged,
  });
  services.push(service);
  await service.getUnreadInfos([target]);
  expect((await service.markReadAndReport(2, '70001', '100')).report.state).toBe('unavailable');
  expect((await service.markReadAndReport(2, '70002', '100')).report.state).toBe('unavailable');
  // 手动标为未读后，恢复在线不应再补报 70002。
  await service.setReadState([{ chatType: 2, uid: '70002' }], true);
  pid = 1234;
  service.flushDeferredReports();
  await vi.waitFor(() => expect(onAcknowledged).toHaveBeenCalledTimes(1));
  expect(onAcknowledged).toHaveBeenCalledWith({ kind: 'group', groupUin: 70001, sequence: 100 });

  // 单条读取异常不丢弃后续条目，且等待期间 cancelReports 后不得把剩余条目重新入队。
  pid = null;
  rows.push(row({ uid: '70003', peer: '2_70003', msgSeq: 90, latestSeq: '100' }));
  await service.markReadAndReport(2, '70002', '100');
  await service.markReadAndReport(2, '70003', '100');
  const getUnreadInfos = service.getUnreadInfos.bind(service);
  const spy = vi
    .spyOn(service, 'getUnreadInfos')
    .mockRejectedValueOnce(new Error('transient-busy'))
    .mockImplementation((...args) => getUnreadInfos(...args));
  pid = 1234;
  service.flushDeferredReports();
  await vi.waitFor(() => expect(onAcknowledged).toHaveBeenCalledTimes(2));
  expect(onAcknowledged).toHaveBeenLastCalledWith({
    kind: 'group',
    groupUin: 70003,
    sequence: 100,
  });

  pid = null;
  rows.push(row({ uid: '70004', peer: '2_70004', msgSeq: 90, latestSeq: '100' }));
  await service.markReadAndReport(2, '70002', '100');
  await service.markReadAndReport(2, '70004', '100');
  let releasePending!: () => void;
  spy.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        releasePending = () => resolve([]);
      }),
  );
  pid = 1234;
  service.flushDeferredReports();
  await vi.waitFor(() => expect(releasePending).toBeTypeOf('function'));
  service.cancelReports();
  releasePending();
  await Promise.resolve();
  await Promise.resolve();
  onAcknowledged.mockClear();
  service.flushDeferredReports();
  await Promise.resolve();
  expect(onAcknowledged).not.toHaveBeenCalled();
});

it('flushDeferredReports 对多条离线积压已读按间隔限速，取消后立刻停止且不留悬空定时器', async () => {
  vi.useFakeTimers();
  try {
    let pid: number | null = null;
    const rows = [
      row({ uid: '71001', peer: '2_71001', msgSeq: 90, latestSeq: '100' }),
      row({ uid: '71002', peer: '2_71002', msgSeq: 90, latestSeq: '100' }),
      row({ uid: '71003', peer: '2_71003', msgSeq: 90, latestSeq: '100' }),
    ];
    const sendPacket = vi.fn(async () => ({ retCode: 0, extra: '', payload: Buffer.alloc(0) }));
    const onAcknowledged = vi.fn();
    const session = {
      selfUid: 'u_self',
      context: { uin: '10001' },
      unreadInfo: {
        getAllUnreadInfos: vi.fn(async () => rows.map((item) => ({ ...item }))),
        getUnreadInfos: vi.fn(async (targets: Array<{ chatType: number; uid: string }>) =>
          rows
            .filter((item) =>
              targets.some((t) => t.chatType === item.chatType && t.uid === item.uid),
            )
            .map((item) => ({ ...item })),
        ),
        markRead: vi.fn(async (chatType: number, uid: string, sequence: string) => {
          const index = rows.findIndex((item) => item.chatType === chatType && item.uid === uid);
          if (index >= 0)
            rows[index] = { ...rows[index]!, msgSeq: Number(sequence), markUnread: false };
          return true;
        }),
      },
    } as unknown as AccountSession;
    const service = new UnreadInfoService(session, {
      nt: { sendPacket, hasSsoSession: vi.fn(async () => pid !== null) },
      resolvePid: () => pid,
      onAcknowledged,
      deferredReportPacingMs: 250,
    });
    services.push(service);
    await service.getUnreadInfos(rows.map((item) => ({ chatType: 2, uid: item.uid })));
    await service.markReadAndReport(2, '71001', '100');
    await service.markReadAndReport(2, '71002', '100');
    await service.markReadAndReport(2, '71003', '100');

    pid = 1234;
    service.flushDeferredReports();
    await vi.advanceTimersByTimeAsync(0);
    // 第 1 条立即发出，第 2 条须等待 250ms 限速间隔，不会瞬间齐射。
    expect(onAcknowledged).toHaveBeenCalledTimes(1);
    expect(onAcknowledged).toHaveBeenLastCalledWith({
      kind: 'group',
      groupUin: 71001,
      sequence: 100,
    });

    await vi.advanceTimersByTimeAsync(249);
    expect(onAcknowledged).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(onAcknowledged).toHaveBeenCalledTimes(2);
    expect(onAcknowledged).toHaveBeenLastCalledWith({
      kind: 'group',
      groupUin: 71002,
      sequence: 100,
    });

    // 等待第 3 条期间 cancelReports(false) 保留未发条目，且紧接着 flushDeferredReports 可立即续发。
    service.cancelReports(false);
    expect(vi.getTimerCount()).toBe(0);
    service.flushDeferredReports();
    await vi.advanceTimersByTimeAsync(0);
    expect(onAcknowledged).toHaveBeenCalledTimes(3);
    expect(onAcknowledged).toHaveBeenLastCalledWith({
      kind: 'group',
      groupUin: 71003,
      sequence: 100,
    });

    // 再排队 2 条，等待限速期间 cancelReports(true) 彻底清空且不留悬空定时器。
    pid = null;
    rows.push(
      row({ uid: '71004', peer: '2_71004', msgSeq: 90, latestSeq: '100' }),
      row({ uid: '71005', peer: '2_71005', msgSeq: 90, latestSeq: '100' }),
    );
    await service.markReadAndReport(2, '71004', '100');
    await service.markReadAndReport(2, '71005', '100');
    pid = 1234;
    service.flushDeferredReports();
    await vi.advanceTimersByTimeAsync(0);
    expect(onAcknowledged).toHaveBeenCalledTimes(4);
    service.cancelReports(true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(onAcknowledged).toHaveBeenCalledTimes(4);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
