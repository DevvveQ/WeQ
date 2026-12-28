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
  cacheDir: resolve(root, 'node_modules/.cache/shell-frame-vite'),
  plugins: [react(), tailwind()],
  resolve: {
    alias: [
      {
        find: /^.*\/trpc\/client$/,
        replacement: resolve(root, 'test/browser/shell-frame.stub.ts'),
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
  browser = await chromium.launch({
    headless: true,
    ...(process.env.WEQ_BROWSER_EXECUTABLE
      ? { executablePath: process.env.WEQ_BROWSER_EXECUTABLE }
      : {}),
  });
  const output = process.env.WEQ_SHELL_FRAME_ARTIFACTS;
  if (output) await mkdir(output, { recursive: true });
  const page = await browser.newPage({ reducedMotion: 'reduce' });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/*', (route) =>
    new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort(),
  );
  await page.goto(
    `http://127.0.0.1:${server.httpServer.address().port}/test/browser/shell-frame.html`,
  );
  await page.waitForSelector('.app-rail .weq-rail-button');
  await page.evaluate(() => window.shellQa.theme.getState().setComponentStyle('yunli'));
  const resize = await page.evaluate(async () => {
    const shell = document.querySelector('.app-shell');
    const handle = shell.querySelector('.sidebar-resize');
    const post = (type, clientX) =>
      handle.dispatchEvent(new PointerEvent(type, { pointerId: 2, bubbles: true, clientX }));
    const writes = new MutationObserver(() => {});
    writes.observe(shell, { attributeFilter: ['style'] });
    post('pointerdown', 300);
    for (let x = 301; x <= 440; x++) post('pointermove', x);
    const beforeFrame = writes.takeRecords().length;
    await new Promise(requestAnimationFrame);
    const preview = getComputedStyle(shell).gridTemplateColumns.split(' ')[1];
    const during = [...window.shellQa.widths];
    post('pointerup', 445);
    post('pointerdown', 300);
    post('pointermove', 10);
    post('pointercancel', 10);
    await new Promise(requestAnimationFrame);
    writes.disconnect();
    return {
      beforeFrame,
      preview,
      during,
      commits: window.shellQa.widths,
      stale: shell.style.getPropertyValue('--weq-drag-width'),
      dragging: document.body.classList.contains('is-resizing-column'),
    };
  });
  assert.deepEqual(resize, {
    beforeFrame: 0,
    preview: '420px',
    during: [],
    commits: [425],
    stale: '',
    dragging: false,
  });
  // 各皮肤下分栏热区不得压入侧栏自定义滚动条区域（[bodyRight - 12, bodyRight - 2]）。
  for (const skin of ['classic', 'qqnt', 'yunli', 'liuli', 'starrail', 's4u']) {
    await page.evaluate((value) => window.shellQa.theme.getState().setComponentStyle(value), skin);
    await page.waitForTimeout(20);
    const clearance = await page.evaluate(() => {
      const body = document.querySelector('.sidebar-body').getBoundingClientRect();
      const handle = document.querySelector('.sidebar-resize').getBoundingClientRect();
      return {
        gap: +(handle.left - (body.right - 2)).toFixed(1),
        width: Math.round(handle.width),
      };
    });
    assert.ok(
      clearance.gap >= 0 && clearance.width >= 6,
      `${skin}: .sidebar-resize 与侧栏滚动条重叠或热区过窄 ${JSON.stringify(clearance)}`,
    );
  }
  await page.evaluate(() => window.shellQa.theme.getState().setComponentStyle('yunli'));
  const report = [];
  for (const [width, height] of [
    [1280, 900],
    [1000, 720],
    [390, 844],
  ]) {
    await page.setViewportSize({ width, height });
    await page.evaluate((width) => {
      document.documentElement.dataset.weqLayout = width <= 760 ? 'single' : 'wide';
    }, width);
    for (const theme of ['light', 'dark']) {
      await page.evaluate((theme) => window.shellQa.theme.getState().setPreference(theme), theme);
      await page.waitForTimeout(60);
      const metrics = await page.evaluate(() => {
        const box = (selector) => {
          const element = document.querySelector(selector);
          if (!element) return null;
          const rect = element.getBoundingClientRect();
          const style = getComputedStyle(element);
          return {
            x: Math.round(rect.x),
            y: Math.round(rect.y),
            w: Math.round(rect.width),
            h: Math.round(rect.height),
            radius: style.borderRadius,
            font: style.fontSize,
          };
        };
        const buttons = [...document.querySelectorAll('.app-rail .weq-rail-button')]
          .map((button) => {
            const rect = button.getBoundingClientRect();
            if (!rect.width || getComputedStyle(button).display === 'none') return null;
            const svg = button.querySelector('svg');
            const svgRect = svg?.getBoundingClientRect();
            return {
              title: button.getAttribute('title'),
              w: Math.round(rect.width),
              h: Math.round(rect.height),
              icon: svgRect ? `${Math.round(svgRect.width)}x${Math.round(svgRect.height)}` : null,
              weight: svg?.dataset.railWeight,
              active: button.getAttribute('aria-current') === 'page',
              radius: getComputedStyle(button).borderRadius,
            };
          })
          .filter(Boolean);
        const home = document.querySelector('.app-title-bar-logo-wrap');
        const plate = getComputedStyle(home, '::before');
        return {
          homeBorder: getComputedStyle(home).borderRightWidth,
          homePlate: [plate.width, plate.height, plate.borderRadius],
          homeFill: plate.backgroundColor,
          homeIcon: box('.app-title-bar-logo'),
          overflow: document.documentElement.scrollWidth > innerWidth + 1,
          bar: box('.app-title-bar'),
          titleLine: getComputedStyle(document.querySelector('.app-title-bar')).borderBottomWidth,
          logo: box('.app-title-bar-logo-wrap'),
          search: box('.weq-titlebar-search'),
          searchBorder: getComputedStyle(document.querySelector('.weq-titlebar-search'))
            .borderWidth,
          searchInput: box('.weq-titlebar-search input'),
          restriction: box('.weq-titlebar-restriction'),
          rail: box('.app-rail'),
          railNavGap: getComputedStyle(document.querySelector('.rail-nav')).rowGap,
          railFooterGap: getComputedStyle(document.querySelector('.rail-footer')).rowGap,
          buttons,
          badges: [...document.querySelectorAll('.app-rail .rail-badge')].map((badge) => {
            const rect = badge.getBoundingClientRect();
            const parent = badge.parentElement.getBoundingClientRect();
            let unclipped = true;
            for (let node = badge.parentElement; node; node = node.parentElement) {
              const style = getComputedStyle(node);
              const clip = node.getBoundingClientRect();
              if (style.overflowX !== 'visible')
                unclipped &&= rect.left >= clip.left && rect.right <= clip.right;
              if (style.overflowY !== 'visible')
                unclipped &&= rect.top >= clip.top && rect.bottom <= clip.bottom;
            }
            return {
              className: badge.className,
              top: rect.top - parent.top,
              right: parent.right - rect.right,
              unclipped,
            };
          }),
          greet: box('.weq-chathome-greet'),
        };
      });
      report.push({ width, theme, ...metrics });
      if (output)
        await page.screenshot({
          path: resolve(output, `${width}-${height}-${theme}.png`),
        });
    }
  }
  const sizes = new Set(report[0].buttons.map((button) => `${button.w}x${button.h}`));
  assert.equal(sizes.size, 1, '左侧 rail 入口尺寸必须一致');
  const railIcons = new Set(report[0].buttons.map((button) => button.icon));
  assert.equal(railIcons.size, 1, '左侧 rail 图标尺寸必须一致');
  assert.ok(railIcons.has('24x24'), '桌面主导航图标应为 24px');
  assert.equal(report[0].railNavGap, '8px', '桌面主导航间距应与底栏一致为 8px');
  assert.equal(report[0].railFooterGap, '8px', '桌面底栏间距应为 8px');
  for (const button of report[0].buttons) {
    if (button.weight) assert.equal(button.weight, button.active ? 'fill' : 'regular');
  }
  for (const row of report) assert.equal(row.overflow, false, `${row.width} 不能横向溢出`);
  for (const row of report) {
    assert.equal(row.searchBorder, '0px', '标题栏搜索框不应有常驻描边');
    assert.equal(row.titleLine, '0px', '标题栏下方不应出现横线');
    assert.equal(row.homeBorder, '0px', '主页按钮旁不应出现竖线');
    assert.deepEqual(row.homePlate, ['36px', '36px', '11px']);
    assert.notEqual(row.homeFill, 'rgba(0, 0, 0, 0)', '主页激活时只给圆角底色着色');
    assert.ok(row.logo.w > row.homeIcon.w && row.logo.h > row.homeIcon.h);
    assert.equal(row.logo.x * 2 + row.logo.w, row.homeIcon.x * 2 + row.homeIcon.w);
    assert.equal(row.logo.y * 2 + row.logo.h, row.homeIcon.y * 2 + row.homeIcon.h);
    assert.ok(row.badges.length >= 3, '必须覆盖消息、联系人及邮箱角标');
    for (const badge of row.badges) {
      assert.equal(
        badge.unclipped,
        true,
        `${row.width}/${row.theme}/${badge.className} 不能被裁切`,
      );
      assert.equal(badge.top, row.width <= 760 ? 2 : 4, '角标顶部统一内收');
      assert.ok(badge.right >= 4, '角标右侧必须留出空间');
    }
  }
  console.log(JSON.stringify({ report, errors }, null, 1));
} finally {
  await browser?.close();
  await server.close();
}
