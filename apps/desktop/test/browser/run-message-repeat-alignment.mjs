import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { LoaderCircle, Monitor } from 'lucide-react';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const { chromium } = await import(process.env.WEQ_PLAYWRIGHT_IMPORT ?? 'playwright');
const css = (
  await Promise.all(
    [
      'im-template/styles/chat.css',
      'styles/message-repeat.css',
      'styles/chat-interactions.css',
      'styles/message-metadata.css',
      'styles/message-hover-actions.css',
    ].map((path) => readFile(resolve(root, 'src/renderer/src', path), 'utf8')),
  )
).join('\n');
const output = process.env.WEQ_REPEAT_ARTIFACTS;
const spinner = renderToStaticMarkup(
  createElement(LoaderCircle, { size: 16, 'aria-hidden': true }),
);
const hostSpinner =
  renderToStaticMarkup(
    createElement(LoaderCircle, {
      className: 'weq-message-send-spinner',
      size: 22,
      'aria-hidden': true,
    }),
  ) +
  renderToStaticMarkup(
    createElement(Monitor, {
      className: 'weq-message-send-host',
      size: 10,
      'aria-hidden': true,
    }),
  );
const deviceIcon =
  '<span class="weq-message-device-icon" role="img" aria-label="Windows QQ"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" aria-hidden="true"><rect x="3.5" y="3.5" width="6.7" height="6.7" rx="1"/><rect x="13.8" y="3.5" width="6.7" height="6.7" rx="1"/><rect x="3.5" y="13.8" width="6.7" height="6.7" rx="1"/><rect x="13.8" y="13.8" width="6.7" height="6.7" rx="1"/></svg></span>';
