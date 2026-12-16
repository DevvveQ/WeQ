import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwind from '@tailwindcss/vite';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../..');
const { chromium } = await import(process.env.WEQ_PLAYWRIGHT_IMPORT ?? 'playwright');
await mkdir(resolve(root, 'node_modules/.cache'), { recursive: true });
const cacheDir = await mkdtemp(resolve(root, 'node_modules/.cache/composer-actions-'));
const server = await createServer({
  configFile: false,
  root,
  cacheDir,
  define: { 'import.meta.env.VITE_WEQ_TARGET': '"web"' },
  optimizeDeps: { entries: ['test/browser/timeline.html'] },
  plugins: [react(), tailwind()],
  resolve: {
    alias: [
      { find: /^.*\/trpc\/client$/, replacement: resolve(here, 'trpc.stub.ts') },
      {
        find: /^@weq\/agentlab$/,
        replacement: resolve(root, '../../packages/agentlab/src/model_selection.ts'),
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
const assert = (condition, message) => {
  if (!condition) throw new Error(message);
};
const output = process.env.WEQ_COMPOSER_ARTIFACTS;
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
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.hostname === '127.0.0.1' && url.pathname.startsWith('/_asset/')) {
      const resources = resolve(root, '../../resources');
      const path = resolve(resources, decodeURIComponent(url.pathname.slice('/_asset/'.length)));
      if (!path.startsWith(`${resources}/`)) return route.abort();
      try {
        return await route.fulfill({ path });
      } catch {
        return route.abort();
      }
    }
    return url.hostname === '127.0.0.1' || url.protocol === 'data:'
      ? route.continue()
      : route.abort();
  });
  await page.goto(
    `http://127.0.0.1:${server.httpServer.address().port}/test/browser/timeline.html?composer-actions&count=30`,
  );
  await page.waitForSelector('.composer-tools');
  if (output) await mkdir(output, { recursive: true });
  const results = [];
  let desktopToolbar;
  for (const [theme, width, height, background, accent] of [
    ['light', 1280, 900, 'plain', '#15764a'],
    ['dark', 1280, 900, 'grid', '#ebbd51'],
    ['light', 390, 844, 'paper', '#b53358'],
    ['dark', 390, 844, 'dots', '#73cab8'],
    ['light', 320, 640, 'plain', '#15764a'],
  ]) {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.evaluate(
      ({ theme, background, accent }) => {
        document.documentElement.dataset.theme = theme;
        document.documentElement.dataset.background = background;
        document.documentElement.style.setProperty('--weq-accent-effective', accent);
      },
      { theme, background, accent },
    );
    const toolbar = await page.locator('.composer-tools').evaluate((element) => {
      const buttons = [...element.querySelectorAll('button')].filter(
        (button) => getComputedStyle(button).display !== 'none',
      );
      return buttons.map((button) => {
        const box = button.getBoundingClientRect();
        return { title: button.title, x: box.x, right: box.right, width: box.width };
      });
    });
    const labels = toolbar.map((button) => button.title);
    desktopToolbar ??= labels;
    assert(
      JSON.stringify(labels) === JSON.stringify(desktopToolbar),
      `Toolbar differs from desktop at ${width}px: ${JSON.stringify(labels)}`,
    );
    assert(labels.filter((title) => title === '位置').length === 1, 'Duplicate location button');
    if (width <= 760) {
      assert(
        toolbar.every((button) => button.width >= 40 && button.x >= 0 && button.right <= width),
        `Mobile toolbar buttons clipped or too small: ${JSON.stringify(toolbar)}`,
      );
    }
    if (output) await page.screenshot({ path: resolve(output, `${theme}-${width}-toolbar.png`) });
    await checkFlashPicker(page, theme, width);
    if (process.env.WEQ_COMPOSER_ONLY_FLASH === '1') {
      results.push({ theme, width, background, accent });
      continue;
    }
    await page.locator('.composer-tools button[title="表情"]').click();
    assert(await page.locator('.emoji-panel').isVisible(), 'Emoji panel did not open directly');
    await page
      .locator('.emoji-panel')
      .evaluate((panel) =>
        panel.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true })),
      );
    assert(await page.locator('.emoji-panel').isVisible(), 'Inside press closed emoji panel');
    const scrollBox = await page.locator('.message-scroll').boundingBox();
    await page.mouse.click(scrollBox.x + 4, scrollBox.y + 20);
    assert(
      !(await page.locator('.emoji-panel').isVisible()),
      `Marquee gutter press did not dismiss emoji panel at ${width}px`,
    );
    await page.locator('.composer-tools button[title="表情"]').click();
    assert(await page.locator('.emoji-panel').isVisible(), 'Emoji panel did not reopen');
    await page.locator('.composer-tools button[title="表情"]').click();
    assert(
      !(await page.locator('.emoji-panel').isVisible()),
      'Emoji trigger did not toggle closed',
    );
    await page.locator('.composer-tools button[title="表情"]').click();
    if (output) await page.screenshot({ path: resolve(output, `${theme}-${width}-emoji.png`) });
    await page.locator('.emoji-tabs button[title="弹射表情"]').click();
    const bounce = page.locator('.emoji-panel .bounce-panel');
    await bounce.waitFor();
    const bounceBox = await bounce.boundingBox();
    assert(
      bounceBox.x >= 0 && bounceBox.x + bounceBox.width <= width + 1,
      'Bounce panel outside viewport',
    );
    if (output) await page.screenshot({ path: resolve(output, `${theme}-${width}-bounce.png`) });
    await page.locator('.emoji-tabs button[title="互动表情"]').click();
    const panel = page.getByRole('dialog', { name: '互动表情', exact: true });
    await panel.waitFor();
    assert(
      (await panel.getByRole('button', { name: '窗口抖动', exact: true }).count()) === 0,
      'Removed window shake action is still visible',
    );
    assert(
      await panel.getByRole('button', { name: '戳一下', exact: true }).isVisible(),
      'Interactive emoji send action is missing',
    );
    await page.waitForFunction(() => {
      const panel = document.querySelector('.poke-panel');
      return (
        panel &&
        getComputedStyle(panel).opacity === '1' &&
        [...panel.querySelectorAll('img')].every(
          (image) => image.complete && image.naturalWidth > 0,
        )
      );
    });
    const box = await panel.boundingBox();
    if (output)
      await page.screenshot({ path: resolve(output, `${theme}-${width}-interactive.png`) });
    assert(
      box.x >= 0 && box.x + box.width <= width + 1 && box.y >= 0,
      `Interactive panel outside viewport: ${JSON.stringify(box)}`,
    );
    assert(
      await panel.evaluate((element) => {
        const box = element.getBoundingClientRect();
        return element.contains(
          document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2),
        );
      }),
      'Interactive panel clipped or occluded',
    );
    await panel.getByRole('button', { name: '戳一下', exact: true }).scrollIntoViewIfNeeded();
    assert(
      await panel.getByRole('button', { name: '戳一下', exact: true }).isVisible(),
      'Interactive send action is clipped',
    );
    await page.keyboard.press('Escape');
    {
      await page.locator('.composer-tools button[title="语音"]').click();
      await page.locator('.voice-panel').waitFor();
      await page.getByRole('tab', { name: '文字转语音', exact: true }).click();
      await page.locator('.voice-panel .voice-tts').waitFor();
      assert(
        (await page.locator('.voice-panel textarea').boundingBox()).height >= 60,
        'TTS text area collapsed',
      );
      const sendTts = page
        .locator('.voice-panel')
        .getByRole('button', { name: '合成并发送', exact: true });
      assert(
        await sendTts.evaluate((element) => {
          const box = element.getBoundingClientRect();
          return element.contains(
            document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2),
          );
        }),
        'TTS send action is clipped',
      );
      if (output) await page.screenshot({ path: resolve(output, `${theme}-${width}-voice.png`) });
      await page.keyboard.press('Escape');
      await page.locator('.composer-tools button[title="发送 Ark 卡片"]').click();
      const ark = page.locator('.composer > .ark-panel');
      await ark.waitFor();
      if (output) await page.screenshot({ path: resolve(output, `${theme}-${width}-ark.png`) });
      assert(
        await ark.locator('.ark-close').evaluate((element) => {
          const box = element.getBoundingClientRect();
          return element.contains(
            document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2),
          );
        }),
        'Ark panel clipped or occluded',
      );
      await ark.locator('.ark-close').click();
      await page.locator('.composer-tools button[title="位置"]').click();
      assert(
        (await page.getByRole('menuitem').allTextContents()).join(',') === '发送位置,共享位置',
        'Location menu mismatch',
      );
      await page.keyboard.press('Escape');
      assert((await page.getByRole('menuitem').count()) === 0, 'Location menu did not close');
    }
    results.push({ theme, width, background, accent });
  }
  assert(errors.length === 0, errors.join('\n'));
  console.log(JSON.stringify({ results, errors }));
} finally {
  await browser?.close();
  await server.close();
  await rm(cacheDir, { recursive: true, force: true });
}

