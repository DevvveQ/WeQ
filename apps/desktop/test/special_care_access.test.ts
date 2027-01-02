// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  shouldQuerySpecialCare,
  specialCareBlocker,
} from '../src/renderer/src/lib/specialCareAccess';

describe('特别关心在线前置状态', () => {
  const ready = { qqOnline: true, attachEnabled: true, ssoReady: true };

  it('配置已在线但原生尚未登记时不允许查询，就绪后自动放行', () => {
    expect(specialCareBlocker({ ...ready, ssoReady: false, credentialsPending: true })).toBe(
      '正在准备在线凭据…',
    );
    expect(specialCareBlocker({ ...ready, ssoReady: false })).not.toBeNull();
    expect(specialCareBlocker({ ...ready, ssoReady: undefined })).not.toBeNull();
    expect(specialCareBlocker(ready)).toBeNull();
  });

  it('状态未知、离线或 QQ 在线能力关闭时不依赖残留的就绪标记', () => {
    expect(specialCareBlocker(undefined)).not.toBeNull();
    expect(specialCareBlocker({ ...ready, qqOnline: false })).toContain('QQ 未在线');
    expect(specialCareBlocker({ ...ready, attachEnabled: false })).toContain('QQ 在线能力未启用');
  });

  it('仅在进入联系人页且账号在线就绪时才允许查询特别关心，启动聊天页时不自动触发', () => {
    expect(
      shouldQuerySpecialCare({
        onlineReady: true,
        openedUin: '10001',
        specialCareUnavailable: null,
        contactsPageOpen: false,
      }),
    ).toBe(false);
    expect(
      shouldQuerySpecialCare({
        onlineReady: true,
        openedUin: '10001',
        specialCareUnavailable: null,
        contactsPageOpen: true,
      }),
    ).toBe(true);
    expect(
      shouldQuerySpecialCare({
        onlineReady: false,
        openedUin: '10001',
        specialCareUnavailable: null,
        contactsPageOpen: true,
      }),
    ).toBe(false);
    expect(
      shouldQuerySpecialCare({
        onlineReady: true,
        openedUin: '',
        specialCareUnavailable: null,
        contactsPageOpen: true,
      }),
    ).toBe(false);
    expect(
      shouldQuerySpecialCare({
        onlineReady: true,
        openedUin: '10001',
        specialCareUnavailable: '正在准备在线凭据…',
        contactsPageOpen: true,
      }),
    ).toBe(false);
  });
});
