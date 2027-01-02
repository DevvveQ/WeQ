// @vitest-environment node
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { bundledQqClientBuildCatalog } from '@weq/codec/qq-client-builds';
import {
  ClientBuildOverrideStore,
  mergeDeviceSourceWire,
  MessageDeviceSourceStore,
  PendingWeqSendTracker,
  summarizeLiveDevicesForReport,
  toDeviceSourceWire,
} from '../src/main/message_device_sources';
import { withMessageDeviceSources } from '../src/main/ipc/message_device_sources';
import {
  deviceBuildEvidence,
  inferOfflineClientCluster,
  resolveDeviceSourcePresentation,
} from '../src/shared/message_device_source';

const tempDirs: string[] = [];
function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'weq-device-src-'));
  tempDirs.push(dir);
  return dir;
}

function encodeVarint(value: number): number[] {
  const bytes: number[] = [];
  let v = BigInt(value);
  while (v >= 0x80n) {
    bytes.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  bytes.push(Number(v));
  return bytes;
}

function encodeLenField(tag: number, payload: number[]): number[] {
  return [...encodeVarint(tag * 8 + 2), ...encodeVarint(payload.length), ...payload];
}

function wrap40801(...entries: number[][]): Uint8Array {
  return Uint8Array.from(entries.flatMap((entry) => encodeLenField(40801, entry)));
}

function varintField(tag: number, value: number): number[] {
  return [...encodeVarint(tag * 8), ...encodeVarint(value)];
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('MessageDeviceSourceStore 与共享 ClientBuildOverrideStore', () => {
  it('按需建库：未写入时不创建 SQLite 文件', async () => {
    const dir = makeTempDir();
    const sourcePath = join(dir, 'message-device-sources.sqlite');
    const overridePath = join(dir, 'client-build-overrides.sqlite');
    const store = new MessageDeviceSourceStore(sourcePath);
    const overrides = new ClientBuildOverrideStore(overridePath);

    expect(existsSync(sourcePath)).toBe(false);
    expect(existsSync(overridePath)).toBe(false);
    expect((await store.lookupBatch('group', '10001', ['1', '2'])).size).toBe(0);
    expect(await store.getForMessage('group', '10001', '1')).toBeNull();
    expect(await store.summarizeByWindow(0, 0)).toEqual([]);
    expect(await store.summarizeByWindowAsync(0, 0)).toEqual([]);
    expect(overrides.listOverrides()).toEqual({});
    expect(existsSync(sourcePath)).toBe(false);
    expect(existsSync(overridePath)).toBe(false);
  });

  it('实时来源按时间窗汇总并供年度报告消费，手动标注跨账号共享且可覆盖已核验记录', async () => {
    const dir = makeTempDir();
    const sourceStore = new MessageDeviceSourceStore(join(dir, 'account-a.sqlite'));
    const overrideStore = new ClientBuildOverrideStore(join(dir, 'shared-overrides.sqlite'));
    try {
      const written = await sourceStore.recordBatch([
        {
          kind: 'group',
          conv: '10001',
          msgSeq: '42',
          msgRandom: '999',
          fromAppId: 1001,
          fromInstId: 537391628,
          capturedAt: 1766330000_000,
        },
        {
          kind: 'group',
          conv: '10001',
          msgSeq: '43',
          fromAppId: 3091,
          capturedAt: 1766330001_000,
        },
        {
          kind: 'group',
          conv: '10001',
          msgSeq: '44',
          fromAppId: 1016,
          capturedAt: 1766330002_000,
        },
        {
          kind: 'group',
          conv: '10001',
          msgSeq: '45',
          fromAppId: 1001,
          fromInstId: 537405222,
          capturedAt: 1766330003_000,
        },
        {
          kind: 'group',
          conv: '10001',
          msgSeq: '0',
          fromAppId: 1001,
          fromInstId: 537391628,
          capturedAt: 1766330004_000,
        },
      ]);
      expect(written).toBe(4);

      expect(
        (await sourceStore.lookupBatch('group', '10001', ['42', '43', '44'])).get('42'),
      ).toEqual({
        fromAppId: 1001,
        fromInstId: 537391628,
      });

      const saved = overrideStore.setOverride({
        subAppId: '537405222',
        platform: 'ios',
        label: 'iPad QQ 实测',
      });
      expect(saved.subAppId).toBe('537405222');

      // 另一个账号打开同一个共享标注库，立即看到同一份修正
      const otherAccountReader = new ClientBuildOverrideStore(join(dir, 'shared-overrides.sqlite'));
      try {
        expect(otherAccountReader.listOverrides()['537405222']?.label).toBe('iPad QQ 实测');
      } finally {
        otherAccountReader.dispose();
      }

      const report = await summarizeLiveDevicesForReport(
        sourceStore,
        bundledQqClientBuildCatalog,
        overrideStore.listOverrides(),
        1766329000,
        1766331000,
      );
      expect(report).toMatchObject({
        total: 2,
        botCount: 1,
        officialCount: 1,
      });
      expect(report?.topBuilds).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            subAppId: '537391628',
            origin: 'verified',
            count: 1,
          }),
          expect.objectContaining({
            subAppId: '537405222',
            label: 'iPad QQ 实测',
            origin: 'override',
            count: 1,
          }),
        ]),
      );

      // 支持覆盖已核验条目并恢复自动识别
      // 已知 Android 平板 / iPad / TIM 平板保留平台并附形态角标，不再混为单一 pad
      expect(
        resolveDeviceSourcePresentation({ fromAppId: 1001, fromInstId: 537397083 }),
      ).toMatchObject({
        iconKind: 'ios',
        iconForm: 'pad',
        platformLabel: 'iPad QQ',
        matchKind: 'verified',
      });
      expect(
        resolveDeviceSourcePresentation({ fromAppId: 1001, fromInstId: 537407186 }),
      ).toMatchObject({
        iconKind: 'android',
        iconForm: 'pad',
        platformLabel: 'Android 平板 QQ',
        matchKind: 'verified',
      });
      expect(
        resolveDeviceSourcePresentation({ fromAppId: 1001, fromInstId: 537249147 }),
      ).toMatchObject({
        iconKind: 'tim',
        iconForm: 'pad',
        platformLabel: 'Android 平板 TIM',
        matchKind: 'verified',
      });

      // 手动标注支持保存 form 并区分平板与手机
      overrideStore.setOverride({
        subAppId: '537391628',
        platform: 'windows',
        label: 'Win 纠偏测试',
      });
      expect(overrideStore.listOverrides()['537391628']?.label).toBe('Win 纠偏测试');
      expect(overrideStore.deleteOverride('537391628')).toBe(true);
      expect(overrideStore.listOverrides()['537391628']).toBeUndefined();
      overrideStore.setOverride({
        subAppId: '537900999',
        platform: 'ios',
        form: 'pad',
        label: '',
      });
      expect(overrideStore.listOverrides()['537900999']?.form).toBe('pad');
      expect(
        resolveDeviceSourcePresentation(
          { fromAppId: 1001, fromInstId: 537900999 },
          bundledQqClientBuildCatalog,
          overrideStore.listOverrides(),
        ),
      ).toMatchObject({
        iconKind: 'ios',
        iconForm: 'pad',
        platformLabel: 'iPad QQ',
        menuLabel: 'iPad QQ',
        matchKind: 'override',
      });
      overrideStore.setOverride({
        subAppId: '537900998',
        platform: 'harmonyos',
        form: 'pad',
        label: '',
      });
      expect(
        resolveDeviceSourcePresentation(
          { fromAppId: 1001, fromInstId: 537900998 },
          bundledQqClientBuildCatalog,
          overrideStore.listOverrides(),
        ),
      ).toMatchObject({
        iconKind: 'harmonyos',
        iconForm: 'pad',
        platformLabel: 'HarmonyOS 平板 QQ',
        menuLabel: 'HarmonyOS 平板 QQ',
        matchKind: 'override',
      });
      // 桌面与手表不支持手机/平板形态，写入和解析时归一化丢弃，避免拆分出视觉重复的统计桶
      overrideStore.setOverride({
        subAppId: '537900997',
        platform: 'macos',
        form: 'pad',
        label: '',
      });
      expect(overrideStore.listOverrides()['537900997']?.form).toBeUndefined();
      expect(
        resolveDeviceSourcePresentation(
          { fromAppId: 1001, fromInstId: 537900997 },
          bundledQqClientBuildCatalog,
          overrideStore.listOverrides(),
        )?.iconForm,
      ).toBeUndefined();
    } finally {
      await sourceStore.dispose();
      overrideStore.dispose();
    }
  });
});

