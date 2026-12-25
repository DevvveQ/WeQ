/**
 * 签名发布索引未命中时直连 `api.github.com` 回退的统一错误包装。
 * 保持零运行时依赖，避免被 macOS 独立安装助手引入额外模块。
 */

interface GithubApiErrorOptions {
  /** 更新包核验失败时明确告知未执行安装。 */
  notInstalled?: boolean;
}

function isTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === 'TimeoutError' || error.name === 'AbortError') return true;
  const code = (error as NodeJS.ErrnoException).code;
  if (
    code === 'ETIMEDOUT' ||
    code === 'UND_ERR_CONNECT_TIMEOUT' ||
    code === 'UND_ERR_HEADERS_TIMEOUT'
  )
    return true;
  return isTimeoutError((error as { cause?: unknown }).cause);
}

export function formatGithubReleaseNetworkError(
  action: string,
  error: unknown,
  options?: GithubApiErrorOptions,
): Error {
  const suffix = options?.notInstalled ? '，未安装' : '';
  const message = isTimeoutError(error)
    ? `连接 GitHub ${action}超时${suffix}；请检查网络或代理后重试，或前往 GitHub Releases 手动下载。`
    : `无法连接 GitHub ${action}${suffix}；请检查网络或代理后重试，或前往 GitHub Releases 手动下载。`;
  return new Error(message, { cause: error });
}

export function formatGithubReleaseHttpError(
  action: string,
  status: number,
  options?: GithubApiErrorOptions,
): Error {
  const suffix = options?.notInstalled ? '，未安装' : '';
  if (status === 403 || status === 429) {
    return new Error(
      `GitHub API 请求受限（HTTP ${status}），无法${action}${suffix}；请稍后重试或前往 GitHub Releases 手动下载。`,
    );
  }
  return new Error(
    `无法${action}（HTTP ${status}）${suffix}；请稍后重试或前往 GitHub Releases 手动下载。`,
  );
}

export function formatGithubReleaseParseError(
  action: string,
  error: unknown,
  options?: GithubApiErrorOptions,
): Error {
  const suffix = options?.notInstalled ? '，未安装' : '';
  return new Error(
    `无法解析 GitHub ${action}结果${suffix}；请稍后重试或前往 GitHub Releases 手动下载。`,
    { cause: error },
  );
}
