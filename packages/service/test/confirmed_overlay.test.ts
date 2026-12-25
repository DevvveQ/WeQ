import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ConfirmedFieldOverlay,
  displayGroupName,
  groupOverlayKey,
  profileOverlayKey,
} from '../src';

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'weq-confirmed-overlay-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('displayGroupName', () => {
  it('prefers trimmed remark over name and groupName', () => {
    expect(displayGroupName({ name: '真实群名', remark: '  我的群备注  ' })).toBe('我的群备注');
    expect(displayGroupName({ groupName: '真实群名', remark: '   ' })).toBe('真实群名');
    expect(displayGroupName({ groupName: '', name: '', remark: '' }, '12345')).toBe('12345');
  });
});

describe('ConfirmedFieldOverlay', () => {
  it('persists confirmed values and auto-retires when local DB diverges from baseLocal', () => {
    const filePath = join(tempDir(), 'overlay.json');
    const overlay = new ConfirmedFieldOverlay({ filePath });
    const nameKey = groupOverlayKey('20001', 'name');
    const remarkKey = groupOverlayKey('20001', 'remark');

    expect(overlay.record(nameKey, '新群名', '旧群名', 'write')).toBe(true);
    expect(overlay.record(nameKey, '新群名', '旧群名', 'write')).toBe(false);
    expect(overlay.record(remarkKey, '', '旧群备注', 'write')).toBe(true);

    // 新实例读取持久化结果。
    const reloaded = new ConfirmedFieldOverlay({ filePath });
    expect(reloaded.apply(nameKey, '旧群名')).toBe('新群名');
    expect(reloaded.apply(remarkKey, '旧群备注')).toBe('');

    // 本机 QQ 库更新为其他值后自动失效让位。
    expect(reloaded.apply(nameKey, '第三方群名')).toBe('第三方群名');
    expect(reloaded.has(nameKey)).toBe(false);
    expect(reloaded.apply(remarkKey, '')).toBe('');
    expect(reloaded.has(remarkKey)).toBe(false);
  });

  it('migrates legacy remark-overrides JSON seamlessly', () => {
    const dir = tempDir();
    const legacyRemarkPath = join(dir, 'legacy.json');
    const filePath = join(dir, 'overlay.json');
    writeFileSync(
      legacyRemarkPath,
      JSON.stringify({ u_peer: { baseLocalRemark: '旧备注', remark: '新备注' } }),
      'utf-8',
    );

    const overlay = new ConfirmedFieldOverlay({ filePath, legacyRemarkPath });
    const key = profileOverlayKey('u_peer', 'remark');
    expect(overlay.apply(key, '旧备注')).toBe('新备注');

    // 写入任意新条目时落盘到新格式并移除旧文件。
    expect(overlay.record(groupOverlayKey('10001', 'name'), '新群名', '旧群名', 'gray-tip')).toBe(
      true,
    );
    const saved = JSON.parse(readFileSync(filePath, 'utf-8')) as Record<string, unknown>;
    expect(saved).toHaveProperty(key);
    expect(saved).toHaveProperty(groupOverlayKey('10001', 'name'));
  });

  it('does not overwrite or delete corrupt legacy remark file', () => {
    const dir = tempDir();
    const legacyRemarkPath = join(dir, 'corrupt-legacy.json');
    const filePath = join(dir, 'overlay.json');
    writeFileSync(legacyRemarkPath, '{broken json', 'utf-8');

    const overlay = new ConfirmedFieldOverlay({ filePath, legacyRemarkPath });
    overlay.record(groupOverlayKey('10001', 'name'), '新群名', '旧群名', 'write');
    expect(readFileSync(legacyRemarkPath, 'utf-8')).toBe('{broken json');
  });

  it('ignores older gray-tip entries when a newer confirmed value exists', () => {
    const overlay = new ConfirmedFieldOverlay();
    const key = groupOverlayKey('20001', 'name');
    expect(overlay.record(key, '最新群名', '旧群名', 'cloud', 2000)).toBe(true);
    expect(overlay.record(key, '迟到灰条群名', '旧群名', 'gray-tip', 1000)).toBe(false);
    expect(overlay.apply(key, '旧群名')).toBe('最新群名');
  });
});