describe('resolveDeviceSourcePresentation', () => {
  it('覆盖已核验、推断、独立图标、机器人留空、未知占位、离线端簇回落与简洁菜单格式', () => {
    expect(
      resolveDeviceSourcePresentation({ fromAppId: 1001, fromInstId: 537260041 }),
    ).toMatchObject({
      iconKind: 'android',
      menuLabel: 'Android QQ 9.1.25.21820',
      originLabel: '已核验记录',
      matchKind: 'verified',
      fromInstId: '537260041',
    });
    const verified = resolveDeviceSourcePresentation({ fromAppId: 1001, fromInstId: 537391628 });
    expect(verified).toMatchObject({
      iconKind: 'windows',
      originLabel: '已核验记录',
      matchKind: 'verified',
    });
    expect(JSON.stringify(verified)).not.toMatch(/L1|L2|confidence/i);

    const inferredIosPhone = resolveDeviceSourcePresentation({
      fromAppId: 1001,
      fromInstId: 537406179,
    });
    expect(inferredIosPhone).toMatchObject({
      iconKind: 'ios',
      menuLabel: 'iOS QQ',
      originLabel: '按同批次规则推断',
      matchKind: 'inferred',
      versionLabel: null,
    });

    // 未确定形态与版本的 iOS 同批次候选仅写 `iOS`
    const inferredIosGeneric = resolveDeviceSourcePresentation({
      fromAppId: 1001,
      fromInstId: 537305654,
    });
    expect(inferredIosGeneric).toMatchObject({
      iconKind: 'ios',
      menuLabel: 'iOS',
      originLabel: '按同批次规则推断',
      matchKind: 'inferred',
      versionLabel: null,
    });

    // 跨平台桌面模板无同平台邻近版本时仅显示平台名，不把异端构建号当成本端构建号
    const inferredDesktopCatalog = {
      schemaVersion: 1 as const,
      updatedAt: null,
      sources: {},
      entries: {
        '537900025': {
          platform: 'macos' as const,
          versions: ['7.9.9-60000'],
          architectures: ['universal'],
          sources: ['test'],
        },
        '537900037': {
          platform: 'linux' as const,
          versions: ['3.9.9-60000'],
          architectures: ['x64'],
          sources: ['test'],
        },
      },
    };
    const inferredWin = resolveDeviceSourcePresentation(
      { fromAppId: 1001, fromInstId: 537900001 },
      inferredDesktopCatalog,
    );
    expect(inferredWin).toMatchObject({
      iconKind: 'windows',
      menuLabel: 'Windows',
      versionLabel: null,
      originLabel: '按同批次规则推断',
      matchKind: 'inferred',
    });

    // 悬停提示与菜单显示分发渠道/厂商（L1 与 L2 均不标注「推断」，未知槽位不拼空后缀）
    expect(
      resolveDeviceSourcePresentation({ fromAppId: 1001, fromInstId: 537413091 }),
    ).toMatchObject({
      iconLabel: 'Android QQ 9.5.0.44475（荣耀）',
      menuLabel: 'Android QQ 9.5.0.44475（荣耀）',
      matchKind: 'verified',
    });
    expect(
      resolveDeviceSourcePresentation({ fromAppId: 1001, fromInstId: 537397777 }),
    ).toMatchObject({
      iconLabel: 'Android QQ 9.3.75.42350（三星 / 应用宝 / 应用汇）',
      menuLabel: 'Android QQ 9.3.75.42350（三星 / 应用宝 / 应用汇）',
      matchKind: 'verified',
    });
    expect(
      resolveDeviceSourcePresentation({ fromAppId: 1001, fromInstId: 537403722 }),
    ).toMatchObject({
      iconLabel: 'Windows QQ 9.9.37-54395（官方）',
      menuLabel: 'Windows QQ 9.9.37-54395（官方）',
      matchKind: 'verified',
    });
    expect(
      resolveDeviceSourcePresentation({ fromAppId: 1001, fromInstId: 537401671 }),
    ).toMatchObject({
      iconLabel: 'iOS QQ 9.3.86.617（App Store）',
      menuLabel: 'iOS QQ 9.3.86.617（App Store）',
      matchKind: 'verified',
    });
    expect(
      resolveDeviceSourcePresentation({ fromAppId: 1001, fromInstId: 537399652 }),
    ).toMatchObject({
      iconLabel: 'Android QQ 9.3.80.42670（GrayOne / 官方）',
      menuLabel: 'Android QQ 9.3.80.42670（GrayOne / 官方）',
      matchKind: 'verified',
    });

    const inferredAndroidCatalog = {
      schemaVersion: 1 as const,
      updatedAt: null,
      sources: {},
      entries: {
        '537900000': {
          platform: 'android' as const,
          versions: ['9.3.85.43200'],
          forms: ['phone'],
          channels: ['official'],
          sources: ['test'],
        },
        '537900039': {
          platform: 'android' as const,
          versions: ['9.3.85.43200'],
          forms: ['pad'],
          channels: ['official'],
          sources: ['test'],
        },
      },
    };
    const inferredChannel = resolveDeviceSourcePresentation(
      { fromAppId: 1001, fromInstId: 537900005 },
      inferredAndroidCatalog,
    );
    expect(inferredChannel).toMatchObject({
      iconKind: 'android',
      iconLabel: 'Android QQ 9.3.85.43200（小米）',
      menuLabel: 'Android QQ 9.3.85.43200（小米）',
      originLabel: '按同批次规则推断',
      matchKind: 'inferred',
    });
    expect(inferredChannel?.iconLabel).not.toContain('推断');

    const inferredUnknownSlot = resolveDeviceSourcePresentation({
      fromAppId: 1001,
      fromInstId: 537402558,
    });
    expect(inferredUnknownSlot).toMatchObject({
      iconLabel: 'Android QQ 9.3.85.43200',
      menuLabel: 'Android QQ 9.3.85.43200',
      matchKind: 'inferred',
    });

    // 手动标注覆盖后悬停/菜单沿用自定义名称，不混入自动渠道
    expect(
      resolveDeviceSourcePresentation({ fromAppId: 1001, fromInstId: 537413091 }, undefined, {
        '537413091': {
          subAppId: '537413091',
          platform: 'android',
          label: '我的备用机',
          updatedAt: 1,
        },
      }),
    ).toMatchObject({
      iconLabel: '我的备用机',
      menuLabel: '我的备用机',
      matchKind: 'override',
    });

    // tim / watch / harmonyos / official 独立图标
    const timId = Object.entries(bundledQqClientBuildCatalog.entries).find(
      ([, entry]) => entry.product === 'tim',
    )?.[0];
    expect(timId).toBeTruthy();
    expect(
      resolveDeviceSourcePresentation({ fromAppId: 1001, fromInstId: Number(timId) })?.iconKind,
    ).toBe('tim');
    expect(
      resolveDeviceSourcePresentation({ fromAppId: 1001, fromInstId: 537282233 })?.iconKind,
    ).toBe('watch');
    expect(
      resolveDeviceSourcePresentation({ fromAppId: 1001, fromInstId: 537390531 })?.iconKind,
    ).toBe('harmonyos');
    expect(resolveDeviceSourcePresentation({ fromAppId: 1016 })).toMatchObject({
      iconKind: 'official',
      menuLabel: '公众号',
    });
    expect(resolveDeviceSourcePresentation({ fromAppId: 1, fromInstId: 1 })).toMatchObject({
      iconKind: 'windows',
      menuLabel: 'Windows 经典端',
      platformLabel: '经典 Windows 桌面端（PCQQ / TIM）',
      matchKind: 'app-id',
      fromInstId: '1',
      fromAppId: 1,
    });
    expect(resolveDeviceSourcePresentation({ fromAppId: 1, liveCluster: 'desktop' })).toMatchObject(
      {
        iconKind: 'windows',
        menuLabel: 'Windows 经典端',
        matchKind: 'app-id',
        fromInstId: null,
        fromAppId: 1,
      },
    );
    expect(
      resolveDeviceSourcePresentation({ fromAppId: 1, fromInstId: 1 }, undefined, {
        '1': {
          subAppId: '1',
          platform: 'windows',
          product: 'tim',
          label: 'TIM PC 3.5',
          updatedAt: 1,
        },
      }),
    ).toMatchObject({
      iconKind: 'tim',
      menuLabel: 'TIM PC 3.5',
      matchKind: 'override',
    });

    // 来源标识只是候选。本地消息有明确机器人标记时，可据此展示。
    expect(resolveDeviceSourcePresentation({ fromAppId: 3091 })).toMatchObject({
      iconKind: null,
      menuLabel: '机器人候选',
      platformLabel: '机器人候选',
      matchKind: 'app-id',
    });
    expect(
      resolveDeviceSourcePresentation(
        { fromAppId: 3091, fromInstId: 77 },
        undefined,
        undefined,
        'bot',
      ),
    ).toMatchObject({
      iconKind: null,
      menuLabel: '机器人',
      matchKind: 'offline-40801',
      fromInstId: '77',
      fromAppId: 3091,
    });
    expect(resolveDeviceSourcePresentation(null, undefined, undefined, 'bot')).toMatchObject({
      iconKind: null,
      menuLabel: '机器人',
      matchKind: 'offline-40801',
    });

    const harmony = resolveDeviceSourcePresentation({ fromAppId: 1001, fromInstId: 537405222 });
    expect(harmony).toMatchObject({
      iconKind: 'harmonyos',
      iconForm: 'pad',
      menuLabel: 'HarmonyOS 平板 QQ 9.2.90',
      versionLabel: '9.2.90',
      matchKind: 'verified',
    });
    expect(deviceBuildEvidence(harmony?.autoBuild)).toMatchObject({
      versions: ['9.2.90'],
      inference: null,
    });
    expect(
      resolveDeviceSourcePresentation({ fromAppId: 1001, fromInstId: 537410833 }),
    ).toMatchObject({
      iconKind: 'macos',
      menuLabel: 'macOS QQ 7.0.6-55723（App Store）',
      versionLabel: '7.0.6-55723',
      matchKind: 'verified',
    });
    expect(
      resolveDeviceSourcePresentation({ fromAppId: 1001, fromInstId: 537404831 }),
    ).toMatchObject({
      iconKind: 'macos',
      menuLabel: 'macOS QQ 7.0.5-55173（App Store）',
      versionLabel: '7.0.5-55173',
      matchKind: 'inferred',
    });
    expect(
      resolveDeviceSourcePresentation({ fromAppId: 1001, fromInstId: 537404806 }),
    ).toMatchObject({
      iconKind: 'windows',
      menuLabel: 'Windows QQ 9.9.38-55173（官方）',
      versionLabel: '9.9.38-55173',
      matchKind: 'verified',
    });
    expect(
      resolveDeviceSourcePresentation({ fromAppId: 1001, fromInstId: 537404923 }),
    ).toMatchObject({
      iconKind: 'windows',
      menuLabel: 'Windows QQ 9.9.38-55398（官方）',
      versionLabel: '9.9.38-55398',
      matchKind: 'verified',
    });
    // 跨平台桌面模板在同平台前后 L1 夹死为同一营销号时展示三段营销号
    const without537404806 = {
      ...bundledQqClientBuildCatalog,
      entries: Object.fromEntries(
        Object.entries(bundledQqClientBuildCatalog.entries).filter(([k]) => k !== '537404806'),
      ),
    };
    expect(
      resolveDeviceSourcePresentation({ fromAppId: 1001, fromInstId: 537404806 }, without537404806),
    ).toMatchObject({
      iconKind: 'windows',
      menuLabel: 'Windows QQ 9.9.38',
      versionLabel: '9.9.38',
      matchKind: 'inferred',
    });
    expect(
      resolveDeviceSourcePresentation({ fromAppId: 1001, fromInstId: 537404088 }),
    ).toMatchObject({
      iconKind: 'linux',
      menuLabel: 'Linux QQ 3.2.35–3.2.36',
      versionLabel: '3.2.35–3.2.36',
      matchKind: 'inferred',
    });
    const tailCatalog = {
      ...bundledQqClientBuildCatalog,
      entries: Object.fromEntries(
        Object.entries(bundledQqClientBuildCatalog.entries).filter(([k]) => Number(k) <= 537414142),
      ),
    };
    expect(
      resolveDeviceSourcePresentation({ fromAppId: 1001, fromInstId: 537414142 }, tailCatalog),
    ).toMatchObject({
      iconKind: 'linux',
      menuLabel: 'Linux',
      versionLabel: null,
      matchKind: 'inferred',
    });
    // L1 一 ID 多构建复用时主标签列出全部候选或数量，不再静默只显示最后一个版本
    expect(
      resolveDeviceSourcePresentation({ fromAppId: 1001, fromInstId: 537337416 }),
    ).toMatchObject({
      iconKind: 'windows',
      menuLabel: 'Windows QQ 9.9.26-44498 / 44563',
      versionLabel: '9.9.26-44498 / 9.9.26-44563',
      matchKind: 'verified',
    });
    expect(
      resolveDeviceSourcePresentation({ fromAppId: 1001, fromInstId: 537249321 }),
    ).toMatchObject({
      iconKind: 'windows',
      menuLabel: 'Windows QQ 9.9.15-28327 等 3 版',
      versionLabel: '9.9.15-28327 / 9.9.15-28418 / 9.9.15-28498',
      matchKind: 'verified',
    });
    expect(
      resolveDeviceSourcePresentation({ fromAppId: 1001, fromInstId: 537390542 }),
    ).toMatchObject({
      iconKind: 'harmonyos',
      iconForm: 'pad',
      matchKind: 'verified',
      versionLabel: '9.2.71',
    });

    // 未知构建号在主聊天流用中性问号占位图标
    const unknown = resolveDeviceSourcePresentation({ fromAppId: 1001, fromInstId: 537405695 });
    expect(unknown).toMatchObject({
      iconKind: 'unknown',
      menuLabel: '未知端 537405695',
      matchKind: 'unknown',
    });

    // 无实时构建号（含私聊 166 仅有 from_appid=1001）时优先回落实时特征，再回落 40801 参考端簇
    expect(
      resolveDeviceSourcePresentation(
        { fromAppId: 1001, liveCluster: 'desktop', elemTags: [1, 9, 37], clientSeq: 33018 },
        undefined,
        undefined,
        'ios-ipad',
      ),
    ).toMatchObject({
      iconKind: 'desktop',
      menuLabel: '桌面端',
      originLabel: '根据实时消息特征推断',
      matchKind: 'live-flags',
      offlineCluster: null,
    });
    // 已知 WeQ 本端发出时，抑制易与 WeqBot 骨架重合的 Android 特征推断：
    // - 无真实构建号且记录了宿主系统时，显示对应宿主平台（不伪造 fromInstId）；
    // - 无真实构建号且缺宿主系统（历史记录）时，回落为本机 QQ；
    // - 仅有 isSelf（未确认是否来自 WeQ，如年度报告）时仅抑制簇 A、返回 null；
    // - 保留真实构建号与非簇 A 端。
    expect(
      resolveDeviceSourcePresentation(
        { fromAppId: 1001, liveCluster: 'android-main', hostPlatform: 'macos' },
        undefined,
        undefined,
        'android-main',
        { isSentFromWeq: true },
      ),
    ).toMatchObject({
      iconKind: 'macos',
      iconLabel: 'macOS',
      menuLabel: 'macOS',
      platformLabel: 'macOS QQ',
      originLabel: '本机 WeQ 发送记录（宿主系统）',
      matchKind: 'host-platform',
      fromInstId: null,
    });
    expect(
      resolveDeviceSourcePresentation(
        { fromAppId: 1001, liveCluster: 'android-main' },
        undefined,
        undefined,
        'android-main',
        { isSelf: true },
      ),
    ).toBeNull();
    expect(
      resolveDeviceSourcePresentation({ sentFromWeq: true }, undefined, undefined, 'android-main'),
    ).toMatchObject({
      iconKind: 'desktop',
      iconLabel: '本机 QQ',
      menuLabel: '本机 QQ',
      matchKind: 'local-client',
    });
    expect(
      resolveDeviceSourcePresentation(
        { sentFromWeq: true, hostPlatform: 'windows' },
        undefined,
        undefined,
        'android-main',
      ),
    ).toMatchObject({
      iconKind: 'windows',
      menuLabel: 'Windows',
      platformLabel: 'Windows QQ',
      matchKind: 'host-platform',
    });
    expect(
      resolveDeviceSourcePresentation(
        { fromAppId: 1001, liveCluster: 'desktop', hostPlatform: 'macos' },
        undefined,
        undefined,
        'ios-ipad',
        { isSentFromWeq: true },
      ),
    ).toMatchObject({
      iconKind: 'macos',
      platformLabel: 'macOS QQ',
      matchKind: 'host-platform',
      fromAppId: 1001,
    });
    expect(
      resolveDeviceSourcePresentation(
        { fromAppId: 1001, liveCluster: 'desktop' },
        undefined,
        undefined,
        'ios-ipad',
        { isSentFromWeq: true },
      ),
    ).toMatchObject({
      iconKind: 'desktop',
      menuLabel: '本机 QQ',
      matchKind: 'local-client',
      fromAppId: 1001,
    });
    expect(
      resolveDeviceSourcePresentation(
        { fromAppId: 1001, fromInstId: 537391628, liveCluster: 'android-main' },
        undefined,
        undefined,
        'android-main',
        { isSentFromWeq: true },
      ),
    ).toMatchObject({ iconKind: 'windows', matchKind: 'verified' });
    // 本机 QQ NT 直发（40013=1）且无 40801 / 实时记录时，如实标为本机 QQ 客户端
    expect(
      resolveDeviceSourcePresentation(null, undefined, undefined, null, { sendType: '1' }),
    ).toMatchObject({
      iconKind: 'desktop',
      iconLabel: '本机 QQ',
      menuLabel: '本机 QQ',
      platformLabel: '本机 QQ 客户端',
      originLabel: '根据本地发送来源记录',
      matchKind: 'local-client',
    });
    // 静态备份或手机备份中的裸 40013=1 不得误判为当前桌面端「本机 QQ」
    expect(
      resolveDeviceSourcePresentation(null, undefined, undefined, null, {
        sendType: '1',
        allowLocalSendType: false,
      }),
    ).toBeNull();
    expect(
      resolveDeviceSourcePresentation({ fromAppId: 1001 }, undefined, undefined, null, {
        sendType: '1',
        allowLocalSendType: false,
      }),
    ).toBeNull();
    // 备份里带有真实离线特征或构建号时不受 allowLocalSendType 影响
    expect(
      resolveDeviceSourcePresentation(null, undefined, undefined, 'ios-ipad', {
        sendType: '1',
        allowLocalSendType: false,
      }),
    ).toMatchObject({
      iconKind: 'ios',
      matchKind: 'offline-40801',
    });
    // 已有离线端簇或实时构建号时，不覆盖已有结果
    expect(
      resolveDeviceSourcePresentation(null, undefined, undefined, 'desktop', { sendType: '1' }),
    ).toMatchObject({
      iconKind: 'desktop',
      matchKind: 'offline-40801',
    });
    // 未收录 fromAppId（如 3214）配已知构建号时仍按构建表识别
    expect(
      resolveDeviceSourcePresentation({ fromAppId: 3214, fromInstId: 537402558 }),
    ).toMatchObject({
      iconKind: 'android',
      matchKind: 'inferred',
    });
    expect(
      resolveDeviceSourcePresentation({ fromAppId: 1001 }, undefined, undefined, 'ios-ipad'),
    ).toMatchObject({
      iconKind: 'ios',
      menuLabel: 'iOS / iPad',
      originLabel: '根据本地消息特征推断',
      matchKind: 'offline-40801',
      offlineCluster: 'ios-ipad',
    });
    expect(resolveDeviceSourcePresentation(null, undefined, undefined, 'desktop')).toMatchObject({
      iconKind: 'desktop',
      menuLabel: '桌面端',
      originLabel: '根据本地消息特征推断',
      matchKind: 'offline-40801',
    });
  });

  it('未收录构建号仍优先用实时或本地端簇，并保留构建号供详情标注', () => {
    const source = { fromAppId: 1001, fromInstId: 537900123 };
    expect(resolveDeviceSourcePresentation(source)).toMatchObject({
      iconKind: 'unknown',
      matchKind: 'unknown',
      fromInstId: '537900123',
    });
    expect(
      resolveDeviceSourcePresentation(
        { ...source, liveCluster: 'android-main', elemTags: [37, 9, 1, 16] },
        undefined,
        undefined,
        'desktop',
      ),
    ).toMatchObject({
      iconKind: 'android',
      menuLabel: 'Android（537900123）',
      originLabel: '根据实时消息特征推断',
      matchKind: 'live-flags',
      fromInstId: '537900123',
      fromAppId: 1001,
      offlineCluster: null,
    });
    expect(resolveDeviceSourcePresentation(source, undefined, undefined, 'ios-ipad')).toMatchObject(
      {
        iconKind: 'ios',
        menuLabel: 'iOS / iPad（537900123）',
        originLabel: '根据本地消息特征推断',
        matchKind: 'offline-40801',
        fromInstId: '537900123',
        fromAppId: 1001,
        offlineCluster: 'ios-ipad',
      },
    );
    expect(
      resolveDeviceSourcePresentation(
        { ...source, liveCluster: 'android-main' },
        undefined,
        undefined,
        'android-main',
        { isSelf: true },
      ),
    ).toMatchObject({ iconKind: 'unknown', matchKind: 'unknown', fromInstId: '537900123' });
  });

  it('旧版 message-device-sources.sqlite 自动补列并兼容 liveCluster / elemTags / clientSeq 读写与汇总', async () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'legacy-device-sources.sqlite');
    const req = createRequire(import.meta.url);
    const { DatabaseSync } = req('node:sqlite') as typeof import('node:sqlite');
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`CREATE TABLE message_device_sources (
      kind TEXT NOT NULL,
      conv TEXT NOT NULL,
      msg_seq TEXT NOT NULL,
      msg_random TEXT NOT NULL DEFAULT '',
      from_app_id INTEGER,
      from_inst_id INTEGER,
      captured_at INTEGER NOT NULL,
      PRIMARY KEY (kind, conv, msg_seq)
    );
    INSERT INTO message_device_sources VALUES ('c2c', 'u_peer', '10', '', 1001, NULL, 1766330000000);`);
    legacy.close();

    const store = new MessageDeviceSourceStore(dbPath);
    try {
      expect(await store.getForMessage('c2c', 'u_peer', '10')).toEqual({
        fromAppId: 1001,
        capturedAt: 1766330000_000,
      });
      await store.recordBatch([
        {
          kind: 'c2c',
          conv: 'u_peer',
          msgSeq: '11',
          fromAppId: 1001,
          liveCluster: 'desktop',
          elemTags: [1, 9, 37],
          clientSeq: 33018,
          capturedAt: 1766330001_000,
        },
        {
          kind: 'c2c',
          conv: 'u_peer',
          msgSeq: '12',
          fromAppId: 1001,
          liveCluster: 'android-main',
          elemTags: [37, 9, 1],
          isSelf: true,
          capturedAt: 1766330002_000,
        },
        {
          kind: 'c2c',
          conv: 'u_peer',
          msgSeq: '13',
          msgRandom: '9988',
          sentFromWeq: true,
          hostPlatform: 'macos',
          capturedAt: 1766330003_000,
        },
        {
          kind: 'group',
          conv: '100',
          msgSeq: '14',
          fromAppId: 1001,
          fromInstId: 537410832,
          isSelf: true,
          sentFromWeq: true,
          hostPlatform: 'macos',
          capturedAt: 1766330004_000,
        },
      ]);
      expect(await store.getForMessage('c2c', 'u_peer', '13')).toEqual({
        sentFromWeq: true,
        hostPlatform: 'macos',
        capturedAt: 1766330003_000,
      });
      // 回推构建号与本地发送宿主标记双向合并时互不覆盖
      await store.recordBatch([
        {
          kind: 'group',
          conv: '100',
          msgSeq: '15',
          fromAppId: 1001,
          fromInstId: 537410832,
          capturedAt: 1766330004_500,
        },
        {
          kind: 'group',
          conv: '100',
          msgSeq: '15',
          sentFromWeq: true,
          hostPlatform: 'macos',
          capturedAt: 1766330004_600,
        },
      ]);
      expect(await store.getForMessage('group', '100', '15')).toEqual({
        fromAppId: 1001,
        fromInstId: 537410832,
        sentFromWeq: true,
        hostPlatform: 'macos',
        capturedAt: 1766330004_500,
      });
      // 延时重复写入不应把 captured_at 往前挪到新时间窗
      await store.recordBatch([
        {
          kind: 'c2c',
          conv: 'u_peer',
          msgSeq: '11',
          fromAppId: 1001,
          liveCluster: 'desktop',
          capturedAt: 1766339999_000,
        },
      ]);
      expect(await store.getForMessage('c2c', 'u_peer', '11')).toEqual({
        fromAppId: 1001,
        liveCluster: 'desktop',
        elemTags: [1, 9, 37],
        clientSeq: 33018,
        capturedAt: 1766330001_000,
      });
      const summary = await summarizeLiveDevicesForReport(
        store,
        bundledQqClientBuildCatalog,
        {},
        1766329000,
        1766331000,
      );
      expect(summary?.total).toBe(4);
      expect(summary?.platforms).toEqual([
        { kind: 'macos', label: 'macOS QQ', count: 3, share: 0.75 },
        { kind: 'desktop', label: '桌面端特征', count: 1, share: 0.25 },
      ]);
      // 私聊 hostPlatform 不伪造构建号，topBuilds 只统计真实 from_inst_id
      expect(summary?.topBuilds).toEqual([
        expect.objectContaining({ subAppId: '537410832', count: 2 }),
      ]);

      // 年度报告实时汇总将 iPad、Android 平板与 TIM 平板分开统计，不再按单一 pad 串桶
      await store.recordBatch([
        {
          kind: 'group',
          conv: '100',
          msgSeq: '21',
          fromAppId: 1001,
          fromInstId: 537397083,
          capturedAt: 1766330010_000,
        },
        {
          kind: 'group',
          conv: '100',
          msgSeq: '22',
          fromAppId: 1001,
          fromInstId: 537407186,
          capturedAt: 1766330011_000,
        },
        {
          kind: 'group',
          conv: '100',
          msgSeq: '23',
          fromAppId: 1001,
          fromInstId: 537249147,
          capturedAt: 1766330012_000,
        },
      ]);
      const padSummary = await summarizeLiveDevicesForReport(
        store,
        bundledQqClientBuildCatalog,
        {},
        1766330005,
        1766331000,
      );
      expect(padSummary?.platforms).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: 'ios:pad', label: 'iPad QQ', count: 1 }),
          expect.objectContaining({ kind: 'android:pad', label: 'Android 平板 QQ', count: 1 }),
          expect.objectContaining({ kind: 'tim:pad', label: 'Android 平板 TIM', count: 1 }),
        ]),
      );
    } finally {
      await store.dispose();
    }
  });

  it('旧版 client_build_overrides.sqlite 自动补 form 列并兼容无形态历史标注', () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'legacy-overrides.sqlite');
    const req = createRequire(import.meta.url);
    const { DatabaseSync } = req('node:sqlite') as typeof import('node:sqlite');
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`CREATE TABLE client_build_overrides (
      sub_app_id TEXT PRIMARY KEY,
      platform TEXT NOT NULL,
      product TEXT,
      label TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    INSERT INTO client_build_overrides VALUES ('537391628', 'windows', NULL, '旧标注', 1766330000000);`);
    legacy.close();

    const store = new ClientBuildOverrideStore(dbPath);
    try {
      expect(store.listOverrides()['537391628']).toEqual({
        subAppId: '537391628',
        platform: 'windows',
        label: '旧标注',
        updatedAt: 1766330000_000,
      });
      store.setOverride({
        subAppId: '537900888',
        platform: 'android',
        form: 'pad',
        label: 'Android 平板',
      });
      expect(store.listOverrides()['537900888']?.form).toBe('pad');
    } finally {
      store.dispose();
    }
  });
});

