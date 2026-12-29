export function isCancelError(error: unknown, userInitiated = false): boolean {
  if (error instanceof Error && error.name === 'AbortError') return true;
  const text = error instanceof Error ? error.message : String(error ?? '');
  if (/已取消/.test(text)) return true;
  return userInitiated && /cancel|abort/i.test(text);
}

export function mediaErrorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error ?? '');
  if (isCancelError(error)) return '已取消下载';
  if (/安全模式/.test(text)) return '当前处于安全模式，已暂停在线下载';
  if (/完全离线模式/.test(text)) return '当前未启用 QQ 在线能力，无法下载云端附件';
  if (/QQ 能力档位|未启用 QQ 在线能力|在线能力已关闭|pt_login/i.test(text)) return text;
  if (/需要先登录|未登录 QQ|QQ 未在线|qqPid|no online qq/i.test(text)) {
    return '需要当前账号在本机 QQ 在线才能下载该附件';
  }
  return text || '附件下载失败';
}
