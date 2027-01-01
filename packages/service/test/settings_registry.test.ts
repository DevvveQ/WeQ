import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_APP_SETTINGS } from '../src/bootstrap/user_config';
import { snapshotSelectiveSettings } from '../src/bootstrap/backup_selective';
import { validateSharedPreferences } from '../src/bootstrap/backup_settings';
import { SHARED_PREFERENCE_DEFINITIONS } from '../src/common/shared_preferences';
import { DEFAULT_INTENT_SENSE_CONFIG } from '../src/account/intent_sense';
import { preferenceDefaults, validatePreferencePatch } from '../src/common/client_preferences';
import {
  SETTINGS_CATALOG,
  SETTINGS_FIELDS,
  APP_SETTING_FIELDS,
  CLIENT_SETTING_FIELDS,
  INTENT_SETTING_FIELDS,
  SETTINGS_PAGE_LABELS,
  APP_SETTINGS_RESET_POLICY,
  listSettings,
  settingDefinition,
  globalSettingsDefaults,
} from '../src/common/settings_catalog';
import {
  SETTINGS_RESET_CARDS,
  planSettingsReset,
  resetCards,
} from '../src/common/settings_catalog/reset';
import { SETTINGS_KEYWORDS } from '../src/common/settings_catalog/keywords';