describe('inferOfflineClientCluster（共享 @weq/codec 解析器）', () => {
  it('群纯文本手动标注、精确构建和同批次推断优先于消息特征，未知编号只补大类', () => {
    const hint = inferOfflineClientCluster('group_msg_table', {
      '40011': 2,
      '40012': 1,
      '40013': 0,
      '40801': wrap40801([41528, 41531].flatMap((t) => varintField(t, 0))),
    });
    expect(hint?.kind).toBe('desktop');
    const show = (fromInstId: number) =>
      resolveDeviceSourcePresentation({ fromInstId, fromAppId: 1001 }, undefined, null, hint?.kind);
    expect(show(537408668)).toMatchObject({ matchKind: 'verified', iconKind: 'ios' });
    expect(show(537406179)).toMatchObject({ matchKind: 'inferred', iconKind: 'ios' });
    expect(show(537900123)).toMatchObject({
      matchKind: 'offline-40801',
      iconKind: 'desktop',
      versionLabel: null,
    });
    expect(
      resolveDeviceSourcePresentation(
        { fromInstId: 537406179, fromAppId: 1001, liveCluster: 'desktop' },
        undefined,
        {
          '537406179': {
            subAppId: '537406179',
            platform: 'windows',
            label: '自定义',
            updatedAt: 1,
          },
        },
        hint?.kind,
      ),
    ).toMatchObject({ matchKind: 'override', iconKind: 'windows' });
  });

  it('群聊的气泡、子字体、挂件不再单独推断苹果或桌面', () => {
    const badge = varintField(41502, 2);
    const iosTrap = [
      ...varintField(41502, 0),
      ...varintField(41511, 0),
      ...varintField(41512, 0),
      ...varintField(41532, 0),
    ];
    const iosBubbleTrap = [
      ...varintField(41502, 0),
      ...varintField(41511, 0),
      ...varintField(41512, 0),
      ...varintField(41521, 1),
    ];
    const desktopMedia = [...varintField(41502, 0), ...varintField(41531, 0)];
    expect(
      inferOfflineClientCluster('group_msg_table', {
        '40011': 9,
        '40012': 33,
        '40013': 0,
        '40801': wrap40801(badge, iosTrap),
      }),
    ).toBeNull();
    expect(
      inferOfflineClientCluster('group_msg_table', {
        '40011': 2,
        '40012': 1,
        '40013': 0,
        '40801': wrap40801(badge, iosBubbleTrap),
      }),
    ).toBeNull();
    expect(
      inferOfflineClientCluster('group_msg_table', {
        '40011': 2,
        '40012': 2,
        '40013': 0,
        '40801': wrap40801(badge, desktopMedia),
      }),
    ).toBeNull();
  });
});

