import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwind from '@tailwindcss/vite';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const { chromium } = await import(process.env.WEQ_PLAYWRIGHT_IMPORT ?? 'playwright');
const output = resolve(root, 'out/media-placeholders-validation');
await mkdir(output, { recursive: true });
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
  const image = await readFile(resolve(root, '../../resources/qqlevel/penguin.png'));
  const portraitImage = await sharp({
    create: { width: 108, height: 240, channels: 3, background: '#3a7bd5' },
  })
    .png()
    .toBuffer();
  for (const width of [1280, 390, 320])
    for (const theme of ['light', 'dark']) {
      const page = await browser.newPage({ viewport: { width, height: 800 } });
      try {
        const errors = [];
        const requests = [];
        page.on('pageerror', (error) => errors.push(error.message));
        await page.route('**/*', async (route) => {
          const url = new URL(route.request().url());
          if (url.pathname === '/_media/album' || url.pathname === '/_avatar/fetch') {
            requests.push(Object.fromEntries(url.searchParams));
            const srcParam = url.searchParams.get('src') ?? '';
            if (srcParam.endsWith('portrait-video.png'))
              return route.fulfill({ contentType: 'image/png', body: portraitImage });
            const cached = srcParam.endsWith('photo-0.png');
            return url.searchParams.get('ds') === '1' &&
              url.searchParams.get('intent') !== 'interactive' &&
              !cached
              ? route.fulfill({
                  status: 409,
                  headers: { 'Cache-Control': 'no-store' },
                  body: 'deferred',
                })
              : route.fulfill({ contentType: 'image/png', body: image });
          }
          return url.hostname === '127.0.0.1' ? route.continue() : route.abort();
        });
        await page.goto(
          `http://127.0.0.1:${server.httpServer.address().port}/test/browser/contact-card.html?photos=1&data-saver=1`,
        );
        await page.waitForFunction(() => window.contactCardQa && window.mediaPlaceholderQa);
        await page.evaluate((theme) => {
          document.documentElement.dataset.theme = theme;
          document.documentElement.style.setProperty(
            '--weq-accent-effective',
            theme === 'dark' ? '#47bc97' : '#c64556',
          );
          const qa = window.contactCardQa;
          qa.configure({ ...qa.settings, visible: { ...qa.settings.visible, photos: true } });
        }, theme);
        const photos = page.locator('.weq-contact-card .weq-profile-photo');
        await photos.last().scrollIntoViewIfNeeded();
        await page.waitForFunction(() =>
          [...document.querySelectorAll('.weq-profile-photo img')].every((image) => image.complete),
        );
        assert.equal(await photos.count(), 4);
        assert.equal(await photos.locator('.weq-image-placeholder').count(), 3);
        assert.equal(await photos.locator('.weq-shimmer-block').count(), 0);
        const layout = await photos.evaluateAll((nodes) =>
          nodes.map((node) => {
            const bounds = node.getBoundingClientRect();
            const placeholder = node.querySelector('.weq-image-placeholder');
            const fallback = placeholder?.getBoundingClientRect();
            return {
              width: bounds.width,
              height: bounds.height,
              fits:
                !fallback ||
                (Math.abs(fallback.width - bounds.width) <= 2 &&
                  Math.abs(fallback.height - bounds.height) <= 2),
              imageVisible: getComputedStyle(node.querySelector('img')).opacity !== '0',
            };
          }),
        );
        assert.ok(layout.every((item) => item.width >= 40 && item.height >= 40 && item.fits));
        assert.deepEqual(
          layout.map((item) => item.imageVisible),
          [true, false, false, false],
        );
        assert.ok(requests.every((request) => request.ds === '1' && !request.intent));
        await page.screenshot({ path: resolve(output, `${width}-${theme}.png`) });
        const request = page.waitForRequest((request) => {
          const url = new URL(request.url());
          return (
            url.pathname === '/_media/album' && url.searchParams.get('intent') === 'interactive'
          );
        });
        await photos.nth(1).click();
        await request;
        await page.locator('.weq-lightbox-stage img').evaluate((image) => image.decode());
        await page.getByRole('button', { name: '关闭预览', exact: true }).click();
        await page.evaluate(() => window.mediaPlaceholderQa.setEnabled(false));
        await page.waitForFunction(() =>
          [...document.querySelectorAll('.weq-profile-photo img')].every(
            (image) =>
              !new URL(image.src).searchParams.has('ds') &&
              image.complete &&
              image.naturalWidth > 0,
          ),
        );
        await photos
          .locator('img')
          .evaluateAll((images) => Promise.all(images.map((image) => image.decode())));
        await page.waitForFunction(
          () => document.querySelectorAll('.weq-profile-photo .weq-image-placeholder').length === 0,
        );
        // 核对空间单视频/单图/评论小图、行内相册图、富卡片与定位容器的占位几何与无重叠。
        if (width === 1280) {
          await page.goto(
            `http://127.0.0.1:${server.httpServer.address().port}/test/browser/contact-card.html?media-audit=1&data-saver=1`,
          );
          await page.evaluate((theme) => {
            document.documentElement.dataset.theme = theme;
          }, theme);
          await page.waitForSelector(
            '[data-audit="qzone-single-video"] .weq-image-placeholder-hint',
          );
          await page.waitForSelector('[data-audit="card-preview"] button.weq-card-load-image');
          await page.waitForSelector(
            '[data-audit="qzone-multi-portrait-video"] .weq-qzn-video-play',
          );
          await page.screenshot({ path: resolve(output, `audit-${theme}.png`), fullPage: true });
          const audit = await page.evaluate(() => {
            const fits = (outer, inner) => {
              const a = outer.getBoundingClientRect();
              const b = inner.getBoundingClientRect();
              return (
                a.width > 0 &&
                a.height > 0 &&
                Math.abs(a.width - b.width) <= 2 &&
                Math.abs(a.height - b.height) <= 2 &&
                Math.abs(a.top - b.top) <= 2 &&
                Math.abs(a.left - b.left) <= 2
              );
            };
            const noOverlap = (holder) => {
              const svg = holder.querySelector('svg')?.getBoundingClientRect();
              const hint = holder.querySelector('.weq-image-placeholder-hint');
              if (!svg || !hint || getComputedStyle(hint).display === 'none') return true;
              const h = hint.getBoundingClientRect();
              return svg.bottom <= h.top + 1;
            };
            const videoBox = document.querySelector(
              '[data-audit="qzone-single-video"] .weq-qzn-video',
            );
            const videoBtn = videoBox.querySelector('.weq-qzn-video-open');
            const videoPh = videoBtn.querySelector('.weq-image-placeholder');
            const picBtn = document.querySelector(
              '[data-audit="qzone-single-picture"] .weq-qzn-picture',
            );
            const picPh = picBtn.querySelector('.weq-image-placeholder');
            const commentHints = [
              ...document.querySelectorAll(
                '[data-audit="qzone-comment-grid"] .weq-image-placeholder-hint',
              ),
            ].map((node) => getComputedStyle(node).display);
            const smallCard = document.querySelector(
              '[data-audit="card-preview"] .weq-ark-preview-small',
            );
            const smallCardText = getComputedStyle(
              smallCard.querySelector('.weq-card-load-image-text'),
            ).display;
            const coverCard = document.querySelector(
              '[data-audit="card-preview"] .weq-dynamic-cover',
            );
            const mapBtn = document.querySelector('[data-audit="card-preview"] .weq-ark-map-img');
            const portraitVideoBox = document.querySelector(
              '[data-audit="qzone-multi-portrait-video"] .weq-qzn-video',
            );
            const portraitVideoBtn = portraitVideoBox.querySelector('.weq-qzn-video-open');
            const portraitPlay = portraitVideoBox.querySelector('.weq-qzn-video-play');
            const pBoxRect = portraitVideoBox.getBoundingClientRect();
            const pPlayRect = portraitPlay?.getBoundingClientRect();
            const parents = [...document.querySelectorAll('[data-bound-parent]')].map((el) =>
              fits(el, el.querySelector('.weq-image-placeholder')),
            );
            return {
              videoHeight: videoBox.getBoundingClientRect().height,
              videoBtnFits: fits(videoBox, videoBtn),
              videoPhFits: fits(videoBox, videoPh),
              videoNoOverlap: noOverlap(videoPh),
              picFits: fits(picBtn, picPh),
              picNoOverlap: noOverlap(picPh),
              commentHintsHidden:
                commentHints.length === 3 && commentHints.every((d) => d === 'none'),
              smallCardTextHidden: smallCardText === 'none',
              coverHeight: coverCard.getBoundingClientRect().height,
              mapPillHeight: mapBtn.getBoundingClientRect().height,
              portraitVideoBtnFits: fits(portraitVideoBox, portraitVideoBtn),
              portraitPlayCentered: Boolean(
                pPlayRect &&
                  pPlayRect.top >= pBoxRect.top &&
                  pPlayRect.bottom <= pBoxRect.bottom &&
                  Math.abs(
                    (pPlayRect.top + pPlayRect.bottom) / 2 - (pBoxRect.top + pBoxRect.bottom) / 2,
                  ) <= 3,
              ),
              parentsBounded: parents.length === 4 && parents.every(Boolean),
            };
          });
          assert.ok(audit.videoHeight >= 118, `单视频框高度异常：${JSON.stringify(audit)}`);
          assert.equal(audit.videoBtnFits, true, `单视频按钮未撑满容器：${JSON.stringify(audit)}`);
          assert.equal(audit.videoPhFits, true, `单视频占位未撑满容器：${JSON.stringify(audit)}`);
          assert.equal(
            audit.videoNoOverlap,
            true,
            `单视频图标与提示重叠：${JSON.stringify(audit)}`,
          );
          assert.equal(audit.picFits, true, `单图占位未撑满容器：${JSON.stringify(audit)}`);
          assert.equal(audit.picNoOverlap, true, `单图图标与提示重叠：${JSON.stringify(audit)}`);
          assert.equal(
            audit.commentHintsHidden,
            true,
            `评论小图提示未自动隐藏：${JSON.stringify(audit)}`,
          );
          assert.equal(
            audit.smallCardTextHidden,
            true,
            `64px 卡片小图文字未隐藏：${JSON.stringify(audit)}`,
          );
          assert.ok(
            audit.coverHeight >= 118,
            `动态封面待加载按钮高度塌陷：${JSON.stringify(audit)}`,
          );
          assert.ok(
            audit.mapPillHeight > 18 && audit.mapPillHeight < 44,
            `地图卡待加载胶囊尺寸异常：${JSON.stringify(audit)}`,
          );
          assert.equal(
            audit.portraitVideoBtnFits,
            true,
            `多图竖屏视频按钮撑破方格：${JSON.stringify(audit)}`,
          );
          assert.equal(
            audit.portraitPlayCentered,
            true,
            `多图竖屏视频播放按钮偏出方格：${JSON.stringify(audit)}`,
          );
          assert.equal(audit.parentsBounded, true, `定位容器占位逃逸：${JSON.stringify(audit)}`);
          // 点击单视频占位加载封面
          await page.locator('[data-audit="qzone-single-video"] .weq-qzn-video-open').click();
          await page.waitForFunction(
            () =>
              document.querySelectorAll('[data-audit="qzone-single-video"] .weq-image-placeholder')
                .length === 0,
          );
          // 点击行内相册图加载
          await page.locator('[data-audit="inline-album"] button.weq-media-inline').click();
          await page.waitForFunction(
            () =>
              document.querySelectorAll('[data-audit="inline-album"] .weq-image-placeholder')
                .length === 0,
          );
        }
        assert.deepEqual(errors, []);
      } finally {
        await page.close();
      }
    }
  console.log(
    '媒体占位验证通过：6 个桌面／移动浅深色场景，缓存图正常显示、占位不溢出、点击预览和解除限制后恢复加载。',
  );
} finally {
  await browser?.close();
  await server.close();
}
