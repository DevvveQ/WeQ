import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { InputStatusStore } from '../src/main/input_status';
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
it('全开覆盖空名单和新联系人，重启仍有效，连续输入只提醒一次', () => {
  expect(observe(1).notify).toBeFalsy();
  store.setNotificationMode('all');
  expect(observe(2).notify).toBe(true);
  expect(observe(3).notify).toBeFalsy();
  store.dispose();
  expect(observe(4, false, 6004, 'u_other').notify).toBe(true);
  expect(store.list('u_other').items).toEqual([]);
});
it('全关保留记录和联系人选择，切回按联系人恢复原名单', () => {
  store.set(uid, 'system', true);
  store.setNotificationMode('off');
  store.set(uid, 'record', true);
  store.dispose();
  expect(observe(1)).toMatchObject({ notify: false, recorded: true });
  store.setNotificationMode('all');
  store.set('u_other', 'record', true);
  store.setNotificationMode('contacts');
  expect(observe(7000).notify).toBe(true);
  expect(observe(7000, false, 13000, 'u_other')).toMatchObject({ notify: false, recorded: true });
});
it('默认关闭，通知独立启用，忽略讲话和过期事件', () => {
  expect(store.settings(uid)).toEqual({ record: false, system: false });
  expect(observe(1).notify).toBeFalsy();
  store.set(uid, 'system', true);
  expect(observe(2, true).notify).toBeFalsy();
  expect(observe(3, false, 3).notify).toBeFalsy();
  expect(observe(4).notify).toBe(true);
  expect(store.list(uid).items).toEqual([]);
});
it('连续输入延长有效期，按会话隔离，重开后保留历史', () => {
  store.set(uid, 'record', true);
  expect(observe(1).notify).toBe(false);
  expect(observe(4000).recorded).toBeFalsy();
  expect(observe(9000).recorded).toBeFalsy();
  expect(observe(15000).recorded).toBe(true);
  expect(observe(15001, false, 21001, 'u_other').recorded).toBeFalsy();
  store.dispose();
  expect(store.settings(uid).record).toBe(true);
  store.set(uid, 'record', false);
  expect(observe(23000).recorded).toBeFalsy();
  expect(store.list(uid).items.map((row) => row.at)).toEqual([15000, 1]);
  expect(store.list('u_other').items).toEqual([]);
});
it('同时开启时通知并记录，翻页期间新增不影响游标', () => {
  store.set(uid, 'record', true);
  store.set(uid, 'system', true);
  for (let i = 1; i <= 51; i++)
    expect(observe(i * 6000)).toMatchObject({ notify: true, recorded: true });
  const page = store.list(uid);
  expect(page.items).toHaveLength(50);
  observe(52 * 6000);
  expect(store.list(uid, page.next).items.map((row) => row.at)).toEqual([6000]);
});