it('群来源按发送者隔离，补推保留归属，不把本人和无归属旧消息算给好友', async () => {
  const store = new MessageDeviceSourceStore(join(makeTempDir(), 'device.sqlite'));
  const row = {
    kind: 'group' as const,
    conv: '70001',
    msgSeq: '11',
    fromAppId: 1001,
    fromInstId: 537391628,
    capturedAt: 100000,
  };
  expect(await store.recentGroupSources('u_peer')).toEqual([]);
  await store.recordBatch([
    row,
    { ...row, senderUid: 'u_peer', msgSeq: '12' },
    { ...row, senderUid: 'u_other', msgSeq: '13' },
    { ...row, senderUid: 'u_peer', isSelf: true, msgSeq: '14' },
  ]);
  await store.recordBatch([{ ...row, msgSeq: '12' }]);
  expect(await store.recentGroupSources('u_peer')).toMatchObject([
    { conv: '70001', seq: '12', time: 100, source: { fromInstId: 537391628 } },
  ]);
  await store.dispose();
});

it('忽略旧 Android 推断但保留构建号，新双字段判断可跨重启读取', async () => {
  const path = join(makeTempDir(), 'old-hints.sqlite');
  const first = new MessageDeviceSourceStore(path);
  const base = {
    kind: 'group' as const,
    conv: 'g',
    fromAppId: 1001,
    liveCluster: 'android-main' as const,
    capturedAt: 1766330001000,
  };
  await first.recordBatch([
    { ...base, msgSeq: '1', fromInstId: 537408668 },
    { ...base, msgSeq: '2' },
  ]);
  await first.dispose();
  const { DatabaseSync } = createRequire(import.meta.url)(
    'node:sqlite',
  ) as typeof import('node:sqlite');
  const db = new DatabaseSync(path);
  db.exec(
    "INSERT OR IGNORE INTO dict_cluster(val) VALUES('android-main'); UPDATE message_device_sources_v2 SET cluster_id = (SELECT id FROM dict_cluster WHERE val = 'android-main') WHERE msg_seq = 1;",
  );
  db.close();
  const store = new MessageDeviceSourceStore(path);
  try {
    const old = await store.getForMessage('group', 'g', '1');
    expect(old?.fromInstId).toBe(537408668);
    expect(old?.liveCluster).toBeUndefined();
    expect((await store.getForMessage('group', 'g', '2'))?.liveCluster).toBe('android-main');
  } finally {
    await store.dispose();
  }
});

