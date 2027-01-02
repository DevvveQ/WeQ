import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_APP_SETTINGS,
  UserConfigService,
  WELCOME_POLICY_VERSION,
} from '../src/bootstrap/user_config';
import { configFixture, configFixture as fixture } from './support/user_config';
import { tmpdir } from 'node:os';
import {
  accountConfigId,
  AccountConfigService,
  type ClientKey,
  clientKeyExpiryMs,
  type DownloadRkey,
  rkeyExpiryMs,
} from '../src/account/user_config';
import { JsonStore, readJsonFile, writeJsonFileAtomic } from '../src/common/json_store';
import {
  DEFAULT_TOAST_DURATIONS,
  isToastDuration,
  MAX_TOAST_DURATION_SECONDS,
} from '../src/common/toast_settings';
import {
  DEFAULT_HOME_SETTINGS,
  normalizeHomeSettings,
  resolveEffectiveStartupPage,
} from '../src/common/home_settings';
import { snapshotWeqSettings, validateWeqAppSettings } from '../src/bootstrap/backup_settings';
import { DEFAULT_UPDATE_CHECK_INTERVAL_MINUTES } from '../src/common/update_settings';

describe('user_config_capability_override', () => {
  function readDiskConfig(root: string): Record<string, unknown> {
    return JSON.parse(readFileSync(join(root, 'config.json'), 'utf8')) as Record<string, unknown>;
  }

  describe('UserConfigService 会话级能力档位临时覆盖', () => {
    it('构造或 setter 注入临时覆盖后，读取接口与只读判断均反映覆盖值且不写盘', () => {
      const f = configFixture({
        settings: {
          qqCapabilityMode: 'complete',
          autoAttachQq: true,
        },
      });
      const config = new UserConfigService(f.platform, false, {
        sessionCapabilityModeOverride: 'read-only',
      });

      expect(config.getSessionCapabilityModeOverride()).toBe('read-only');
      expect(config.getSetting('qqCapabilityMode')).toBe('read-only');
      expect(config.getSetting('autoAttachQq')).toBe(false);
      expect(config.isReadOnlyMode()).toBe(true);
      expect(config.getSettings()).toMatchObject({
        qqCapabilityMode: 'read-only',
        autoAttachQq: false,
      });

      config.setSessionCapabilityModeOverride('online');
      expect(config.getSessionCapabilityModeOverride()).toBe('online');
      expect(config.getSetting('qqCapabilityMode')).toBe('online');
      expect(config.getSetting('autoAttachQq')).toBe(true);
      expect(config.isReadOnlyMode()).toBe(false);

      config.setSessionCapabilityModeOverride('local');
      expect(config.getSetting('qqCapabilityMode')).toBe('local');
      expect(config.getSetting('autoAttachQq')).toBe(false);
      expect(config.isReadOnlyMode()).toBe(false);

      config.setSessionCapabilityModeOverride(null);
      expect(config.getSessionCapabilityModeOverride()).toBeNull();
      expect(config.getSetting('qqCapabilityMode')).toBe('complete');
      expect(config.getSetting('autoAttachQq')).toBe(true);

      expect(() => config.setSessionCapabilityModeOverride('invalid' as never)).toThrow(
        /无效的会话能力档位覆盖/,
      );

      const disk = readDiskConfig(f.root).settings as Record<string, unknown>;
      expect(disk.qqCapabilityMode).toBe('complete');
      expect(disk.autoAttachQq).toBe(true);
    });

    it('修改无关设置写盘时不会把临时覆盖值写入 config.json，重启后恢复原磁盘配置', () => {
      const f = configFixture({
        settings: {
          qqCapabilityMode: 'complete',
          autoAttachQq: true,
          realtimeEnabled: true,
        },
      });
      f.service.setSessionCapabilityModeOverride('read-only');

      const updated = f.service.setSettings({
        realtimeEnabled: false,
        renderTextMarkdown: false,
        composerFont: { size: 16 },
      });

      expect(updated.realtimeEnabled).toBe(false);
      expect(updated.qqCapabilityMode).toBe('read-only');
      expect(updated.autoAttachQq).toBe(false);
      expect(f.service.getSessionCapabilityModeOverride()).toBe('read-only');
      expect(f.service.isReadOnlyMode()).toBe(true);

      const disk = readDiskConfig(f.root).settings as Record<string, unknown>;
      expect(disk.realtimeEnabled).toBe(false);
      expect(disk.renderTextMarkdown).toBe(false);
      expect(disk.qqCapabilityMode).toBe('complete');
      expect(disk.autoAttachQq).toBe(true);

      const reopened = f.open();
      expect(reopened.getSessionCapabilityModeOverride()).toBeNull();
      expect(reopened.getSetting('realtimeEnabled')).toBe(false);
      expect(reopened.getSetting('qqCapabilityMode')).toBe('complete');
      expect(reopened.getSetting('autoAttachQq')).toBe(true);
      expect(reopened.isReadOnlyMode()).toBe(false);
    });

    it('磁盘原配置未固化 qqCapabilityMode 时，修改无关设置或迁移均不污染磁盘也不清除覆盖', () => {
      const f = configFixture({
        settings: {
          autoAttachQq: false,
          realtimeEnabled: true,
        },
      });
      f.service.setSessionCapabilityModeOverride('online');

      f.service.migrateQqCapabilityMode(true);
      expect(f.service.getSessionCapabilityModeOverride()).toBe('online');
      expect(f.service.getSetting('qqCapabilityMode')).toBe('online');
      expect(f.service.getSetting('autoAttachQq')).toBe(true);

      f.service.setSettings({ realtimeEnabled: false });
      expect(f.service.getSessionCapabilityModeOverride()).toBe('online');
      expect(f.service.getSetting('qqCapabilityMode')).toBe('online');

      const disk = readDiskConfig(f.root).settings as Record<string, unknown>;
      expect(disk.realtimeEnabled).toBe(false);
      expect(disk.qqCapabilityMode).toBeUndefined();
      expect(disk.autoAttachQq).toBe(false);

      const reopened = f.open();
      expect(reopened.getSetting('qqCapabilityMode')).toBe('local');
      expect(reopened.getSetting('autoAttachQq')).toBe(false);
    });

    it('用户在运行期间显式修改 qqCapabilityMode 时清除临时覆盖并正常落盘', () => {
      const f = configFixture({
        settings: {
          qqCapabilityMode: 'complete',
          autoAttachQq: true,
        },
      });
      f.service.setSessionCapabilityModeOverride('read-only');

      const saved = f.service.setSettings({ qqCapabilityMode: 'online' });
      expect(f.service.getSessionCapabilityModeOverride()).toBeNull();
      expect(saved.qqCapabilityMode).toBe('online');
      expect(saved.autoAttachQq).toBe(true);

      const disk = readDiskConfig(f.root).settings as Record<string, unknown>;
      expect(disk.qqCapabilityMode).toBe('online');
      expect(disk.autoAttachQq).toBe(true);

      const reopened = f.open();
      expect(reopened.getSetting('qqCapabilityMode')).toBe('online');
      expect(reopened.getSetting('autoAttachQq')).toBe(true);
    });

    it('用户显式选择与当前临时覆盖相同的 qqCapabilityMode 也会清除覆盖并落盘', () => {
      const f = configFixture({
        settings: {
          qqCapabilityMode: 'complete',
          autoAttachQq: true,
        },
      });
      f.service.setSessionCapabilityModeOverride('read-only');

      f.service.setSettings({ qqCapabilityMode: 'read-only' });
      expect(f.service.getSessionCapabilityModeOverride()).toBeNull();

      const disk = readDiskConfig(f.root).settings as Record<string, unknown>;
      expect(disk.qqCapabilityMode).toBe('read-only');
      expect(disk.autoAttachQq).toBe(false);

      const reopened = f.open();
      expect(reopened.getSetting('qqCapabilityMode')).toBe('read-only');
      expect(reopened.isReadOnlyMode()).toBe(true);
    });

    it('用户在运行期间显式修改 autoAttachQq 时清除临时覆盖并按新选择落盘', () => {
      const f = configFixture({
        settings: {
          qqCapabilityMode: 'complete',
          autoAttachQq: true,
        },
      });
      f.service.setSessionCapabilityModeOverride('read-only');

      const saved = f.service.setSettings({ autoAttachQq: false });
      expect(f.service.getSessionCapabilityModeOverride()).toBeNull();
      expect(saved.qqCapabilityMode).toBe('local');
      expect(saved.autoAttachQq).toBe(false);

      const disk = readDiskConfig(f.root).settings as Record<string, unknown>;
      expect(disk.qqCapabilityMode).toBe('local');
      expect(disk.autoAttachQq).toBe(false);

      const reopened = f.open();
      expect(reopened.getSetting('qqCapabilityMode')).toBe('local');
      expect(reopened.getSetting('autoAttachQq')).toBe(false);
    });
  });
});

