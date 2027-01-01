/**
 * 社交星轨导出套件：
 * 1. 桌面端一键录制 WebM 延时视频（基于 Canvas `captureStream` + `MediaRecorder` + 分片流式保存）；
 * 2. 高清 PNG 快照导出；
 * 3. 零外部依赖的自包含离线交互式 HTML 动画导出（Web / Remote / 不支持 WebM 环境优雅降级首选）。
 */

import type { StarOrbitDataset } from '@weq/service/star-orbit';
import { client } from '../../trpc/client';
import { formatMonthZh } from './orbitMath';

const WEBM_MIME_CANDIDATES = [
  'video/webm;codecs=vp9',
  'video/webm;codecs=vp8',
  'video/webm',
] as const;

export function preferredWebmMimeType(): string | null {
  if (
    typeof window === 'undefined' ||
    typeof MediaRecorder === 'undefined' ||
    typeof HTMLCanvasElement === 'undefined' ||
    typeof HTMLCanvasElement.prototype.captureStream !== 'function'
  ) {
    return null;
  }
  for (const mime of WEBM_MIME_CANDIDATES) {
    if (
      typeof MediaRecorder.isTypeSupported !== 'function' ||
      MediaRecorder.isTypeSupported(mime)
    ) {
      return mime;
    }
  }
  return null;
}

export function canRecordStarOrbitWebM(): boolean {
  return preferredWebmMimeType() !== null;
}

export function triggerBrowserDownload(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    URL.revokeObjectURL(url);
    a.remove();
  }, 1000);
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

export interface SaveOrbitExportResult {
  saved: boolean;
  cancelled?: boolean;
  path?: string;
  viaBrowser?: boolean;
}

/**
 * 统一落盘：桌面端优先经宿主原生保存对话框（支持大体积 WebM 分片流式落盘），
 * Web / Remote 环境自动降级为浏览器直接下载。
 */
export async function saveOrbitArtifact(params: {
  kind: 'webm' | 'png' | 'html';
  fileName: string;
  blob: Blob;
}): Promise<SaveOrbitExportResult> {
  const buffer = new Uint8Array(await params.blob.arrayBuffer());

  // 小文件直接走单次 saveExport，大体积视频走分片流式落盘，避免触碰 16 MiB RPC 单包上限
  if (buffer.byteLength <= 6 * 1024 * 1024) {
    try {
      const res = await client.account.starOrbit.saveExport.mutate({
        kind: params.kind,
        fileName: params.fileName,
        dataBase64: bytesToBase64(buffer),
      });
      if (res.saved) return { saved: true, path: res.path };
      if ('cancelled' in res && res.cancelled) return { saved: false, cancelled: true };
    } catch {
      /* 降级浏览器下载 */
    }
    triggerBrowserDownload(params.blob, params.fileName);
    return { saved: true, viaBrowser: true };
  }

  // 分片保存（每片 2 MiB 原始字节）
  try {
    const start = await client.account.starOrbit.beginExportFile.mutate({
      kind: params.kind,
      fileName: params.fileName,
    });
    if ('cancelled' in start && start.cancelled) return { saved: false, cancelled: true };
    if (start.ready) {
      const chunkSize = 2 * 1024 * 1024;
      try {
        for (let offset = 0; offset < buffer.byteLength; offset += chunkSize) {
          const slice = buffer.subarray(offset, Math.min(buffer.byteLength, offset + chunkSize));
          await client.account.starOrbit.appendExportChunk.mutate({
            uploadId: start.uploadId,
            chunkBase64: bytesToBase64(slice),
          });
        }
        const done = await client.account.starOrbit.finishExportFile.mutate({
          uploadId: start.uploadId,
        });
        if (done.saved) return { saved: true, path: done.path };
      } catch (error) {
        await client.account.starOrbit.finishExportFile
          .mutate({ uploadId: start.uploadId, abort: true })
          .catch(() => {});
        throw error;
      }
    }
  } catch {
    /* 降级浏览器下载 */
  }
  triggerBrowserDownload(params.blob, params.fileName);
  return { saved: true, viaBrowser: true };
}

