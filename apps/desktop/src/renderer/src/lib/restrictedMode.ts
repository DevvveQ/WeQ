export interface OnlineAccess {
  source?: { expectedAccountUin: string; expectedAccountConfigId: string };
  qqOnline: boolean;
  qqPid?: number | null;
  attachEnabled: boolean;
  safeMode?: boolean;
  accountIsStatic?: boolean;
  accountIsAndroidBackup?: boolean;
  hasA2: boolean;
  hasD2: boolean;
  hasD2Key: boolean;
  hasGuid: boolean;
  hasUid?: boolean;
  needsMemoryRead?: boolean;
  ssoReady?: boolean;
  credentialsPending?: boolean;
  credentialsCancelled?: boolean;
  credentialsError?: string | null;
  awaitingHostAuthorization?: boolean;
  /** 需要用户处理的凭据原因（长期授权修复、热更新后需重启 QQ 或多开冲突）。 */
  credentialsIssue?: {
    kind?: 'authorization-repair' | 'qq-restart-required' | 'qq-multi-instance-conflict';
    title: string;
    message: string;
  } | null;
}

export interface Restriction {
  code:
    | 'offline'
    | 'disabled'
    | 'safe-mode'
    | 'host-authorization'
    | 'sip'
    | 'credentials'
    | 'checking'
    | 'authorization'
    | 'qq-restart'
    | 'multi-instance'
    | 'data-access';
  title: string;
  guidance: string;
}

export function dataAccessRestriction(status?: string): Restriction[] {
  if (status !== 'denied' && status !== 'error') return [];
  return [
    {
      code: 'data-access',
      title: status === 'denied' ? 'QQ 数据读取受限' : 'QQ 数据读取检测失败',
      guidance: '',
    },
  ];
}

function offlineRestriction(
  sipEnabled?: boolean | null,
  hasCurrentAccount = true,
  isWeb = false,
  hasDesktopHost = true,
): Restriction {
  const account = hasCurrentAccount ? '当前账号' : '要使用的 QQ 账号';
  const guidance =
    sipEnabled === true
      ? isWeb
        ? hasDesktopHost
          ? `请在运行 WeQ 的 Mac 上通过 QQ 调试副本登录${account}，登录后会自动重新检查。`
          : `请在宿主机 Mac 的 QQ 调试副本中登录${account}，登录后会自动重新检查。`
        : `请在 QQ 调试副本中登录${account}，登录后会自动重新检查。`
      : isWeb
        ? hasDesktopHost
          ? `请在电脑端登录${account}的 QQ，登录后会自动重新检查。`
          : `请在运行 WeQ 服务的宿主机上登录${account}的 QQ，登录后会自动重新检查。`
        : `请在本机 QQ 登录${account}，登录后会自动重新检查。`;
  return {
    code: 'offline',
    title: hasCurrentAccount ? '当前账号未登录 QQ' : 'QQ 不在线',
    guidance,
  };
}

/** 启动页未选账号，进程在运行与账号已登录是两项不同事实。 */
export function startupRestrictionReasons(input: {
  probe?: { count: number | null; runningCount?: number | null };
  sipEnabled?: boolean | null;
  dataStatus?: string;
  failed?: boolean;
  safeMode?: boolean;
  isWeb?: boolean;
  hasDesktopHost?: boolean;
}): Restriction[] {
  const reasons = dataAccessRestriction(input.dataStatus);
  if (input.safeMode) {
    reasons.push({
      code: 'safe-mode',
      title: '安全模式已暂停在线能力',
      guidance: '当前以安全模式启动，已暂停 QQ 在线能力。请正常重启 WeQ 后恢复使用。',
    });
    return reasons;
  }
  const hasPermissionIssue = input.dataStatus === 'denied' || input.dataStatus === 'error';
  if (input.failed || input.probe?.count === null) {
    reasons.push({
      code: 'checking',
      title: 'QQ 在线状态待确认',
      guidance: input.probe?.runningCount
        ? hasPermissionIssue
          ? 'QQ 正在运行。请按上方提示处理读取权限，WeQ 会继续检查登录状态。'
          : 'QQ 正在运行，暂时无法确认登录状态，稍后会自动重试。'
        : '暂时无法读取 QQ 的登录状态，稍后会自动再试。',
    });
  } else if (input.probe?.count === 0) {
    reasons.push(
      offlineRestriction(input.sipEnabled, false, input.isWeb, input.hasDesktopHost ?? true),
    );
  }
  return reasons;
}

