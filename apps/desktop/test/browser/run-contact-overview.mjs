import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import tailwind from '@tailwindcss/vite';
import { createServer } from 'vite';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const { chromium } = await import(process.env.WEQ_PLAYWRIGHT_IMPORT ?? 'playwright');
const server = await createServer({
  configFile: false,
  root,
  cacheDir: resolve(root, 'node_modules/.vite-contact-overview'),
  define: {
    'import.meta.env.VITE_WEQ_TARGET': JSON.stringify(
      process.env.WEQ_OVERVIEW_TARGET ?? 'electron',
    ),
  },
  plugins: [react(), tailwind()],
  resolve: {
    alias: [
      { find: /^.*\/trpc\/client$/, replacement: resolve(root, 'test/browser/trpc.stub.ts') },
      { find: '@renderer', replacement: resolve(root, 'src/renderer/src') },
      { find: '@resources', replacement: resolve(root, '../../resources') },
      { find: '@transport', replacement: resolve(root, 'test/support/transport.stub.ts') },
    ],
  },
  server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
});
let browser;
try {
  await server.listen();
  browser = await chromium.launch({
    headless: true,
    ...(process.env.WEQ_BROWSER_EXECUTABLE
      ? { executablePath: process.env.WEQ_BROWSER_EXECUTABLE }
      : {}),
  });
  const errors = [];
  const output = process.env.WEQ_OVERVIEW_ARTIFACTS;
  if (output) await mkdir(output, { recursive: true });
  let cases = 0;
  for (const width of [320, 390, 1180]) {
    const page = await browser.newPage({
      viewport: { width, height: 900 },
      reducedMotion: 'reduce',
    });
    page.on('pageerror', (error) => errors.push(error.message));
    await page.route('**/*', (route) =>
      new URL(route.request().url()).hostname === '127.0.0.1' ||
      route.request().url().startsWith('data:')
        ? route.continue()
        : route.abort(),
    );
    await page.goto(
      `http://127.0.0.1:${server.httpServer.address().port}/test/browser/contact-overview.html`,
    );
    await page.waitForFunction(() => Boolean(window.contactOverviewQa));
    for (const preset of ['classic', 'retro', 'qqnt', 'yunli'])
      for (const theme of ['light', 'dark']) {
        await page.evaluate(
          ({ theme, preset }) => {
            const store = window.contactOverviewQa.theme.getState();
            store.setPreference(theme);
            store.setComponentStyle(preset);
            store.setAccent(theme === 'light' ? '#075c30' : '#fff3a1');
            store.setBackground(theme === 'light' ? 'plain' : 'grid');
          },
          { theme, preset },
        );
        if (width <= 760) {
          await page.locator('[data-mobile-tab="more"]').click();
          const entry = page.locator('.weq-mobile-more').getByRole('button', {
            name: '群交集',
            exact: true,
          });
          await entry.waitFor({ state: 'visible' });
          await entry.click();
          await page.locator('.chat-main .weq-relhome').waitFor({ state: 'visible' });
          const back = page.getByRole('button', { name: '返回', exact: true });
          await back.waitFor({ state: 'visible' });
          if (output && preset === 'yunli')
            await page.screenshot({ path: resolve(output, `${width}-${theme}-overview.png`) });
          await back.click();
          await page.locator('.weq-mobile-more').waitFor({ state: 'visible' });
        } else {
          const entry = page.locator('.app-rail').getByRole('button', {
            name: '群交集',
            exact: true,
          });
          await entry.waitFor({ state: 'visible' });
          await entry.click();
          await page.locator('.chat-main .weq-relhome').waitFor({ state: 'visible' });
          if (output && preset === 'yunli')
            await page.screenshot({ path: resolve(output, `${width}-${theme}-overview.png`) });
          await page
            .locator('.app-rail')
            .getByRole('button', { name: '联系人', exact: true })
            .click();
        }
        assert.equal(
          await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
          false,
        );
        cases++;
      }
    await page.close();
  }
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ cases, errors, navigation: 'passed' }));
} finally {
  await browser?.close();
  await server.close();
}
