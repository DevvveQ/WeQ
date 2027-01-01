/**
 * 跨端自包含离线互动 HTML 导出器（零外部依赖，双击即播）。
 *
 * - 内联全部 CSS、原生 ES6 播控脚本、脱敏后的时间线 JSON；
 * - 原样模式下可内联压缩后的 64x64 头像 DataURL；脱敏模式下严格禁止内联任何真实头像或身份字段；
 * - 全部动态文本在客户端使用 `textContent` / DOM API 渲染，并安全转义内联 JSON，杜绝 XSS。
 */

import type { TheaterPacket, TheaterPrivacyMode } from './types';
import { DEFAULT_COLD_GAP_THRESHOLD_SEC } from './coldGap';

export interface OfflineHtmlExportOptions {
  privacyMode: TheaterPrivacyMode;
  antiRecallEasterEgg: boolean;
  compressColdGaps: boolean;
  coldGapThresholdSec?: number;
  initialTheme?: 'light' | 'dark';
  /** 仅在 `privacyMode === 'original'` 时生效：key = `uid` 或 `uin` → `data:image/...` */
  inlinedAvatars?: Record<string, string>;
}

interface EmbeddedMessage {
  id: string;
  sendTime: number;
  senderName: string;
  senderKey: string;
  isSelf: boolean;
  isGrayTip: boolean;
  grayTipText?: string;
  plainText: string;
  reply?: { origSenderName?: string; summary: string };
  reactions: Array<{ emojiId: string; count: number }>;
  recall?: {
    revokeName: string;
    sameSender: boolean;
    hasOriginal: boolean;
  };
}

