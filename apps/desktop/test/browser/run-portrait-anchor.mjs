import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwind from '@tailwindcss/vite';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdir } from 'node:fs/promises';
import assert from 'node:assert/strict';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const stub = resolve(root, 'test/browser/contact-card.stub.ts');
const { chromium } = await import(process.env.WEQ_PLAYWRIGHT_IMPORT ?? 'playwright');
const output = process.env.WEQ_CONTACT_WORKSPACE_QA;
const server = await createServer({
  configFile: false,
  root,
  plugins: [react(), tailwind()],
  define: { 'import.meta.env.VITE_WEQ_TARGET': JSON.stringify('web') },
  resolve: {
    alias: [
      { find: /^.*\/trpc\/client$/, replacement: stub },
      { find: /^.*\/hooks\/useQQWriteSession$/, replacement: stub },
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
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const image = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRX0AAAAASUVORK5CYII=',
    'base64',
  );
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (['/_media/dress', '/_media/qqshow', '/_avatar/fetch'].includes(url.pathname))
      return route.fulfill({ contentType: 'image/png', body: image });
    return url.hostname === '127.0.0.1' ? route.continue() : route.abort();
  });
  if (output) await mkdir(output, { recursive: true });
  for (const width of [1280, 600, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    for (const theme of ['light', 'dark']) {
      await page.goto(
        `http://127.0.0.1:${server.httpServer.address().port}/test/browser/contact-card.html`,
      );
      await page.getByRole('button', { name: '打开互动画像', exact: true }).waitFor();
      await page.getByRole('button', { name: '打开完整资料页', exact: true }).click();
      await page.locator('.weq-contact-workspace-v2').waitFor();
      await page.evaluate((theme) => {
        document.documentElement.dataset.theme = theme;
        document.documentElement.style.setProperty(
          '--weq-accent-effective',
          theme === 'light' ? '#b53049' : '#72cdb5',
        );
        window.contactCardQa.profileEnabled = true;
        window.contactCardQa.notify();
      }, theme);
      await page.getByRole('button', { name: '打开互动画像', exact: true }).click();
      await page.locator('[data-profile-anchor="portrait"]').waitFor();
      const readPosition = () =>
        page.locator('[data-profile-anchor="portrait"]').evaluate((node) => {
          const body = node.closest('.weq-profile-workspace-body');
          const bounds = node.getBoundingClientRect();
          const viewport = body.getBoundingClientRect();
          const paddingTop = Number.parseFloat(getComputedStyle(body).paddingTop) || 0;
          return {
            top: bounds.top,
            viewportTop: viewport.top,
            viewportBottom: viewport.bottom,
            paddingTop,
            clientTop: body.clientTop,
            scrollTop: body.scrollTop,
            maxScrollTop: Math.max(0, body.scrollHeight - body.clientHeight),
          };
        });
      const assertAligned = (label, position) => {
        const targetLine = position.viewportTop + position.clientTop + position.paddingTop;
        const atBottomClamp = Math.abs(position.scrollTop - position.maxScrollTop) <= 2;
        assert.ok(position.scrollTop > 0, JSON.stringify({ label, width, theme, position }));
        assert.ok(
          Math.abs(position.top - targetLine) <= 2 ||
            (atBottomClamp &&
              position.top >= position.viewportTop &&
              position.top < position.viewportBottom - 40),
          JSON.stringify({ label, width, theme, position, targetLine }),
        );
      };
      assertAligned('initial', await readPosition());
      // 模拟上方异步区块（资料对比 / 互动标识）大幅撑高、下方画像同步展开
      await page.evaluate(() => {
        const target = document.querySelector('[data-profile-anchor="portrait"]');
        const filler = document.createElement('div');
        filler.style.height = '900px';
        filler.dataset.qaAsyncFiller = 'true';
        target.parentElement.insertBefore(filler, target);
        const tail = document.createElement('div');
        tail.style.height = '700px';
        target.append(tail);
      });
      await page.evaluate(
        () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
      );
      assertAligned('after-async-growth', await readPosition());
      // 模拟用户滚回顶部后再点「打开互动画像」，应重新定位
      await page.evaluate(() => {
        const body = document.querySelector('.weq-profile-workspace-body');
        body.dispatchEvent(new Event('wheel', { bubbles: true }));
        body.scrollTop = 0;
      });
      await page.getByRole('button', { name: '打开互动画像', exact: true }).click();
      await page.evaluate(
        () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
      );
      assertAligned('repeat-click', await readPosition());
      // 模拟用户主动滚轮离开后上方再次增高，不应抢回滚动条
      await page.evaluate(() => {
        const body = document.querySelector('.weq-profile-workspace-body');
        body.dispatchEvent(new Event('wheel', { bubbles: true }));
        body.scrollTop = 0;
        const filler = document.querySelector('[data-qa-async-filler]');
        filler.style.height = '1300px';
      });
      await page.evaluate(
        () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
      );
      const afterUserScroll = await readPosition();
      assert.equal(afterUserScroll.scrollTop, 0, JSON.stringify({ width, theme, afterUserScroll }));
      if (output)
        await page.screenshot({ path: resolve(output, `${width}-${theme}-portrait-anchor.png`) });
    }
  }
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ cases: 8, errors }));
} catch (error) {
  if (output && browser?.contexts()[0]?.pages()[0])
    await browser
      .contexts()[0]
      .pages()[0]
      .screenshot({ path: resolve(output, 'portrait-failure.png') });
  throw error;
} finally {
  await browser?.close();
  await server.close();
}
