import assert from 'node:assert/strict';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwind from '@tailwindcss/vite';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { mkdir } from 'node:fs/promises';

// 离线浏览器回归：用 ffmpeg 合成视频，不读取账号数据或请求 CDN。
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const { chromium } = await import(process.env.WEQ_PLAYWRIGHT_IMPORT ?? 'playwright');
const output = process.env.WEQ_HOME_BACKDROP_QA;
const showBytes = execFileSync('ffmpeg', [
  '-hide_banner',
  '-loglevel',
  'error',
  '-f',
  'lavfi',
  '-i',
  'testsrc=size=160x320',
  '-frames:v',
  '1',
  '-f',
  'image2pipe',
  '-vcodec',
  'png',
  'pipe:1',
]);
const videoBytes = execFileSync('ffmpeg', [
  '-hide_banner',
  '-loglevel',
  'error',
  '-f',
  'lavfi',
  '-i',
  'testsrc2=size=180x320:rate=24',
  '-t',
  '2',
  '-c:v',
  'libvpx',
  '-f',
  'webm',
  'pipe:1',
]);
const server = await createServer({
  configFile: false,
  root,
  plugins: [react(), tailwind()],
  define: { 'import.meta.env.VITE_WEQ_TARGET': JSON.stringify('web') },
  optimizeDeps: { entries: ['test/browser/home-backdrop.html'] },
  resolve: {
    alias: [
      {
        find: /^.*\/hooks\/useContactCard$/,
        replacement: resolve(root, 'test/browser/home-backdrop.stub.ts'),
      },
      {
        find: /^.*\/trpc\/client$/,
        replacement: resolve(root, 'test/browser/home-backdrop.stub.ts'),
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
  let showRequests = 0;
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/_media/qqshow') {
      showRequests += 1;
      return route.request().headers().referer?.includes('show=broken')
        ? route.fulfill({ status: 404, body: '' })
        : route.fulfill({ contentType: 'image/png', body: showBytes });
    }
    if (url.pathname === '/_media/dress')
      return route.fulfill({ contentType: 'video/webm', body: videoBytes });
    return url.hostname === '127.0.0.1' ? route.continue() : route.abort();
  });
  const report = [];
  if (output) await mkdir(output, { recursive: true });
  for (const [width, height, theme, reducedMotion] of [
    [1000, 700, 'light', 'no-preference'],
    [390, 400, 'dark', 'no-preference'],
    [390, 240, 'light', 'no-preference'],
    [390, 844, 'dark', 'reduce'],
  ]) {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ reducedMotion });
    await page.goto(
      `http://127.0.0.1:${server.httpServer.address().port}/test/browser/home-backdrop.html`,
    );
    await page.locator('video').waitFor({ state: 'attached' });
    await page.evaluate((theme) => {
      document.documentElement.dataset.theme = theme;
      document.documentElement.style.setProperty(
        '--weq-accent-effective',
        theme === 'dark' ? '#47bc97' : '#c64556',
      );
    }, theme);
    const sample = await page.evaluate(async () => {
      const home = document.querySelector('.weq-chathome');
      const video = document.querySelector('video');
      const scroller = home.querySelector('.weq-chathome-content') ?? home;
      const samples = [];
      const start = performance.now();
      while (performance.now() - start < 6000) {
        await new Promise(requestAnimationFrame);
        // 覆盖入场动画尚未结束时滚动，以及逐字换行后继续滚动。
        scroller.scrollTop = samples.length % 60 < 30 ? scroller.scrollHeight : 0;
        samples.push({
          y: video.getBoundingClientRect().y,
          height: video.getBoundingClientRect().height,
          scroll: scroller.scrollTop,
          scrollHeight: scroller.scrollHeight,
        });
      }
      return {
        positions: [...new Set(samples.map((s) => s.y))],
        scrolls: [...new Set(samples.map((s) => s.scroll))],
        heights: [...new Set(samples.map((s) => s.height))],
        scrollHeights: [...new Set(samples.map((s) => s.scrollHeight))],
        frames: video.getVideoPlaybackQuality().totalVideoFrames,
        rate: video.playbackRate,
        paused: video.paused,
        viewportOverflow: document.documentElement.scrollWidth > innerWidth,
      };
    });
    report.push({ width, height, theme, reducedMotion, ...sample });
    if (output) await page.screenshot({ path: resolve(output, `${width}-${height}-${theme}.png`) });

    for (const mode of ['ready', 'off', 'none', 'broken']) {
      const previousRequests = showRequests;
      await page.goto(
        `http://127.0.0.1:${server.httpServer.address().port}/test/browser/home-backdrop.html?show=${mode}`,
      );
      await page.evaluate((theme) => {
        document.documentElement.dataset.theme = theme;
        document.documentElement.style.setProperty(
          '--weq-accent-effective',
          theme === 'dark' ? '#47bc97' : '#c64556',
        );
      }, theme);
      if (mode === 'ready') {
        await page.locator('.weq-chathome-qqshow').waitFor({ state: 'visible' });
        const narrow = width <= 590 || height <= 460;
        if (narrow) {
          const more = page.locator('.weq-home-tags-more');
          await more.waitFor({ state: 'visible' });
          assert.equal(await more.textContent(), '+5');
          await more.click();
        }
        const layout = await page.evaluate(() => {
          const image = document.querySelector('.weq-chathome-qqshow');
          const stage = document.querySelector('.weq-chathome-stage');
          const rect = image.getBoundingClientRect();
          const box = stage.getBoundingClientRect();
          const tags = [...document.querySelectorAll('.weq-home-tag')];
          return {
            loaded: image.complete && image.naturalWidth === 160 && image.naturalHeight === 320,
            fit: getComputedStyle(image).objectFit,
            radius: getComputedStyle(image).borderRadius,
            centered:
              Math.abs(rect.x + rect.width / 2 - box.x - box.width / 2) < 1 &&
              Math.abs(rect.y + rect.height / 2 - box.y - box.height / 2) < 1,
            contained: rect.width <= box.width && rect.height <= box.height,
            tags: tags.length,
            readable: tags.every((tag, i) => {
              const a = tag.getBoundingClientRect();
              return (
                a.width > 0 &&
                tag.scrollWidth <= tag.clientWidth &&
                a.left >= 0 &&
                a.right <= innerWidth &&
                tags.slice(i + 1).every((other) => {
                  const b = other.getBoundingClientRect();
                  return (
                    a.right <= b.left || b.right <= a.left || a.top >= b.bottom || a.bottom <= b.top
                  );
                })
              );
            }),
            avatar: Boolean(stage.querySelector('.weq-orb')),
            overflow: document.documentElement.scrollWidth > innerWidth,
          };
        });
        assert.deepEqual(layout, {
          loaded: true,
          fit: 'contain',
          radius: '0px',
          centered: true,
          contained: true,
          tags: 10,
          readable: true,
          avatar: false,
          overflow: false,
        });
        if (output) {
          await page.waitForTimeout(reducedMotion === 'reduce' ? 100 : 400);
          await page.screenshot({
            path: resolve(output, `${width}-${height}-${theme}-qqshow.png`),
          });
        }
      } else {
        await page.locator('.weq-orb').waitFor({ state: 'visible' });
        if (mode === 'broken')
          await page.waitForFunction(() => !document.querySelector('.weq-chathome-qqshow'));
        else assert.equal(showRequests, previousRequests, `${mode} 不应加载 QQ 秀`);
        assert.equal(await page.locator('.weq-chathome-qqshow').count(), 0);
      }
    }
  }
  for (const [width, height, theme] of [
    [1100, 710, 'dark'],
    [640, 580, 'light'],
    [340, 660, 'dark'],
  ]) {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto(
      `http://127.0.0.1:${server.httpServer.address().port}/test/browser/home-backdrop.html?plain`,
    );
    await page.evaluate((v) => (document.documentElement.dataset.theme = v), theme);
    await page.locator('.weq-home-orbit').waitFor();
    const tag = page.getByText('Minecraft', { exact: true });
    await tag.waitFor();
    assert.equal(await tag.evaluate((node) => node.scrollWidth <= node.clientWidth), true);
    if (output) await page.screenshot({ path: resolve(output, `plain-${width}-${theme}.png`) });
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(
    `http://127.0.0.1:${server.httpServer.address().port}/test/browser/home-backdrop.html?show=ready&delayed`,
  );
  const greeting = page.locator('.weq-chathome-greet');
  const stage = page.locator('.weq-chathome-stage');
  await greeting.waitFor();
  const stageBaseline = await stage.boundingBox();
  const greetingBaseline = await greeting.boundingBox();
  for (const [phase, populated] of [
    [1, '.weq-chathome-qqshow'],
    [2, '.weq-home-tag'],
    [3, '.weq-chathome-hitokoto'],
  ]) {
    await page.evaluate(
      (detail) => window.dispatchEvent(new CustomEvent('weq-home-fixture-phase', { detail })),
      phase,
    );
    await page
      .locator(populated)
      .first()
      .waitFor({ state: phase === 2 ? 'attached' : 'visible' });
    const currentGreeting = await greeting.boundingBox();
    assert.deepEqual(await stage.boundingBox(), stageBaseline, `首页阶段 ${phase} 移动了舞台`);
    assert.deepEqual(currentGreeting, greetingBaseline, `首页阶段 ${phase} 移动了问候语`);
  }
  await page.setViewportSize({ width: 1000, height: 700 });
  for (const layout of ['yunli', 'ring']) {
    await page.goto(new URL('/test/browser/home-backdrop.html?plain&' + layout, page.url()).href);
    const tag = page.getByRole('button', { name: '音乐', exact: true });
    await tag.waitFor();
    const album = page.getByRole('region', { name: '音乐相册' });
    assert.equal(await album.count(), 0);
    await tag.click();
    await album
      .getByText('暂无照片')
      .waitFor({ timeout: 5000 })
      .catch(async (error) => {
        throw new Error(
          JSON.stringify({
            layout,
            errors,
            album: await album.allTextContents(),
            expanded: await tag.getAttribute('aria-expanded').catch(() => null),
          }),
          { cause: error },
        );
      });
    await page.keyboard.press('Escape');
    await album.waitFor({ state: 'hidden' });
    // 等待圆环力导稳定，以同一标签的实际位置衡量拖动距离。
    const box = await tag.boundingBox();
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    const dx = x < 500 ? 220 : -220;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + dx, y + 120);
    try {
      const dragged = await tag.boundingBox();
      assert.ok(Math.abs(dragged.x - box.x - dx) < 12, layout + ' 标签横向没有跟手');
      assert.ok(Math.abs(dragged.y - box.y - 120) < 12, layout + ' 标签纵向没有跟手');
    } finally {
      await page.mouse.up();
    }
    assert.equal(await tag.getAttribute('aria-expanded'), 'false');
    await tag.press('Enter');
    await album.getByText('暂无照片').waitFor();
  }
  console.log(JSON.stringify({ report, errors }));
  assert.deepEqual(errors, []);
  for (const result of report) {
    assert.equal(result.positions.length, 1, `背景在 ${result.width}×${result.height} 上发生移动`);
    assert.equal(result.heights.length, 1);
    assert.equal(result.paused, false);
    assert.equal(result.rate, 1);
    assert.ok(result.frames > 24, '视频实际解码播放，不以空白视频占位通过');
    assert.equal(result.viewportOverflow, false);
  }
  assert.ok(
    report.find((result) => result.height === 240).scrolls.some((value) => value > 0),
    '窄窗口正文仍然可以滚动',
  );
} finally {
  await browser?.close();
  await server.close();
}
