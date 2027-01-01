import {
  sanitizeRawErrorMessage,
  type FormattedUserError,
  type UserErrorTechnicalDetails,
} from '../../../shared/user_error';

export type { FormattedUserError, UserErrorTechnicalDetails };

function extractTechnicalDetails(error: unknown): UserErrorTechnicalDetails | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const data = (error as { data?: unknown }).data;
  if (!data || typeof data !== 'object') return undefined;
  const details = (data as { technicalDetails?: unknown }).technicalDetails;
  if (!details || typeof details !== 'object') return undefined;
  const candidate = details as Partial<UserErrorTechnicalDetails>;
  if (
    (candidate.kind === 'validation' || candidate.kind === 'system') &&
    typeof candidate.raw === 'string' &&
    candidate.raw.trim().length > 0
  ) {
    return {
      kind: candidate.kind,
      ...(typeof candidate.code === 'string' ? { code: candidate.code } : {}),
      ...(typeof candidate.path === 'string' ? { path: candidate.path } : {}),
      ...(typeof candidate.summary === 'string' ? { summary: candidate.summary } : {}),
      raw: candidate.raw,
    };
  }
  return undefined;
}

/**
 * 将任意前端捕获错误（tRPC 错误、Error 实例或字符串）规范化为面向用户的可读摘要；
 * 仅对参数校验与系统级异常附带 `technicalDetails`。
 */
export function formatUserError(
  error: unknown,
  fallback = '操作失败，请稍后重试。',
): FormattedUserError {
  if (error == null || error === '') return { message: fallback };
  const attachedDetails = extractTechnicalDetails(error);
  const rawMessage =
    typeof error === 'string'
      ? error
      : error instanceof Error
        ? error.message
        : typeof (error as { message?: unknown }).message === 'string'
          ? (error as { message: string }).message
          : String(error);

  const sanitized = sanitizeRawErrorMessage(rawMessage, fallback);
  if (attachedDetails) {
    return {
      message: sanitized.message,
      technicalDetails: attachedDetails,
    };
  }
  return sanitized;
}

/** 仅需纯文本错误摘要的场景（如 Toast、普通提示行）。 */
export function userErrorMessage(error: unknown, fallback = '操作失败，请稍后重试。'): string {
  return formatUserError(error, fallback).message;
}
