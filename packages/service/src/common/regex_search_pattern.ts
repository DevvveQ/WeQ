/** 跨前后端共享的消息正则搜索校验与安全编译规则。 */

export const MESSAGE_REGEX_MAX_LENGTH = 256;
export const MESSAGE_REGEX_FLAGS = 'iu';

export type MessageRegexValidation = { ok: true; pattern: string } | { ok: false; error: string };

export function validateMessageRegexPattern(pattern: string): MessageRegexValidation {
  if (!pattern || pattern.length > MESSAGE_REGEX_MAX_LENGTH) {
    return {
      ok: false,
      error: `正则表达式长度应为 1 到 ${MESSAGE_REGEX_MAX_LENGTH} 个字符`,
    };
  }
  try {
    new RegExp(pattern, MESSAGE_REGEX_FLAGS);
  } catch {
    return { ok: false, error: '正则表达式无效，请检查括号、转义和量词' };
  }
  return { ok: true, pattern };
}

export function assertMessageRegexPattern(pattern: string): string {
  const checked = validateMessageRegexPattern(pattern);
  if (!checked.ok) throw new Error(checked.error);
  return checked.pattern;
}

/** 为前端可见文本高亮或本地小列表过滤安全编译正则；无效时返回 null。 */
export function compileMessageRegex(pattern: string, flags = 'giu'): RegExp | null {
  const checked = validateMessageRegexPattern(pattern);
  if (!checked.ok) return null;
  try {
    return new RegExp(checked.pattern, flags);
  } catch {
    return null;
  }
}
