// @vitest-environment node
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  INPUT_STATUS_ACTIVE_GAP_MS,
  INPUT_STATUS_NOTIFY_COOLDOWN_MS,
  InputStatusStore,
} from '../src/main/input_status';
import { INPUT_STATUS_MS, type QqLiveBusinessEvent } from '../src/shared/qq_live_business';

const requireHere = createRequire(import.meta.url);
let root = '';
let dbPath = '';
let store: InputStatusStore;
const uid = 'u_example';

function observe(at: number, speaking = false, expiresAt = at + INPUT_STATUS_MS, peer = uid) {
  const event: QqLiveBusinessEvent = { kind: 'input-status', uid: peer, speaking, expiresAt };
  store.observe(event, at);
  return event;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'weq-input-'));
  dbPath = join(root, 'history.sqlite');
  store = new InputStatusStore(dbPath);
});

afterEach(() => {
  store.dispose();
  rmSync(root, { recursive: true, force: true });
});

it('从未收到事件时不建库，查询与清除保持零开销', () => {
  expect(store.listInRange(uid, 0, 100_000)).toEqual([]);
  expect(store.unseenBadges()).toEqual([]);
  store.markSeen(uid, 10_000);
  store.observeIncomingMessage(uid, 20_000);
  expect(existsSync(dbPath)).toBe(false);
});

it('短暂停顿与连续输入不会在超时后反复触发通知，冷却期满且停顿结束才再次通知', () => {
  expect(observe(1_000).notify).toBe(true);
  expect(observe(9_000).notify).toBeFalsy();
  expect(observe(19_000).notify).toBeFalsy();
  expect(observe(40_000).notify).toBeFalsy();
  expect(observe(60_000).notify).toBeFalsy();
  expect(observe(80_000).notify).toBeFalsy();
  expect(observe(100_000).notify).toBeFalsy();
  expect(observe(200_000, true).notify).toBeFalsy();
  expect(observe(200_000, false, 200_000).notify).toBeFalsy();
  expect(observe(100_000 + INPUT_STATUS_ACTIVE_GAP_MS).notify).toBe(true);
  expect(observe(100_000 + INPUT_STATUS_ACTIVE_GAP_MS, false, 136_000, 'u_other').notify).toBe(
    true,
  );
});

it('默认记录全部私聊输入段，连续输入推进 endedAt 和 sampleCount，停顿 30s 后新开段落', () => {
  const first = observe(1_000);
  expect(first).toMatchObject({
    notify: true,
    recorded: true,
    record: { uid, at: 1_000, endedAt: 1_000, sampleCount: 1, stopped: false },
  });
  const repeated = observe(20_000);
  expect(repeated.notify).toBeFalsy();
  expect(repeated.recorded).toBeFalsy();
  expect(repeated.record).toMatchObject({
    id: first.record!.id,
    at: 1_000,
    endedAt: 20_000,
    sampleCount: 2,
    stopped: false,
  });
  // 停顿 35 秒（>= 30s 但距首次通知仅 54s < 90s）：新开一段记录，但不弹窗轰炸
  const second = observe(55_000);
  expect(second.recorded).toBe(true);
  expect(second.notify).toBeFalsy();
  expect(second.record!.id).not.toBe(first.record!.id);
  expect(observe(1_000 + INPUT_STATUS_NOTIFY_COOLDOWN_MS)).toMatchObject({
    notify: true,
    recorded: true,
  });

  store.dispose();
  expect(store.listInRange(uid, 0, 200_000)).toEqual([
    { id: first.record!.id, uid, at: 1_000, endedAt: 20_000, sampleCount: 2, stopped: false },
    { id: second.record!.id, uid, at: 55_000, endedAt: 55_000, sampleCount: 1, stopped: false },
    {
      id: expect.any(Number),
      uid,
      at: 1_000 + INPUT_STATUS_NOTIFY_COOLDOWN_MS,
      endedAt: 1_000 + INPUT_STATUS_NOTIFY_COOLDOWN_MS,
      sampleCount: 1,
      stopped: false,
    },
  ]);
  expect(store.listInRange(uid, 20_000, 60_000).map((row) => row.at)).toEqual([55_000]);
});

