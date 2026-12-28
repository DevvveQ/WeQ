import { describe, expect, it } from 'vitest';
import { DEFAULT_AI_PRIVACY_SETTINGS } from '@weq/service/ai-privacy';
import { DEFAULT_CONTACT_CARD } from '@weq/service/contact-card';
import { DEFAULT_NOTIFICATION_EVENTS } from '@weq/service/notification-settings';
import type { SettingsResetItem } from '../src/shared/settings_reset';
import {
  describeSettingsReset,
  formatResetModalTitle,
  formatResetValue,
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
    ).toEqual([{ label: '新邮件', text: '不通知 → 仅系统通知' }]);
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
    expect(formatResetValue(1, 'data-saver:dataSaverPreviewOriginalMaxMiB')).toBe('1 MiB');
  });
  it('省流量卡片按中文设置名展示实际变化，不输出内部字段', () => {
    const defaults = {
      dataSaverMode: 'auto',
      dataSaverImageLoading: 'thumbnail',
      dataSaverPreviewOriginal: false,
      dataSaverPreviewOriginalMaxMiB: 1,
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
            dataSaverPreviewOriginal: true,
            dataSaverPreviewOriginalMaxMiB: 0,
            dataSaverLargeMiB: 25,
          },
          defaults,
        ),
      ),
    ).toEqual([
      { label: '省流量模式', text: '开启 → 跟随系统' },
      { label: '预览时自动获取原图', text: '开启 → 关闭' },
      { label: '预览原图大小上限', text: '不限大小 → 1 MiB' },
      { label: '大文件暂停阈值', text: '25 MiB → 10 MiB' },
    ]);
  });
  it('名片只列出实际改变的中文字段和分区顺序', () => {
    const current = structuredClone(DEFAULT_CONTACT_CARD);
    current.visible.school = true;
    current.visible.age = false;
    const gender = current.order.indexOf('gender');
    const age = current.order.indexOf('age');
    [current.order[gender], current.order[age]] = [current.order[age]!, current.order[gender]!];
    expect(
      describeSettingsReset(item('contact-card:contactCard', current, DEFAULT_CONTACT_CARD)),
    ).toEqual([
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
        text: '退群状态 → 群昵称 → 群角色 → 专属头衔 → 群等级 → 入群时间 → 最后群发言时间 → 禁言截止',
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
    expect(formatResetValue('all', 'typing:mode')).toBe('全部会话');
    expect(formatResetValue('light', 'theme-mode:preference')).toBe('浅色');
    expect(formatResetValue('paper', 'theme-background:background')).toBe('纸感');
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
    expect(formatResetValue('prefer_off', 'vision-analysis:vision-effort')).toBe('自动关闭');
    expect(formatResetValue('lowest', 'vision-analysis:vision-effort')).toBe('低思考');
    expect(formatResetValue('off', 'vision-analysis:vision-effort')).toBe('关闭');
    expect(formatResetValue('minimal', 'suggestion-basic:suggestionReasoningEffort')).toBe(
      'minimal',
    );
  });
});
