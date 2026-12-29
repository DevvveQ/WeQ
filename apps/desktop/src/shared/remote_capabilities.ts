/**
 * 客户端能力与防失联规则单源。
 *
 * 原则：完全信任已认证各端；仅在以下三类边界拦截：
 * 1. 防失联与原地数据库修复/覆盖恢复（Web 与 Remote 均仅限桌面端）；
 * 2. 宿主机物理能力与目录/系统环境（Remote 不可操作本机弹窗、路径或系统设置）；
 * 3. Remote 设备账号控制（禁止 Remote 给自己修改授权范围或绕过账号隔离）。
 */
const lockoutAndRepairProcedures = new Set([
  'update.install',
  'remote.setWebEnabled',
  'remote.setWebAutoStart',
  'remote.webToken',
  'remote.status',
  'remote.setEnabled',
  'remote.setMode',
  'remote.setLanPort',
  'remote.setTailscaleEnabled',
  'remote.setTailscaleOptions',
  'remote.changeNetwork',
  'remote.refreshNetwork',
  'remote.openLogin',
  'remote.invite',
  'remote.decide',
  'remote.revoke',
  'remote.decideAccountAccess',
  'remote.setAccountConfigIds',
  'remote.accounts',
  'remote.pairingAccounts',
  'bootstrap.launchQq',
  'bootstrap.restartQq',
  'bootstrap.backupRestart',
  'dbRepair.resumeReport',
  'dbRepair.scanAccount',
  'dbRepair.appendScan',
  'dbRepair.repairSelected',
  'dbRepair.repairStorage',
  'dbRepair.stopMaintenance',
  'dbRepair.prepareEndMaintenance',
  'dbRepair.endMaintenance',
  'dbRepair.deleteReport',
  'dbRepair.setRepairBackupMode',
  'dbRepair.setCheckupConcurrency',
  'dbRepair.resetCacheLocation',
  'dbRepair.backup',
  'dbRepair.restore',
  'dbRepair.deleteBackup',
  'dbRepair.deleteRecord',
  'account.dbExplorer.updateCell',
  'account.dbExplorer.insertRow',
  'account.dbExplorer.deleteRow',
]);

/** 需要宿主机原生弹窗、访达定位或本机系统环境的能力。 */
const hostPhysicalProcedures = new Set([
  'bootstrap.pickTencentFilesRoot',
  'bootstrap.pickMsgDb',
  'bootstrap.pickStaticDbDir',
  'bootstrap.pickCacheDir',
  'bootstrap.pickCallRecordingDir',
  'bootstrap.pickDefaultExportDir',
  'bootstrap.pickExportSaveDirectory',
  'bootstrap.pickExternalChatpicDir',
  'bootstrap.revealStorageItem',
  'bootstrap.backupPick',
  'bootstrap.backupOpenDirectory',
  'bootstrap.backupRevealExport',
  'bootstrap.setAutostart',
  'bootstrap.setShowWindowOnAutostart',
  'bootstrap.setWindowCloseBehavior',
  'bootstrap.setWindowsStyleControls',
  'bootstrap.openQqDataAccessSettings',
  'bootstrap.qqDebugCopyAction',
  'bootstrap.qqDebugCopyPermission',
  'account.pickDecryptOutputDir',
  'account.pickQzoneAlbumExportDir',
  'account.pickGroupAlbumExportDir',
  'account.pickGroupFileExportDir',
  'account.pickExportBaselineDirectory',
  'account.pickCollectionMediaSaveDirectory',
  'account.revealSavedCollectionMedia',
  'dbRepair.pickCacheLocation',
  'dbRepair.exportMaintenanceReport',
  'dbRepair.exportLegacyReport',
  'dbRepair.revealReport',
  'dbRepair.revealBackup',
  'wonderfulTools.pickDatabase',
  'help.openFolder',
  'performanceMonitor.openFolder',
  'exportViewer.revealMedia',
]);

