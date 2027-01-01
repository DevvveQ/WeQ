/**
 * 跨主进程与渲染进程共用的用户态错误摘要与技术诊断结构。
 *
 * 原则：
 * - 常规业务错误（如 OperationError 或显式中文提示）直接原样透传，不附带技术详情；
 * - 参数校验错误（ZodError）和未预期内部堆栈统一收口为简明中文提示，原始诊断信息挂在
 *   `technicalDetails` 中，供前端折叠查看或复制报障，绝不直接向界面倾倒原始 JSON。
 */

export interface UserErrorTechnicalDetails {
  kind: 'validation' | 'system';
  code?: string;
  path?: string;
  summary?: string;
  raw: string;
}

export interface FormattedUserError {
  message: string;
  technicalDetails?: UserErrorTechnicalDetails;
}

interface ZodIssueLike {
  code?: unknown;
  message?: unknown;
  path?: unknown;
  unionErrors?: unknown;
}

const VALIDATION_DEFAULT_MESSAGE = '请求参数校验未通过，请重试或更新应用后再试。';
const SYSTEM_DEFAULT_MESSAGE = '操作执行失败，请稍后重试。';

function hasChinese(text: string): boolean {
  return /[\u4e00-\u9fff]/.test(text);
}

function isGenericZodEnglishMessage(text: string): boolean {
  const trimmed = text.trim();
  return (
    !trimmed ||
    trimmed === 'Required' ||
    trimmed === 'Invalid input' ||
    /^Expected\b/i.test(trimmed) ||
    /^Invalid\b/i.test(trimmed) ||
    /^String must\b/i.test(trimmed) ||
    /^Number must\b/i.test(trimmed) ||
    /^Array must\b/i.test(trimmed) ||
    /^Unrecognized key/i.test(trimmed)
  );
}

function formatIssuePath(path: unknown): string {
  if (!Array.isArray(path) || path.length === 0) return '';
  return path.map((segment) => String(segment)).join('.');
}

function flattenZodIssues(issues: readonly ZodIssueLike[]): Array<{
  path: string;
  code: string;
  message: string;
}> {
  const flattened: Array<{ path: string; code: string; message: string }> = [];
  for (const issue of issues) {
    if (!issue || typeof issue !== 'object') continue;
    const code = typeof issue.code === 'string' ? issue.code : '';
    const message = typeof issue.message === 'string' ? issue.message : '';
    const path = formatIssuePath(issue.path);
    if (code === 'invalid_union' && Array.isArray(issue.unionErrors)) {
      const branches = issue.unionErrors
        .map((branch) => {
          const branchIssues =
            branch &&
            typeof branch === 'object' &&
            Array.isArray((branch as { issues?: unknown }).issues)
              ? flattenZodIssues((branch as { issues: ZodIssueLike[] }).issues)
              : [];
          // 优先挑选路径更深、非泛型 Required 的分支，避免 union 首个分支的判别字段噪音淹没真实根因。
          const specificity = branchIssues.reduce((score, item) => {
            const depth = item.path ? item.path.split('.').length : 0;
            const notGenericRequired =
              item.code !== 'invalid_type' || item.message !== 'Required' ? 10 : 0;
            return Math.max(score, depth * 2 + notGenericRequired);
          }, 0);
          return { branchIssues, specificity };
        })
        .filter((branch) => branch.branchIssues.length > 0)
        .sort((a, b) => b.specificity - a.specificity);
      if (branches.length > 0) {
        flattened.push(...branches[0]!.branchIssues);
        continue;
      }
    }
    flattened.push({ path, code, message });
  }
  return flattened;
}

function looksLikeZodIssueArray(value: unknown): value is ZodIssueLike[] {
  if (!Array.isArray(value) || value.length === 0) return false;
  return value.every(
    (item) =>
      Boolean(item) &&
      typeof item === 'object' &&
      typeof (item as ZodIssueLike).code === 'string' &&
      typeof (item as ZodIssueLike).message === 'string',
  );
}

/** 将 ZodError（或其序列化后的 issues 数组）收口为用户可读中文摘要与诊断详情。 */
export function formatZodIssuesForUser(
  issues: readonly ZodIssueLike[],
  options?: { path?: string; raw?: string },
): FormattedUserError {
  const flat = flattenZodIssues(issues);
  const customChinese = flat.find(
    (item) => hasChinese(item.message) && !isGenericZodEnglishMessage(item.message),
  );
  const primary = flat[0];
  const summaryParts = [
    options?.path ? `接口：${options.path}` : '',
    primary?.path ? `字段：${primary.path}` : '',
    primary?.message ? `原因：${primary.message}` : '',
  ].filter(Boolean);
  const raw = options?.raw ?? JSON.stringify(issues, null, 2);
  return {
    message: customChinese ? customChinese.message : VALIDATION_DEFAULT_MESSAGE,
    technicalDetails: {
      kind: 'validation',
      code: 'BAD_REQUEST',
      ...(options?.path ? { path: options.path } : {}),
      ...(summaryParts.length ? { summary: summaryParts.join(' · ') } : {}),
      raw,
    },
  };
}

/** 识别仍为原始文本的 Zod JSON 数组或未包装的系统堆栈，兜底转为可读提示。 */
export function sanitizeRawErrorMessage(
  rawMessage: string,
  fallback = SYSTEM_DEFAULT_MESSAGE,
): FormattedUserError {
  const trimmed = rawMessage.trim();
  if (!trimmed) return { message: fallback };

  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (looksLikeZodIssueArray(parsed)) {
        return formatZodIssuesForUser(parsed, { raw: trimmed });
      }
    } catch {
      /* 非 JSON，按普通错误文本继续处理 */
    }
  }

  // 多行调用栈或明显未包装的底层 JS/SQLite 异常：收口文案，保留技术详情。
  const hasStackFrame = /\n\s+at\s+/.test(trimmed);
  const isRawEngineError =
    !hasChinese(trimmed) &&
    (/^(TypeError|ReferenceError|RangeError|SyntaxError|SQLITE_[A-Z_]+|TRPCError)\b/.test(
      trimmed,
    ) ||
      hasStackFrame);
  if (isRawEngineError || hasStackFrame) {
    const firstLine = trimmed.split('\n', 1)[0]?.trim() ?? '';
    const readableFirstLine =
      firstLine && hasChinese(firstLine) && firstLine.length <= 160
        ? firstLine
        : SYSTEM_DEFAULT_MESSAGE;
    return {
      message: readableFirstLine,
      technicalDetails: {
        kind: 'system',
        ...(firstLine ? { summary: firstLine } : {}),
        raw: trimmed,
      },
    };
  }

  return { message: trimmed };
}

export function isZodErrorLike(
  value: unknown,
): value is { name?: string; issues: readonly ZodIssueLike[] } {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    Array.isArray((value as { issues?: unknown }).issues) &&
    ((value as { name?: unknown }).name === 'ZodError' ||
      looksLikeZodIssueArray((value as { issues: unknown }).issues))
  );
}
