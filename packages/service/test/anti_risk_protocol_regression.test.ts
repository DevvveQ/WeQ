/**
 * 防风控与反混血发包离线防回退测试。
 *
 * 锁定已完成验收的核心约束，不触网、不改变线格式：
 * 1. 单源 ClientIdentityProfile 在三平台 × 三请求语义下保持 OS 与 Client Hints 自洽；
 * 2. 单源 Android 画像与礼物商城等调用点不回退到硬编码撞机机型或过时版本；
 * 3. 纯文本 PbSendMsg（群聊与带 UID 私聊）默认不附带 Android 默认装扮骨架；
 * 4. 已治理的 WeQ 传输、邮箱、SSO 与装扮源码不再引入残缺/跨 OS UA 或已退役接口。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildSendRequest,
  createAndroidIdentityProfile,
  createClientIdentityProfile,
  DEFAULT_ANDROID_QQ_QUA,
  getDefaultAndroidIdentity,
} from '@weqbot/protocol';

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..');

describe('防混血发包离线防回退守卫', () => {
  it('ClientIdentityProfile 在三平台 × 三语义下保持 OS 与 Client Hints 严格一致', () => {
    const matrix = [
      {
        platform: 'darwin' as const,
        arch: 'arm64',
        qqVersion: '7.0.6',
        qqBuild: '55723',
        qqAppId: '537410832',
        expectedOsToken: 'Macintosh; Intel Mac OS X',
        expectedSecPlatform: '"macOS"',
      },
      {
        platform: 'win32' as const,
        arch: 'x64',
        qqVersion: '9.9.37',
        qqBuild: '54395',
        qqAppId: '537403723',
        expectedOsToken: 'Windows NT 10.0; Win64; x64',
        expectedSecPlatform: '"Windows"',
      },
      {
        platform: 'linux' as const,
        arch: 'x64',
        qqVersion: '3.2.35',
        qqBuild: '54395',
        qqAppId: '537403759',
        expectedOsToken: 'X11; Linux x86_64',
        expectedSecPlatform: '"Linux"',
      },
    ];

    for (const item of matrix) {
      const embedded = createClientIdentityProfile({
        tier: 'qqEmbeddedBrowser',
        platform: item.platform,
        arch: item.arch,
        qqVersion: item.qqVersion,
        qqBuild: item.qqBuild,
        qqAppId: item.qqAppId,
      });
      const desktop = createClientIdentityProfile({
        tier: 'desktopBrowser',
        platform: item.platform,
        arch: item.arch,
      });

      for (const profile of [embedded, desktop]) {
        expect(profile.userAgent).toContain(item.expectedOsToken);
        expect(profile.userAgent).not.toMatch(/Chrome\/130\b|Chrome\/157\b|MSIE 10\.0/);

        const navHeaders = profile.headers('navigate');
        expect(navHeaders['User-Agent']).toBe(profile.userAgent);
        expect(navHeaders).not.toHaveProperty('Sec-Ch-Ua');
        expect(navHeaders).not.toHaveProperty('Sec-Ch-Ua-Platform');

        const wsHeaders = profile.headers('websocket');
        expect(wsHeaders['User-Agent']).toBe(profile.userAgent);
        expect(wsHeaders).not.toHaveProperty('Sec-Ch-Ua');
        expect(wsHeaders).not.toHaveProperty('Sec-Ch-Ua-Platform');

        const corsHeaders = profile.headers('cors');
        expect(corsHeaders['User-Agent']).toBe(profile.userAgent);
        expect(corsHeaders['Sec-Ch-Ua-Platform']).toBe(item.expectedSecPlatform);
        expect(corsHeaders['Sec-Ch-Ua']).not.toContain('157');
      }
    }
  });

  it('单源 Android 画像杜绝历史写死机型与测试渠道串，默认 QUA 与常量一致', () => {
    expect(getDefaultAndroidIdentity().qqQua).toBe(DEFAULT_ANDROID_QQ_QUA);
    for (const seed of ['10001', '20002', '30003', '987654321']) {
      const profile = createAndroidIdentityProfile({ seed });
      expect(profile.model).not.toBe('2109119BC');
      expect(profile.dalvikUa).not.toMatch(/2109119BC|TKQ1\.221114\.001|Chrome\/150|HDBM_T/);
      expect(profile.webviewUa).not.toMatch(/2109119BC|TKQ1\.221114\.001|Chrome\/150|HDBM_T/);
    }
  });

  it('群聊与带 UID 私聊纯文本默认不附带 Android 默认装扮骨架', () => {
    const groupBuilt = buildSendRequest({
      groupId: 123456,
      elements: [{ kind: 'text', textContent: 'hello group' }],
      random: 1,
      clientSequence: 1,
    });
    expect(groupBuilt.elems).toHaveLength(1);
    expect(groupBuilt.elems[0]).toHaveProperty('text');
    expect(groupBuilt.elems.some((el) => 'generalFlags' in el || 'bubble' in el)).toBe(false);

    const c2cBuilt = buildSendRequest({
      userUin: 10002,
      userUid: 'u_peer_fixture',
      elements: [{ kind: 'text', textContent: 'hello peer' }],
      random: 2,
      clientSequence: 2,
      msgFlag: 1700000000,
    });
    expect(c2cBuilt.elems).toHaveLength(1);
    expect(c2cBuilt.elems[0]).toHaveProperty('text');
    expect(c2cBuilt.elems.some((el) => 'generalFlags' in el || 'bubble' in el)).toBe(false);
  });

  it('已治理的 WeQ 传输、邮箱、SSO、装扮与外围腾讯域源码不回退至残缺/矛盾 UA 或已退役接口', () => {
    const files = [
      'packages/network/src/http_transport.ts',
      'packages/service/src/account/mail/auth.ts',
      'packages/service/src/account/mail/client.ts',
      'packages/service/src/account/mail/files.ts',
      'packages/service/src/account/mail/http.ts',
      'packages/service/src/account/sso_session.ts',
      'packages/service/src/account/home_dress.ts',
      'packages/service/src/account/call_background.ts',
      'packages/service/src/common/qq_group_join.ts',
      'packages/service/src/account/flashtransfer/client.ts',
      'packages/service/src/account/sys_emoji_download.ts',
      'apps/desktop/src/main/media_protocol.ts',
      'apps/desktop/src/main/ipc/routers/gift_mall.ts',
      'vendor/weqbot/packages/protocol/src/web/group-album.ts',
    ];

    const stripComments = (text: string) =>
      text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/.*$/gm, '$1');

    for (const rel of files) {
      const code = stripComments(readFileSync(join(REPO_ROOT, rel), 'utf8'));
      expect(code, `${rel} 不得残留 Chrome/130`).not.toMatch(/Chrome\/130\b/);
      expect(code, `${rel} 不得残留 Chrome/120`).not.toMatch(/Chrome\/120\b/);
      expect(code, `${rel} 不得残留 Chrome/157`).not.toMatch(/Chrome\/157\b/);
      expect(code, `${rel} 不得残留 MSIE 10.0`).not.toMatch(/MSIE 10\.0/);
      expect(code, `${rel} 不得残留明文客户端标识 Mozilla/5.0 (WeQ)`).not.toContain(
        'Mozilla/5.0 (WeQ)',
      );
      expect(code, `${rel} 不得残留缺版本号的残缺 Chrome UA`).not.toContain('Chrome Safari/537.36');
      expect(code, `${rel} 不得残留裸 Mozilla/5.0 UA`).not.toMatch(/['"`]Mozilla\/5\.0['"`]/);
      expect(code, `${rel} 不得残留硬编码机型 2109119BC`).not.toMatch(/2109119BC/);
      expect(code, `${rel} 不得残留 HDBM_T 渠道串`).not.toMatch(/HDBM_T/);
      expect(code, `${rel} 不得调用已退役 /qs/list_notify`).not.toMatch(
        /['"`]\/qs\/list_notify['"`]/,
      );
    }

    const giftMall = readFileSync(
      join(REPO_ROOT, 'apps/desktop/src/main/ipc/routers/gift_mall.ts'),
      'utf8',
    );
    expect(giftMall).toContain('getDefaultAndroidIdentity().qqQua');
    expect(giftMall).not.toContain("'V1_AND_SQ_9.3.75_16580_YYB_D'");
  });
});
