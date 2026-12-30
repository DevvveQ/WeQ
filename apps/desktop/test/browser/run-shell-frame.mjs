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
  optimizeDeps: { entries: ['test/browser/shell-frame.html'] },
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
  // 校验全局搜索与群聊侧栏跨皮肤对齐、状态胶囊统一样式与无位移，以及签名拖拽区域。
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.evaluate(() => {
    document.documentElement.dataset.weqLayout = 'wide';
    window.shellQa.theme.getState().setPreference('light');
    window.shellQa.setGroupChat(true);
  });
  await page.waitForSelector('.group-info-panel.weq-group-sections');
  for (const width of [1280, 1440, 1560]) {
    await page.setViewportSize({ width, height: 900 });
    for (const skin of ['yunli', 'liuli', 'classic', 'qqnt', 'starrail', 's4u', 'retro']) {
      await page.evaluate(
        (value) => window.shellQa.theme.getState().setComponentStyle(value),
        skin,
      );
      await page.waitForTimeout(20);
      const check = await page.evaluate((skin) => {
        const search = document
          .querySelector('.app-title-bar .weq-titlebar-search')
          .getBoundingClientRect();
        const target =
          skin === 'yunli' || skin === 'liuli'
            ? document.querySelector('.group-info-panel.weq-group-sections').getBoundingClientRect()
            : document
                .querySelector('.group-info-panel.weq-group-sections > .weq-group-summary')
                .getBoundingClientRect();
        const sig = document.querySelector('.app-title-bar-signature');
        const sigRect = sig.getBoundingClientRect();
        const sigStyle = getComputedStyle(sig);
        const status = document.querySelector('.weq-title-online-status');
        const statusRect = status.getBoundingClientRect();
        const statusStyle = getComputedStyle(status);
        const railButtons = [...document.querySelectorAll('.app-rail .weq-rail-button')]
          .map((button) => {
            const rect = button.getBoundingClientRect();
            const style = getComputedStyle(button);
            if (!rect.width || style.display === 'none') return null;
            const svg = button.querySelector('svg');
            const svgRect = svg?.getBoundingClientRect();
            return {
              title: button.getAttribute('title'),
              size: `${Math.round(rect.width)}x${Math.round(rect.height)}`,
              radius: style.borderRadius,
              icon: svgRect ? `${Math.round(svgRect.width)}x${Math.round(svgRect.height)}` : null,
            };
          })
          .filter(Boolean);
        return {
          leftDelta: +(search.left - target.left).toFixed(2),
          rightDelta: +(search.right - target.right).toFixed(2),
          widthDelta: +(search.width - target.width).toFixed(2),
          sigDrag: sigStyle.getPropertyValue('-webkit-app-region').trim(),
          sigHeight: Math.round(sigRect.height),
          statusHeight: Math.round(statusRect.height),
          sigRadius: sigStyle.borderRadius,
          statusRadius: statusStyle.borderRadius,
          sigPadding: sigStyle.padding,
          statusPadding: statusStyle.padding,
          railButtons,
        };
      }, skin);
      if (width === 1280) {
        const sizes = new Set(check.railButtons.map((button) => button.size));
        const radii = new Set(check.railButtons.map((button) => button.radius));
        const icons = new Set(check.railButtons.map((button) => button.icon));
        assert.equal(
          sizes.size,
          1,
          `${skin}: 左侧 rail 入口尺寸必须一致 ${JSON.stringify(check.railButtons)}`,
        );
        assert.equal(
          radii.size,
          1,
          `${skin}: 左侧 rail 入口圆角必须一致 ${JSON.stringify(check.railButtons)}`,
        );
        assert.equal(
          icons.size,
          1,
          `${skin}: 左侧 rail 图标尺寸必须一致 ${JSON.stringify(check.railButtons)}`,
        );
      }
      assert.ok(
        Math.abs(check.leftDelta) <= 0.5 &&
          Math.abs(check.rightDelta) <= 0.5 &&
          Math.abs(check.widthDelta) <= 0.5,
        `${skin}@${width}: 全局搜索与群聊侧栏未对齐 ${JSON.stringify(check)}`,
      );
      assert.equal(check.sigDrag, 'no-drag', `${skin}@${width}: 签名胶囊应可点击`);
      assert.equal(
        check.sigHeight,
        check.statusHeight,
        `${skin}@${width}: 签名胶囊高度应与在线状态胶囊一致 ${JSON.stringify(check)}`,
      );
      assert.equal(check.sigHeight, 28, `${skin}@${width}: 签名胶囊高度应为 28px`);
      assert.equal(
        check.sigRadius,
        check.statusRadius,
        `${skin}@${width}: 签名胶囊圆角应与在线状态胶囊一致`,
      );
      assert.equal(
        check.sigPadding,
        check.statusPadding,
        `${skin}@${width}: 签名胶囊内边距应与在线状态胶囊一致`,
      );
    }
  }
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.evaluate(() => {
    window.shellQa.theme.getState().setComponentStyle('yunli');
  });
  // 验证空间足够时不限制签名长度、多行压成单行、空间不足时省略并悬停提示完整签名，以及点击打开签名历史浮窗。
  const longUnclippedSignature =
    '第一行空间足够时不要截断这段超过两百八十像素的个性签名\n第二行用空格衔接';
  await page.evaluate((value) => window.shellQa.setSignature(value), longUnclippedSignature);
  await page.waitForTimeout(30);
  const unclippedCheck = await page.evaluate(() => {
    const sig = document.querySelector('.app-title-bar-signature');
    const text = sig.querySelector('.app-title-bar-signature-text');
    const rect = sig.getBoundingClientRect();
    return {
      textContent: sig.textContent,
      width: Math.round(rect.width),
      height: Math.round(rect.height),
      truncated: text.scrollWidth > text.clientWidth + 1,
    };
  });
  assert.equal(
    unclippedCheck.textContent,
    '第一行空间足够时不要截断这段超过两百八十像素的个性签名 第二行用空格衔接',
    '多行签名应以空格替换换行并压成单行',
  );
  assert.equal(unclippedCheck.height, 28, '多行签名压平后仍保持 28px 胶囊高度');
  assert.ok(
    unclippedCheck.width > 300,
    `空间足够时不应被 280px 截断 ${JSON.stringify(unclippedCheck)}`,
  );
  assert.equal(
    unclippedCheck.truncated,
    false,
    `空间足够时不应出现省略 ${JSON.stringify(unclippedCheck)}`,
  );

  const overflowSignature =
    '这是一段非常非常长、用来验证顶栏剩余空间不足时能够自然省略且悬停显示全文、同时不挤压在线状态和搜索框对齐的合成个性签名。'.repeat(
      2,
    );
  await page.evaluate((value) => window.shellQa.setSignature(value), overflowSignature);
  await page.waitForTimeout(30);
  const overflowCheck = await page.evaluate(() => {
    const sig = document.querySelector('.app-title-bar-signature');
    const text = sig.querySelector('.app-title-bar-signature-text');
    const statusText = document.querySelector('.weq-title-online-status .weq-online-status-text');
    const search = document
      .querySelector('.app-title-bar .weq-titlebar-search')
      .getBoundingClientRect();
    const target = document
      .querySelector('.group-info-panel.weq-group-sections')
      .getBoundingClientRect();
    return {
      truncated: text.scrollWidth > text.clientWidth + 1,
      statusTruncated: statusText.scrollWidth > statusText.clientWidth + 1,
      searchWidthDelta: +(search.width - target.width).toFixed(2),
    };
  });
  assert.equal(overflowCheck.truncated, true, '超长签名空间不足时应自然省略');
  assert.equal(overflowCheck.statusTruncated, false, '超长签名不应先挤压在线状态');
  assert.ok(
    Math.abs(overflowCheck.searchWidthDelta) <= 0.5,
    `超长签名不应挤压全局搜索对齐 ${JSON.stringify(overflowCheck)}`,
  );
  await page.locator('.app-title-bar-signature').hover();
  await page.waitForSelector('.weq-hover-tooltip', { timeout: 2000 });
  const tooltipText = await page.locator('.weq-hover-tooltip').textContent();
  assert.equal(tooltipText, overflowSignature, '省略态悬停应提示完整签名');

  await page.locator('.app-title-bar-signature').click();
  await page.waitForSelector('.weq-signature-history-dialog', { timeout: 15000 });
  const sigDialogCheck = await page.evaluate(() => {
    const sig = document.querySelector('.app-title-bar-signature').getBoundingClientRect();
    const dialog = document.querySelector('.weq-signature-history-dialog').getBoundingClientRect();
    return { sigBottom: Math.round(sig.bottom), dialogTop: Math.round(dialog.top) };
  });
  assert.ok(
    sigDialogCheck.dialogTop >= sigDialogCheck.sigBottom,
    `签名历史浮窗应从标题栏签名胶囊下方展开 ${JSON.stringify(sigDialogCheck)}`,
  );
  await page.keyboard.press('Escape');
  await page.waitForSelector('.weq-signature-history-dialog', { state: 'detached', timeout: 2000 });
  await page.evaluate(() =>
    window.shellQa.setSignature('一段用于检查标题栏省略效果的合成个性签名'),
  );
  await page.waitForTimeout(20);
  const searchBefore = await page
    .locator('.app-title-bar .weq-titlebar-search')
    .evaluate((node) => {
      const rect = node.getBoundingClientRect();
      return { left: +rect.left.toFixed(2), right: +rect.right.toFixed(2) };
    });
  await page.evaluate(() => {
    window.shellQa.setStatusBadges(true);
    window.shellQa.restricted.setState({
      reasons: [{ code: 'data-access', title: '无法读取 QQ 数据', detail: '测试' }],
    });
  });
  await page.waitForSelector('.app-title-bar-status-group .weq-title-status-indicator');
  await page.waitForTimeout(30);
  const statusCheck = await page.evaluate(() => {
    const search = document
      .querySelector('.app-title-bar .weq-titlebar-search')
      .getBoundingClientRect();
    const chips = [
      ...document.querySelectorAll(
        '.app-title-bar-status-group .weq-title-status-indicator, .app-title-bar-status-group .weq-restricted-indicator:not([aria-hidden="true"])',
      ),
    ].map((node) => {
      const rect = node.getBoundingClientRect();
      const style = getComputedStyle(node);
      return {
        text: node.textContent.trim(),
        right: +rect.right.toFixed(2),
        height: Math.round(rect.height),
        radius: style.borderRadius,
        borderWidth: style.borderTopWidth,
      };
    });
    return {
      search: { left: +search.left.toFixed(2), right: +search.right.toFixed(2) },
      chips,
    };
  });
  assert.equal(statusCheck.chips.length, 3, '应同时显示两个警告胶囊与受限胶囊');
  assert.ok(
    Math.abs(statusCheck.search.left - searchBefore.left) <= 0.5 &&
      Math.abs(statusCheck.search.right - searchBefore.right) <= 0.5,
    `状态胶囊出现后不应挪动全局搜索 ${JSON.stringify({ searchBefore, after: statusCheck.search })}`,
  );
  for (const chip of statusCheck.chips) {
    assert.equal(chip.height, 28, `${chip.text}: 状态胶囊高度应为 28px`);
    assert.equal(chip.radius, '999px', `${chip.text}: 云离下状态胶囊应为胶囊圆角`);
    assert.equal(chip.borderWidth, '1px', `${chip.text}: 警告/受限胶囊应保留 1px 描边`);
    assert.ok(
      chip.right <= statusCheck.search.left - 7.5,
      `${chip.text}: 应位于搜索框左侧并留间距`,
    );
  }
  if (output) {
    await page.screenshot({ path: resolve(output, 'aligned-yunli-light.png') });
    await page.evaluate(() => window.shellQa.theme.getState().setPreference('dark'));
    await page.waitForTimeout(40);
    await page.screenshot({ path: resolve(output, 'aligned-yunli-dark.png') });
    await page.evaluate(() => window.shellQa.theme.getState().setPreference('light'));
    await page.waitForTimeout(20);
  }
  await page.setViewportSize({ width: 720, height: 900 });
  await page.waitForTimeout(30);
  const compactChips = await page.evaluate(() =>
    [
      ...document.querySelectorAll(
        '.app-title-bar-status-group .weq-title-status-indicator, .app-title-bar-status-group .weq-restricted-indicator:not([aria-hidden="true"])',
      ),
    ].map((node) => {
      const rect = node.getBoundingClientRect();
      const span = node.querySelector('span');
      return {
        w: Math.round(rect.width),
        h: Math.round(rect.height),
        spanDisplay: span ? getComputedStyle(span).display : null,
      };
    }),
  );
  assert.equal(compactChips.length, 3);
  for (const chip of compactChips) {
    assert.equal(chip.w, 28, `窄屏下状态胶囊应收成 28px 纯图标 ${JSON.stringify(chip)}`);
    assert.equal(chip.h, 28);
    assert.equal(chip.spanDisplay, 'none');
  }
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.evaluate(() => window.shellQa.setWindowControls('windows'));
  await page.waitForSelector('.app-title-bar-actions');
  const winCheck = await page.evaluate(() => {
    const search = document
      .querySelector('.app-title-bar .weq-titlebar-search')
      .getBoundingClientRect();
    const actions = document.querySelector('.app-title-bar-actions').getBoundingClientRect();
    return {
      searchWidth: Math.round(search.width),
      gapToActions: +(actions.left - search.right).toFixed(2),
    };
  });
  assert.equal(winCheck.searchWidth, 240, '带 Windows 窗口按钮时搜索框维持常规宽度');
  assert.ok(winCheck.gapToActions >= 0, '搜索框不得与窗口控制按钮重叠');
  await page.evaluate(() => {
    window.shellQa.setWindowControls('native');
    window.shellQa.setStatusBadges(false);
    window.shellQa.restricted.setState({ reasons: [] });
    window.shellQa.setGroupChat(false);
  });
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
