import { systemPreferences, type BrowserWindow } from 'electron';
import { requirePlatform } from './context/app_context';

export type SystemAuthStatus = {
  platform: NodeJS.Platform;
  available: boolean;
  method: 'windows-hello' | 'touch-id' | 'none';
  displayName: string;
  error?: string;
};

export type SystemAuthVerifyResult = {
  success: boolean;
  method: 'windows-hello' | 'touch-id' | 'none';
  error?: string;
};

export class SystemAuthService {
  /**
   * win32 的可用性探测结果。结果在一次运行内不会变，所以只探一次并缓存 ——
   * 否则每次进设置页都要重复查 WinRT。
   *
   * 新版 nt_helper 提供 `checkWindowsHelloAvailabilityAsync`（原生线程池异步
   * 执行，不阻塞事件循环）；旧产物回退到 `setImmediate` + 同步调用。
   */
  private win32Availability: SystemAuthStatus | null = null;
  private win32Probe: Promise<SystemAuthStatus> | null = null;

  /**
   * 应用启动时立即调用，在后台开始探测 Windows Hello 可用性。
   * 这样等 UI 真正需要时，大概率已经探测完成，不会阻塞渲染。
   */
  warmup(): void {
    if (process.platform !== 'win32') return;
    if (this.win32Availability || this.win32Probe) return;
    // 启动探测，不等待结果
    void this.resolveStatus();
  }

  getStatus(): SystemAuthStatus {
    if (process.platform === 'win32') {
      return {
        platform: process.platform,
        available: false,
        method: 'none',
        displayName: 'Windows Hello',
        error: '正在检测 Windows Hello 状态。',
      };
    }

    if (process.platform === 'darwin') {
      const available = systemPreferences.canPromptTouchID();
      return {
        platform: process.platform,
        available,
        method: available ? 'touch-id' : 'none',
        displayName: 'Touch ID',
        error: available ? undefined : '当前设备不支持 Touch ID 或未启用。',
      };
    }

    return {
      platform: process.platform,
      available: false,
      method: 'none',
      displayName: '系统认证',
      error: `当前平台暂不支持系统认证：${process.platform}`,
    };
  }

  /**
   * 可用性探测。win32 上优先走异步 native `checkWindowsHelloAvailabilityAsync`；
   * 兼容旧产物时把同步 native 调用挪到 `setImmediate` 后执行。结果缓存，只探一次。
   */
  async resolveStatus(): Promise<SystemAuthStatus> {
    if (process.platform !== 'win32') return this.getStatus();
    if (this.win32Availability) return this.win32Availability;
    this.win32Probe ??= this.probeWindowsHello().then((status) => {
      this.win32Availability = status;
      this.win32Probe = null;
      return status;
    });
    return this.win32Probe;
  }

  private async probeWindowsHello(): Promise<SystemAuthStatus> {
    try {
      const nt = requirePlatform().native.ntHelper;
      const result =
        typeof nt.checkWindowsHelloAvailabilityAsync === 'function'
          ? await nt.checkWindowsHelloAvailabilityAsync()
          : await new Promise<ReturnType<typeof nt.checkWindowsHelloAvailability>>(
              (resolve, reject) => {
                setImmediate(() => {
                  try {
                    resolve(nt.checkWindowsHelloAvailability());
                  } catch (error) {
                    reject(error);
                  }
                });
              },
            );
      return {
        platform: process.platform,
        available: result.available,
        method: result.available ? 'windows-hello' : 'none',
        displayName: 'Windows Hello',
        ...(result.available ? {} : { error: this.mapAvailabilityError(result.code) }),
      };
    } catch (error) {
      return {
        platform: process.platform,
        available: false,
        method: 'none',
        displayName: 'Windows Hello',
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async verify(reason?: string, _targetWindow?: BrowserWindow): Promise<SystemAuthVerifyResult> {
    if (process.platform === 'win32') {
      try {
        const nt = requirePlatform().native.ntHelper;
        const prompt = reason || '请验证身份以解锁 WeQ';
        const result =
          typeof nt.verifyWindowsHelloAsync === 'function'
            ? await nt.verifyWindowsHelloAsync(prompt, null)
            : nt.verifyWindowsHello(prompt, null);
        if (result.success) {
          return { success: true, method: 'windows-hello' };
        }
        return {
          success: false,
          method: 'windows-hello',
          error: this.mapVerificationError(result.code),
        };
      } catch (error) {
        return {
          success: false,
          method: 'windows-hello',
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }

    const status = this.getStatus();
    if (!status.available) {
      return {
        success: false,
        method: status.method,
        error: status.error ?? '当前设备不可用。',
      };
    }

    try {
      await systemPreferences.promptTouchID(reason || '请验证身份');
      return { success: true, method: 'touch-id' };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        success: false,
        method: 'touch-id',
        error: message.includes('User canceled') ? '用户取消了 Touch ID 验证。' : message,
      };
    }
  }

  private mapAvailabilityError(code: number): string {
    switch (code) {
      case 1:
        return '当前设备不支持 Windows Hello。';
      case 2:
        return '当前用户尚未配置 Windows Hello。';
      case 3:
        return 'Windows Hello 被系统策略禁用。';
      case 4:
        return 'Windows Hello 当前正忙，请稍后重试。';
      case 100:
        return '当前平台暂不支持 Windows Hello。';
      default:
        return `Windows Hello 当前不可用（代码 ${code}）。`;
    }
  }

  private mapVerificationError(code: number): string {
    switch (code) {
      case 1:
        return '当前设备不支持 Windows Hello。';
      case 2:
        return '当前用户尚未配置 Windows Hello。';
      case 3:
        return 'Windows Hello 被系统策略禁用。';
      case 4:
        return 'Windows Hello 当前正忙，请稍后重试。';
      case 5:
        return '验证次数过多，请稍后再试。';
      case 6:
        return '已取消 Windows Hello 验证。';
      case 100:
        return '当前平台暂不支持 Windows Hello。';
      default:
        return `Windows Hello 验证失败（代码 ${code}）。`;
    }
  }
}

export const systemAuthService = new SystemAuthService();
