/** 运行中 QQ 实际映射的原生模块在磁盘上不可用时的结构化原因。 */
export interface QqRuntimeModuleIssue {
  kind: 'hot-update-restart-required' | 'mapped-module-missing';
  mappedPath: string;
  runningVersion: string | null;
  installedVersion: string | null;
}

export function formatQqRuntimeModuleIssue(issue: QqRuntimeModuleIssue): string {
  const running = issue.runningVersion ? `（${issue.runningVersion}）` : '';
  if (issue.kind === 'hot-update-restart-required' && issue.installedVersion)
    return `QQ 已在后台更新至 ${issue.installedVersion}，当前运行进程${running}的旧模块已被清理，请重启 QQ 后重试。`;
  return `当前运行中 QQ${running}的原生模块文件已不可用，请重启 QQ 后重试。`;
}
