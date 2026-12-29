// @vitest-environment node
import { expect, it } from 'vitest';
import { chatSendRestriction, type OnlineAccess } from '../src/renderer/src/lib/restrictedMode';

const source = { expectedAccountUin: 'sample', expectedAccountConfigId: 'original' };
const access: OnlineAccess = {
  source,
  qqOnline: true,
  attachEnabled: true,
  hasA2: true,
  hasD2: true,
  hasD2Key: true,
  hasGuid: true,
  hasUid: true,
  ssoReady: true,
};
const ready = { access, source, failed: false, readOnly: false };
it('已确认的在线状态才允许发送，切换来源、状态查询失败和只读模式不能复用旧的可发送状态', () => {
  expect(chatSendRestriction(ready)).toBeUndefined();
  expect(chatSendRestriction({ ...ready, readOnly: true })).toContain('只读');
  expect(chatSendRestriction({ ...ready, failed: true })).toContain('检查失败');
  expect(chatSendRestriction({ ...ready, access: undefined })).toContain('正在检查');
  for (const other of [{ expectedAccountUin: 'another' }, { expectedAccountConfigId: 'another' }])
    expect(chatSendRestriction({ ...ready, source: { ...source, ...other } })).toContain(
      '账号已切换',
    );
});
it('独立显示 QQ 已登录但无法从 WeQ 发信、QQ 离线和关闭在线能力，不展示底层异常', () => {
  const blocked = (change: Partial<OnlineAccess>) =>
    chatSendRestriction({ ...ready, access: { ...access, ...change } });
  expect(blocked({ accountIsStatic: true })).toContain('离线备份');
  expect(blocked({ accountIsAndroidBackup: true })).toContain('离线备份');
  expect(blocked({ safeMode: true })).toContain('安全模式');
  expect(blocked({ qqOnline: false })).toContain('未登录 QQ');
  expect(blocked({ attachEnabled: false })).toContain('在线能力已关闭');
  for (const field of ['hasA2', 'hasD2', 'hasD2Key', 'hasGuid', 'hasUid', 'ssoReady'] as const)
    expect(blocked({ [field]: false })).toContain('WeQ 发送暂不可用');
  expect(blocked({ needsMemoryRead: true, credentialsPending: true })).toContain('正在确认');
  expect(blocked({ credentialsIssue: { title: 'private', message: 'other' } })).not.toContain(
    'private',
  );
});