describe('user_config_json_store', () => {
  // ---- rkey / clientkey 过期 ----

  describe('rkeyExpiryMs', () => {
    it('无 expiredAt：createTime + ttlSeconds', () => {
      const r: DownloadRkey = { rkey: '&rkey=CAQS', type: 10, ttlSeconds: 1800, createTime: 1000 };
      expect(rkeyExpiryMs(r)).toBe(2_800_000);
    });

    it('有 expiredAt：直接用它（外部 rkey 服务器只给绝对过期）', () => {
      const r: DownloadRkey = {
        rkey: '&rkey=x',
        type: 20,
        ttlSeconds: 1800,
        createTime: 1000,
        expiredAt: 9999,
      };
      expect(rkeyExpiryMs(r)).toBe(9_999_000);
    });

    it('expiredAt 为 0 时按实现直接采信（0 ≠ 缺省，调用方不该传 0）', () => {
      const r: DownloadRkey = {
        rkey: '&rkey=x',
        type: 10,
        ttlSeconds: 100,
        createTime: 50,
        expiredAt: 0,
      };
      expect(rkeyExpiryMs(r)).toBe(0);
    });
  });

  describe('clientKeyExpiryMs', () => {
    it('fetchedAt + ttlSeconds', () => {
      const c: ClientKey = {
        clientKey: 'ab12',
        keyIndex: '1',
        ttlSeconds: 1800,
        fetchedAt: 5_000_000,
      };
      expect(clientKeyExpiryMs(c)).toBe(6_800_000);
    });
  });

  // ---- accountConfigId ----

  describe('accountConfigId', () => {
    it('无 dataDir → 裸 uin（兼容旧 <uin>.json）', () => {
      expect(accountConfigId('12345')).toBe('12345');
      expect(accountConfigId('12345', null)).toBe('12345');
    });

    it('有 dataDir → uin_短hash，同一 uin 不同目录得到不同 id', () => {
      const a = accountConfigId('12345', 'C:\\Tencent Files\\12345');
      const b = accountConfigId('12345', 'D:\\backup\\12345');
      expect(a).toMatch(/^12345_[0-9a-f]{8}$/);
      expect(a).not.toBe(b);
    });

    it('同目录稳定（trim + 小写归一）', () => {
      expect(accountConfigId('12345', 'C:\\Dir')).toBe(accountConfigId('12345', ' c:\\dir '));
    });
  });

  // ---- JsonStore / readJsonFile / writeJsonFileAtomic ----

  const tmpRoots: string[] = [];
  function tmpDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'weq-json-store-'));
    tmpRoots.push(dir);
    return dir;
  }
  afterEach(() => {
    for (const dir of tmpRoots) rmSync(dir, { recursive: true, force: true });
    tmpRoots.length = 0;
  });

  interface Shape {
    n: number;
  }

  describe('JsonStore', () => {
    it('文件缺失 → makeInitial', () => {
      const dir = tmpDir();
      const store = new JsonStore<Shape>(join(dir, 'nope.json'), () => ({ n: 0 }));
      expect(store.data).toEqual({ n: 0 });
    });

    it('save → 重开读回', () => {
      const dir = tmpDir();
      const path = join(dir, 's.json');
      const store = new JsonStore<Shape>(path, () => ({ n: 0 }));
      store.data = { n: 42 };
      store.save();
      expect(new JsonStore<Shape>(path, () => ({ n: 0 })).data).toEqual({ n: 42 });
    });

    it('损坏 JSON → 回落 initial（读永不抛）', () => {
      const dir = tmpDir();
      const path = join(dir, 'broken.json');
      writeFileSync(path, '{not json');
      expect(new JsonStore<Shape>(path, () => ({ n: -1 })).data).toEqual({ n: -1 });
    });

    it('normalize 抛错 → 回落 initial', () => {
      const dir = tmpDir();
      const path = join(dir, 'bad-shape.json');
      writeFileSync(path, '{"n":"not-a-number"}');
      const store = new JsonStore<Shape>(path, () => ({ n: 7 }), {
        normalize: (raw) => {
          const { n } = raw as Shape;
          if (typeof n !== 'number') throw new TypeError('bad n');
          return { n };
        },
      });
      expect(store.data).toEqual({ n: 7 });
    });

    it('normalize 合法值透传', () => {
      const dir = tmpDir();
      const path = join(dir, 'ok.json');
      writeFileSync(path, '{"n":3}');
      const store = new JsonStore<Shape>(path, () => ({ n: 0 }), {
        normalize: (raw) => raw as Shape,
      });
      expect(store.data).toEqual({ n: 3 });
    });

    it('pretty 选项落盘为缩进 JSON', () => {
      const dir = tmpDir();
      const path = join(dir, 'pretty.json');
      new JsonStore<Shape>(path, () => ({ n: 1 }), { pretty: true }).save();
      expect(readFileSync(path, 'utf-8')).toBe('{\n  "n": 1\n}');
    });

    it('save 写到不可写路径静默失败（不抛）', () => {
      // 目录路径当文件用 → rename 必失败；持久化失败不应影响主流程。
      const dir = tmpDir();
      expect(() => new JsonStore<Shape>(dir, () => ({ n: 1 })).save()).not.toThrow();
    });
  });

  describe('readJsonFile / writeJsonFileAtomic', () => {
    it('写 → 读 roundtrip；父目录懒建', () => {
      const dir = tmpDir();
      const path = join(dir, 'deep/nested/data.json');
      writeJsonFileAtomic(path, { a: [1, 2] });
      expect(readJsonFile(path)).toEqual({ a: [1, 2] });
    });

    it.each([
      ['缺失', null],
      ['损坏', 'garbage'],
    ])('%s → null', (_label, content) => {
      const dir = tmpDir();
      const path = join(dir, 'x.json');
      if (content !== null) writeFileSync(path, content);
      expect(readJsonFile(path)).toBeNull();
    });

    it('原子写：同目录不留 .tmp 残留', () => {
      const dir = tmpDir();
      const path = join(dir, 'f.json');
      writeJsonFileAtomic(path, {});
      const files = readdirSync(dir);
      expect(files).toEqual(['f.json']);
    });
  });

  // ---- AccountConfigService: a1 payload 落盘 ----

  describe('AccountConfigService.setA1Payload', () => {
    function svc(): { s: AccountConfigService; dir: string } {
      const dir = tmpDir();
      const session = {
        context: { uin: '12345', dbKey: 'k', algos: {} },
      } as unknown as ConstructorParameters<typeof AccountConfigService>[0];
      const s = new AccountConfigService(session, dir);
      // save() 先 seed 出记录，后续 patch 才有落点。
      s.save({ dataDir: '/tmp/data-12345' });
      return { s, dir };
    }

    it('setA1Payload 写进账号配置且可读回', () => {
      const { s } = svc();
      s.setA1Payload('deadbeef');
      expect(s.getRecord()?.a1Payload).toBe('deadbeef');
    });

    it('重新保存账号时清理旧媒体关联字段，保留其余账号配置', () => {
      const { s, dir } = svc();
      const record = s.getRecord()!;
      const path = join(dir, 'config', 'accounts', `${record.configId}.json`);
      writeFileSync(
        path,
        JSON.stringify({
          ...record,
          nativeMediaDir: '/synthetic/live',
          nativeMediaEnabled: true,
          a1Payload: 'preserved',
        }),
      );
      s.save({ dataDir: '/tmp/data-12345', static: true });
      expect(s.getRecord()).not.toHaveProperty('nativeMediaDir');
      expect(s.getRecord()).not.toHaveProperty('nativeMediaEnabled');
      expect(s.getRecord()?.a1Payload).toBe('preserved');
    });

    it('通知已读按类别保存，重建服务后仍保留且不覆盖账号其他配置', () => {
      const { s, dir } = svc();
      s.setA1Payload('deadbeef');
      s.setNoticeSeen('friend', { seen: ['buddy-request:u_peer:100'], readThrough: 100 });
      const group = {
        seen: ['group-notify:123:u_peer:200'],
        readThrough: 200,
        qqGroupRead: { normal: '200001', filtered: '190001' },
      };
      s.setNoticeSeen('group', group);
      const session = {
        context: { uin: '12345', dbKey: 'k', algos: {} },
      } as unknown as ConstructorParameters<typeof AccountConfigService>[0];
      const reopened = new AccountConfigService(session, dir);
      reopened.save({ dataDir: '/tmp/data-12345' });
      expect(reopened.getRecord()?.noticeSeen).toEqual({
        friend: { seen: ['buddy-request:u_peer:100'], readThrough: 100 },
        group,
      });
      expect(reopened.getRecord()?.a1Payload).toBe('deadbeef');
      reopened.save({ dataDir: '/tmp/other-source' });
      expect(reopened.getRecord()?.noticeSeen).toBeUndefined();
    });

    it('空串不写（没有可用 A1）', () => {
      const { s } = svc();
      s.setA1Payload('');
      expect(s.getRecord()?.a1Payload).toBeUndefined();
    });

    it('重复值不重写（保留原记录）', () => {
      const { s } = svc();
      s.setA1Payload('aa');
      const first = s.getRecord();
      s.setA1Payload('aa');
      expect(s.getRecord()).toEqual(first);
    });
    it('完整备份根单独保存，旧数据库目录主键不变', () => {
      const { s } = svc();
      const dataDir = '/backup/12345/nt_qq/nt_db';
      s.save({ dataDir, static: true, backupAccountDir: '/backup/12345' });
      expect(s.getRecord()).toMatchObject({
        configId: accountConfigId('12345', dataDir),
        dataDir,
        backupAccountDir: '/backup/12345',
        static: true,
      });
    });
  });
});

