export type WindowControlsStyle = 'native' | 'windows';

export function supportsWindowsStyleControls(platform: string): boolean {
  return platform === 'darwin' || platform === 'linux';
}

/**
 * Windows 始终使用自绘按钮；macOS 账号选择页隐藏红绿灯保持统一，主界面跟随偏好；
 * Linux 无法在运行时切换系统边框，账号选择页与主界面统一跟随偏好，避免进出主窗重建窗口。
 */
export function windowControlsStyle(
  platform: string,
  windowsStyle: boolean,
  layout: 'home' | 'chat',
): WindowControlsStyle {
  if (platform === 'win32' || windowsStyle) return 'windows';
  if (platform === 'darwin' && layout === 'home') return 'windows';
  return 'native';
}