export async function dataUrlToBlob(dataUrl: string): Promise<Blob> {
  const res = await fetch(dataUrl);
  return res.blob();
}

export interface RecordWebmOptions {
  canvas: HTMLCanvasElement;
  startIndex: number;
  endIndex: number;
  monthsPerSecond?: number;
  onPlayheadUpdate: (playhead: number, progress: number) => void;
  signal: AbortSignal;
}

/**
 * 驱动 Canvas 在选定时间轴区间内匀速流畅走完并录制 WebM 视频。
 */
export async function recordStarOrbitWebM(options: RecordWebmOptions): Promise<Blob> {
  const mimeType = preferredWebmMimeType();
  if (!mimeType) {
    throw new Error('当前环境不支持 WebM 画布录制，请使用高清 PNG 快照或离线 HTML 动画导出。');
  }
  const { canvas, startIndex, endIndex, onPlayheadUpdate, signal } = options;
  const span = Math.max(0, endIndex - startIndex);
  // 合理控制总时长（单月最少 3.2 秒展示公转，多月默认每秒 ~1.6 个月，上限 32 秒）
  const defaultRate = span <= 1 ? 0.35 : Math.max(0.85, Math.min(2.6, span / 14));
  const monthsPerSecond = options.monthsPerSecond ?? defaultRate;
  const totalDurationMs =
    span === 0 ? 3600 : Math.max(3600, Math.min(34_000, (span / monthsPerSecond) * 1000 + 900));

  const stream = canvas.captureStream(30);
  const recorder = new MediaRecorder(stream, {
    mimeType,
    videoBitsPerSecond: 4_500_000,
  });

  const chunks: BlobPart[] = [];
  recorder.ondataavailable = (ev) => {
    if (ev.data && ev.data.size > 0) chunks.push(ev.data);
  };

  const stopped = new Promise<Blob>((resolve, reject) => {
    recorder.onerror = () => reject(new Error('视频录制编码失败'));
    recorder.onstop = () => {
      for (const track of stream.getTracks()) track.stop();
      if (signal.aborted) {
        reject(new DOMException('已取消录制', 'AbortError'));
        return;
      }
      resolve(new Blob(chunks, { type: mimeType }));
    };
  });

  onPlayheadUpdate(startIndex, 0);
  recorder.start(250);

  const startedAt = performance.now();
  await new Promise<void>((resolve) => {
    const step = (now: number) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      const elapsed = now - startedAt;
      const progress = Math.min(1, elapsed / totalDurationMs);
      // 前 85% 均匀推进月份，后 15% 在终月缓停展示尾迹收束
      const travelProgress = Math.min(1, progress / 0.88);
      const currentPlayhead = startIndex + span * travelProgress;
      onPlayheadUpdate(currentPlayhead, progress);
      if (progress >= 1) {
        resolve();
        return;
      }
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });

  if (recorder.state !== 'inactive') {
    recorder.stop();
  }
  return stopped;
}