/** Remote 端额外限制的电脑目录管理与本机文件清理操作（正常业务数据和导出暂存不受影响）。 */
const remoteHostDirectoryProcedures = new Set([
  'bootstrap.scanStaticDirs',
  'bootstrap.scanStaticDirsProgress',
  'bootstrap.testStaticDir',
  'bootstrap.clearCacheDir',
  'bootstrap.clearStorageData',
  'bootstrap.clearWeqCache',
  'bootstrap.setLogRetentionDays',
  'bootstrap.setDefaultExportDir',
  'bootstrap.setExportSaveMode',
  'bootstrap.setExportSaveDefaults',
  'bootstrap.setExternalChatpic',
  'help.clearLogHistory',
  'account.resourceCleanup.cleanup',
  'account.resourceCleanup.control',
  'exportViewer.scan',
  'exportViewer.scanProgress',
  'wonderfulTools.peekDatabaseHeader',
  'wonderfulTools.fetchOtherDeviceKey',
  'wonderfulTools.loginAccountRemoveA1',
  'wonderfulTools.loginAccountDelete',
  'wonderfulTools.loginAccountRotateGuid',
]);

/** 禁止 Remote 通过 MCP 默认令牌、账号授权或跨账号工具绕过自身授权范围。 */
const remoteScopeProcedures = new Set([
  'bootstrap.setDressToolsEnabled',
  'bootstrap.getMcpClientConfig',
  'bootstrap.regenerateMcpToken',
  'bootstrap.getMcpAccountGrants',
  'bootstrap.setMcpAccountGrant',
  'bootstrap.createMcpAccountToken',
  'bootstrap.revokeMcpAccountToken',
  'bootstrap.installMcpToAgents',
  'bootstrap.listMcpAgentTargets',
  'wonderfulTools.exportAccountEnv',
  'wonderfulTools.overview',
  'wonderfulTools.scanKey',
  'wonderfulTools.cancelKeyScan',
  'wonderfulTools.onKeyScanProgress',
  'wonderfulTools.captureStart',
  'wonderfulTools.capturePoll',
  'wonderfulTools.captureStop',
  'wonderfulTools.captureExport',
  'wonderfulTools.loginAccountsOverview',
]);

/** 按账号授权的 Remote 会话不可枚举或重建其他账号的配置与登录态。 */
const remoteAccountScopedProcedures = new Set([
  'bootstrap.readConfig',
  'bootstrap.listAccounts',
  'bootstrap.listAccountConfigs',
  'bootstrap.resolveQqPid',
  'bootstrap.probeOnline',
  'bootstrap.dbFileSizes',
  'bootstrap.ntDataSizes',
  'bootstrap.accountDirSizeProgress',
  'bootstrap.testDatabaseKey',
  'bootstrap.verifyAccountKey',
  'bootstrap.fetchAccount',
  'bootstrap.quickLogin',
  'bootstrap.qrLogin',
  'bootstrap.rebuildAccount',
]);

export const LOCKOUT_UNSUPPORTED_MESSAGE = '此操作可能导致断连或需要本机处理，请在电脑端操作。';

export const REMOTE_UNSUPPORTED_MESSAGE =
  'WeQ Remote 不支持管理电脑文件、系统环境或修改授权范围，请在电脑端操作。';

function isWriteSql(path: string, input: unknown): boolean {
  return (
    path === 'account.dbExplorer.runSql' &&
    Boolean(input && typeof input === 'object' && 'sql' in input) &&
    (typeof (input as { sql: unknown }).sql !== 'string' ||
      !/^\s*(select|with|explain)\b/i.test((input as { sql: string }).sql))
  );
}

export function webProcedureUnavailable(path: string, input: unknown): boolean {
  return lockoutAndRepairProcedures.has(path) || isWriteSql(path, input);
}

