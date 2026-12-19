import { expect, it, vi } from 'vitest';
import type { AccountSession } from '@weq/account';
import type { GroupMsg } from '@weq/db';
import { GroupInfoService } from '../src/account/group_info';

const fid = 'e260293a000000001e99d56a5d700600';
function card(id: string, group: string | number = '777', app = 'com.tencent.mannounce') {
  return {
    kind: 'ark',
    arkData: JSON.stringify({ app, meta: { mannounce: { fid: id, gc: group } } }),
  } as GroupMsg['elements'][number];
}
function message(id: bigint, seq: bigint, elements: GroupMsg['elements'], group = '777'): GroupMsg {
  return { msgId: id, msgSeq: seq, targetGroupCode: group, elements } as GroupMsg;
}
it('只用准确公告 fid、应用和群号定位，优先保留真实序号及消息 ID', async () => {
  const findArkMessages = vi.fn(async () => [
    message(9n, 90n, [card(`${fid}-suffix`)]),
    message(8n, 80n, [card(fid, '888')]),
    message(7n, 70n, [card(fid, '777', 'another.app')]),
    message(6n, 60n, [card(fid, 777)]),
  ]);
  const service = new GroupInfoService({
    groupMsgs: { findArkMessages },
  } as unknown as AccountSession);
  expect(await service.findBulletinMessage('777', fid)).toEqual({ msgId: '6', msgSeq: '60' });
  expect(findArkMessages).toHaveBeenCalledWith('777', fid);
  expect(await service.findBulletinMessage('777', 'short')).toBeNull();
  expect(findArkMessages).toHaveBeenCalledTimes(1);
});
it('没有原消息时返回空，只有消息 ID 时保留定位身份不猜序号', async () => {
  const findArkMessages = vi
    .fn()
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([message(6n, 0n, [card(fid)])]);
  const service = new GroupInfoService({
    groupMsgs: { findArkMessages },
  } as unknown as AccountSession);
  expect(await service.findBulletinMessage('777', fid)).toBeNull();
  expect(await service.findBulletinMessage('777', fid)).toEqual({ msgId: '6' });
});