function escapeHtmlText(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * 构建单文件、零外部依赖、自包含的离线交互式星轨动画 HTML。
 * 在任意浏览器双击打开即可流畅播放、调速、拖动时间轴、筛选好友/群聊与悬停查看星体统计。
 */
export function buildStandaloneOrbitHtml(
  dataset: StarOrbitDataset,
  options: { accentHex?: string; isDark?: boolean } = {},
): string {
  const accent = options.accentHex ?? '#0099ff';
  const defaultDark = options.isDark ?? true;
  const firstLabel = dataset.months[0] ? formatMonthZh(dataset.months[0]) : '';
  const lastLabel = dataset.months[dataset.months.length - 1]
    ? formatMonthZh(dataset.months[dataset.months.length - 1]!)
    : '';
  const title = `${dataset.self.name || '我'} 的社交星轨延时摄影`;

  // 裁剪仅保留动画所需紧凑字段，避免 HTML 体积臃肿
  const payload = {
    self: dataset.self,
    months: dataset.months,
    monthSummaries: dataset.monthSummaries,
    nodes: dataset.nodes.slice(0, 120).map((n) => ({
      id: n.id,
      kind: n.kind,
      name: n.name,
      firstMonth: n.firstMonth,
      lastMonth: n.lastMonth,
      peakMonth: n.peakMonth,
      lifetimeTotal: n.lifetimeTotal,
      seed: n.seed,
      months: Object.fromEntries(
        Object.entries(n.months).map(([m, c]) => [
          m,
          { t: c.total, s: c.sent, r: c.received, o: c.orbitStrength, k: c.reciprocity },
        ]),
      ),
    })),
  };

  // 转义 </script> 防止嵌入式 JSON 注入闭合标签
  const safeJson = JSON.stringify(payload).replace(/</g, '\\u003c');

  return `<!doctype html>
<html lang="zh-CN" data-theme="${defaultDark ? 'dark' : 'light'}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtmlText(title)}</title>
<style>
  :root {
    --accent: ${escapeHtmlText(accent)};
    --bg: #f4f7fc;
    --surface: rgba(255,255,255,0.82);
    --border: rgba(20,30,48,0.12);
    --fg: #141e30;
    --fg-soft: rgba(20,30,48,0.62);
  }
  html[data-theme="dark"] {
    --bg: #0c101b;
    --surface: rgba(18,24,39,0.78);
    --border: rgba(240,245,255,0.14);
    --fg: #eef3ff;
    --fg-soft: rgba(238,243,255,0.64);
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { width: 100%; height: 100%; overflow: hidden; background: var(--bg); color: var(--fg); font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif; }
  canvas { display: block; width: 100vw; height: 100vh; }
  .hud-top { position: fixed; top: 16px; left: 16px; right: 16px; display: flex; justify-content: space-between; align-items: center; gap: 12px; pointer-events: none; flex-wrap: wrap; }
  .pill { pointer-events: auto; display: inline-flex; align-items: center; gap: 8px; padding: 8px 14px; border-radius: 14px; background: var(--surface); border: 1px solid var(--border); backdrop-filter: blur(12px); font-size: 13px; }
  .title { font-weight: 650; letter-spacing: 0.02em; }
  .sub { color: var(--fg-soft); font-size: 12px; }
  .seg { display: inline-flex; gap: 4px; }
  button { appearance: none; border: 1px solid transparent; background: transparent; color: var(--fg); border-radius: 9px; padding: 5px 10px; font-size: 12px; cursor: pointer; }
  button:hover { background: rgba(127,127,127,0.14); }
  button.active { background: var(--accent); color: #fff; }
  .hud-bottom { position: fixed; left: 16px; right: 16px; bottom: 16px; display: flex; justify-content: center; pointer-events: none; }
  .timeline { pointer-events: auto; width: min(760px, 100%); padding: 12px 16px; border-radius: 16px; background: var(--surface); border: 1px solid var(--border); backdrop-filter: blur(12px); display: grid; gap: 8px; }
  .tl-row { display: flex; align-items: center; gap: 10px; }
  .month-tag { font-weight: 650; min-width: 112px; font-variant-numeric: tabular-nums; }
  input[type="range"] { flex: 1; accent-color: var(--accent); cursor: pointer; }
  .tip { position: fixed; pointer-events: none; padding: 8px 11px; border-radius: 10px; background: var(--surface); border: 1px solid var(--border); backdrop-filter: blur(10px); font-size: 12px; line-height: 1.45; display: none; z-index: 9; }
</style>
</head>
<body>
<canvas id="stage"></canvas>
<div class="hud-top">
  <div class="pill">
    <span class="title">${escapeHtmlText(title)}</span>
    <span class="sub">${escapeHtmlText(firstLabel)}${lastLabel && lastLabel !== firstLabel ? ` — ${escapeHtmlText(lastLabel)}` : ''} · WeQ 离线星轨</span>
  </div>
  <div class="pill seg">
    <button data-filter="all" class="active">全部</button>
    <button data-filter="c2c">好友</button>
    <button data-filter="group">群聊</button>
    <button id="themeBtn">切换主题</button>
  </div>
</div>
<div class="hud-bottom">
  <div class="timeline">
    <div class="tl-row">
      <button id="playBtn" class="active">暂停</button>
      <span class="month-tag" id="monthLabel">-</span>
      <input id="scrubber" type="range" min="0" max="0" step="0.01" value="0" />
      <button id="speedBtn">1x</button>
    </div>
    <div class="sub" id="summaryLine"></div>
  </div>
</div>
<div class="tip" id="tip"></div>
<script>
const DATA = ${safeJson};
const canvas = document.getElementById('stage');
const ctx = canvas.getContext('2d');
const playBtn = document.getElementById('playBtn');
const speedBtn = document.getElementById('speedBtn');
const scrubber = document.getElementById('scrubber');
const monthLabel = document.getElementById('monthLabel');
const summaryLine = document.getElementById('summaryLine');
const tip = document.getElementById('tip');
const themeBtn = document.getElementById('themeBtn');

scrubber.max = String(Math.max(0, DATA.months.length - 1));
let filter = 'all';
let playing = DATA.months.length > 1;
const speeds = [0.5, 1, 2, 4];
let speedIdx = 1;
let playhead = 0;
let lastTime = performance.now();
let pointer = null;
const angles = new Map();
const trails = new Map();
const dust = Array.from({ length: 110 }, (_, i) => ({
  x: ((i * 733) % 1000) / 1000,
  y: ((i * 419 + 137) % 1000) / 1000,
  r: 0.7 + (i % 4) * 0.45,
  p: (i % 17) * 0.4,
}));

function fmtMonth(m) {
  const parts = String(m || '').split('-');
  return parts.length === 2 ? parts[0] + ' 年 ' + Number(parts[1]) + ' 月' : m;
}
function smoothstep(t) { const x = Math.max(0, Math.min(1, t)); return x * x * (3 - 2 * x); }

document.querySelectorAll('[data-filter]').forEach((btn) => {
  btn.addEventListener('click', () => {
    filter = btn.getAttribute('data-filter') || 'all';
    document.querySelectorAll('[data-filter]').forEach((b) => b.classList.toggle('active', b === btn));
  });
});
playBtn.addEventListener('click', () => { playing = !playing; playBtn.textContent = playing ? '暂停' : '播放'; });
speedBtn.addEventListener('click', () => { speedIdx = (speedIdx + 1) % speeds.length; speedBtn.textContent = speeds[speedIdx] + 'x'; });
scrubber.addEventListener('input', () => { playhead = Number(scrubber.value); });
themeBtn.addEventListener('click', () => {
  const cur = document.documentElement.getAttribute('data-theme');
  document.documentElement.setAttribute('data-theme', cur === 'dark' ? 'light' : 'dark');
});
canvas.addEventListener('pointermove', (e) => { pointer = { x: e.clientX, y: e.clientY }; });
canvas.addEventListener('pointerleave', () => { pointer = null; tip.style.display = 'none'; });

function resize() {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  canvas.width = Math.floor(window.innerWidth * dpr);
  canvas.height = Math.floor(window.innerHeight * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}
window.addEventListener('resize', resize);
resize();

function render(now) {
  const dt = Math.min(0.06, (now - lastTime) / 1000);
  lastTime = now;
  const maxIdx = Math.max(0, DATA.months.length - 1);
  if (playing && maxIdx > 0) {
    playhead += dt * 0.65 * speeds[speedIdx];
    if (playhead > maxIdx) playhead = 0;
    scrubber.value = String(playhead);
  }
  const w = window.innerWidth, h = window.innerHeight;
  const cx = w * 0.5, cy = h * 0.48;
  const maxR = Math.min(w, h) * 0.39;
  const isDark = document.documentElement.getAttribute('data-theme') === 'dark';

  const bgGrad = ctx.createRadialGradient(cx, cy, maxR * 0.08, cx, cy, Math.max(w, h) * 0.72);
  bgGrad.addColorStop(0, isDark ? '#162038' : '#ffffff');
  bgGrad.addColorStop(0.55, isDark ? '#0e1424' : '#f1f5fc');
  bgGrad.addColorStop(1, isDark ? '#070a13' : '#e6eef9');
  ctx.fillStyle = bgGrad;
  ctx.fillRect(0, 0, w, h);

  // 星尘
  for (const d of dust) {
    const a = (isDark ? 0.28 : 0.22) + Math.sin(now * 0.0014 + d.p) * 0.14;
    ctx.fillStyle = isDark ? 'rgba(220,235,255,' + a.toFixed(3) + ')' : 'rgba(50,90,150,' + a.toFixed(3) + ')';
    ctx.beginPath();
    ctx.arc(d.x * w, d.y * h, d.r, 0, Math.PI * 2);
    ctx.fill();
  }

  // 同心轨道环
  [0.24, 0.52, 0.84].forEach((f, idx) => {
    ctx.strokeStyle = isDark ? (idx === 0 ? 'rgba(100,190,255,0.25)' : 'rgba(255,255,255,0.09)') : (idx === 0 ? 'rgba(0,130,230,0.22)' : 'rgba(20,30,50,0.09)');
    ctx.lineWidth = idx === 0 ? 1.2 : 1;
    ctx.beginPath();
    ctx.arc(cx, cy, maxR * f, 0, Math.PI * 2);
    ctx.stroke();
  });

  const idxA = Math.floor(playhead), idxB = Math.min(maxIdx, idxA + 1);
  const frac = smoothstep(playhead - idxA);
  const mA = DATA.months[idxA], mB = DATA.months[idxB];
  const curMonth = DATA.months[Math.round(playhead)] || '';
  monthLabel.textContent = fmtMonth(curMonth);
  const sum = DATA.monthSummaries[Math.round(playhead)];
  if (sum) {
    summaryLine.textContent = '当月 ' + sum.totalMessages.toLocaleString('zh-CN') + ' 条消息 · 活跃星体 ' + sum.activeNodes + ' 颗' + (sum.topNodeName ? ' · 最亮：' + sum.topNodeName : '');
  }

  let hovered = null;
  const visibleStars = [];
  for (const node of DATA.nodes) {
    if (filter !== 'all' && node.kind !== filter) continue;
    const cA = node.months[mA], cB = node.months[mB];
    const visA = cA ? 1 : (mA >= node.firstMonth && mA <= node.lastMonth ? 0.14 : 0);
    const visB = cB ? 1 : (mB >= node.firstMonth && mB <= node.lastMonth ? 0.14 : 0);
    const vis = visA + (visB - visA) * frac;
    if (vis <= 0.02) continue;
    const str = (cA ? cA.o : 0) + ((cB ? cB.o : 0) - (cA ? cA.o : 0)) * frac;
    const msg = (cA ? cA.t : 0) + ((cB ? cB.t : 0) - (cA ? cA.t : 0)) * frac;
    const prevA = angles.get(node.id) ?? (node.seed * Math.PI * 2);
    const nextA = prevA + dt * (0.09 + str * 0.24) * (node.seed >= 0.15 ? 1 : -1);
    angles.set(node.id, nextA);
    const rDist = maxR * Math.min(0.95, Math.max(0.16, 0.18 + Math.pow(1 - str, 0.82) * 0.72 + (node.seed - 0.5) * 0.045));
    const x = cx + Math.cos(nextA) * rDist;
    const y = cy + Math.sin(nextA) * rDist;
    const rad = (7 + Math.pow(str, 0.85) * 14) * (vis < 0.3 ? 0.6 : 1);
    let tr = trails.get(node.id);
    if (!tr) { tr = []; trails.set(node.id, tr); }
    tr.push({ x, y });
    if (tr.length > 26) tr.shift();
    visibleStars.push({ node, x, y, rad, vis, str, msg, tr });
    if (pointer && Math.hypot(pointer.x - x, pointer.y - y) <= rad + 8) {
      hovered = { node, x, y, msg };
    }
  }

  // 流光尾迹
  ctx.save();
  ctx.globalCompositeOperation = isDark ? 'lighter' : 'source-over';
  for (const s of visibleStars) {
    if (s.tr.length < 2 || s.vis < 0.2) continue;
    const rgb = s.node.kind === 'c2c' ? (isDark ? '255,180,105' : '215,115,35') : (isDark ? '95,195,255' : '20,120,220');
    for (let i = 1; i < s.tr.length; i++) {
      const t = i / s.tr.length;
      ctx.strokeStyle = 'rgba(' + rgb + ',' + (t * t * 0.45 * s.vis).toFixed(3) + ')';
      ctx.lineWidth = Math.max(1, s.rad * 0.42 * t);
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(s.tr[i - 1].x, s.tr[i - 1].y);
      ctx.lineTo(s.tr[i].x, s.tr[i].y);
      ctx.stroke();
    }
  }
  ctx.restore();

  // 星体
  for (const s of visibleStars) {
    const rgb = s.node.kind === 'c2c' ? (isDark ? '255,186,112' : '220,118,34') : (isDark ? '96,198,255' : '18,125,230');
    const glow = ctx.createRadialGradient(s.x, s.y, s.rad * 0.2, s.x, s.y, s.rad * 2.2);
    glow.addColorStop(0, 'rgba(' + rgb + ',' + (0.48 * s.vis).toFixed(3) + ')');
    glow.addColorStop(1, 'rgba(' + rgb + ',0)');
    ctx.fillStyle = glow;
    ctx.beginPath();
    ctx.arc(s.x, s.y, s.rad * 2.2, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = 'rgba(' + rgb + ',' + (0.9 * s.vis).toFixed(3) + ')';
    ctx.beginPath();
    ctx.arc(s.x, s.y, s.rad, 0, Math.PI * 2);
    ctx.fill();

    if (s.rad >= 11 && s.vis > 0.5) {
      ctx.fillStyle = isDark ? 'rgba(240,245,255,0.9)' : 'rgba(20,30,48,0.88)';
      ctx.font = '500 11px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(s.node.name.slice(0, 10), s.x, s.y + s.rad + 14);
    }
  }

  // 中心恒星「我」
  const pulse = 1 + Math.sin(now * 0.0025) * 0.06;
  const sunGlow = ctx.createRadialGradient(cx, cy, 4, cx, cy, 52 * pulse);
  sunGlow.addColorStop(0, isDark ? 'rgba(255,220,150,0.9)' : 'rgba(0,145,255,0.55)');
  sunGlow.addColorStop(1, 'rgba(0,145,255,0)');
  ctx.fillStyle = sunGlow;
  ctx.beginPath();
  ctx.arc(cx, cy, 52 * pulse, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = isDark ? '#fff5dc' : '#0088ee';
  ctx.beginPath();
  ctx.arc(cx, cy, 18, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = isDark ? '#1a1f2e' : '#ffffff';
  ctx.font = '700 12px sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText((DATA.self.name || '我').slice(0, 2), cx, cy);
  ctx.textBaseline = 'alphabetic';

  if (hovered) {
    tip.style.display = 'block';
    tip.style.left = Math.min(w - 200, hovered.x + 14) + 'px';
    tip.style.top = Math.max(12, hovered.y - 12) + 'px';
    tip.textContent = hovered.node.name + ' · ' + (hovered.node.kind === 'c2c' ? '好友' : '群聊') + ' · 当月约 ' + Math.round(hovered.msg) + ' 条';
  } else {
    tip.style.display = 'none';
  }
  requestAnimationFrame(render);
}
requestAnimationFrame(render);
</script>
</body>
</html>`;
}