describe('user_config_options', () => {
  it('单字段设置与整份快照隔离调用方修改，并在保存和重载后读到新值', () => {
    const f = configFixture({ settings: { realtimeEnabled: true } });
    const snapshot = f.service.getSettings();
    const originalOrder = snapshot.contactCard.order.slice();
    snapshot.contactCard.order.length = 0;
    f.service.getSetting('contactCard').order.length = 0;
    expect(f.service.getSetting('contactCard').order).toEqual(originalOrder);
    expect(f.service.getSetting('realtimeEnabled')).toBe(true);
    f.service.setSettings({ realtimeEnabled: false });
    expect(f.service.getSetting('realtimeEnabled')).toBe(false);
    f.open().setSettings({ realtimeEnabled: true });
    f.service.reload();
    expect(f.service.getSetting('realtimeEnabled')).toBe(true);
  });

  it('数据库体检并行数有默认值，保存后重开仍生效，非法值不覆盖设置', () => {
    const f = configFixture();
    expect(f.service.getSetting('databaseCheckupConcurrency')).toBe(2);
    f.service.setSettings({ databaseCheckupConcurrency: 5 });
    f.service.setSettings({ databaseCheckupConcurrency: 9 });
    expect(f.open().getSetting('databaseCheckupConcurrency')).toBe(5);
    expect(snapshotWeqSettings(f.open().getSettings())).toMatchObject({
      databaseCheckupConcurrency: 5,
    });
    expect(() => validateWeqAppSettings({ databaseCheckupConcurrency: 1.5 })).toThrow();
  });

  it('数据库修复默认只在深度修复时备份，保存后重开仍生效，备份拒绝非法值', () => {
    const f = configFixture();
    expect(f.service.getSetting('databaseRepairBackupMode')).toBe('deep');
    f.service.setSettings({ databaseRepairBackupMode: 'off' });
    const saved = f.open().getSettings();
    expect(saved.databaseRepairBackupMode).toBe('off');
    expect(snapshotWeqSettings(saved)).toMatchObject({ databaseRepairBackupMode: 'off' });
    expect(() => validateWeqAppSettings({ databaseRepairBackupMode: 'invalid' })).toThrow();
  });

  describe('自动检查更新频率', () => {
    it('旧配置默认 60 分钟，正数不设上限并随备份保留', () => {
      const f = configFixture();
      expect(f.service.getSettings().updateCheckIntervalMinutes).toBe(
        DEFAULT_UPDATE_CHECK_INTERVAL_MINUTES,
      );
      for (const minutes of [-1, 0.5, 100_000, Number.MAX_VALUE]) {
        f.service.setSettings({ updateCheckIntervalMinutes: minutes });
        f.service.setSettings({ preferCdn: false });
        const saved = f.open().getSettings();
        expect(saved.updateCheckIntervalMinutes).toBe(minutes);
        const backup = snapshotWeqSettings(saved);
        expect(backup.updateCheckIntervalMinutes).toBe(minutes);
        expect(() => validateWeqAppSettings(backup)).not.toThrow();
      }
    });
    it.each([0, -2, -0.5, NaN, Infinity, '60', null])(
      '无效值 %s 不覆盖配置且备份拒绝导入',
      (value) => {
        const f = configFixture({ settings: { updateCheckIntervalMinutes: value } });
        expect(f.service.getSettings().updateCheckIntervalMinutes).toBe(
          DEFAULT_UPDATE_CHECK_INTERVAL_MINUTES,
        );
        f.service.setSettings({ updateCheckIntervalMinutes: 120 });
        f.service.setSettings(JSON.parse(JSON.stringify({ updateCheckIntervalMinutes: value })));
        expect(f.open().getSettings().updateCheckIntervalMinutes).toBe(120);
        expect(() => validateWeqAppSettings({ updateCheckIntervalMinutes: value })).toThrow(
          'settings.updateCheckIntervalMinutes',
        );
      },
    );
  });

  it('增强包备份保留已选包，旧总开关可读，损坏的包列表校验失败', () => {
    const f = configFixture();
    f.service.setSettings({ enhancementUpdates: { autoCheck: false, autoUpdatePacks: ['dress'] } });
    const backup = snapshotWeqSettings(f.open().getSettings());
    expect(backup.enhancementUpdates).toEqual({ autoCheck: false, autoUpdatePacks: ['dress'] });
    expect(() => validateWeqAppSettings(backup)).not.toThrow();
    expect(() =>
      validateWeqAppSettings({ enhancementUpdates: { autoInstall: true } }),
    ).not.toThrow();
    expect(() => validateWeqAppSettings({ enhancementUpdates: { autoUpdatePacks: [42] } })).toThrow(
      'settings.enhancementUpdates.autoUpdatePacks',
    );
  });

  describe('测试版更新偏好', () => {
    it('默认关闭，独立保存且重开后保留', () => {
      const f = configFixture();
      expect(f.service.getSettings().updateCheckPrerelease).toBe(false);
      f.service.setSettings({ updateCheckPrerelease: true });
      f.service.setSettings({ preferCdn: false });
      expect(f.open().getSettings().updateCheckPrerelease).toBe(true);
      expect(snapshotWeqSettings(f.open().getSettings()).updateCheckPrerelease).toBe(true);
      f.service.setSettings({ updateCheckPrerelease: false });
      expect(f.open().getSettings().updateCheckPrerelease).toBe(false);
    });
  });

  describe('导出识别并发设置', () => {
    it('全局 OCR 筛图默认关闭，开启不改变模型，重开与备份保留', () => {
      const f = configFixture();
      expect(f.service.getSettings().ocr.prefilterEnabled).toBe(false);
      f.service.setSettings({ modelResources: { filter: 'filter-model' } });
      f.service.setSettings({ ocr: { prefilterEnabled: true } });
      f.service.setSettings({ ocr: { onlineConcurrency: 8 } });
      const settings = f.open().getSettings();
      expect(settings.ocr.prefilterEnabled).toBe(true);
      expect(settings.modelResources.filter).toBe('filter-model');
      const backup = snapshotWeqSettings(settings);
      expect(backup.ocr.prefilterEnabled).toBe(true);
      expect(() => validateWeqAppSettings(backup)).not.toThrow();
      expect(() => validateWeqAppSettings({ ocr: { prefilterEnabled: 'false' } })).toThrow(
        'settings.ocr.prefilterEnabled',
      );
    });

    it('旧配置使用默认并发，独立修改、备份和重开后保留', () => {
      const f = configFixture();
      expect(f.service.getSettings().ocr.onlineConcurrency).toBe(
        DEFAULT_APP_SETTINGS.ocr.onlineConcurrency,
      );
      expect(f.service.getSettings().voiceTranscribe.onlineConcurrency).toBe(
        DEFAULT_APP_SETTINGS.voiceTranscribe.onlineConcurrency,
      );
      f.service.setSettings({ ocr: { onlineConcurrency: 8 } });
      f.service.setSettings({ voiceTranscribe: { onlineConcurrency: 3 } });
      f.service.setSettings({ preferCdn: false });
      const settings = f.open().getSettings();
      expect(settings.ocr.onlineConcurrency).toBe(8);
      expect(settings.voiceTranscribe.onlineConcurrency).toBe(3);
      const backup = snapshotWeqSettings(settings);
      expect(backup.voiceTranscribe.onlineConcurrency).toBe(3);
      expect(() => validateWeqAppSettings(backup)).not.toThrow();
    });

    it.each([0, 33, 1.5, '8', null])('非法并发 %s 不覆盖有效配置', (value) => {
      const f = configFixture({ settings: { ocr: { onlineConcurrency: value } } });
      expect(f.service.getSettings().ocr.onlineConcurrency).toBe(
        DEFAULT_APP_SETTINGS.ocr.onlineConcurrency,
      );
      f.service.setSettings({ ocr: { onlineConcurrency: 7 } });
      f.service.setSettings(JSON.parse(JSON.stringify({ ocr: { onlineConcurrency: value } })));
      expect(f.open().getSettings().ocr.onlineConcurrency).toBe(7);
    });

    it('默认自动补取 OCR 原图；显式关闭后可读回并随设置备份', () => {
      const f = configFixture({ settings: { ocr: { prefilterEnabled: false } } });
      expect(f.service.getSettings().ocr.autoDownloadOriginal).toBe(true);
      f.service.setSettings({ ocr: { autoDownloadOriginal: false } });
      f.service.setSettings({ ocr: { onlineConcurrency: 8 } });
      const backup = snapshotWeqSettings(f.open().getSettings());
      expect(backup.ocr).toMatchObject({ autoDownloadOriginal: false, prefilterEnabled: false });
      expect(() => validateWeqAppSettings(backup)).not.toThrow();
    });

    it('图片自动 OCR 分层配置、按账号指定会话与备份校验正确工作', () => {
      const f = configFixture();
      expect(f.service.getSettings().ocr).toMatchObject({
        autoMode: 'cached',
        autoIncludeStickers: false,
        autoReceivedTargets: [],
      });

      f.service.setSettings({ ocr: { autoMode: 'cached', autoIncludeStickers: true } });
      f.service.setAutoOcrReceivedTargetsForAccount('10001', 'cfg-a', [
        {
          accountUin: '10001',
          accountConfigId: 'cfg-a',
          kind: 'group',
          id: '90001',
          name: '测试群',
        },
      ]);
      f.service.setAutoOcrReceivedTargetsForAccount('10002', 'cfg-b', [
        { accountUin: '10002', accountConfigId: 'cfg-b', kind: 'c2c', id: 'u_peer', name: '好友' },
      ]);
      // 更新账号 A 时不覆盖账号 B。
      f.service.setAutoOcrReceivedTargetsForAccount('10001', 'cfg-a', []);

      const reopened = f.open().getSettings();
      expect(reopened.ocr.autoMode).toBe('cached');
      expect(reopened.ocr.autoIncludeStickers).toBe(true);
      expect(reopened.ocr.autoReceivedTargets).toEqual([
        { accountUin: '10002', accountConfigId: 'cfg-b', kind: 'c2c', id: 'u_peer', name: '好友' },
      ]);

      const backup = snapshotWeqSettings(reopened);
      expect(() => validateWeqAppSettings(backup)).not.toThrow();
      expect(() => validateWeqAppSettings({ ocr: { autoMode: 'always' } })).toThrow(
        'settings.ocr.autoMode',
      );
      expect(() => validateWeqAppSettings({ ocr: { autoIncludeStickers: 'yes' } })).toThrow(
        'settings.ocr.autoIncludeStickers',
      );
      expect(() =>
        validateWeqAppSettings({
          ocr: {
            autoReceivedTargets: [{ accountUin: '10001', kind: 'group', id: '1', name: 'a' }],
          },
        }),
      ).toThrow('settings.ocr.autoReceivedTargets[0]');
    });
  });

  describe('通知偏好', () => {
    function fixture(settings = {}) {
      const f = configFixture({ settings });
      return { service: f.service, reopen: f.open };
    }

    describe('通知停留时长配置', () => {
      it('旧配置默认成功三秒、失败不自动关闭、消息六秒自动关闭', () => {
        expect(DEFAULT_TOAST_DURATIONS).toEqual({
          successSeconds: 3,
          failureSeconds: -1,
          messageSeconds: 6,
        });
        expect(fixture().service.getSettings().toastDurations).toEqual(DEFAULT_TOAST_DURATIONS);
      });
      it('三类设置独立保存，重启与修改其他偏好后仍然保留', () => {
        const f = fixture();
        f.service.setSettings({ toastDurations: { successSeconds: 6 } });
        f.service.setSettings({ toastDurations: { failureSeconds: 10 } });
        f.service.setSettings({ toastDurations: { messageSeconds: 12 } });
        f.service.setSettings({ showMessageTime: 'always' });
        expect(f.reopen().getSettings()).toMatchObject({
          toastDurations: { successSeconds: 6, failureSeconds: 10, messageSeconds: 12 },
          showMessageTime: 'always',
        });
        f.service.setSettings({ toastDurations: { successSeconds: -1 } });
        expect(f.reopen().getSettings().toastDurations).toEqual({
          successSeconds: -1,
          failureSeconds: 10,
          messageSeconds: 12,
        });
      });
      it.each([0, -2, 1.5, NaN, Infinity, MAX_TOAST_DURATION_SECONDS + 1, '3', null])(
        '拒绝非法时长 %s，不覆盖有效偏好',
        (value) => {
          expect(isToastDuration(value)).toBe(false);
          const f = fixture({ toastDurations: { successSeconds: value, failureSeconds: 8 } });
          expect(f.service.getSettings().toastDurations).toMatchObject({
            successSeconds: 3,
            failureSeconds: 8,
          });
          f.service.setSettings({ toastDurations: { successSeconds: 7 } });
          f.service.setSettings(
            JSON.parse(JSON.stringify({ toastDurations: { successSeconds: value } })),
          );
          expect(f.reopen().getSettings().toastDurations).toMatchObject({
            successSeconds: 7,
            failureSeconds: 8,
          });
        },
      );
    });
  });

  describe('个性主页', () => {
    it('旧配置默认同时展示标签、问候语和一言，独立保存后重开保留', () => {
      const { platform, service: config } = configFixture({ settings: { preferCdn: true } });
      expect(config.getSettings().home).toEqual(DEFAULT_HOME_SETTINGS);
      config.setSettings({
        home: {
          ...DEFAULT_HOME_SETTINGS,
          preferQqShow: false,
          showTags: false,
          blockedWords: [' ABC ', 'abc', '', '剧透'],
        },
      });
      config.setSettings({ preferCdn: false });
      expect(new UserConfigService(platform).getSettings().home).toEqual({
        ...DEFAULT_HOME_SETTINGS,
        preferQqShow: false,
        showTags: false,
        blockedWords: ['ABC', '剧透'],
      });
    });

    it('损坏或缺少的字段回落默认值，不把 false 吞掉', () => {
      expect(
        normalizeHomeSettings({
          showHome: 'false',
          preferQqShow: 'false',
          showGreeting: false,
          showTags: 'false',
          blockedWords: [42, '  '],
        }),
      ).toEqual({
        ...DEFAULT_HOME_SETTINGS,
        showGreeting: false,
      });
      expect(normalizeHomeSettings({ showHome: false }).showHome).toBe(false);
      expect(resolveEffectiveStartupPage('home', { showHome: false })).toBe('messages');
      expect(resolveEffectiveStartupPage('home', { showHome: true })).toBe('home');
      expect(resolveEffectiveStartupPage('last', { showHome: false })).toBe('last');
    });

    it('主页偏好随全局设置备份，屏蔽词数组可校验并拒绝损坏数据', () => {
      const backup = snapshotWeqSettings({
        ...DEFAULT_APP_SETTINGS,
        home: {
          ...DEFAULT_HOME_SETTINGS,
          showHome: false,
          preferQqShow: false,
          blockedWords: ['剧透'],
        },
      });
      expect(backup.home.blockedWords).toEqual(['剧透']);
      expect(backup.home.showHome).toBe(false);
      expect(backup.home.preferQqShow).toBe(false);
      expect(() => validateWeqAppSettings(backup)).not.toThrow();
      for (const home of [
        { blockedWords: [42] },
        { showHome: 'false' },
        { showTags: 'false' },
        { preferQqShow: 'false' },
        { blockedWords: ['x'.repeat(201)] },
      ])
        expect(() => validateWeqAppSettings({ home })).toThrow('settings.home');
    });
  });

  describe('正在输入状态', () => {
    it('默认不发送；发送范围与按账号、数据源、会话的名单持久保存', () => {
      const { platform, service: config } = configFixture({ settings: { preferCdn: true } });
      expect(config.getSettings().typingStatus).toEqual({ mode: 'off', allowed: [] });
      const target = {
        accountUin: '10001',
        accountConfigId: 'source-a',
        uid: 'u_friend',
        name: '好友',
      };
      config.setTypingStatusMode('selected');
      config.setTypingStatusAllowed([
        target,
        { ...target, uid: 'u_other', name: '另一个' },
        { ...target, accountUin: '10002' },
        { ...target, accountConfigId: 'source-b' },
        // 重复条目只保留第一条。
        target,
      ]);
      expect(config.getSettings().typingStatus.allowed).toHaveLength(4);
      const reopened = new UserConfigService(platform);
      expect(reopened.getSettings().typingStatus).toEqual({
        mode: 'selected',
        allowed: [
          target,
          { ...target, uid: 'u_other', name: '另一个' },
          { ...target, accountUin: '10002' },
          { ...target, accountConfigId: 'source-b' },
        ],
      });
      reopened.setTypingStatusMode('all');
      reopened.setSettings({ showMessageTime: 'always' });
      const final = new UserConfigService(platform).getSettings();
      expect(final.typingStatus.mode).toBe('all');
      expect(final.typingStatus.allowed).toHaveLength(4);
      expect(final.preferCdn).toBe(true);
    });

    it('旧版隐藏名单与特例配置的语义相反，统一回落为默认不发送', () => {
      const legacy = configFixture({
        settings: {
          typingStatus: {
            defaultEnabled: false,
            overrides: [{ accountUin: '1', accountConfigId: 'a', uid: 'u_x', enabled: true }],
          },
        },
      });
      expect(legacy.service.getSettings().typingStatus).toEqual({ mode: 'off', allowed: [] });

      const hidden = configFixture({
        settings: {
          typingStatus: {
            mode: 'all',
            hidden: [{ accountUin: '1', accountConfigId: 'a', uid: 'u_x', name: '好友' }],
          },
        },
      });
      expect(hidden.service.getSettings().typingStatus).toEqual({ mode: 'off', allowed: [] });

      const broken = configFixture({
        settings: {
          typingStatus: { mode: 'nonsense', allowed: [null, {}, { uid: 'u_y' }] },
        },
      });
      expect(broken.service.getSettings().typingStatus).toEqual({ mode: 'off', allowed: [] });
    });
  });

  describe('附加提示旧配置', () => {
    describe('suppressAttachHint 的旧键（suppressPtraceHint）兼容', () => {
      it('旧配置里勾过「不再提醒」→ 读到 true，不被静默重置', () => {
        const settings = configFixture({
          settings: { suppressPtraceHint: true, preferCdn: true },
        }).service.getSettings();
        expect(settings.suppressAttachHint).toBe(true);
        expect(settings.preferCdn).toBe(true); // 相邻偏好没被弄丢
      });

      it('旧配置没勾过 → 默认仍是「会提醒」', () => {
        expect(
          configFixture({ settings: { preferCdn: true } }).service.getSettings().suppressAttachHint,
        ).toBe(false);
      });

      it('新旧键同时存在 → 新键优先', () => {
        expect(
          configFixture({
            settings: { suppressAttachHint: false, suppressPtraceHint: true },
          }).service.getSettings().suppressAttachHint,
        ).toBe(false);
      });

      it('新版里写一次 → 落盘新键，重启后仍然生效', () => {
        const f = configFixture();
        f.service.setSettings({ suppressAttachHint: true });
        expect(f.open().getSettings().suppressAttachHint).toBe(true);
      });
    });
  });

  it.each([
    [false, false, 'local'],
    [false, true, 'local'],
    [true, false, 'online'],
    [true, true, 'complete'],
  ] as const)('迁移旧在线能力 %s 与代理 %s 后保存档位 %s', (online, proxy, mode) => {
    const f = configFixture({
      welcomePolicyVersion: WELCOME_POLICY_VERSION,
      settings: { autoAttachQq: online },
    });
    f.service.setSettings({ preferCdn: false });
    f.service.migrateQqCapabilityMode(proxy);
    const reopened = f.open();
    expect(reopened.getSetting('qqCapabilityMode')).toBe(mode);
    expect(reopened.getSetting('autoAttachQq')).toBe(online);
    reopened.setSettings({ qqCapabilityMode: 'read-only' });
    reopened.migrateQqCapabilityMode(true);
    expect(f.open().getSetting('qqCapabilityMode')).toBe('read-only');
  });

  it('新配置、已开启在线能力的旧配置及错误类型都不会自动更新装扮，明确选择才生效', () => {
    expect(DEFAULT_APP_SETTINGS.profileDecorationsAutoRefresh).toBe(false);
    for (const raw of [undefined, false, 1, 'true']) {
      const f = configFixture({
        settings: { qqCapabilityMode: 'complete', profileDecorationsAutoRefresh: raw },
      });
      expect(f.service.getSetting('profileDecorationsAutoRefresh')).toBe(false);
      expect(f.service.getSetting('autoAttachQq')).toBe(true);
      f.service.setSettings({ profileDecorationsAutoRefresh: true });
      f.service.setSettings({ preferCdn: false });
      expect(f.open().getSetting('profileDecorationsAutoRefresh')).toBe(true);
      f.service.setSettings({ profileDecorationsAutoRefresh: false });
      expect(f.open().getSetting('profileDecorationsAutoRefresh')).toBe(false);
      expect(f.open().getSetting('qqCapabilityMode')).toBe('complete');
    }
  });
});