async function checkFlashPicker(page, theme, width) {
  await page.locator('.composer-tools button[title="发送图片或文件"]').click();
  assert(
    (await page.getByRole('menuitem').allTextContents()).join(',') ===
      '发送图片,发送视频,发送文件,闪照,泡泡消息,QQ闪传,闪传文件夹',
    'File menu mismatch',
  );
  if (output) await page.screenshot({ path: resolve(output, `${theme}-${width}-files.png`) });
  const [picker] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.getByRole('menuitem', { name: 'QQ闪传', exact: true }).click(),
  ]);
  assert(
    picker.isMultiple() && !(await page.locator('.flash-composer,.flash-lightbox').count()),
    'Flash picker should open directly',
  );
  const imageData = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 1280;
    canvas.height = 720;
    const ctx = canvas.getContext('2d');
    const sky = ctx.createLinearGradient(0, 0, 0, 540);
    sky.addColorStop(0, '#23608c');
    sky.addColorStop(1, '#f7c291');
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, 1280, 720);
    ctx.fillStyle = '#ffedba';
    ctx.beginPath();
    ctx.arc(930, 280, 78, 0, 2 * Math.PI);
    ctx.fill();
    for (const [i, color] of ['#8e8790', '#4f647b', '#213e53', '#102230'].entries()) {
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.moveTo(0, 720);
      for (let x = 0; x <= 1280; x += 8)
        ctx.lineTo(
          x,
          385 +
            i * 86 +
            65 * Math.sin(x / 155 + i * 2) +
            16 * Math.cos(x / 56) +
            3 * Math.sin(x / 5),
        );
      ctx.lineTo(1280, 720);
      ctx.fill();
    }
    return canvas.toDataURL('image/jpeg').split(',')[1];
  });
  const jpg = {
    name: '远山.jpg',
    mimeType: 'image/jpeg',
    buffer: Buffer.concat([Buffer.from(imageData, 'base64'), Buffer.alloc(7500000)]),
  };
  await picker.setFiles(jpg);
  const card = page.locator('.flash-lightbox-card');
  const cover = card.locator('.flash-lightbox-cover img');
  await card.getByText('图片预览', { exact: true }).waitFor();
  assert(
    await cover.evaluate(async (img) => {
      await img.decode();
      const ctx = document.createElement('canvas').getContext('2d');
      ctx.drawImage(img, 0, 0, 100, 100);
      const [r, g, b] = ctx.getImageData(73, 39, 1, 1).data;
      return (
        img.naturalWidth === 960 &&
        img.naturalHeight === 540 &&
        img.src.length < 1398100 &&
        r > 230 &&
        g > 210 &&
        b < 205
      );
    }),
    'Expected pixels of the selected photo, not the file icon',
  );
  if (output) await card.screenshot({ path: resolve(output, `${theme}-${width}-flash.png`) });
  await card.getByText('仅用图标').click();
  await card.getByText('文件图标', { exact: true }).waitFor();
  await card.getByText('恢复默认').click();
  await card.getByText('图片预览', { exact: true }).waitFor();
  const [extra] = await Promise.all([
    page.waitForEvent('filechooser'),
    card.getByText('加文件', { exact: true }).click(),
  ]);
  await extra.setFiles({ ...jpg, name: '山间.jpg' });
  await card.getByText('拼图预览', { exact: true }).waitFor();
  await card.getByRole('button', { name: '移除 山间.jpg' }).click();
  await card.getByText('图片预览', { exact: true }).waitFor();
  const [custom] = await Promise.all([
    page.waitForEvent('filechooser'),
    card.getByText('换封面', { exact: true }).click(),
  ]);
  await custom.setFiles({ ...jpg, name: '大封面.jpg' });
  await card.getByText('自选封面', { exact: true }).waitFor();
  assert((await cover.getAttribute('src')).length < 1398100, 'Custom cover was not scaled');
  await card.getByText('恢复默认').click();
  if (width === 1280 && theme === 'light') {
    const movie = await page.evaluate(async () => {
      const canvas = document.createElement('canvas');
      canvas.width = 320;
      canvas.height = 180;
      const ctx = canvas.getContext('2d');
      const stream = canvas.captureStream(15);
      const recorder = new MediaRecorder(stream, { mimeType: 'video/webm' });
      const chunks = [];
      const recording = new Promise((resolve, reject) => {
        recorder.ondataavailable = (e) => chunks.push(e.data);
        recorder.onerror = reject;
        recorder.onstop = () => resolve(new Blob(chunks).arrayBuffer());
      });
      recorder.start();
      ctx.fillStyle = '#158c73';
      ctx.fillRect(0, 0, 320, 180);
      await new Promise((resolve) => setTimeout(resolve, 250));
      recorder.stop();
      for (const track of stream.getTracks()) track.stop();
      return Array.from(new Uint8Array(await recording));
    });
    const [addMovie] = await Promise.all([
      page.waitForEvent('filechooser'),
      card.getByText('加文件', { exact: true }).click(),
    ]);
    await addMovie.setFiles({
      name: '视频.webm',
      mimeType: 'video/webm',
      buffer: Buffer.from(movie),
    });
    await card.getByRole('button', { name: '移除 远山.jpg' }).click();
    await card.getByText('视频首帧', { exact: true }).waitFor({ timeout: 8000 });
  }
  await card.locator('.flash-lightbox-input').focus();
  await page.keyboard.press('Escape');
  await card.waitFor({ state: 'hidden' });
}
