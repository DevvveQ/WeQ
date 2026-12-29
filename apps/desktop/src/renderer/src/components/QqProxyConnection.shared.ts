import type { OnlineAccess } from '../lib/restrictedMode';

export const QQ_PROXY_CONNECTING = '正在确认 QQ 代理连接';
export const QQ_PROXY_WAITING = '等待 QQ 通过代理连接';

export function isQqProxyWaiting(
  proxy:
    | {
        accountUin: string | null;
        accountConfigId: string | null;
        enabled: boolean;
        running: boolean;
        connected: boolean;
        connecting: boolean;
      }
    | undefined,
  access: OnlineAccess | undefined,
  uin: string | null,
): boolean {
  const source = access?.source;
  return (
    proxy?.enabled === true &&
    proxy.running &&
    !proxy.connected &&
    !proxy.connecting &&
    uin !== null &&
    proxy.accountUin === uin &&
    access?.qqOnline === true &&
    (!source ||
      (source.expectedAccountUin === uin &&
        source.expectedAccountConfigId === proxy.accountConfigId))
  );
}

export function hasUnverifiedProxyTunnel(
  proxy:
    | {
        running: boolean;
        connected: boolean;
        tunnels?: number;
        accounts?: string[];
        connectingAccounts?: string[];
      }
    | undefined,
): boolean {
  return Boolean(
    proxy?.running &&
      !proxy.connected &&
      (proxy.tunnels ?? 0) > 0 &&
      (proxy.accounts?.length ?? 0) === 0 &&
      (proxy.connectingAccounts?.length ?? 0) === 0,
  );
}

export function qqProxyWaitingHint(
  proxy:
    | {
        running: boolean;
        connected: boolean;
        tunnels?: number;
        accounts?: string[];
        connectingAccounts?: string[];
      }
    | undefined,
): string {
  if (hasUnverifiedProxyTunnel(proxy)) {
    return '代理已收到连接，正在等待当前账号的数据包确认。若 QQ 已按代理启动，无需重启，稍候或在 QQ 里切换会话后重新检查即可。';
  }
  return '若 QQ 已按此代理启动，可稍候或先重新检查；仅在代理启动前打开 QQ 或尚未配置代理时需要重启 QQ。';
}

export function qqProxySetupGuide(port?: number): string {
  const portHint = port === undefined ? 'WeQ 显示的代理端口' : String(port);
  return `打开 QQ 登录窗口右上角的菜单，进入「网络设置」。将代理类型选为 HTTP，地址填 127.0.0.1，端口填 ${portHint}。确认设置后登录 QQ。`;
}
