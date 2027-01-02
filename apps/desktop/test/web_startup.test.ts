// @vitest-environment node
import { createServer, request, type Server } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { type DefaultTreeAdapterMap, parse } from 'parse5';
import { gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { serveStatic } from '../src/main/web/static';
import { remoteStartupAssets } from '../../web/scripts/startup-assets';
import { build, type Rolldown } from 'vite';
import { remoteStartupChunks } from '../../web/scripts/startup-chunks';

describe('web_startup_assets', () => {
  let root: string;
  let server: Server;
  let port: number;
  const shell = `<!doctype html><head><meta http-equiv="Content-Security-Policy" content="default-src 'self'; img-src 'self' data:; connect-src 'self'"><link rel="modulepreload" href="/assets/shared-12345678.js"><link rel="stylesheet" href="/assets/app-12345678.css"><script type="module" src="/assets/app-12345678.js"></script><link rel="modulepreload" href="/assets/shared-12345678.js"><script src="https://other.invalid/assets/external.js"></script><script src="/outside.js"></script></head><body><div id="root"></div></body>`;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'weq-startup-assets-'));
    await mkdir(join(root, 'assets'));
    await writeFile(join(root, 'index.html'), shell);
    await writeFile(join(root, 'assets/shared-12345678.js'), 'export const shared=1;');
    await writeFile(join(root, 'assets/app-12345678.js'), 'console.log("合成资源");'.repeat(1000));
    await writeFile(
      join(root, 'assets/app-12345678.css'),
      '.synthetic { color: red; }'.repeat(100),
    );
    server = createServer((req, res) => {
      void serveStatic(
        res,
        root,
        req.url ?? '/',
        req.headers['accept-encoding'],
        req.headers['user-agent'] === 'WeQRemote',
        req.headers['if-none-match'] ?? null,
      );
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing listener');
    port = address.port;
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  });

  function get(path: string, encoding: string, remote = true) {
    return new Promise<Buffer>((resolve, reject) => {
      request(
        {
          hostname: '127.0.0.1',
          port,
          path,
          headers: { 'Accept-Encoding': encoding, 'User-Agent': remote ? 'WeQRemote' : 'Browser' },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => resolve(Buffer.concat(chunks)));
          res.on('error', reject);
        },
      )
        .on('error', reject)
        .end();
    });
  }

  function manifest(
    html: string,
    key = 'weq-startup-resources',
  ): {
    version: number;
    waitForWorkspace?: boolean;
    resources: { path: string; size?: number }[];
  } {
    let content = '';
    function visit(node: DefaultTreeAdapterMap['node']) {
      if ('attrs' in node && node.attrs.some((a) => a.name === 'name' && a.value === key))
        content = node.attrs.find((a) => a.name === 'content')?.value ?? '';
      if ('childNodes' in node) node.childNodes.forEach(visit);
    }
    visit(parse(html));
    return JSON.parse(content);
  }

  it.each(['gzip', 'gzip;q=0', 'br'])(
    '清单逐项大小等于实际响应体，不把 gzip、重复预载或外站资源算错：%s',
    async (encoding) => {
      const html = (await get('/', encoding)).toString();
      const data = manifest(html);
      expect(data.version).toBe(1);
      expect(data.resources).toHaveLength(3);
      for (const asset of data.resources)
        expect(asset.size).toBe((await get(asset.path, encoding)).length);
      expect(html.indexOf('weq-startup-resources')).toBeLessThan(
        html.indexOf('rel="modulepreload"'),
      );
    },
  );

  it('普通浏览器不改变 HTML，更新入口后不沿用旧清单', async () => {
    expect((await get('/', 'gzip', false)).toString()).toBe(shell);
    const remoteShell = (await get('/', 'gzip')).toString();
    expect(remoteShell).toContain("img-src 'self' data: https:;");
    expect(remoteShell).toContain("media-src 'self' https:");
    expect(remoteShell).toContain("connect-src 'self';");
    await writeFile(
      join(root, 'index.html'),
      '<script type="module" src="/assets/shared-12345678.js"></script>',
    );
    expect(manifest((await get('/', 'gzip')).toString()).resources).toHaveLength(1);
  });

  it('Remote 用实际输出的 HTML 摘要做条件检查，切换协商方式或构建时返回新正文', async () => {
    const url = `http://127.0.0.1:${port}/`;
    const headers = { 'User-Agent': 'WeQRemote', 'Accept-Encoding': 'gzip' };
    const first = await fetch(url, { headers });
    const body = await first.text();
    const tag = `"weq-release-${createHash('sha256').update(body).digest('hex')}"`;
    expect(first.headers.get('etag')).toBe(tag);
    expect(first.headers.get('cache-control')).toBe('no-store');
    const same = await fetch(url, { headers: { ...headers, 'If-None-Match': `W/${tag}` } });
    expect(same.status).toBe(304);
    expect(await same.text()).toBe('');
    const identity = await fetch(url, {
      headers: { ...headers, 'Accept-Encoding': 'identity', 'If-None-Match': tag },
    });
    expect(identity.status).toBe(200);
    expect(identity.headers.get('etag')).not.toBe(tag);
    await writeFile(join(root, 'index.html'), shell.replace('id="root"', 'id="next"'));
    const updated = await fetch(url, { headers: { ...headers, 'If-None-Match': tag } });
    expect(updated.status).toBe(200);
    expect(updated.headers.get('etag')).not.toBe(tag);
    expect(await updated.text()).toContain('id="next"');
  });

  it.each(['gzip', 'identity'])(
    '首屏只计入直接资源，完整离线清单保留工作区资源：%s',
    async (encoding) => {
      const files = {
        '/assets/shared-12345678.js': 'export const shared=1;',
        '/assets/app-12345678.js': 'console.log("合成资源");'.repeat(1000),
        '/assets/app-12345678.css': '.synthetic { color: red; }'.repeat(100),
        '/assets/MainView-12345678.js': 'window.fixtureWorkspace=true;',
        '/assets/MainView-12345678.css': '.fixture-workspace {display:flex}',
      };
      for (const [path, body] of Object.entries(files)) await writeFile(join(root, path), body);
      await writeFile(
        join(root, 'weq-startup.json'),
        JSON.stringify({
          version: 1,
          entry: '/assets/app-12345678.js',
          resources: Object.entries(files).map(([path, body]) => ({
            path,
            raw: Buffer.byteLength(body),
            gzip: Buffer.byteLength(body) >= 1024 ? gzipSync(body).length : Buffer.byteLength(body),
            preload: path.includes('MainView'),
          })),
        }),
      );
      const html = (await get('/', encoding)).toString();
      const data = manifest(html);
      expect(data.resources).toHaveLength(3);
      const offline = manifest(html, 'weq-offline-bundle');
      expect(offline.waitForWorkspace).toBe(true);
      expect(offline.resources.map(({ path }) => path)).toEqual(Object.keys(files));
      for (const asset of data.resources)
        expect(asset.size).toBe((await get(asset.path, encoding)).length);
      expect(html).not.toContain('rel="modulepreload" href="/assets/MainView-12345678.js"');
      expect(html).not.toContain('rel="preload" href="/assets/MainView-12345678.css" as="style"');
      expect(html).not.toContain('src="/assets/MainView-12345678.js"');
      expect((await get('/', encoding, false)).toString()).toBe(shell);
    },
  );

  it.each([
    { version: 1, entry: '/assets/old-12345678.js', resources: [] },
    {
      version: 1,
      entry: '/assets/app-12345678.js',
      resources: [{ path: '/outside.js', raw: 1, gzip: 1, preload: true }],
    },
  ])('旧清单或非构建资源不进入首屏清单：%j', async (inventory) => {
    await writeFile(join(root, 'weq-startup.json'), JSON.stringify(inventory));
    expect(manifest((await get('/', 'gzip')).toString()).resources).toHaveLength(3);
  });
});

