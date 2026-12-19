/**
 * AI 隐私策略：统一管理发给外部模型的人物称呼优先级、备注使用与匿名脱敏规则。
 *
 * 零原生依赖，可同时供 `@weq/service`（配置、推荐回复、群聊事件、互动画像）与 `@weq/service/ai-privacy`（前端展示）复用。
 */

export type AiGroupNamePriority = 'card' | 'nickname';

export interface AiPrivacySettings {
  /** 群聊成员传给外部模型时优先使用的公开名称。 */
  groupNamePriority: AiGroupNamePriority;
  /** 推荐回复是否使用好友备注与群备注（默认关闭）。 */
  allowRemarkInSuggestions: boolean;
  /** 群聊事件与漫画是否使用好友备注（默认关闭）。 */
  allowRemarkInGroupEvents: boolean;
  /** 生成漫画时默认启用匿名模式，同时作为手动弹窗初值与自动生成漫画默认值（默认关闭）。 */
  comicDefaultAnonymous: boolean;
  /** 整理群聊事件时是否在发给外部模型前替换已知称呼，返回后再按代号还原（默认关闭）。 */
  anonymizeGroupEvents: boolean;
}

export type AiPrivacySettingsInput = Partial<AiPrivacySettings> & {
  /** 兼容旧版配置迁移：原父开关同时控制推荐回复与是否允许群聊事件子项生效。 */
  allowRemark?: boolean;
};

export const DEFAULT_AI_PRIVACY_SETTINGS: AiPrivacySettings = {
  groupNamePriority: 'card',
  allowRemarkInSuggestions: false,
  allowRemarkInGroupEvents: false,
  comicDefaultAnonymous: false,
  anonymizeGroupEvents: false,
};

export function normalizeAiPrivacySettings(
  value?: AiPrivacySettingsInput | null,
  fallback: AiPrivacySettings = DEFAULT_AI_PRIVACY_SETTINGS,
): AiPrivacySettings {
  const priority =
    value?.groupNamePriority === 'nickname' || value?.groupNamePriority === 'card'
      ? value.groupNamePriority
      : fallback.groupNamePriority;
  const hasNewSuggestions = typeof value?.allowRemarkInSuggestions === 'boolean';
  const hasLegacyAllowRemark = typeof value?.allowRemark === 'boolean';
  const allowRemarkInSuggestions = hasNewSuggestions
    ? (value.allowRemarkInSuggestions ?? fallback.allowRemarkInSuggestions)
    : hasLegacyAllowRemark
      ? (value.allowRemark ?? fallback.allowRemarkInSuggestions)
      : fallback.allowRemarkInSuggestions;
  const rawGroupEvents =
    typeof value?.allowRemarkInGroupEvents === 'boolean'
      ? value.allowRemarkInGroupEvents
      : fallback.allowRemarkInGroupEvents;
  // 旧配置里 allowRemark=false 时子项实际未生效；迁移时保持关闭，避免升级后意外外发备注。
  const allowRemarkInGroupEvents =
    !hasNewSuggestions && hasLegacyAllowRemark && !value.allowRemark ? false : rawGroupEvents;
  return {
    groupNamePriority: priority,
    allowRemarkInSuggestions,
    allowRemarkInGroupEvents,
    comicDefaultAnonymous:
      typeof value?.comicDefaultAnonymous === 'boolean'
        ? value.comicDefaultAnonymous
        : fallback.comicDefaultAnonymous,
    anonymizeGroupEvents:
      typeof value?.anonymizeGroupEvents === 'boolean'
        ? value.anonymizeGroupEvents
        : fallback.anonymizeGroupEvents,
  };
}

export type AiNameScope = 'suggestions' | 'groupEvents';

export function shouldUseRemarkForAi(
  policy: Pick<AiPrivacySettings, 'allowRemarkInSuggestions' | 'allowRemarkInGroupEvents'>,
  scope: AiNameScope,
): boolean {
  return scope === 'groupEvents'
    ? policy.allowRemarkInGroupEvents
    : policy.allowRemarkInSuggestions;
}

export function resolveAiDisplayName(
  input: {
    card?: string | null;
    nick?: string | null;
    remark?: string | null;
    fallback?: string;
  },
  policy: Pick<
    AiPrivacySettings,
    'groupNamePriority' | 'allowRemarkInSuggestions' | 'allowRemarkInGroupEvents'
  >,
  scope: AiNameScope,
): string {
  const card = typeof input.card === 'string' ? input.card.trim() : '';
  const nick = typeof input.nick === 'string' ? input.nick.trim() : '';
  const remark = typeof input.remark === 'string' ? input.remark.trim() : '';
  if (shouldUseRemarkForAi(policy, scope) && remark) return remark;
  const preferred = policy.groupNamePriority === 'nickname' ? nick || card : card || nick;
  return preferred || input.fallback || '';
}

/** 脱敏常见密钥、令牌与带凭据 URL，供出站文本与错误摘要共用。 */
export function redactSecrets(text: string): string {
  return text
    .replace(/Bearer\s+\S+/gi, '[已脱敏]')
    .replace(/api[_-]?key\s*[=:]\s*\S+/gi, '[已脱敏]')
    .replace(/(?:sk|ghp|gho|AIza)[-_][^\s，。；,;)）]+/gi, '[已脱敏]')
    .replace(/(\/\/)[^/\s@]+@/g, '$1[已脱敏]@')
    .replace(/([?&](?:key|token|access_token|api_key|secret)=)[^&\s]+/gi, '$1[已脱敏]');
}

/** 清洗发给外部模型的自由文本：屏蔽链接、内部标识、长数字与常见凭据。 */
export function sanitizeAiOutboundText(text: string): string {
  return redactSecrets(text)
    .replace(/https?:\/\/[^\s，。！？]+/gi, '[链接]')
    .replace(/u_[a-z0-9_-]+/gi, '[成员]')
    .replace(/\d{5,}/g, '[号码]');
}

/** 按别名长度从长到短替换为目标标签，并对 @提及 与连续数字脱敏。 */
export function buildAliasAnonymizer(
  aliasToLabel: ReadonlyMap<string, string>,
): (text: string) => string {
  const aliases = [...aliasToLabel.keys()].sort((a, b) => b.length - a.length);
  return (text: string): string => {
    let out = text;
    for (const alias of aliases) {
      out = out.split(alias).join(aliasToLabel.get(alias)!);
    }
    out = out.replace(/@[^\s@，。,.!！?？：:；;]{1,16}/g, '@成员');
    out = out.replace(/\b\d{5,12}\b/g, '[号码]');
    return out;
  };
}
