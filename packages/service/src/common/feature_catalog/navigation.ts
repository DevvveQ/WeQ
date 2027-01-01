import { defineFeature } from './model';

/** 客户端按导航键绑定目标与版位。名称、检索词和功能身份由这里维护。 */
export const NAVIGATION_FEATURES = {
  announcements: defineFeature('general.announcements', 'general', '官方公告', ['更新公告'], {
    navigation: 'search',
    docs: ['guide/homepage.md'],
  }),
  home: defineFeature('general.home', 'general', '主页', ['首页'], {
    navigation: 'search',
    docs: ['guide/homepage.md'],
  }),
  messages: defineFeature('messages.inbox', 'messages', '消息', ['聊天', '会话'], {
    summary: '浏览会话、定位未读并打开聊天记录。',
    navigation: 'search',
    tools: ['list_conversations', 'get_messages'],
    docs: ['guide/chat-view.md#feature-messages.inbox'],
  }),
  contacts: defineFeature('contacts.directory', 'contacts', '联系人', ['好友', '群聊'], {
    summary: '从好友和群目录查找已有联系人。',
    context: ['account'],
    navigation: 'search',
    tools: ['list_buddies', 'list_groups', 'find_contact'],
    docs: ['guide/contact-directory.md'],
  }),
  collections: defineFeature('collections.inbox', 'collections', '收藏', [], {
    summary: '查看已有本地收藏，页面在有可用票据时补充在线结果。',
    context: ['account'],
    navigation: 'search',
    tools: ['list_collections', 'search_local_resources', 'get_local_collection'],
    docs: ['guide/collection.md'],
  }),
  qzone: defineFeature('qzone.timeline', 'qzone', 'QQ 空间', ['说说', '相册'], {
    context: ['account'],
    navigation: 'search',
    tools: ['get_qzone_profile'],
    docs: ['guide/album-qzone.md'],
  }),
  mail: defineFeature('mail.inbox', 'mail', 'QQ 邮箱', ['邮件'], {
    context: ['account'],
    navigation: 'search',
    tools: ['list_mail_folders', 'list_mail_messages'],
    docs: ['guide/qqmail.md'],
  }),
  channel: defineFeature('channels.inbox', 'channels', 'QQ 频道', ['频道'], {
    navigation: 'search',
    docs: ['guide/album-qzone.md'],
  }),
  'guild-direct': defineFeature('channels.direct-messages', 'channels', '频道私聊', [], {
    navigation: 'search',
    tools: ['list_guild_direct_sessions', 'get_guild_direct_messages'],
    docs: ['guide/album-qzone.md#feature-channels.direct-messages'],
  }),
  annual: defineFeature('analysis.annual-report', 'analysis', '年度报告', ['年度总结'], {
    parentId: 'analysis.workspace',
    navigation: 'search',
    docs: ['guide/analytics.md'],
  }),
  dressup: defineFeature('appearance.catalog', 'appearance', '个性装扮', ['装扮商城'], {
    docs: ['guide/emoji-resources.md'],
    tools: ['get_dress_mall', 'get_dress_resource_url'],
  }),
  tasks: defineFeature('export.tasks', 'export', '任务', ['导出进度', '下载任务'], {
    context: ['account'],
    navigation: 'search',
  }),
  assistant: defineFeature('assistant.chat', 'assistant', 'WeQ 助手', ['AI 助手', '智能助手'], {
    navigation: 'search',
    docs: ['guide/assistant.md'],
  }),
  analysis: defineFeature(
    'analysis.workspace',
    'analysis',
    '分析与洞察',
    ['分析', '数据分析', '聊天分析', '统计', '洞察'],
    {
      summary: '聚合定向分析、年度报告、群交集、社交星轨与表情包博物馆。',
      context: ['account'],
      navigation: 'search',
      docs: ['guide/analytics.md'],
    },
  ),
  export: defineFeature(
    'export.workspace',
    'export',
    '归档与导出',
    ['导出', '导出聊天记录', '备份聊天', '归档'],
    {
      context: ['account'],
      navigation: 'search',
      docs: ['guide/export.md'],
    },
  ),
  calendar: defineFeature(
    'messages.calendar',
    'messages',
    '时光日历',
    ['会话日历', '会话总日历', '聊天日期', '历年同日'],
    {
      parentId: 'messages.inbox',
      context: ['account'],
      navigation: 'search',
      summary: '按日期与对象查看每日会话与历年同日记忆，支持定位原消息与进入时光机。',
      docs: ['guide/chat-view.md#feature-messages.calendar'],
    },
  ),
  composition: defineFeature(
    'messages.composition',
    'messages',
    '合成',
    ['合成聊天记录', '合并转发'],
    {
      navigation: 'search',
      docs: ['guide/chat-view.md'],
    },
  ),
  backfill: defineFeature(
    'messages.history-backfill',
    'messages',
    '拉取漫游消息',
    ['漫游消息', '补全聊天记录', '漫游补录'],
    {
      navigation: 'search',
      docs: ['guide/chat-view.md'],
    },
  ),
  settings: defineFeature('settings.workspace', 'settings', '设置', [], {
    docs: ['guide/settings.md'],
  }),
  tools: defineFeature('general.workspace', 'general', '应用'),
  more: defineFeature('general.more', 'general', '更多'),
  'friend-notice': defineFeature('contacts.friend-notices', 'contacts', '好友通知', ['好友申请'], {
    context: ['account'],
    navigation: 'search',
  }),
  'group-notice': defineFeature('groups.notices', 'groups', '群通知', ['入群申请'], {
    context: ['account'],
    navigation: 'search',
  }),
  'group-intersection': defineFeature(
    'groups.intersection',
    'groups',
    '群交集',
    ['群成员重合', '关系图谱', '群友圈子', '群聊网络'],
    {
      parentId: 'analysis.workspace',
      context: ['account'],
      navigation: 'search',
      docs: ['guide/relation-graph.md#feature-groups.intersection'],
    },
  ),
  'star-orbit': defineFeature(
    'analysis.star-orbit',
    'analysis',
    '社交星轨',
    ['星轨', '关系星轨', '互动星轨', '延时回放'],
    {
      parentId: 'analysis.workspace',
      summary: '按月查看好友与群聊的互动轨迹与变化。',
      context: ['account'],
      navigation: 'search',
      docs: ['guide/analytics.md'],
    },
  ),
  'meme-museum': defineFeature(
    'analysis.meme-museum',
    'analysis',
    '表情包博物馆',
    ['梗图博物馆', '斗图考古', '梗起源', '表情包考古'],
    {
      parentId: 'analysis.workspace',
      summary: '增量收录表情与高频复用梗图，追踪首发起源与跨群扩散链。',
      context: ['account'],
      navigation: 'search',
      docs: ['guide/emoji-resources.md'],
    },
  ),
  'on-this-day': defineFeature(
    'analysis.on-this-day',
    'analysis',
    '那年今日',
    ['历史今日', '往年今日', '随机看一天', '同日回顾'],
    {
      parentId: 'messages.calendar',
      summary: '按北京时间查看历年同日聊天记录，支持随机抽取一天回顾。',
      context: ['account'],
      navigation: 'search',
      docs: ['guide/homepage.md'],
    },
  ),
};
