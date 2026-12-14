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
  assert.equal(await child.title(), 'WeQ · 图片浏览');
  const focused = await application.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getFocusedWindow();
    return {
      title: win?.getTitle() ?? null,
      contentFocused: win?.webContents.isFocused() ?? false,
    };
  });
  assert.deepEqual(focused, { title: 'WeQ · 图片浏览', contentFocused: true });
  await page.evaluate(() => window.mediaTheme.getState().setComponentStyle('yunli'));
  await child.waitForFunction(() => document.documentElement.dataset.componentStyle === 'yunli');
  await Promise.all([child.waitForEvent('close'), child.keyboard.down('Escape')]);
  const [next] = await Promise.all([application.waitForEvent('window'), button.click()]);
  await next.locator('[data-weq-media-preview]').waitFor();
  await next.close();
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