it('红点状态跨重启持久化，markSeen 与对方新消息均可清除', () => {
  observe(10_000);
  observe(15_000);
  observe(12_000, false, 18_000, 'u_other');
  store.dispose();
  expect(store.unseenBadges()).toEqual([
    { uid, unseenAt: 15_000 },
    { uid: 'u_other', unseenAt: 12_000 },
  ]);

  // 较旧的 markSeen 不能清掉更新的输入状态
  store.markSeen(uid, 10_000);
  expect(store.unseenBadges().find((item) => item.uid === uid)).toEqual({ uid, unseenAt: 15_000 });
  store.markSeen(uid, 15_000);
  expect(store.unseenBadges().map((item) => item.uid)).toEqual(['u_other']);

  // 对方来消息清除红点并切分输入段落
  store.observeIncomingMessage('u_other', 20_000);
  expect(store.unseenBadges()).toEqual([]);

  // 消息后的 30s 通知静默期仍生效
  expect(observe(30_000, false, 36_000, 'u_other').notify).toBeFalsy();
  expect(observe(60_000, false, 66_000, 'u_other').notify).toBe(true);

  // 同批消息先处理时，早于该消息的输入推送不会把红点重新点亮
  store.observeIncomingMessage('u_batch', 100_500);
  observe(100_600, false, 100_000 + INPUT_STATUS_MS, 'u_batch');
  expect(store.unseenBadges().find((item) => item.uid === 'u_batch')).toBeUndefined();
});

it('明确停止会推进当前段 endedAt 并标记 stopped，较旧停止推送不撤销后续输入', () => {
  const first = observe(1_000);
  observe(5_000);
  const staleStop: QqLiveBusinessEvent = {
    kind: 'input-status',
    uid,
    speaking: false,
    stopped: true,
    expiresAt: 2_000,
  };
  store.observe(staleStop, 6_000);
  expect(staleStop.record).toBeUndefined();
  expect(observe(7_000).recorded).toBeUndefined();

  const stop: QqLiveBusinessEvent = {
    kind: 'input-status',
    uid,
    speaking: false,
    stopped: true,
    expiresAt: 12_000,
  };
  store.observe(stop, 12_000);
  expect(stop).not.toHaveProperty('notify');
  expect(stop).not.toHaveProperty('recorded');
  expect(stop.record).toEqual({
    id: first.record!.id,
    uid,
    at: 1_000,
    endedAt: 12_000,
    sampleCount: 3,
    stopped: true,
  });

  const next = observe(14_000);
  expect(next.recorded).toBe(true);
  expect(next.notify).toBeFalsy();
  expect(next.record!.id).not.toBe(first.record!.id);

  // 晚到的较旧输入推送（事件时间早于已处理的停止时间）被忽略
  const delayed = observe(15_000, false, 10_000 + INPUT_STATUS_MS);
  expect(delayed.recorded).toBeUndefined();
  expect(delayed.record).toBeUndefined();
});

it('兼容升级旧版 history(id, uid, at) 表结构', () => {
  const { DatabaseSync } = requireHere('node:sqlite') as typeof import('node:sqlite');
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`CREATE TABLE history(id INTEGER PRIMARY KEY, uid TEXT NOT NULL, at INTEGER NOT NULL);
    INSERT INTO history(id, uid, at) VALUES (1, '${uid}', 5000);`);
  legacy.close();

  expect(store.listInRange(uid, 0, 10_000)).toEqual([
    { id: 1, uid, at: 5_000, endedAt: 5_000, sampleCount: 1, stopped: false },
  ]);
  expect(store.unseenBadges()).toEqual([]);
  const inserted = observe(20_000);
  expect(inserted.record).toMatchObject({
    uid,
    at: 20_000,
    endedAt: 20_000,
    sampleCount: 1,
    stopped: false,
  });
});