describe('web_startup_build', () => {
  it('Rolldown 分组的主工作区 facade 为空时仍从真实模块图收集依赖，不预热动态重工具', () => {
    const hook = remoteStartupAssets().generateBundle;
    const handler = typeof hook === 'function' ? hook : hook?.handler;
    if (!handler) throw new Error('missing build hook');
    const chunk = (
      fileName: string,
      modules: string[],
      imports: string[] = [],
      css: string[] = [],
    ) => ({
      type: 'chunk',
      fileName,
      code: 'export const fixture=1;'.repeat(100),
      imports,
      modules: Object.fromEntries(modules.map((id) => [id, {}])),
      facadeModuleId: null,
      isEntry: false,
      viteMetadata: { importedCss: new Set(css) },
    });
    const entry = chunk('assets/index-fixture.js', ['/src/main.tsx'], ['assets/shared-fixture.js']);
    const workspace = chunk(
      'assets/workspace-fixture.js',
      ['/src/views/MainView.tsx'],
      ['assets/shared-fixture.js'],
      ['assets/workspace-fixture.css'],
    );
    const bundle = {
      [entry.fileName]: { ...entry, isEntry: true, facadeModuleId: '/src/index.html' },
      [workspace.fileName]: { ...workspace, dynamicImports: ['assets/export-fixture.js'] },
      'assets/shared-fixture.js': chunk('assets/shared-fixture.js', ['/src/shared.ts']),
      'assets/export-fixture.js': chunk('assets/export-fixture.js', ['/src/ExportView.tsx']),
      'assets/home-fixture.js': chunk(
        'assets/home-fixture.js',
        ['/src/views/ChatHome.tsx'],
        ['assets/shared-fixture.js'],
      ),
      'assets/workspace-fixture.css': { type: 'asset', source: '.fixture {display:flex}' },
    };
    const emitted: Array<{ source: string }> = [];
    Reflect.apply(
      handler,
      {
        emitFile: (value: { source: string }) => emitted.push(value),
        error: (message: string) => {
          throw new Error(message);
        },
      },
      [{}, bundle],
    );
    const inventory = JSON.parse(emitted[0]!.source);
    expect(inventory.entry).toBe(`/${entry.fileName}`);
    expect(inventory.resources.map((asset: { path: string }) => asset.path)).toEqual([
      '/assets/index-fixture.js',
      '/assets/shared-fixture.js',
      '/assets/workspace-fixture.js',
      '/assets/workspace-fixture.css',
      '/assets/home-fixture.js',
    ]);
    expect(inventory.offline).toContainEqual({ path: '/assets/export-fixture.js' });
    expect(
      inventory.resources.find(
        (asset: { path: string }) => asset.path === '/assets/shared-fixture.js',
      ).preload,
    ).toBe(false);
    const required = inventory.resources.find(
      (asset: { path: string }) => asset.path === '/assets/workspace-fixture.js',
    );
    expect(required.preload).toBe(true);
    expect(required.gzip).toBe(gzipSync(Buffer.from(workspace.code)).length);
  });
});

