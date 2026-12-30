import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwind from '@tailwindcss/vite';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdir } from 'node:fs/promises';
import assert from 'node:assert/strict';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const { [process.env.WEQ_BROWSER_ENGINE ?? 'webkit']: engine } = await import(
  process.env.WEQ_PLAYWRIGHT_IMPORT ?? 'playwright'
);
const server = await createServer({
  configFile: false,
  root,
  plugins: [react(), tailwind()],
  define: { 'import.meta.env.VITE_WEQ_TARGET': JSON.stringify('web') },
  resolve: {
    alias: [
      {
        find: /^.*\/trpc\/client$/,
        replacement: resolve(root, 'test/browser/mobile-surfaces.stub.ts'),
      },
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
  browser = await engine.launch({
    headless: true,
    ...(process.env.WEQ_BROWSER_EXECUTABLE
      ? { executablePath: process.env.WEQ_BROWSER_EXECUTABLE }
      : {}),
  });
  await checkNativePager(browser);
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    userAgent: 'Desktop fixture',
  });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/*', (route) =>
    new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort(),
  );
  await page.route('**/_media/album?**', (route) =>
    route.fulfill({
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="30"><rect width="40" height="30" fill="blue"/></svg>',
    }),
  );
  await page.goto(
    `http://127.0.0.1:${server.httpServer.address().port}/test/browser/remote-preload.html`,
  );
  const output = process.env.WEQ_MOBILE_ARTIFACTS;
  if (output) await mkdir(output, { recursive: true });
  const settled = () =>
    page.locator('[data-mobile-transition-page]').first().waitFor({ state: 'detached' });
  await page.waitForSelector('[data-mobile-sidebar-active="false"]', { state: 'attached' });
  const contacts = await page.locator('[data-mobile-sidebar-active="false"]').elementHandle();
  const list = await page.locator('.weq-conversation-window').elementHandle();
  await list.evaluate((el) => {
    el.scrollTop = 420;
  });
  await page.locator('[data-mobile-tab="contacts"]').click();
  await settled();
  assert.equal(await contacts.evaluate((el) => el.dataset.mobileSidebarActive), 'true');
  await page.locator('.app-shell').getByText('我的好友', { exact: true }).click();
  await page.locator('.app-shell').getByText('合成联系人 0', { exact: true }).waitFor();
  await page.locator('[data-mobile-tab="messages"]').click();
  await settled();
  await page.locator('[data-mobile-tab="contacts"]').click();
  await settled();
  assert.equal(
    await contacts.evaluate((el) => el.isConnected && el.dataset.mobileSidebarActive === 'true'),
    true,
  );
  await page.locator('.app-shell').getByText('合成联系人 0', { exact: true }).waitFor();
  // 半程必须同时看见两页，而不是等手势结束才挂载目标画面。
  await page
    .locator('.app-shell-root > .app-shell > .sidebar:not([inert])')
    .dispatchEvent('touchstart', { touches: [{ identifier: 1, clientX: 280, clientY: 400 }] });
  await page
    .locator('.app-shell-root > .app-shell > .sidebar:not([inert])')
    .dispatchEvent('touchmove', {
      touches: [{ identifier: 1, clientX: 85, clientY: 400 }],
      cancelable: true,
    });
  const half = await page.locator('[data-mobile-transition-page]').evaluateAll((pages) =>
    pages.map((el) => ({
      page: el.dataset.mobileTransitionPage,
      left: el.getBoundingClientRect().left,
      right: el.getBoundingClientRect().right,
      text: el.textContent,
    })),
  );
  half.sort((a, b) => a.left - b.left);
  assert.equal(half.length, 2);
  assert.equal(
    await contacts.evaluate((el) => !!el.closest('[data-mobile-transition-page]')),
    true,
  );
  assert.equal(half[0].page, 'contacts');
  assert.equal(half[1].page, 'more');
  assert.ok(Math.abs(half[0].right - half[1].left) < 1);
  assert.ok(half[1].left > 0 && half[1].left < 390);
  assert.ok(half[1].text.includes('QQ 空间'));
  assert.ok(half[1].text.includes('QQ 邮箱'));
  if (output) await page.screenshot({ path: resolve(output, 'contacts-more-half.png') });
  await page
    .locator('.app-shell-root > .app-shell > .sidebar:not([inert])')
    .dispatchEvent('touchcancel', { touches: [] });
  await settled();
  assert.equal(
    await page.locator('[data-mobile-tab="contacts"]').getAttribute('aria-current'),
    'page',
  );
  // 空间进入一帧后就离开，不能挂载内容。
  assert.equal(
    await page.evaluate(async () => {
      window.remotePreloadQa.navigate('qzone');
      await new Promise(requestAnimationFrame);
      const mounted = Boolean(
        document.querySelector('.app-shell .weq-qzn:not([data-qzone-loading-preview])'),
      );
      window.remotePreloadQa.navigate('more');
      return mounted;
    }),
    false,
  );
  await page.waitForTimeout(500);
  assert.equal(
    await page.locator('.app-shell .weq-qzn:not([data-qzone-loading-preview])').count(),
    0,
  );
  const morePage = page.locator('.weq-mobile-navigation > .weq-mobile-more');
  const openQzone = () => morePage.getByRole('button', { name: 'QQ 空间', exact: true }).click();
  await openQzone();
  await settled();
  await page.locator('.app-shell .weq-qzn:not([data-qzone-loading-preview])').waitFor();
  const qzone = await page
    .locator('.app-shell .weq-qzn:not([data-qzone-loading-preview])')
    .elementHandle();
  await page.getByRole('button', { name: '查看空间图片 1' }).tap();
  const picturePreview = page.getByRole('dialog', { name: '图片预览' });
  await picturePreview.waitFor({ timeout: 5000 });
  await page.waitForFunction(
    () => document.querySelector('.weq-lightbox-image')?.naturalWidth > 0,
    undefined,
    { timeout: 5000 },
  );
  await picturePreview.getByRole('button', { name: '关闭预览' }).tap();
  await picturePreview.waitFor({ state: 'detached' });
  await page.getByRole('button', { name: '我的空间', exact: true }).click();
  await page.getByRole('button', { name: '相册', exact: true }).click();
  const album = page.getByRole('button', { name: /^合成相册/ });
  await album.waitFor({ timeout: 5000 });
  await album.click();
  await page.getByText('合成照片', { exact: true }).waitFor({ timeout: 5000 });
  await page.getByRole('button', { name: '返回相册列表' }).click();
  await album.waitFor({ timeout: 5000 });
  await page.getByRole('button', { name: '好友动态', exact: true }).click();
  const workspace = page.locator('.app-shell > .chat-main');
  await workspace.dispatchEvent('touchstart', {
    touches: [{ identifier: 1, clientX: 180, clientY: 400 }],
  });
  await workspace.dispatchEvent('touchmove', {
    touches: [{ identifier: 1, clientX: 120, clientY: 400 }],
    cancelable: true,
  });
  assert.equal(await page.locator('[data-mobile-transition-page]').count(), 0);
  await workspace.dispatchEvent('touchcancel', { touches: [] });
  assert.equal(await qzone.evaluate((el) => el.isConnected), true);
  const startTouch = { identifier: 1, clientX: 12, clientY: 400 };
  const backTouch = { ...startTouch, clientX: 212 };
  await workspace.dispatchEvent('touchstart', { touches: [startTouch] });
  await workspace.dispatchEvent('touchmove', { touches: [backTouch], cancelable: true });
  await workspace.dispatchEvent('touchend', { touches: [], changedTouches: [backTouch] });
  await morePage.waitFor();
  await openQzone();
  await page.locator('.app-shell .weq-qzn:not([data-qzone-loading-preview])').waitFor();
  await page.evaluate(() => history.back());
  await morePage.waitFor();
  let gestureCases = 0;
  for (const [from, to] of [
    ['messages', 'contacts'],
    ['contacts', 'more'],
    ['more', 'contacts'],
    ['contacts', 'messages'],
  ]) {
    await page.evaluate((from) => window.remotePreloadQa.navigate(from), from);
    await page.waitForTimeout(400);
    const source = page.locator(
      from === 'more'
        ? '.weq-mobile-navigation > .weq-mobile-more'
        : '.app-shell-root > .app-shell > .sidebar:not([inert])',
    );
    const tabs = ['messages', 'contacts', 'more'];
    const forward = tabs.indexOf(to) > tabs.indexOf(from);
    const x = forward ? 280 : 100;
    await source.dispatchEvent('touchstart', {
      touches: [{ identifier: 1, clientX: x, clientY: 400 }],
    });
    const endTouch = { identifier: 1, clientX: x + (forward ? -195 : 195), clientY: 400 };
    await source.dispatchEvent('touchmove', {
      touches: [endTouch],
      cancelable: true,
    });
    const pair = await page.locator('[data-mobile-transition-page]').evaluateAll((pages) =>
      pages
        .map((el) => {
          const { left, right, top, bottom } = el.getBoundingClientRect();
          return {
            tab: el.dataset.mobileTransitionPage,
            left,
            right,
            top,
            bottom,
            inert: el.inert,
          };
        })
        .sort((a, b) => a.left - b.left),
    );
    assert.deepEqual(
      pair.map((p) => p.tab),
      forward ? [from, to] : [to, from],
    );
    assert.equal(pair.find((p) => p.tab === to).inert, true);
    assert.ok(Math.abs(pair[0].right - pair[1].left) < 1, JSON.stringify(pair));
    assert.ok(
      Math.abs(pair[0].top - pair[1].top) < 1 && Math.abs(pair[0].bottom - pair[1].bottom) < 1,
      JSON.stringify(pair),
    );
    if (from === 'messages' || to === 'messages') {
      assert.equal(await list.evaluate((el) => el.isConnected && el.scrollTop), 420);
    }
    await source.dispatchEvent('touchend', { touches: [], changedTouches: [endTouch] });
    await settled();
    assert.equal(
      await page.locator(`[data-mobile-tab="${to}"]`).getAttribute('aria-current'),
      'page',
    );
    gestureCases++;
  }
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const source = page.locator('.app-shell-root > .app-shell > .sidebar:not([inert])');
  await source.dispatchEvent('touchstart', {
    touches: [{ identifier: 1, clientX: 280, clientY: 400 }],
  });
  await source.dispatchEvent('touchmove', {
    touches: [{ identifier: 1, clientX: 85, clientY: 400 }],
    cancelable: true,
  });
  assert.equal(
    await page
      .locator('[data-mobile-transition-page="contacts"]')
      .evaluate((el) => el.style.transform),
    '',
  );
  assert.equal(
    await page
      .locator('[data-mobile-transition-page="contacts"]')
      .evaluate((el) => el.style.opacity),
    '0.5',
  );
  // 第二根手指取消后，后续 touchend 不能再次提交切页。
  await source.dispatchEvent('touchmove', {
    touches: [
      { identifier: 1, clientX: 85, clientY: 400 },
      { identifier: 2, clientX: 90, clientY: 400 },
    ],
    cancelable: true,
  });
  await source.dispatchEvent('touchend', { touches: [] });
  await settled();
  assert.equal(
    await page.locator('[data-mobile-tab="messages"]').getAttribute('aria-current'),
    'page',
  );
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  let cases = 0;
  for (const width of [320, 390, 1180]) {
    await page.setViewportSize({ width, height: 844 });
    for (const theme of ['light', 'dark']) {
      await page.evaluate((theme) => {
        window.remotePreloadQa.theme.getState().setPreference(theme);
        window.remotePreloadQa.navigate('contacts');
      }, theme);
      await page.waitForTimeout(250);
      assert.equal(
        await page
          .locator('.app-shell > .sidebar:not([inert]) .sidebar-body')
          .evaluate((el) => el.clientWidth > 0 && el.clientHeight > 0),
        true,
      );
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        true,
      );
      if (output)
        await page.screenshot({ path: resolve(output, `contacts-${width}-${theme}.png`) });
      cases++;
    }
  }
  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify({
      cases,
      retainedLists: true,
      qzoneSettling: true,
      qzoneBackToMore: true,
      qzoneFeedPictureTap: true,
      qzoneAlbums: true,
      gestureCases,
      halfwayPages: half.map((p) => ({ page: p.page, left: p.left, right: p.right })),
      errors,
    }),
  );
} finally {
  await browser?.close();
  await server.close();
}

