import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  assertNoNativeBinary,
  buildWeqbotDaemon,
  buildWeqbotHost,
} from './build-weqbot-daemon.mjs';
import { releaseDesktopManifest } from './prepare-electron-builder-manifest.mjs';

test('桌面打包清单只保留外部运行依赖，不追到工作区的 WeqBot 源码', async () => {
  const pkg = JSON.parse(await readFile(new URL('../apps/desktop/package.json', import.meta.url)));
  const { dependencies } = releaseDesktopManifest(pkg);
  assert.equal(pkg.dependencies['@weqbot/control'], 'workspace:*');
  assert.equal(dependencies['@weqbot/control'], undefined);
  assert.equal(dependencies['@weqbot/protocol'], undefined);
  assert.equal(dependencies['@trpc/server'], pkg.dependencies['@trpc/server']);
});

test('打包 daemon 入口在带空格的目录中仍执行参数校验', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'weq-daemon-'));
  try {
    const output = join(dir, '含空格的安装目录 sample', 'weqbot-daemon.mjs');
    await buildWeqbotDaemon(output);
    await assertNoNativeBinary(output);
    assert.throws(
      () => execFileSync(process.execPath, [output], { stdio: 'pipe', timeout: 5000 }),
      (error) => error.status === 2 && String(error.stderr).includes('--account'),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('桌面打包构建固定 Bot 宿主并覆盖外部文件清单与共享 native', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'weq-bot-host-'));
  try {
    const platform = process.platform;
    const arch = process.arch;
    const nativeDir = join(dir, 'native', platform, arch);
    await mkdir(nativeDir, { recursive: true });
    await writeFile(join(nativeDir, 'nt_helper.node'), Buffer.alloc(512, 0x4d5a));
    const marker = join(dir, 'native', '.installed.json');
    const pin = join(dir, 'native', 'pinned.json');
    await writeFile(marker, '{"tag":"fixture"}\n');
    await writeFile(pin, '{"tag":"fixture"}\n');
    const stageDir = join(dir, 'resources', 'weqbot');
    const result = await buildWeqbotHost({
      platform,
      arch,
      version: '0.0.0-test',
      stageDir,
      nativeDir,
      markerFile: marker,
      pinFile: pin,
      skipExecutable: true,
    });
    const hostName = platform === 'win32' ? 'weq-bot.exe' : 'weq-bot';
    assert.equal(result.outfile, join(stageDir, hostName));
    assert.equal(existsSync(result.outfile), false);
    assert.ok(await readFile(join(stageDir, 'packages/node/config.example.json')));
    // 桌面布局不复制第二份 native；宿主清单直接引用安装根的 native 文件。
    const hostPrefix = platform === 'darwin' ? 'resources/weqbot' : 'resources/resources/weqbot';
    assert.equal(
      Object.keys(result.files).includes(`${hostPrefix}/packages/node/src/cli.mjs`),
      true,
    );
    assert.equal(
      result.files[`native/${platform}/${arch}/nt_helper.node`],
      (await import('node:crypto'))
        .createHash('sha256')
        .update(Buffer.alloc(512, 0x4d5a))
        .digest('hex'),
    );
    assert.equal(result.hostPath, result.outfile);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
