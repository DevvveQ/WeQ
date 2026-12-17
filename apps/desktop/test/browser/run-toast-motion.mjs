import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwind from '@tailwindcss/vite';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdir } from 'node:fs/promises';
import assert from 'node:assert/strict';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const engines = await import(process.env.WEQ_PLAYWRIGHT_IMPORT ?? 'playwright');
const server = await createServer({
  configFile: false,
  root,
  cacheDir: resolve(root, 'node_modules/.vite-toast-motion'),
  define: { 'import.meta.env.VITE_WEQ_TARGET': JSON.stringify('web') },
  plugins: [react(), tailwind()],
  resolve: {
    alias: [
      { find: '@renderer', replacement: resolve(root, 'src/renderer/src') },
      { find: '@resources', replacement: resolve(root, '../../resources') },
      { find: '@transport', replacement: resolve(root, 'test/support/transport.stub.ts') },
    ],
  },
  optimizeDeps: { entries: ['test/browser/toast-motion.html'] },
  server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
});
let browser;
try {
  await server.listen();
  browser = await engines[process.env.WEQ_TOAST_BROWSER ?? 'chromium'].launch({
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
  await page.goto(
    `http://127.0.0.1:${server.httpServer.address().port}/test/browser/toast-motion.html`,
  );
  await page.waitForFunction(() => window.toastMotion);
  const output = process.env.WEQ_TOAST_ARTIFACTS;
  if (output) await mkdir(output, { recursive: true });
  await page.setViewportSize({ width: 390, height: 900 });
  for (const reducedMotion of ['no-preference', 'reduce']) {
    await page.emulateMedia({ reducedMotion });
    await page.evaluate(() => window.toastMotion.reset());
    await page.locator('.weq-toast.show').nth(2).waitFor();
    await page.waitForFunction(() =>
      [...document.querySelectorAll('.weq-toast-slot')].every(
        (slot) => slot.getAnimations({ subtree: true }).length === 0,
      ),
    );
    const positions = await page.evaluate(async () => {
      const existing = document.querySelector('[data-toast-key="motion-0"]');
      const positions = [{ top: existing.getBoundingClientRect().top }];
      window.toastMotion.store.getState().push({
        key: 'motion-arrival',
        title: '新通知',
        ttl: 0,
      });
      const start = performance.now();
      while (performance.now() - start < 550) {
        await new Promise(requestAnimationFrame);
        const card = document.querySelector('[data-toast-key="motion-arrival"]');
        const rect = card?.getBoundingClientRect();
        positions.push({ top: existing.getBoundingClientRect().top, x: rect?.x, y: rect?.y });
      }
      return positions;
    });
    const end = positions.at(-1);
    const frames = positions.slice(1);
    if (reducedMotion === 'reduce') {
      assert.ok(
        frames.every((p) => Math.abs(p.top - end.top) < 1),
        '减少动态效果时新通知直接换位',
      );
    } else {
      assert.ok(end.top > positions[0].top + 20, '新通知应把旧通知向下推');
      assert.ok(
        frames.filter((p) => p.top > positions[0].top + 1 && p.top < end.top - 1).length >= 3,
        '旧通知应连续向下移动',
      );
    }
    const moving = positions.filter((p) => p.x > end.x + 1 && p.x < 390);
    if (reducedMotion === 'reduce') assert.equal(moving.length, 0);
    else {
      assert.ok(moving.length >= 3 && moving[0].x > end.x + 100, '应从右侧滑入');
      assert.ok(
        moving.every((p) => Math.abs(p.y - end.y) < 1),
        '滑入时保持纵坐标',
      );
    }
  }
  for (const reducedMotion of ['no-preference', 'reduce']) {
    await page.emulateMedia({ reducedMotion });
    const shifts = await page.evaluate(async () => {
      const store = window.toastMotion.store;
      const push = () =>
        store.getState().push({ key: 'motion-0', title: '请求受阻', tone: 'error', ttl: 0 });
      const card = document.querySelector('[data-toast-key="motion-0"]');
      push();
      const start = performance.now();
      const positions = [];
      while (performance.now() - start < 360) {
        await new Promise(requestAnimationFrame);
        positions.push(card.getBoundingClientRect().x);
      }
      return Math.max(...positions) - Math.min(...positions);
    });
    if (reducedMotion === 'reduce') assert.ok(shifts < 1, '减少动态效果时不弹动');
    else assert.ok(shifts > 4 && shifts <= 11, '重复失败在原位轻弹');
  }
  await page.setViewportSize({ width: 390, height: 330 });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.evaluate(() => {
    window.toastMotion.reset();
    for (let index = 0; index < 5; index++)
      window.toastMotion.store.getState().push({ title: `后续通知 ${index}`, ttl: 0 });
  });
  await page.locator('.weq-toast.show').nth(7).waitFor();
  await page.waitForFunction(() => {
    const host = document.querySelector('.weq-toast-host');
    return (
      host.scrollHeight > host.clientHeight &&
      host.scrollTop <= 2 &&
      host.getAnimations({ subtree: true }).length === 0
    );
  });
  const readingOld = await page.locator('.weq-toast-host').evaluate(async (host) => {
    host.scrollTop = host.scrollHeight;
    host.dispatchEvent(new Event('scroll', { bubbles: true }));
    await new Promise(requestAnimationFrame);
    const oldest = [...document.querySelectorAll('.weq-toast')].at(-1);
    return { top: oldest.getBoundingClientRect().top, scrollTop: host.scrollTop };
  });
  await page.evaluate(async () => {
    await new Promise(requestAnimationFrame);
    window.toastMotion.store.getState().push({ title: '阅读旧通知时收到的新通知', ttl: 0 });
  });
  await page.locator('.weq-toast.show').nth(8).waitFor();
  await page.waitForFunction(
    () => document.querySelector('.weq-toast-host').getAnimations({ subtree: true }).length === 0,
  );
  const afterOldNotice = await page.evaluate(() => {
    const host = document.querySelector('.weq-toast-host');
    const oldest = [...document.querySelectorAll('.weq-toast')].at(-1);
    return { top: oldest.getBoundingClientRect().top, scrollTop: host.scrollTop };
  });
  assert.ok(afterOldNotice.scrollTop > 8, '阅读旧通知时不应跳回最新一端');
  assert.ok(
    Math.abs(afterOldNotice.top - readingOld.top) < 1,
    '阅读旧通知时收到新通知，当前阅读位置保持不动',
  );

  const results = [];
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    for (const theme of ['light', 'dark']) {
      for (const reducedMotion of ['no-preference', 'reduce']) {
        await page.emulateMedia({ reducedMotion });
        for (const scenario of ['bottom', 'middle-expanded', 'concurrent', 'revive']) {
          await page.evaluate(
            ({ theme }) => {
              window.toastMotion.theme.getState().setPreference(theme);
              window.toastMotion.theme
                .getState()
                .setAccent(theme === 'light' ? '#006d50' : '#ffe593');
              window.toastMotion.reset();
            },
            { theme },
          );
          await page.locator('.weq-toast.show').nth(2).waitFor();
          if (scenario === 'middle-expanded')
            await page.getByRole('button', { name: '展开详情' }).nth(1).click();
          await page.waitForTimeout(500);
          if (output && scenario === 'bottom' && reducedMotion === 'no-preference')
            await page.screenshot({ path: resolve(output, `${width}-${theme}-before.png`) });
          const samples = await page.evaluate(async (scenario) => {
            const rows = [...document.querySelectorAll('.weq-toast')];
            const target = rows[scenario === 'middle-expanded' ? 1 : 2];
            const targetKey = target.getAttribute('data-toast-key');
            const samples = [];
            const start = performance.now();
            let revived = false;
            const sample = () =>
              samples.push({
                time: performance.now() - start,
                y: rows[0].getBoundingClientRect().top,
                x: target.isConnected ? target.getBoundingClientRect().left : null,
                targetY: target.getBoundingClientRect().top,
                lastY: rows[2].getBoundingClientRect().top,
                count: document.querySelectorAll('.weq-toast').length,
              });
            sample();
            rows[scenario === 'middle-expanded' ? 1 : 2]
              .querySelector('[aria-label="关闭"]')
              .click();
            if (scenario === 'concurrent') rows[1].querySelector('[aria-label="关闭"]').click();
            while (performance.now() - start < 650) {
              await new Promise(requestAnimationFrame);
              sample();
              if (scenario === 'revive' && !revived && performance.now() - start >= 140) {
                revived = true;
                window.toastMotion.store.getState().push({
                  key: targetKey,
                  title: '下方通知已恢复',
                  durationKind: 'long',
                  ttl: 0,
                });
              }
            }
            return samples;
          }, scenario);
          const initial = samples[0].y;
          const final = samples.at(-1).y;
          if (scenario === 'revive') {
            assert.equal(samples.at(-1).count, 3, '退场中恢复的通知不得被旧定时器移除');
            if (reducedMotion === 'no-preference') {
              assert.ok(
                Math.abs(final - initial) < 1,
                `恢复后占位与间距应回到原位（${width}/${theme}/${reducedMotion}: ${initial} → ${final}）`,
              );
            }
            assert.equal(await page.locator('.weq-toast-slot.is-leaving').count(), 0);
            results.push({ width, theme, reducedMotion, scenario });
            continue;
          }
          assert.ok(Math.abs(final - initial) < 1, '移除下方通知时顶边保持不动');
          assert.equal(samples.at(-1).count, scenario === 'concurrent' ? 1 : 2);
          const between = samples.filter(
            ({ x }) => x !== null && x > samples[0].x + 1 && x < width,
          );
          if (reducedMotion === 'no-preference') {
            assert.ok(between.length >= 3, '通知应连续向右滑出');
            assert.ok(
              between.every((s) => Math.abs(s.targetY - samples[0].targetY) < 1),
              '滑出时保持纵坐标',
            );
            if (scenario === 'middle-expanded') {
              const end = samples.at(-1).lastY;
              assert.ok(samples[0].lastY - end > 20);
              assert.ok(
                samples.filter((s) => s.lastY < samples[0].lastY - 1 && s.lastY > end + 1).length >=
                  3,
                '滑出后再平滑收拢间距',
              );
            }
          } else {
            assert.equal(between.length, 0, '减少动态效果时不播放滑动动画');
          }
          const box = await page.locator('.weq-toast').first().boundingBox();
          assert.ok(box.x >= 0 && box.x + box.width <= width, '横幅不得超出屏幕');
          if (output && scenario === 'bottom' && reducedMotion === 'no-preference')
            await page.screenshot({ path: resolve(output, `${width}-${theme}-after.png`) });
          results.push({
            width,
            theme,
            reducedMotion,
            scenario,
            intermediateFrames: between.length,
          });
        }
      }
    }
  }
  for (const direction of ['top-to-bottom', 'bottom-to-top']) {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.evaluate((direction) => {
      window.toastMotion.setDirection(direction);
      window.toastMotion.store.setState({ toasts: [], leaving: [] });
      for (let index = 0; index < 3; index++)
        window.toastMotion.store.getState().push({
          key: `manual-${index}`,
          title: `手动关闭 ${index}`,
          detail: '用于验证关掉贴角的最新横幅后，其余横幅连续移动。',
          durationKind: 'long',
          ttl: 0,
        });
    }, direction);
    await page.locator('.weq-toast.show').nth(2).waitFor();
    await page.waitForFunction(() =>
      [...document.querySelectorAll('.weq-toast-slot')].every(
        (slot) => slot.getAnimations({ subtree: true }).length === 0,
      ),
    );
    const manual = await page.evaluate(async (direction) => {
      const rows = [...document.querySelectorAll('.weq-toast')];
      const target = rows[direction === 'top-to-bottom' ? 0 : rows.length - 1];
      const read = () =>
        Object.fromEntries(
          [...document.querySelectorAll('.weq-toast')].map((node) => [
            node.getAttribute('data-toast-key'),
            node.getBoundingClientRect().top,
          ]),
        );
      const initial = read();
      const targetKey = target.getAttribute('data-toast-key');
      const frames = [];
      const start = performance.now();
      target.querySelector('[aria-label="关闭"]').click();
      while (performance.now() - start < 650) {
        await new Promise(requestAnimationFrame);
        frames.push(read());
      }
      return { initial, frames, targetKey };
    }, direction);
    const final = manual.frames.at(-1);
    const survivors = Object.keys(final);
    assert.equal(survivors.length, 2, `手动关闭贴角横幅后应只剩两条（${direction}）`);
    for (const key of survivors) {
      const from = manual.initial[key];
      const to = final[key];
      const lo = Math.min(from, to);
      const hi = Math.max(from, to);
      assert.ok(hi - lo > 20, `手动关闭贴角横幅后其他横幅应换位（${direction} / ${key}）`);
      assert.ok(
        manual.frames.filter((frame) => frame[key] > lo + 1 && frame[key] < hi - 1).length >= 3,
        `手动关闭贴角横幅后其他横幅应连续移动（${direction} / ${key}）`,
      );
    }
  }
  for (const direction of ['top-to-bottom', 'bottom-to-top']) {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    const prepareAction = () =>
      page.evaluate((direction) => {
        window.toastMotion.setDirection(direction);
        window.toastMotion.store.setState({ toasts: [], leaving: [] });
        for (let index = 0; index < 2; index++)
          window.toastMotion.store.getState().push({
            key: `action-survivor-${index}`,
            title: `其他通知 ${index}`,
            durationKind: 'long',
            ttl: 0,
          });
        window.toastMotion.store.getState().push({
          key: 'action-dismiss',
          title: '已立即处理的横幅',
          action: { label: '打开', run: () => {} },
          ttl: 0,
        });
      }, direction);
    await prepareAction();
    await page.locator('.weq-toast.show').nth(2).waitFor();
    await page.waitForFunction(() =>
      [...document.querySelectorAll('.weq-toast-slot')].every(
        (slot) => slot.getAnimations({ subtree: true }).length === 0,
      ),
    );
    const motion = await page.evaluate(async () => {
      const read = () =>
        Object.fromEntries(
          [...document.querySelectorAll('.weq-toast')].map((node) => [
            node.getAttribute('data-toast-key'),
            node.getBoundingClientRect().top,
          ]),
        );
      const initial = read();
      const frames = [];
      const start = performance.now();
      const button = document.querySelector('.weq-toast-open');
      if (!(button instanceof HTMLButtonElement)) throw new Error('缺少横幅主动作');
      button.click();
      while (performance.now() - start < 450) {
        await new Promise(requestAnimationFrame);
        frames.push(read());
      }
      return { initial, frames };
    });
    const final = motion.frames.at(-1);
    const survivors = Object.keys(final);
    assert.equal(survivors.length, 2, '点击主动作后只收起被点击的横幅');
    for (const key of survivors) {
      const from = motion.initial[key];
      const to = final[key];
      const lo = Math.min(from, to);
      const hi = Math.max(from, to);
      assert.ok(hi - lo > 20, `立即移除后其他横幅应换位（${direction} / ${key}）`);
      assert.ok(
        motion.frames.filter((frame) => frame[key] > lo + 1 && frame[key] < hi - 1).length >= 3,
        `立即移除后其他横幅应连续移动（${direction} / ${key}）`,
      );
    }

    await page.emulateMedia({ reducedMotion: 'reduce' });
    await prepareAction();
    await page.locator('.weq-toast.show').nth(2).waitFor();
    const reduced = await page.evaluate(async () => {
      const read = () =>
        [...document.querySelectorAll('.weq-toast')].map(
          (node) => node.getBoundingClientRect().top,
        );
      const button = document.querySelector('.weq-toast-open');
      if (!(button instanceof HTMLButtonElement)) throw new Error('缺少横幅主动作');
      button.click();
      const frames = [];
      for (let index = 0; index < 12; index++) {
        await new Promise(requestAnimationFrame);
        frames.push(read());
      }
      return frames;
    });
    assert.ok(
      reduced.every((frame) => frame.every((top, index) => top === reduced[0][index])),
      '减少动态效果时立即移除后不再播位移动画',
    );
  }
  for (const direction of ['top-to-bottom', 'bottom-to-top']) {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.evaluate((direction) => {
      window.toastMotion.setDirection(direction);
      window.toastMotion.store.setState({ toasts: [], leaving: [] });
      window.toastMotion.store.getState().push({
        key: 'policy-survivor',
        title: '保留的通知',
        event: 'update',
        durationKind: 'long',
        ttl: 0,
      });
      for (let index = 0; index < 2; index++)
        window.toastMotion.store.getState().push({
          key: `policy-hidden-${index}`,
          title: `将隐藏的通知 ${index}`,
          durationKind: 'long',
          ttl: 0,
        });
    }, direction);
    await page.locator('.weq-toast.show').nth(2).waitFor();
    await page.waitForFunction(() =>
      [...document.querySelectorAll('.weq-toast-slot')].every(
        (slot) => slot.getAnimations({ subtree: true }).length === 0,
      ),
    );
    const policyMotion = await page.evaluate(async () => {
      const policy = window.toastMotion.notificationPolicy;
      const read = () =>
        Object.fromEntries(
          [...document.querySelectorAll('.weq-toast')].map((node) => [
            node.getAttribute('data-toast-key'),
            node.getBoundingClientRect().top,
          ]),
        );
      const initial = read();
      const frames = [];
      const start = performance.now();
      const state = policy.getState();
      state.setEvents({ ...state.events, success: { ...state.events.success, banner: false } });
      while (performance.now() - start < 450) {
        await new Promise(requestAnimationFrame);
        frames.push(read());
      }
      return { initial, frames };
    });
    const from = policyMotion.initial['policy-survivor'];
    const to = policyMotion.frames.at(-1)['policy-survivor'];
    const lo = Math.min(from, to);
    const hi = Math.max(from, to);
    assert.ok(hi - lo > 20, `隐藏其他横幅后保留的通知应换位（${direction}）`);
    assert.ok(
      policyMotion.frames.filter(
        (frame) => frame['policy-survivor'] > lo + 1 && frame['policy-survivor'] < hi - 1,
      ).length >= 3,
      `隐藏其他横幅后保留的通知应连续移动（${direction}）`,
    );
    await page.evaluate(() => {
      const state = window.toastMotion.notificationPolicy.getState();
      state.setEvents({ ...state.events, success: { ...state.events.success, banner: true } });
    });
  }
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ cases: results.length, results, errors }));
} finally {
  await browser?.close();
  await server.close();
}
