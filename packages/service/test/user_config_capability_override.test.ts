import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { UserConfigService } from '../src/bootstrap/user_config';
import { configFixture } from './support/user_config';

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
