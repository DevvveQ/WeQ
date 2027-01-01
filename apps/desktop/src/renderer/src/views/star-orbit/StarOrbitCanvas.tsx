import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import type { StarOrbitDataset, StarOrbitNode } from '@weq/service/star-orbit';
import { groupAvatar, personAvatar } from '../../components/relationGraph/graphModel';
import {
  formatCompactCount,
  formatMonthZh,
  interpolateNodeAtPlayhead,
  orbitRadiusFraction,
  orbitalAngularSpeed,
  selectNonOverlappingLabels,
  starVisualRadius,
  type LabelCandidate,
} from './orbitMath';
import {
  resolveOrbitPalette,
  rgba,
  starAccentColor,
  type OrbitPalette,
  type Rgb,
} from './orbitPalette';
import type { StarOrbitFilterKind, StarOrbitRecordingOverlay } from './types';

export interface StarOrbitCanvasHandle {
  getCanvas(): HTMLCanvasElement | null;
  resetCamera(): void;
  focusNode(nodeId: string): void;
  requestRender(): void;
  captureSnapshotDataUrl(): string | null;
  setRecordingOverlay(overlay: StarOrbitRecordingOverlay | null): void;
  getPalette(): OrbitPalette;
}

interface StarOrbitCanvasProps {
  dataset: StarOrbitDataset;
  playheadRef: React.MutableRefObject<number>;
  filter: StarOrbitFilterKind;
  selectedNodeId: string | null;
  highlightedNodeId: string | null;
  playing: boolean;
  onSelectNode: (nodeId: string | null) => void;
}

interface DustStar {
  x: number;
  y: number;
  size: number;
  depth: number;
  phase: number;
  speed: number;
}

interface TrailPoint {
  x: number;
  y: number;
}

interface AvatarCacheEntry {
  img: HTMLImageElement;
  status: 'loading' | 'ready' | 'failed';
}

interface HitTarget {
  node: StarOrbitNode;
  x: number;
  y: number;
  radius: number;
  messages: number;
  reciprocity: number;
}

interface HoverTooltipState {
  node: StarOrbitNode;
  screenX: number;
  screenY: number;
  messages: number;
  reciprocity: number;
}

function createDustField(count: number): DustStar[] {
  const stars: DustStar[] = [];
  let s = 1337;
  const rand = () => {
    s = (s * 16807) % 2147483647;
    return (s - 1) / 2147483646;
  };
  for (let i = 0; i < count; i++) {
    stars.push({
      x: rand(),
      y: rand(),
      size: 0.65 + rand() * 1.45,
      depth: 0.3 + rand() * 0.7,
      phase: rand() * Math.PI * 2,
      speed: 0.55 + rand() * 1.35,
    });
  }
  return stars;
}

const DUST_FIELD = createDustField(150);
const TRAIL_MAX_POINTS = 34;

function nodeAvatarUrl(node: Pick<StarOrbitNode, 'kind' | 'uin' | 'targetId'>): string | null {
  if (node.kind === 'group') return groupAvatar(node.targetId);
  return node.uin ? personAvatar(node.uin) : null;
}

function shortInitial(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return '星';
  return Array.from(trimmed)[0] ?? '星';
}

function drawRoundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

