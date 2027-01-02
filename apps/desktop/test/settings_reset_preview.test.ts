// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { DEFAULT_APP_SETTINGS, DEFAULT_INTENT_SENSE_CONFIG } from '@weq/service';
import { DEFAULT_AI_PRIVACY_SETTINGS } from '@weq/service/ai-privacy';
import { preferenceDefaults } from '@weq/service/client-preferences';
import { DEFAULT_CONTACT_CARD } from '@weq/service/contact-card';
import {
  GROUP_EVENTS_TUNING,
  GROUP_EVENTS_TUNING_KEYS,
  groupEventsTuningCardId,
} from '@weq/service/group-events-tuning';
import { DEFAULT_MAIL_IMAGE_DISPLAY_MODE } from '@weq/service/mail-wire';
import { DEFAULT_NOTIFICATION_EVENTS } from '@weq/service/notification-settings';
import type { DEFAULT_MONITOR_SETTINGS } from '@weq/service/performance';
import {
  APP_SETTING_FIELDS,
  CLIENT_SETTING_FIELDS,
  INTENT_SETTING_FIELDS,
  SETTINGS_FIELDS,
} from '@weq/service/settings-catalog';
import type { SettingsResetItem } from '../src/shared/settings_reset';
import {
  describeSettingsReset,
  formatResetModalTitle,
  formatResetValue,
  RESET_ENUM_VALUE_LABELS,
} from '../src/renderer/src/lib/settingsResetPreview';

const item = (id: string, current: unknown, defaultValue: unknown): SettingsResetItem => ({
  id,
  current,
  defaultValue,
  label: '合成设置',
  scope: '全局',
});