describe('设置统一注册表', () => {
  it('设置身份、恢复身份、页面与分区完整且唯一，不产生悬空绑定', () => {
    expect(new Set(SETTINGS_CATALOG.map((item) => item.id)).size).toBe(SETTINGS_CATALOG.length);
    expect(new Set(SETTINGS_FIELDS.map((item) => item.id)).size).toBe(SETTINGS_FIELDS.length);
    for (const field of SETTINGS_FIELDS) {
      const item = settingDefinition(field.settingId);
      const card = SETTINGS_RESET_CARDS.find(([, id]) => id === field.card);
      expect(card, field.id).toBeDefined();
      expect([item.section, ...item.from], field.id).toContain(card?.[0]);
      // 共用开关可在多个页面原位恢复，但每个绑定都必须对应同源的主入口。
      expect(
        SETTINGS_FIELDS.some(
          (binding) =>
            binding.settingId === field.settingId &&
            binding.source === field.source &&
            binding.key === field.key &&
            SETTINGS_RESET_CARDS.some(([page, id]) => page === item.section && id === binding.card),
        ),
        field.id,
      ).toBe(true);
      expect(item.fields, field.id).toContain(field);
    }
    for (const id of Object.keys(SETTINGS_KEYWORDS))
      expect(() => settingDefinition(id)).not.toThrow();
    for (const item of SETTINGS_CATALOG)
      expect(Object.hasOwn(SETTINGS_PAGE_LABELS, item.section)).toBe(true);
  });

  it('默认值只引用实际配置字段，新增必需应用字段必须登记恢复策略', () => {
    for (const field of APP_SETTING_FIELDS)
      expect(Object.hasOwn(DEFAULT_APP_SETTINGS, field.key), field.id).toBe(true);
    for (const field of CLIENT_SETTING_FIELDS)
      expect(Object.hasOwn(preferenceDefaults, field.key), field.id).toBe(true);
    for (const field of INTENT_SETTING_FIELDS)
      expect(Object.hasOwn(DEFAULT_INTENT_SENSE_CONFIG, field.key), field.id).toBe(true);
    expect(Object.keys(APP_SETTINGS_RESET_POLICY).sort()).toEqual(
      Object.keys(DEFAULT_APP_SETTINGS).sort(),
    );
  });

  it('公开枚举与前端、搜索使用相同稳定身份，未知页面不返回全部配置', () => {
    expect(listSettings().map((item) => item.id)).toEqual(SETTINGS_CATALOG.map((item) => item.id));
    expect(listSettings({ page: 'appearance' }).every((item) => item.page === 'appearance')).toBe(
      true,
    );
    expect(listSettings({ query: '  深色模式  ' }).map((item) => item.id)).toContain('theme-mode');
    expect(listSettings({ page: 'qq-proxy' }).map(({ id, page }) => [id, page])).toEqual([
      ['qq-proxy-connection', 'account'],
    ]);
    expect(listSettings({ page: 'qq-status-reminders' }).map(({ id }) => id)).toEqual([
      'qq-status-indicator',
      'qq-online-notification',
    ]);
    expect(listSettings({ query: '不存在的设置字段' })).toEqual([]);
    expect(() => listSettings({ page: 'not-a-page' })).toThrow('未知设置页面');
    for (const item of listSettings()) {
      expect(item).not.toHaveProperty('current');
      expect(item).not.toHaveProperty('value');
      expect(item.reset.every((field) => !('current' in field) && !('defaultValue' in field))).toBe(
        true,
      );
    }
  });

  it('全局恢复与本页规划器均尊重目录选择、差异与失败重试', () => {
    const items = [
      { id: 'value', current: true, defaultValue: false },
      { id: 'path', current: '/synthetic/custom', defaultValue: null, directory: true },
      { id: 'same', current: 1, defaultValue: 1 },
    ];
    expect(planSettingsReset(items).map((item) => item.id)).toEqual(['value']);
    expect(planSettingsReset(items, { directories: ['path'] }).map((item) => item.id)).toEqual([
      'value',
      'path',
    ]);
    expect(planSettingsReset(items, { retry: ['same'] }).map((item) => item.id)).toEqual(['same']);
    expect(planSettingsReset(items, { retry: [] })).toEqual([]);
    expect(() => planSettingsReset(items, { retry: ['foreign'] })).toThrow('不属于当前范围');
    expect(() => planSettingsReset(items, { directories: ['foreign'] })).toThrow('不属于当前范围');
  });

  it('浏览器设置与 Remote 的搜索和恢复范围独立，旧浏览器卡片仍能恢复', () => {
    expect(listSettings({ page: 'browser-access' }).map(({ id }) => id)).toEqual([
      'web-enabled',
      'web-autostart',
    ]);
    expect(listSettings({ page: 'remote' }).map(({ id }) => id)).toContain('remote-pairing');
    expect(listSettings({ page: 'remote' }).map(({ id }) => id)).not.toContain('web-enabled');
    expect(resetCards({ page: 'remote' }).map(([, card]) => card)).toEqual(['remote']);
    expect(resetCards({ page: 'browser-access' }).map(([, card]) => card)).toEqual(['web']);
    expect(resetCards({ page: 'remote', card: 'web' })).toEqual(
      resetCards({ page: 'browser-access' }),
    );
  });

  it('全局恢复按同一策略选择偏好、API 与连接配置，不修改输入', () => {
    const current = structuredClone(DEFAULT_APP_SETTINGS);
    current.home.showGreeting = !DEFAULT_APP_SETTINGS.home.showGreeting;
    current.mcp = { enabled: true, port: 39001, token: 'synthetic-only' };
    current.webServiceAutoStart = true;
    const unchanged = structuredClone(current);
    const kept = globalSettingsDefaults(current, DEFAULT_APP_SETTINGS, {});
    expect(kept.home).toEqual(DEFAULT_APP_SETTINGS.home);
    expect(kept.mcp).toEqual(current.mcp);
    expect(kept.webServiceAutoStart).toBe(true);
    const cleared = globalSettingsDefaults(current, DEFAULT_APP_SETTINGS, {
      clearApi: true,
      resetConnections: ['webServiceAutoStart'],
    });
    expect(cleared.mcp).toEqual(DEFAULT_APP_SETTINGS.mcp);
    expect(cleared.webServiceAutoStart).toBe(DEFAULT_APP_SETTINGS.webServiceAutoStart);
    expect(current).toEqual(unchanged);
    kept.home.showGreeting = !kept.home.showGreeting;
    expect(current).toEqual(unchanged);
  });

  it('防复发：共享偏好备份校验对称、resetId 不跨处复用、分组恢复不漏关键保留项', () => {
    // 1. 同一 settingId + source + key 不得在不同恢复卡片重复登记。
    const seenBindings = new Map<string, string>();
    for (const field of SETTINGS_FIELDS) {
      const token = `${field.settingId}:${field.source}:${field.key}`;
      expect(seenBindings.get(token), `${field.id} 重复登记了 ${token}`).toBeUndefined();
      seenBindings.set(token, field.card);
    }

    // 2. 所有 backup='settings' 的共享偏好分组必须出现在选择性备份导出并能通过校验。
    const selective = snapshotSelectiveSettings(DEFAULT_APP_SETTINGS, {
      sections: ['appearance', 'preferences'],
      accountConfigIds: [],
      databaseConfigIds: [],
      draftConfigIds: [],
      cloneConfigIds: [],
      includeApiKeys: false,
      includeServiceTokens: false,
    });
    const sharedExport = selective.app.sharedPreferences as Record<string, unknown>;
    for (const [group, spec] of Object.entries(SHARED_PREFERENCE_DEFINITIONS)) {
      if (spec.backup === 'settings')
        expect(
          Object.hasOwn(sharedExport, group),
          `选择性备份漏了 sharedPreferences.${group}`,
        ).toBe(true);
    }
    expect(() => validateSharedPreferences(sharedExport)).not.toThrow();
    expect(() =>
      validateSharedPreferences({
        groupEvents: { imageProviderRef: { providerId: 'p1', model: 'm1' } },
      }),
    ).not.toThrow();
    expect(() =>
      validateSharedPreferences({ groupEvents: { comicStyle: 'unknown-style' } }),
    ).toThrow();
    expect(() =>
      validateSharedPreferences({
        groupEvents: {
          analysisMode: 'manual',
          textReasoningEffort: '',
          defaultAutoAnalyze: false,
          comicImageSize: '1536x1024',
          autoCheckIntervalHours: 12,
          maxQuotesPerBatch: 0,
        },
      }),
    ).not.toThrow();
    expect(() =>
      validateSharedPreferences({ groupEvents: { autoCheckIntervalHours: 0 } }),
    ).toThrow();
    expect(() =>
      validateSharedPreferences({ groupEvents: { comicImageSize: '800x600' } }),
    ).toThrow();
    expect(() => validateSharedPreferences({ groupEvents: { groupOverrides: {} } })).toThrow();

    // 3. 前端设置卡片不得跨组件重复挂载同一个 resetId。
    const settingsDir = join(
      process.cwd(),
      '../../apps/desktop/src/renderer/src/components/settings',
    );
    const seenResetCards = new Map<string, string>();
    for (const file of readdirSync(settingsDir).filter((name) => name.endsWith('.tsx'))) {
      const content = readFileSync(join(settingsDir, file), 'utf8');
      for (const match of content.matchAll(/<Card\b[^>]*\bresetId="([^"]+)"/g)) {
        const id = match[1]!;
        expect(
          seenResetCards.get(id),
          `${file} 与 ${seenResetCards.get(id)} 重复挂载 resetId=${id}`,
        ).toBeUndefined();
        seenResetCards.set(id, file);
      }
    }

    // 4. 分组恢复边界核对：ptLoginCredentialsEnabled 随 accountPreferences 保留；
    //    startupPage 与 windowsStyleControls 不挂在 startup；externalRkey 随 services/api 重置；
    //    agentLab（含「API 服务」页全部设置）仅在 api 组开启时重置。
    const current = structuredClone(DEFAULT_APP_SETTINGS);
    current.startupPage = 'messages';
    current.ptLoginCredentialsEnabled = true;
    current.profileDecorationsAutoRefresh = true;
    current.windowsStyleControls = true;
    current.externalRkey = {
      servers: [{ id: 's1', name: 'S1', baseUrl: 'https://example.invalid', accessToken: 'tok' }],
      enabledServerId: 's1',
    };
    const modelRef = { providerId: 'p1', model: 'm1' };
    current.agentLab = {
      providers: [
        {
          id: 'p1',
          name: 'P1',
          vendor: 'custom',
          baseUrl: 'https://example.invalid/v1',
          apiKey: 'synthetic-key',
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      models: [
        {
          providerId: 'p1',
          id: 'm1',
          capabilities: ['chat', 'vision', 'embedding', 'image'],
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      defaultModel: modelRef,
      defaultVisionModel: modelRef,
      defaultVisionReasoningEffort: 'high',
      defaultEmbeddingModel: modelRef,
      defaultImageModel: modelRef,
      defaultContextWindowTokens: 200_000,
      defaultMaxOutputTokens: 2048,
    };
    const keepAccount = globalSettingsDefaults(current, DEFAULT_APP_SETTINGS, { groups: [] });
    expect(keepAccount.startupPage).toBe('home');
    expect(keepAccount.ptLoginCredentialsEnabled).toBe(true);
    expect(keepAccount.profileDecorationsAutoRefresh).toBe(true);
    expect(
      globalSettingsDefaults(current, DEFAULT_APP_SETTINGS, {
        groups: ['accountPreferences'],
      }).profileDecorationsAutoRefresh,
    ).toBe(false);
    expect(keepAccount.windowsStyleControls).toBe(false);
    expect(keepAccount.externalRkey.enabledServerId).toBe('s1');
    expect(keepAccount.agentLab).toEqual(current.agentLab);
    const clearServices = globalSettingsDefaults(current, DEFAULT_APP_SETTINGS, {
      groups: ['services'],
    });
    expect(clearServices.externalRkey).toEqual(DEFAULT_APP_SETTINGS.externalRkey);
    expect(clearServices.agentLab).toEqual(current.agentLab);
    const clearApi = globalSettingsDefaults(current, DEFAULT_APP_SETTINGS, { groups: ['api'] });
    expect(clearApi.agentLab).toEqual(DEFAULT_APP_SETTINGS.agentLab);
  });

  it('预览自动获取原图默认开启且大小上限校验合法整数与 0', () => {
    expect(preferenceDefaults.autoDownloadPreviewOriginal).toBe(true);
    expect(preferenceDefaults.autoDownloadPreviewOriginalMaxMiB).toBe(5);
    for (const valid of [0, 5, 1048576])
      expect(() =>
        validatePreferencePatch({ autoDownloadPreviewOriginalMaxMiB: valid }),
      ).not.toThrow();
    for (const invalid of [-1, 1.5, 1048577, '5', null])
      expect(() => validatePreferencePatch({ autoDownloadPreviewOriginalMaxMiB: invalid })).toThrow(
        'autoDownloadPreviewOriginalMaxMiB',
      );
  });

  it('还原 TG 共享偏好默认值、枚举校验与设置目录归属一致', () => {
    expect(preferenceDefaults).toMatchObject({
      bubbleSenderNamePlacement: 'outside',
      coloredGroupSenderName: false,
      messageTimePlacement: 'outside',
      bubbleAvatarScope: 'all',
      bubbleAvatarAlign: 'top',
      quoteBlockStyle: 'standard',
      reactionPlacement: 'outside',
      composerLayout: 'classic',
    });

    expect(() =>
      validatePreferencePatch({
        componentStyle: 'telegram',
        bubbleSenderNamePlacement: 'inside',
        coloredGroupSenderName: true,
        messageTimePlacement: 'inside',
        bubbleAvatarScope: 'group-others',
        bubbleAvatarAlign: 'bottom',
        quoteBlockStyle: 'accent-bar',
        reactionPlacement: 'inside',
        composerLayout: 'compact',
      }),
    ).not.toThrow();

    for (const [key, invalid] of [
      ['componentStyle', 'unknown-style'],
      ['bubbleSenderNamePlacement', 'top'],
      ['coloredGroupSenderName', 'yes'],
      ['messageTimePlacement', 'center'],
      ['bubbleAvatarScope', 'self'],
      ['bubbleAvatarAlign', 'middle'],
      ['quoteBlockStyle', 'pill'],
      ['reactionPlacement', 'bottom'],
      ['composerLayout', 'minimal'],
    ] as const) {
      expect(() => validatePreferencePatch({ [key]: invalid }), key).toThrow(key);
    }

    const messageContentIds = new Set(listSettings({ page: 'message-content' }).map((s) => s.id));
    for (const id of [
      'bubble-sender-name-placement',
      'colored-group-sender-name',
      'message-time-placement',
      'bubble-avatar-scope',
      'bubble-avatar-align',
      'quote-block-style',
      'reaction-placement',
    ]) {
      expect(messageContentIds.has(id), id).toBe(true);
    }
    expect(listSettings({ page: 'chat-interaction' }).map((s) => s.id)).toContain(
      'composer-layout',
    );
    expect(listSettings({ query: '电报' }).map((s) => s.id)).toContain('component-style');
  });
});
