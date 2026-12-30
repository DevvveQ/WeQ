import { describe, expect, it } from 'vitest';
import {
  buildQqClientMirrorUrls,
  bundledQqClientBuildCatalog,
  classifyQqMessageSource,
  createQqClientBuildResolver,
  fetchQqClientBuildCatalog,
  inferQqClientBuild,
  lookupQqClientBuild,
  mergeQqClientBuildCatalog,
  parseQqClientBuildCatalog,
  QQ_CLIENT_BUILDS_URL,
  resolveQqClientBuild,
} from '../src/qq_client_builds';

describe('QQ 发送端构建表', () => {
  it('精确识别桌面和 iOS 手机/平板，L1 不按相邻号段猜', () => {
    expect(lookupQqClientBuild('537391628')?.platform).toBe('windows');
    expect(lookupQqClientBuild('537382843')?.platform).toBe('macos');
    expect(lookupQqClientBuild(537403759)?.platform).toBe('linux');
    expect(lookupQqClientBuild(537401671n)).toMatchObject({
      platform: 'ios',
      forms: ['phone'],
      versions: ['9.3.86.617'],
    });
    expect(lookupQqClientBuild(537401682)).toMatchObject({ platform: 'ios', forms: ['pad'] });
    expect(lookupQqClientBuild(537408668)).toMatchObject({
      platform: 'ios',
      forms: ['phone'],
      versions: ['9.3.95.616'],
      sources: ['weq'],
    });
    expect(lookupQqClientBuild(537408679)).toMatchObject({
      platform: 'ios',
      forms: ['pad'],
      versions: ['9.3.95.616'],
      sources: ['weq'],
    });
    expect(lookupQqClientBuild(537403760)).toMatchObject({
      platform: 'linux',
      architectures: ['arm64'],
      versions: ['3.2.35-54395'],
    });
    expect(lookupQqClientBuild(537403761)).toMatchObject({
      platform: 'linux',
      architectures: ['loongarch64'],
      versions: ['3.2.35-54395'],
    });
    expect(lookupQqClientBuild(537403723)).toMatchObject({
      platform: 'windows',
      architectures: ['x64'],
      versions: ['9.9.37-54395'],
    });
    expect(lookupQqClientBuild(537412119)).toMatchObject({
      platform: 'ios',
      forms: ['phone'],
      versions: ['9.5.0.610'],
      sources: expect.arrayContaining(['weq']),
    });
    expect(lookupQqClientBuild(537298312)).toMatchObject({
      platform: 'ios',
      product: 'tim',
      forms: ['phone'],
      versions: ['4.1.0.81'],
      sources: ['weq'],
    });
    expect(lookupQqClientBuild(537298354)).toMatchObject({
      platform: 'android',
      product: 'tim',
      forms: ['phone'],
      channels: ['小米'],
      versions: ['4.1.0'],
      sources: ['weq'],
    });
    expect(lookupQqClientBuild(537260041)).toMatchObject({
      platform: 'android',
      forms: ['phone'],
      versions: ['9.1.25.21820'],
      sources: ['qqnt-patcher', 'weq'],
    });
    expect(lookupQqClientBuild(537260069)).toBeNull();
    for (const id of [537383527, 537385876, 537356503]) {
      expect(lookupQqClientBuild(id)).toBeNull();
    }
    expect(lookupQqClientBuild(537401672)).toBeNull();
    expect(lookupQqClientBuild('constructor')).toBeNull();
  });

  it.each([
    [537405211, 'phone', '9.2.90.7735'],
    [537405222, 'pad', '9.2.90'],
  ] as const)('按核实的版本精度识别鸿蒙 %i', (id, form, version) => {
    expect(resolveQqClientBuild(id)).toEqual({
      matchKind: 'verified',
      build: { platform: 'harmonyos', forms: [form], versions: [version], sources: ['weq'] },
    });
    expect(inferQqClientBuild(id)).toBeNull();
  });

  it('537410833 已作为 macOS App Store 核验锚点入表，537404831 改由桌面 +26 槽推断', () => {
    expect(lookupQqClientBuild(537410833)).toEqual({
      platform: 'macos',
      versions: ['7.0.6-55723'],
      architectures: ['universal'],
      channels: ['AppStore'],
      sources: ['weq'],
    });
    expect(lookupQqClientBuild(537404831)).toBeNull();
    expect(resolveQqClientBuild('537404831')).toEqual({
      matchKind: 'inferred',
      build: {
        platform: 'macos',
        versions: ['7.0.5-55173'],
        buildNumber: '55173',
        architectures: ['universal'],
        channels: ['AppStore'],
        inference: {
          rule: 'desktop-build-40-slot',
          anchorId: '537404830',
          anchorVersion: '7.0.5-55173',
          offset: 1,
          batchSlot: 26,
          label: '按同批次桌面模板推断',
        },
      },
    });
    expect(resolveQqClientBuild('537404806')).toEqual({
      matchKind: 'verified',
      build: {
        platform: 'windows',
        versions: ['9.9.38-55173'],
        architectures: ['x64'],
        channels: ['official'],
        releaseDates: ['2026-12-02'],
        sources: ['weq'],
      },
    });
    expect(resolveQqClientBuild('537404923')).toEqual({
      matchKind: 'verified',
      build: {
        platform: 'windows',
        versions: ['9.9.38-55398'],
        architectures: ['x64'],
        channels: ['official'],
        releaseDates: ['2026-12-07'],
        sources: ['weq'],
      },
    });
    // 剔除 537404806 时仍可由同批 macOS/Linux 锚点推出 Windows x64 与夹逼营销号 9.9.38
    const without537404806 = {
      ...bundledQqClientBuildCatalog,
      entries: Object.fromEntries(
        Object.entries(bundledQqClientBuildCatalog.entries).filter(([k]) => k !== '537404806'),
      ),
    };
    expect(resolveQqClientBuild('537404806', without537404806)).toEqual({
      matchKind: 'inferred',
      build: {
        platform: 'windows',
        versionRange: { min: '9.9.38', max: '9.9.38' },
        architectures: ['x64'],
        inference: {
          rule: 'desktop-build-40-slot',
          anchorId: '537404830',
          anchorVersion: '7.0.5-55173',
          offset: -24,
          batchSlot: 1,
          label: '按同批次桌面模板推断',
        },
      },
    });
    expect(resolveQqClientBuild('537404088')).toEqual({
      matchKind: 'inferred',
      build: {
        platform: 'linux',
        versionRange: { min: '3.2.35', max: '3.2.36' },
        architectures: ['x64'],
        inference: {
          rule: 'desktop-build-40-slot',
          anchorId: '537404051',
          anchorVersion: '9.9.38-54985',
          offset: 37,
          batchSlot: 37,
          label: '按同批次桌面模板推断',
        },
      },
    });
    // 表尾最新批次跨端推断仅有下界，不凭空编造上界或套用异端构建号（用截断表锁定表尾边界，避免后续目录刷新引入上界导致漂移）
    const tailCatalog = {
      ...bundledQqClientBuildCatalog,
      entries: Object.fromEntries(
        Object.entries(bundledQqClientBuildCatalog.entries).filter(([k]) => Number(k) <= 537414142),
      ),
    };
    expect(resolveQqClientBuild('537414142', tailCatalog)).toEqual({
      matchKind: 'inferred',
      build: {
        platform: 'linux',
        versionRange: { min: '3.2.36' },
        architectures: ['x64'],
        inference: {
          rule: 'desktop-build-40-slot',
          anchorId: '537414105',
          anchorVersion: '9.9.39-56063',
          offset: 37,
          batchSlot: 37,
          label: '按同批次桌面模板推断',
        },
      },
    });
    // 单端热修补录（仅含 9.9.38-55398、不含 55173）不得反手炸掉同批 macOS App Store 推断
    const withHotfixOnly = mergeQqClientBuildCatalog(without537404806, {
      schemaVersion: 1,
      updatedAt: null,
      sources: {},
      entries: {
        537404806: {
          platform: 'windows',
          versions: ['9.9.38-55398'],
          architectures: ['x64'],
          channels: ['official'],
          sources: ['official-desktop'],
        },
      },
    });
    expect(resolveQqClientBuild('537404831', withHotfixOnly)).toMatchObject({
      matchKind: 'inferred',
      build: {
        platform: 'macos',
        versions: ['7.0.5-55173'],
        channels: ['AppStore'],
        inference: { anchorId: '537404830', offset: 1, batchSlot: 26 },
      },
    });
    // 同批次同平台多个槽位构建号不一致（如 x86 为 55173、x64 含热修 55398）时，推 arm64 退回营销号范围而不盲信单个槽位构建号
    const mixedHotfixWin = mergeQqClientBuildCatalog(without537404806, {
      schemaVersion: 1,
      updatedAt: null,
      sources: {
        'qq-subid-supplement': 'https://github.com/GuZhi223/qq-subid-supplement',
      },
      entries: {
        537404805: {
          platform: 'windows',
          versions: ['9.9.38-55173'],
          architectures: ['x86'],
          channels: ['official'],
          sources: ['test'],
        },
        537404806: {
          platform: 'windows',
          versions: ['9.9.38-55173', '9.9.38-55398'],
          architectures: ['x64'],
          channels: ['official'],
          sources: ['official-desktop'],
        },
      },
    });
    expect(resolveQqClientBuild('537404818', mixedHotfixWin)).toMatchObject({
      matchKind: 'inferred',
      build: {
        platform: 'windows',
        versionRange: { min: '9.9.38', max: '9.9.38' },
        architectures: ['arm64'],
        inference: { anchorId: '537404805', offset: 13, batchSlot: 13 },
      },
    });
    expect(resolveQqClientBuild('537404818', mixedHotfixWin).build?.versions).toBeUndefined();
    expect(
      parseQqClientBuildCatalog({
        ...bundledQqClientBuildCatalog,
        sources: {
          ...bundledQqClientBuildCatalog.sources,
          'qq-subid-supplement': 'https://github.com/GuZhi223/qq-subid-supplement',
          'napcat-reference': 'https://github.com/example/archived',
        },
      }).sources,
    ).not.toHaveProperty('qq-subid-supplement');
    // 旧缓存残留 shirobot-presets 错标 537404088=3.2.36-55173 时，解析与合并都会自动清理，保留同批有效预设 537404830。
    const pollutedCache = parseQqClientBuildCatalog({
      ...bundledQqClientBuildCatalog,
      entries: {
        ...bundledQqClientBuildCatalog.entries,
        537404088: {
          platform: 'linux',
          versions: ['3.2.36-55173'],
          sources: ['shirobot-presets'],
        },
      },
    });
    expect(pollutedCache.entries['537404088']).toBeUndefined();
    expect(pollutedCache.entries['537404830']).toBeDefined();
    const mergedFromDirtyRemote = mergeQqClientBuildCatalog(bundledQqClientBuildCatalog, {
      schemaVersion: 1,
      updatedAt: null,
      sources: {},
      entries: {
        537404088: {
          platform: 'linux',
          versions: ['3.2.36-55173'],
          sources: ['shirobot-presets'],
        },
      },
    });
    expect(mergedFromDirtyRemote.entries['537404088']).toBeUndefined();
    expect(resolveQqClientBuild('537404831', mergedFromDirtyRemote).matchKind).toBe('inferred');
    const full = { platform: 'macos' as const, versions: ['7.0.0-50000'], sources: ['test'] };
    const catalog = { ...bundledQqClientBuildCatalog, entries: { '537404831': full } };
    expect(lookupQqClientBuild(537404831n, catalog)).toEqual(full);
  });

  it.each([
    [537405563, 'phone'],
    [537405574, 'pad'],
  ] as const)('鸿蒙候选 %i 仍只推断平台和形态', (id, form) => {
    expect(lookupQqClientBuild(id)).toBeNull();
    const result = resolveQqClientBuild(id);
    expect(result.matchKind).toBe('inferred');
    expect(result.build).toMatchObject({
      platform: 'harmonyos',
      forms: [form],
      confidence: 'medium',
      inference: { rule: 'harmony-cross-evidence' },
    });
    expect(result.build?.versions).toBeUndefined();
    expect(inferQqClientBuild(id)?.inference).not.toHaveProperty('anchorId');
  });

  it('不沿鸿蒙候选外推，后续精确记录优先', () => {
    for (const id of [537405200, 537405233, 537405552, 537405585, 537405695]) {
      expect(inferQqClientBuild(id)).toBeNull();
    }
    const verified = { platform: 'android' as const, versions: ['9.5.0'], sources: ['test'] };
    const catalog = mergeQqClientBuildCatalog(bundledQqClientBuildCatalog, {
      ...bundledQqClientBuildCatalog,
      entries: { '537405563': verified },
    });
    expect(inferQqClientBuild(537405563, catalog)).toBeNull();
    expect(resolveQqClientBuild(537405563, catalog)).toEqual({
      matchKind: 'verified',
      build: verified,
    });
  });

  it.each([
    [537214131, '9.0.1.2340'],
    [537243416, '9.0.3.2465'],
    [537258298, '9.0.5.2533'],
  ])('手表 QQ %i 精确命中手表版本，不套用手机或平板规则', (id, version) => {
    const { matchKind, build } = resolveQqClientBuild(id);
    expect(matchKind).toBe('verified');
    expect(build).toMatchObject({ platform: 'android', product: 'watch', versions: [version] });
    expect(build?.forms).toBeUndefined();
  });

  it('旧版 48 槽需要独立平台依据，不能从裸版本串恢复', () => {
    expect(lookupQqClientBuild(537164840)).toBeNull();
    expect(lookupQqClientBuild(537164888)).toBeNull();
    const catalog = parseQqClientBuildCatalog({
      schemaVersion: 1,
      updatedAt: null,
      sources: {},
      entries: {
        537164840: {
          platform: 'android',
          forms: ['phone'],
          versions: ['8.9.63.11390'],
          sources: ['official-android'],
        },
        537164888: {
          platform: 'android',
          forms: ['pad'],
          versions: ['8.9.63.11390'],
          sources: ['official-android'],
        },
        537383527: {
          platform: 'android',
          forms: ['phone'],
          versions: ['9.3.50.604'],
          sources: ['qqnt-patcher'],
        },
      },
    });
    expect(lookupQqClientBuild(537383527, catalog)).toBeNull();
    expect(inferQqClientBuild(537164841, catalog)).toMatchObject({
      platform: 'android',
      forms: ['phone'],
      inference: { rule: 'android-release-48-slot', offset: 1 },
    });
    expect(inferQqClientBuild(537164889, catalog)).toMatchObject({
      platform: 'android',
      forms: ['pad'],
      inference: { rule: 'android-release-48-slot', offset: 49 },
    });
    expect(lookupQqClientBuild(537319829)).toMatchObject({
      platform: 'macos',
      versions: ['6.9.82-40824'],
    });
    expect(lookupQqClientBuild(537264175)).toMatchObject({
      platform: 'android',
      product: 'tim',
      versions: ['4.0.98.4012'],
    });
    expect(lookupQqClientBuild(537261188)).toMatchObject({
      platform: 'android',
      product: 'tim',
      forms: ['pad'],
    });
    expect(lookupQqClientBuild(537115945)).toBeNull();
    expect(lookupQqClientBuild(537246140)?.platform).toBe('linux');
    expect(lookupQqClientBuild(537266450)).toMatchObject({
      architectures: ['arm64', 'x64'],
      versions: ['9.9.17-31219', '9.9.17-31245'],
      releaseDates: ['2025-01-06', '2025-01-07'],
    });
  });

  it('运行期仅拉取 WeQ 汇总构建表，不直连第三方上游', async () => {
    const requested: string[] = [];
    const remote = {
      schemaVersion: 1,
      updatedAt: '2026-12-22T09:00:00Z',
      sources: {
        weq: 'https://github.com/DevvveQ/WeQ/blob/dev/scripts/refresh-qq-client-builds.mjs',
      },
      entries: {
        '537900123': {
          platform: 'android',
          versions: ['8.9.63.11390'],
          forms: ['phone'],
          sources: ['official-android'],
        },
        '537900124': {
          platform: 'android',
          versions: ['9.3.50.604'],
          sources: ['qqnt-patcher'],
        },
      },
    };
    const fetched = await fetchQqClientBuildCatalog(
      async (url) => {
        requested.push(String(url));
        if (url === QQ_CLIENT_BUILDS_URL) return new Response(JSON.stringify(remote));
        return new Response('', { status: 404 });
      },
      undefined,
      { mirrors: [''] },
    );
    expect(requested).toEqual([QQ_CLIENT_BUILDS_URL]);
    expect(lookupQqClientBuild(537900124, fetched)).toBeNull();
    expect(lookupQqClientBuild(537900123, fetched)).toMatchObject({
      platform: 'android',
      versions: ['8.9.63.11390'],
    });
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
    expect(lookupQqClientBuild(537413091)).toMatchObject({
      platform: 'android',
      versions: ['9.5.0.44475'],
      forms: ['phone'],
      channels: ['荣耀'],
    });
    expect(lookupQqClientBuild(537413130)).toMatchObject({
      platform: 'android',
      versions: ['9.5.0.44475'],
      forms: ['pad'],
      channels: ['荣耀'],
    });
    expect(lookupQqClientBuild(537393101)).toMatchObject({
      platform: 'android',
      versions: ['9.3.65.41500'],
      forms: ['phone'],
    });
    expect(lookupQqClientBuild(537393140)).toMatchObject({
      platform: 'android',
      versions: ['9.3.65.41500'],
      forms: ['pad'],
    });
    expect(lookupQqClientBuild(537395439)).toMatchObject({
      platform: 'android',
      versions: ['9.3.70.41925'],
      forms: ['phone'],
    });
    expect(lookupQqClientBuild(537395478)).toMatchObject({
      platform: 'android',
      versions: ['9.3.70.41925'],
      forms: ['pad'],
    });
  });

  it('L2 同批次模板推断显式标注来源且不污染 L1', () => {
    // 5 个实采簇 A 漏网 ID 均落入 Android 正式版 39 槽模板
    expect(lookupQqClientBuild(537333098)).toBeNull();
    expect(inferQqClientBuild(537333098)).toMatchObject({
      platform: 'android',
      versions: ['9.2.55.33000'],
      forms: ['phone'],
      channels: ['小米'],
      inference: { rule: 'android-release-39-slot', offset: 5, channelSlot: 5 },
    });
    expect(inferQqClientBuild(537360569)).toMatchObject({
      platform: 'android',
      versions: ['9.3.1.36845'],
      forms: ['phone'],
      channels: ['vivo'],
    });
    expect(inferQqClientBuild(537393106)).toMatchObject({
      platform: 'android',
      versions: ['9.3.65.41500'],
      forms: ['phone'],
      channels: ['OPPO'],
    });
    expect(resolveQqClientBuild(537402558)).toMatchObject({
      matchKind: 'inferred',
      build: {
        platform: 'android',
        versions: ['9.3.85.43200'],
        forms: ['phone'],
        inference: { rule: 'android-release-39-slot', offset: 7, channelSlot: 7 },
      },
    });
    expect(inferQqClientBuild(537402558)?.channels).toBeUndefined();
    expect(inferQqClientBuild(537409643)).toMatchObject({
      platform: 'android',
      versions: ['9.3.95.44050'],
      forms: ['phone'],
      inference: { rule: 'android-release-39-slot', offset: 7, channelSlot: 7 },
    });
    // 同版本家族仅有非 official 渠道（如 vivo 3 段版本号）时，不能充当槽 0 锚点干扰正式版推断
    // 构建表已收录 537413092（L1 小米），此处剔除以固定验证同家族缺失槽的 L2 推断
    const without537413092 = {
      ...bundledQqClientBuildCatalog,
      entries: Object.fromEntries(
        Object.entries(bundledQqClientBuildCatalog.entries).filter(([k]) => k !== '537413092'),
      ),
    };
    expect(inferQqClientBuild(537413092, without537413092)).toMatchObject({
      platform: 'android',
      versions: ['9.5.0.44475'],
      forms: ['phone'],
      channels: ['小米'],
      inference: {
        rule: 'android-release-39-slot',
        anchorId: '537413087',
        offset: 5,
        channelSlot: 5,
      },
    });
    const nonOfficialOnly = {
      schemaVersion: 1 as const,
      updatedAt: null,
      sources: {},
      entries: {
        '537510002': {
          platform: 'android' as const,
          versions: ['9.7.0'],
          forms: ['phone'],
          channels: ['vivo'],
          sources: ['android-store-vivo'],
        },
        '537510041': {
          platform: 'android' as const,
          versions: ['9.7.0'],
          forms: ['pad'],
          channels: ['vivo'],
          sources: ['android-store-vivo'],
        },
      },
    };
    expect(inferQqClientBuild(537510005, nonOfficialOnly)).toBeNull();
    expect(resolveQqClientBuild(537408668)).toMatchObject({
      matchKind: 'verified',
      build: { platform: 'ios', versions: ['9.3.95.616'], forms: ['phone'] },
    });
    expect(resolveQqClientBuild(537412119)).toMatchObject({
      matchKind: 'verified',
      build: { platform: 'ios', versions: ['9.5.0.610'], forms: ['phone'] },
    });

    // iOS 11 槽区间推断：-968/-957 为高置信，其余 11 倍数落在 [base-1100, base-550] 为中高置信候选
    expect(inferQqClientBuild(537406179)).toMatchObject({
      platform: 'ios',
      forms: ['phone'],
      confidence: 'high',
      inference: {
        rule: 'ios-near-android-11-slot',
        anchorVersion: '9.3.90.43625',
        offset: -968,
      },
    });
    expect(inferQqClientBuild(537406179)?.versions).toBeUndefined();
    expect(lookupQqClientBuild(537340717)).toBeNull();
    expect(inferQqClientBuild(537340717)).toMatchObject({
      platform: 'ios',
      forms: ['phone'],
      inference: { offset: -968 },
    });
    expect(inferQqClientBuild(537340728)).toMatchObject({
      platform: 'ios',
      forms: ['pad'],
      confidence: 'high',
      inference: { rule: 'ios-near-android-11-slot', offset: -957 },
    });
    expect(inferQqClientBuild(537305654)).toMatchObject({
      platform: 'ios',
      confidence: 'medium',
      inference: { rule: 'ios-near-android-11-slot', offset: -880 },
    });
    expect(inferQqClientBuild(537305654)?.forms).toBeUndefined();

    // Android 灰度 462 步长推断（构造仅含正式版的最小目录）
    const releaseOnly = {
      schemaVersion: 1 as const,
      updatedAt: null,
      sources: {},
      entries: {
        '537500462': {
          platform: 'android' as const,
          versions: ['9.6.0.45000'],
          forms: ['phone'],
          channels: ['official'],
          sources: ['test'],
        },
        '537500501': {
          platform: 'android' as const,
          versions: ['9.6.0.45000'],
          forms: ['pad'],
          channels: ['official'],
          sources: ['test'],
        },
      },
    };
    expect(inferQqClientBuild(537500000, releaseOnly)).toMatchObject({
      platform: 'android',
      versionRange: { min: '9.6.0', max: '9.6.0' },
      forms: ['phone'],
      beta: true,
      inference: { rule: 'android-beta-462-step', offset: -462 },
    });
    expect(inferQqClientBuild(537500011, releaseOnly)).toMatchObject({
      platform: 'android',
      versionRange: { min: '9.6.0', max: '9.6.0' },
      forms: ['pad'],
      beta: true,
      inference: { rule: 'android-beta-462-step', offset: -451 },
    });

    // 桌面同批次 40 槽模板推断（反推缺失的 macOS 槽，跨平台不套用异端构建号）
    const desktopPartial = {
      schemaVersion: 1 as const,
      updatedAt: null,
      sources: {},
      entries: {
        '537600000': {
          platform: 'windows' as const,
          versions: ['9.9.40-60000'],
          architectures: ['x86'],
          sources: ['test'],
        },
        '537600001': {
          platform: 'windows' as const,
          versions: ['9.9.40-60000'],
          architectures: ['x64'],
          sources: ['test'],
        },
      },
    };
    expect(inferQqClientBuild(537600025, desktopPartial)).toMatchObject({
      platform: 'macos',
      architectures: ['universal'],
      inference: {
        rule: 'desktop-build-40-slot',
        anchorId: '537600000',
        offset: 25,
        batchSlot: 25,
      },
    });
    expect(inferQqClientBuild(537600025, desktopPartial)?.versions).toBeUndefined();
    expect(inferQqClientBuild(537600025, desktopPartial)?.buildNumber).toBeUndefined();
    expect(inferQqClientBuild(537600026, desktopPartial)).toMatchObject({
      platform: 'macos',
      architectures: ['universal'],
      channels: ['AppStore'],
      inference: {
        rule: 'desktop-build-40-slot',
        anchorId: '537600000',
        offset: 26,
        batchSlot: 26,
      },
    });
    expect(inferQqClientBuild(537600026, desktopPartial)?.buildNumber).toBeUndefined();
    // 仅有 AppStore macOS 与 Windows 锚点时，仍能按 +26 正确反推基址并补全 +25 / +37
    const appStoreAnchored = {
      schemaVersion: 1 as const,
      updatedAt: null,
      sources: {},
      entries: {
        '537600001': {
          platform: 'windows' as const,
          versions: ['9.9.40-60000'],
          architectures: ['x64'],
          sources: ['test'],
        },
        '537600026': {
          platform: 'macos' as const,
          versions: ['7.0.7-60000'],
          architectures: ['universal'],
          channels: ['AppStore'],
          sources: ['test'],
        },
      },
    };
    expect(inferQqClientBuild(537600025, appStoreAnchored)).toMatchObject({
      platform: 'macos',
      versions: ['7.0.7-60000'],
      buildNumber: '60000',
      architectures: ['universal'],
      inference: {
        rule: 'desktop-build-40-slot',
        anchorId: '537600026',
        offset: -1,
        batchSlot: 25,
      },
    });
    expect(inferQqClientBuild(537600037, appStoreAnchored)).toMatchObject({
      platform: 'linux',
      architectures: ['x64'],
      inference: {
        rule: 'desktop-build-40-slot',
        anchorId: '537600001',
        offset: 36,
        batchSlot: 37,
      },
    });
    expect(inferQqClientBuild(537600037, appStoreAnchored)?.buildNumber).toBeUndefined();
    expect(inferQqClientBuild(537408291)).toMatchObject({
      platform: 'macos',
      versions: ['7.0.6-55539'],
      buildNumber: '55539',
      architectures: ['universal'],
      channels: ['AppStore'],
      inference: { rule: 'desktop-build-40-slot', anchorId: '537408290', offset: 1, batchSlot: 26 },
    });
    // 兼容旧版 Linux 简写 loongarch 与停发的 +40 mips/mips64el（build >= 45000）
    for (const [id, anchorId, version, buildNumber] of [
      [537382844, '537382843', '7.0.1-52892', '52892'],
      [537391653, '537391652', '7.0.2-53644', '53644'],
      [537358764, '537358763', '6.9.97-50828', '50828'],
      [537346897, '537346896', '6.9.93-47354', '47354'],
      [537345880, '537345879', '6.9.90-46494', '46494'],
    ] as const) {
      expect(inferQqClientBuild(id)).toMatchObject({
        platform: 'macos',
        versions: [version],
        buildNumber,
        architectures: ['universal'],
        channels: ['AppStore'],
        inference: { rule: 'desktop-build-40-slot', anchorId, offset: 1, batchSlot: 26 },
      });
    }
    // 52194/52230 同批次跨端拆号在槽位兼容护栏下可恢复 macOS App Store 推断；build < 45000 仍保守放弃
    expect(inferQqClientBuild(537379436)).toMatchObject({
      platform: 'macos',
      versions: ['7.0.0-52194'],
      buildNumber: '52194',
      architectures: ['universal'],
      channels: ['AppStore'],
      inference: { rule: 'desktop-build-40-slot', anchorId: '537379435', offset: 1, batchSlot: 26 },
    });
    expect(inferQqClientBuild(537313931)).toBeNull();
    // 同时包含 official 与 AppStore 的 macOS 记录（55723）不互相冲突，仍可推断 Linux 等同批缺失槽
    const withMissingLinux = {
      ...bundledQqClientBuildCatalog,
      entries: Object.fromEntries(
        Object.entries(bundledQqClientBuildCatalog.entries).filter(([k]) => k !== '537410845'),
      ),
    };
    expect(inferQqClientBuild(537410845, withMissingLinux)).toMatchObject({
      platform: 'linux',
      versions: ['3.2.36-55723'],
      buildNumber: '55723',
      architectures: ['arm64'],
      inference: { rule: 'desktop-build-40-slot', anchorId: '537410844', offset: 1, batchSlot: 38 },
    });
    // 若 AppStore 锚点被错标为 official，则不继续外推
    const badChannelCatalog = {
      schemaVersion: 1 as const,
      updatedAt: null,
      sources: {},
      entries: {
        '537600001': {
          platform: 'windows' as const,
          versions: ['9.9.40-60000'],
          architectures: ['x64'],
          sources: ['test'],
        },
        '537600025': {
          platform: 'macos' as const,
          versions: ['7.0.7-60000'],
          architectures: ['universal'],
          channels: ['AppStore'],
          sources: ['test'],
        },
      },
    };
    expect(inferQqClientBuild(537600037, badChannelCatalog)).toBeNull();
  });

  it('来源 app ID 和客户端 SubID 分开，机器人与公众号不会被误认系统', () => {
    expect(classifyQqMessageSource(1001, undefined)).toEqual({ kind: 'human', client: null });
    expect(classifyQqMessageSource(1, 1)).toMatchObject({ kind: 'human', client: null });
    expect(classifyQqMessageSource(1001, 537401671).kind).toBe('human');
    expect(classifyQqMessageSource(3091, 537401671)).toEqual({ kind: 'bot', client: null });
    expect(classifyQqMessageSource(1016, 537401671)).toEqual({
      kind: 'official-account',
      client: null,
    });
    expect(classifyQqMessageSource(9999, undefined).kind).toBe('unknown');
    expect(
      classifyQqMessageSource(1001, 537402558, bundledQqClientBuildCatalog, {
        allowInference: true,
      }),
    ).toMatchObject({
      kind: 'human',
      client: null,
      matchKind: 'inferred',
      inferred: { platform: 'android', versions: ['9.3.85.43200'] },
    });
    // 未收录 fromAppId（如实见 3214）或缺失 fromAppId 时，仍应识别 L1 / L2 已知构建号
    expect(
      classifyQqMessageSource(undefined, 537402558, bundledQqClientBuildCatalog, {
        allowInference: true,
      }),
    ).toMatchObject({
      kind: 'human',
      matchKind: 'inferred',
      inferred: { platform: 'android', versions: ['9.3.85.43200'] },
    });
    expect(
      classifyQqMessageSource(3214, 537402558, bundledQqClientBuildCatalog, {
        allowInference: true,
      }),
    ).toMatchObject({
      kind: 'human',
      matchKind: 'inferred',
      inferred: { platform: 'android', versions: ['9.3.85.43200'] },
    });
  });

  it('合并远端目录时禁止非 weq 来源向已核验条目混入冲突架构或形态', () => {
    const merged = mergeQqClientBuildCatalog(bundledQqClientBuildCatalog, {
      schemaVersion: 1,
      updatedAt: '2026-12-22T10:00:00Z',
      sources: {},
      entries: {
        '537403760': {
          platform: 'linux',
          versions: ['3.2.35-54395'],
          architectures: ['arm64', 'loongarch'],
          sources: ['qqnt-patcher'],
        },
        '537408679': {
          platform: 'ios',
          versions: ['9.3.95.616'],
          forms: ['pad', 'phone'],
          sources: ['qqdecoder'],
        },
      },
    });
    expect(lookupQqClientBuild(537403760, merged)?.architectures).toEqual(['arm64']);
    expect(lookupQqClientBuild(537408679, merged)?.forms).toEqual(['pad']);
  });

  it('带 weq 标签的旧缓存和镜像不能把已纠正的架构与形态带回新表', async () => {
    const old = {
      schemaVersion: 1 as const,
      updatedAt: '2026-12-27T11:13:57Z',
      sources: {},
      entries: {
        '537403760': {
          platform: 'linux' as const,
          versions: ['3.2.35-54395'],
          architectures: ['arm64', 'loongarch'],
          sources: ['qqdecoder', 'qqnt-patcher', 'weq'],
        },
        '537408679': {
          platform: 'ios' as const,
          versions: ['9.3.95.616'],
          forms: ['pad', 'phone'],
          sources: ['weq'],
        },
      },
    };
    const clean = { ...bundledQqClientBuildCatalog, updatedAt: '2026-12-27T14:00:00Z' };
    // 旧客户端拉到次日的新表后仍保留混合值，缓存日期已超过新版内置表。
    const legacy = { ...old, updatedAt: '2026-12-28T11:13:00Z' };
    let saved = JSON.stringify({ schemaVersion: 1, checkedAt: 0, catalog: legacy });
    let time = 1;
    const resolver = createQqClientBuildResolver({
      initial: clean,
      now: () => time,
      ttlMs: 10,
      storage: {
        read: () => saved,
        write: (value) => {
          saved = value;
        },
      },
      fetchOptions: { mirrors: [''] },
      fetcher: async () => new Response(JSON.stringify(old)),
    });
    await resolver.refresh();
    expect(resolver.catalog().entries['537403760']?.architectures).toEqual(['arm64']);
    expect(resolver.catalog().entries['537408679']?.forms).toEqual(['pad']);
    time = 10;
    await resolver.refresh();
    const persisted = JSON.parse(saved);
    expect(persisted.schemaVersion).toBe(2);
    expect(persisted.catalog.entries['537403760'].architectures).toEqual(['arm64']);
    expect(persisted.catalog.updatedAt).toBe(clean.updatedAt);
    for (const id of [537403748, 537403762]) {
      expect(resolver.resolve(id)).toEqual(resolveQqClientBuild(id, clean));
    }
    expect(mergeQqClientBuildCatalog(old, clean).entries['537403760']?.architectures).toEqual([
      'arm64',
    ]);
  });

  it('已核验的新表可以修订架构，保留其他来源的多架构记录', () => {
    const local = {
      schemaVersion: 1 as const,
      updatedAt: '2026-12-27T14:00:00Z',
      sources: {},
      entries: {
        '537999900': {
          platform: 'linux' as const,
          versions: ['3.2.35-50000'],
          architectures: ['x64'],
          sources: ['weq'],
        },
        '537999901': {
          platform: 'windows' as const,
          versions: ['9.9.17-31245'],
          architectures: ['x64'],
          sources: ['qqdecoder'],
        },
      },
    };
    const merged = mergeQqClientBuildCatalog(local, {
      ...local,
      updatedAt: '2026-12-28T14:00:00Z',
      entries: {
        '537999900': { ...local.entries['537999900'], architectures: ['arm64'] },
        '537999901': { ...local.entries['537999901'], architectures: ['arm64'] },
      },
    });
    expect(merged.entries['537999900']?.architectures).toEqual(['arm64']);
    expect(merged.entries['537999901']?.architectures).toEqual(['arm64', 'x64']);
  });

  it('镜像回退：直连失败或返回 HTTP 200 HTML 时切换至可用镜像', async () => {
    const valid = JSON.stringify({
      schemaVersion: 1,
      updatedAt: '2026-12-21T01:00:00Z',
      sources: {},
      entries: {
        '537999999': { platform: 'ios', versions: ['9.5.0.123'], sources: ['mirror'] },
      },
    });
    const urls = buildQqClientMirrorUrls(QQ_CLIENT_BUILDS_URL, ['', 'https://bad/', 'https://ok/']);
    expect(urls).toEqual([
      QQ_CLIENT_BUILDS_URL,
      `https://bad/${QQ_CLIENT_BUILDS_URL}`,
      `https://ok/${QQ_CLIENT_BUILDS_URL}`,
    ]);
    const fetched = await fetchQqClientBuildCatalog(
      async (url) => {
        if (url === QQ_CLIENT_BUILDS_URL) return new Response('', { status: 502 });
        if (url === `https://bad/${QQ_CLIENT_BUILDS_URL}`)
          return new Response('<!doctype html><html>error</html>', { status: 200 });
        if (url === `https://ok/${QQ_CLIENT_BUILDS_URL}`) return new Response(valid);
        return new Response('', { status: 503 });
      },
      undefined,
      { mirrors: ['', 'https://bad/', 'https://ok/'] },
    );
    expect(lookupQqClientBuild(537999999, fetched)?.platform).toBe('ios');
  });

  it('按需刷新只请求一次，失败保留本地，持久化缓存跨重启复用且忽略损坏缓存', async () => {
    let calls = 0,
      time = 0;
    const resolver = createQqClientBuildResolver({
      now: () => time,
      ttlMs: 1000,
      fetchOptions: { mirrors: [''] },
      fetcher: async () => {
        calls++;
        throw new Error('offline');
      },
    });
    expect(resolver.lookup(537401671)?.platform).toBe('ios');
    expect(resolver.lookup(537401671)?.platform).toBe('ios');
    await resolver.refresh();
    expect(calls).toBe(1);
    time = 999;
    await resolver.refresh();
    expect(calls).toBe(1);
    time = 1000;
    await resolver.refresh();
    expect(calls).toBe(2);
    expect(resolver.lookup(537401671)?.platform).toBe('ios');

    // 持久化缓存写入与重启后恢复
    let saved: string | null = null;
    const storage = {
      read: () => saved,
      write: (v: string) => {
        saved = v;
      },
    };
    const remote = JSON.stringify({
      schemaVersion: 1,
      updatedAt: '2026-12-21T02:00:00Z',
      sources: {},
      entries: {
        '537999888': { platform: 'harmonyos', versions: ['9.3.0'], sources: ['test'] },
      },
    });
    let netCalls = 0;
    const first = createQqClientBuildResolver({
      now: () => 5000,
      ttlMs: 1000,
      storage,
      fetchOptions: { mirrors: [''] },
      fetcher: async (url) => {
        netCalls++;
        if (url === QQ_CLIENT_BUILDS_URL) return new Response(remote);
        return new Response('', { status: 503 });
      },
    });
    await first.refresh();
    expect(netCalls).toBe(1);
    expect(saved).not.toBeNull();
    expect(lookupQqClientBuild(537999888, first.catalog())?.platform).toBe('harmonyos');

    let secondNetCalls = 0;
    const restarted = createQqClientBuildResolver({
      now: () => 5500,
      ttlMs: 1000,
      storage,
      fetchOptions: { mirrors: [''] },
      fetcher: async () => {
        secondNetCalls++;
        throw new Error('should not fetch within ttl');
      },
    });
    await restarted.refresh();
    expect(secondNetCalls).toBe(0);
    expect(lookupQqClientBuild(537999888, restarted.catalog())?.platform).toBe('harmonyos');

    // 损坏缓存静默回退内置目录
    const broken = createQqClientBuildResolver({
      storage: { read: () => '{bad json', write: () => {} },
      fetchOptions: { mirrors: [''] },
      fetcher: async () => {
        throw new Error('offline');
      },
    });
    await broken.refresh();
    expect(lookupQqClientBuild(537401671, broken.catalog())?.platform).toBe('ios');

    // 未来时间戳缓存不会永久锁死刷新
    let futureNetCalls = 0;
    const futureCache = createQqClientBuildResolver({
      now: () => 1000,
      ttlMs: 1000,
      storage: {
        read: () =>
          JSON.stringify({
            schemaVersion: 1,
            checkedAt: 999_999,
            catalog: { schemaVersion: 1, updatedAt: null, sources: {}, entries: {} },
          }),
        write: () => {},
      },
      fetchOptions: { mirrors: [''] },
      fetcher: async () => {
        futureNetCalls++;
        throw new Error('offline');
      },
    });
    await futureCache.refresh();
    expect(futureNetCalls).toBe(1);

    // 旧版缓存中残留的已下线私有 napcat-reference 链接在读取时剥离，但条目来源标签保留
    const legacyUrlCache = createQqClientBuildResolver({
      now: () => 5500,
      ttlMs: 1000,
      storage: {
        read: () =>
          JSON.stringify({
            schemaVersion: 1,
            checkedAt: 5400,
            catalog: {
              schemaVersion: 1,
              updatedAt: '2026-12-21T00:00:00Z',
              sources: {
                'napcat-reference': 'https://example.invalid/retired/appid.json',
              },
              entries: {
                '537246140': {
                  platform: 'linux',
                  versions: ['3.2.12-28060'],
                  sources: ['napcat-reference'],
                },
              },
            },
          }),
        write: () => {},
      },
      fetchOptions: { mirrors: [''] },
      fetcher: async () => {
        throw new Error('should not fetch within ttl');
      },
    });
    await legacyUrlCache.refresh();
    expect(legacyUrlCache.catalog().sources['napcat-reference']).toBeUndefined();
    expect(lookupQqClientBuild(537246140, legacyUrlCache.catalog())?.sources).toEqual([
      'napcat-reference',
    ]);
  });

  it('远端增量合并保留本地基线，拒绝坏数据、跨平台与跨产品线冲突', async () => {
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
    expect(
      mergeQqClientBuildCatalog(
        { ...catalog, sources: { weq: 'https://new.test/' } },
        { ...catalog, sources: { weq: 'https://old.test/' } },
      ).sources.weq,
    ).toBe('https://new.test/');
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
    expect(() =>
      mergeQqClientBuildCatalog(
        {
          schemaVersion: 1,
          updatedAt: null,
          sources: {},
          entries: {
            '537282136': {
              platform: 'android',
              product: 'tim',
              versions: ['4.0.99'],
              sources: ['test'],
            },
          },
        },
        {
          schemaVersion: 1,
          updatedAt: null,
          sources: {},
          entries: {
            '537282136': {
              platform: 'android',
              versions: ['9.3.0'],
              sources: ['test'],
            },
          },
        },
      ),
    ).toThrow(/不同产品线/);
    const result = await fetchQqClientBuildCatalog(
      async () => new Response(JSON.stringify(catalog)),
      undefined,
      { mirrors: [''] },
    );
    expect(lookupQqClientBuild(537999999, result)?.platform).toBe('ios');
    await expect(
      fetchQqClientBuildCatalog(async () => new Response('', { status: 503 }), undefined, {
        mirrors: [''],
      }),
    ).rejects.toThrow('503');
  });
});