describe('user_config_preferences', () => {
  it('账号窗口在共享配置中接续不同字段的写入并收到外部更新', async () => {
    const { platform } = fixture({ settings: { home: { showGreeting: true, showTags: true } } });
    const a = new UserConfigService(platform, true);
    const b = new UserConfigService(platform, true);
    const stop = a.watchSharedSettings();
    try {
      a.getSettings();
      b.getSettings();
      a.setSettings({ home: { showGreeting: false } });
      b.setSettings({ home: { showTags: false } });
      await expect
        .poll(() => a.getSettings().home)
        .toMatchObject({
          showGreeting: false,
          showTags: false,
        });
    } finally {
      stop();
    }
  });

  it('桌面与 Remote 的图片加载来源分别持久化，手机直取默认开启', () => {
    const f = fixture({ settings: { preferCdn: true } });
    expect(f.open().getSettings()).toMatchObject({ preferCdn: true, preferRemoteCdn: true });
    f.service.setSettings({ preferRemoteCdn: false });
    expect(f.open().getSettings()).toMatchObject({ preferCdn: true, preferRemoteCdn: false });
    f.service.setSettings({ preferRemoteCdn: true });
    f.service.setSettings({ preferCdn: false });
    const settings = f.open().getSettings();
    expect(settings).toMatchObject({ preferCdn: false, preferRemoteCdn: true });
    const snapshot = snapshotWeqSettings(settings);
    expect(() => validateWeqAppSettings(snapshot)).not.toThrow();
    expect(snapshot).toMatchObject({ preferCdn: false, preferRemoteCdn: true });
  });

  describe('QQ 秀分钟缓存配置', () => {
    it.each([
      [{}, 5],
      [{ qqShowCacheDays: 14 }, 5],
      [{ qqShowCacheDays: 2 }, 2880],
      [{ qqShowCacheDays: 14, qqShowCacheMinutes: 8 }, 8],
      [{ qqShowCacheMinutes: 0 }, 5],
      [{ qqShowCacheMinutes: 525601 }, 5],
    ])('迁移旧默认、保留自定义值并拒绝越界：%j', (settings, expected) => {
      const f = fixture({ settings });
      expect(f.open().getSettings().qqShowCacheMinutes).toBe(expected);
      f.service.setSettings({ qqShowCacheMinutes: 3 });
      expect(f.open().getSettings().qqShowCacheMinutes).toBe(3);
      f.service.setSettings({ qqShowCacheMinutes: 0 });
      expect(f.open().getSettings().qqShowCacheMinutes).toBe(3);
    });

    it('旧备份仍可验证与恢复，分钟设置可往返保存', () => {
      const f = fixture();
      expect(() => validateWeqAppSettings({ qqShowCacheDays: 14 })).not.toThrow();
      f.service.setSettings({ qqShowCacheMinutes: 20 });
      f.service.setSettings({ qqShowCacheDays: 14 });
      expect(f.open().getSettings().qqShowCacheMinutes).toBe(5);
      f.service.setSettings({ qqShowCacheMinutes: 1 });
      const snapshot = snapshotWeqSettings(f.open().getSettings());
      expect(() => validateWeqAppSettings(snapshot)).not.toThrow();
      const restored = fixture();
      restored.service.setSettings(snapshot);
      expect(restored.open().getSettings().qqShowCacheMinutes).toBe(1);
    });
  });

  describe('聊天阅读偏好', () => {
    it.each([
      [{}, true],
      [{ restrictedModeIndicatorEnabled: false }, false],
      [{ restrictedModeIndicatorEnabled: true, qqProxyIndicatorEnabled: false }, false],
      [{ restrictedModeIndicatorEnabled: false, qqStatusIndicatorEnabled: true }, true],
    ])('窗口提示合并旧偏好，已保存的新值优先：%j', (settings, expected) => {
      const f = fixture({ settings });
      expect(f.open().getSettings().qqStatusIndicatorEnabled).toBe(expected);
      f.service.setSettings({ restrictedModeBannerEnabled: false });
      expect(f.open().getSettings().qqStatusIndicatorEnabled).toBe(expected);
      f.service.setSettings({ qqStatusIndicatorEnabled: !expected });
      const snapshot = snapshotWeqSettings(f.open().getSettings());
      expect(snapshot.qqStatusIndicatorEnabled).toBe(!expected);
      expect(snapshot).not.toHaveProperty('restrictedModeIndicatorEnabled');
      expect(snapshot).not.toHaveProperty('qqProxyIndicatorEnabled');
      expect(() => validateWeqAppSettings(snapshot)).not.toThrow();
      expect(() => validateWeqAppSettings({ qqStatusIndicatorEnabled: 'false' })).toThrow();
    });
    it('受限横幅默认开启，旧配置兼容，持久化与备份恢复保留独立偏好', () => {
      const f = fixture();
      expect(f.open().getSettings().restrictedModeBannerEnabled).toBe(true);
      f.service.setSettings({ restrictedModeBannerEnabled: false });
      expect(f.open().getSettings().restrictedModeBannerEnabled).toBe(false);
      const snapshot = snapshotWeqSettings(f.open().getSettings());
      expect(snapshot.restrictedModeBannerEnabled).toBe(false);
      expect(() => validateWeqAppSettings(snapshot)).not.toThrow();
      const { restrictedModeBannerEnabled: _banner, ...legacy } = snapshot;
      expect(() => validateWeqAppSettings(legacy)).not.toThrow();
      expect(() => validateWeqAppSettings({ restrictedModeBannerEnabled: 'false' })).toThrow();
      f.service.setSettings({ showMessageTime: 'always' });
      expect(f.open().getSettings().restrictedModeBannerEnabled).toBe(false);
      const restored = fixture();
      restored.service.setSettings(snapshot);
      expect(restored.open().getSettings().restrictedModeBannerEnabled).toBe(false);
    });
  });

  describe('消息汇总红点', () => {
    it('联系人未读数默认开启，独立持久保存', () => {
      const { platform, service } = fixture();
      expect(service.getSettings().showContactUnreadCount).toBe(
        DEFAULT_APP_SETTINGS.showContactUnreadCount,
      );
      expect(DEFAULT_APP_SETTINGS.showContactUnreadCount).toBe(true);
      service.setSettings({ showContactUnreadCount: false });
      expect(new UserConfigService(platform).getSettings()).toMatchObject({
        showContactUnreadCount: false,
        showMessageUnreadBadge: true,
      });
      service.setSettings({ showContactUnreadCount: true });
      expect(new UserConfigService(platform).getSettings().showContactUnreadCount).toBe(true);
    });
    it('汇总红点默认开启，关闭后重启保留，实时监听独立设置', () => {
      const { platform, service } = fixture({
        settings: { realtimeEnabled: true },
      });
      expect(service.getSettings().showMessageUnreadBadge).toBe(
        DEFAULT_APP_SETTINGS.showMessageUnreadBadge,
      );
      expect(DEFAULT_APP_SETTINGS.showMessageUnreadBadge).toBe(true);
      service.setSettings({ showMessageUnreadBadge: false });
      const reopened = new UserConfigService(platform);
      expect(reopened.getSettings()).toMatchObject({
        showMessageUnreadBadge: false,
        realtimeEnabled: true,
      });
      reopened.setSettings({ showMessageTime: 'always' });
      expect(new UserConfigService(platform).getSettings().showMessageUnreadBadge).toBe(false);
      reopened.setSettings({ showMessageUnreadBadge: true });
      expect(new UserConfigService(platform).getSettings().showMessageUnreadBadge).toBe(true);
    });
  });

  describe('阅读与群助手', () => {
    it('阅读与群助手偏好兼容旧配置，独立保存并在重开后保留', () => {
      const { platform, service: config } = fixture({ settings: { showMessageTime: true } });
      const defaults = {
        readFromFirstUnread: false,
        autoFollowLatestMessages: true,
        jumpToLatestAfterSend: true,
        showScrollToBottomButton: true,
        showGroupAssistantMessageCount: false,
      };
      expect(DEFAULT_APP_SETTINGS).toMatchObject(defaults);
      expect(config.getSettings()).toMatchObject({ ...defaults, showMessageTime: 'always' });
      config.setSettings({ readFromFirstUnread: true });
      config.setSettings({ autoFollowLatestMessages: false });
      config.setSettings({ jumpToLatestAfterSend: false });
      config.setSettings({ showScrollToBottomButton: false });
      config.setSettings({ showGroupAssistantMessageCount: true });
      config.setSettings({ showMessageTime: 'off' });
      expect(new UserConfigService(platform).getSettings()).toMatchObject({
        readFromFirstUnread: true,
        autoFollowLatestMessages: false,
        jumpToLatestAfterSend: false,
        showScrollToBottomButton: false,
        showGroupAssistantMessageCount: true,
        showMessageTime: 'off',
      });
      config.setSettings(defaults);
      expect(new UserConfigService(platform).getSettings()).toMatchObject(defaults);
    });
  });

  describe('输入框个性字体', () => {
    it('删除群聊选款后回到默认字体，重开时保留偏好及其他字体', () => {
      const f = fixture();
      f.service.setSettings({
        composerFont: { choice: 8915, size: 'huge' },
        defaultMessageFont: 'plain',
        sharedPreferences: {
          dress: {
            localAppearanceVersion: 1,
            activeFont: 8915,
            installedFonts: [8915, 8920],
            fontMeta: { 8915: { name: '选用字体' }, 8920: { name: '另一款字体' } },
          },
        },
      });
      expect(f.service.removeComposerFont(8915)).toEqual({ choice: 'default', size: 'huge' });
      const reopened = f.open();
      expect(reopened.getSetting('composerFont')).toEqual({ choice: 'default', size: 'huge' });
      expect(reopened.getSetting('defaultMessageFont')).toBe('plain');
      expect(reopened.getSharedPreference('dress')).toMatchObject({
        activeFont: 0,
        installedFonts: [8920],
      });
      expect(reopened.getSharedPreference('dress').fontMeta).toEqual({
        8920: { name: '另一款字体' },
      });
    });

    it('迁移旧发送开关，重开和还原备份都保留默认偏好和全局群聊选款', () => {
      const f = fixture({ settings: { sendWithQqFont: false, sendWithDressFont: true } });
      expect(f.open().getSetting('composerFont')).toEqual({ choice: 'legacy-dress', size: 'none' });
      const old = { sendWithQqFont: false };
      expect(() => validateWeqAppSettings(old)).not.toThrow();
      expect(f.service.setSettings(old)).toMatchObject({
        composerFont: { choice: 'default' },
        defaultMessageFont: 'plain',
      });
      f.service.setSettings({ composerFont: { choice: 8915 } });
      f.service.setSettings({ composerFont: { size: 'mixed' } });
      const settings = f.open().getSettings();
      expect(settings).toMatchObject({
        composerFont: { choice: 8915, size: 'mixed' },
        defaultMessageFont: 'plain',
      });
      const backup = snapshotWeqSettings(settings);
      expect(() => validateWeqAppSettings(backup)).not.toThrow();
      expect(() => validateWeqAppSettings({ composerFont: { choice: 65536 } })).toThrow();
      expect(() => validateWeqAppSettings({ composerFont: { size: 'both' } })).toThrow();
      expect(() => validateWeqAppSettings({ defaultMessageFont: 'unknown' })).toThrow();
      expect(fixture().service.setSettings(backup)).toMatchObject({
        composerFont: settings.composerFont,
        defaultMessageFont: settings.defaultMessageFont,
      });
    });

    it('默认使用账号字体，迁移旧账号字体偏好，群聊恢复默认时保留该偏好', () => {
      expect(fixture().service.getSetting('defaultMessageFont')).toBe('account');
      const f = fixture({
        settings: { composerFont: { choice: 8915, send: false, preview: true } },
      });
      expect(f.service.getSettings()).toMatchObject({
        composerFont: { choice: 8915 },
        defaultMessageFont: 'plain',
      });
      f.service.setSettings({ composerFont: { choice: 'default' } });
      expect(f.open().getSettings()).toMatchObject({
        composerFont: { choice: 'default' },
        defaultMessageFont: 'plain',
      });
    });
  });

  describe('开机启动', () => {
    describe('自启显示窗口偏好', () => {
      it('新配置及缺少字段的旧配置默认关闭', () => {
        const f = fixture();
        expect(f.open().getSettings().showWindowOnAutostart).toBe(false);
        f.write({ settings: { preferCdn: true } });
        const settings = f.open().getSettings();
        expect(settings.showWindowOnAutostart).toBe(false);
        expect(settings.preferCdn).toBe(true);
      });
      it('修改可持久化，写入其他设置不丢失，关闭后重开仍关闭', () => {
        const f = fixture();
        f.open().setSettings({ showWindowOnAutostart: true });
        expect(f.open().getSettings().showWindowOnAutostart).toBe(true);
        f.open().setSettings({ windowCloseBehavior: 'tray' });
        expect(f.open().getSettings().showWindowOnAutostart).toBe(true);
        f.open().setSettings({ showWindowOnAutostart: false });
        expect(f.open().getSettings().showWindowOnAutostart).toBe(false);
        expect(f.open().getSettings().windowCloseBehavior).toBe('tray');
      });
      it('通用设置备份包含该偏好，旧备份缺字段仍有效，拒绝非布尔值', () => {
        const f = fixture();
        f.open().setSettings({ showWindowOnAutostart: true });
        const snapshot = snapshotWeqSettings(f.open().getSettings());
        expect(snapshot.showWindowOnAutostart).toBe(true);
        expect(() => validateWeqAppSettings(snapshot)).not.toThrow();
        const { showWindowOnAutostart: _show, ...legacy } = snapshot;
        expect(() => validateWeqAppSettings(legacy)).not.toThrow();
        for (const value of ['true', 1, null])
          expect(() => validateWeqAppSettings({ showWindowOnAutostart: value })).toThrow(
            '字段无效',
          );
        const restored = fixture();
        restored.open().setSettings(snapshot);
        expect(restored.open().getSettings().showWindowOnAutostart).toBe(true);
      });
    });
  });

  describe('关闭窗口与退出提醒', () => {
    it('关闭按钮默认最小化到托盘；旧配置里写过的值保持不变', () => {
      expect(DEFAULT_APP_SETTINGS.windowCloseBehavior).toBe('tray');
      expect(fixture().service.getSettings().windowCloseBehavior).toBe('tray');
      // 从没写过该字段的旧配置跟着新默认走，这正是想要的效果。
      const legacy = fixture({ settings: { preferCdn: true } }).service.getSettings();
      expect(legacy.windowCloseBehavior).toBe('tray');
      // 明确选过「每次询问」的用户不该被新默认覆盖。
      const explicit = fixture({ settings: { windowCloseBehavior: 'ask' } }).service.getSettings();
      expect(explicit.windowCloseBehavior).toBe('ask');
      // 非法值回落到默认。
      expect(
        fixture({ settings: { windowCloseBehavior: 'hide' as never } }).service.getSettings()
          .windowCloseBehavior,
      ).toBe('tray');
    });

    it.each([undefined, false, true])('退出提醒旧字段只接受输入，不再输出或保存：%s', (value) => {
      const f = fixture({ settings: { quitConfirmSuppressed: value, preferCdn: true } });
      expect(DEFAULT_APP_SETTINGS).not.toHaveProperty('quitConfirmSuppressed');
      expect(f.service.getSettings()).not.toHaveProperty('quitConfirmSuppressed');
      const legacy = { quitConfirmSuppressed: value, showMessageTime: 'always' as const };
      if (value !== undefined) expect(() => validateWeqAppSettings(legacy)).not.toThrow();
      f.service.setSettings(legacy);
      const reloaded = new UserConfigService(f.platform).getSettings();
      expect(reloaded).not.toHaveProperty('quitConfirmSuppressed');
      expect(reloaded.preferCdn).toBe(true);
      expect(reloaded.showMessageTime).toBe('always');
      expect(
        JSON.parse(readFileSync(join(f.root, 'config.json'), 'utf8')).settings,
      ).not.toHaveProperty('quitConfirmSuppressed');
      const snapshot = snapshotWeqSettings(reloaded);
      expect(snapshot).not.toHaveProperty('quitConfirmSuppressed');
      expect(() => validateWeqAppSettings(snapshot)).not.toThrow();
      for (const invalid of ['true', 1, null])
        expect(() => validateWeqAppSettings({ quitConfirmSuppressed: invalid })).toThrow(
          '字段无效',
        );
      expect(() => validateWeqAppSettings({ unrecognizedRetiredFlag: true })).toThrow('字段无效');
    });
  });

  describe('导出保存策略', () => {
    it('旧目录字段不自动改成无人值守保存，非法模式不启用自动落盘', () => {
      const old = fixture({
        settings: { defaultExportDir: '/old', preferCdn: true },
      }).service.getSettings();
      expect(old.exportSaveMode).toBe(DEFAULT_APP_SETTINGS.exportSaveMode);
      expect(old.defaultExportDir).toBe('/old');
      expect(old.preferCdn).toBe(true);
      expect(
        fixture({ settings: { exportSaveMode: 'invalid' } }).service.getSettings().exportSaveMode,
      ).toBe(DEFAULT_APP_SETTINGS.exportSaveMode);
    });

    it('首次使用和旧稍后保存偏好均回到开始前询问，保留已有目录', () => {
      expect(DEFAULT_APP_SETTINGS.exportSaveMode).toBe('before');
      expect(fixture().service.getSettings().exportSaveMode).toBe(
        DEFAULT_APP_SETTINGS.exportSaveMode,
      );
      expect(
        fixture({
          settings: { exportSaveMode: 'after', defaultExportDir: '/legacy' },
        }).service.getSettings(),
      ).toMatchObject({ exportSaveMode: 'before', defaultExportDir: '/legacy' });
    });

    it('两种默认策略均持久化，修改无关设置不丢失保存策略和目录', () => {
      const f = fixture();
      for (const mode of ['preset', 'before'] as const) {
        f.service.setSettings({ exportSaveMode: mode, defaultExportDir: '/fixture' });
        f.service.setSettings({ showMessageTime: 'always' });
        const reloaded = new UserConfigService(f.platform).getSettings();
        expect(reloaded.exportSaveMode).toBe(mode);
        expect(reloaded.defaultExportDir).toBe('/fixture');
        expect(reloaded.showMessageTime).toBe('always');
      }
    });
  });
});