it('sendOrigin 支持旧库补列、双向合并与 wire 透传，且不拆年度报告桶', async () => {
  const dir = makeTempDir();
  const dbPath = join(dir, 'send-origin.sqlite');
  const req = createRequire(import.meta.url);
  const { DatabaseSync } = req('node:sqlite') as typeof import('node:sqlite');
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`CREATE TABLE message_device_sources (
    kind TEXT NOT NULL,
    conv TEXT NOT NULL,
    msg_seq TEXT NOT NULL,
    msg_random TEXT NOT NULL DEFAULT '',
    from_app_id INTEGER,
    from_inst_id INTEGER,
    live_cluster TEXT,
    elem_tags TEXT,
    client_seq INTEGER,
    is_self INTEGER NOT NULL DEFAULT 0,
    sent_from_weq INTEGER NOT NULL DEFAULT 0,
    host_platform TEXT,
    captured_at INTEGER NOT NULL,
    PRIMARY KEY (kind, conv, msg_seq)
  );
  INSERT INTO message_device_sources VALUES ('c2c', 'u_peer', '1', '', NULL, NULL, NULL, NULL, NULL, 1, 1, 'macos', 1766330000000);`);
  legacy.close();

  const store = new MessageDeviceSourceStore(dbPath);
  try {
    expect(await store.getForMessage('c2c', 'u_peer', '1')).toEqual({
      sentFromWeq: true,
      hostPlatform: 'macos',
      capturedAt: 1766330000_000,
    });
    const checkDb = new DatabaseSync(dbPath);
    try {
      expect(
        checkDb
          .prepare(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='message_device_sources'",
          )
          .get(),
      ).toBeUndefined();
      expect(
        (checkDb.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum: number }).auto_vacuum,
      ).toBe(2);
    } finally {
      checkDb.close();
    }
    const badPath = join(dir, 'bad-legacy.sqlite');
    const badSeed = new DatabaseSync(badPath);
    badSeed.exec(`CREATE TABLE message_device_sources (
      kind TEXT NOT NULL, conv TEXT NOT NULL, msg_seq TEXT NOT NULL,
      captured_at INTEGER NOT NULL, PRIMARY KEY (kind, conv, msg_seq)
    );
    INSERT INTO message_device_sources VALUES ('c2c', 'u_peer', '99999999999999999999', 1766330000000);`);
    badSeed.close();
    const badStore = new MessageDeviceSourceStore(badPath);
    try {
      await expect(badStore.getForMessage('c2c', 'u_peer', '1')).rejects.toThrow(/无法无损迁移/);
      const verifyBad = new DatabaseSync(badPath);
      try {
        expect(
          verifyBad.prepare('SELECT count(*) AS n FROM message_device_sources').get() as {
            n: number;
          },
        ).toEqual({ n: 1 });
      } finally {
        verifyBad.close();
      }
    } finally {
      await badStore.dispose();
    }
    await store.recordBatch([
      {
        kind: 'c2c',
        conv: 'u_peer',
        msgSeq: '2',
        sentFromWeq: true,
        hostPlatform: 'macos',
        sendOrigin: 'remote',
        capturedAt: 1766330001_000,
      },
      {
        kind: 'c2c',
        conv: 'u_peer',
        msgSeq: '3',
        fromAppId: 1001,
        fromInstId: 537410832,
        capturedAt: 1766330002_000,
      },
      {
        kind: 'c2c',
        conv: 'u_peer',
        msgSeq: '3',
        sentFromWeq: true,
        hostPlatform: 'macos',
        sendOrigin: 'mcp',
        capturedAt: 1766330002_100,
      },
    ]);
    // 回推再次写入无 sendOrigin 的记录不应覆盖既有 sendOrigin
    await store.recordBatch([
      {
        kind: 'c2c',
        conv: 'u_peer',
        msgSeq: '2',
        fromAppId: 1001,
        liveCluster: 'desktop',
        capturedAt: 1766330001_500,
      },
    ]);

    const mcpRecord = await store.getForMessage('c2c', 'u_peer', '3');
    expect(mcpRecord).toEqual({
      fromAppId: 1001,
      fromInstId: 537410832,
      sentFromWeq: true,
      hostPlatform: 'macos',
      sendOrigin: 'mcp',
      capturedAt: 1766330002_000,
    });
    expect(toDeviceSourceWire(mcpRecord!)).toEqual({
      fromAppId: 1001,
      fromInstId: 537410832,
      sentFromWeq: true,
      hostPlatform: 'macos',
      sendOrigin: 'mcp',
    });
    expect((await store.lookupBatch('c2c', 'u_peer', ['2'])).get('2')).toMatchObject({
      fromAppId: 1001,
      liveCluster: 'desktop',
      sentFromWeq: true,
      hostPlatform: 'macos',
      sendOrigin: 'remote',
    });

    const summary = await summarizeLiveDevicesForReport(
      store,
      bundledQqClientBuildCatalog,
      {},
      1766329000,
      1766331000,
    );
    expect(summary?.platforms).toEqual([{ kind: 'macos', label: 'macOS QQ', count: 3, share: 1 }]);
  } finally {
    await store.dispose();
  }
});

