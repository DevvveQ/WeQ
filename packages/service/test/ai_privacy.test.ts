import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_AI_PRIVACY_SETTINGS,
  UserConfigService,
  buildAliasAnonymizer,
  normalizeAiPrivacySettings,
  redactSecrets,
  resolveAiDisplayName,
  sanitizeAiOutboundText,
  shouldUseRemarkForAi,
} from '../src';
import type { Platform } from '@weq/platform';

const dirs: string[] = [];

function makePlatform(): Platform {
  const root = mkdtempSync(join(tmpdir(), 'weq-ai-privacy-'));
  dirs.push(root);
  return {
    os: 'linux',
    appDataRoot: () => root,
    dataDir: () => root,
    cacheDir: () => join(root, 'cache'),
  } as unknown as Platform;
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('AI 隐私策略与工具', () => {
  it('默认关闭备注使用、默认群名片优先、默认不匿名且不替换群聊事件称呼', () => {
    expect(DEFAULT_AI_PRIVACY_SETTINGS).toEqual({
      groupNamePriority: 'card',
      allowRemarkInSuggestions: false,
      allowRemarkInGroupEvents: false,
      comicDefaultAnonymous: false,
      anonymizeGroupEvents: false,
    });
    expect(normalizeAiPrivacySettings(null)).toEqual(DEFAULT_AI_PRIVACY_SETTINGS);
  });

  it('按作用域独立解析称呼优先级与备注使用策略', () => {
    const sample = { card: '后端-老王', nick: 'Cat', remark: '王小明 室友', fallback: '成员1234' };
    expect(resolveAiDisplayName(sample, DEFAULT_AI_PRIVACY_SETTINGS, 'suggestions')).toBe(
      '后端-老王',
    );
    expect(
      resolveAiDisplayName(
        sample,
        { ...DEFAULT_AI_PRIVACY_SETTINGS, groupNamePriority: 'nickname' },
        'groupEvents',
      ),
    ).toBe('Cat');

    const remarkForSuggestionsOnly = {
      ...DEFAULT_AI_PRIVACY_SETTINGS,
      allowRemarkInSuggestions: true,
      allowRemarkInGroupEvents: false,
    };
    expect(shouldUseRemarkForAi(remarkForSuggestionsOnly, 'suggestions')).toBe(true);
    expect(shouldUseRemarkForAi(remarkForSuggestionsOnly, 'groupEvents')).toBe(false);
    expect(resolveAiDisplayName(sample, remarkForSuggestionsOnly, 'suggestions')).toBe(
      '王小明 室友',
    );
    expect(resolveAiDisplayName(sample, remarkForSuggestionsOnly, 'groupEvents')).toBe('后端-老王');

    const remarkForGroupEventsOnly = {
      ...DEFAULT_AI_PRIVACY_SETTINGS,
      allowRemarkInSuggestions: false,
      allowRemarkInGroupEvents: true,
    };
    expect(shouldUseRemarkForAi(remarkForGroupEventsOnly, 'suggestions')).toBe(false);
    expect(shouldUseRemarkForAi(remarkForGroupEventsOnly, 'groupEvents')).toBe(true);
    expect(resolveAiDisplayName(sample, remarkForGroupEventsOnly, 'suggestions')).toBe('后端-老王');
    expect(resolveAiDisplayName(sample, remarkForGroupEventsOnly, 'groupEvents')).toBe(
      '王小明 室友',
    );

    const remarkEverywhere = { ...remarkForSuggestionsOnly, allowRemarkInGroupEvents: true };
    expect(resolveAiDisplayName(sample, remarkEverywhere, 'groupEvents')).toBe('王小明 室友');
    expect(resolveAiDisplayName({ fallback: '成员abcd' }, remarkEverywhere, 'groupEvents')).toBe(
      '成员abcd',
    );
  });

  it('迁移旧版 allowRemark 配置并避免已关闭父开关升级后外发备注', () => {
    expect(
      normalizeAiPrivacySettings({ allowRemark: false, allowRemarkInGroupEvents: true }),
    ).toEqual({
      ...DEFAULT_AI_PRIVACY_SETTINGS,
      allowRemarkInSuggestions: false,
      allowRemarkInGroupEvents: false,
    });
    expect(
      normalizeAiPrivacySettings({ allowRemark: true, allowRemarkInGroupEvents: false }),
    ).toEqual({
      ...DEFAULT_AI_PRIVACY_SETTINGS,
      allowRemarkInSuggestions: true,
      allowRemarkInGroupEvents: false,
    });
    expect(
      normalizeAiPrivacySettings({ allowRemark: true, allowRemarkInGroupEvents: true }),
    ).toEqual({
      ...DEFAULT_AI_PRIVACY_SETTINGS,
      allowRemarkInSuggestions: true,
      allowRemarkInGroupEvents: true,
    });
  });

  it('统一脱敏密钥、链接、内部标识、长数字和已知别名', () => {
    expect(redactSecrets('Bearer secret-token sk-123456 https://a:b@example.com?token=abc')).toBe(
      '[已脱敏] [已脱敏] https://[已脱敏]@example.com?token=[已脱敏]',
    );
    expect(sanitizeAiOutboundText('看 https://example.com/a 和 u_alice 12345678')).toBe(
      '看 [链接] 和 [成员] [号码]',
    );
    const anonymize = buildAliasAnonymizer(
      new Map([
        ['小王', '成员1'],
        ['小王同学', '成员1'],
        ['同名', '成员'],
      ]),
    );
    expect(anonymize('小王同学和小王说 @老李 同名 123456')).toBe(
      '成员1和成员1说 @成员 成员 [号码]',
    );
  });

  it('UserConfigService 持久化与局部更新 aiPrivacy', () => {
    const platform = makePlatform();
    const config = new UserConfigService(platform);
    expect(config.getSettings().aiPrivacy).toEqual(DEFAULT_AI_PRIVACY_SETTINGS);

    config.setSettings({
      aiPrivacy: { groupNamePriority: 'nickname', allowRemarkInSuggestions: true },
    });
    expect(config.getSettings().aiPrivacy).toEqual({
      groupNamePriority: 'nickname',
      allowRemarkInSuggestions: true,
      allowRemarkInGroupEvents: false,
      comicDefaultAnonymous: false,
      anonymizeGroupEvents: false,
    });

    config.setSettings({
      aiPrivacy: { allowRemarkInSuggestions: false, allowRemarkInGroupEvents: true },
    });
    expect(config.getSettings().aiPrivacy).toEqual({
      groupNamePriority: 'nickname',
      allowRemarkInSuggestions: false,
      allowRemarkInGroupEvents: true,
      comicDefaultAnonymous: false,
      anonymizeGroupEvents: false,
    });

    const reopened = new UserConfigService(platform);
    expect(reopened.getSettings().aiPrivacy).toEqual({
      groupNamePriority: 'nickname',
      allowRemarkInSuggestions: false,
      allowRemarkInGroupEvents: true,
      comicDefaultAnonymous: false,
      anonymizeGroupEvents: false,
    });
  });
});
