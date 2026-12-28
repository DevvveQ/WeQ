import assert from 'node:assert/strict';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwind from '@tailwindcss/vite';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../..');
const { chromium } = await import(process.env.WEQ_PLAYWRIGHT_IMPORT ?? 'playwright');
const cacheRoot = resolve(root, 'node_modules/.cache');
await mkdir(cacheRoot, { recursive: true });
const cacheDir = await mkdtemp(resolve(cacheRoot, 'intent-history-motion-'));
const server = await createServer({
  configFile: false,
  root,
  cacheDir,
  optimizeDeps: { entries: ['test/browser/timeline.html'] },
  plugins: [react(), tailwind()],
  resolve: {
    alias: [
      { find: /^.*\/trpc\/client$/, replacement: resolve(here, 'trpc.stub.ts') },
      { find: '@renderer', replacement: resolve(root, 'src/renderer/src') },
      { find: '@resources', replacement: resolve(root, '../../resources') },
      { find: '@transport', replacement: resolve(root, 'test/support/transport.stub.ts') },
    ],
  },
  server: { host: '127.0.0.1', port: 0, hmr: false, fs: { allow: [resolve(root, '../..')] } },
});

let browser;
try {
  await server.listen();
  const base = `http://127.0.0.1:${server.httpServer.address().port}/test/browser`;
  browser = await chromium.launch({
    headless: true,
    ...(process.env.WEQ_BROWSER_EXECUTABLE
      ? { executablePath: process.env.WEQ_BROWSER_EXECUTABLE }
      : {}),
  });
  const page = await browser.newPage({
    viewport: { width: 1280, height: 860 },
    reducedMotion: 'no-preference',
  });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/*', (route) =>
    new URL(route.request().url()).hostname === '127.0.0.1' ||
    route.request().url().startsWith('data:')
      ? route.continue()
      : route.abort(),
  );

  const sampleFrames = async (triggerFn, anchorSelector, waitUntilFn, fallbackMs = 260) => {
    await page.evaluate((anchorSel) => {
      window.__samples = [];
      window.__sampling = true;
      const start = performance.now();
      const step = () => {
        const scroll = document.querySelector('.message-scroll');
        const slot = document.querySelector('.weq-int-history-slot');
        const history = document.querySelector('.weq-int-history');
        const suggest = document.querySelector('.weq-int-suggest');
        const anchor = anchorSel ? document.querySelector(anchorSel) : null;
        window.__samples.push({
          t: Math.round(performance.now() - start),
          scrollH: scroll?.getBoundingClientRect().height ?? null,
          scrollTop: scroll?.scrollTop ?? null,
          scrollDistBottom: scroll
            ? scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop
            : null,
          suggestH: suggest?.getBoundingClientRect().height ?? null,
          slotH: slot?.getBoundingClientRect().height ?? null,
          historyClientH: history?.clientHeight ?? null,
          historyScrollTop: history?.scrollTop ?? null,
          historyDistBottom: history
            ? history.scrollHeight - history.clientHeight - history.scrollTop
            : null,
          anchorTop: anchor?.getBoundingClientRect().top ?? null,
          anchorBottom: anchor?.getBoundingClientRect().bottom ?? null,
        });
        if (window.__sampling) requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    }, anchorSelector);
    await triggerFn();
    if (waitUntilFn) {
      await page.waitForFunction(waitUntilFn, undefined, { timeout: 2000 });
      await page.evaluate(
        () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
      );
    } else {
      await page.waitForTimeout(fallbackMs);
    }
    return page.evaluate(() => {
      window.__sampling = false;
      return window.__samples;
    });
  };
  const slotDetached = () => !document.querySelector('.weq-int-history-slot');

  // 1) 长会话（180 条虚拟消息）+ 30 条推荐回复历史，先点消息区并向下拨滚轮，再展开
  await page.goto(`${base}/timeline.html?count=180&entry&intent-history=30`);
  await page.waitForSelector('.weq-int-suggest-bar');
  await page.waitForSelector('[data-message-id="row-1180"]');
  await page.waitForFunction(() => {
    const scroll = document.querySelector('.message-scroll');
    return scroll && scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop <= 2;
  });
  await page.waitForTimeout(100);

  const scrollBox = await page.locator('.message-scroll').boundingBox();
  await page.mouse.click(scrollBox.x + 20, scrollBox.y + scrollBox.height - 20);
  await page.mouse.wheel(0, 120);
  await page.waitForTimeout(50);

  const beforeExpand = await page.evaluate(() => {
    const scroll = document.querySelector('.message-scroll');
    const suggest = document.querySelector('.weq-int-suggest');
    const last = document.querySelector('[data-message-id="row-1180"]');
    return {
      scrollH: scroll.getBoundingClientRect().height,
      suggestH: suggest.getBoundingClientRect().height,
      distBottom: scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop,
      lastBottom: last.getBoundingClientRect().bottom,
    };
  });

  const expandSamples = await sampleFrames(
    () => page.getByLabel('展开回复历史', { exact: true }).click(),
    '[data-message-id="row-1180"]',
    undefined,
    240,
  );
  const firstWithHistory = expandSamples.find((s) => s.historyClientH !== null);
  const lastExpand = expandSamples.at(-1);
  const minScrollH = Math.min(...expandSamples.map((s) => s.scrollH));

  assert.ok(firstWithHistory, '展开后应挂载历史列表');
  assert.ok(
    Math.abs(firstWithHistory.historyDistBottom) <= 1,
    `展开首帧历史列表未贴底: ${JSON.stringify(firstWithHistory)}`,
  );
  assert.ok(
    Math.abs(lastExpand.historyDistBottom) <= 1,
    `展开后历史列表未贴底: ${JSON.stringify(lastExpand)}`,
  );
  assert.ok(
    Math.abs(lastExpand.slotH - 120) <= 1,
    `历史区高度应为 120px，实为 ${lastExpand.slotH}`,
  );
  assert.ok(
    minScrollH >= lastExpand.scrollH - 2,
    `展开首帧消息区被过度挤压再回弹: min=${minScrollH}, final=${lastExpand.scrollH}`,
  );
  assert.ok(
    Math.abs(lastExpand.scrollDistBottom) <= 2,
    `点过消息区后再展开历史，消息区未维持贴底: ${JSON.stringify(lastExpand)}`,
  );

  const lastHistoryText = await page.evaluate(
    () =>
      [...document.querySelectorAll('.weq-int-history-row .weq-int-suggest-text')].at(-1)
        ?.textContent,
  );
  assert.equal(lastHistoryText, '历史回复 30 B');

  // 2) 底部态点按钮还原：逐帧检查平滑回落与卸载瞬间无跳变
  const collapseSamples = await sampleFrames(
    () => page.getByLabel('收起回复历史', { exact: true }).click(),
    '[data-message-id="row-1180"]',
    slotDetached,
  );
  const midCollapse = collapseSamples.filter(
    (s) => s.slotH !== null && s.slotH > 5 && s.slotH < 115,
  );
  const lastWithSlot = collapseSamples.filter((s) => s.slotH !== null).at(-1);
  const firstWithoutSlot = collapseSamples.find(
    (s, i) => i > 0 && s.slotH === null && collapseSamples[i - 1].slotH !== null,
  );
  const finalCollapse = collapseSamples.at(-1);

  assert.ok(midCollapse.length >= 1, `收起动画缺少平滑中间帧: ${midCollapse.length}`);
  assert.ok(lastWithSlot.slotH <= 8, `卸载前历史槽高度未收拢至接近归零: ${lastWithSlot.slotH}`);
  assert.ok(
    Math.abs(firstWithoutSlot.anchorBottom - lastWithSlot.anchorBottom) <= 8,
    `收起卸载瞬间消息跳变过大: before=${lastWithSlot.anchorBottom}, after=${firstWithoutSlot.anchorBottom}`,
  );
  assert.ok(
    Math.abs(finalCollapse.scrollH - beforeExpand.scrollH) <= 0.5,
    '收起后消息区高度未恢复',
  );
  assert.ok(
    Math.abs(finalCollapse.suggestH - beforeExpand.suggestH) <= 0.5,
    '收起后建议条高度未恢复',
  );
  assert.ok(
    Math.abs(finalCollapse.anchorBottom - beforeExpand.lastBottom) <= 1,
    '收起后末条消息位置未恢复',
  );

  // 3) 底部态点消息区还原，随后再次展开仍双贴底
  await page.getByLabel('展开回复历史', { exact: true }).click();
  await page.waitForTimeout(240);
  const clickCollapseSamples = await sampleFrames(
    () => page.mouse.click(scrollBox.x + 20, scrollBox.y + 40),
    '[data-message-id="row-1180"]',
    slotDetached,
  );
  const lastWithSlot2 = clickCollapseSamples.filter((s) => s.slotH !== null).at(-1);
  const firstWithoutSlot2 = clickCollapseSamples.find(
    (s, i) => i > 0 && s.slotH === null && clickCollapseSamples[i - 1].slotH !== null,
  );
  assert.ok(
    Math.abs(firstWithoutSlot2.anchorBottom - lastWithSlot2.anchorBottom) <= 1,
    '点击消息区还原时卸载瞬间消息跳变',
  );

  await page.getByLabel('展开回复历史', { exact: true }).click();
  await page.waitForTimeout(240);
  const afterThirdExpand = await page.evaluate(() => {
    const scroll = document.querySelector('.message-scroll');
    const history = document.querySelector('.weq-int-history');
    return {
      scrollDistBottom: scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop,
      historyDistBottom: history.scrollHeight - history.clientHeight - history.scrollTop,
    };
  });
  assert.ok(afterThirdExpand.scrollDistBottom <= 2, '再次展开后消息区未贴底');
  assert.ok(afterThirdExpand.historyDistBottom <= 1, '再次展开后历史列表未贴底');

  // 4) 手动向上滚历史列表后缩放窗口，不应被强行拉回底部
  await page.locator('.weq-int-history').evaluate((node) => {
    node.scrollTop = 0;
  });
  await page.waitForFunction(
    () =>
      document.querySelector('.weq-int-history-row .weq-int-suggest-text')?.textContent ===
      '历史回复 1 A',
  );
  await page.setViewportSize({ width: 1280, height: 700 });
  await page.waitForTimeout(80);
  const topAfterResize = await page.locator('.weq-int-history').evaluate((node) => node.scrollTop);
  assert.equal(topAfterResize, 0, '手动滚到顶部后缩放窗口不应被强行拽回底部');
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.waitForTimeout(80);
  await page.getByLabel('收起回复历史', { exact: true }).click();
  await page.waitForTimeout(240);

  // 5) 非底部阅读中间历史时展开与还原，锚点消息纹丝不动
  await page.evaluate(() => window.timelineTest.jump('row-1070'));
  await page.waitForSelector('[data-message-id="row-1070"]');
  await page.waitForTimeout(100);
  const anchorBefore = await page
    .locator('[data-message-id="row-1070"]')
    .evaluate((el) => el.getBoundingClientRect().top);
  const midExpandSamples = await sampleFrames(
    () => page.getByLabel('展开回复历史', { exact: true }).click(),
    '[data-message-id="row-1070"]',
    undefined,
    240,
  );
  const midCollapseSamples = await sampleFrames(
    () => page.getByLabel('收起回复历史', { exact: true }).click(),
    '[data-message-id="row-1070"]',
    slotDetached,
  );
  const maxDriftExpand = Math.max(
    ...midExpandSamples.map((s) => Math.abs(s.anchorTop - anchorBefore)),
  );
  const maxDriftCollapse = Math.max(
    ...midCollapseSamples.map((s) => Math.abs(s.anchorTop - anchorBefore)),
  );
  assert.ok(maxDriftExpand <= 1, `阅读中间历史展开时消息漂移: ${maxDriftExpand}`);
  assert.ok(maxDriftCollapse <= 1, `阅读中间历史还原时消息漂移: ${maxDriftCollapse}`);

  // 6) 短会话（5 条消息，margin-block-start: auto）展开与还原
  await page.goto(`${base}/timeline.html?count=5&entry&intent-history=30`);
  await page.waitForSelector('.weq-int-suggest-bar');
  await page.waitForSelector('[data-message-id="row-1005"]');
  await page.waitForTimeout(80);
  const shortBefore = await page
    .locator('[data-message-id="row-1005"]')
    .evaluate((el) => el.getBoundingClientRect().bottom);
  await page.getByLabel('展开回复历史', { exact: true }).click();
  await page.waitForTimeout(240);
  const shortCollapse = await sampleFrames(
    () => page.getByLabel('收起回复历史', { exact: true }).click(),
    '[data-message-id="row-1005"]',
    slotDetached,
  );
  const shortLastSlot = shortCollapse.filter((s) => s.slotH !== null).at(-1);
  const shortFirstGone = shortCollapse.find(
    (s, i) => i > 0 && s.slotH === null && shortCollapse[i - 1].slotH !== null,
  );
  assert.ok(
    Math.abs(shortFirstGone.anchorBottom - shortLastSlot.anchorBottom) <= 1,
    '短会话收起卸载瞬间消息跳变',
  );
  assert.ok(
    Math.abs(shortCollapse.at(-1).anchorBottom - shortBefore) <= 1,
    '短会话收起后位置未恢复',
  );

  // 7) 跨皮肤开合闭合度与贴底检查（含云离独立卡片容器链）
  for (const skin of ['default', 'qqnt', 'liuli', 'yunli', 's4u']) {
    await page.evaluate((s) => {
      document.documentElement.dataset.theme = 'light';
      const shell = document.querySelector('.weq-readonly-chat');
      if (s === 'default') delete document.documentElement.dataset.componentStyle;
      else document.documentElement.dataset.componentStyle = s;
      document.body.classList.toggle('app-shell-root', s === 'yunli');
      shell?.classList.toggle('chat-main', s === 'yunli');
    }, skin);
    await page.waitForTimeout(50);
    if (skin === 'yunli') {
      const radius = await page
        .locator('.weq-int-suggest')
        .evaluate((el) => Number.parseFloat(getComputedStyle(el).borderTopLeftRadius));
      assert.ok(radius > 0, `云离皮肤未命中独立卡片圆角规则: radius=${radius}`);
    }
    const hBefore = await page
      .locator('.weq-int-suggest')
      .evaluate((el) => el.getBoundingClientRect().height);
    await page.getByLabel('展开回复历史', { exact: true }).click();
    await page.waitForTimeout(220);
    const skinExpand = await page.evaluate(() => {
      const h = document.querySelector('.weq-int-history');
      return {
        distBottom: h.scrollHeight - h.clientHeight - h.scrollTop,
        height: h.getBoundingClientRect().height,
      };
    });
    const skinCollapse = await sampleFrames(
      () => page.getByLabel('收起回复历史', { exact: true }).click(),
      '[data-message-id="row-1005"]',
      slotDetached,
    );
    const skinLastSlot = skinCollapse.filter((s) => s.slotH !== null).at(-1);
    const skinFirstGone = skinCollapse.find(
      (s, i) => i > 0 && s.slotH === null && skinCollapse[i - 1].slotH !== null,
    );
    const hAfter = await page
      .locator('.weq-int-suggest')
      .evaluate((el) => el.getBoundingClientRect().height);
    assert.ok(
      skinLastSlot && skinFirstGone,
      `皮肤 ${skin} 未采样到完整收起过渡: ${JSON.stringify({ count: skinCollapse.length, first: skinCollapse[0], last: skinCollapse.at(-1) })}`,
    );
    assert.ok(Math.abs(skinExpand.distBottom) <= 1, `皮肤 ${skin} 展开后历史未贴底`);
    assert.ok(Math.abs(hAfter - hBefore) <= 0.5, `皮肤 ${skin} 收起后建议条高度偏差`);
    assert.ok(
      Math.abs(skinFirstGone.anchorBottom - skinLastSlot.anchorBottom) <= 8,
      `皮肤 ${skin} 收起卸载瞬间消息跳变过大`,
    );
  }

  // 8) 收起中途快速打断再展开：在退场帧内立刻重新展开，确认正常恢复展开且仍贴底
  await page.evaluate(() => {
    delete document.documentElement.dataset.componentStyle;
    document.body.classList.remove('app-shell-root');
    document.querySelector('.weq-readonly-chat')?.classList.remove('chat-main');
  });
  await page.getByLabel('展开回复历史', { exact: true }).click();
  await page.waitForTimeout(220);
  const interruptedDuringClosing = await page.evaluate(
    () =>
      new Promise((resolve) => {
        const toggle = () =>
          document.querySelector('[aria-label="收起回复历史"], [aria-label="展开回复历史"]');
        toggle().click();
        requestAnimationFrame(() => {
          const wasClosing = Boolean(
            document.querySelector('.weq-int-suggest')?.classList.contains('is-history-closing'),
          );
          toggle().click();
          resolve(wasClosing);
        });
      }),
  );
  assert.equal(interruptedDuringClosing, true, '应在 is-history-closing 进行中触发打断');
  await page.waitForTimeout(240);
  const afterInterrupt = await page.evaluate(() => {
    const slot = document.querySelector('.weq-int-history-slot');
    const history = document.querySelector('.weq-int-history');
    return {
      slotH: slot?.getBoundingClientRect().height ?? 0,
      distBottom: history ? history.scrollHeight - history.clientHeight - history.scrollTop : -1,
      closing: document.querySelector('.weq-int-suggest')?.classList.contains('is-history-closing'),
    };
  });
  assert.equal(afterInterrupt.closing, false, '打断收起后不应残留 is-history-closing');
  assert.ok(
    Math.abs(afterInterrupt.slotH - 120) <= 1,
    `打断后历史区高度异常: ${afterInterrupt.slotH}`,
  );
  assert.ok(
    Math.abs(afterInterrupt.distBottom) <= 1,
    `打断后历史区未贴底: ${afterInterrupt.distBottom}`,
  );

  assert.deepEqual(errors, [], `页面报错: ${errors.join('; ')}`);
  console.log(
    JSON.stringify({
      ok: true,
      firstHistoryDistBottom: firstWithHistory.historyDistBottom,
      finalHistoryDistBottom: lastExpand.historyDistBottom,
      finalMessageDistBottom: lastExpand.scrollDistBottom,
      collapseMidFrames: midCollapse.length,
      unmountJumpPx: Number(
        Math.abs(firstWithoutSlot.anchorBottom - lastWithSlot.anchorBottom).toFixed(2),
      ),
      midHistoryDriftPx: Number(Math.max(maxDriftExpand, maxDriftCollapse).toFixed(2)),
    }),
  );
} finally {
  await browser?.close();
  await server.close();
  await rm(cacheDir, { recursive: true, force: true });
}