if (output) await mkdir(output, { recursive: true });
const browser = await chromium.launch({
  headless: true,
  ...(process.env.WEQ_BROWSER_EXECUTABLE
    ? { executablePath: process.env.WEQ_BROWSER_EXECUTABLE }
    : {}),
});
try {
  let cases = 0;
  for (const width of [390, 560, 1200]) {
    for (const theme of ['light', 'dark']) {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      try {
        await page.setContent('<!doctype html><meta charset="utf-8">');
        await page.addStyleTag({ content: css });
        await page.evaluate(
          ({ theme, spinner, hostSpinner, deviceIcon, single }) => {
            document.documentElement.dataset.theme = theme;
            if (single) document.documentElement.dataset.weqLayout = 'single';
            document.body.style.cssText = `
            margin:24px;font-family:-apple-system,BlinkMacSystemFont,Arial,sans-serif;
            background:${theme === 'dark' ? '#1e1d24' : '#f7f7f7'};
            --weq-fg-primary:${theme === 'dark' ? '#eee' : '#111'};
            --weq-fg-secondary:${theme === 'dark' ? '#bbb' : '#666'};
            --weq-accent-effective:${theme === 'dark' ? '#818cf8' : '#4f46e5'};
            color:var(--weq-fg-primary);
            --weq-bg-surface:${theme === 'dark' ? '#2c2b33' : '#fff'};
            --weq-border-strong:${theme === 'dark' ? '#555' : '#ccc'};
            --weq-chat-bubble-other:var(--weq-bg-surface);`;
            const addCase = ({
              id,
              side,
              control,
              heading = '',
              text = '有!',
              image = false,
              alwaysMeta = '',
              hoverMeta = '',
            }) => {
              const line = document.createElement('div');
              line.className = `message-line ${side}`;
              line.dataset.case = id;
              line.style.marginBottom = '22px';
              const meta =
                alwaysMeta || hoverMeta
                  ? `<span class="weq-message-provenance is-side${alwaysMeta ? '' : ' is-hover-only'}">${hoverMeta ? `<span class="weq-meta-hover-group">${hoverMeta}</span>` : ''}${alwaysMeta ? `<span class="weq-meta-always-group">${alwaysMeta}</span>` : ''}</span>`
                  : '';
              const action =
                control === 'sending'
                  ? `<span class="weq-message-sending" role="status" aria-label="发送中">${spinner}</span>`
                  : control === 'sending-host'
                    ? `<span class="weq-message-sending is-to-host" role="status" aria-label="正在传给电脑">${hostSpinner}</span>`
                    : control === 'repeat'
                      ? '<button type="button" class="weq-message-repeat">+1</button>'
                      : '';
              const alwaysAttr = alwaysMeta ? ' data-has-always-meta="1"' : '';
              line.innerHTML = `
                <div class="message-bubble"${alwaysAttr}>
                  ${heading ? `<div class="weq-message-heading"><span class="message-name"></span></div>` : ''}
                  <div class="weq-repeat-content"${alwaysAttr}>
                    <div class="message-content"></div>
                    ${action || meta ? `<div class="weq-message-side"${alwaysAttr}>${action}${meta}</div>` : ''}
                  </div>
                  ${heading ? '<div style="height:28px;font-size:12px;opacity:.7">下方附加内容</div>' : ''}
                </div>`;
              if (heading) line.querySelector('.message-name').textContent = heading;
              const content = line.querySelector('.message-content');
              content.style.whiteSpace = 'pre-wrap';
              if (image) {
                content.style.cssText +=
                  ';width:200px;height:124px;border-radius:10px;background:#3a3942;padding:0';
              } else {
                content.textContent = text;
              }
              document.body.append(line);
            };
            // 无常驻元数据：+1 与发送圈垂直居中于正文，互换零抖动
            for (const control of ['sending', 'repeat']) {
              for (const side of ['theirs', 'mine']) {
                for (const heading of ['', 'Lv17 白银 发送者']) {
                  for (const text of ['过早', '第一行\n第二行\n第三行', '媒体']) {
                    addCase({
                      id: `bare-${control}-${side}-${heading ? 'h' : 'n'}-${text.length}`,
                      side,
                      control,
                      heading,
                      text,
                      image: text === '媒体',
                    });
                  }
                }
              }
            }
            // 常驻时间 + 悬停 seq：基线与同侧无 +1 的消息严格对齐，不向右甩出 40px
            addCase({
              id: 'ref-image-theirs',
              side: 'theirs',
              control: '',
              image: true,
              alwaysMeta: '<time>03:26:38</time>',
            });
            addCase({
              id: 'repeat-image-theirs',
              side: 'theirs',
              control: 'repeat',
              image: true,
              alwaysMeta: '<time>03:34:58</time>',
              hoverMeta: '<span class="weq-message-seq">seq 810</span>',
            });
            addCase({
              id: 'repeat-text-theirs',
              side: 'theirs',
              control: 'repeat',
              text: '有!',
              alwaysMeta: '<time>02:53:39</time>',
              hoverMeta: '<span class="weq-message-seq">seq 809</span>',
            });
            addCase({
              id: 'ref-image-mine',
              side: 'mine',
              control: '',
              image: true,
              alwaysMeta: '<time>03:26:38</time>',
            });
            addCase({
              id: 'repeat-image-mine',
              side: 'mine',
              control: 'repeat',
              image: true,
              alwaysMeta: '<time>03:34:58</time>',
              hoverMeta: '<span class="weq-message-seq">seq 811</span>',
            });
            // 传给电脑阶段的小电脑图标必须居于发送圈内，不与设备标、时间、悬停信息或正文重合
            addCase({
              id: 'host-bare-mine',
              side: 'mine',
              control: 'sending-host',
              text: '测试',
            });
            addCase({
              id: 'host-dev-time-mine',
              side: 'mine',
              control: 'sending-host',
              text: '测试',
              alwaysMeta: `${deviceIcon}<time>21:11:24</time>`,
              hoverMeta: '<span class="weq-message-seq">seq 1234</span>',
            });
            addCase({
              id: 'host-dev-hover-mine',
              side: 'mine',
              control: 'sending-host',
              text: '测试',
              alwaysMeta: deviceIcon,
              hoverMeta:
                '<span class="weq-message-roaming">漫游</span><span class="weq-message-seq">seq 1234</span>',
            });
            addCase({
              id: 'host-hover-only-mine',
              side: 'mine',
              control: 'sending-host',
              text: '测试',
              hoverMeta: `${deviceIcon}<time>21:11:24</time>`,
            });
            if (single) {
              addCase({
                id: 'host-long-below-mine',
                side: 'mine',
                control: 'sending-host',
                text: '这是一条较长的发送中消息，用来确认传给电脑时小电脑图标和悬停信息都不会盖住正文。',
                alwaysMeta: `${deviceIcon}<time>21:11:24</time>`,
                hoverMeta: '<span class="weq-message-seq">seq 1234</span>',
              });
              const belowSide = document.querySelector(
                '[data-case="host-long-below-mine"] .weq-message-side',
              );
              belowSide?.setAttribute('data-side-meta-layout', 'below');
            }
          },
          { theme, spinner, hostSpinner, deviceIcon, single: width === 390 },
        );
        const bareMetrics = await page
          .locator('.message-line[data-case^="bare-"]')
          .evaluateAll((lines) =>
            lines.map((line) => {
              const content = line.querySelector('.message-content').getBoundingClientRect();
              const action = line.querySelector('.weq-message-repeat, .weq-message-sending');
              const button = action.getBoundingClientRect();
              return {
                control: action.className,
                side: line.classList.contains('mine') ? 'mine' : 'theirs',
                dy: button.y + button.height / 2 - content.y - content.height / 2,
                gap: line.classList.contains('mine')
                  ? content.left - button.right
                  : button.left - content.right,
                left: button.left,
                right: button.right,
              };
            }),
          );
        for (const metric of bareMetrics) {
          assert.ok(Math.abs(metric.dy) < 0.2, JSON.stringify({ width, theme, ...metric }));
          assert.ok(metric.gap >= 0, JSON.stringify(metric));
          assert.ok(metric.left >= 0 && metric.right <= width, JSON.stringify(metric));
        }

        const hostIds = [
          'host-bare-mine',
          'host-dev-time-mine',
          'host-dev-hover-mine',
          'host-hover-only-mine',
          ...(width === 390 ? ['host-long-below-mine'] : []),
        ];
        for (const hostId of hostIds) {
          const line = page.locator(`.message-line[data-case="${hostId}"]`);
          await line.scrollIntoViewIfNeeded();
          await line.hover();
          const check = await line.evaluate((el) => {
            const rectOf = (sel) => {
              const node = el.querySelector(sel);
              if (!node) return null;
              const style = getComputedStyle(node);
              if (
                style.display === 'none' ||
                style.visibility === 'hidden' ||
                Number(style.opacity) === 0
              ) {
                return null;
              }
              return node.getBoundingClientRect();
            };
            const overlaps = (a, b) =>
              Boolean(
                a &&
                  b &&
                  a.left < b.right - 0.5 &&
                  a.right > b.left + 0.5 &&
                  a.top < b.bottom - 0.5 &&
                  a.bottom > b.top + 0.5,
              );
            const sending = rectOf('.weq-message-sending');
            const spin = rectOf('.weq-message-send-spinner');
            const host = rectOf('.weq-message-send-host');
            const content = rectOf('.message-content');
            const dev = rectOf('.weq-message-device-icon');
            const time = rectOf('time');
            const prov = rectOf('.weq-message-provenance:not(.is-hover-only)');
            const hoverGroup = rectOf('.weq-meta-hover-group');
            const sideGap =
              sending &&
              prov &&
              !el.querySelector('.weq-message-side[data-side-meta-layout="below"]')
                ? prov.left - sending.right
                : 6;
            return {
              dx:
                host && spin
                  ? Math.abs((host.left + host.right) / 2 - (spin.left + spin.right) / 2)
                  : Infinity,
              dy:
                host && spin
                  ? Math.abs((host.top + host.bottom) / 2 - (spin.top + spin.bottom) / 2)
                  : Infinity,
              sideGap,
              hostOverlapDev: overlaps(host, dev),
              hostOverlapTime: overlaps(host, time),
              hostOverlapContent: overlaps(host, content),
              hoverOverlapSending: overlaps(hoverGroup, sending),
              hoverOverlapContent: overlaps(hoverGroup, content),
            };
          });
          assert.ok(
            check.dx < 0.5 && check.dy < 0.5,
            JSON.stringify({ width, theme, hostId, ...check }),
          );
          assert.ok(
            check.sideGap >= 4 && check.sideGap <= 10,
            JSON.stringify({ width, theme, hostId, ...check }),
          );
          assert.equal(
            check.hostOverlapDev,
            false,
            JSON.stringify({ width, theme, hostId, ...check }),
          );
          assert.equal(
            check.hostOverlapTime,
            false,
            JSON.stringify({ width, theme, hostId, ...check }),
          );
          assert.equal(
            check.hostOverlapContent,
            false,
            JSON.stringify({ width, theme, hostId, ...check }),
          );
          assert.equal(
            check.hoverOverlapSending,
            false,
            JSON.stringify({ width, theme, hostId, ...check }),
          );
          assert.equal(
            check.hoverOverlapContent,
            false,
            JSON.stringify({ width, theme, hostId, ...check }),
          );
        }

        if (width >= 521) {
          for (const side of ['theirs', 'mine']) {
            const rep = page.locator(`.message-line[data-case="repeat-image-${side}"]`);
            await rep.hover();
            const check = await page.evaluate(
              ({ side }) => {
                const refLine = document.querySelector(`[data-case="ref-image-${side}"]`);
                const repLine = document.querySelector(`[data-case="repeat-image-${side}"]`);
                const refContent = refLine
                  .querySelector('.message-content')
                  .getBoundingClientRect();
                const repContent = repLine
                  .querySelector('.message-content')
                  .getBoundingClientRect();
                const refTime = refLine.querySelector('time').getBoundingClientRect();
                const repTime = repLine.querySelector('time').getBoundingClientRect();
                const repBtn = repLine.querySelector('.weq-message-repeat').getBoundingClientRect();
                const hoverSeq = repLine
                  .querySelector('.weq-meta-hover-group')
                  .getBoundingClientRect();
                return {
                  innerDelta:
                    side === 'mine'
                      ? Math.abs(
                          refContent.left - refTime.right - (repContent.left - repTime.right),
                        )
                      : Math.abs(
                          refTime.left - refContent.right - (repTime.left - repContent.right),
                        ),
                  btnGap:
                    side === 'mine' ? repTime.left - repBtn.right : repBtn.left - repTime.right,
                  hoverOverlapBtn:
                    hoverSeq.bottom > repBtn.top + 0.5 &&
                    hoverSeq.left < repBtn.right &&
                    hoverSeq.right > repBtn.left,
                };
              },
              { side },
            );
            assert.ok(check.innerDelta < 0.5, JSON.stringify({ width, theme, side, ...check }));
            assert.ok(check.btnGap >= 4, JSON.stringify({ width, theme, side, ...check }));
            assert.equal(
              check.hoverOverlapBtn,
              false,
              JSON.stringify({ width, theme, side, ...check }),
            );
          }
        }

        if (output && width === 1200) {
          const shotBox = page.locator('.message-line[data-case="repeat-image-theirs"]');
          await shotBox.scrollIntoViewIfNeeded();
          await shotBox.hover();
          await page.waitForTimeout(200);
          await page.screenshot({
            path: resolve(output, `side-meta-${width}-${theme}.png`),
            clip: await page.evaluate(() => {
              const first = document
                .querySelector('[data-case="ref-image-theirs"]')
                .getBoundingClientRect();
              const last = document
                .querySelector('[data-case="repeat-image-mine"]')
                .getBoundingClientRect();
              return {
                x: 0,
                y: Math.max(0, first.top - 20),
                width: 1200,
                height: Math.min(900, last.bottom - first.top + 60),
              };
            }),
          });
        }
        await page.emulateMedia({ reducedMotion: 'reduce' });
        assert.ok(
          await page
            .locator('.weq-message-sending svg')
            .evaluateAll((icons) =>
              icons.every((icon) => getComputedStyle(icon).animationName === 'none'),
            ),
          '减少动态效果时发送圈停止旋转',
        );
        const transitions = await page.locator('.weq-message-sending').evaluateAll((spinners) =>
          spinners.map((spinner) => {
            const before = spinner.getBoundingClientRect();
            const content = spinner
              .closest('.weq-repeat-content')
              .querySelector('.message-content');
            const beforeContent = content.getBoundingClientRect();
            const button = document.createElement('button');
            button.className = 'weq-message-repeat';
            button.textContent = '+1';
            spinner.replaceWith(button);
            const after = button.getBoundingClientRect();
            const afterContent = content.getBoundingClientRect();
            return {
              dx: before.x + before.width / 2 - after.x - after.width / 2,
              dy: before.y + before.height / 2 - after.y - after.height / 2,
              bodyDx: beforeContent.x - afterContent.x,
              bodyDy: beforeContent.y - afterContent.y,
            };
          }),
        );
        assert.ok(
          transitions.every((row) => Object.values(row).every((value) => Math.abs(value) < 0.2)),
        );
        cases += bareMetrics.length + hostIds.length + (width >= 521 ? 2 : 0);
      } finally {
        await page.close();
      }
    }
  }

  // 宽屏布局下不同聊天栏宽度（含常规双栏、开群侧栏与窄转发预览）的长消息外侧常驻元数据防裁切校验
  const widePage = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  try {
    await widePage.setContent('<!doctype html><meta charset="utf-8">');
    await widePage.addStyleTag({ content: css });
    const wideChecks = await widePage.evaluate(
      ({ deviceIcon }) => {
        document.documentElement.dataset.theme = 'dark';
        document.body.style.cssText =
          'margin:0;padding:16px;font-family:-apple-system,BlinkMacSystemFont,Arial,sans-serif;background:#14201b;color:#eee;--weq-fg-primary:#eee;--weq-fg-secondary:#bbb;--weq-fg-time:#9aa7a0;--weq-bg-surface:#253d34;--weq-border-strong:#555;--weq-chat-bubble-other:#253d34;--weq-chat-bubble-mine:#2c4a3e;';
        const longText = '(其实就算没记账 用微信支付宝自带的账单导出也可以拿到很多信息了 (?';
        const configs = [
          { label: 'pane-680', width: 680, cls: '' },
          { label: 'pane-500', width: 500, cls: '' },
          { label: 'preview-380', width: 380, cls: 'weq-forward-window' },
        ];
        const results = [];
        for (const cfg of configs) {
          const pane = document.createElement('div');
          pane.className = `message-scroll ${cfg.cls}`.trim();
          pane.style.cssText = `width:${cfg.width}px;height:auto;box-sizing:border-box;margin-bottom:24px;border:1px solid #444;`;
          const variants = [
            {
              name: 'mine-long',
              side: 'mine',
              text: longText,
              repeat: false,
              meta: `${deviceIcon}<span class="weq-message-seq"><button type="button" class="weq-message-seq-copy">seq <span class="weq-number">137345</span></button></span><time class="weq-time-label">21:05:09</time>`,
            },
            {
              name: 'theirs-long',
              side: 'theirs',
              text: longText,
              repeat: false,
              meta: `${deviceIcon}<span class="weq-message-seq"><button type="button" class="weq-message-seq-copy">seq <span class="weq-number">137345</span></button></span><time class="weq-time-label">21:05:09</time>`,
            },
            {
              name: 'mine-long-repeat',
              side: 'mine',
              text: longText,
              repeat: true,
              meta: `${deviceIcon}<span class="weq-message-seq"><button type="button" class="weq-message-seq-copy">seq <span class="weq-number">137345</span></button></span><time class="weq-time-label">21:05:09</time>`,
            },
            {
              name: 'mine-full-meta',
              side: 'mine',
              text: longText,
              repeat: false,
              meta: `${deviceIcon}<span class="weq-message-roaming">漫游</span><span class="weq-message-seq"><button type="button" class="weq-message-seq-copy">seq <span class="weq-number">137345</span></button></span><time class="weq-time-label">2027-01-01 21:05:09</time>`,
            },
            {
              name: 'theirs-short',
              side: 'theirs',
              text: '我还一直在加启动参数',
              repeat: false,
              meta: '<time class="weq-time-label">21:01</time>',
            },
            {
              name: 'mine-short',
              side: 'mine',
              text: '好',
              repeat: false,
              meta: `${deviceIcon}<span class="weq-message-seq"><button type="button" class="weq-message-seq-copy">seq <span class="weq-number">137345</span></button></span><time class="weq-time-label">21:05:09</time>`,
            },
          ];
          for (const v of variants) {
            const line = document.createElement('div');
            line.className = `message-line ${v.side}`;
            line.dataset.hoverActions = '1';
            const avatar =
              '<div class="message-avatar-slot"><div class="avatar" style="width:36px;height:36px;border-radius:50%;background:#466;"></div></div>';
            const repeatBtn = v.repeat
              ? '<button type="button" class="weq-message-repeat">+1</button>'
              : '';
            const bubbleHtml = `
              <div class="message-bubble" data-has-always-meta="1">
                <div class="weq-repeat-content" data-has-always-meta="1">
                  <div class="message-content">${v.text}</div>
                  <div class="weq-message-side" data-has-always-meta="1">
                    ${repeatBtn}
                    <span class="weq-message-provenance is-side">
                      <span class="weq-meta-always-group">${v.meta}</span>
                    </span>
                  </div>
                </div>
              </div>`;
            line.innerHTML =
              v.side === 'mine' ? `${bubbleHtml}${avatar}` : `${avatar}${bubbleHtml}`;
            pane.append(line);
          }
          document.body.append(pane);
          const lines = pane.querySelectorAll('.message-line');
          variants.forEach((v, idx) => {
            const line = lines[idx];
            const lineRect = line.getBoundingClientRect();
            const contentRect = line.querySelector('.message-content').getBoundingClientRect();
            const sideRect = line.querySelector('.weq-message-side').getBoundingClientRect();
            const devEl = line.querySelector('.weq-message-device-icon');
            const devRect = devEl ? devEl.getBoundingClientRect() : sideRect;
            const seqEl = line.querySelector('.weq-message-seq');
            const seqRect = seqEl ? seqEl.getBoundingClientRect() : null;
            const alwaysChildren = Array.from(
              line.querySelectorAll('.weq-meta-always-group > *'),
            ).map((el) => el.getBoundingClientRect());
            const metaGapToContent =
              v.side === 'mine'
                ? contentRect.left - Math.max(...alwaysChildren.map((r) => r.right))
                : Math.min(...alwaysChildren.map((r) => r.left)) - contentRect.right;
            const emptyHit =
              v.name === 'mine-short'
                ? document.elementFromPoint(
                    lineRect.left + 8,
                    contentRect.top + contentRect.height / 2,
                  )
                : null;
            results.push({
              pane: cfg.label,
              name: v.name,
              leftOverflow: Number(
                (lineRect.left - Math.min(sideRect.left, devRect.left)).toFixed(2),
              ),
              rightOverflow: Number(
                (Math.max(sideRect.right, devRect.right) - lineRect.right).toFixed(2),
              ),
              contentOverlap:
                v.side === 'mine'
                  ? sideRect.right > contentRect.left + 0.5
                  : sideRect.left < contentRect.right - 0.5,
              sideBelowContent: sideRect.top >= contentRect.bottom - 1,
              metaGapToContent: Number(metaGapToContent.toFixed(1)),
              seqHeight: seqRect ? Number(seqRect.height.toFixed(1)) : 0,
              contentWidth: Number(contentRect.width.toFixed(1)),
              emptyPassesThrough: emptyHit ? !emptyHit.closest('.message-bubble') : true,
            });
          });
        }
        return results;
      },
      { deviceIcon },
    );
    for (const row of wideChecks) {
      assert.ok(row.leftOverflow <= 0.5, `left clipped: ${JSON.stringify(row)}`);
      assert.ok(row.rightOverflow <= 0.5, `right clipped: ${JSON.stringify(row)}`);
      assert.equal(row.contentOverlap, false, `overlap: ${JSON.stringify(row)}`);
      assert.equal(
        row.sideBelowContent,
        false,
        `side dropped below content: ${JSON.stringify(row)}`,
      );
      assert.ok(
        row.metaGapToContent >= 6 && row.metaGapToContent <= 11,
        `unexpected gap between bubble and meta: ${JSON.stringify(row)}`,
      );
      assert.ok(row.seqHeight < 22, `seq wrapped mid-token: ${JSON.stringify(row)}`);
      assert.ok(
        row.contentWidth >= 120 || row.name === 'mine-short',
        `bubble too narrow: ${JSON.stringify(row)}`,
      );
      assert.equal(
        row.emptyPassesThrough,
        true,
        `empty space blocked marquee: ${JSON.stringify(row)}`,
      );
    }
    if (output) {
      await widePage.screenshot({
        path: resolve(output, 'wide-side-meta-overflow-check.png'),
        fullPage: true,
      });
    }
    cases += wideChecks.length;
  } finally {
    await widePage.close();
  }
  console.log(`PASS ${cases} message repeat/sending alignment cases and slot transitions`);
} finally {
  await browser.close();
}
