import { isStartupSafeMode } from '../startup_recovery';

interface FullModeHost {
  account: object | null;
  bootstrap: {
    userConfig: {
      getSettings(): {
        autoAttachQq: boolean;
        qqCapabilityMode?: string;
        ptLoginCredentialsEnabled?: boolean;
        profileDecorationsAutoRefresh?: boolean;
      };
    };
  } | null;
}

const retiredSources = new WeakSet<object>();

/** 切号排空期间仍会保留旧对象，后台读取与消息监听必须同时停止。 */
export function accountRetired(source: object): boolean {
  return retiredSources.has(source);
}

export function fullModeAllowed(host: FullModeHost, expected = host.account): boolean {
  if (isStartupSafeMode()) return false;
  if (host.account !== expected || (expected && accountRetired(expected))) return false;
  return host.bootstrap?.userConfig.getSettings().autoAttachQq === true;
}

/** 是否允许按现有在线权限读取本人装扮和会员资料（自动与手动共用同一边界）。 */
export function profileOnlineReadAllowed(host: FullModeHost, expected: object): boolean {
  if (isStartupSafeMode() || host.account !== expected || accountRetired(expected)) return false;
  const settings = host.bootstrap?.userConfig.getSettings();
  if (!settings) return false;
  return (
    settings.autoAttachQq === true ||
    ((settings.qqCapabilityMode === 'local' || settings.qqCapabilityMode === 'read-only') &&
      settings.ptLoginCredentialsEnabled === true)
  );
}

// 后台装饰读取也要尊重来源关闭、安全模式及用户的在线设置。
export function backgroundProfileReadAllowed(host: FullModeHost, expected: object): boolean {
  if (!profileOnlineReadAllowed(host, expected)) return false;
  return host.bootstrap?.userConfig.getSettings().profileDecorationsAutoRefresh === true;
}

export function assertFullModeSource(host: FullModeHost, expected: object): void {
  if (isStartupSafeMode()) throw new Error('安全模式下暂停 QQ 在线能力，请正常重启后重试。');
  if (host.account !== expected || accountRetired(expected))
    throw new Error('账号来源已切换或关闭，请重新启用 QQ 在线能力');
}

export function retireFullModeSource(host: FullModeHost): void {
  if (host.account) retiredSources.add(host.account);
}
