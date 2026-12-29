import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { configureQqDatabaseReadOnly, configureQqFileWriteRoots } from '@weq/db';
import { candidateQqDataRoots } from '@weq/platform';
import type { UserConfig } from '@weq/service';
import type { QqCapabilityMode } from '@weq/service/qq-capability-mode';

function readConfig<T>(path: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch {
    // 正常的配置初始化负责报告无法读取的具体文件。
    return undefined;
  }
}

export function configureStartupQqFilePolicy(
  root: string,
  sessionCapabilityModeOverride: QqCapabilityMode | null = null,
): void {
  const config = readConfig<UserConfig>(join(root, 'config.json'));
  const accountsDir = join(root, 'config', 'accounts');
  const roots = candidateQqDataRoots(config?.tencentFilesRootOverride);
  try {
    for (const name of readdirSync(accountsDir)) {
      if (!name.endsWith('.json')) continue;
      const path = readConfig<{ dataDir?: string }>(join(accountsDir, name))?.dataDir;
      if (typeof path === 'string' && path) roots.push(path);
    }
  } catch {
    // 账号目录尚未初始化时仍保留平台已识别的 QQ 数据目录。
  }
  const effectiveMode = sessionCapabilityModeOverride ?? config?.settings?.qqCapabilityMode;
  configureQqDatabaseReadOnly(() => effectiveMode === 'read-only');
  configureQqFileWriteRoots(() => roots);
}

export type StartupQqSyncProxyAction = 'ensure' | 'enable-and-start' | 'skip';

export function resolveStartupQqSyncProxyAction(options: {
  safeMode: boolean;
  effectiveMode: QqCapabilityMode;
  sessionOverride: QqCapabilityMode | null;
  proxyEnabled: boolean;
}): StartupQqSyncProxyAction {
  if (options.safeMode) return 'skip';
  if (options.sessionOverride !== null) {
    // 临时会话覆盖绝不改写磁盘上的 qq-client-sync/config.json：
    // 降级到非 complete 时不拉起代理；覆盖为 complete 且磁盘未开启时也不写盘启用。
    return options.effectiveMode === 'complete' && options.proxyEnabled ? 'ensure' : 'skip';
  }
  if (options.proxyEnabled) return 'ensure';
  if (options.effectiveMode === 'complete') return 'enable-and-start';
  return 'skip';
}
