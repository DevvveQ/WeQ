import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwind from '@tailwindcss/vite';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdir } from 'node:fs/promises';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const { chromium } = await import(process.env.WEQ_PLAYWRIGHT_IMPORT ?? 'playwright');
const output = resolve(root, '.artifacts/time-calendar');
const server = await createServer({
  configFile: false,
  root,
  plugins: [react(), tailwind()],
  cacheDir: resolve(root, 'node_modules/.vite-time-calendar'),
  optimizeDeps: {
    entries: [resolve(root, 'test/browser/time-calendar.html')],
    include: ['react', 'react-dom/client'],
  },
  resolve: {
    dedupe: ['react', 'react-dom'],
    alias: [
      {
        find: /^.*\/trpc\/client$/,
        replacement: resolve(root, 'test/browser/time-calendar-fixture.stub.ts'),
      },
      { find: '@renderer', replacement: resolve(root, 'src/renderer/src') },
      { find: '@resources', replacement: resolve(root, '../..', 'resources') },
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
  await page.route('**/*', (route) =>
    new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort(),
  );
  await mkdir(output, { recursive: true });
  const base = `http://127.0.0.1:${server.httpServer.port ?? server.httpServer.address().port}/test/browser/time-calendar.html`;

  async function assertToolbarInViewport(label) {
    const clipped = await page.evaluate(() => {
      const viewport = document.documentElement.clientWidth;
      return [...document.querySelectorAll('.weq-calendar-workspace .weq-page-actions button')]
        .map((button) => {
          const rect = button.getBoundingClientRect();
          return {
            text: button.textContent?.trim() || button.getAttribute('aria-label'),
            left: rect.left,
            right: rect.right,
          };
        })
        .filter((item) => item.left < -1 || item.right > viewport + 1);
    });
    if (clipped.length) throw new Error(`${label} 顶栏按钮被裁切 ${JSON.stringify(clipped)}`);
  }

  async function assertPreviewDrawer(width, label) {
    await page.locator('.weq-timecal-preview').waitFor();
    const layout = await page.evaluate(() => {
      const preview = document.querySelector('.weq-timecal-preview');
      const rect = preview?.getBoundingClientRect();
      const layoutEl = document.querySelector('.weq-timecal-layout');
      const main = document.querySelector('.weq-timecal-main');
      const left = document.querySelector('.weq-timecal-left');
      const cols = layoutEl ? getComputedStyle(layoutEl).gridTemplateColumns : '';
      return {
        overflow:
          document.documentElement.scrollWidth > document.documentElement.clientWidth + 1 ||
          (layoutEl?.scrollWidth ?? 0) > (layoutEl?.clientWidth ?? 0) + 1 ||
          (preview?.scrollWidth ?? 0) > (preview?.clientWidth ?? 0) + 1,
        previewLeft: rect?.left,
        previewRight: rect?.right,
        previewWidth: rect?.width,
        viewport: document.documentElement.clientWidth,
        cols,
        mainDisplay: main ? getComputedStyle(main).display : 'absent',
        leftDisplay: left ? getComputedStyle(left).display : 'absent',
      };
    });
    if (layout.overflow) throw new Error(`打开抽屉后横向溢出 ${label} ${JSON.stringify(layout)}`);
    if (width <= 1040) {
      if (
        layout.previewLeft < -1 ||
        layout.previewRight > layout.viewport + 1 ||
        layout.previewWidth < layout.viewport - 1
      )
        throw new Error(`抽屉没有占满单列 ${label} ${JSON.stringify(layout)}`);
      if (
        layout.mainDisplay !== 'none' ||
        (layout.leftDisplay !== 'none' && layout.leftDisplay !== 'absent')
      )
        throw new Error(`窄屏抽屉仍显示底层列 ${label} ${JSON.stringify(layout)}`);
      if (layout.cols.split(' ').filter(Boolean).length !== 1)
        throw new Error(`窄屏抽屉不是单列 ${label} ${JSON.stringify(layout)}`);
    } else if (layout.previewWidth < 300) {
      throw new Error(`桌面抽屉过窄 ${label} ${JSON.stringify(layout)}`);
    }
  }

  async function openCase({
    width,
    dark = false,
    collapsed = true,
    mode = 'cross',
    missing = false,
    screenshots = false,
  }) {
    const label = `${mode}/${width}/${dark ? 'dark' : 'light'}/collapsed=${collapsed}${missing ? '/missing' : ''}`;
    await page.setViewportSize({ width, height: 900 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const params = new URLSearchParams();
    if (mode === 'cross') {
      params.set('preview', '1');
      params.set('collapsed', collapsed ? '1' : '0');
      if (missing) params.set('missing', '1');
    } else {
      params.set('mode', 'single');
    }
    await page.goto(`${base}?${params}`);
    await page.evaluate((dark) => {
      document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    }, dark);
    // 卡片底色有 140ms 的换肤过渡，等它走完再截浅深色对照。
    await page.waitForTimeout(220);
    await page.locator('.weq-timecal-layout').waitFor();

    if (mode === 'cross') {
      const anchor = page.locator('[data-anchor-id="highlight-2025-205"]');
      await anchor.waitFor();
      if (!(await anchor.getAttribute('class'))?.includes('is-anchor-pulse'))
        throw new Error(`锚点未高亮 ${label}`);
      await page.locator('.weq-otd-quote-text').first().waitFor();
      await assertToolbarInViewport(`主舞台 ${label}`);
      if (screenshots) {
        await page.screenshot({
          path: resolve(output, `main-${width}-${dark ? 'dark' : 'light'}.png`),
          fullPage: false,
        });
      }
      await anchor.locator('.weq-otd-quote-body').click();
    } else {
      if (collapsed) await page.getByRole('button', { name: '收起月历' }).click();
      await page.locator('.weq-overview-calendar-row').first().waitFor();
      await assertToolbarInViewport(`单日 ${label}`);
      await page.locator('.weq-overview-calendar-row').first().click();
    }

    await assertPreviewDrawer(width, label);
    await assertToolbarInViewport(`预览 ${label}`);
    if (mode === 'cross' && !missing) {
      // 420 条消息里目标位于最旧的一页：自动翻完前面的页后，必须真正滚到并高亮它。
      await page.waitForFunction(
        () => {
          const target = document.querySelector('[data-message-id="205"]');
          if (!target?.classList.contains('weq-reply-target-flash')) return false;
          const rect = target.getBoundingClientRect();
          return rect.top >= 0 && rect.bottom <= innerHeight + 1;
        },
        null,
        { timeout: 15000 },
      );
      const targetText = await page.locator('[data-message-id="205"]').innerText();
      if (!targetText.includes('第 25 条'))
        throw new Error(`高亮目标不是第 25 条消息 ${label}: ${targetText}`);
    } else if (mode === 'cross' && missing) {
      await page
        .getByText('当天记录里没找到这条目标消息，可能已被撤回或不在本地。', { exact: true })
        .waitFor({ timeout: 15000 });
      if ((await page.locator('[data-message-id="205"]').count()) !== 0)
        throw new Error(`找不到目标时不应出现高亮目标 ${label}`);
    } else {
      await page.locator('[data-message-id="205"]').waitFor({ timeout: 15000 });
    }
    if (screenshots) {
      await page.screenshot({
        path: resolve(
          output,
          `${missing ? 'missing' : 'preview'}-${width}-${dark ? 'dark' : 'light'}.png`,
        ),
        fullPage: false,
      });
    }
  }

  // 1) 1280 / 390 × 浅深：历年同日主舞台 + 点击高光卡片打开预览抽屉。
  for (const width of [1280, 390]) {
    for (const dark of [false, true]) {
      await openCase({ width, dark, collapsed: true, mode: 'cross', screenshots: true });
    }
  }

  // 2) 1040 / 820 / 390：左栏展开与收起、历年同日与单日都必须单列满宽。
  for (const width of [1040, 820, 390]) {
    for (const collapsed of [false, true]) {
      await openCase({ width, collapsed, mode: 'cross' });
    }
  }

  // 历年同日切月：左侧月历与主舞台一起走到 6 月 20 日。
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${base}?preview=1&collapsed=0`);
  await page.evaluate(() => {
    document.documentElement.dataset.theme = 'light';
  });
  await page.locator('[data-anchor-id="highlight-2025-205"]').waitFor();
  await page.getByRole('button', { name: '下个月' }).click();
  await page.getByText('2025-06-20').first().waitFor();
  const calendarValues = await page
    .locator('.weq-density-calendar select')
    .evaluateAll((elements) => elements.map((element) => element.value));
  if (!calendarValues.includes('2025') || !calendarValues.includes('6'))
    throw new Error(`历年同日切月后左侧月历停在 ${calendarValues.join('/')}，主舞台却已切月`);

  for (const width of [1040, 390]) {
    for (const collapsed of [false, true]) {
      await openCase({ width, collapsed, mode: 'single' });
    }
  }

  // 3) 目标确实不存在时，翻到底后给出明确提示。
  await openCase({
    width: 390,
    collapsed: true,
    mode: 'cross',
    missing: true,
    screenshots: true,
  });

  if (errors.length) throw new Error(`页面报错：${errors.join(' | ')}`);
  console.log('ok', output);
} finally {
  await browser?.close();
  await server.close();
}
