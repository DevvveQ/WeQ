import { expect, it } from 'vitest';
import {
  NOTIFICATION_GROUPS,
  NOTIFICATION_EVENTS,
  DEFAULT_NOTIFICATION_EVENTS,
  FRIENDLY_NOTIFICATION_EVENTS,
  normalizeNotificationEvents,
  notificationGroupState,
  normalizeNotificationScope,
  notificationOverrideKey,
  conversationNotificationIncluded,
  resolveRecallNotificationScope,
  hasRecallNotificationCandidates,
  isNotificationOverrideKey,
  groupMemberNotice,
  groupMemberNoticeKey,
} from '../src/common/notification_settings';
import { configFixture } from './support/user_config';
import { ClientStateStore } from '../src/bootstrap/client_state';
import { join } from 'node:path';
import { migrateSharedPreferences } from '../src/bootstrap/shared_preferences_migration';

it('默认与极客预设同步（前三组双渠道开启），亲切预设对齐 QQ NT，应用高危项双开', () => {
  expect(NOTIFICATION_GROUPS).toHaveLength(5);
  expect(NOTIFICATION_EVENTS).toHaveLength(28);
  expect(new Set(NOTIFICATION_EVENTS).size).toBe(NOTIFICATION_EVENTS.length);
  const values = normalizeNotificationEvents(undefined);
  for (const event of NOTIFICATION_GROUPS.slice(0, 3).flatMap(({ events }) => [...events])) {
    expect(values[event]).toEqual({ banner: true, system: true });
  }
  expect(FRIENDLY_NOTIFICATION_EVENTS.redPacket).toEqual({ banner: false, system: false });
  expect(FRIENDLY_NOTIFICATION_EVENTS.recall).toEqual({ banner: false, system: false });
  expect(FRIENDLY_NOTIFICATION_EVENTS.poke).toEqual({ banner: false, system: false });
  expect(FRIENDLY_NOTIFICATION_EVENTS.reaction).toEqual({ banner: false, system: false });
  expect(FRIENDLY_NOTIFICATION_EVENTS.inputStatus).toEqual({ banner: false, system: false });
  expect(FRIENDLY_NOTIFICATION_EVENTS.directMessage).toEqual({ banner: false, system: true });
  expect(FRIENDLY_NOTIFICATION_EVENTS.groupMemberFocus).toEqual({ banner: false, system: true });
  expect(values.progress).toEqual({ banner: true, system: false });
  expect(values.taskComplete).toEqual({ banner: true, system: false });
  expect(values.taskFailure).toEqual({ banner: true, system: true });
  expect(NOTIFICATION_GROUPS.find((group) => group.id === 'appStatus')?.events).toContain(
    'databaseDamage',
  );
  expect(values.databaseDamage).toEqual({ banner: true, system: true });
  expect(values.officialAnnouncement).toEqual({ banner: true, system: true });
  expect(values.connection).toEqual({ banner: true, system: true });
  expect(values.request).toEqual({ banner: true, system: true });
  expect(values.update).toEqual({ banner: true, system: false });
});
it('数据库异常提醒继承旧关闭选择，新双渠道设置优先且保存重开保持独立', () => {
  expect(
    normalizeNotificationEvents(undefined, { suppressDbDamageReminder: true }).databaseDamage,
  ).toEqual({ banner: false, system: false });
  expect(
    normalizeNotificationEvents(
      { databaseDamage: { system: true } },
      { suppressDbDamageReminder: true },
    ).databaseDamage,
  ).toEqual({ banner: false, system: true });
  const f = configFixture();
  expect(f.open().getSettings().notificationEvents.databaseDamage).toEqual({
    banner: true,
    system: true,
  });
  f.service.setSettings({ suppressDbDamageReminder: true });
  expect(f.open().getSettings().notificationEvents.databaseDamage).toEqual({
    banner: false,
    system: false,
  });
  f.service.setSettings({ notificationEvents: { databaseDamage: { system: true } } });
  expect(f.open().getSettings().notificationEvents.databaseDamage).toEqual({
    banner: false,
    system: true,
  });
});
it('普通消息已明确选择的横幅渠道保留，缺省渠道使用新默认值', () => {
  const values = normalizeNotificationEvents({
    directMessage: { banner: true },
    groupMessage: { banner: false },
    assistantReply: { system: false },
  });
  expect(values.directMessage).toEqual({ banner: true, system: true });
  expect(values.groupMessage).toEqual({ banner: false, system: true });
  expect(values.assistantReply).toEqual({ banner: true, system: false });
});
it('首次读取及重开使用普通消息双渠道开启的默认值，显式关闭后可持久保留', () => {
  const f = configFixture();
  for (const service of [f.service, f.open()]) {
    for (const event of NOTIFICATION_GROUPS[0].events)
      expect(service.getSettings().notificationEvents[event]).toEqual({
        banner: true,
        system: true,
      });
  }
  f.service.setSettings({
    notificationEvents: {
      directMessage: { banner: false },
      groupMessage: { system: false },
      recall: { system: false },
    },
  });
  const values = f.open().getSettings().notificationEvents;
  expect(values.directMessage).toEqual({ banner: false, system: true });
  expect(values.groupMessage).toEqual({ banner: true, system: false });
  expect(values.recall).toEqual({ banner: true, system: false });
  expect(values.assistantReply).toEqual({ banner: true, system: true });
});
it('旧明确值保留，新配置逐列优先；无效值不污染其他项和默认对象', () => {
  const before = structuredClone(DEFAULT_NOTIFICATION_EVENTS);
  const values = normalizeNotificationEvents(
    { mail: { system: true }, recall: { banner: true }, failure: { system: 'yes' } },
    {
      messageNotifications: false,
      mailNotifications: false,
      recallNotifications: false,
      restrictedModeBannerEnabled: false,
    },
  );
  expect(values.directMessage.system).toBe(false);
  expect(values.groupMessage.system).toBe(false);
  expect(values.mail).toEqual({ banner: false, system: true });
  expect(values.recall).toEqual({ banner: true, system: false });
  expect(values.runtime.banner).toBe(false);
  expect(values.failure.system).toBe(false);
  expect(DEFAULT_NOTIFICATION_EVENTS).toEqual(before);
});
it('大项按列独立汇总，部分开启不冒充未知值', () => {
  const values = normalizeNotificationEvents(undefined);
  const events = NOTIFICATION_GROUPS[1].events;
  expect(notificationGroupState(events, 'system', values)).toEqual({ checked: true, mixed: false });
  values.redPacket.system = false;
  expect(notificationGroupState(events, 'system', values)).toEqual({ checked: false, mixed: true });
  for (const event of events) values[event].banner = false;
  expect(notificationGroupState(events, 'banner', values)).toEqual({
    checked: false,
    mixed: false,
  });
  values.mentionAll.banner = true;
  expect(notificationGroupState(events, 'banner', values)).toEqual({ checked: false, mixed: true });
});
it('通知配置保存重开保留，单列更新不覆盖其他渠道，未触碰的配置仍保留旧值', () => {
  const f = configFixture({
    settings: {
      sharedPreferences: {
        client: { messageNotifications: false },
        mail: { mailNotifications: false },
        antiRecall: { notifyEnabled: true },
      },
      restrictedModeBannerEnabled: false,
    },
  });
  expect(f.service.getSettings().notificationEvents.recall.system).toBe(true);
  f.service.setSettings({ notificationEvents: { mail: { banner: true } } });
  f.service.setSettings({ showMessageTime: 'always' });
  expect(f.open().getSettings().notificationEvents.mail).toEqual({ banner: true, system: false });
  expect(f.open().getSettings().notificationEvents.runtime.banner).toBe(false);
  expect(f.open().getSettings().notificationEvents.recall.system).toBe(true);
});
it('未配置的提醒范围默认全部，保留显式空名单', () => {
  expect(normalizeNotificationScope(undefined)).toEqual({ mode: 'all', targets: [] });
  expect(normalizeNotificationScope({ mode: 'selected', targets: [] })).toEqual({
    mode: 'selected',
    targets: [],
  });
  expect(
    normalizeNotificationScope({
      mode: 'all',
      targets: ['group:123', 'group:123', 123],
    }),
  ).toEqual({ mode: 'all', targets: ['group:123'] });
});
it('范围按数据源持久保存，写其他事件不覆盖已有名单，非法范围不写入', () => {
  const f = configFixture();
  const first = new ClientStateStore(join(f.root, 'source-a.json'));
  const second = new ClientStateStore(join(f.root, 'source-b.json'));
  first.records('notifications', { mentionMe: { mode: 'selected', targets: ['group:20001'] } });
  first.records('notifications', { mentionAll: { mode: 'all', targets: [] } });
  first.records('notifications', {
    replyMe: { mode: 'nonGroupAssistant', targets: ['group:20002'] },
    redPacket: { mode: 'nonMuted', targets: [] },
  });
  first.records('notifications', {
    specialCare: { mode: 'selected', targets: ['c2c:u_friend', 'group:20003'] },
    keyword: { mode: 'selected', targets: ['group:20004'] },
  });
  const reopened = new ClientStateStore(first.path).snapshot();
  expect(reopened.records.notifications).toEqual({
    mentionMe: { mode: 'selected', targets: ['group:20001'] },
    mentionAll: { mode: 'all', targets: [] },
    replyMe: { mode: 'nonGroupAssistant', targets: ['group:20002'] },
    redPacket: { mode: 'nonMuted', targets: [] },
    specialCare: { mode: 'selected', targets: ['c2c:u_friend', 'group:20003'] },
    keyword: { mode: 'selected', targets: ['group:20004'] },
  });
  expect(normalizeNotificationScope(reopened.records.notifications?.replyMe)).toEqual({
    mode: 'nonGroupAssistant',
    targets: ['group:20002'],
  });
  expect(normalizeNotificationScope(reopened.records.notifications?.redPacket).mode).toBe(
    'nonMuted',
  );
  expect(second.snapshot().records.notifications).toBeUndefined();
  expect(() =>
    first.records('notifications', { mentionMe: { mode: 'selected', targets: [1] } }),
  ).toThrow('无效的通知会话范围');
  expect(() =>
    first.records('notifications', { replyMe: { mode: 'unknown', targets: [] } }),
  ).toThrow('无效的通知会话范围');
  expect(new ClientStateStore(first.path).snapshot().records.notifications).toEqual(
    reopened.records.notifications,
  );
});
it('群成员提醒按数据源、群号和 UID 分离，恢复默认删除记录，好友设置保持独立', () => {
  const f = configFixture();
  const a = new ClientStateStore(join(f.root, 'members-a.json'));
  const b = new ClientStateStore(join(f.root, 'members-b.json'));
  const first = groupMemberNoticeKey('10001', 'u_member')!;
  const other = groupMemberNoticeKey('10002', 'u_member')!;
  const friend = { mode: 'selected', targets: ['c2c:u_member'] };
  a.records('notifications', { [first]: 'focus', [other]: 'shield', specialCare: friend });
  b.records('notifications', { [first]: 'shield' });
  const rows = (store = a) =>
    new ClientStateStore(store.path).snapshot().records.notifications ?? {};
  expect(groupMemberNotice(rows(), '10001', 'u_member')).toBe('focus');
  expect(groupMemberNotice(rows(), '10002', 'u_member')).toBe('shield');
  expect(groupMemberNotice(rows(b), '10001', 'u_member')).toBe('shield');
  expect(groupMemberNotice(rows(), '10001', 'u_other')).toBeUndefined();
  expect(groupMemberNotice(rows(), '10003', 'u_member')).toBeUndefined();
  expect(groupMemberNotice({ [first]: 2 }, '10001', 'u_member')).toBeUndefined();
  a.records('notifications', { [first]: 'shield' }, true);
  expect(rows()[first]).toBe('focus');
  a.records('notifications', { [first]: 'shield' });
  expect(rows()[first]).toBe('shield');
  a.records('notifications', { [first]: null });
  expect(rows()).toEqual({ [other]: 'shield', specialCare: friend });
  expect(rows(b)[first]).toBe('shield');
});
it('不将异常成员标识、好友 UID 或 QQ 枚举误写为本群屏蔽，提交按批回滚', () => {
  const f = configFixture();
  const store = new ClientStateStore(join(f.root, 'members.json'));
  expect(groupMemberNoticeKey('20001', '12345')).toBeUndefined();
  expect(groupMemberNoticeKey('20001:other', 'u_ok')).toBeUndefined();
  for (const invalid of [
    { 'member:123:u_x': 2 },
    { 'member:0123:u_x': 'shield' },
    { 'member:123:u_x:more': 'shield' },
    { 'member:123:': 'focus' },
    { 'member:123:u_x': 'default' },
    { 'override:groupMemberFocus:c2c:u_x': true },
  ]) {
    expect(() =>
      store.records('notifications', { 'member:123:u_other': 'focus', ...invalid }),
    ).toThrow();
  }
  expect(store.snapshot().records.notifications).toBeUndefined();
});
it('单会话覆盖独立保存，重开后优先于范围；清除后重新跟随范围', () => {
  const f = configFixture();
  const store = new ClientStateStore(join(f.root, 'account.json'));
  const own = { key: 'group:20001', muted: true, groupAssistant: true };
  const other = { key: 'group:20002', muted: false, groupAssistant: false };
  const ownKey = notificationOverrideKey('specialCare', own.key);
  const otherKey = notificationOverrideKey('specialCare', other.key);
  store.records('notifications', {
    specialCare: { mode: 'nonMuted', targets: [] },
    [ownKey]: true,
  });
  store.records('notifications', { [otherKey]: false });
  const records = () => new ClientStateStore(store.path).snapshot().records.notifications ?? {};
  expect(conversationNotificationIncluded(records(), 'specialCare', own)).toBe(true);
  expect(conversationNotificationIncluded(records(), 'specialCare', other)).toBe(false);
  expect(conversationNotificationIncluded(records(), 'redPacket', other)).toBe(true);
  expect(() =>
    store.records('notifications', {
      [notificationOverrideKey('keyword', 'c2c:u_friend')]: true,
    }),
  ).toThrow('无效的单会话提醒设置');
  expect(() => store.records('notifications', { [ownKey]: 'true' })).toThrow(
    '无效的单会话提醒设置',
  );
  store.records('notifications', { [ownKey]: null });
  expect(records()).not.toHaveProperty(ownKey);
  expect(conversationNotificationIncluded(records(), 'specialCare', own)).toBe(false);
  store.records('notifications', { specialCare: null });
  expect(conversationNotificationIncluded(records(), 'specialCare', own)).toBe(true);
  expect(records()[otherKey]).toBe(false);
});
it('首次旧账号迁移前保存无关设置，不固化通知默认值遮蔽随后迁入的旧选择', () => {
  const f = configFixture();
  f.service.setSettings({ showMessageTime: 'always' });
  expect(f.service.read().settings?.notificationEvents).toBeUndefined();
  f.service.patchSharedPreference('mail', { mailNotifications: false });
  f.service.patchSharedPreference('antiRecall', { notifyEnabled: true });
  expect(f.service.getSettings().notificationEvents.mail).toEqual({ banner: false, system: false });
  expect(f.service.getSettings().notificationEvents.recall.system).toBe(true);
});
it('首次打开全新账号不把旧版缺省关闭误迁成新事件表的显式关闭', () => {
  const f = configFixture();
  migrateSharedPreferences(f.service, f.root, join(f.root, 'cache'), 'fresh');
  const values = f.service.getSettings().notificationEvents;
  expect(values.groupMessage).toEqual({ banner: true, system: true });
  expect(values.mail).toEqual({ banner: true, system: true });
  expect(values.recall).toEqual({ banner: true, system: true });
});
it('仅定制一个事件不固化其他事件，随后迁入的旧提醒值仍能补全', () => {
  const f = configFixture();
  f.service.setSettings({ notificationEvents: { mail: { banner: true, system: true } } });
  expect(Object.keys(f.service.read().settings?.notificationEvents ?? {})).toEqual(['mail']);
  f.service.patchSharedPreference('antiRecall', { notifyEnabled: true });
  expect(f.open().getSettings().notificationEvents.recall.system).toBe(true);
  expect(f.open().getSettings().notificationEvents.mail).toEqual({ banner: true, system: true });
});
it('撤回提醒接入通用范围模型，默认指定会话空名单并兼容旧 notifyTargets 与数据线覆盖，@自己仅群聊', () => {
  expect(resolveRecallNotificationScope(undefined, undefined)).toEqual({
    mode: 'selected',
    targets: [],
  });
  expect(resolveRecallNotificationScope({}, [])).toEqual({
    mode: 'selected',
    targets: [],
  });
  expect(hasRecallNotificationCandidates(undefined, undefined)).toBe(false);
  expect(hasRecallNotificationCandidates({}, [])).toBe(false);
  expect(resolveRecallNotificationScope({}, ['group:20001', 'dataline:123'])).toEqual({
    mode: 'selected',
    targets: ['group:20001', 'dataline:123'],
  });
  expect(
    resolveRecallNotificationScope({ recall: { mode: 'nonMuted', targets: [] } }, ['group:20001']),
  ).toEqual({
    mode: 'nonMuted',
    targets: [],
  });
  expect(hasRecallNotificationCandidates({ recall: { mode: 'selected', targets: [] } })).toBe(
    false,
  );
  expect(
    hasRecallNotificationCandidates({
      recall: { mode: 'selected', targets: [] },
      [notificationOverrideKey('recall', 'dataline:123')]: true,
    }),
  ).toBe(true);
  expect(isNotificationOverrideKey(notificationOverrideKey('recall', 'dataline:123'))).toBe(true);
  expect(isNotificationOverrideKey(notificationOverrideKey('mentionMe', 'dataline:123'))).toBe(
    false,
  );
  expect(isNotificationOverrideKey(notificationOverrideKey('mentionMe', 'c2c:u_friend'))).toBe(
    false,
  );
  expect(isNotificationOverrideKey(notificationOverrideKey('mentionMe', 'group:20001'))).toBe(true);
});