export const StarOrbitCanvas = forwardRef<StarOrbitCanvasHandle, StarOrbitCanvasProps>(
  function StarOrbitCanvas(
    { dataset, playheadRef, filter, selectedNodeId, highlightedNodeId, playing, onSelectNode },
    ref,
  ) {
    const wrapRef = useRef<HTMLDivElement | null>(null);
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const paletteRef = useRef<OrbitPalette>(resolveOrbitPalette());
    const avatarCacheRef = useRef<Map<string, AvatarCacheEntry>>(new Map());
    const anglesRef = useRef<Map<string, number>>(new Map());
    const smoothedRadiusRef = useRef<Map<string, number>>(new Map());
    const trailsRef = useRef<Map<string, TrailPoint[]>>(new Map());
    const hitTargetsRef = useRef<HitTarget[]>([]);
    const hoveredIdRef = useRef<string | null>(null);
    const recordingOverlayRef = useRef<StarOrbitRecordingOverlay | null>(null);
    const reducedMotionRef = useRef<boolean>(
      typeof window !== 'undefined' &&
        Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches),
    );
    const scheduleRenderRef = useRef<() => void>(() => {});

    // 摄像机状态（支持平移、滚轮缩放与丝滑聚焦）
    const cameraRef = useRef({
      panX: 0,
      panY: 0,
      zoom: 1,
      targetPanX: 0,
      targetPanY: 0,
      targetZoom: 1,
    });
    const dragRef = useRef<{
      active: boolean;
      moved: boolean;
      startX: number;
      startY: number;
      originPanX: number;
      originPanY: number;
    }>({ active: false, moved: false, startX: 0, startY: 0, originPanX: 0, originPanY: 0 });

    const [tooltip, setTooltip] = useState<HoverTooltipState | null>(null);

    // 将最新 props 同步到 ref，确保 rAF 渲染循环零重启、满帧丝滑
    const stateRef = useRef({
      dataset,
      filter,
      selectedNodeId,
      highlightedNodeId,
      playing,
    });
    stateRef.current = { dataset, filter, selectedNodeId, highlightedNodeId, playing };

    const getAvatarImage = useCallback(
      (key: string, url: string | null): HTMLImageElement | null => {
        if (!url) return null;
        const cache = avatarCacheRef.current;
        const existing = cache.get(key);
        if (existing) {
          return existing.status === 'ready' ? existing.img : null;
        }
        if (cache.size > 260) {
          const firstKey = cache.keys().next().value;
          if (firstKey) cache.delete(firstKey);
        }
        const img = new Image();
        img.referrerPolicy = 'no-referrer';
        // 本地代理协议（weq-avatar:// / /_media/）开启 anonymous CORS，确保导出 PNG 与 WebM 时画布不被污染
        if (
          url.startsWith('weq-avatar:') ||
          url.startsWith('weq-media:') ||
          url.startsWith('/_media/') ||
          url.startsWith(window.location.origin)
        ) {
          img.crossOrigin = 'anonymous';
        }
        const entry: AvatarCacheEntry = { img, status: 'loading' };
        cache.set(key, entry);
        img.onload = () => {
          entry.status = img.naturalWidth > 0 ? 'ready' : 'failed';
          scheduleRenderRef.current();
        };
        img.onerror = () => {
          entry.status = 'failed';
        };
        img.src = url;
        return null;
      },
      [],
    );

    // 监听深浅色、皮肤（data-component-style）、主题色与系统减少动态效果，实时刷新星盘色板并触发重绘
    useEffect(() => {
      const refreshPalette = () => {
        paletteRef.current = resolveOrbitPalette(wrapRef.current);
        scheduleRenderRef.current();
      };
      refreshPalette();
      const observer = new MutationObserver(refreshPalette);
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['data-theme', 'data-component-style', 'style', 'class'],
      });
      const colorSchemeMql = window.matchMedia?.('(prefers-color-scheme: dark)');
      colorSchemeMql?.addEventListener?.('change', refreshPalette);

      const motionMql = window.matchMedia?.('(prefers-reduced-motion: reduce)');
      const refreshMotion = () => {
        reducedMotionRef.current = Boolean(motionMql?.matches);
        scheduleRenderRef.current();
      };
      refreshMotion();
      motionMql?.addEventListener?.('change', refreshMotion);
      return () => {
        observer.disconnect();
        colorSchemeMql?.removeEventListener?.('change', refreshPalette);
        motionMql?.removeEventListener?.('change', refreshMotion);
      };
    }, []);

    // 关键状态变化时按需唤醒渲染
    useEffect(() => {
      scheduleRenderRef.current();
    }, [dataset, filter, selectedNodeId, highlightedNodeId, playing]);

    // 数据集切换时重置尾迹缓冲，避免跨账号残影
    useEffect(() => {
      trailsRef.current.clear();
      smoothedRadiusRef.current.clear();
      scheduleRenderRef.current();
    }, [dataset.self.uin, dataset.generatedAt]);

    useImperativeHandle(ref, () => ({
      getCanvas: () => canvasRef.current,
      resetCamera: () => {
        cameraRef.current.targetPanX = 0;
        cameraRef.current.targetPanY = 0;
        cameraRef.current.targetZoom = 1;
        scheduleRenderRef.current();
      },
      focusNode: (nodeId: string) => {
        const hit = hitTargetsRef.current.find((item) => item.node.id === nodeId);
        const canvas = canvasRef.current;
        if (!hit || !canvas) return;
        const rect = canvas.getBoundingClientRect();
        const cx = rect.width * 0.5;
        const cy = rect.height * 0.48;
        const cam = cameraRef.current;
        // 将目标星体柔和拉向视口中偏左（给右侧详情卡留出呼吸空间）
        const targetScreenX = rect.width > 900 ? rect.width * 0.42 : cx;
        const worldX = (hit.x - cx - cam.panX) / cam.zoom;
        const worldY = (hit.y - cy - cam.panY) / cam.zoom;
        const nextZoom = Math.max(cam.targetZoom, 1.18);
        cam.targetZoom = Math.min(2.1, nextZoom);
        cam.targetPanX = targetScreenX - cx - worldX * cam.targetZoom;
        cam.targetPanY = cy - cy - worldY * cam.targetZoom;
        scheduleRenderRef.current();
      },
      requestRender: () => {
        scheduleRenderRef.current();
      },
      captureSnapshotDataUrl: () => {
        const canvas = canvasRef.current;
        if (!canvas || canvas.width === 0 || canvas.height === 0) return null;
        const pal = paletteRef.current;
        const out = document.createElement('canvas');
        out.width = canvas.width;
        out.height = canvas.height;
        const octx = out.getContext('2d');
        if (!octx) return null;
        octx.fillStyle = pal.exportBgSolid;
        octx.fillRect(0, 0, out.width, out.height);
        octx.drawImage(canvas, 0, 0);

        // 在快照左下角印上克制的星盘标题与月份印章
        const dpr = canvas.width / Math.max(1, canvas.getBoundingClientRect().width);
        const monthIdx = Math.round(playheadRef.current);
        const month = stateRef.current.dataset.months[monthIdx] ?? '';
        const summary = stateRef.current.dataset.monthSummaries[monthIdx];
        const pad = 26 * dpr;
        octx.save();
        octx.fillStyle = pal.labelText;
        octx.font = `600 ${Math.round(18 * dpr)}px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif`;
        octx.fillText(
          `${stateRef.current.dataset.self.name || '我'} 的社交星轨（${formatMonthZh(month)}）`,
          pad,
          out.height - pad - 18 * dpr,
        );
        if (summary) {
          octx.fillStyle = pal.labelSubText;
          octx.font = `500 ${Math.round(12 * dpr)}px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif`;
          octx.fillText(
            `当月 ${formatCompactCount(summary.totalMessages)} 条消息，${summary.activeNodes} 颗活跃星体（WeQ）`,
            pad,
            out.height - pad,
          );
        }
        octx.restore();
        try {
          return out.toDataURL('image/png');
        } catch {
          return null;
        }
      },
      setRecordingOverlay: (overlay) => {
        recordingOverlayRef.current = overlay;
        scheduleRenderRef.current();
      },
      getPalette: () => paletteRef.current,
    }));

    // 主渲染循环（高 DPI + 7 层分层绘制）
    useEffect(() => {
      const canvas = canvasRef.current;
      const wrap = wrapRef.current;
      if (!canvas || !wrap) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      let width = wrap.clientWidth || 960;
      let height = wrap.clientHeight || 640;
      let dpr = Math.min(2, window.devicePixelRatio || 1);

      let rafId = 0;
      let prevTime = performance.now();

      const renderFrame = (now: number): void => {
        rafId = 0;
        const dt = Math.min(0.05, Math.max(0.001, (now - prevTime) / 1000));
        prevTime = now;

        const {
          dataset: ds,
          filter: curFilter,
          selectedNodeId: selId,
          highlightedNodeId: hiId,
          playing: isPlaying,
        } = stateRef.current;
        const pal = paletteRef.current;
        const cam = cameraRef.current;
        const isRecording = Boolean(recordingOverlayRef.current?.active);
        const activeMotion = isPlaying || isRecording;
        const reduced = reducedMotionRef.current;
        const allowAmbientMotion = activeMotion && !reduced;
        const animNow = allowAmbientMotion ? now : 0;

        // 摄像机弹簧阻尼平滑追随；低动效直接落位，静止达标后停止空转
        let needsMoreFrames = false;
        const panDx = cam.targetPanX - cam.panX;
        const panDy = cam.targetPanY - cam.panY;
        const zoomDiff = cam.targetZoom - cam.zoom;
        if (
          reduced ||
          (Math.abs(panDx) <= 0.25 && Math.abs(panDy) <= 0.25 && Math.abs(zoomDiff) <= 0.0015)
        ) {
          cam.panX = cam.targetPanX;
          cam.panY = cam.targetPanY;
          cam.zoom = cam.targetZoom;
        } else {
          const camEase = 1 - Math.exp(-8.5 * dt);
          cam.panX += panDx * camEase;
          cam.panY += panDy * camEase;
          cam.zoom += zoomDiff * camEase;
          needsMoreFrames = true;
        }

        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, width, height);

        const cx = width * 0.5 + cam.panX;
        const cy = height * 0.48 + cam.panY;
        const baseRadius = Math.min(width, height) * (width < 560 ? 0.4 : 0.385);
        const maxR = baseRadius * cam.zoom;

        // ─── Layer 0: 自适应主题/皮肤的星云底幕 ───
        const bgGrad = ctx.createRadialGradient(
          cx,
          cy,
          maxR * 0.05,
          cx,
          cy,
          Math.max(width, height) * 0.78,
        );
        bgGrad.addColorStop(0, pal.bgInner);
        bgGrad.addColorStop(0.55, pal.bgMid);
        bgGrad.addColorStop(1, pal.bgOuter);
        ctx.fillStyle = bgGrad;
        ctx.fillRect(0, 0, width, height);

        // 三组缓慢呼吸的星云辉光团（暂停/低动效时保持静止）
        const driftA = allowAmbientMotion ? Math.sin(animNow * 0.00028) * 32 : 0;
        const driftB = allowAmbientMotion ? Math.cos(animNow * 0.00022) * 28 : 0;
        const lobes: Array<[number, number, number, string]> = [
          [cx - maxR * 0.42 + driftA, cy - maxR * 0.28, maxR * 0.92, pal.nebulaA],
          [cx + maxR * 0.45 - driftB, cy + maxR * 0.26, maxR * 0.86, pal.nebulaB],
          [cx + driftB * 0.6, cy - maxR * 0.52 + driftA * 0.5, maxR * 0.74, pal.nebulaC],
        ];
        for (const [lx, ly, lr, color] of lobes) {
          const lobeGrad = ctx.createRadialGradient(lx, ly, 0, lx, ly, Math.max(20, lr));
          lobeGrad.addColorStop(0, color);
          lobeGrad.addColorStop(1, 'rgba(0, 0, 0, 0)');
          ctx.fillStyle = lobeGrad;
          ctx.fillRect(0, 0, width, height);
        }

        // ─── Layer 1: 视差微闪星尘 ───
        for (const dust of DUST_FIELD) {
          const twinkle = allowAmbientMotion
            ? 0.45 + 0.55 * Math.sin(animNow * 0.0014 * dust.speed + dust.phase)
            : 0.72;
          const dx =
            (((dust.x * width + cam.panX * 0.14 * dust.depth + animNow * 0.004 * dust.depth) %
              width) +
              width) %
            width;
          const dy =
            (((dust.y * height + cam.panY * 0.14 * dust.depth) % height) + height) % height;
          const alpha = (pal.isDark ? 0.42 : 0.26) * dust.depth * twinkle;
          ctx.fillStyle = rgba(pal.dustRgb, alpha);
          ctx.beginPath();
          ctx.arc(dx, dy, dust.size * (0.7 + dust.depth * 0.45), 0, Math.PI * 2);
          ctx.fill();
        }

        // ─── Layer 2: 天文同心轨道环与方位刻度 ───
        ctx.save();
        ctx.strokeStyle = pal.axisStroke;
        ctx.lineWidth = 1;
        ctx.setLineDash([4, 6]);
        ctx.beginPath();
        ctx.moveTo(cx - maxR * 1.04, cy);
        ctx.lineTo(cx + maxR * 1.04, cy);
        ctx.moveTo(cx, cy - maxR * 1.04);
        ctx.lineTo(cx, cy + maxR * 1.04);
        ctx.stroke();
        ctx.setLineDash([]);

        const rings: Array<{ frac: number; label: string; major?: boolean }> = [
          { frac: 0.26, label: '核心密友环', major: true },
          { frac: 0.54, label: '高频互动环' },
          { frac: 0.84, label: '远景星轨环' },
        ];
        ctx.font = `500 10px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif`;
        ctx.textAlign = 'center';
        for (const ring of rings) {
          const r = maxR * ring.frac;
          ctx.strokeStyle = ring.major ? pal.ringMajorStroke : pal.ringStroke;
          ctx.lineWidth = ring.major ? 1.25 : 1;
          ctx.beginPath();
          ctx.arc(cx, cy, r, 0, Math.PI * 2);
          ctx.stroke();

          // 精巧刻度线
          const ticks = ring.major ? 24 : 36;
          for (let t = 0; t < ticks; t++) {
            const ang = (t / ticks) * Math.PI * 2;
            const inner = r - (t % 3 === 0 ? 4.5 : 2.2);
            ctx.beginPath();
            ctx.moveTo(cx + Math.cos(ang) * inner, cy + Math.sin(ang) * inner);
            ctx.lineTo(cx + Math.cos(ang) * r, cy + Math.sin(ang) * r);
            ctx.stroke();
          }
          if (r > 70) {
            ctx.fillStyle = pal.ringLabel;
            ctx.fillText(ring.label, cx, cy - r - 6);
          }
        }
        ctx.restore();

        // ─── 计算所有星体当帧插值坐标 ───
        const curPlayhead = playheadRef.current;
        const hoverId = hoveredIdRef.current;
        const renderList: Array<{
          node: StarOrbitNode;
          x: number;
          y: number;
          radius: number;
          orbitStrength: number;
          visibility: number;
          messages: number;
          reciprocity: number;
          isNewcomer: boolean;
          color: Rgb;
          selected: boolean;
          hovered: boolean;
          highlighted: boolean;
        }> = [];

        const radiusSpring = 1 - Math.exp(-5.5 * dt);

        for (const node of ds.nodes) {
          if (curFilter !== 'all' && node.kind !== curFilter) continue;
          const interp = interpolateNodeAtPlayhead(node, ds.months, curPlayhead);
          if (interp.visibility <= 0.025) {
            trailsRef.current.delete(node.id);
            continue;
          }

          const targetFrac = orbitRadiusFraction(interp.orbitStrength, node.seed);
          const prevFrac = smoothedRadiusRef.current.get(node.id) ?? targetFrac;
          const fracDiff = targetFrac - prevFrac;
          let nextFrac: number;
          if (reduced || Math.abs(fracDiff) <= 0.0015) {
            nextFrac = targetFrac;
          } else {
            nextFrac = prevFrac + fracDiff * radiusSpring;
            needsMoreFrames = true;
          }
          smoothedRadiusRef.current.set(node.id, nextFrac);

          const prevAngle = anglesRef.current.get(node.id) ?? node.seed * Math.PI * 2;
          // 仅在播放或录制且未开启低动效时公转，暂停与低动效下停止空转省电
          const omega = allowAmbientMotion
            ? orbitalAngularSpeed(interp.orbitStrength, node.seed) * 1.18
            : 0;
          const nextAngle = prevAngle + omega * dt;
          anglesRef.current.set(node.id, nextAngle);

          const dist = maxR * nextFrac;
          const x = cx + Math.cos(nextAngle) * dist;
          const y = cy + Math.sin(nextAngle) * dist;
          const selected = node.id === selId;
          const hovered = node.id === hoverId;
          const highlighted = node.id === hiId;
          const radius =
            starVisualRadius(
              interp.orbitStrength,
              interp.visibility,
              selected || highlighted,
              hovered,
            ) *
            cam.zoom ** 0.35;

          // 仅记录活跃星体的流光尾迹
          if (interp.visibility >= 0.22) {
            let trail = trailsRef.current.get(node.id);
            if (!trail) {
              trail = [];
              trailsRef.current.set(node.id, trail);
            }
            const last = trail[trail.length - 1];
            if (!last || Math.hypot(x - last.x, y - last.y) >= 1.5) {
              trail.push({ x, y });
              if (trail.length > TRAIL_MAX_POINTS) trail.shift();
            }
          }

          renderList.push({
            node,
            x,
            y,
            radius,
            orbitStrength: interp.orbitStrength,
            visibility: interp.visibility,
            messages: interp.messages,
            reciprocity: interp.reciprocity,
            isNewcomer: interp.isNewcomer,
            color: starAccentColor(node.kind, node.seed, pal),
            selected,
            hovered,
            highlighted,
          });
        }

        // 先画远景弱星，再画内轨核心星，选中/悬停星体置顶
        renderList.sort((a, b) => {
          const boostA = a.selected ? 3 : a.hovered || a.highlighted ? 2 : 0;
          const boostB = b.selected ? 3 : b.hovered || b.highlighted ? 2 : 0;
          if (boostA !== boostB) return boostA - boostB;
          return a.orbitStrength - b.orbitStrength;
        });

        // 更新点击命中表（逆序保证顶层优先）
        hitTargetsRef.current = [...renderList].reverse().map((item) => ({
          node: item.node,
          x: item.x,
          y: item.y,
          radius: item.radius,
          messages: item.messages,
          reciprocity: item.reciprocity,
        }));

        // ─── Layer 3: 流光尾迹（Glowing Orbital Trails） ───
        ctx.save();
        ctx.globalCompositeOperation = pal.trailBlendMode;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        for (const item of renderList) {
          if (item.visibility < 0.25) continue;
          const trail = trailsRef.current.get(item.node.id);
          if (!trail || trail.length < 2) continue;
          const emphasis = item.selected || item.hovered || item.highlighted ? 1.55 : 1;
          const baseAlpha = (pal.isDark ? 0.56 : 0.42) * item.visibility * emphasis;
          for (let i = 1; i < trail.length; i++) {
            const p0 = trail[i - 1]!;
            const p1 = trail[i]!;
            const ratio = i / trail.length;
            const segAlpha = Math.min(0.88, ratio * ratio * baseAlpha);
            ctx.strokeStyle = rgba(item.color, segAlpha);
            ctx.lineWidth = Math.max(1, item.radius * 0.48 * ratio * (emphasis > 1 ? 1.15 : 1));
            ctx.beginPath();
            ctx.moveTo(p0.x, p0.y);
            ctx.lineTo(p1.x, p1.y);
            ctx.stroke();
          }
        }
        ctx.restore();

        // ─── Layer 4: 中心恒星与焦点星体之间的引力光束 ───
        const focusStar = renderList.find(
          (item) => item.selected || item.hovered || item.highlighted,
        );
        if (focusStar) {
          ctx.save();
          const beamGrad = ctx.createLinearGradient(cx, cy, focusStar.x, focusStar.y);
          beamGrad.addColorStop(0, rgba(pal.selfColor, 0.72));
          beamGrad.addColorStop(0.5, rgba(focusStar.color, 0.46));
          beamGrad.addColorStop(1, rgba(focusStar.color, 0.85));
          ctx.strokeStyle = beamGrad;
          ctx.lineWidth = focusStar.selected ? 2.2 : 1.5;
          ctx.setLineDash([6, 5]);
          ctx.lineDashOffset = -(animNow * 0.03);
          ctx.beginPath();
          ctx.moveTo(cx, cy);
          ctx.lineTo(focusStar.x, focusStar.y);
          ctx.stroke();
          ctx.setLineDash([]);

          // 焦点星体所在瞬时轨道高亮圈
          const focusDist = Math.hypot(focusStar.x - cx, focusStar.y - cy);
          ctx.strokeStyle = rgba(focusStar.color, pal.isDark ? 0.34 : 0.32);
          ctx.lineWidth = 1.25;
          ctx.beginPath();
          ctx.arc(cx, cy, focusDist, 0, Math.PI * 2);
          ctx.stroke();
          ctx.restore();
        }

        // ─── Layer 5: 好友与群聊星体（真实头像裁剪 + 光环 + 双向度弧） ───
        const labelCandidates: LabelCandidate[] = [];
        const labelFont = `600 11.5px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif`;
        ctx.font = labelFont;

        for (const item of renderList) {
          const {
            x,
            y,
            radius: r,
            color,
            visibility: vis,
            node,
            selected,
            hovered,
            highlighted,
          } = item;

          // 外圈辉光晕
          const bloomR = r * (selected || highlighted ? 2.9 : hovered ? 2.45 : 2.15);
          const halo = ctx.createRadialGradient(x, y, r * 0.35, x, y, bloomR);
          halo.addColorStop(0, rgba(color, (pal.isDark ? 0.52 : 0.36) * vis));
          halo.addColorStop(0.55, rgba(color, (pal.isDark ? 0.16 : 0.11) * vis));
          halo.addColorStop(1, rgba(color, 0));
          ctx.fillStyle = halo;
          ctx.beginPath();
          ctx.arc(x, y, bloomR, 0, Math.PI * 2);
          ctx.fill();

          // 新入轨星体的脉动涟漪（低动效/暂停时隐藏空转动画）
          if (item.isNewcomer && vis > 0.5 && allowAmbientMotion) {
            const ripple = (animNow * 0.0012 + node.seed) % 1;
            ctx.strokeStyle = rgba(color, (1 - ripple) * 0.65);
            ctx.lineWidth = 1.4;
            ctx.beginPath();
            ctx.arc(x, y, r + ripple * 16, 0, Math.PI * 2);
            ctx.stroke();
          }

          // 群聊加绘外侧虚线双环，好友为柔和星环，一眼可辨
          if (node.kind === 'group' && vis > 0.35) {
            ctx.save();
            ctx.strokeStyle = rgba(color, (pal.isDark ? 0.68 : 0.62) * vis);
            ctx.lineWidth = 1.25;
            ctx.setLineDash([3.5, 3]);
            ctx.beginPath();
            ctx.arc(x, y, r + 3.6, 0, Math.PI * 2);
            ctx.stroke();
            ctx.restore();
          }

          // 星体本体（真实头像圆形裁剪，缺失或加载中用渐变字首星核兜底）
          ctx.save();
          ctx.globalAlpha = Math.min(1, vis);
          ctx.beginPath();
          ctx.arc(x, y, r, 0, Math.PI * 2);
          ctx.clip();

          const avatarImg = r >= 7.5 ? getAvatarImage(node.id, nodeAvatarUrl(node)) : null;
          if (avatarImg) {
            ctx.drawImage(avatarImg, x - r, y - r, r * 2, r * 2);
          } else {
            const coreGrad = ctx.createRadialGradient(x - r * 0.3, y - r * 0.3, r * 0.1, x, y, r);
            coreGrad.addColorStop(0, rgba(color, 0.95));
            coreGrad.addColorStop(1, pal.nodeFallbackBg);
            ctx.fillStyle = coreGrad;
            ctx.fillRect(x - r, y - r, r * 2, r * 2);
            if (r >= 9.5) {
              ctx.fillStyle = pal.nodeFallbackFg;
              ctx.font = `700 ${Math.round(r * 0.92)}px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif`;
              ctx.textAlign = 'center';
              ctx.textBaseline = 'middle';
              ctx.fillText(shortInitial(node.name), x, y + 0.5);
              ctx.textBaseline = 'alphabetic';
            }
          }
          ctx.restore();

          // 描边 + 双向互动度弧（越均衡弧越完整）
          ctx.strokeStyle = rgba(
            color,
            Math.min(1, (selected || hovered || highlighted ? 0.98 : 0.78) * vis),
          );
          ctx.lineWidth = selected || highlighted ? 2.6 : hovered ? 2.1 : 1.5;
          ctx.beginPath();
          ctx.arc(x, y, r + 0.6, 0, Math.PI * 2);
          ctx.stroke();

          if (vis > 0.5 && item.reciprocity > 0.08 && r >= 10) {
            ctx.strokeStyle = rgba(pal.selfColor, 0.78 * vis);
            ctx.lineWidth = 1.8;
            ctx.beginPath();
            ctx.arc(
              x,
              y,
              r + (node.kind === 'group' ? 6.2 : 3.2),
              -Math.PI / 2,
              -Math.PI / 2 + Math.PI * 2 * item.reciprocity,
            );
            ctx.stroke();
          }

          // 候选标签（供防重叠算法挑选展示）
          if (vis >= 0.45 && (selected || hovered || highlighted || item.orbitStrength >= 0.32)) {
            ctx.font = labelFont;
            const display = node.name.length > 10 ? `${node.name.slice(0, 9)}…` : node.name;
            const textW = ctx.measureText(display).width + 14;
            const priority = selected
              ? 1000
              : highlighted
                ? 950
                : hovered
                  ? 900
                  : item.orbitStrength * 100 + Math.log1p(item.messages);
            labelCandidates.push({
              id: node.id,
              x,
              y: y + r + 15,
              width: textW,
              height: 20,
              priority,
            });
          }
        }

        // ─── Layer 6: 中心恒星「我」 ───
        const selfR = Math.max(19, Math.min(28, 22 * cam.zoom ** 0.25));
        const solarPulse = allowAmbientMotion ? 1 + Math.sin(animNow * 0.0024) * 0.07 : 1;

        // 外层日冕
        const corona = ctx.createRadialGradient(
          cx,
          cy,
          selfR * 0.4,
          cx,
          cy,
          selfR * 3.1 * solarPulse,
        );
        corona.addColorStop(0, rgba(pal.selfColor, pal.isDark ? 0.75 : 0.48));
        corona.addColorStop(0.42, rgba(pal.accent, pal.isDark ? 0.28 : 0.18));
        corona.addColorStop(1, rgba(pal.accent, 0));
        ctx.fillStyle = corona;
        ctx.beginPath();
        ctx.arc(cx, cy, selfR * 3.1 * solarPulse, 0, Math.PI * 2);
        ctx.fill();

        // 缓慢旋转的星盘罗盘细环
        ctx.save();
        ctx.translate(cx, cy);
        ctx.rotate(animNow * 0.00025);
        ctx.strokeStyle = rgba(pal.selfColor, pal.isDark ? 0.6 : 0.52);
        ctx.lineWidth = 1.2;
        ctx.setLineDash([7, 5]);
        ctx.beginPath();
        ctx.arc(0, 0, selfR + 6.5, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();

        ctx.save();
        ctx.beginPath();
        ctx.arc(cx, cy, selfR, 0, Math.PI * 2);
        ctx.clip();
        const selfAvatar = getAvatarImage(
          `self:${ds.self.uin}`,
          ds.self.uin ? personAvatar(ds.self.uin) : null,
        );
        if (selfAvatar) {
          ctx.drawImage(selfAvatar, cx - selfR, cy - selfR, selfR * 2, selfR * 2);
        } else {
          const sunCore = ctx.createRadialGradient(
            cx - selfR * 0.25,
            cy - selfR * 0.25,
            2,
            cx,
            cy,
            selfR,
          );
          sunCore.addColorStop(0, pal.selfCoreInner);
          sunCore.addColorStop(0.55, rgba(pal.selfColor, 0.96));
          sunCore.addColorStop(1, rgba(pal.accent, 0.96));
          ctx.fillStyle = sunCore;
          ctx.fillRect(cx - selfR, cy - selfR, selfR * 2, selfR * 2);
          ctx.fillStyle = pal.selfFallbackFg;
          ctx.font = `700 ${Math.round(selfR * 0.72)}px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif`;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(shortInitial(ds.self.name || '我'), cx, cy + 0.5);
          ctx.textBaseline = 'alphabetic';
        }
        ctx.restore();

        ctx.strokeStyle = rgba(pal.selfColor, 0.92);
        ctx.lineWidth = 2.4;
        ctx.beginPath();
        ctx.arc(cx, cy, selfR + 0.8, 0, Math.PI * 2);
        ctx.stroke();

        // ─── Layer 7: 防重叠磨砂星体名称标签 ───
        const maxLabels = width < 560 ? 8 : 16;
        const acceptedLabels = selectNonOverlappingLabels(labelCandidates, maxLabels, 6);
        const starById = new Map(renderList.map((s) => [s.node.id, s]));
        ctx.font = labelFont;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';

        for (const cand of labelCandidates) {
          if (!acceptedLabels.has(cand.id)) continue;
          const star = starById.get(cand.id);
          if (!star) continue;
          const display =
            star.node.name.length > 10 ? `${star.node.name.slice(0, 9)}…` : star.node.name;
          const pillX = cand.x - cand.width * 0.5;
          const pillY = cand.y - cand.height * 0.5;

          ctx.fillStyle = pal.labelBg;
          drawRoundedRectPath(ctx, pillX, pillY, cand.width, cand.height, 9);
          ctx.fill();

          ctx.strokeStyle =
            star.selected || star.highlighted ? rgba(star.color, 0.88) : pal.labelBorder;
          ctx.lineWidth = star.selected || star.highlighted ? 1.4 : 1;
          ctx.stroke();

          ctx.fillStyle = pal.labelText;
          ctx.fillText(display, cand.x, cand.y + 0.5);
        }
        ctx.textBaseline = 'alphabetic';

        // ─── 录制 WebM 时的电影感水印叠加（直接烧录进视频帧） ───
        const rec = recordingOverlayRef.current;
        if (rec?.active) {
          ctx.save();
          const pad = 24;
          ctx.fillStyle = pal.labelBg;
          drawRoundedRectPath(ctx, pad, height - 88, Math.min(340, width - pad * 2), 62, 14);
          ctx.fill();
          ctx.strokeStyle = pal.labelBorder;
          ctx.lineWidth = 1;
          ctx.stroke();

          ctx.textAlign = 'left';
          ctx.fillStyle = pal.labelText;
          ctx.font = `700 17px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif`;
          ctx.fillText(`${rec.title}（${rec.monthLabel}）`, pad + 14, height - 58);

          ctx.fillStyle = pal.labelSubText;
          ctx.font = `500 12px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif`;
          ctx.fillText(rec.statsLine, pad + 14, height - 38);
          ctx.restore();
        }

        if (activeMotion || needsMoreFrames) {
          rafId = requestAnimationFrame(renderFrame);
        }
      };

      const scheduleRender = () => {
        if (rafId !== 0) return;
        prevTime = performance.now();
        rafId = requestAnimationFrame(renderFrame);
      };
      scheduleRenderRef.current = scheduleRender;

      const applySize = () => {
        width = Math.max(240, wrap.clientWidth);
        height = Math.max(220, wrap.clientHeight);
        dpr = Math.min(2, window.devicePixelRatio || 1);
        const targetW = Math.round(width * dpr);
        const targetH = Math.round(height * dpr);
        if (canvas.width !== targetW || canvas.height !== targetH) {
          canvas.width = targetW;
          canvas.height = targetH;
        }
        scheduleRender();
      };
      applySize();
      const ro = new ResizeObserver(applySize);
      ro.observe(wrap);

      return () => {
        scheduleRenderRef.current = () => {};
        if (rafId !== 0) cancelAnimationFrame(rafId);
        ro.disconnect();
      };
    }, [playheadRef, getAvatarImage]);

    const findHitAt = (clientX: number, clientY: number): HitTarget | null => {
      const canvas = canvasRef.current;
      if (!canvas) return null;
      const rect = canvas.getBoundingClientRect();
      const x = clientX - rect.left;
      const y = clientY - rect.top;
      for (const hit of hitTargetsRef.current) {
        const threshold = Math.max(14, hit.radius + 7);
        if (Math.hypot(x - hit.x, y - hit.y) <= threshold) {
          return hit;
        }
      }
      return null;
    };

    const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
      if (e.button !== 0) return;
      e.currentTarget.setPointerCapture(e.pointerId);
      dragRef.current = {
        active: true,
        moved: false,
        startX: e.clientX,
        startY: e.clientY,
        originPanX: cameraRef.current.targetPanX,
        originPanY: cameraRef.current.targetPanY,
      };
    };

    const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
      const drag = dragRef.current;
      if (drag.active) {
        const dx = e.clientX - drag.startX;
        const dy = e.clientY - drag.startY;
        if (Math.hypot(dx, dy) > 4) drag.moved = true;
        if (drag.moved) {
          cameraRef.current.targetPanX = drag.originPanX + dx;
          cameraRef.current.targetPanY = drag.originPanY + dy;
          hoveredIdRef.current = null;
          setTooltip(null);
          scheduleRenderRef.current();
          return;
        }
      }
      const hit = findHitAt(e.clientX, e.clientY);
      const nextHoverId = hit?.node.id ?? null;
      if (hoveredIdRef.current !== nextHoverId) {
        hoveredIdRef.current = nextHoverId;
        scheduleRenderRef.current();
      }
      if (hit && wrapRef.current) {
        const rect = wrapRef.current.getBoundingClientRect();
        setTooltip({
          node: hit.node,
          screenX: e.clientX - rect.left,
          screenY: e.clientY - rect.top,
          messages: hit.messages,
          reciprocity: hit.reciprocity,
        });
      } else {
        setTooltip(null);
      }
    };

    const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
      const drag = dragRef.current;
      if (!drag.active) return;
      drag.active = false;
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
      if (!drag.moved) {
        const hit = findHitAt(e.clientX, e.clientY);
        onSelectNode(hit ? hit.node.id : null);
      }
    };

    const handleWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
      e.preventDefault();
      const factor = Math.exp(-e.deltaY * 0.0014);
      const next = Math.min(2.6, Math.max(0.55, cameraRef.current.targetZoom * factor));
      cameraRef.current.targetZoom = next;
      scheduleRenderRef.current();
    };

    const handleDoubleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
      const hit = findHitAt(e.clientX, e.clientY);
      if (!hit) {
        cameraRef.current.targetPanX = 0;
        cameraRef.current.targetPanY = 0;
        cameraRef.current.targetZoom = 1;
        scheduleRenderRef.current();
      }
    };

    const stageW = wrapRef.current?.clientWidth ?? 600;
    const stageH = wrapRef.current?.clientHeight ?? 480;
    const tooltipStyle = tooltip
      ? (() => {
          const tipW = 228;
          const tipH = 92;
          const bottomSafe = stageH > 320 ? 124 : 12;
          const maxLeft = Math.max(12, stageW - tipW - 12);
          const maxTop = Math.max(12, stageH - bottomSafe - tipH);
          const preferredTop = tooltip.screenY - 14;
          const clampedTop =
            preferredTop > maxTop
              ? Math.max(12, Math.min(maxTop, tooltip.screenY - tipH - 12))
              : Math.max(12, preferredTop);
          return {
            left: `${Math.min(maxLeft, Math.max(12, tooltip.screenX + 16))}px`,
            top: `${clampedTop}px`,
          };
        })()
      : undefined;

    return (
      <div ref={wrapRef} className="weq-orbit-stage">
        <canvas
          ref={canvasRef}
          className={`weq-orbit-canvas${tooltip ? ' is-pointing' : ''}`}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerLeave={() => {
            if (hoveredIdRef.current !== null) {
              hoveredIdRef.current = null;
              scheduleRenderRef.current();
            }
            setTooltip(null);
          }}
          onWheel={handleWheel}
          onDoubleClick={handleDoubleClick}
          aria-label="社交星轨画布"
        />
        {tooltip ? (
          <div className="weq-orbit-tooltip" style={tooltipStyle} role="status">
            <div className="weq-orbit-tooltip-head">
              <strong>{tooltip.node.name}</strong>
              <span className={`weq-orbit-kind-tag is-${tooltip.node.kind}`}>
                {tooltip.node.kind === 'c2c' ? '好友' : '群聊'}
              </span>
            </div>
            <div className="weq-orbit-tooltip-meta">
              <span>当月约 {formatCompactCount(tooltip.messages)} 条</span>
              <span>
                {tooltip.node.kind === 'c2c' ? '双向度' : '参与度'}{' '}
                {Math.round(tooltip.reciprocity * 100)}%
              </span>
            </div>
            <div className="weq-orbit-tooltip-hint">点击查看当月高频词与原记录</div>
          </div>
        ) : null}
      </div>
    );
  },
);