it('getCaptureCoverage 按捕获时间索引准确返回前后边界与空库状态', async () => {
  const dir = makeTempDir();
  const store = new MessageDeviceSourceStore(join(dir, 'coverage.sqlite'));
  try {
    expect(await store.getCaptureCoverage(1798039002_000)).toEqual({
      hasRecords: false,
      earliestAt: null,
      latestAt: null,
      prevAt: null,
      nextAt: null,
    });
    await store.recordBatch([
      {
        kind: 'group',
        conv: '839351743',
        msgSeq: '5879',
        fromAppId: 1001,
        fromInstId: 537410832,
        capturedAt: 1798038959_000,
      },
      {
        kind: 'group',
        conv: '839351743',
        msgSeq: '5884',
        fromAppId: 1001,
        fromInstId: 537403723,
        capturedAt: 1798039080_000,
      },
    ]);
    expect(await store.getCaptureCoverage(1798039002_000)).toEqual({
      hasRecords: true,
      earliestAt: 1798038959_000,
      latestAt: 1798039080_000,
      prevAt: 1798038959_000,
      nextAt: 1798039080_000,
    });
    expect(await store.getCaptureCoverage(1798038000_000)).toEqual({
      hasRecords: true,
      earliestAt: 1798038959_000,
      latestAt: 1798039080_000,
      prevAt: null,
      nextAt: 1798038959_000,
    });
    expect(await store.getCaptureCoverage(1798039500_000)).toEqual({
      hasRecords: true,
      earliestAt: 1798038959_000,
      latestAt: 1798039080_000,
      prevAt: 1798039080_000,
      nextAt: null,
    });
  } finally {
    await store.dispose();
  }
});

