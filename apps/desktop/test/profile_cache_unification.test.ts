// @vitest-environment jsdom
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  cardDisplayNameKey,
  contactBotKey,
  contactDressKey,
  contactProfileKey,
  contactQqShowKey,
  groupExtendedProfileKey,
  groupMemberJoinMethodKey,
  groupProfileKey,
  isProfileCacheQuery,
} from '../src/renderer/src/lib/profileQuery';
import { groupInfoQueries } from '../src/renderer/src/lib/groupMemberRefresh';
import { createContactMetricsRouter } from '../src/main/ipc/routers/contact_metrics';
import type { ContactDirectoryRuntime } from '../src/main/context/contact_metrics';
import { FieldHistoryContent } from '../src/renderer/src/components/contactProfile/FieldHistoryContent';

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
});
afterEach(() => {
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

it('统一资料查询键移除冗余 group-profile-name，并严格按账号与数据源隔离匹配', () => {
  const bindingA = { expectedAccountUin: '10001', expectedAccountConfigId: 'src-a' };
  const bindingB = { expectedAccountUin: '10001', expectedAccountConfigId: 'src-b' };

  expect(cardDisplayNameKey(bindingA, 'group', '12345')).toEqual([
    'contact-cloud-name',
    bindingA,
    'group',
    '12345',
  ]);
  expect(cardDisplayNameKey(bindingA, 'user', '20002')).toEqual([
    'contact-cloud-name',
    bindingA,
    'user',
    '20002',
  ]);

  const validKeys = [
    contactProfileKey(bindingA, 'u_peer'),
    cardDisplayNameKey(bindingA, 'group', '12345'),
    groupProfileKey(bindingA, '12345'),
    groupExtendedProfileKey(bindingA, '12345'),
    contactDressKey(bindingA, '20002'),
    contactQqShowKey(bindingA, '20002'),
    contactBotKey(bindingA, 'u_bot'),
    groupMemberJoinMethodKey({ ...bindingA, groupId: 12345, uid: 'u_peer', joinTime: 100 }),
    [['account', 'qqWrite', 'memberJoinMethod'], { type: 'query', input: bindingA }],
    [['account', 'qqActions', 'onlinePerson'], { type: 'query', input: bindingA }],
  ];

  for (const key of validKeys) {
    expect(isProfileCacheQuery(key, bindingA)).toBe(true);
    expect(isProfileCacheQuery(key, bindingB)).toBe(false);
  }
  // 废弃冗余别名 group-profile-name 不再被识别为持久化资料键
  expect(isProfileCacheQuery(['group-profile-name', bindingA, '12345'], bindingA)).toBe(false);
});

it('groupInfoQueries 覆盖统一后的群资料、云端群名与入群方式查询键，并隔离账号与群号', async () => {
  const client = new QueryClient();
  const bindingA = { expectedAccountUin: '10001', expectedAccountConfigId: 'src-a' };
  const bindingB = { expectedAccountUin: '10001', expectedAccountConfigId: 'src-b' };
  const queries = groupInfoQueries(client, 'scope-a', bindingA);

  const g1Profile = groupProfileKey(bindingA, '10001');
  const g1Name = cardDisplayNameKey(bindingA, 'group', '10001');
  const g1Join = groupMemberJoinMethodKey({
    ...bindingA,
    groupId: 10001,
    uid: 'u_p',
    joinTime: 10,
  });
  const g2Profile = groupProfileKey(bindingA, '20002');
  const otherAccountProfile = groupProfileKey(bindingB, '10001');

  for (const k of [g1Profile, g1Name, g1Join, g2Profile, otherAccountProfile]) {
    client.setQueryData(k, { ok: true });
  }

  await queries.refresh(new Set(['10001']));
  expect(client.getQueryState(g1Profile)?.isInvalidated).toBe(true);
  expect(client.getQueryState(g1Name)?.isInvalidated).toBe(true);
  expect(client.getQueryState(g1Join)?.isInvalidated).toBe(true);
  expect(client.getQueryState(g2Profile)?.isInvalidated).toBe(false);
  expect(client.getQueryState(otherAccountProfile)?.isInvalidated).toBe(false);
  client.clear();
});

it('contactMetrics.history 新路由严格校验绑定与参数并转发至服务', async () => {
  const history = {
    setRecordingEnabled: vi.fn(async (enabled: boolean) => enabled),
    reclaimSpace: vi.fn(async (mode: string) => ({
      beforeBytes: 1000,
      afterBytes: 200,
      reclaimedBytes: 800,
      mode,
      versions: 0,
      contents: 0,
    })),
    searchFormerNames: vi.fn(async () => []),
    departedMembers: vi.fn(async () => ({
      collectionState: 'collected',
      members: [],
      nextBefore: null,
    })),
    lastInGroupRecord: vi.fn(async () => ({
      collectionState: 'uncollected',
      status: 'uncollected',
    })),
    groupMembershipChanges: vi.fn(async () => ({
      collectionState: 'collected',
      events: [],
      nextBefore: null,
    })),
  };
  const resolve = vi.fn((input: { expectedAccountConfigId: string }) => {
    if (input.expectedAccountConfigId !== 'src-a') throw new Error('账号数据源已切换');
    return { history } as unknown as ContactDirectoryRuntime;
  });
  const api = createContactMetricsRouter(resolve).createCaller({});
  const binding = { expectedAccountUin: '10001', expectedAccountConfigId: 'src-a' };

  await expect(api.history.setRecordingEnabled({ ...binding, enabled: false })).resolves.toBe(
    false,
  );
  await expect(api.history.reclaimSpace({ ...binding, mode: 'compact' })).resolves.toMatchObject({
    reclaimedBytes: 800,
  });
  await api.history.searchFormerNames({ ...binding, keyword: '旧名', kind: 'nick', limit: 10 });
  expect(history.searchFormerNames).toHaveBeenCalledWith({
    keyword: '旧名',
    entity: undefined,
    kind: 'nick',
    limit: 10,
  });
  await api.history.departedMembers({ ...binding, groupCode: '12345' });
  expect(history.departedMembers).toHaveBeenCalledWith('12345', {
    keyword: undefined,
    before: undefined,
    limit: 50,
  });
  await api.history.lastInGroupRecord({ ...binding, groupCode: '12345', identity: 'u_peer' });
  expect(history.lastInGroupRecord).toHaveBeenCalledWith('12345', 'u_peer');
  await api.history.groupMembershipChanges({
    ...binding,
    groupCode: '12345',
    types: ['leave', 'admin_grant'],
  });
  expect(history.groupMembershipChanges).toHaveBeenCalledWith('12345', {
    uid: undefined,
    types: ['leave', 'admin_grant'],
    before: undefined,
    limit: 50,
  });

  // 拒绝非法群号与跨数据源调用
  await expect(
    api.history.departedMembers({ ...binding, groupCode: 'bad-group' }),
  ).rejects.toThrow();
  await expect(
    api.history.setRecordingEnabled({
      expectedAccountUin: '10001',
      expectedAccountConfigId: 'other',
      enabled: true,
    }),
  ).rejects.toThrow('数据源已切换');
});

it('FieldHistoryContent 清晰区分实证时间、观察区间与最早观察记录', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(
      h(FieldHistoryContent, {
        field: 'nick',
        label: '昵称',
        rows: [
          {
            id: 3,
            first_at: 1700003000000,
            last_at: 1700003000000,
            value: '实证名',
            evidenced_at: 1700002500000,
            time_kind: 'evidenced',
          },
          {
            id: 2,
            first_at: 1700002000000,
            last_at: 1700002100000,
            value: '区间名',
            previous_last_at: 1700001000000,
            evidenced_at: null,
            time_kind: 'observed_window',
          },
          {
            id: 1,
            first_at: 1700001000000,
            last_at: 1700001000000,
            value: '最初名',
            previous_last_at: null,
            evidenced_at: null,
            time_kind: 'last_observed',
          },
        ],
      }),
    );
  });
  const items = [...host.querySelectorAll('.weq-field-records > li')];
  expect(items).toHaveLength(3);
  expect(items[0]?.textContent).toContain('实证时间');
  expect(items[1]?.textContent).toContain('上次观察');
  expect(items[2]?.textContent).toContain('最早记录');
  act(() => root.unmount());
});