interface EmbeddedPayload {
  title: string;
  kind: 'group' | 'c2c';
  privacyMode: TheaterPrivacyMode;
  antiRecallEasterEgg: boolean;
  compressColdGaps: boolean;
  coldGapThresholdSec: number;
  initialTheme: 'light' | 'dark';
  stats: TheaterPacket['stats'];
  avatars: Record<string, string>;
  messages: EmbeddedMessage[];
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeJsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/** 构造单文件自包含离线互动 HTML 字符串（纯函数，可用于离线单测）。 */
export function buildOfflineTheaterHtml(
  packet: TheaterPacket,
  options: OfflineHtmlExportOptions,
): string {
  const isOriginal = options.privacyMode === 'original';
  const avatars: Record<string, string> = {};
  if (isOriginal && options.inlinedAvatars) {
    for (const [key, dataUrl] of Object.entries(options.inlinedAvatars)) {
      if (dataUrl.startsWith('data:image/')) {
        avatars[key] = dataUrl;
      }
    }
  }

  const embeddedMessages: EmbeddedMessage[] = packet.messages.map((msg, idx) => {
    // 脱敏模式下严禁写入真实 uid / uin，仅使用脱敏后昵称作为配色种子。
    const senderKey = isOriginal
      ? msg.senderUid || msg.senderUin || msg.senderName
      : msg.senderName || `p_${idx}`;
    return {
      id: isOriginal ? msg.id : `m_${idx + 1}`,
      sendTime: msg.sendTime,
      senderName: msg.senderName,
      senderKey,
      isSelf: msg.isSelf,
      isGrayTip: msg.isGrayTip,
      ...(msg.grayTipText ? { grayTipText: msg.grayTipText } : {}),
      plainText: msg.plainText,
      ...(msg.reply
        ? {
            reply: {
              ...(msg.reply.origSenderName ? { origSenderName: msg.reply.origSenderName } : {}),
              summary: msg.reply.summary,
            },
          }
        : {}),
      reactions: msg.reactions.map((r) => ({ emojiId: r.emojiId, count: r.count })),
      ...(msg.recall
        ? {
            recall: {
              revokeName: msg.recall.revokeName,
              sameSender: msg.recall.sameSender,
              hasOriginal: msg.recall.hasOriginal,
            },
          }
        : {}),
    };
  });

  const payload: EmbeddedPayload = {
    title: isOriginal ? packet.title : '聊天实况剧场',
    kind: packet.kind,
    privacyMode: options.privacyMode,
    antiRecallEasterEgg: options.antiRecallEasterEgg,
    compressColdGaps: options.compressColdGaps,
    coldGapThresholdSec: options.coldGapThresholdSec ?? DEFAULT_COLD_GAP_THRESHOLD_SEC,
    initialTheme: options.initialTheme ?? 'light',
    stats: packet.stats,
    avatars,
    messages: embeddedMessages,
  };

  const docTitle = `${payload.title} · 聊天实况剧场`;
  const privacyBadge =
    options.privacyMode === 'original'
      ? '原样导出'
      : options.privacyMode === 'alias'
        ? '代号脱敏'
        : '彻底匿名';

  return `<!DOCTYPE html>
<html lang="zh-CN" data-theme="${escapeHtml(payload.initialTheme)}">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${escapeHtml(docTitle)}</title>
<style>
:root, html[data-theme="light"] {
  --bg: #f4f7fb;
  --stage-bg: radial-gradient(86% 72% at 8% -12%, rgba(0,153,255,.12), transparent 54%),
              radial-gradient(72% 62% at 92% 8%, rgba(255,220,83,.20), transparent 48%),
              linear-gradient(135deg, #fdfeff 0%, #f7fbff 50%, #fbfffc 100%);
  --surface: rgba(255,255,255,.88);
  --surface-solid: #ffffff;
  --border: rgba(15,23,42,.12);
  --fg: #182230;
  --fg-muted: #64748b;
  --accent: #0099ff;
  --accent-on: #ffffff;
  --bubble-other: #ffffff;
  --bubble-mine: #0099ff;
  --bubble-mine-fg: #ffffff;
  --pill-bg: rgba(15,23,42,.06);
  --shadow: 0 18px 48px -24px rgba(15,23,42,.22);
}
html[data-theme="dark"] {
  --bg: #0f141b;
  --stage-bg: radial-gradient(80% 70% at 10% -10%, rgba(56,152,255,.16), transparent 55%),
              linear-gradient(160deg, #121822 0%, #0e131a 100%);
  --surface: rgba(24,31,42,.88);
  --surface-solid: #18202c;
  --border: rgba(255,255,255,.11);
  --fg: #edf2f7;
  --fg-muted: #94a3b8;
  --accent: #3aa0ff;
  --accent-on: #06131f;
  --bubble-other: #1e2736;
  --bubble-mine: #2578d8;
  --bubble-mine-fg: #ffffff;
  --pill-bg: rgba(255,255,255,.08);
  --shadow: 0 24px 60px -24px rgba(0,0,0,.65);
}
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; height: 100%; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif; background: var(--bg); color: var(--fg); }
.app { max-width: 820px; height: 100vh; margin: 0 auto; display: flex; flex-direction: column; background: var(--stage-bg); box-shadow: var(--shadow); }
.topbar { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 12px 16px; background: var(--surface); backdrop-filter: blur(14px); border-bottom: 1px solid var(--border); flex-wrap: wrap; }
.title-wrap { display: flex; align-items: center; gap: 8px; min-width: 0; }
.title { font-weight: 700; font-size: 15px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 320px; }
.badge { font-size: 11px; padding: 2px 8px; border-radius: 999px; background: var(--pill-bg); color: var(--fg-muted); font-weight: 600; }
.top-tools { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.toggle { display: inline-flex; align-items: center; gap: 5px; font-size: 12px; color: var(--fg-muted); cursor: pointer; padding: 4px 10px; border-radius: 999px; background: var(--pill-bg); border: 1px solid transparent; user-select: none; }
.toggle.on { color: var(--accent); border-color: color-mix(in srgb, var(--accent) 40%, transparent); }
.stage { flex: 1; overflow-y: auto; padding: 18px 16px 28px; display: flex; flex-direction: column; gap: 12px; scroll-behavior: smooth; }
.msg-row { display: flex; align-items: flex-start; gap: 10px; animation: slideIn .28s cubic-bezier(.22,1,.36,1) both; }
.msg-row.mine { flex-direction: row-reverse; }
.avatar { width: 38px; height: 38px; border-radius: 50%; flex-shrink: 0; display: grid; place-items: center; font-weight: 700; font-size: 14px; color: #fff; overflow: hidden; user-select: none; box-shadow: 0 2px 8px rgba(0,0,0,.12); }
.avatar img { width: 100%; height: 100%; object-fit: cover; display: block; }
.col { max-width: min(74%, 520px); display: flex; flex-direction: column; gap: 4px; }
.msg-row.mine .col { align-items: flex-end; }
.meta { font-size: 12px; color: var(--fg-muted); display: flex; gap: 8px; align-items: center; }
.bubble { padding: 10px 14px; border-radius: 16px; background: var(--bubble-other); border: 1px solid var(--border); font-size: 14px; line-height: 1.55; white-space: pre-wrap; word-break: break-word; box-shadow: 0 4px 14px -10px rgba(0,0,0,.25); transition: opacity .35s ease, transform .35s ease; }
.msg-row.mine .bubble { background: var(--bubble-mine); color: var(--bubble-mine-fg); border-color: transparent; }
.bubble.recall-flash { box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent) 55%, transparent), 0 8px 24px -10px rgba(0,153,255,.35); animation: recallPulse 1.15s ease-in-out; }
.bubble.recall-fading { opacity: 0; transform: scale(.96) translateY(-4px); }
.recall-tag { display: inline-block; margin-top: 6px; font-size: 11px; opacity: .78; }
.reply { font-size: 12px; padding: 5px 8px; border-radius: 8px; margin-bottom: 6px; background: rgba(127,127,127,.14); border-left: 2px solid currentColor; opacity: .9; }
.reactions { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 2px; }
.reaction-chip { font-size: 12px; padding: 2px 8px; border-radius: 999px; background: var(--surface-solid); border: 1px solid var(--border); color: var(--fg); animation: popIn .28s cubic-bezier(.2,1.4,.4,1) both; }
.gray-tip, .cold-gap { align-self: center; font-size: 12px; color: var(--fg-muted); background: var(--pill-bg); padding: 4px 12px; border-radius: 999px; text-align: center; animation: fadeIn .28s ease both; }
.cold-gap { border: 1px dashed var(--border); font-weight: 500; }
.controls { padding: 10px 16px 14px; background: var(--surface); backdrop-filter: blur(14px); border-top: 1px solid var(--border); display: flex; flex-direction: column; gap: 8px; }
.progress-row { display: flex; align-items: center; gap: 10px; font-size: 12px; color: var(--fg-muted); }
.progress-row input[type="range"] { flex: 1; accent-color: var(--accent); cursor: pointer; }
.btn-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.btn-group { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
button { font: inherit; font-size: 12px; border: 1px solid var(--border); background: var(--surface-solid); color: var(--fg); padding: 6px 12px; border-radius: 10px; cursor: pointer; transition: background .15s, border-color .15s; }
button:hover { border-color: var(--accent); }
button.primary { background: var(--accent); color: var(--accent-on); border-color: transparent; font-weight: 600; }
button.active { background: color-mix(in srgb, var(--accent) 16%, var(--surface-solid)); border-color: var(--accent); color: var(--accent); font-weight: 600; }
@keyframes slideIn { from { opacity: 0; transform: translateY(10px) scale(.98); } to { opacity: 1; transform: none; } }
@keyframes popIn { from { opacity: 0; transform: scale(.6); } to { opacity: 1; transform: scale(1); } }
@keyframes fadeIn { from { opacity: 0; } to { opacity: 1; } }
@keyframes recallPulse { 0%,100% { filter: brightness(1); } 50% { filter: brightness(1.08); } }
@media (max-width: 640px) { .app { max-width: 100%; } .col { max-width: 82%; } }
</style>
</head>
<body>
<div class="app">
  <header class="topbar">
    <div class="title-wrap">
      <span class="title" id="theater-title">${escapeHtml(payload.title)}</span>
      <span class="badge">${escapeHtml(privacyBadge)}</span>
      <span class="badge" id="theater-stats">${payload.stats.totalMessages} 条 · ${payload.stats.participantCount} 人</span>
    </div>
    <div class="top-tools">
      <button type="button" class="toggle" id="btn-recall">防撤回彩蛋</button>
      <button type="button" class="toggle" id="btn-coldgap">压缩冷场</button>
      <button type="button" id="btn-theme">切换明暗</button>
    </div>
  </header>
  <main class="stage" id="stage" aria-live="polite"></main>
  <footer class="controls">
    <div class="progress-row">
      <span id="counter">0 / ${payload.messages.length}</span>
      <input type="range" id="scrubber" min="0" max="${payload.messages.length}" value="0" />
      <span id="clock">--:--</span>
    </div>
    <div class="btn-row">
      <div class="btn-group">
        <button type="button" class="primary" id="btn-play">播放</button>
        <button type="button" id="btn-restart">重播</button>
      </div>
      <div class="btn-group" id="speed-group">
        <button type="button" data-speed="0.5">0.5x</button>
        <button type="button" data-speed="1" class="active">1x</button>
        <button type="button" data-speed="1.5">1.5x</button>
        <button type="button" data-speed="2">2x</button>
        <button type="button" data-speed="3">3x</button>
      </div>
    </div>
  </footer>
</div>
<script id="theater-data" type="application/json">${safeJsonForScript(payload)}</script>
<script>
(() => {
  const data = JSON.parse(document.getElementById('theater-data').textContent || '{}');
  const msgs = Array.isArray(data.messages) ? data.messages : [];
  const avatars = data.avatars || {};
  const stage = document.getElementById('stage');
  const scrubber = document.getElementById('scrubber');
  const counter = document.getElementById('counter');
  const clock = document.getElementById('clock');
  const btnPlay = document.getElementById('btn-play');
  const btnRestart = document.getElementById('btn-restart');
  const btnRecall = document.getElementById('btn-recall');
  const btnColdGap = document.getElementById('btn-coldgap');
  const btnTheme = document.getElementById('btn-theme');
  const speedGroup = document.getElementById('speed-group');

  const PALETTE = ['#3b82f6','#10b981','#f59e0b','#8b5cf6','#ec4899','#14b8a6','#f97316','#6366f1'];
  let cursor = 0;
  let playing = true;
  let speed = 1;
  let easterEgg = Boolean(data.antiRecallEasterEgg);
  let compressColdGaps = Boolean(data.compressColdGaps);
  const thresholdSec = Math.max(10, Number(data.coldGapThresholdSec) || 120);
  let timer = null;
  const activeRecallTimers = new Set();

  function hashColor(key) {
    let h = 0;
    const s = String(key || 'u');
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
    return PALETTE[h % PALETTE.length];
  }
  function fmtTime(sec) {
    if (!sec) return '--:--';
    const d = new Date(sec * 1000);
    const pad = (n) => String(n).padStart(2, '0');
    return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
  }
  function fmtGap(sec) {
    const s = Math.max(1, Math.round(sec));
    if (s < 60) return s + ' 秒';
    const m = Math.floor(s / 60);
    if (m < 60) return m + ' 分钟';
    const h = Math.floor(m / 60);
    const rm = m % 60;
    return rm > 0 ? h + ' 小时 ' + rm + ' 分钟' : h + ' 小时';
  }
  function clearTimers() {
    if (timer) { clearTimeout(timer); timer = null; }
    activeRecallTimers.forEach((t) => clearTimeout(t));
    activeRecallTimers.clear();
  }
  function syncToggles() {
    btnRecall.classList.toggle('on', easterEgg);
    btnRecall.textContent = easterEgg ? '防撤回彩蛋 · 开' : '防撤回彩蛋 · 关';
    btnColdGap.classList.toggle('on', compressColdGaps);
    btnColdGap.textContent = compressColdGaps ? '压缩冷场 · 开' : '压缩冷场 · 关';
    btnPlay.textContent = playing ? '暂停' : (cursor >= msgs.length ? '重播' : '播放');
  }
  function makeGrayTip(text) {
    const div = document.createElement('div');
    div.className = 'gray-tip';
    div.textContent = text;
    return div;
  }
  function renderMessage(index, instant) {
    const m = msgs[index];
    if (!m) return;
    if (index > 0 && compressColdGaps) {
      const gap = Math.max(0, m.sendTime - msgs[index - 1].sendTime);
      if (gap >= thresholdSec) {
        const banner = document.createElement('div');
        banner.className = 'cold-gap';
        banner.textContent = '…… 压缩了 ' + fmtGap(gap) + '冷场 ……';
        stage.appendChild(banner);
      }
    }
    const showRecallTipDirectly = m.isGrayTip || (m.recall && (!m.recall.hasOriginal || !easterEgg));
    if (showRecallTipDirectly) {
      stage.appendChild(makeGrayTip(m.grayTipText || m.plainText || '撤回了一条消息'));
    } else {
      const row = document.createElement('div');
      row.className = 'msg-row' + (m.isSelf ? ' mine' : '');
      const av = document.createElement('div');
      av.className = 'avatar';
      const dataUrl = avatars[m.senderKey];
      if (dataUrl) {
        const img = document.createElement('img');
        img.src = dataUrl;
        img.alt = '';
        av.appendChild(img);
      } else {
        av.style.background = hashColor(m.senderKey);
        av.textContent = (m.senderName || '友').slice(0, 1);
      }
      const col = document.createElement('div');
      col.className = 'col';
      const meta = document.createElement('div');
      meta.className = 'meta';
      const nameEl = document.createElement('span');
      nameEl.textContent = m.senderName;
      const timeEl = document.createElement('span');
      timeEl.textContent = fmtTime(m.sendTime);
      meta.append(nameEl, timeEl);

      const bubble = document.createElement('div');
      bubble.className = 'bubble';
      if (m.reply) {
        const rep = document.createElement('div');
        rep.className = 'reply';
        rep.textContent = (m.reply.origSenderName ? m.reply.origSenderName + '：' : '') + m.reply.summary;
        bubble.appendChild(rep);
      }
      const body = document.createElement('div');
      body.textContent = m.plainText || '[消息]';
      bubble.appendChild(body);
      col.append(meta, bubble);

      if (m.reactions && m.reactions.length) {
        const rWrap = document.createElement('div');
        rWrap.className = 'reactions';
        m.reactions.forEach((r, ri) => {
          const chip = document.createElement('span');
          chip.className = 'reaction-chip';
          chip.style.animationDelay = (ri * 90) + 'ms';
          chip.textContent = '#' + r.emojiId + ' ×' + r.count;
          rWrap.appendChild(chip);
        });
        col.appendChild(rWrap);
      }
      row.append(av, col);
      stage.appendChild(row);

      if (m.recall && m.recall.hasOriginal && easterEgg) {
        if (instant) {
          row.replaceWith(makeGrayTip(m.grayTipText || (m.senderName + ' 撤回了一条消息')));
        } else {
          bubble.classList.add('recall-flash');
          const tag = document.createElement('div');
          tag.className = 'recall-tag';
          tag.textContent = '防撤回彩蛋 · 原文即将撤回…';
          bubble.appendChild(tag);
          const t1 = setTimeout(() => {
            activeRecallTimers.delete(t1);
            bubble.classList.add('recall-fading');
            const t2 = setTimeout(() => {
              activeRecallTimers.delete(t2);
              row.replaceWith(makeGrayTip(m.grayTipText || (m.senderName + ' 撤回了一条消息')));
            }, 340);
            activeRecallTimers.add(t2);
          }, 1200);
          activeRecallTimers.add(t1);
        }
      }
    }
    stage.scrollTop = stage.scrollHeight;
  }
  function stepDelay(index) {
    if (index === 0) return 260;
    const delta = Math.max(0, msgs[index].sendTime - msgs[index - 1].sendTime);
    if (compressColdGaps && delta >= thresholdSec) return 900;
    const prevLen = (msgs[index - 1].plainText || '').length;
    const base = delta <= 1 ? 380 : Math.round(380 + Math.log1p(delta) * 340);
    return Math.max(380, Math.min(2100, base + Math.min(480, Math.floor(prevLen / 18) * 120)));
  }
  function updateHud() {
    scrubber.value = String(cursor);
    counter.textContent = cursor + ' / ' + msgs.length;
    const current = msgs[Math.max(0, cursor - 1)];
    clock.textContent = current ? fmtTime(current.sendTime) : '--:--';
  }
  function tick() {
    if (!playing) return;
    if (cursor >= msgs.length) {
      playing = false;
      syncToggles();
      return;
    }
    const idx = cursor;
    cursor += 1;
    renderMessage(idx, false);
    updateHud();
    if (cursor < msgs.length) {
      const wait = Math.max(120, Math.round(stepDelay(cursor) / speed));
      timer = setTimeout(tick, wait);
    } else {
      playing = false;
      syncToggles();
    }
  }
  function seekTo(target) {
    clearTimers();
    stage.textContent = '';
    cursor = Math.max(0, Math.min(msgs.length, target));
    for (let i = 0; i < cursor; i++) renderMessage(i, true);
    updateHud();
    if (playing && cursor < msgs.length) {
      timer = setTimeout(tick, Math.max(160, Math.round(stepDelay(cursor) / speed)));
    }
  }

  btnPlay.addEventListener('click', () => {
    if (cursor >= msgs.length) {
      playing = true;
      seekTo(0);
      syncToggles();
      return;
    }
    playing = !playing;
    syncToggles();
    if (playing) tick(); else clearTimers();
  });
  btnRestart.addEventListener('click', () => {
    playing = true;
    syncToggles();
    seekTo(0);
  });
  scrubber.addEventListener('input', () => {
    seekTo(Number(scrubber.value));
  });
  btnRecall.addEventListener('click', () => {
    easterEgg = !easterEgg;
    syncToggles();
    seekTo(cursor);
  });
  btnColdGap.addEventListener('click', () => {
    compressColdGaps = !compressColdGaps;
    syncToggles();
    seekTo(cursor);
  });
  btnTheme.addEventListener('click', () => {
    const html = document.documentElement;
    html.setAttribute('data-theme', html.getAttribute('data-theme') === 'dark' ? 'light' : 'dark');
  });
  speedGroup.addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-speed]');
    if (!btn) return;
    speed = Number(btn.getAttribute('data-speed')) || 1;
    speedGroup.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b === btn));
  });

  syncToggles();
  updateHud();
  if (msgs.length > 0) {
    timer = setTimeout(tick, 260);
  }
})();
</script>
</body>
</html>`;
}

/** 浏览器端将原样头像压缩为 64×64 内联 DataURL（仅在 `original` 模式调用）。 */
export async function inlineParticipantAvatars(
  entries: ReadonlyArray<{ key: string; url: string | null | undefined }>,
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  if (typeof document === 'undefined') return out;

  const unique = new Map<string, string>();
  for (const e of entries) {
    if (e.key && e.url && !unique.has(e.key)) unique.set(e.key, e.url);
  }

  await Promise.all(
    [...unique.entries()].map(async ([key, url]) => {
      try {
        const res = await fetch(url);
        if (!res.ok) return;
        const blob = await res.blob();
        const bitmap = await createImageBitmap(blob);
        try {
          const canvas = document.createElement('canvas');
          canvas.width = 64;
          canvas.height = 64;
          const ctx = canvas.getContext('2d');
          if (!ctx) return;
          ctx.drawImage(bitmap, 0, 0, 64, 64);
          const dataUrl = canvas.toDataURL('image/jpeg', 0.8);
          if (dataUrl.startsWith('data:image/')) out[key] = dataUrl;
        } finally {
          bitmap.close();
        }
      } catch {
        /* 单个头像跨域或缺失时自动回退色块首字头像 */
      }
    }),
  );
  return out;
}