export function remoteProcedureUnavailable(
  path: string,
  input: unknown,
  accountScoped = false,
): boolean {
  if (
    lockoutAndRepairProcedures.has(path) ||
    hostPhysicalProcedures.has(path) ||
    remoteHostDirectoryProcedures.has(path) ||
    remoteScopeProcedures.has(path) ||
    (accountScoped && remoteAccountScopedProcedures.has(path))
  )
    return true;
  if (path === 'bootstrap.setCallRecording' && input && typeof input === 'object')
    return ['dir', 'systemAudio', 'udpTrace'].some((key) => Object.hasOwn(input, key));
  if (isWriteSql(path, input)) return true;
  if (path === 'account.startExport' && input && typeof input === 'object')
    return 'baselineDirectory' in input && Boolean(input.baselineDirectory);
  if (path === 'exportViewer.pick')
    return (
      !input ||
      typeof input !== 'object' ||
      !('uploadPath' in input) ||
      !input.uploadPath ||
      ('directory' in input && input.directory === true)
    );
  return false;
}

const computerSettingsPages = new Set([
  'saving',
  'weq-storage',
  'qq-accounts',
  'long-term-authorization',
]);
const computerSettingIds = new Set([
  'database-repair',
  'weq-space-cleanup',
  'qq-storage-cleanup',
  'qq-accounts',
  'external-chatpic',
  'call-udp-trace',
  'other-device-key',
  'qq-debug-copy',
  'long-term-authorization',
  'startup-enabled',
  'window-close-behavior',
  'mcp-account-access',
  'mcp-connection',
  'mcp-install',
  'log-retention',
  'log-capacity',
  'log-storage',
]);

const computerResetCards = new Set([
  'startup-system',
  'window',
  'file-saving',
  'call-directory',
  'call-trace',
  'external-chatpic',
  'logs',
]);

/**
 * 项目名（设置行标题 / 搜索条目名）层面的禁项。有些行没有 settingId，或者
 * 同一个 settingId 下只有某一项要藏，只能按名字认。放在这里而不是搜索里，
 * 新增禁项时导航、搜索、重置三处自动一起生效。
 */
const computerSettingItems = new Set([
  '自启时显示窗口',
  '使用仿 Windows 窗口按钮',
  '同时录电脑声音',
  '保存位置',
  '记录 UDP 流量',
]);

/** Remote 不提供的维护工具（MaintenanceTool id）；DataMaintenanceSection 只是转出这份清单。 */
export type RemoteBlockedMaintenanceTool =
  | 'cleanup'
  | 'db-repair'
  | 'other-device-key'
  | 'login-accounts';
export const REMOTE_BLOCKED_MAINTENANCE_TOOLS: readonly RemoteBlockedMaintenanceTool[] = [
  'cleanup',
  'db-repair',
  'other-device-key',
  'login-accounts',
];

export function remoteMaintenanceToolAvailable(tool: string): boolean {
  return !(REMOTE_BLOCKED_MAINTENANCE_TOOLS as readonly string[]).includes(tool);
}

/** 供遍历式测试用：表本身是唯一真源，测试按表逐项验证消费方没有漏。 */
export const REMOTE_BLOCKED_SETTING_PAGES: readonly string[] = [...computerSettingsPages];
export const REMOTE_BLOCKED_SETTING_IDS: readonly string[] = [...computerSettingIds];
export const REMOTE_BLOCKED_SETTING_ITEMS: readonly string[] = [...computerSettingItems];
export const REMOTE_BLOCKED_RESET_CARDS: readonly string[] = [...computerResetCards];

export function remoteResetCardAvailable(card: string): boolean {
  return !computerResetCards.has(card);
}

/** 导航、设置搜索和重置入口共用同一份可用项清单。 */
export function remoteSettingAvailable(page: string, settingId?: string, item?: string): boolean {
  return (
    !computerSettingsPages.has(page) &&
    !(settingId && computerSettingIds.has(settingId)) &&
    !(item && computerSettingItems.has(item))
  );
}
