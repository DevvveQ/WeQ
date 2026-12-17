import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { OnlineStatusService } from '../src/account/online_status';
import {
  fallbackOnlineStatusCatalog,
  fallbackOnlineStatusIconUrl,
  iconFileForUrl,
  parseOnlineStatusCatalog,
  readOnlineStatusCatalog,
} from '../src/account/online_status_catalog';

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'weq-online-status-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function writeConfig(root: string, uin: string, file: string, payload: unknown) {
  const dir = join(root, 'UnitedConfig', uin, '100952');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, file), typeof payload === 'string' ? payload : JSON.stringify(payload));
}

it('随包回退目录覆盖官方配置里的状态标题与图标并拒绝危险文件名', () => {
  const catalog = fallbackOnlineStatusCatalog();
  expect(catalog.entries.length).toBeGreaterThan(30);
  expect(catalog.byId.has(2000)).toBe(false);
  expect(catalog.byId.get(1018)?.title).toBe('学习中');
  expect(catalog.byId.get(1018)?.iconFile).toBe('study_3x.png');
  expect(fallbackOnlineStatusIconUrl('study_3x.png')).toContain('study_3x.png');
  expect(iconFileForUrl('https://static-res.qq.com/a/../b.png')).toBe('b.png');
  expect(parseOnlineStatusCatalog([{ id: 1, title: 'x', icon: 'https://x/y.png' }])).toEqual([
    { id: 1, title: 'x', icon: 'https://x/y.png', iconFile: 'y.png' },
  ]);
  expect(iconFileForUrl('javascript:alert(1)')).toBe('');
});

it('优先解析本机 UnitedConfig 最新文件，损坏或缺失时回退随包目录', async () => {
  const root = tempDir();
  const uin = '10001';
  writeConfig(root, uin, '100', {
    online_status: [{ id: 1018, title: '旧标题', icon: 'https://static-res.qq.com/old.png' }],
  });
  writeConfig(root, uin, '200', {
    online_status: [
      { id: 1018, title: '本机学习', icon: 'https://static-res.qq.com/new.png' },
      { id: 1028, title: '听歌中' },
    ],
  });
  writeConfig(root, uin, '300', '{broken json');
  const local = await readOnlineStatusCatalog(root, uin);
  expect(local.source).toBe('local');
  expect(local.byId.get(1018)).toMatchObject({ title: '本机学习', iconFile: 'new.png' });
  expect(local.byId.get(1028)?.iconFile).toBe('');

  const missing = await readOnlineStatusCatalog(root, '99999');
  expect(missing.source).toBe('fallback');
  expect(missing.byId.get(1018)?.title).toBe('学习中');

  const corruptRoot = tempDir();
  writeConfig(corruptRoot, uin, '1', '{broken');
  expect((await readOnlineStatusCatalog(corruptRoot, uin)).source).toBe('fallback');
});

it('服务按本机会话目录返回扩展状态列表、展示名与图标，并有随包回退', async () => {
  const root = tempDir();
  const uin = '10001';
  writeConfig(root, uin, '1', {
    online_status: [
      { id: 1018, title: '本机学习', icon: 'https://static-res.qq.com/local/study.png' },
      { id: 2000, title: '自定义', icon: 'https://static-res.qq.com/self.png' },
    ],
  });
  const session = {
    context: { uin },
    misc: {
      getUserOnlineStatus: async () => ({
        uid: 'u_peer',
        uin: '10002',
        type: 10,
        subType: 1018,
        statusName: '',
      }),
    },
  };
  const platform = { ntDataDir: () => root } as never;
  const service = new OnlineStatusService(session as never, undefined, undefined, platform);
  await expect(service.editableExtendedStatuses()).resolves.toEqual([
    { value: 1018, label: '本机学习', icon: 'study.png' },
  ]);
  await expect(service.iconUrlFor('study.png')).resolves.toBe(
    'https://static-res.qq.com/local/study.png',
  );
  await expect(service.getOnlineStatus('u_peer')).resolves.toMatchObject({
    subType: 1018,
    subTypeName: '本机学习',
    subTypeIcon: 'study.png',
    displayStatus: '在线 - 本机学习',
  });

  const fallback = new OnlineStatusService(session as never);
  await expect(fallback.editableExtendedStatuses()).resolves.toContainEqual({
    value: 1018,
    label: '学习中',
    icon: 'study_3x.png',
  });
});
