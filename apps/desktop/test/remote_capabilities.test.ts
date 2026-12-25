// @vitest-environment node
import { expect, it } from 'vitest';
import {
  remoteProcedureUnavailable,
  webProcedureUnavailable,
} from '../src/shared/remote_capabilities';

it.each([
  'bootstrap.pickTencentFilesRoot',
  'bootstrap.pickCacheDir',
  'bootstrap.pickCallRecordingDir',
  'bootstrap.clearStorageData',
  'bootstrap.installMcpToAgents',
  'bootstrap.getMcpAccountGrants',
  'bootstrap.setMcpAccountGrant',
  'bootstrap.setAutostart',
  'bootstrap.launchQq',
  'bootstrap.restartQq',
  'bootstrap.backupRestart',
  'account.dbExplorer.updateCell',
  'account.resourceCleanup.cleanup',
  'dbRepair.restore',
  'dbRepair.repairSelected',
  'dbRepair.scanAccount',
  'dbRepair.deleteReport',
  'remote.setEnabled',
  'remote.setLanPort',
  'remote.setWebEnabled',
  'remote.refreshNetwork',
  'remote.setAccountConfigIds',
  'remote.decideAccountAccess',
  'remote.status',
  'wonderfulTools.loginAccountDelete',
  'wonderfulTools.overview',
  'update.install',
])('Remote 不提供防失联、授权变更或电脑管理操作 %s', (path) => {
  expect(remoteProcedureUnavailable(path, {}, true)).toBe(true);
});

it.each([
  'bootstrap.listAccounts',
  'bootstrap.listAccountConfigs',
  'bootstrap.readConfig',
  'bootstrap.rebuildAccount',
])('按账号授权的 Remote 会话隔离跨账号入口 %s', (path) => {
  expect(remoteProcedureUnavailable(path, {}, true)).toBe(true);
  expect(remoteProcedureUnavailable(path, {}, false)).toBe(false);
});

it.each([
  'bootstrap.openAccount',
  'bootstrap.closeAccount',
  'bootstrap.openStaticAccount',
  'bootstrap.backupBeginUpload',
  'bootstrap.backupStage',
  'bootstrap.backupApply',
  'account.getMessages',
  'account.sendText',
  'account.pickedFileChunk',
  'account.listExportBaselines',
  'account.dbExplorer.getRows',
  'account.dbExplorer.runSql',
  'account.startDatabasePlainExport',
  'account.exportTaskDownload',
  'mail.download',
  'update.check',
  'update.download',
  'update.controlDownload',
  'update.setInterval',
  'update.setPrerelease',
  'update.dismissBanner',
  'remote.webStatus',
  'remote.dismissPairingBanner',
  'dbRepair.status',
  'dbRepair.maintenance',
  'dbRepair.reports',
  'dbRepair.report',
  'dbRepair.reportStatus',
  'dbRepair.history',
  'dbRepair.legacyReport',
  'wonderfulTools.captureSupport',
])('Remote 放开只读、更新下载与正常业务 %s', (path) => {
  expect(remoteProcedureUnavailable(path, {}, true)).toBe(false);
});

it('Web 仅拦防失联、配对授权与原地数据库修复/写入，放开 MCP、更新下载与只读报告', () => {
  for (const blocked of [
    'update.install',
    'remote.setWebEnabled',
    'remote.setEnabled',
    'remote.refreshNetwork',
    'remote.changeNetwork',
    'remote.webToken',
    'remote.status',
    'remote.decide',
    'remote.setAccountConfigIds',
    'bootstrap.launchQq',
    'bootstrap.restartQq',
    'bootstrap.backupRestart',
    'dbRepair.repairSelected',
    'dbRepair.restore',
    'account.dbExplorer.updateCell',
  ])
    expect(webProcedureUnavailable(blocked, {}), blocked).toBe(true);
  expect(webProcedureUnavailable('account.dbExplorer.runSql', { sql: 'DELETE FROM t' })).toBe(true);
  expect(webProcedureUnavailable('account.dbExplorer.runSql', { sql: 'SELECT 1' })).toBe(false);

  for (const allowed of [
    'update.check',
    'update.download',
    'update.setInterval',
    'update.setPrerelease',
    'remote.webStatus',
    'dbRepair.reports',
    'dbRepair.status',
    'bootstrap.getMcpAccountGrants',
    'bootstrap.setMcpAccountGrant',
    'bootstrap.installMcpToAgents',
    'wonderfulTools.overview',
    'account.listExportBaselines',
  ])
    expect(webProcedureUnavailable(allowed, {}), allowed).toBe(false);
});

it('仅拦截录音设置里的电脑目录，正常录制偏好仍可保存', () => {
  expect(remoteProcedureUnavailable('bootstrap.setCallRecording', { mode: 'mixed' })).toBe(false);
  expect(remoteProcedureUnavailable('bootstrap.setCallRecording', { dir: null })).toBe(true);
  expect(remoteProcedureUnavailable('bootstrap.setCallRecording', { dir: '/computer' })).toBe(true);
});

it('导出查看器仅接受设备上传文件，不能经 Remote 扫描电脑目录', () => {
  expect(remoteProcedureUnavailable('exportViewer.pick', { directory: true })).toBe(true);
  expect(remoteProcedureUnavailable('exportViewer.pick', { directory: false })).toBe(true);
  expect(
    remoteProcedureUnavailable('exportViewer.pick', {
      directory: false,
      uploadPath: '/staging/chat.json',
    }),
  ).toBe(false);
});

it('Remote SQL 入口不开放写语句和可写 PRAGMA，读取仍交给后端只读执行', () => {
  expect(remoteProcedureUnavailable('account.dbExplorer.runSql', { sql: 'SELECT 1' })).toBe(false);
  expect(remoteProcedureUnavailable('account.dbExplorer.runSql', { sql: 'UPDATE t SET n=2' })).toBe(
    true,
  );
  expect(
    remoteProcedureUnavailable('account.dbExplorer.runSql', { sql: 'PRAGMA user_version=9' }),
  ).toBe(true);
});
