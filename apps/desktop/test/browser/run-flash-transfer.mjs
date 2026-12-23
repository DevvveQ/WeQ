import assert from 'node:assert/strict';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwind from '@tailwindcss/vite';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdir } from 'node:fs/promises';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const { chromium } = await import(process.env.WEQ_PLAYWRIGHT_IMPORT ?? 'playwright');
const server = await createServer({
  configFile: false,
  define: { 'import.meta.env.VITE_WEQ_TARGET': JSON.stringify('web') },
  root,
  cacheDir: resolve(root, 'node_modules/.vite-flash-transfer'),
  plugins: [react(), tailwind()],
  resolve: {
    alias: [
      {
        find: /^.*\/trpc\/client$/,
        replacement: resolve(root, 'test/browser/flash-transfer.stub.ts'),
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
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.hostname === '127.0.0.1' && url.pathname.startsWith('/_asset/fileicon/'))
      return route.fulfill({
        path: resolve(root, '../../resources/fileicon', url.pathname.split('/').at(-1)),
      });
    return url.hostname === '127.0.0.1' || url.protocol === 'data:'
      ? route.continue()
      : route.abort();
  });
  await page.goto(
    `http://127.0.0.1:${server.httpServer.address().port}/test/browser/flash-transfer.html`,
  );
  await page.locator('.weq-ft-card').first().waitFor();
  const images = await page.evaluate(async () => {
    const { composeFlashCover } = await import(
      '/src/renderer/src/im-template/template/flashComposer.shared.ts'
    );
    const canvas = document.createElement('canvas');
    canvas.width = 600;
    canvas.height = 1200;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#cf2c30';
    ctx.fillRect(0, 0, 600, 1200);
    const jpeg = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg'));
    const file = new File([jpeg], 'portrait.jpg', { type: 'application/octet-stream' });
    const single = await composeFlashCover([file]);
    const image = new Image();
    image.src = single.previewDataUrl;
    await image.decode();
    return {
      kind: single.kind,
      distinct: single.url !== single.previewDataUrl,
      size: [image.naturalWidth, image.naturalHeight],
      iconsOnly: !!(await composeFlashCover([file], true)).previewDataUrl,
      multiple: !!(await composeFlashCover([file, file])).previewDataUrl,
    };
  });
  assert.deepEqual(images, {
    kind: '图片预览',
    distinct: true,
    size: [256, 512],
    iconsOnly: false,
    multiple: false,
  });
  await page.getByRole('checkbox', { name: '全选', exact: true }).check();
  if (process.env.WEQ_STYLE_ARTIFACTS)
    await mkdir(process.env.WEQ_STYLE_ARTIFACTS, { recursive: true });
  for (const [theme, width, background, accent] of [
    ['light', 1280, 'plain', '#075c30'],
    ['dark', 1280, 'grid', '#fff3a1'],
    ['light', 390, 'paper', '#ffffff'],
    ['system', 390, 'dots', '#000000'],
    ['light', 1280, 'wash', '#8b5cf6'],
    ['dark', 390, 'telegram', '#73cab8'],
  ]) {
    await page.setViewportSize({ width, height: 844 });
    await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
    await page.evaluate(
      ([theme, accent, background]) => window.flashFixture(theme, accent, background),
      [theme, accent, background],
    );
    const issues = await page.evaluate(async () => {
      // 视口变窄后，浮窗在下一帧重新限位。等浏览器绘制后再读边界。
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const failures = [];
      const box = document.querySelector('.weq-ft').getBoundingClientRect();
      if (box.left < 0 || box.right > innerWidth || box.bottom > innerHeight)
        failures.push('窗口溢出');
      for (const node of document.querySelectorAll('.weq-ft-card, .weq-ft-foot, .weq-ft-head')) {
        if (node.scrollWidth > node.clientWidth) failures.push('内容溢出');
      }
      if (
        [...document.querySelectorAll('.weq-ft-card-icon')].some(
          (img) => !img.complete || img.naturalWidth === 0,
        )
      )
        failures.push('文件图标未渲染');
      if (document.querySelectorAll('.weq-ft-card-checked').length !== 5)
        failures.push('选择状态错误');
      const button = document.querySelector('.weq-ft-btn-primary').getBoundingClientRect();
      if (button.width < 88 || button.height < 34) failures.push('下载按钮尺寸错误');
      return failures;
    });
    if (issues.length) throw new Error(`${theme}/${width}: ${issues.join(', ')}`);
    if (process.env.WEQ_STYLE_ARTIFACTS)
      await page.screenshot({
        path: resolve(process.env.WEQ_STYLE_ARTIFACTS, `flash-${theme}-${width}-${background}.png`),
      });
  }
  // 从消息气泡打开时，浮窗虽挂在 body 下，React 事件仍经过消息列表的框选处理器。
  await page.setViewportSize({ width: 1280, height: 844 });
  await page.goto(new URL('?chat', page.url()).href);
  await page.locator('.weq-flash-card').click();
  const folder = page.locator('[data-flash-file-id="lessons"]');
  const checkbox = folder.getByRole('checkbox');
  await checkbox.check();
  await checkbox.uncheck();
  await folder.click({ modifiers: ['Control'] });
  assert.equal(await checkbox.isChecked(), true);
  await folder.locator('.weq-ft-card-name').click();
  const lesson = page.getByText('第一课.pdf', { exact: true });
  await lesson.waitFor({ timeout: 5000 });
  assert.equal(await page.locator('.weq-ft-crumb-current').innerText(), '课程讲义');
  const back = page.getByRole('button', { name: '返回上一级' });
  await back.click();
  await folder.press('Enter');
  await lesson.waitFor({ timeout: 5000 });
  await back.click();
  await page.locator('.weq-ft-card').filter({ hasText: '项目源码.zip' }).click();
  await page.getByText('index.ts', { exact: true }).waitFor({ timeout: 5000 });
  assert.equal(await page.locator('.weq-ft-crumb-current').innerText(), '项目源码.zip');

  // 同一会话中复现大图本地命中、远端晚到和一直不可用三种情况。
  const reads = { local: 0, late: 0, missing: 0 };
  const requests = [];
  const serve = (route, width) =>
    route.fulfill({
      contentType: 'image/svg+xml',
      body: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="12"/>`,
    });
  await page.route('**/_avatar/fetch?**', (route) => {
    const source = new URL(new URL(route.request().url()).searchParams.get('src'));
    if (source.pathname === '/folder') return serve(route, 10);
    const id = source.pathname.slice(1);
    reads[id]++;
    if (id === 'late' && reads[id] >= 2) return serve(route, 30);
    return route.fulfill({ status: 404 });
  });
  await page.route('**/_media/flashcover?**', (route) => {
    const query = new URL(route.request().url()).searchParams;
    requests.push(query.get('size'));
    return query.get('id') === 'local' ? serve(route, 20) : route.fulfill({ status: 404 });
  });
  await page.clock.install();
  await page.setViewportSize({ width: 900, height: 1100 });
  await page.goto(new URL('?covers', page.url()).href);
  const checkWidths = (widths) =>
    page.waitForFunction(
      (expected) => {
        const images = document.querySelectorAll('.weq-flash-cover');
        return (
          images.length === expected.length &&
          expected.every((w, i) => images[i].naturalWidth === w)
        );
      },
      widths,
      { timeout: 5000 },
    );
  await checkWidths([20, 10, 10]);
  assert.deepEqual(requests, ['0', '0', '0']);
  assert.equal(await page.locator('.weq-flash-desc').first().innerText(), '4.8 MB · 14 天后过期');
  await page.clock.fastForward(11000);
  await checkWidths([20, 30, 10]);
  assert.deepEqual(reads, { local: 1, late: 2, missing: 2 });
  for (const delay of [41000, 121000]) {
    // 页面可能早已处于 networkidle，需等本轮封面请求失败后再推进重试时钟。
    const missing = page.waitForResponse(
      (response) => {
        const url = new URL(response.url());
        return (
          url.pathname === '/_avatar/fetch' && url.searchParams.get('src')?.endsWith('/missing')
        );
      },
      { timeout: 5000 },
    );
    await page.clock.fastForward(delay);
    await (await missing).finished();
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
  }
  await page.clock.fastForward(300000);
  await page.waitForLoadState('networkidle');
  assert.deepEqual(reads, { local: 1, late: 2, missing: 4 });
  await checkWidths([20, 30, 10]);
  if (errors.length) throw new Error(errors.join('\n'));
  console.log(
    '闪传浏览器验证通过，覆盖 6 组主题与窗口组合、聊天浮窗选择和目录导航、压缩包展开、封面回退与重试。',
  );
} finally {
  await browser?.close();
  await server.close();
}
