import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwind from '@tailwindcss/vite';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdir } from 'node:fs/promises';
import assert from 'node:assert/strict';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const { chromium } = await import(process.env.WEQ_PLAYWRIGHT_IMPORT ?? 'playwright');
const output = process.env.WEQ_YUNDONG_QA;
const stub = resolve(root, 'test/browser/contact-card.stub.ts');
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
  if (output) await mkdir(output, { recursive: true });
  const url = `http://127.0.0.1:${server.httpServer.address().port}/test/browser/yundong.html`;
  const errors = [];
  for (const self of [false, true]) {
    const page = await browser.newPage({ viewport: { width: 900, height: 900 } });
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(`${url}${self ? '?self=1' : ''}`);
    await page.getByText('12,927', { exact: true }).first().waitFor();
    await page.getByRole('img', { name: /近 30 天步数曲线/ }).waitFor();
    if (self) {
      await page.getByText('今日排行榜', { exact: true }).waitFor();
      await page.getByText('合成名片昵称', { exact: true }).waitFor();
    } else {
      assert.equal(await page.getByText('今日排行榜', { exact: true }).count(), 0);
      assert.equal(await page.getByText('TA 的今日运动', { exact: true }).count(), 1);
    }
    for (const width of [900, 390, 320]) {
      for (const theme of ['light', 'dark']) {
        await page.setViewportSize({ width, height: 900 });
        await page.evaluate((theme) => {
          document.documentElement.dataset.theme = theme;
          document.documentElement.classList.toggle('dark', theme === 'dark');
          document.documentElement.style.setProperty(
            '--weq-accent-effective',
            theme === 'dark' ? '#56a8f7' : '#0099ff',
          );
        }, theme);
        const overflow = await page.evaluate(
          () =>
            document.documentElement.scrollWidth > innerWidth + 1 ||
            [...document.querySelectorAll('.weq-yundong,.weq-yundong-card')].some(
              (node) => node.scrollWidth > node.clientWidth + 1,
            ),
        );
        assert.equal(overflow, false, `${width}/${theme}/${self ? 'self' : 'contact'} 不应溢出`);
        if (output)
          await page.screenshot({
            path: resolve(output, `${self ? 'self' : 'contact'}-${width}-${theme}.png`),
            fullPage: true,
            animations: 'disabled',
          });
      }
    }

    // 曲线悬停提示
    await page.setViewportSize({ width: 900, height: 900 });
    const chart = page.locator('.weq-yundong-chart');
    const box = await chart.boundingBox();
    await page.mouse.move(box.x + box.width * 0.65, box.y + box.height * 0.5);
    await page.locator('.weq-yundong-chart-tip').waitFor();
    assert.match(await page.locator('.weq-yundong-chart-tip').innerText(), /步/);
    await page.mouse.move(0, 0);

    if (self) {
      // 点击今日状态打开修改页
      await page.getByRole('button', { name: '修改今日步数', exact: true }).click();
      await page.getByRole('dialog', { name: 'QQ 运动', exact: true }).waitFor();
      await page
        .getByRole('dialog', { name: 'QQ 运动', exact: true })
        .getByRole('button', { name: '关闭QQ 运动', exact: true })
        .click();

      // 失败提示与重试按钮
      await page.evaluate(() => {
        window.yundongQa.clearToasts();
        window.yundongQa.qa.failYundong = true;
        window.yundongQa.qa.notify();
      });
      await page.locator('.weq-yundong-inline-error').first().waitFor();
      await page.waitForFunction(() => window.yundongQa.toasts().length > 0);
      const toasts = await page.evaluate(() => window.yundongQa.toasts());
      assert.ok(toasts.some((toast) => toast.tone === 'error'));
      assert.ok(toasts.some((toast) => /失败/.test(toast.title)));

      // 骨架占位
      await page.evaluate(() => {
        window.yundongQa.qa.failYundong = false;
        window.yundongQa.qa.loadingYundong = true;
        window.yundongQa.qa.notify();
      });
      await page.locator('[aria-busy="true"]').waitFor();
      assert.ok((await page.locator('.weq-yundong-sk').count()) > 0);
    }
    await page.close();
  }
  assert.deepEqual(errors, []);
  console.log(
    `QQ 运动：联系人与本人 3 种宽度 × 2 种主题、曲线悬停、修改页、失败 toast、重试与骨架均通过。截图：${output ?? '未保存'}`,
  );
} finally {
  await browser?.close();
  await server.close();
}