describe('web_startup_chunks', () => {
  it('真实分包只合并首屏静态依赖，共享小工具不拉入未打开的资料及重工具', async () => {
    const root = await mkdtemp(join(tmpdir(), 'weq-startup-chunks-'));
    const id = (name: string) => join(root, name);
    const entry = id('entry.js');
    const workspace = id('views/MainView.tsx');
    const home = id('views/ChatHome.tsx');
    const profile = id('ProfilePanel.js');
    const tool = id('HeavyTool.js');
    const source = new Map([
      [
        entry,
        'import {shared} from "./shared.js";globalThis.shared=shared;' +
          'globalThis.openWorkspace=()=>import("./views/MainView.tsx");' +
          'globalThis.openTool=()=>import("./HeavyTool.js");',
      ],
      [
        workspace,
        'import {shared} from "../shared.js";import {helper} from "../helper.js";' +
          'export const render=()=>shared+helper;' +
          'export const openProfile=()=>import("../ProfilePanel.js");' +
          'export const openHome=()=>import("./ChatHome.tsx");',
      ],
      [home, 'import {helper} from "../helper.js";export const renderHome=()=>helper;'],
      [id('shared.js'), 'export const shared=globalThis.fixtureShared??1;'],
      [id('helper.js'), 'export const helper=globalThis.fixtureHelper??2;'],
      [profile, 'import {helper} from "./helper.js";export const profile=()=>helper;'],
      [tool, 'import {helper} from "./helper.js";export const tool=()=>helper+100;'],
    ]);
    const startup = remoteStartupChunks();
    try {
      const result = await build({
        configFile: false,
        root,
        logLevel: 'silent',
        plugins: [
          startup.plugin,
          {
            name: 'startup-chunk-fixture',
            resolveId: (name, importer) => {
              const target =
                importer && name.startsWith('.') ? resolve(dirname(importer), name) : name;
              return source.has(target) ? target : undefined;
            },
            load: (name) => source.get(name),
          },
        ],
        build: {
          write: false,
          minify: false,
          rollupOptions: {
            input: entry,
            output: {
              strictExecutionOrder: true,
              codeSplitting: { groups: startup.groups },
            },
          },
        },
      });
      if (Array.isArray(result) || !('output' in result)) throw new Error('missing bundle');
      const chunks = result.output.filter((item) => item.type === 'chunk');
      const collect = (chunk: Rolldown.OutputChunk, seen = new Set<string>()): Set<string> => {
        if (seen.has(chunk.fileName)) return seen;
        seen.add(chunk.fileName);
        for (const name of chunk.imports) {
          const dependency = chunks.find((item) => item.fileName === name);
          if (dependency) collect(dependency, seen);
        }
        return seen;
      };
      const initial = collect(chunks.find((item) => item.isEntry)!);
      const required = collect(chunks.find((item) => workspace in item.modules)!, new Set(initial));
      collect(chunks.find((item) => home in item.modules)!, required);
      const modules = (files: Set<string>) =>
        chunks
          .filter((item) => files.has(item.fileName))
          .flatMap((item) => Object.keys(item.modules));
      expect(initial.size).toBeLessThanOrEqual(3);
      expect(required.size).toBeLessThanOrEqual(4);
      expect(modules(initial)).not.toContain(workspace);
      expect(modules(required)).toEqual(expect.arrayContaining([workspace, home, id('helper.js')]));
      expect(modules(required)).not.toContain(profile);
      expect(modules(required)).not.toContain(tool);
      expect(chunks.some((item) => profile in item.modules)).toBe(true);
      expect(chunks.some((item) => tool in item.modules)).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('收集包含循环依赖和 Windows 路径，重建或失败后不沿用旧工作区模块', () => {
    const startup = remoteStartupChunks();
    const main = 'C:\\fixture\\views\\MainView.tsx';
    const helper = 'C:\\fixture\\helper.ts';
    const graph = new Map<
      string,
      { importedIds: string[]; dynamicallyImportedIds?: string[]; isEntry?: boolean }
    >([
      [main, { importedIds: [helper], dynamicallyImportedIds: ['deferred'] }],
      [helper, { importedIds: [main], dynamicallyImportedIds: [] }],
    ]);
    const start = startup.plugin.buildStart;
    const end = startup.plugin.buildEnd;
    const group = startup.groups[1]!;
    if (
      typeof start !== 'function' ||
      typeof end !== 'function' ||
      typeof group.test !== 'function'
    )
      throw new Error('missing hooks');
    const context = {
      getModuleIds: () => graph.keys(),
      getModuleInfo: (id: string) => graph.get(id),
    };
    Reflect.apply(start, context, []);
    Reflect.apply(end, context, []);
    expect(group.test(main)).toBe(true);
    expect(group.test(helper)).toBe(true);
    expect(group.test('deferred')).toBe(false);
    graph.set('entry', { importedIds: [helper], isEntry: true });
    graph.set(helper, { importedIds: [] });
    Reflect.apply(start, context, []);
    Reflect.apply(end, context, []);
    expect(group.test(main)).toBe(true);
    expect(group.test(helper)).toBe(false);
    Reflect.apply(start, context, []);
    Reflect.apply(end, context, [new Error('synthetic build failure')]);
    expect(group.test(main)).toBe(false);
    expect(group.test(helper)).toBe(false);
  });
});
