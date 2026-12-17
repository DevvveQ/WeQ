import assert from 'node:assert/strict';

import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import tailwind from '@tailwindcss/vite';
import { build, createServer } from 'vite';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const { _electron: electron } = await import(process.env.WEQ_PLAYWRIGHT_IMPORT ?? 'playwright');
const { default: electronExecutable } = await import('electron');

const cache = resolve(root, 'node_modules/.vite-media-window-electron');
const server = await createServer({
  configFile: false,
  root,
  cacheDir: resolve(cache, 'renderer'),
  plugins: [
    react(),
    tailwind(),
    {
      name: 'preview-fixture',
      configureServer(server) {
        server.middlewares.use('/_media/pic', (_request, response) => {
          response.setHeader('Content-Type', 'image/svg+xml');
          response.end(
            '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="240"><rect width="320" height="240" fill="blue"/></svg>',
          );
        });
      },
    },
  ],
  resolve: {
    alias: [
      {
        find: /^.*\/trpc\/client$/,
        replacement: resolve(root, 'test/browser/media-preview.stub.ts'),
      },
      { find: '@renderer', replacement: resolve(root, 'src/renderer/src') },
      { find: '@resources', replacement: resolve(root, '../../resources') },
      { find: '@transport', replacement: resolve(root, 'test/support/transport.stub.ts') },
    ],
  },
  server: {
    host: '127.0.0.1',
    port: 0,
    hmr: false,
    watch: null,
    fs: { allow: [resolve(root, '../..')] },
  },
});
let application;
const report = { errors: [] };
try {
  await build({
    configFile: false,
    root,
    logLevel: 'warn',
    build: {
      ssr: resolve(root, 'test/browser/group-sidebar-electron-main.ts'),
      outDir: cache,
      emptyOutDir: false,
      minify: false,
      rollupOptions: {
        external: ['electron'],
        output: { entryFileNames: 'main.cjs', format: 'cjs' },
      },
    },
  });
  await server.listen();
  const port = server.httpServer.address().port;
  const env = {
    ...process.env,
    WEQ_GROUP_SIDEBAR_URL: `http://127.0.0.1:${port}/test/browser/media-preview.html`,
    WEQ_GROUP_SIDEBAR_USER_DATA: resolve(cache, 'user-data'),
    WEQ_GROUP_SIDEBAR_RESOURCES: resolve(root, '../../resources'),
  };
  delete env.ELECTRON_RUN_AS_NODE;
  application = await electron.launch({
    executablePath: electronExecutable,
    args: [resolve(cache, 'main.cjs')],
    env,
    timeout: 30_000,
  });
  application.context().setDefaultTimeout(20_000);
  const page = await application.firstWindow();
  page.on('pageerror', (error) => report.errors.push(error.message));

  const button = page.getByRole('button', { name: '打开图片', exact: true });
  await button.waitFor();
  // 合成测试窗没有特权 preload。只补工具窗的可用标志，直接走真实的窗口注册与页面渲染。
  await page.evaluate(() => {
    window.electron = { ipcRenderer: { send: () => {} }, process: { platform: 'darwin' } };
  });
  const [child] = await Promise.all([application.waitForEvent('window'), button.click()]);
  child.on('pageerror', (error) => report.errors.push(error.message));
  await child.locator('.weq-lightbox-image').first().waitFor();
  await child.waitForFunction(() =>
    Array.from(document.images).some((img) => img.naturalWidth === 320),
  );
  assert.equal(await page.locator('[data-weq-media-preview]').count(), 0);
  assert.equal(await child.locator('.weq-preview-header').count(), 0);
  assert.equal(await child.title(), '合成图片 · 1 / 1');
  const focused = await application.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getFocusedWindow();
    return {
      title: win?.getTitle() ?? null,
      contentFocused: win?.webContents.isFocused() ?? false,
    };
  });
  assert.deepEqual(focused, { title: '合成图片 · 1 / 1', contentFocused: true });
  const initialFocus = await child.evaluate(() => {
    const active = document.activeElement;
    const shell = document.querySelector('[data-weq-media-preview]');
    return {
      modality: document.documentElement.getAttribute('data-weq-input-modality'),
      focusedShell: active === shell,
      activeTag: active?.tagName ?? null,
      outlineStyle: active ? getComputedStyle(active).outlineStyle : null,
      visibleFocusButtons: [...document.querySelectorAll('button')].filter(
        (item) => item.matches(':focus-visible') || getComputedStyle(item).outlineStyle !== 'none',
      ).length,
    };
  });
  assert.deepEqual(initialFocus, {
    modality: 'pointer',
    focusedShell: true,
    activeTag: 'DIV',
    outlineStyle: 'none',
    visibleFocusButtons: 0,
  });
  await child.keyboard.press('Tab');
  const keyboardFocus = await child.evaluate(() => {
    const active = document.activeElement;
    return {
      modality: document.documentElement.getAttribute('data-weq-input-modality'),
      activeTag: active?.tagName ?? null,
      outlineStyle: active ? getComputedStyle(active).outlineStyle : null,
    };
  });
  assert.equal(keyboardFocus.modality, 'keyboard');
  assert.equal(keyboardFocus.activeTag, 'BUTTON');
  assert.notEqual(keyboardFocus.outlineStyle, 'none');
  await child.locator('.weq-preview-footer').click({ position: { x: 10, y: 10 } });
  const pointerAgain = await child.evaluate(() => ({
    modality: document.documentElement.getAttribute('data-weq-input-modality'),
    visibleFocusButtons: [...document.querySelectorAll('button')].filter(
      (item) => item.matches(':focus-visible') && getComputedStyle(item).outlineStyle !== 'none',
    ).length,
  }));
  assert.deepEqual(pointerAgain, { modality: 'pointer', visibleFocusButtons: 0 });
  await child.evaluate(() => {
    document.documentElement.toggleAttribute('data-custom-window-controls', true);
  });
  const customHeader = await child.evaluate(() => {
    const header = document.querySelector('.weq-image-preview-window-header');
    const layer = document.querySelector('.weq-lightbox-layer.weq-unified-preview');
    const title = header?.querySelector('.weq-image-preview-window-title')?.textContent ?? null;
    const count = header?.querySelector('.weq-image-preview-window-count')?.textContent ?? null;
    const regions = [16, 120, 480, 820].map((x) => {
      const target = document.elementFromPoint(x, 16);
      return {
        x,
        inHeader: Boolean(header && target && header.contains(target)),
        region: target ? getComputedStyle(target).getPropertyValue('-webkit-app-region') : null,
      };
    });
    return {
      display: header ? getComputedStyle(header).display : null,
      headerBottom: header?.getBoundingClientRect().bottom ?? null,
      layerTop: layer?.getBoundingClientRect().top ?? null,
      title,
      count,
      regions,
    };
  });
  assert.equal(customHeader.display, 'flex');
  assert.equal(customHeader.headerBottom, 32);
  assert.equal(customHeader.layerTop, 32);
  assert.equal(customHeader.title, '合成图片');
  assert.equal(customHeader.count, '1 / 1');
  assert.ok(customHeader.regions.every((entry) => entry.inHeader && entry.region === 'drag'));
  await child.evaluate(() => {
    document.documentElement.toggleAttribute('data-custom-window-controls', false);
  });
  assert.equal(
    await child.evaluate(() => {
      const header = document.querySelector('.weq-image-preview-window-header');
      return header ? getComputedStyle(header).display : null;
    }),
    'none',
  );
  await page.evaluate(() => window.mediaTheme.getState().setComponentStyle('yunli'));
  await child.waitForFunction(() => document.documentElement.dataset.componentStyle === 'yunli');
  assert.equal(await child.title(), '合成图片 · 1 / 1');
  await Promise.all([child.waitForEvent('close'), child.keyboard.down('Escape')]);
  const [next] = await Promise.all([application.waitForEvent('window'), button.click()]);
  await next.locator('[data-weq-media-preview]').waitFor();
  await next.close();
  const [direct] = await Promise.all([
    application.waitForEvent('window'),
    page.getByRole('button', { name: '打开混排', exact: true }).click(),
  ]);
  direct.on('pageerror', (error) => report.errors.push(error.message));
  await direct.locator('[data-weq-media-preview]').waitFor();
  assert.equal(await page.locator('[data-weq-media-preview]').count(), 0);
  assert.equal(await direct.locator('.weq-preview-header').count(), 0);
  assert.equal(await direct.title(), '混排图片 · 1 / 2');
  await direct.getByRole('button', { name: '下一项媒体', exact: true }).click();
  await direct.waitForFunction(() => document.title === '混排视频 · 2 / 2');
  await direct.getByRole('button', { name: '追加合成媒体', exact: true }).click();
  await direct.waitForFunction(() => document.title === '混排视频 · 2 / 3');
  assert.equal(await direct.getByRole('textbox', { name: '媒体评论' }).count(), 1);
  await Promise.all([direct.waitForEvent('close'), direct.keyboard.down('Escape')]);
  await page.evaluate(() => {
    window.open = () => null;
  });
  await button.click();
  await page.locator('[data-weq-media-preview]').waitFor();
  await page.keyboard.press('Escape');
  assert.deepEqual(report.errors, []);
  console.log('Electron 图片窗口加载、同步风格、Esc、原生关闭与拒绝开窗回退通过');
} finally {
  await application?.close();
  await server.close();
}
