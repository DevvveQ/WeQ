import { getHost } from './host';

export const DEVELOPMENT_DRESS_FLAG = '--enable-dress-tools';

let readConfiguredDressTools: (() => boolean) | null = null;
let cliFlagDismissed = false;

/** 由宿主启动时绑定本机设置读取器（仅读顶层 userConfig，不走跨端共享偏好）。 */
export function configureDevelopmentDressTools(reader: (() => boolean) | null): void {
  readConfiguredDressTools = reader;
  cliFlagDismissed = false;
}

/** 显式关闭后，即使本次以开发参数启动也立即生效。 */
export function dismissDevelopmentDressCliFlag(dismissed = true): void {
  cliFlagDismissed = dismissed;
}

/** 仅本机开发环境允许开启；正式打包版、非 development 环境及远端客户端均不允许开启。 */
export function canEnableDevelopmentDressTools(input?: {
  packaged: boolean;
  nodeEnv?: string | undefined;
  remoteClient?: boolean;
}): boolean {
  if (input) {
    return (
      !input.packaged &&
      (input.nodeEnv === undefined || input.nodeEnv === 'development') &&
      !input.remoteClient
    );
  }
  try {
    const host = getHost();
    return !host.isPackaged() && process.env.NODE_ENV === 'development' && !host.remoteClient;
  } catch {
    return false;
  }
}

export function resolveDevelopmentDressTools(input: {
  packaged: boolean;
  nodeEnv: string | undefined;
  args: readonly string[];
  configuredEnabled?: boolean;
  cliDismissed?: boolean;
}): boolean {
  if (input.configuredEnabled === true) return true;
  if (input.cliDismissed) return false;
  return (
    !input.packaged &&
    input.nodeEnv === 'development' &&
    input.args.includes(DEVELOPMENT_DRESS_FLAG)
  );
}

function configuredDressToolsEnabled(): boolean {
  try {
    return readConfiguredDressTools?.() === true;
  } catch {
    return false;
  }
}

/**
 * 敏感装扮工具开关（群聊任意字体与大小字、合并转发装扮编辑、装扮/表情独立下载、
 * 显式密钥工具与高敏 MCP 工具）。未安装宿主且未配置启用时默认关闭。
 */
export function developmentDressToolsEnabled(): boolean {
  const configuredEnabled = configuredDressToolsEnabled();
  if (configuredEnabled) return true;
  try {
    return resolveDevelopmentDressTools({
      packaged: getHost().isPackaged(),
      nodeEnv: process.env.NODE_ENV,
      args: process.argv,
      configuredEnabled,
      cliDismissed: cliFlagDismissed,
    });
  } catch {
    return false;
  }
}

export function requireDevelopmentDressTools(): void {
  if (!developmentDressToolsEnabled()) throw new Error('当前未启用高级装扮工具');
}
