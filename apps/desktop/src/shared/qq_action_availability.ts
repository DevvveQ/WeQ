export type QqAction = 'sendTuwenArk' | 'sendGroupSignup' | 'setGroupAdminPermissions';

const UNAVAILABLE: Readonly<Partial<Record<QqAction, string>>> = {
  sendGroupSignup: 'QQ 暂不支持从 WeQ 发送群报名卡片。',
  setGroupAdminPermissions: 'QQ 暂不支持从 WeQ 修改指定管理员的撤回和踢人权限。',
};

const TUWEN_ARK_WINDOWS_ONLY = '图文 Ark 卡片仅支持 Windows 版 QQ。';

/**
 * 某平台下 QQ 操作是否不可用；返回文案表示不可用，`undefined` 表示可用。
 *
 * 图文 Ark（OIDB 0xdc2_34）只有 Windows 版 QQ 的 imagent 下发规则接受该 appId，
 * Linux / macOS 会被服务端以 901501 拒绝，因此只在 Windows 开放。
 */
export function qqActionUnavailableOn(
  action: QqAction,
  platform: string | undefined,
): string | undefined {
  if (action === 'sendTuwenArk') return platform === 'win32' ? undefined : TUWEN_ARK_WINDOWS_ONLY;
  return UNAVAILABLE[action];
}

export function isQqActionSupportedOn(action: QqAction, platform: string | undefined): boolean {
  return qqActionUnavailableOn(action, platform) === undefined;
}
