// @vitest-environment node
import { mkdtemp, mkdir, writeFile, symlink, realpath, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { build } from 'esbuild';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createImageProcessor } from '../src/main/image_processor';
import type { CardSpec } from '../src/main/weq_assistant/cover';
import { renderCardSvgInWorker } from '../src/main/weq_assistant/cover_renderer';
import { buildPalette } from '../src/main/weq_assistant/theme';

let root: string;
let processor: ReturnType<typeof createImageProcessor<{ operation: string; spec: CardSpec }>>;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'weq-cover-worker-'));
  const resources = join(root, 'resources');
  const main = join(resources, 'out/main');
  const packages = join(resources, 'app.asar.unpacked/node_modules/@resvg');
  await mkdir(main, { recursive: true });
  await mkdir(packages, { recursive: true });
  await writeFile(join(resources, 'app.asar'), 'synthetic-asar-marker');
  await symlink(
    await realpath(resolve(__dirname, '../node_modules/@resvg/resvg-js')),
    join(packages, 'resvg-js'),
    'dir',
  );
  await symlink(resolve(__dirname, '../../../resources'), join(resources, 'resources'), 'dir');
  const path = join(main, 'coverWorker.mjs');
  await build({
    entryPoints: [resolve(__dirname, '../src/main/cover_worker.ts')],
    outfile: path,
    platform: 'node',
    format: 'esm',
    bundle: true,
    // 生产构建把这些依赖留在外部按 node_modules 解析；测试把整包打进 .mjs 后，
    // 依赖里的 CJS `require('node:path')` 在 ESM 里没有 require。用 banner 提供
    // createRequire，esbuild 的 __require 代理就会走它而不是直接抛错。
    banner: {
      js: "import { createRequire as __weqCreateRequire } from 'node:module'; const require = __weqCreateRequire(import.meta.url);",
    },
  });
  processor = createImageProcessor({ workerPath: path, timeoutMs: 20_000 });
}, 20_000);

afterAll(async () => {
  processor?.close();
  if (root) await rm(root, { recursive: true, force: true });
});

it('独立封面进程在解包目录完成中文 PNG，父进程在渲染完成前继续处理事件', async () => {
  const pending = processor.run({
    operation: 'cover',
    spec: { title: '合成封面', theme: { mode: 'dark', accent: '#00a389' } },
  });
  expect(
    await Promise.race([
      pending.then(() => 'png'),
      new Promise((resolve) => setImmediate(() => resolve('tick'))),
    ]),
  ).toBe('tick');
  const png = (await pending) as Buffer;
  expect(png.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  expect(png.readUInt32BE(16)).toBe(1440);
  expect(png.readUInt32BE(20)).toBe(720);
  await expect(processor.run({ operation: 'unsupported', spec: { title: 'x' } })).rejects.toThrow(
    '不支持',
  );
  expect(
    Buffer.isBuffer(await processor.run({ operation: 'cover', spec: { title: '再次渲染' } })),
  ).toBe(true);
}, 20_000);

it('窄卡片与长文案下，品牌 logo 芯片与页脚圆点不被 flexShrink 挤压变形', async () => {
  const theme = { mode: 'light' as const, accent: '#00a389' };
  const palette = buildPalette(theme);
  const svg = await renderCardSvgInWorker({
    title: '合成封面',
    tag: '这是一段很长且足以挤压品牌行图标芯片的标签文案',
    footer: '2026-12-30 · 这是一段很长且足以挤压页脚胶囊装饰圆点的摘要脚注文案',
    theme,
    width: 420,
    height: 360,
  });

  const escapeAttr = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const chipMatch = svg.match(
    new RegExp(
      `<path[^>]*width="([^"]+)"[^>]*height="([^"]+)"[^>]*fill="${escapeAttr(palette.chipBg)}"`,
    ),
  );
  expect(chipMatch?.[1]).toBe('46');
  expect(chipMatch?.[2]).toBe('46');

  const dotMatch = svg.match(
    new RegExp(
      `<path[^>]*width="([^"]+)"[^>]*height="([^"]+)"[^>]*fill="${escapeAttr(palette.accentInk)}"`,
    ),
  );
  expect(dotMatch?.[1]).toBe('7');
  expect(dotMatch?.[2]).toBe('7');

  expect(svg).toMatch(/<image[^>]*width="34"[^>]*height="35"/);
}, 20_000);