it('mergeDeviceSourceWire 仅补齐缺失字段并在无新增时返回 null', () => {
  const existing = { fromAppId: 1001, liveCluster: 'desktop' as const, elemTags: [1, 9, 37] };
  const merged = mergeDeviceSourceWire(existing, {
    fromAppId: 1001,
    liveCluster: 'desktop',
    sentFromWeq: true,
    hostPlatform: 'macos',
    sendOrigin: 'desktop',
  });
  expect(merged).toEqual({
    fromAppId: 1001,
    liveCluster: 'desktop',
    elemTags: [1, 9, 37],
    sentFromWeq: true,
    hostPlatform: 'macos',
    sendOrigin: 'desktop',
  });
  expect(resolveDeviceSourcePresentation(merged)).toMatchObject({
    iconKind: 'macos',
    iconLabel: 'macOS',
    matchKind: 'host-platform',
  });
  expect(mergeDeviceSourceWire(merged!, { fromAppId: 1001, hostPlatform: 'windows' })).toBeNull();
});

it('PendingWeqSendTracker 按会话与随机数精确补全在途与刚确认发送，支持续期、防误删与过期清理', () => {
  const tracker = new PendingWeqSendTracker();
  const attempt = tracker.begin(
    'c2c',
    'u_peer',
    123456,
    { hostPlatform: 'macos', sendOrigin: 'desktop' },
    1000,
  );
  const sources = [
    {
      kind: 'c2c' as const,
      conv: 'u_peer',
      msgSeq: '10',
      msgRandom: '123456',
      fromAppId: 1001,
      liveCluster: 'desktop' as const,
      isSelf: true,
      capturedAt: 1000,
    },
    {
      kind: 'c2c' as const,
      conv: 'u_peer',
      msgSeq: '11',
      msgRandom: '123456',
      fromAppId: 1001,
      liveCluster: 'desktop' as const,
      isSelf: false,
      capturedAt: 1000,
    },
    {
      kind: 'c2c' as const,
      conv: 'u_other',
      msgSeq: '12',
      msgRandom: '123456',
      fromAppId: 1001,
      liveCluster: 'desktop' as const,
      isSelf: true,
      capturedAt: 1000,
    },
  ];
  const enriched = tracker.enrich(sources, 1050);
  expect(enriched[0]).toMatchObject({
    sentFromWeq: true,
    hostPlatform: 'macos',
    sendOrigin: 'desktop',
  });
  expect(enriched[1]).toBe(sources[1]);
  expect(enriched[2]).toBe(sources[2]);

  // 大媒体上传耗时 >60s 时，refresh 应续期保证仍可匹配
  attempt.refresh(50_000);
  expect(tracker.match('c2c', 'u_peer', '123456', 80_000)).toEqual({
    sentFromWeq: true,
    hostPlatform: 'macos',
    sendOrigin: 'desktop',
  });

  // 确认时切换到新 random 后应清除旧 initialKey，仅保留 confirmedRandom 窗口
  attempt.finish(654321, 80_100);
  expect(tracker.match('c2c', 'u_peer', '123456', 80_200)).toBeNull();
  expect(tracker.match('c2c', 'u_peer', '654321', 80_500)).toEqual({
    sentFromWeq: true,
    hostPlatform: 'macos',
    sendOrigin: 'desktop',
  });
  // 过期后不再匹配
  expect(tracker.match('c2c', 'u_peer', '654321', 120_000)).toBeNull();

  // 失败/拒绝时仅删除自身条目，不误删同 key 的并发新尝试
  const first = tracker.begin('group', '10001', 999, { hostPlatform: 'windows' }, 2000);
  const second = tracker.begin('group', '10001', 999, { hostPlatform: 'linux' }, 2050);
  first.finish(undefined, 2100);
  expect(tracker.match('group', '10001', '999', 2200)).toEqual({
    sentFromWeq: true,
    hostPlatform: 'linux',
  });
  second.finish(undefined, 2300);
  expect(tracker.match('group', '10001', '999', 2400)).toBeNull();
});

it('3233 与 3130 系统代发在解析、历史回读与年度实时汇总中均短路为无设备，不回退离线桌面或 sequenceHint', async () => {
  for (const appId of [3233, 3130]) {
    expect(
      resolveDeviceSourcePresentation(
        {
          fromAppId: appId,
          liveCluster: 'desktop',
          elemTags: [1, 37, 9],
          sequenceHint: { platform: 'desktop', side: 'previous' },
        },
        bundledQqClientBuildCatalog,
        {},
        'desktop',
      ),
    ).toBeNull();
  }

  const dir = makeTempDir();
  const store = new MessageDeviceSourceStore(join(dir, 'system-appids.sqlite'));
  try {
    await store.recordBatch([
      {
        kind: 'c2c',
        conv: 'u_peer',
        msgSeq: '2',
        fromAppId: 3233,
        liveCluster: 'desktop',
        elemTags: [1, 37, 9],
        clientSeq: 10,
        capturedAt: 1766330001_000,
      },
      {
        kind: 'c2c',
        conv: 'u_peer',
        msgSeq: '3',
        fromAppId: 3130,
        liveCluster: 'desktop',
        elemTags: [37, 9, 1],
        clientSeq: 12775,
        capturedAt: 1766330002_000,
      },
      {
        kind: 'c2c',
        conv: 'u_peer',
        msgSeq: '4',
        fromAppId: 1001,
        liveCluster: 'desktop',
        elemTags: [1, 9, 37],
        clientSeq: 33001,
        capturedAt: 1766330003_000,
      },
    ]);
    // 历史库即使已写入旧 liveCluster='desktop'，读出时也应剥离 liveCluster，仅留 fromAppId / elemTags 排障
    expect(await store.getForMessage('c2c', 'u_peer', '2')).toEqual({
      fromAppId: 3233,
      elemTags: [1, 37, 9],
      clientSeq: 10,
      capturedAt: 1766330001_000,
    });
    expect((await store.lookupBatch('c2c', 'u_peer', ['2', '3', '4'])).get('3')).toEqual({
      fromAppId: 3130,
      elemTags: [37, 9, 1],
      clientSeq: 12775,
    });
    // 年度实时汇总只统计真正的 1001 桌面端，不计入 3233 / 3130
    const summary = await summarizeLiveDevicesForReport(
      store,
      bundledQqClientBuildCatalog,
      {},
      1766329000,
      1766331000,
    );
    expect(summary?.total).toBe(1);
    expect(summary?.platforms).toEqual([
      { kind: 'desktop', label: '桌面端特征', count: 1, share: 1 },
    ]);
  } finally {
    await store.dispose();
  }
});