describe('恢复默认设置的可读预览', () => {
  it('通知预览列出变化的渠道和被清除的会话例外', () => {
    const next = DEFAULT_NOTIFICATION_EVENTS;
    const current = { ...next, mail: { banner: false, system: false } };
    expect(
      describeSettingsReset(item('notification-events:notificationEvents', current, next)),
    ).toEqual([{ label: '新邮件', text: '不通知 → 应用内横幅与系统通知' }]);
    expect(
      describeSettingsReset(
        item(
          'notification-scopes:mentionMe',
          { mode: 'all', count: 0, overrides: 2 },
          { mode: 'all', count: 0, overrides: 0 },
        ),
      ),
    ).toEqual([
      { label: '当前', text: '全部适用会话，有 2 个会话单独设置' },
      { label: '恢复后', text: '全部适用会话' },
    ]);
  });
  it('主页预览包含显示主页与优先展示 QQ 秀', () => {
    expect(
      describeSettingsReset(
        item(
          'home:home',
          { showHome: false, preferQqShow: false },
          { showHome: true, preferQqShow: true },
        ),
      ),
    ).toEqual([
      { label: '显示主页', text: '关闭 → 开启' },
      { label: '优先展示 QQ 秀', text: '关闭 → 开启' },
    ]);
    expect(
      describeSettingsReset(
        item(
          'main-navigation-layout:mainNavigationLayout',
          {
            top: ['messages'],
            bottom: [],
            menu: ['settings'],
            hidden: [],
            tasksPlacement: 'hidden',
          },
          {
            top: ['home', 'messages'],
            bottom: ['settings'],
            menu: [],
            hidden: [],
            tasksPlacement: 'menu-entry',
          },
        ),
      ),
    ).toEqual([
      {
        label: '合成设置',
        text: '置顶 1、置底 0、菜单 1、隐藏 0（任务：隐藏） → 置顶 2、置底 1、菜单 0、隐藏 0（任务：菜单工具入口）',
      },
    ]);
  });
  it('四类默认模型清空与群聊默认回退显示对应能力，不混用聊天文案', () => {
    expect(formatResetValue(null, 'api-default:model')).toBe('未设置默认聊天模型');
    expect(formatResetValue(null, 'api-default:vision-model')).toBe('未设置默认视觉模型');
    expect(formatResetValue(null, 'api-default:embedding-model')).toBe('未设置默认向量模型');
    expect(formatResetValue(null, 'api-default:image-model')).toBe('未设置默认生图模型');
    expect(formatResetValue({ useDefault: true }, 'group-events-model:imageProviderRef')).toBe(
      '使用默认生图模型',
    );
    expect(formatResetValue(null, 'group-events-model:imageProviderRef')).toBe('使用默认生图模型');
    expect(formatResetValue({ useDefault: true }, 'group-events-model:textProviderRef')).toBe(
      '使用默认聊天模型',
    );
    expect(formatResetValue('', 'group-events-model:textReasoningEffort')).toBe('跟随模型');
    expect(formatResetValue('classic', 'group-events-comic:comicStyle')).toBe('原版漫画');
    expect(formatResetValue('scp_dossier', 'group-events-comic:comicStyle')).toBe(
      'SCP 异常调查档案风',
    );
    expect(formatResetValue('1536x1024', 'group-events-comic:comicImageSize')).toBe(
      '横版（1536×1024）',
    );
    expect(formatResetValue(24, 'group-events-range:autoCheckIntervalHours')).toBe('24 小时');
  });
  it('预览自动获取原图大小上限将 0 展示为不限大小', () => {
    expect(formatResetValue(0, 'chat-image-preview:autoDownloadPreviewOriginalMaxMiB')).toBe(
      '不限大小',
    );
    expect(formatResetValue(5, 'chat-image-preview:autoDownloadPreviewOriginalMaxMiB')).toBe(
      '5 MiB',
    );
    expect(formatResetValue(0, 'data-saver:dataSaverPreviewOriginalMaxMiB')).toBe('不限大小');
    expect(formatResetValue(0.5, 'data-saver:dataSaverPreviewOriginalMaxMiB')).toBe('0.5 MiB');
    expect(formatResetValue(1, 'data-saver:dataSaverPreviewOriginalMaxMiB')).toBe('1 MiB');
  });
  it('省流量卡片按中文设置名展示实际变化，不输出内部字段', () => {
    const defaults = {
      dataSaverMode: 'auto',
      dataSaverImageLoading: 'thumbnail',
      dataSaverPreviewOriginal: true,
      dataSaverPreviewOriginalMaxMiB: 0.5,
      dataSaverPauseAi: false,
      dataSaverLargeMiB: 10,
      dataSaverDress: false,
    };
    expect(
      describeSettingsReset(
        item(
          'data-saver:preferences',
          {
            ...defaults,
            dataSaverMode: 'always',
            dataSaverPreviewOriginal: false,
            dataSaverPreviewOriginalMaxMiB: 0,
            dataSaverPauseAi: true,
            dataSaverLargeMiB: 25,
          },
          defaults,
        ),
      ),
    ).toEqual([
      { label: '省流量模式', text: '开启 → 跟随系统' },
      { label: '预览时自动获取原图', text: '关闭 → 开启' },
      { label: '预览原图大小上限', text: '不限大小 → 0.5 MiB' },
      { label: '暂停自动联网 AI', text: '开启 → 关闭' },
      { label: '大文件暂停阈值', text: '25 MiB → 10 MiB' },
    ]);
  });
  it('名片只列出实际改变的中文字段和分区顺序', () => {
    const target = structuredClone(DEFAULT_CONTACT_CARD);
    target.visible.school = false;
    const current = structuredClone(DEFAULT_CONTACT_CARD);
    current.visible.school = true;
    current.visible.age = false;
    const gender = current.order.indexOf('gender');
    const age = current.order.indexOf('age');
    [current.order[gender], current.order[age]] = [current.order[age]!, current.order[gender]!];
    expect(describeSettingsReset(item('contact-card:contactCard', current, target))).toEqual([
      { label: '将显示', text: '年龄' },
      { label: '将隐藏', text: '学校' },
      {
        label: '个人资料顺序',
        text: '性别 → 年龄 → 生日 → 星座 → 生肖 → 血型 → 所在地 → 学校 → 职业 → 公司 → 邮箱 → 个人说明 → 感情状况 → 公司所在地 → 公司详细地址',
      },
    ]);
  });
  it('默认名片给出简短摘要，群资料顺序使用中文名称', () => {
    expect(
      describeSettingsReset(
        item('contact-card:contactCard', DEFAULT_CONTACT_CARD, DEFAULT_CONTACT_CARD),
      ),
    ).toEqual([{ label: '已是默认', text: '字段显示与排列顺序均为默认设置' }]);
    const current = structuredClone(DEFAULT_CONTACT_CARD);
    current.groupOrder.reverse();
    const names = current.order.indexOf('senderNameHistory');
    const clients = current.order.indexOf('clientHistory');
    [current.order[names], current.order[clients]] = [
      current.order[clients]!,
      current.order[names]!,
    ];
    expect(
      describeSettingsReset(item('contact-card:contactCard', current, DEFAULT_CONTACT_CARD)),
    ).toEqual([
      {
        label: '历史记录顺序',
        text: '历史称呼 → 使用过的客户端',
      },
      {
        label: '群内资料顺序',
        text: '退群状态 → 群昵称 → 群角色 → 专属头衔 → 群内等级 → 群荣誉 → 原群魅力 → 原群魅力积分 → 入群时间 → 邀请关系 → 最后群发言时间 → 禁言截止',
      },
    ]);
  });
  it('AI 隐私按子字段列出变化，包含群聊事件备注许可', () => {
    expect(
      describeSettingsReset(
        item(
          'ai-privacy-policy:aiPrivacy',
          {
            ...DEFAULT_AI_PRIVACY_SETTINGS,
            groupNamePriority: 'nickname',
            anonymizeGroupEvents: true,
          },
          DEFAULT_AI_PRIVACY_SETTINGS,
        ),
      ),
    ).toEqual([
      { label: '群聊称呼优先', text: 'QQ 昵称优先 → 群名片优先' },
      { label: '整理群聊事件时替换称呼', text: '开启 → 关闭' },
    ]);
    expect(
      describeSettingsReset(
        item(
          'ai-privacy-policy:aiPrivacy',
          { ...DEFAULT_AI_PRIVACY_SETTINGS, allowRemarkInGroupEvents: true },
          DEFAULT_AI_PRIVACY_SETTINGS,
        ),
      ),
    ).toEqual([{ label: '群聊事件与漫画使用备注', text: '开启 → 关闭' }]);
    expect(
      describeSettingsReset(
        item(
          'ai-privacy-policy:aiPrivacy',
          DEFAULT_AI_PRIVACY_SETTINGS,
          DEFAULT_AI_PRIVACY_SETTINGS,
        ),
      ),
    ).toEqual([{ label: '已是默认', text: '称呼与匿名策略均为默认设置' }]);
  });
  it('链接预览、翻页限速与 SSE 调优只展示实际变化的子项', () => {
    expect(
      describeSettingsReset(
        item(
          'message-content:linkPreview',
          { enabled: true, autoFetch: true, screenshot: false },
          { enabled: true, autoFetch: false, screenshot: false },
        ),
      ),
    ).toEqual([{ label: '自动联网补全链接预览', text: '开启 → 关闭' }]);
    expect(
      describeSettingsReset(
        item(
          'qzone-pagination:qzonePagination',
          { windowSeconds: 20, maxPages: 5 },
          { windowSeconds: 10, maxPages: 5 },
        ),
      ),
    ).toEqual([{ label: '翻页时间窗口', text: '20 秒 → 10 秒' }]);
    expect(
      describeSettingsReset(
        item(
          'sse-tuning:tuning',
          { debounceMs: 2000, massThreshold: 80 },
          { debounceMs: 2000, massThreshold: 50 },
        ),
      ),
    ).toEqual([{ label: '大量消息阈值', text: '80 条 → 50 条' }]);
  });
  it('增强包自动更新展示中文名称和开启／关闭差异', () => {
    expect(
      describeSettingsReset(
        item(
          'enhancement-updates:autoUpdatePacks',
          ['voice', 'dress', 'custom-pack'],
          ['text', 'dress', 'market-emoji'],
        ),
      ),
    ).toEqual([
      { label: '将开启', text: '本地文字识别、商城表情目录' },
      { label: '将关闭', text: '本地语音转写、custom-pack' },
    ]);
    expect(formatResetValue([], 'enhancement-updates:autoUpdatePacks')).toBe('全部关闭');
    expect(formatResetValue(['text', 'market-emoji'], 'enhancement-updates:autoUpdatePacks')).toBe(
      '本地文字识别、商城表情目录',
    );
    expect(
      describeSettingsReset(
        item(
          'enhancement-updates:autoUpdatePacks',
          ['dress', 'text', 'market-emoji'],
          ['text', 'dress', 'market-emoji'],
        ),
      ),
    ).toEqual([
      { label: '当前', text: '装扮离线索引、本地文字识别、商城表情目录' },
      { label: '恢复后', text: '本地文字识别、装扮离线索引、商城表情目录' },
    ]);
  });
  it('弹窗标题仅在中英文边界补空格', () => {
    expect(formatResetModalTitle('AI 隐私')).toBe('恢复 AI 隐私默认设置？');
    expect(formatResetModalTitle('OneBot')).toBe('恢复 OneBot 默认设置？');
    expect(formatResetModalTitle('主题与布局')).toBe('恢复主题与布局默认设置？');
  });
  it('复杂值不泄露 JSON 或内部会话标识', () => {
    expect(formatResetValue({ enabled: true, autoFetch: false, screenshot: false })).toBe(
      '链接预览：开启；联网补全：关闭；网页截图：关闭',
    );
    expect(formatResetValue([{ kind: 'c2c', conv: 'synthetic-id' }], 'typing:selection')).toBe(
      '已选择 1 个会话',
    );
    expect(formatResetValue([], 'typing:selection')).toBe('未选择会话');
    expect(formatResetValue({ futureField: true })).toBe('自定义配置');
  });
  it('同一枚举在不同设置中保留实际含义，并补充单位', () => {
    expect(formatResetValue('all', 'recall-scope:scope')).toBe('全部会话');
    expect(formatResetValue('selected', 'recall-scope:scope')).toBe('指定会话');
    expect(formatResetValue('all', 'typing:mode')).toBe('永久全选');
    expect(formatResetValue('selected', 'typing:mode')).toBe('按会话勾选');
    expect(formatResetValue('off', 'message-content:showInputStatusEvents')).toBe('不显示');
    expect(formatResetValue('unsent', 'message-content:showInputStatusEvents')).toBe('仅未发送');
    expect(formatResetValue('all', 'message-content:showInputStatusEvents')).toBe('全部');
    expect(formatResetValue(true, 'message-content:showMessageHoverActions')).toBe('开启');
    expect(formatResetValue(false, 'message-content:showMessageHoverActions')).toBe('关闭');
    expect(formatResetValue('manual', 'mail:image-display')).toBe('手动显示');
    expect(formatResetValue('inline', 'mail:image-display')).toBe('仅内嵌');
    expect(formatResetValue('all', 'mail:image-display')).toBe('全部显示');
    expect(formatResetValue('off', 'recall-scope:method')).toBe('关闭');
    expect(formatResetValue('weq', 'recall-scope:method')).toBe('仅在 WeQ 中保留');
    expect(formatResetValue('proxy', 'recall-scope:method')).toBe(
      '在 WeQ 和本机 QQ 中保留（代理拦截）',
    );
    expect(formatResetValue('database', 'recall-scope:method')).toBe(
      '在 WeQ 和本机 QQ 中保留（数据库触发器拦截）',
    );
    expect(formatResetValue('vm', 'qq-signing:qqSigningMode')).toBe('VM');
    expect(formatResetValue('sign_core', 'qq-signing:qqSigningMode')).toBe('sign_core');
    expect(formatResetValue('qq', 'voice-online:priority')).toBe('QQ 在线');
    expect(formatResetValue('qq', 'ocr-online:priority')).toBe('QQ 在线');
    expect(formatResetValue('auto', 'intent-basic:localResource')).toBe('自动选择');
    expect(formatResetValue('laya-multilingual', 'intent-basic:localResource')).toBe(
      'Laya 多语言 ONNX',
    );
    expect(formatResetValue('auto', 'profile-basic:profileLocalModelId')).toBe('自动选择');
    expect(formatResetValue('laya-multilingual', 'profile-basic:profileLocalModelId')).toBe(
      'Laya 多语言 ONNX',
    );
    expect(formatResetValue('quit', 'window:windowCloseBehavior')).toBe('直接退出');
    expect(formatResetValue('last', 'startup-page:startupPage')).toBe('上次退出时所在页面');
    expect(formatResetValue(0, 'qzone-public-refresh:qzonePublicRefreshCooldownMinutes')).toBe(
      '不冷却',
    );
    expect(formatResetValue('light', 'theme-mode:preference')).toBe('浅色');
    expect(formatResetValue('paper', 'theme-background:background')).toBe('纸感');
    expect(formatResetValue('telegram', 'theme-components:style')).toBe('电报');
    expect(formatResetValue('inside', 'message-content:bubbleSenderNamePlacement')).toBe('气泡内');
    expect(formatResetValue('outside', 'message-content:bubbleSenderNamePlacement')).toBe('气泡外');
    expect(formatResetValue(true, 'message-content:coloredGroupSenderName')).toBe('开启');
    expect(formatResetValue('inside', 'message-content:messageTimePlacement')).toBe('气泡内');
    expect(formatResetValue('all', 'message-content:bubbleAvatarScope')).toBe('全部显示');
    expect(formatResetValue('others', 'message-content:bubbleAvatarScope')).toBe('隐藏自己');
    expect(formatResetValue('group-others', 'message-content:bubbleAvatarScope')).toBe(
      '仅群聊他人',
    );
    expect(formatResetValue('top', 'message-content:bubbleAvatarAlign')).toBe('贴顶');
    expect(formatResetValue('bottom', 'message-content:bubbleAvatarAlign')).toBe('贴底');
    expect(formatResetValue('standard', 'message-content:quoteBlockStyle')).toBe('默认样式');
    expect(formatResetValue('accent-bar', 'message-content:quoteBlockStyle')).toBe('彩色竖条');
    expect(formatResetValue('inside', 'message-content:reactionPlacement')).toBe('气泡内');
    expect(formatResetValue('classic', 'chat-composer:composerLayout')).toBe('经典');
    expect(formatResetValue('compact', 'chat-composer:composerLayout')).toBe('单行紧凑');
    expect(formatResetValue('keep', 'reading:readingPositionJumpMode')).toBe('切回后仍提示');
    expect(formatResetValue('space', 'qzone-person:qzonePersonClickAction')).toBe('进入对方空间');
    expect(formatResetValue(0, 'logs:logRetentionDays')).toBe('不限时长');
    expect(formatResetValue(0, 'logs:logCapacityMiB')).toBe('不限容量');
    expect(formatResetValue(5, 'toast:successSeconds')).toBe('5 秒');
    expect(formatResetValue(256, 'image-cache:chatImageCacheMiB')).toBe('256 MiB');
    expect(formatResetValue(0, 'app-lock:autoLockMinutes')).toBe('不自动锁定');
    expect(formatResetValue(-1, 'toast:failureSeconds')).toBe('不自动关闭');
    expect(formatResetValue(-1, 'update:interval')).toBe('不自动检查');
    expect(formatResetValue(-1, 'suggestion-cache:suggestionExpiryMinutes')).toBe('永不过期');
    expect(formatResetValue(0, 'suggestion-cache:suggestionExpiryMinutes')).toBe('立即过期');
    expect(formatResetValue(true, 'damage-reminder:suppressDbDamageReminder')).toBe('不再提醒');
    expect(formatResetValue(['home', 'off'])).toBe('home、off');
    expect(formatResetValue(undefined)).toBe('当前状态未知');
    expect(formatResetValue('lowest', 'intent-basic:analysisReasoningEffort')).toBe('低思考');
    expect(formatResetValue('balanced', 'group-events-model:textReasoningEffort')).toBe('中等思考');
    expect(formatResetValue('prefer_off', 'intent-basic:analysisReasoningEffort')).toBe('自动关闭');
    expect(formatResetValue('off', 'suggestion-basic:suggestionReasoningEffort')).toBe('关闭');
    expect(formatResetValue('on', 'suggestion-basic:suggestionReasoningEffort')).toBe('开启');
    expect(formatResetValue('prefer_off', 'vision-analysis:vision-effort')).toBe('自动关闭');
    expect(formatResetValue('lowest', 'vision-analysis:vision-effort')).toBe('低思考');
    expect(formatResetValue('off', 'vision-analysis:vision-effort')).toBe('关闭');
    expect(formatResetValue('minimal', 'suggestion-basic:suggestionReasoningEffort')).toBe(
      'minimal',
    );
    expect(
      describeSettingsReset(
        item(
          'assistant-config:config',
          {
            model: null,
            reasoningEffort: 'on',
            permissionMode: 'sandbox',
            sendMode: 'boundary',
            localLightweight: false,
            customPrompt: false,
          },
          {
            model: { useDefault: true },
            reasoningEffort: '',
            permissionMode: 'unrestricted',
            sendMode: 'queue',
            localLightweight: true,
            customPrompt: true,
          },
        ),
      ),
    ).toEqual([
      { label: '默认聊天模型', text: '使用默认聊天模型 → 使用默认聊天模型' },
      { label: '默认思考强度', text: '开启 → 跟随模型' },
      { label: '本地模型轻量模式', text: '关闭 → 开启' },
      { label: '运行模式', text: '沙箱模式 → 任意权限' },
      { label: '额外提示词', text: '未设置 → 已配置' },
      { label: '运行中默认发送方式', text: '下一步补充 → 排队发送' },
    ]);
  });

  it('所有登记的枚举字段都有逐字段文案映射且不存在悬空或未翻译项', () => {
    const fieldIds = new Set(SETTINGS_FIELDS.map((field) => field.id));
    // 真实专有名词/模型标识允许保留原文。
    const verbatimAllowed = new Set(['sign_core', 'QWeQ-NineBird-v1']);
    for (const [id, table] of Object.entries(RESET_ENUM_VALUE_LABELS)) {
      expect(fieldIds.has(id), `悬空的枚举映射：${id}`).toBe(true);
      for (const [raw, label] of Object.entries(table)) {
        const rendered = formatResetValue(raw, id);
        expect(rendered, `${id}=${raw}`).toBe(label);
        expect(rendered.trim().length, `${id}=${raw} 不可为空`).toBeGreaterThan(0);
        if (!verbatimAllowed.has(raw)) {
          expect(rendered, `${id}=${raw} 不应原样暴露内部值`).not.toBe(raw);
        }
      }
    }

    // 防止新增非布尔、非数值设置项时漏配可读格式器。
    const customFormattedIds = new Set([
      'notification-events:notificationEvents',
      'home:home',
      'main-navigation-layout:mainNavigationLayout',
      'contact-card:contactCard',
      'message-content:linkPreview',
      'ai-privacy-policy:aiPrivacy',
      'qzone-pagination:qzonePagination',
      'theme-accent:accent',
      'intent-basic:providerRef',
      'intent-basic:analysisReasoningEffort',
      'suggestion-basic:suggestionProviderRef',
      'suggestion-basic:suggestionReasoningEffort',
      'suggestion-fallback:suggestionFallbackTexts',
      'profile-basic:profileProviderRef',
      'profile-basic:profileReasoningEffort',
      'startup-system:autostart',
      'enhancement-updates:autoUpdatePacks',
      'qq-status-reminders:runtime',
      'typing:selection',
      'api-default:model',
      'api-default:vision-model',
      'vision-analysis:vision-effort',
      'api-default:embedding-model',
      'api-default:image-model',
      'api-default:max-output',
      'group-events-model:textProviderRef',
      'group-events-model:textReasoningEffort',
      'group-events-model:imageProviderRef',
      'group-events-comic:comicStyle',
      'group-events-comic:customStylePrompt',
      'group-events-comic:comicImageSize',
      'assistant-config:config',
      'ocr-online:autoReceivedTargets',
      'auto-enter:account',
      'data-saver:temporary',
      'data-saver:preferences',
      'rkey:enabled',
      'onebot:config',
      'sse-targets:enabled',
      'sse-tuning:tuning',
      'recall-scope:targets',
    ]);
    const isCovered = (id: string, directory?: boolean) =>
      directory === true ||
      Object.hasOwn(RESET_ENUM_VALUE_LABELS, id) ||
      customFormattedIds.has(id) ||
      id.startsWith('notification-scopes:');

    for (const field of APP_SETTING_FIELDS) {
      const sample = DEFAULT_APP_SETTINGS[field.key];
      if (typeof sample !== 'boolean' && typeof sample !== 'number') {
        expect(isCovered(field.id, field.directory), `APP 设置缺少可读格式器：${field.id}`).toBe(
          true,
        );
      }
    }
    for (const field of CLIENT_SETTING_FIELDS) {
      const sample = preferenceDefaults[field.key];
      if (typeof sample !== 'boolean' && typeof sample !== 'number') {
        expect(isCovered(field.id, field.directory), `CLIENT 设置缺少可读格式器：${field.id}`).toBe(
          true,
        );
      }
    }
    for (const field of INTENT_SETTING_FIELDS) {
      const sample = DEFAULT_INTENT_SENSE_CONFIG[field.key];
      if (typeof sample !== 'boolean' && typeof sample !== 'number') {
        expect(isCovered(field.id, field.directory), `INTENT 设置缺少可读格式器：${field.id}`).toBe(
          true,
        );
      }
    }
    const runtimeSamples: Readonly<Record<string, unknown>> = {
      'startup-system:autostart': false,
      'enhancement-updates:autoCheck': true,
      'enhancement-updates:autoUpdatePacks': ['text'],
      'toast:successSeconds': 3,
      'toast:failureSeconds': -1,
      'toast:messageSeconds': 6,
      'qq-status-reminders:runtime': { banner: true, system: true },
      'app-lock:enabled': false,
      'app-lock:method': 'totp',
      'message-content:autoTranscribe': false,
      'typing:mode': 'off',
      'typing:selection': [],
      'call-content:mode': 'mixed',
      'call-content:systemAudio': false,
      'call-trace:udpTrace': false,
      'api-default:model': null,
      'api-default:vision-model': null,
      'vision-analysis:vision-effort': 'prefer_off',
      'api-default:embedding-model': null,
      'api-default:image-model': null,
      'api-default:context-window': 128000,
      'api-default:max-output': null,
      'group-events-model:enabled': false,
      'group-events-model:analysisMode': 'manual',
      'group-events-model:textProviderRef': { useDefault: true },
      'group-events-model:textReasoningEffort': 'balanced',
      'group-events-model:imageProviderRef': { useDefault: true },
      'group-events-defaults:defaultCollectQuotes': true,
      'group-events-defaults:defaultAutoComic': false,
      'group-events-comic:comicStyle': 'classic',
      'group-events-comic:customStylePrompt': '',
      'group-events-comic:comicImageSize': '1024x1536',
      'assistant-config:config': {},
      'assistant-images:mode': 'vision',
      'intent-basic:imageMode': 'ocr',
      'intent-basic:localResource': 'auto',
      'suggestion-basic:imageMode': 'ocr',
      'profile-basic:imageMode': 'ocr',
      'performance-recording:mode': 'light' as typeof DEFAULT_MONITOR_SETTINGS.mode,
      'logs:nativeDebug': false,
      'voice-online:priority': 'local',
      'ocr-online:priority': 'local',
      'voice-online:concurrency': 5,
      'ocr-online:concurrency': 5,
      'ocr-online:prefilter': false,
      'ocr-online:autoDownloadOriginal': true,
      'ocr-online:autoMode': 'off',
      'ocr-online:autoReceivedTargets': [],
      'ocr-online:autoIncludeStickers': false,
      'auto-enter:account': null,
      'data-saver:temporary': '无临时设置',
      'data-saver:preferences': {},
      'rkey:enabled': null,
      'mcp:enabled': false,
      'onebot:config': 0,
      'sse-targets:enabled': null,
      'sse-tuning:tuning': { debounceMs: 2000, massThreshold: 50 },
      'assistant:enabled': false,
      'web:enabled': false,
      'remote:enabled': false,
      'remote:tailscale': false,
      'update:interval': 60,
      'update:prerelease': false,
      'navigation-badges:unread': true,
      'mail:poll-interval': 1,
      'mail:image-display': DEFAULT_MAIL_IMAGE_DISPLAY_MODE,
      'recall-scope:method': 'off',
      'recall-scope:scope': 'all',
      'recall-scope:targets': [],
      ...Object.fromEntries(
        GROUP_EVENTS_TUNING_KEYS.map((key) => [
          `${groupEventsTuningCardId(GROUP_EVENTS_TUNING[key].group)}:${key}`,
          GROUP_EVENTS_TUNING[key].default,
        ]),
      ),
      'external-chatpic:enabled': false,
    };
    for (const field of SETTINGS_FIELDS.filter((entry) => entry.source === 'runtime')) {
      if (field.directory || field.id.startsWith('notification-scopes:')) continue;
      expect(
        field.id in runtimeSamples,
        `新增 RUNTIME 设置需核对可读格式器并补充样本：${field.id}`,
      ).toBe(true);
      const sample = runtimeSamples[field.id];
      if (typeof sample !== 'boolean' && typeof sample !== 'number') {
        expect(isCovered(field.id), `RUNTIME 设置缺少可读格式器：${field.id}`).toBe(true);
      }
    }
  });
});
