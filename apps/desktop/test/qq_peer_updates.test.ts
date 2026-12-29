// @vitest-environment node
import { QueryClient } from '@tanstack/react-query';
import { expect, it, vi } from 'vitest';
import {
  publishQQPeerUpdate,
  replaceLoadedMembers,
  subscribeQQPeerUpdates,
  syncRemarkQueryCaches,
  type QQPeerUpdate,
} from '../src/renderer/src/lib/qqPeerUpdates';

it('定向替换已加载成员，不改变分页顺序或插入未加载成员', () => {
  const loaded = [
    { uid: 'u_a', card: 'A' },
    { uid: 'u_b', card: '旧名片' },
  ];
  const updates = [
    { uid: 'u_b', card: '新名片' },
    { uid: 'u_c', card: '未加载' },
  ];
  const result = replaceLoadedMembers(loaded, updates);
  expect(result).toEqual([loaded[0], updates[0]]);
  expect(result[0]).toBe(loaded[0]);
  expect(loaded[1].card).toBe('旧名片');
});
it('缓存通知保留来源与目标，消费者卸载后不继续接收', async () => {
  const observer = vi.fn(async (_event: QQPeerUpdate) => {});
  const unsubscribe = subscribeQQPeerUpdates(observer);
  const event: QQPeerUpdate = {
    binding: { expectedAccountUin: '10001', expectedAccountConfigId: 'source-a' },
    target: { kind: 'profile', uid: 'u_peer' },
  };
  try {
    await publishQQPeerUpdate(event);
    expect(observer).toHaveBeenCalledWith(event);
    unsubscribe();
    await publishQQPeerUpdate(event);
    expect(observer).toHaveBeenCalledOnce();
  } finally {
    unsubscribe();
  }
});
it('清空备注后立即同步已缓存的名片与资料查询并触发失效，不伪造未加载项', () => {
  const cache = new QueryClient();
  const binding = { expectedAccountUin: '10001', expectedAccountConfigId: 'source-a' };
  const cloudKey = ['contact-cloud-name', binding, 'user', '20002'];
  const uidProfileKey = ['contact-profile', '10001', 'source-a', 'u_peer'];
  const uinProfileKey = ['contact-profile', '10001', 'source-a', '20002'];
  const groupProfileKey = ['group-profile', binding, '123456'];
  const groupCloudKey = ['contact-cloud-name', binding, 'group', '123456'];
  cache.setQueryData(cloudKey, { name: '昵称', remark: '旧备注' });
  cache.setQueryData(uidProfileKey, { uid: 'u_peer', uin: '20002', remark: '旧备注' });
  cache.setQueryData(uinProfileKey, { uid: 'u_peer', uin: '20002', remark: '旧备注' });
  cache.setQueryData(groupProfileKey, {
    groupCode: '123456',
    groupName: '测试群',
    remark: '旧群备注',
  });
  cache.setQueryData(groupCloudKey, { name: '测试群', remark: '旧群备注' });
  const invalidateSpy = vi.spyOn(cache, 'invalidateQueries');

  syncRemarkQueryCaches(cache, binding, { kind: 'user', uid: 'u_peer', uin: '20002' }, '');
  expect(cache.getQueryData(cloudKey)).toEqual({ name: '昵称', remark: '' });
  expect(cache.getQueryData(uidProfileKey)).toEqual({ uid: 'u_peer', uin: '20002', remark: '' });
  expect(cache.getQueryData(uinProfileKey)).toEqual({ uid: 'u_peer', uin: '20002', remark: '' });
  expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: cloudKey });
  expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: uidProfileKey });
  expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: uinProfileKey });

  syncRemarkQueryCaches(cache, binding, { kind: 'group', groupCode: '123456' }, '');
  expect(cache.getQueryData(groupProfileKey)).toEqual({
    groupCode: '123456',
    groupName: '测试群',
    remark: '',
  });
  expect(cache.getQueryData(groupCloudKey)).toEqual({ name: '测试群', remark: '' });
  expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: groupProfileKey });
  expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: groupCloudKey });

  // 未加载过的缓存项不会被凭空创建
  syncRemarkQueryCaches(cache, binding, { kind: 'user', uid: 'u_unloaded', uin: '30003' }, '');
  expect(
    cache.getQueryData(['contact-profile', '10001', 'source-a', 'u_unloaded']),
  ).toBeUndefined();
  cache.clear();
});