it('实时推断规则 liveRule 经热表与冷块无损回读，且窗口汇总按端簇合并不同规则', async () => {
  const dir = makeTempDir();
  const oldAt = 1700000000_000;
  const store = new MessageDeviceSourceStore(join(dir, 'live-rules.sqlite'), {
    coldArchiveAfterMs: 1_000,
    minArchiveChunkRows: 2,
  });
  try {
    await store.recordBatch([
      {
        kind: 'group',
        conv: '10086',
        msgSeq: '101',
        fromAppId: 1001,
        liveCluster: 'android-main',
        liveRule: 'group-text-android',
        elemTags: [1, 9, 37],
        capturedAt: oldAt,
      },
      {
        kind: 'group',
        conv: '10086',
        msgSeq: '102',
        fromAppId: 1001,
        liveCluster: 'android-main',
        liveRule: 'gf-41-55',
        elemTags: [37, 9, 53],
        capturedAt: oldAt + 1_000,
      },
      {
        kind: 'c2c',
        conv: 'u_ios',
        msgSeq: '201',
        fromAppId: 1001,
        liveCluster: 'ios-ipad',
        liveRule: 'c2c-gf-16-96',
        elemTags: [37, 9, 1],
        capturedAt: Date.now(),
      },
      {
        kind: 'c2c',
        conv: 'u_ios',
        msgSeq: '202',
        fromAppId: 1001,
        liveCluster: 'ios-ipad',
        elemTags: [53, 9, 37],
        capturedAt: Date.now(),
      },
    ]);

    // 归档旧群聊记录进冷块，验证冷块与热表均能回读 liveRule
    await store.archiveCold(Date.now());
    expect(await store.getForMessage('group', '10086', '101')).toMatchObject({
      fromAppId: 1001,
      liveCluster: 'android-main',
      liveRule: 'group-text-android',
      elemTags: [1, 9, 37],
    });
    expect((await store.lookupBatch('group', '10086', ['101', '102'])).get('102')).toEqual({
      fromAppId: 1001,
      liveCluster: 'android-main',
      liveRule: 'gf-41-55',
      elemTags: [37, 9, 53],
    });
    expect(await store.getForMessage('c2c', 'u_ios', '201')).toMatchObject({
      liveCluster: 'ios-ipad',
      liveRule: 'c2c-gf-16-96',
    });
    // 无 liveRule 的记录仍按旧语义读出，不虚造规则
    const bare = await store.getForMessage('c2c', 'u_ios', '202');
    expect(bare?.liveCluster).toBe('ios-ipad');
    expect(bare?.liveRule).toBeUndefined();

    // 同一消息再次写入同端簇但无 liveRule 时，不覆盖热表或冷块里已保存的 liveRule
    await store.recordBatch([
      {
        kind: 'group',
        conv: '10086',
        msgSeq: '101',
        fromAppId: 1001,
        liveCluster: 'android-main',
        capturedAt: oldAt,
      },
      {
        kind: 'c2c',
        conv: 'u_ios',
        msgSeq: '201',
        fromAppId: 1001,
        liveCluster: 'ios-ipad',
        capturedAt: Date.now(),
      },
    ]);
    expect((await store.getForMessage('group', '10086', '101'))?.liveRule).toBe(
      'group-text-android',
    );
    expect((await store.getForMessage('c2c', 'u_ios', '201'))?.liveRule).toBe('c2c-gf-16-96');

    // 同步与异步窗口汇总都将同一端簇下的不同规则归并到同一统计项
    const syncRows = await store.summarizeByWindow(0, 0);
    const asyncRows = await store.summarizeByWindowAsync(0, 0);
    for (const rows of [syncRows, asyncRows]) {
      const androidRows = rows.filter((r) => r.liveCluster === 'android-main');
      const iosRows = rows.filter((r) => r.liveCluster === 'ios-ipad');
      expect(androidRows).toHaveLength(1);
      expect(androidRows[0]?.count).toBe(2);
      expect(iosRows).toHaveLength(1);
      expect(iosRows[0]?.count).toBe(2);
    }
  } finally {
    await store.dispose();
  }
});

it('共享 msgSeq 时按 msgRandom、clientSeq 与发送方向核验身份，热表与冷块均不串号给借号通话或灰条', async () => {
  const dir = makeTempDir();
  const store = new MessageDeviceSourceStore(join(dir, 'shared-seq.sqlite'), {
    coldArchiveAfterMs: 1_000,
    minArchiveChunkRows: 1,
  });
  const oldAt = Date.now() - 10_000;
  try {
    await store.recordBatch([
      {
        kind: 'c2c',
        conv: 'u_peer',
        msgSeq: '1496',
        msgRandom: '337555608',
        fromAppId: 1001,
        liveCluster: 'desktop',
        elemTags: [1, 9, 37],
        clientSeq: 32354,
        isSelf: true,
        sentFromWeq: true,
        hostPlatform: 'macos',
        sendOrigin: 'desktop',
        capturedAt: oldAt,
      },
      {
        kind: 'c2c',
        conv: 'u_peer',
        msgSeq: '1504',
        msgRandom: '1166567825',
        fromAppId: 1001,
        liveCluster: 'android-main',
        elemTags: [37, 9, 1],
        clientSeq: 18289,
        capturedAt: Date.now(),
      },
      {
        kind: 'group',
        conv: '975790306',
        msgSeq: '4984',
        msgRandom: '253529193',
        fromAppId: 1001,
        fromInstId: 537397776,
        capturedAt: oldAt,
      },
    ]);

    const assertMatches = async () => {
      // 真正拥有 seq=1496 的我方文本消息与本人转发消息（sendType=4/5）均正常命中
      for (const sendType of ['2', '4', '5']) {
        expect(
          await store.getForMessage('c2c', 'u_peer', '1496', {
            msgRandom: '337555608',
            clientSeq: '32354',
            sendType,
            msgType: 2,
          }),
        ).toMatchObject({
          hostPlatform: 'macos',
          sentFromWeq: true,
          clientSeq: 32354,
        });
      }

      // 同 seq=1496 的本地借号通话记录被拦截（msgRandom、clientSeq=0 与方向均不匹配）
      expect(
        await store.getForMessage('c2c', 'u_peer', '1496', {
          msgRandom: '333054844',
          clientSeq: 0,
          sendType: '0',
          msgType: 19,
        }),
      ).toBeNull();

      // 同 seq=1504 的双方同为收到（sendType=0）的借号通话记录也被拦截
      expect(
        await store.getForMessage('c2c', 'u_peer', '1504', {
          msgRandom: '13528500',
          clientSeq: 0,
          sendType: '0',
          msgType: 19,
        }),
      ).toBeNull();
      expect(
        await store.getForMessage('c2c', 'u_peer', '1504', {
          msgRandom: '1166567825',
          clientSeq: 18289,
          sendType: '0',
          msgType: 2,
        }),
      ).toMatchObject({ liveCluster: 'android-main', clientSeq: 18289 });

      // 群聊同 seq=4984 的本地灰条（sendType=3）不串用，但同 seq 同 random 的撤回原消息（msgType=5, sendType=0）仍保留
      expect(
        await store.getForMessage('group', '975790306', '4984', {
          msgRandom: '3312400296890903426',
          sendType: '3',
          msgType: 5,
        }),
      ).toBeNull();
      expect(
        await store.getForMessage('group', '975790306', '4984', {
          msgRandom: '253529193',
          sendType: '0',
          msgType: 5,
        }),
      ).toMatchObject({ fromInstId: 537397776 });

      // withMessageDeviceSources 在同页同时存在正文与借号通话/灰条时，只给正文贴标
      const c2cRows = [
        {
          msgSeq: '1496',
          msgRandom: '337555608',
          clientSeq: '32354',
          sendType: '2',
          elements: [{ type: 'text', data: { textContent: '什么）' } }],
        },
        {
          msgSeq: '1496',
          msgRandom: '333054844',
          sendType: '0',
          elements: [{ type: 'call', data: { callSummary: ['未接听，点击回拨'] } }],
        },
        {
          msgSeq: '1504',
          msgRandom: '1166567825',
          clientSeq: '18289',
          sendType: '0',
          elements: [{ type: 'text', data: { textContent: '我的脸可能按到了' } }],
        },
        {
          msgSeq: '1504',
          msgRandom: '13528500',
          sendType: '0',
          elements: [{ type: 'call', data: { callSummary: ['已在其他设备处理'] } }],
        },
      ];
      const enrichedC2c = await withMessageDeviceSources('c2c', 'u_peer', c2cRows, store);
      expect(enrichedC2c[0]?.deviceSource?.hostPlatform).toBe('macos');
      expect(enrichedC2c[0]?.sentFromWeq).toBe(true);
      expect(enrichedC2c[1]?.deviceSource).toBeUndefined();
      expect(enrichedC2c[1]?.sentFromWeq).toBeUndefined();
      expect(enrichedC2c[2]?.deviceSource?.liveCluster).toBe('android-main');
      expect(enrichedC2c[3]?.deviceSource).toBeUndefined();

      const groupRows = [
        { msgSeq: '4984', msgRandom: '253529193', sendType: '0', elements: [{ type: 'pic' }] },
        {
          msgSeq: '4984',
          msgRandom: '3312400296890903426',
          sendType: '3',
          elements: [{ type: 'grayTipXml' }],
        },
      ];
      const enrichedGroup = await withMessageDeviceSources('group', '975790306', groupRows, store);
      expect(enrichedGroup[0]?.deviceSource?.fromInstId).toBe(537397776);
      expect(enrichedGroup[1]?.deviceSource).toBeUndefined();
    };

    // 热表路径校验
    await assertMatches();
    // 归档进冷块后仍保持完全一致的身份核验
    expect(await store.archiveCold(Date.now())).toBeGreaterThanOrEqual(2);
    await assertMatches();
  } finally {
    await store.dispose();
  }
});
