import { describe, expect, it } from 'vitest';
import {
  bundledQqClientBuildCatalog,
  classifyQqMessageSource,
  createQqClientBuildResolver,
  fetchQqClientBuildCatalog,
  lookupQqClientBuild,
  mergeQqClientBuildCatalog,
  parseQqClientBuildCatalog,
  parseQqDecoderBuilds,
  QQ_CLIENT_BUILDS_UPSTREAM_URL,
} from '../src/qq_client_builds';

describe('QQ 发送端构建表', () => {
  it('精确识别桌面和 iOS 手机/平板，不按相邻号段猜', () => {
    expect(lookupQqClientBuild('537391628')?.platform).toBe('windows');
    expect(lookupQqClientBuild('537382843')?.platform).toBe('macos');
    expect(lookupQqClientBuild(537403759)?.platform).toBe('linux');
    expect(lookupQqClientBuild(537401671n)).toMatchObject({
      platform: 'ios',
      forms: ['phone'],
      versions: ['9.3.86.617'],
    });
    expect(lookupQqClientBuild(537401682)).toMatchObject({ platform: 'ios', forms: ['pad'] });
    expect(lookupQqClientBuild(537405222)).toBeNull();
    expect(lookupQqClientBuild(537408668)).toBeNull();
    expect(lookupQqClientBuild(537401672)).toBeNull();
    expect(lookupQqClientBuild('constructor')).toBeNull();
  });
  it('同 ID 多构建保留，Android 官方渠道与应用商店不互相猜', () => {
    expect(lookupQqClientBuild(537337416)?.versions).toEqual(['9.9.26-44498', '9.9.26-44563']);
    expect(lookupQqClientBuild(537407149)).toMatchObject({
      platform: 'android',
      channels: ['vivo'],
    });
    expect(lookupQqClientBuild(537413087)).toMatchObject({
      platform: 'android',
      channels: ['official'],
      forms: ['phone'],
    });
    expect(lookupQqClientBuild(537413126)).toMatchObject({
      platform: 'android',
      channels: ['official'],
      forms: ['pad'],
    });
  });
  it('来源 app ID 和客户端 SubID 分开，机器人与公众号不会被误认系统', () => {
    expect(classifyQqMessageSource(1001, undefined)).toEqual({ kind: 'human', client: null });
    expect(classifyQqMessageSource(1001, 537401671).kind).toBe('human');
    expect(classifyQqMessageSource(3091, 537401671)).toEqual({ kind: 'bot', client: null });
    expect(classifyQqMessageSource(1016, 537401671)).toEqual({
      kind: 'official-account',
      client: null,
    });
    expect(classifyQqMessageSource(9999, undefined).kind).toBe('unknown');
  });
  it('公开上游独立更新，WeQ 数据不可用时仍能取新 ID', async () => {
    const raw = {
      '537999999': [
        {
          platform: 'iOS',
          version: '9.5.0.123',
          arch: 'Pad',
          channel: 'AppStore',
          source_url: 'https://example.com/?token=not-stored',
        },
      ],
    };
    const catalog = parseQqDecoderBuilds(raw);
    expect(catalog.entries['537999999']).toMatchObject({
      platform: 'ios',
      versions: ['9.5.0.123'],
      forms: ['pad'],
      channels: ['AppStore'],
    });
    expect(JSON.stringify(catalog)).not.toContain('token=');
    const result = await fetchQqClientBuildCatalog(async (url) =>
      url === QQ_CLIENT_BUILDS_UPSTREAM_URL
        ? new Response(JSON.stringify(raw))
        : new Response('', { status: 503 }),
    );
    expect(result.entries['537999999']?.platform).toBe('ios');
  });
  it('按需刷新只请求一次，失败保留本地且不阻塞查表', async () => {
    let calls = 0,
      time = 0;
    const resolver = createQqClientBuildResolver({
      now: () => time,
      ttlMs: 1000,
      fetcher: async () => {
        calls++;
        throw new Error('offline');
      },
    });
    expect(resolver.lookup(537401671)?.platform).toBe('ios');
    expect(resolver.lookup(537401671)?.platform).toBe('ios');
    await resolver.refresh();
    expect(calls).toBe(2);
    time = 999;
    await resolver.refresh();
    expect(calls).toBe(2);
    time = 1000;
    await resolver.refresh();
    expect(calls).toBe(4);
    expect(resolver.lookup(537401671)?.platform).toBe('ios');
  });
  it('远端增量合并保留本地基线，拒绝坏数据与跨平台冲突', async () => {
    const catalog = {
      schemaVersion: 1 as const,
      updatedAt: '2026-12-21T01:00:00Z',
      sources: {},
      entries: {
        '537999999': { platform: 'ios' as const, versions: ['9.5.0.123'], sources: ['test'] },
      },
    };
    const merged = mergeQqClientBuildCatalog(bundledQqClientBuildCatalog, catalog);
    expect(lookupQqClientBuild(537999999, merged)?.platform).toBe('ios');
    expect(lookupQqClientBuild(537401671, merged)?.platform).toBe('ios');
    expect(() =>
      parseQqClientBuildCatalog({
        ...catalog,
        entries: {
          '537999999': { platform: 'made-up', versions: ['9.5.0.123'], sources: ['test'] },
        },
      }),
    ).toThrow(/条目无效/);
    expect(() =>
      mergeQqClientBuildCatalog(bundledQqClientBuildCatalog, {
        ...catalog,
        entries: {
          '537401671': { platform: 'android', versions: ['9.5.0.123'], sources: ['test'] },
        },
      }),
    ).toThrow(/不同平台/);
    const result = await fetchQqClientBuildCatalog(
      async () => new Response(JSON.stringify(catalog)),
    );
    expect(lookupQqClientBuild(537999999, result)?.platform).toBe('ios');
    await expect(
      fetchQqClientBuildCatalog(async () => new Response('', { status: 503 })),
    ).rejects.toThrow('503');
  });
});