async function checkNativePager(browser) {
  const chromium = engine.name() === 'chromium';
  const page = await browser.newPage({
    hasTouch: true,
    isMobile: true,
    viewport: { width: 375, height: 610 },
    userAgent: chromium
      ? 'Mozilla/5.0 (Linux; Android 15; Mobile) AppleWebKit/537.36 WeQRemote'
      : 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 WeQRemote',
  });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/*', (route) =>
    new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort(),
  );
  await page.goto(
    `http://127.0.0.1:${server.httpServer.address().port}/test/browser/remote-preload.html`,
    { timeout: 90000 },
  );
  const pager = page.locator('[data-mobile-pager]');
  await pager.waitFor();
  const tabs = ['messages', 'contacts', 'more'];
  const at = async (index) => {
    await page.waitForFunction(
      ({ tab, index }) => {
        const node = document.querySelector('[data-mobile-pager]');
        return (
          node &&
          Math.abs(node.scrollLeft - node.clientWidth * index) < 1 &&
          document.querySelector('[data-mobile-tab][aria-current="page"]')?.dataset.mobileTab ===
            tab
        );
      },
      { tab: tabs[index], index },
      { timeout: 6000 },
    );
    const geometry = await page.evaluate(
      ({ tabs, index }) => {
        const node = document.querySelector('[data-mobile-pager]');
        const width = node.clientWidth;
        const baseLeft = node.getBoundingClientRect().left;
        return tabs.map((tab, col) => {
          const el = node.querySelector(`:scope > [data-mobile-root-page="${tab}"]`);
          const style = el ? getComputedStyle(el) : null;
          return {
            tab,
            expectedLeft: Math.round((col - index) * width),
            actualLeft: el ? Math.round(el.getBoundingClientRect().left - baseLeft) : null,
            transform: style?.transform ?? null,
            visibility: style?.visibility ?? null,
          };
        });
      },
      { tabs, index },
    );
    for (const item of geometry) {
      assert.equal(item.transform, 'none', JSON.stringify(geometry));
      assert.equal(item.visibility, 'visible', JSON.stringify(geometry));
      assert.ok(
        item.actualLeft !== null && Math.abs(item.actualLeft - item.expectedLeft) <= 1,
        JSON.stringify(geometry),
      );
    }
  };
  await at(0);
  const cdp = chromium ? await page.context().newCDPSession(page) : null;
  const drag = async (from, to) => {
    const sign = to > from ? -1 : 1;
    const x = sign < 0 ? 338 : 37;
    await pager.evaluate((node) => {
      window.dragPositions = [];
      node.onscroll = () => window.dragPositions.push(node.scrollLeft);
    });
    if (cdp) {
      await cdp.send('Input.synthesizeScrollGesture', {
        x,
        y: 310,
        xDistance: sign * 290,
        yDistance: 0,
        speed: 420,
        gestureSourceType: 'touch',
        preventFling: true,
      });
    } else {
      // 移动 WebKit 不支持合成滚轮事件，驱动真实滚动容器核对中间位置和页面交接。
      await pager.evaluate(
        (el, delta) => el.scrollBy({ left: delta, behavior: 'smooth' }),
        -sign * 290,
      );
    }
    await at(to);
    const intermediate = await pager.evaluate((node) =>
      window.dragPositions.filter(
        (x) => Math.abs(x / node.clientWidth - Math.round(x / node.clientWidth)) > 0.01,
      ),
    );
    assert.ok(new Set(intermediate).size >= 2, '拖动期间应有多个不同的滚动位置');
  };
  if (cdp) {
    await cdp.send('Input.synthesizeScrollGesture', {
      x: 180,
      y: 410,
      xDistance: 0,
      yDistance: -180,
      speed: 400,
      gestureSourceType: 'touch',
      preventFling: true,
    });
    await page.waitForFunction(
      () => document.querySelector('.weq-conversation-window').scrollTop > 0,
    );
    await at(0);
  }
  await drag(0, 1);
  await drag(1, 2);
  const more = page.locator('[data-mobile-root-page="more"]');
  const saved = await more.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
    return el.scrollTop;
  });
  assert.ok(saved > 0);
  assert.ok(
    await more.evaluate(
      (el) =>
        el.lastElementChild.getBoundingClientRect().bottom <=
        document.querySelector('.weq-mobile-tabs').getBoundingClientRect().top + 1,
    ),
  );
  await page.evaluate(() => window.remotePreloadQa.navigate('qzone'));
  await pager.waitFor({ state: 'detached' });
  await page.evaluate(() => window.remotePreloadQa.navigate('more'));
  await at(2);
  assert.equal(await more.evaluate((el) => el.scrollTop), saved);
  await drag(2, 1);
  await drag(1, 0);
  await page.evaluate(async () => {
    document.querySelector('[data-mobile-tab="more"]').click();
    await new Promise((resolve) => setTimeout(resolve, 8));
    document.querySelector('[data-mobile-tab="messages"]').click();
  });
  await page.waitForTimeout(600);
  await at(0);
  await page.locator('[data-mobile-tab="more"]').click();
  await at(2);
  await page.setViewportSize({ width: 390, height: 844 });
  await at(2);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await pager.waitFor({ state: 'detached' });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await at(2);
  assert.deepEqual(errors, []);
  await page.close();
  console.log('Remote 主标签连续横滑、短屏末项、位置恢复、快速反向点击与减少动态效果通过');
}
