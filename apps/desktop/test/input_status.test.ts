import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import {
  INPUT_STATUS_ACTIVE_GAP_MS,
  INPUT_STATUS_NOTIFY_COOLDOWN_MS,
  InputStatusStore,
} from '../src/main/input_status';
import type { QqLiveBusinessEvent } from '../src/shared/qq_live_business';

const root = mkdtempSync(join(tmpdir(), 'weq-input-'));
const store = new InputStatusStore(join(root, 'history.sqlite'));
const uid = 'u_example';

function observe(at: number, speaking = false, expiresAt = at + 6000, peer = uid) {
  const event: QqLiveBusinessEvent = { kind: 'input-status', uid: peer, speaking, expiresAt };
  store.observe(event, at);
  return event;
}

afterEach(() => {
  store.dispose();
  rmSync(root, { recursive: true, force: true });
});

it('短暂停顿与连续输入不会在 6 秒后反复触发通知，冷却期满且停顿结束才再次通知', () => {
  expect(observe(1_000).notify).toBe(true);
  // 8 秒 / 18 秒 / 40 秒持续打字（每次间隔 < 30s），不重复通知
  expect(observe(9_000).notify).toBeFalsy();
  expect(observe(19_000).notify).toBeFalsy();
  expect(observe(40_000).notify).toBeFalsy();
  // 即使跨过 90s 冷却时间，仍在连续打字（每次间隔 20s < 30s）依然不重复弹窗
  expect(observe(60_000).notify).toBeFalsy();
  expect(observe(80_000).notify).toBeFalsy();
  expect(observe(100_000).notify).toBeFalsy();
  // 忽略讲话和过期事件
  expect(observe(200_000, true).notify).toBeFalsy();
  expect(observe(200_000, false, 200_000).notify).toBeFalsy();
  // 真正停顿超过 30s 且距离上次通知超过 90s 后，再次开始输入可重新通知
  expect(observe(100_000 + INPUT_STATUS_ACTIVE_GAP_MS).notify).toBe(true);
  // 另一位联系人相互独立
  expect(observe(100_000 + INPUT_STATUS_ACTIVE_GAP_MS, false, 136_000, 'u_other').notify).toBe(
    true,
  );
});

it('停顿超过 30 秒但未满 90 秒通知冷却时：不重复弹窗，但本地记录可按 30 秒段落分开记', () => {
  store.set(uid, 'record', true);
  expect(observe(1_000)).toMatchObject({ notify: true, recorded: true });
  // 20 秒内续打：不通知也不重复记录
  const repeated = observe(20_000);
  expect(repeated.notify).toBeFalsy();
  expect(repeated.recorded).toBeFalsy();
  // 停顿 35 秒（>= 30s 但距首次通知仅 54s < 90s）：新记一条本地记录，但不弹窗轰炸
  const second = observe(55_000);
  expect(second.recorded).toBe(true);
  expect(second.notify).toBeFalsy();
  // 超过 90s 冷却且停顿 >= 30s 后恢复通知
  expect(observe(1_000 + INPUT_STATUS_NOTIFY_COOLDOWN_MS)).toMatchObject({
    notify: true,
    recorded: true,
  });
  store.dispose();
  expect(store.contactSettings(uid).record).toBe(true);
  store.set(uid, 'record', false);
  expect(observe(300_000).recorded).toBeFalsy();
  expect(store.list(uid).items.map((row) => row.at)).toEqual([
    1_000 + INPUT_STATUS_NOTIFY_COOLDOWN_MS,
    55_000,
    1_000,
  ]);
});

it('收到对方消息后进入短静默期并切分记录段落；手动 suppress 同步延长冷却', () => {
  store.set(uid, 'record', true);
  // 收到一条消息后 10 秒对方又开始打字：处于 30s 消息后静默期，不弹输入通知
  store.observeIncomingMessage(uid, 10_000);
  expect(observe(20_000).notify).toBeFalsy();
  // 15 秒后继续打字（虽然已过消息后 30s，但仍在同一轮连续输入中）依然不弹
  expect(observe(35_000).notify).toBeFalsy();
  // 停顿满 30 秒后重新打字，允许通知
  expect(observe(35_000 + INPUT_STATUS_ACTIVE_GAP_MS).notify).toBe(true);
  // 明确测试精确边界：先收到消息 at=100_000，29s 后打字被拦，再停顿 30s 后允许
  const peer2 = 'u_peer_msg';
  store.observeIncomingMessage(peer2, 100_000);
  expect(observe(129_000, false, 135_000, peer2).notify).toBeFalsy();
  expect(observe(160_000, false, 166_000, peer2).notify).toBe(true);

  // 手动关闭/抑制后，至少 90s 内不再触发
  const peer3 = 'u_peer_suppress';
  expect(observe(1_000, false, 7_000, peer3).notify).toBe(true);
  store.suppress(peer3, 50_000);
  expect(observe(100_000, false, 106_000, peer3).notify).toBeFalsy();
  expect(observe(50_000 + INPUT_STATUS_NOTIFY_COOLDOWN_MS, false, 146_000, peer3).notify).toBe(
    true,
  );
});

it('开启本地记录时通知并记录，翻页期间新增不影响游标', () => {
  store.set(uid, 'record', true);
  const step = Math.max(INPUT_STATUS_ACTIVE_GAP_MS, INPUT_STATUS_NOTIFY_COOLDOWN_MS);
  for (let i = 1; i <= 51; i++)
    expect(observe(i * step)).toMatchObject({ notify: true, recorded: true });
  const page = store.list(uid);
  expect(page.items).toHaveLength(50);
  observe(52 * step);
  expect(store.list(uid, page.next).items.map((row) => row.at)).toEqual([step]);
});

it('明确停止会结束当前输入段落，但不创建记录或绕过通知冷却', () => {
  store.set(uid, 'record', true);
  expect(observe(1_000)).toMatchObject({ notify: true, recorded: true });
  const stop = {
    kind: 'input-status',
    uid,
    speaking: false,
    stopped: true,
    expiresAt: 2_000,
  } as const;
  store.observe(stop, 2_000);
  expect(stop).not.toHaveProperty('notify');
  expect(stop).not.toHaveProperty('recorded');
  expect(observe(3_000)).toMatchObject({ recorded: true });
  expect(observe(3_000).notify).toBeFalsy();
});

it('较旧的停止推送不能撤销后续输入，顺序推送才结束当前段落', () => {
  store.set(uid, 'record', true);
  expect(observe(1_000)).toMatchObject({ notify: true, recorded: true });
  expect(observe(5_000).recorded).toBeUndefined();
  store.observe(
    { kind: 'input-status', uid, speaking: false, stopped: true, expiresAt: 2_000 },
    6_000,
  );
  expect(observe(7_000).recorded).toBeUndefined();
  store.observe(
    { kind: 'input-status', uid, speaking: false, stopped: true, expiresAt: 8_000 },
    8_000,
  );
  expect(observe(9_000)).toMatchObject({ recorded: true });
});
