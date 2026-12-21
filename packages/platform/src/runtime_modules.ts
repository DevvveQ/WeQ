import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** 运行中 QQ 实际映射的原生模块在磁盘上不可用时的结构化原因。 */
export interface QqRuntimeModuleIssue {
  kind: 'hot-update-restart-required' | 'mapped-module-missing';
  mappedPath: string;
  runningVersion: string | null;
  installedVersion: string | null;
}

/** 仅识别路径缺失错误；权限或其它异常仍原样抛出。 */
export function isErrnoPathMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function versionFromMappedPath(mappedPath: string): string | null {
  const match = /[\\/]versions[\\/]([^\\/]+)[\\/]/.exec(mappedPath);
  const version = match?.[1]?.trim();
  return version ? version : null;
}

function readHotUpdateVersions(qqDataRoot: string | null | undefined): {
  prevVersion: string | null;
  curVersion: string | null;
} {
  if (!qqDataRoot) return { prevVersion: null, curVersion: null };
  try {
    const parsed = JSON.parse(
      readFileSync(join(qqDataRoot, 'versions', 'config.json'), 'utf8'),
    ) as {
      prevVersion?: unknown;
      curVersion?: unknown;
    };
    const prevVersion =
      typeof parsed.prevVersion === 'string' && parsed.prevVersion.trim()
        ? parsed.prevVersion.trim()
        : null;
    const curVersion =
      typeof parsed.curVersion === 'string' && parsed.curVersion.trim()
        ? parsed.curVersion.trim()
        : null;
    return { prevVersion, curVersion };
  } catch {
    return { prevVersion: null, curVersion: null };
  }
}

export function describeMissingQqRuntimeModule(
  mappedPath: string,
  qqDataRoot?: string | null,
): QqRuntimeModuleIssue {
  const { prevVersion, curVersion } = readHotUpdateVersions(qqDataRoot);
  const runningVersion =
    versionFromMappedPath(mappedPath) ??
    (prevVersion && curVersion && prevVersion !== curVersion ? prevVersion : null);
  const installedVersion = curVersion && curVersion !== runningVersion ? curVersion : null;
  return {
    kind: installedVersion ? 'hot-update-restart-required' : 'mapped-module-missing',
    mappedPath,
    runningVersion,
    installedVersion,
  };
}

export function formatQqRuntimeModuleIssue(issue: QqRuntimeModuleIssue): string {
  const running = issue.runningVersion ? `（${issue.runningVersion}）` : '';
  if (issue.kind === 'hot-update-restart-required' && issue.installedVersion)
    return `QQ 已在后台更新至 ${issue.installedVersion}，当前运行进程${running}的旧模块已被清理，请重启 QQ 后重试。`;
  return `当前运行中 QQ${running}的原生模块文件已不可用，请重启 QQ 后重试。`;
}

/**
 * 运行中 QQ 的 `wrapper.node` / `major.node` 仍被进程映射，但磁盘路径已失效
 * （常见于后台热更新删除旧版本目录）。绝不回退到新版本或安装目录混搭旧会话。
 */
export class QqRuntimeModulesMissingError extends Error {
  readonly code = 'QQ_RUNTIME_MODULES_MISSING';
  readonly issue: QqRuntimeModuleIssue;

  constructor(mappedPath: string, options?: { cause?: unknown; qqDataRoot?: string | null }) {
    const issue = describeMissingQqRuntimeModule(mappedPath, options?.qqDataRoot);
    super(
      formatQqRuntimeModuleIssue(issue),
      options?.cause !== undefined ? { cause: options.cause } : undefined,
    );
    this.name = 'QqRuntimeModulesMissingError';
    this.issue = issue;
  }
}