/** 只依据已确认的能力判断；没有密码请求不等于需要提权。 */
export function restrictionReasons(input: {
  access?: OnlineAccess;
  sipEnabled?: boolean | null;
  failed?: boolean;
  isWeb?: boolean;
  hasDesktopHost?: boolean;
}): Restriction[] {
  if (!input.access)
    return input.failed
      ? [
          {
            code: 'checking',
            title: '状态检查失败',
            guidance: '稍后会自动检查 QQ 与在线功能状态。',
          },
        ]
      : [];
  const access = input.access;
  // 静态备份 / 安卓备份是离线快照，不适用本机 QQ 在线能力提示。
  if (access.accountIsStatic) return [];
  const reasons: Restriction[] = [];
  if (access.safeMode) {
    reasons.push({
      code: 'safe-mode',
      title: '安全模式已暂停在线能力',
      guidance: '当前以安全模式启动，已暂停 QQ 在线能力。请正常重启 WeQ 后恢复使用。',
    });
    return reasons;
  }
  const multiInstanceConflict = access.credentialsIssue?.kind === 'qq-multi-instance-conflict';
  if (multiInstanceConflict && access.credentialsIssue) {
    reasons.push({
      code: 'multi-instance',
      title: access.credentialsIssue.title,
      guidance: access.credentialsIssue.message,
    });
  } else if (!access.qqOnline) {
    reasons.push(
      offlineRestriction(input.sipEnabled, true, input.isWeb, input.hasDesktopHost ?? true),
    );
  }
  if (!access.attachEnabled)
    reasons.push({
      code: 'disabled',
      title: 'QQ 在线能力已关闭',
      guidance: '在「QQ 能力档位」选择在线模式或完整模式后可用。',
    });
  const sessionReady =
    access.hasA2 && access.hasD2 && access.hasD2Key && access.needsMemoryRead !== true;
  const ready =
    sessionReady && access.hasGuid && access.hasUid !== false && access.ssoReady !== false;
  if (access.qqOnline && access.attachEnabled && access.credentialsIssue && !multiInstanceConflict)
    reasons.push({
      code: access.credentialsIssue.kind === 'qq-restart-required' ? 'qq-restart' : 'authorization',
      title: access.credentialsIssue.title,
      guidance: access.credentialsIssue.message,
    });
  else if (access.qqOnline && access.attachEnabled && !ready && !multiInstanceConflict) {
    if (input.isWeb && access.awaitingHostAuthorization) {
      reasons.push({
        code: 'host-authorization',
        title: '电脑端等待管理员授权',
        guidance:
          input.hasDesktopHost === false
            ? '宿主机正在等待管理员授权，请在宿主机完成授权后自动继续。'
            : '运行 WeQ 桌面端的电脑正在等待管理员授权，请在电脑端完成授权后自动继续。',
      });
    } else if (input.sipEnabled === true && !sessionReady && !access.credentialsPending) {
      reasons.push({
        code: 'sip',
        title: 'QQ 调试读取尚未就绪',
        guidance: input.isWeb
          ? input.hasDesktopHost === false
            ? '请在宿主机 Mac 的 QQ 调试副本中登录当前账号，登录后会自动继续。'
            : '请在运行 WeQ 的 Mac 上用 WeQ 桌面端管理 QQ 调试副本并登录当前账号，登录后会自动继续。'
          : '请在 QQ 调试副本中登录当前账号，登录后会自动继续。',
      });
    } else if (access.credentialsCancelled) {
      reasons.push({
        code: 'credentials',
        title: '已取消管理员授权',
        guidance: '后台已暂停自动重试。请保持 QQ 登录并点击「重试获取在线凭据」继续。',
      });
    } else if (access.credentialsError && !access.credentialsPending) {
      reasons.push({
        code: 'credentials',
        title: '在线凭据获取失败',
        guidance: access.credentialsError,
      });
    } else {
      reasons.push({
        code: 'credentials',
        title: '会话凭据不完整',
        guidance:
          '在线功能所需的会话凭据或设备身份尚未就绪，后台会自动重试。请保持 QQ 登录，也可手动重试获取凭据。',
      });
    }
  }
  if (input.failed)
    reasons.push({
      code: 'checking',
      title: '状态检查失败',
      guidance: '暂时无法确认最新状态，稍后会自动再试。',
    });
  return reasons;
}

export function restrictedActionTitle(
  action: string,
  options?: {
    reasons?: readonly Restriction[];
    mode?: string;
    isStatic?: boolean;
  },
): string {
  if (options?.isStatic) return `静态备份不支持${action}，请打开本机 QQ 账号`;
  const reasons = options?.reasons;
  if (reasons?.some((reason) => reason.code === 'safe-mode'))
    return `安全模式下已暂停在线能力，无法${action}`;
  if (reasons?.length && reasons.every((reason) => reason.code === 'disabled')) {
    if (options?.mode === 'read-only')
      return `当前为只读模式，无法${action}（可在「QQ 能力档位」切换）`;
    if (options?.mode === 'local')
      return `当前为本地模式，无法${action}（可在「QQ 能力档位」切换）`;
    return `当前未启用 QQ 在线能力，无法${action}（可在「QQ 能力档位」切换）`;
  }
  return `在线能力受限，无法${action}`;
}

/** 主聊天与在线状态提示共用判定。错误和旧账号的缓存都不能当成当前账号可发送。 */
export function chatSendRestriction(input: {
  access?: OnlineAccess;
  source?: OnlineAccess['source'] | null;
  readOnly: boolean;
  mode?: string;
  failed: boolean;
}): string | undefined {
  const { access, source, readOnly, failed } = input;
  if (readOnly) return '当前为只读模式，无法发送消息';
  if (failed) return '在线状态检查失败，稍后会自动重试';
  if (!access) return '正在检查当前账号的在线状态';
  if (access.accountIsStatic || access.accountIsAndroidBackup) return '离线备份无法发送消息';
  if (access.safeMode) return '安全模式下无法发送消息';
  if (
    source &&
    access.source &&
    (source.expectedAccountUin !== access.source.expectedAccountUin ||
      source.expectedAccountConfigId !== access.source.expectedAccountConfigId)
  )
    return '账号已切换，正在更新发送状态';
  const reason = restrictionReasons({ access })[0];
  if (!reason) return;
  switch (reason.code) {
    case 'offline':
      return '当前账号未登录 QQ，无法发送消息';
    case 'disabled':
      return input.mode === 'local'
        ? '当前为本地模式，无法发送消息'
        : 'QQ 在线能力已关闭，无法发送消息';
    case 'multi-instance':
      return '当前账号存在多个 QQ 实例，暂时无法发送';
    default:
      return access.credentialsPending
        ? '正在确认当前账号的在线状态'
        : 'QQ 已登录，WeQ 发送暂不可用，请查看「QQ 在线能力」';
  }
}