it('记录新段前的最新来讯时间与 random 标识，并跳过早于该来讯的延迟推送', () => {
  store.observeIncomingMessage(uid, 10_200, { sendTimeMs: 10_000, msgRandom: 'r_1' });
  store.observeIncomingMessage(uid, 10_400, { sendTimeMs: 10_000, msgRandom: 'r_2' });
  store.observeIncomingMessage(uid, 10_500, { sendTimeMs: 10_000, msgRandom: 'r_2' });

  // 延迟到达的旧输入（事件秒级时间早于 10_000）不挂载 10_000 锚点
  const delayed = observe(10_600, false, 9_000 + INPUT_STATUS_MS);
  expect(delayed.record?.afterMsgAt).toBeUndefined();
  expect(delayed.record?.afterMsgRandoms).toBeUndefined();

  // 同秒新段（事件秒级时间等于 10_000）也会挂载锚点
  const sameSecPeer = 'u_same_sec';
  store.observeIncomingMessage(sameSecPeer, 10_200, { sendTimeMs: 10_000, msgRandom: 'r_a' });
  const sameSec = observe(10_800, false, 10_000 + INPUT_STATUS_MS, sameSecPeer);
  expect(sameSec.record).toMatchObject({
    afterMsgAt: 10_000,
    afterMsgRandoms: ['r_a'],
  });

  // 停顿后开启的新段挂载锚点，并在停止与重开库后保留
  const after = observe(41_000, false, 41_000 + INPUT_STATUS_MS);
  expect(after.record).toMatchObject({
    afterMsgAt: 10_000,
    afterMsgRandoms: ['r_1', 'r_2'],
  });
  const stopped: QqLiveBusinessEvent = {
    kind: 'input-status',
    uid,
    speaking: false,
    stopped: true,
    expiresAt: 42_000,
  };
  store.observe(stopped, 43_000);
  expect(stopped.record).toMatchObject({
    stopped: true,
    afterMsgAt: 10_000,
    afterMsgRandoms: ['r_1', 'r_2'],
  });

  store.dispose();
  expect(
    store.listInRange(uid, 0, 100_000).find((row) => row.id === after.record!.id),
  ).toMatchObject({
    afterMsgAt: 10_000,
    afterMsgRandoms: ['r_1', 'r_2'],
    stopped: true,
  });
});

it('recordBadge 为 false 时仍记录历史段但不写 badge_state', () => {
  const peer = 'u_no_badge';
  const event: QqLiveBusinessEvent = {
    kind: 'input-status',
    uid: peer,
    speaking: false,
    expiresAt: 20_000 + INPUT_STATUS_MS,
  };
  store.observe(event, 20_000, false);
  expect(event.recorded).toBe(true);
  expect(store.listInRange(peer, 0, 50_000)).toHaveLength(1);
  expect(store.unseenBadges()).toEqual([]);

  const enabled: QqLiveBusinessEvent = {
    kind: 'input-status',
    uid: peer,
    speaking: false,
    expiresAt: 60_000 + INPUT_STATUS_MS,
  };
  store.observe(enabled, 60_000, true);
  expect(store.unseenBadges()).toEqual([{ uid: peer, unseenAt: 60_000 }]);
});

it('停止推送沿用本地毫秒避免服务端整秒截短，严重延迟时按服务端跨度封顶', () => {
  const peerNormal = 'u_stop_normal';
  const startNormal = observe(10_776, false, 10_000 + INPUT_STATUS_MS, peerNormal);
  const stopNormal: QqLiveBusinessEvent = {
    kind: 'input-status',
    uid: peerNormal,
    speaking: false,
    stopped: true,
    expiresAt: 11_000,
  };
  store.observe(stopNormal, 11_880);
  expect(stopNormal.record).toMatchObject({
    id: startNormal.record!.id,
    at: 10_776,
    endedAt: 11_880,
    stopped: true,
  });

  // 同秒内真实短输入（< 1s）仍保持不足 1 秒，不虚增时长
  const peerShort = 'u_stop_short';
  observe(20_150, false, 20_000 + INPUT_STATUS_MS, peerShort);
  const stopShort: QqLiveBusinessEvent = {
    kind: 'input-status',
    uid: peerShort,
    speaking: false,
    stopped: true,
    expiresAt: 20_000,
  };
  store.observe(stopShort, 20_950);
  expect(stopShort.record).toMatchObject({
    at: 20_150,
    endedAt: 20_950,
    stopped: true,
  });

  // 本地时钟快于服务端 2 秒时，不因整秒较小而被夹回 0ms
  const peerSkew = 'u_stop_skew';
  observe(32_100, false, 30_000 + INPUT_STATUS_MS, peerSkew);
  const stopSkew: QqLiveBusinessEvent = {
    kind: 'input-status',
    uid: peerSkew,
    speaking: false,
    stopped: true,
    expiresAt: 31_000,
  };
  store.observe(stopSkew, 33_500);
  expect(stopSkew.record).toMatchObject({
    at: 32_100,
    endedAt: 33_500,
    stopped: true,
  });

  // 停止推送严重延迟（超过 1.5s 容忍）时退回本地基准 + 服务端跨度，避免虚高
  const peerDelayed = 'u_stop_delayed';
  observe(40_776, false, 40_000 + INPUT_STATUS_MS, peerDelayed);
  const stopDelayed: QqLiveBusinessEvent = {
    kind: 'input-status',
    uid: peerDelayed,
    speaking: false,
    stopped: true,
    expiresAt: 41_000,
  };
  store.observe(stopDelayed, 49_000);
  expect(stopDelayed.record).toMatchObject({
    at: 40_776,
    endedAt: 41_776,
    stopped: true,
  });
});
