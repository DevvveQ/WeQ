import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwind from '@tailwindcss/vite';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdir } from 'node:fs/promises';
import assert from 'node:assert/strict';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const shotDir = process.env.WEQ_QA_SHOT_DIR;
const { chromium } = await import(process.env.WEQ_PLAYWRIGHT_IMPORT ?? 'playwright');

const server = await createServer({
  configFile: false,
  root,
  cacheDir: resolve(root, 'node_modules/.vite-debug-packet'),
  plugins: [react(), tailwind()],
  resolve: {
    alias: [
      {
        find: /^.*\/trpc\/client$/,
        replacement: resolve(root, 'test/browser/debug-packet.stub.ts'),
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

let browser;
try {
  await server.listen();
  browser = await chromium.launch({
    headless: true,
    ...(process.env.WEQ_BROWSER_EXECUTABLE
      ? { executablePath: process.env.WEQ_BROWSER_EXECUTABLE }
      : {}),
  });
  const page = await browser.newPage({ viewport: { width: 1120, height: 960 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text());
  });
  await page.route('**/*', (route) =>
    new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort(),
  );
  await page.goto(
    `http://127.0.0.1:${server.httpServer.address().port}/test/browser/debug-packet.html`,
  );

  // 填命令字与 body → 发送 → 送入逆向解析
  await page.locator('#weq-dp-cmd').fill('0x91c0_0');
  await page.getByRole('button', { name: 'isUid' }).click();
  await page.locator('#weq-dp-body').fill('08 01');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await page.getByText('080112026869').waitFor();
  await page.getByRole('button', { name: '送入逆向解析' }).click();
  await page.locator('[data-setting-id="reverse-tool"] .weq-wtools-rv-kind').waitFor();

  const revKind = await page
    .locator('[data-setting-id="reverse-tool"] .weq-wtools-rv-kind')
    .textContent();
  assert.equal(revKind?.trim(), 'protobuf');
  assert.equal(errors.length, 0, `console/page errors: ${errors.join('; ')}`);

  if (shotDir) {
    await mkdir(shotDir, { recursive: true });
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
    await page.screenshot({
      path: resolve(shotDir, 'debug-packet-light.png'),
      fullPage: true,
      animations: 'disabled',
    });
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
    await page.screenshot({
      path: resolve(shotDir, 'debug-packet-dark.png'),
      fullPage: true,
      animations: 'disabled',
    });
  }
  console.log('debug-packet browser check passed');
} finally {
  await browser?.close();
  await server.close();
}
