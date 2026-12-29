/**
 * 「一键分享到 QQ 空间」预览灯箱。
 *
 * 用户在结尾页点「分享到空间」后弹出：逐页预览将要发出的卡片（一页一图，
 * 不用长图），文案可改、图片不可改；可勾选要发的页面（说说上限 9 张）与
 * 可见权限。确认后走 `annualReport.shareQzone`：主进程逐页渲染 PNG → 逐张
 * 上传 Qzone 图床 → 发表说说。
 *
 * 设计要点：
 * - 默认可见权限为「仅自己可见」（`ugcRight = 64`），降低误公开发布风险；
 * - 默认勾选排除收尾页 `end`，不占用 9 张限额；
 * - 实时跟随报告最新就绪的 `slides`，未全就绪时展示清晰提示，不锁死残缺快照；
 * - 右侧九宫格展示每页的真实数据可视化微缩预览卡（按发送顺位排列）；
 * - 非全屏挂在 `document.body` 时显式同步报告自定义字体令牌，内外一致。
 */

import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactElement } from 'react';
import { useMultiSelection } from '../../hooks/useMultiSelection';
import { createPortal } from 'react-dom';
import { AlertCircle, Check, Earth, Lock, Users } from 'lucide-react';
import { isAllTimeYear } from '@weq/service/report-time';
import { client } from '../../trpc/client';
import { accountBinding } from '../../lib/clientPreferences';
import { useToast } from '../../components/Toast.shared';
import { AvatarPicture } from '../../components/AvatarPicture';
import { useSelfFace } from './useSelfFace';
import { useReportView } from './reportContext';
import { reportFontFamily } from './reportFont';
import type { ExportSlide } from './exportHtml';
import { OverlayLayerContext, useOverlayLayerScope } from '../../lib/overlayStack';
import { useSurfaceEscape, useSurfaceEscapeDismissal } from '../../lib/surfaceEscape';
import { useWorkspaceMenu } from '../../state/workspaceMenu';
import '../../styles/annual-report-save.css';

/** 说说一次最多带 9 张图（Qzone 服务端限制）。 */
const QZONE_MAX_IMAGES = 9;
const sharesInFlight = new Set<string>();

type DeckSummary = { total: number; ready: number; pending: number; failed: number };

function fmt(n: number): string {
  return new Intl.NumberFormat('zh-CN').format(Math.round(n));
}

/** 默认分享文案 —— 用户可改。统一 WeQ 大小写。 */
function defaultShareText(year: number): string {
  return isAllTimeYear(year)
    ? '我的全部 QQ 聊天记录报告出炉了，由 WeQ 从本机记录里算出来的。\n也来生成你的：github.com/DevvveQ/WeQ'
    : `我的 ${year} 年度聊天报告出炉了，由 WeQ 从本机记录里算出来的。\n也来生成你的：github.com/DevvveQ/WeQ`;
}

type UgcRight = 1 | 4 | 64;

const UGC_RIGHT_OPTIONS: Array<{ value: UgcRight; label: string; icon: typeof Earth }> = [
  { value: 1, label: '所有人可见', icon: Earth },
  { value: 4, label: '好友可见', icon: Users },
  { value: 64, label: '仅自己可见', icon: Lock },
];

type ThumbVisual = {
  tone: string;
  ghost: string;
  hero: string;
  sub: string;
  badge: string;
  motif:
    | { kind: 'rail'; ratio: number }
    | { kind: 'bars'; values: number[] }
    | { kind: 'grid'; levels: number[] }
    | { kind: 'beam'; pos: number }
    | { kind: 'echo'; lines: number }
    | { kind: 'orbit' }
    | { kind: 'film'; count: number }
    | { kind: 'bubble' }
    | { kind: 'dots' };
};

/** 从真实 slide 数据提取微缩卡视觉摘要，让九宫格与列表呈现真实内容而非纯数字空框。 */
function buildThumbVisual(slide: ExportSlide, year: number): ThumbVisual {
  const id = slide.page.id;
  const data = (slide.data ?? {}) as Record<string, unknown>;
  const yr = isAllTimeYear(year) ? 'ALL' : String(year);

  if (id === 'overview') {
    const total = Number(data.totalSent ?? 0);
    const c2c = Number(data.c2cSent ?? 0);
    const grp = Number(data.groupSent ?? 0);
    const ratio = c2c + grp > 0 ? Math.round((c2c / (c2c + grp)) * 100) : 50;
    return {
      tone: 'var(--rp-accent)',
      ghost: yr,
      hero: fmt(total),
      sub: '句话',
      badge: `${fmt(total)} 句`,
      motif: { kind: 'rail', ratio },
    };
  }
  if (id === 'rhythm') {
    const label = (data.label ?? {}) as { word?: string };
    const hourly = Array.isArray(data.hourly) ? (data.hourly as number[]) : [];
    const bars = Array.from({ length: 8 }, (_, i) => {
      const slice = hourly.slice(i * 3, i * 3 + 3);
      return slice.reduce((a, b) => a + Number(b || 0), 0);
    });
    const word = String(label.word ?? '作息');
    return {
      tone: '#9a7440',
      ghost: '24h',
      hero: word,
      sub: `${String(Number(data.peakHour ?? 0)).padStart(2, '0')}:00 峰值`,
      badge: word,
      motif: { kind: 'bars', values: bars.some((v) => v > 0) ? bars : [2, 5, 3, 7, 9, 6, 4, 8] },
    };
  }
  if (id === 'spark') {
    const top = (data.topDay ?? null) as { total?: number; peerName?: string } | null;
    const wallDays = Array.isArray(data.wallDays)
      ? (data.wallDays as Array<{ count?: number }>)
      : [];
    const max = Math.max(1, ...wallDays.map((d) => Number(d.count ?? 0)));
    const levels = Array.from({ length: 18 }, (_, i) => {
      const sample = wallDays[Math.floor((i / 18) * wallDays.length)];
      const count = Number(sample?.count ?? 0);
      return count > 0 ? Math.min(4, 1 + Math.ceil((count / max) * 3)) : 0;
    });
    const num = Number(top?.total ?? data.sentTotal ?? 0);
    return {
      tone: '#2e7d55',
      ghost: yr,
      hero: fmt(num),
      sub: top?.peerName ? `与 ${top.peerName}` : '私聊火花',
      badge: `${fmt(Number(data.activeDays ?? 0))} 天`,
      motif: { kind: 'grid', levels },
    };
  }
  if (id === 'friends') {
    const messageTop = Array.isArray(data.messageTop)
      ? (data.messageTop as Array<{ peerName?: string; value?: number }>)
      : [];
    const sparkTop = Array.isArray(data.sparkTop)
      ? (data.sparkTop as Array<{ peerName?: string; value?: number }>)
      : [];
    const champ = messageTop[0] ?? sparkTop[0];
    const bars = messageTop.slice(0, 6).map((e) => Number(e.value ?? 0));
    return {
      tone: '#c2703d',
      ghost: '友',
      hero: champ?.peerName ? String(champ.peerName) : `${fmt(Number(data.friendCount ?? 0))} 位`,
      sub: champ ? `${fmt(Number(champ.value ?? 0))} ${messageTop[0] ? '条' : '天'}` : '好友榜',
      badge: `${fmt(Number(data.friendCount ?? 0))} 位好友`,
      motif: { kind: 'bars', values: bars.length > 0 ? bars : [9, 7, 5, 4, 3, 2] },
    };
  }
  if (id === 'months') {
    const champ = (data.champion ?? null) as { peerName?: string } | null;
    const months = Number(data.championMonths ?? 0);
    const cells = Array.isArray(data.months) ? (data.months as Array<{ top?: unknown }>) : [];
    const levels = Array.from({ length: 12 }, (_, i) => (cells[i]?.top ? 3 : 0));
    return {
      tone: '#a2435d',
      ghost: '12',
      hero: champ?.peerName ? String(champ.peerName) : `${months} 个月`,
      sub: months > 0 ? `${months} 个月榜首` : '十二个月',
      badge: `${months} 个月`,
      motif: { kind: 'grid', levels },
    };
  }
  if (id === 'openers') {
    const pct = Math.round(Number(data.selfRatio ?? 0) * 100);
    return {
      tone: '#6d4f93',
      ghost: '先',
      hero: `${pct}%`,
      sub: '你先开口',
      badge: `${pct}% 主动`,
      motif: { kind: 'beam', pos: pct },
    };
  }
  if (id === 'home') {
    const groups = Array.isArray(data.groups)
      ? (data.groups as Array<{ groupName?: string; sentCount?: number; weekly?: number[] }>)
      : [];
    const top = (data.top ?? null) as { groupName?: string; sentCount?: number } | null;
    const name = String(groups[0]?.groupName ?? top?.groupName ?? '我的主场');
    const count = Number(groups[0]?.sentCount ?? top?.sentCount ?? 0);
    const weekly = groups[0]?.weekly?.slice(0, 8) ?? [];
    return {
      tone: '#9a6b21',
      ghost: '群',
      hero: name,
      sub: `${fmt(count)} 条发言`,
      badge: `${fmt(Number(data.activeGroupCount ?? groups.length))} 个群`,
      motif: { kind: 'bars', values: weekly.length > 0 ? weekly : [4, 7, 5, 9, 6, 8, 5, 7] },
    };
  }
  if (id === 'mate') {
    const top = (data.top ?? null) as { name?: string; sharedCount?: number } | null;
    const count = Number(top?.sharedCount ?? 0);
    return {
      tone: '#3f7f77',
      ghost: '缘',
      hero: top?.name ? String(top.name) : '同路人',
      sub: count > 0 ? `${fmt(count)} 个共同群` : '圈子重逢',
      badge: count > 0 ? `${fmt(count)} 群同频` : '同路人',
      motif: { kind: 'orbit' },
    };
  }
  if (id === 'at') {
    const total = Math.max(Number(data.atTotal ?? 0), Number(data.atMeTotal ?? 0));
    return {
      tone: '#3d5a99',
      ghost: '@',
      hero: fmt(total),
      sub: '次点名',
      badge: `${fmt(total)} 次`,
      motif: { kind: 'beam', pos: 64 },
    };
  }
  if (id === 'poke') {
    const out = Number(data.pokeTotal ?? 0);
    const incoming = Number(data.pokeMeTotal ?? 0);
    return {
      tone: '#a8503c',
      ghost: '戳',
      hero: `${fmt(out)} / ${fmt(incoming)}`,
      sub: '戳与被戳',
      badge: `${fmt(out + incoming)} 次`,
      motif: { kind: 'dots' },
    };
  }
  if (id === 'echo') {
    const feat = (data.mineLongest ?? data.longest ?? null) as {
      text?: string;
      count?: number;
    } | null;
    const phrase = feat?.text
      ? `「${String(feat.text).slice(0, 8)}」`
      : `${fmt(Number(data.runs ?? 0))} 场`;
    return {
      tone: '#2f7a7a',
      ghost: '齐',
      hero: phrase,
      sub: feat?.count ? `连响 ${fmt(feat.count)} 次` : '复读齐声',
      badge: `${fmt(Number(data.runs ?? 0))} 场齐声`,
      motif: { kind: 'echo', lines: 3 },
    };
  }
  if (id === 'dress') {
    const outfits = Array.isArray(data.outfits)
      ? (data.outfits as Array<{ count?: number; bubbleName?: string }>)
      : [];
    const count = Number(outfits[0]?.count ?? data.decorated ?? 0);
    return {
      tone: 'var(--rp-accent)',
      ghost: '装',
      hero: fmt(count),
      sub: outfits[0]?.bubbleName ? String(outfits[0].bubbleName) : '条穿这身',
      badge: `${fmt(count)} 条装扮`,
      motif: { kind: 'bubble' },
    };
  }
  if (id === 'voice') {
    const word = (data.word ?? null) as { word?: string; count?: number } | null;
    const text = String(word?.word ?? '我的话');
    return {
      tone: '#9a4f3a',
      ghost: '话',
      hero: text,
      sub: word?.count ? `说了 ${fmt(word.count)} 次` : '口头禅',
      badge: text,
      motif: { kind: 'rail', ratio: 68 },
    };
  }
  if (id === 'qzone') {
    const total = Number(data.total ?? 0);
    const gallery = Array.isArray(data.gallery) ? data.gallery.length : 0;
    return {
      tone: '#2f6fa8',
      ghost: '忆',
      hero: fmt(total),
      sub: '条说说',
      badge: `${fmt(total)} 条说说`,
      motif: { kind: 'film', count: Math.min(4, Math.max(3, gallery)) },
    };
  }
  if (id === 'devices') {
    const live = (data.live ?? null) as {
      platforms?: Array<{ label?: string; share?: number }>;
    } | null;
    const clusters = Array.isArray(data.clusters)
      ? (data.clusters as Array<{ label?: string; share?: number; count?: number }>)
      : [];
    const top = live?.platforms?.[0] ?? clusters.find((c) => Number(c.count ?? 0) > 0);
    const pct = top ? Math.round(Number(top.share ?? 0) * 100) : 0;
    const label = String(top?.label ?? '常用设备');
    return {
      tone: 'var(--rp-accent)',
      ghost: 'OS',
      hero: label,
      sub: pct > 0 ? `${pct}%` : '设备分布',
      badge: label,
      motif: { kind: 'rail', ratio: Math.max(12, pct || 58) },
    };
  }
  return {
    tone: 'var(--rp-accent)',
    ghost: id === 'end' ? 'FIN' : slide.page.category.slice(0, 3),
    hero: id === 'end' ? 'The End' : slide.page.title,
    sub: id === 'end' ? '收尾页' : slide.page.category,
    badge: id === 'end' ? '收尾页' : slide.page.category,
    motif: { kind: 'rail', ratio: 100 },
  };
}

function ThumbMotif({ motif }: { motif: ThumbVisual['motif'] }): ReactElement {
  if (motif.kind === 'rail') {
    return (
      <span className="weq-qzshare-motif-rail" aria-hidden>
        <i style={{ width: `${Math.max(8, Math.min(100, motif.ratio))}%` }} />
      </span>
    );
  }
  if (motif.kind === 'bars') {
    const max = Math.max(1, ...motif.values);
    return (
      <span className="weq-qzshare-motif-bars" aria-hidden>
        {motif.values.map((v, idx) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: 微缩柱状图按槽位渲染
          <i key={idx} style={{ height: `${Math.max(16, Math.round((v / max) * 100))}%` }} />
        ))}
      </span>
    );
  }
  if (motif.kind === 'grid') {
    return (
      <span className="weq-qzshare-motif-grid" aria-hidden>
        {motif.levels.slice(0, 12).map((lvl, idx) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: 微缩热力格按位置对齐
          <i key={idx} data-lvl={lvl} />
        ))}
      </span>
    );
  }
  if (motif.kind === 'beam') {
    return (
      <span className="weq-qzshare-motif-beam" aria-hidden>
        <i style={{ left: `${Math.max(6, Math.min(94, motif.pos))}%` }} />
      </span>
    );
  }
  if (motif.kind === 'echo') {
    return (
      <span className="weq-qzshare-motif-echo" aria-hidden>
        <i style={{ width: '92%' }} />
        <i style={{ width: '70%', opacity: 0.65 }} />
        <i style={{ width: '48%', opacity: 0.38 }} />
      </span>
    );
  }
  if (motif.kind === 'orbit') {
    return (
      <span className="weq-qzshare-motif-orbit" aria-hidden>
        <i />
      </span>
    );
  }
  if (motif.kind === 'film') {
    return (
      <span className="weq-qzshare-motif-film" aria-hidden>
        {Array.from({ length: motif.count }, (_, idx) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: 微缩胶片格按位置对齐
          <i key={idx} />
        ))}
      </span>
    );
  }
  if (motif.kind === 'bubble') {
    return <span className="weq-qzshare-motif-bubble" aria-hidden />;
  }
  return (
    <span className="weq-qzshare-motif-dots" aria-hidden>
      <i />
      <i />
      <i />
      <i />
      <i />
    </span>
  );
}

/** 选出默认要发的页面 ID：排除收尾页 `end`，按报告顺序最多 9 张。 */
function defaultSelectedIds(slides: ExportSlide[]): Set<string> {
  return new Set(
    slides
      .filter((slide) => slide.page.id !== 'end')
      .slice(0, QZONE_MAX_IMAGES)
      .map((slide) => slide.page.id),
  );
}

export function QzoneShareLightbox({
  year,
  slides,
  getHtml,
  onClose,
}: {
  year: number;
  /** 已加载的页面（报告顺序，支持在灯箱打开期间随加载进度实时更新）。 */
  slides: ExportSlide[];
  /** 现取导出用的自包含 HTML（接收提交瞬间的 slides 快照，保证与 slideIndexes 精确对齐）。 */
  getHtml: (targetSlides: ExportSlide[]) => Promise<string>;
  onClose: () => void;
}): ReactElement {
  const pushToast = useToast((s) => s.push);
  const surface = useRef<HTMLDivElement>(null);
  const { layer, scope } = useOverlayLayerScope(true, { elementRef: surface });
  useSurfaceEscape(surface, onClose, true, true, 100, scope, true);
  useSurfaceEscapeDismissal(surface, onClose, true);
  const selfFace = useSelfFace();
  const reportView = useReportView();
  const { overlayHostRef } = reportView;
  const reportFontId = reportView.reportFontId ?? 0;
  const deckSummary = (reportView as typeof reportView & { deckSummary?: DeckSummary }).deckSummary;

  /**
   * portal 目标只在挂载时判一次：全屏播放时挂在报告浮层宿主，非全屏挂在
   * document.body 以压暗应用图标栏。非全屏时把报告主字体令牌同步挂在 scrim 上，
   * 避免丢失用户在装扮页选中的自定义字体。
   */
  const [portalTarget] = useState<Element>(() => {
    const host = overlayHostRef.current;
    return host?.closest(':fullscreen') ? host : document.body;
  });

  const seenIdsRef = useRef<Set<string>>(new Set(slides.map((s) => s.page.id)));
  const touchedIdsRef = useRef<Set<string>>(new Set());
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => defaultSelectedIds(slides));
  const [content, setContent] = useState(() => defaultShareText(year));
  /** 默认仅自己可见，避免用户未留意权限就公开广播聊天报告。 */
  const [ugcRight, setUgcRight] = useState<UgcRight>(64);

  // 实时同步最新就绪的 slides：保留用户已手动改过的勾选状态，并自动补选新就绪的非 end 页（不超 9 张）。
  useEffect(() => {
    const currentIds = new Set(slides.map((s) => s.page.id));
    setSelectedIds((prev) => {
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (currentIds.has(id)) next.add(id);
        else changed = true;
      }
      for (const slide of slides) {
        const id = slide.page.id;
        if (!seenIdsRef.current.has(id)) {
          seenIdsRef.current.add(id);
          if (id !== 'end' && !touchedIdsRef.current.has(id) && next.size < QZONE_MAX_IMAGES) {
            next.add(id);
            changed = true;
          }
        }
      }
      return changed ? next : prev;
    });
  }, [slides]);

  const handleSelectionChange = (next: Set<string>): void => {
    for (const slide of slides) {
      const id = slide.page.id;
      if (selectedIds.has(id) !== next.has(id)) touchedIdsRef.current.add(id);
    }
    setSelectedIds(next);
  };

  const toggleSlideId = (id: string): void => {
    touchedIdsRef.current.add(id);
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const overLimit = selectedIds.size > QZONE_MAX_IMAGES;
  const canSubmit = selectedIds.size > 0 && content.trim().length > 0 && !overLimit;
  const selection = useMultiSelection({
    ids: slides.map((slide) => slide.page.id),
    selected: selectedIds,
    onChange: handleSelectionChange,
    escapeClearsSelection: false,
  });

  const thumbById = useMemo(() => {
    const map = new Map<string, ThumbVisual>();
    for (const slide of slides) map.set(slide.page.id, buildThumbVisual(slide, year));
    return map;
  }, [slides, year]);

  /**
   * 灯箱开着时挡掉报告的翻页手势：滚轮 / 触摸 / 键盘都会先被这里吃掉，底下的
   * 年度报告不再跟着灯箱一起滚。
   */
  useEffect(() => {
    const stop = (event: Event): void => event.stopPropagation();
    window.addEventListener('wheel', stop, { capture: true });
    window.addEventListener('touchmove', stop, { capture: true });
    return () => {
      window.removeEventListener('wheel', stop, { capture: true });
      window.removeEventListener('touchmove', stop, { capture: true });
    };
  }, [onClose]);

  /**
   * 发送顺序 = 报告页顺序中已勾选的那些。九宫格预览用它让用户不用猜
   * 说说里的图序：第 N 格就是第 N 张图。
   */
  const orderedSelected = useMemo(
    () =>
      slides
        .map((slide, index) => ({ slide, index }))
        .filter(({ slide }) => selectedIds.has(slide.page.id)),
    [slides, selectedIds],
  );

  const deckIncomplete = Boolean(
    deckSummary &&
      deckSummary.total > 0 &&
      (deckSummary.pending > 0 || deckSummary.failed > 0 || deckSummary.ready < deckSummary.total),
  );

  const scrimStyle = useMemo<CSSProperties>(() => {
    const base: CSSProperties = { zIndex: layer };
    if (reportFontId > 0) {
      const family = reportFontFamily(reportFontId);
      return {
        ...base,
        '--rp-serif': `"${family}", "Playfair Display", Georgia, "Noto Serif CJK SC", "Noto Serif SC", "Source Han Serif SC", "Songti SC", SimSun, "Times New Roman", serif`,
        '--rp-sans': `"${family}", var(--font-sans, ui-sans-serif, system-ui, sans-serif)`,
      } as CSSProperties;
    }
    return base;
  }, [layer, reportFontId]);

  async function share(): Promise<void> {
    if (!canSubmit) return;
    const binding = accountBinding();
    if (!binding) {
      pushToast({ tone: 'error', title: '账号尚未就绪，请稍后重试' });
      return;
    }
    const shareScope = JSON.stringify(binding);
    if (sharesInFlight.has(shareScope)) {
      onClose();
      return;
    }
    sharesInFlight.add(shareScope);
    // 原子锁定提交瞬间的 slides 与索引，避免后台页在此后落位导致索引错位。
    const snapshotSlides = [...slides];
    const indexes = orderedSelected.map((item) => item.index);
    const text = content.trim();
    onClose();
    pushToast({
      tone: 'info',
      title: '已提交到任务列表',
      summary: `正在生成 ${indexes.length} 张分享图并发表到 QQ 空间`,
      action: {
        label: '查看任务',
        icon: 'task',
        run: () => useWorkspaceMenu.getState().openTasks(),
      },
    });
    try {
      const html = await getHtml(snapshotSlides);
      if (!html) return;
      await client.account.annualReport.shareQzone.mutate({
        ...binding,
        year,
        content: text,
        html,
        slideIndexes: indexes,
        ugcRight,
      });
    } catch (error) {
      if (JSON.stringify(accountBinding()) === shareScope)
        pushToast({
          tone: 'error',
          title: '无法提交分享',
          detail: error instanceof Error ? error.message : String(error),
        });
    } finally {
      sharesInFlight.delete(shareScope);
    }
  }

  return createPortal(
    <div
      ref={surface}
      tabIndex={-1}
      className="weq-qzshare-scrim"
      data-report-font={reportFontId > 0 ? 'yes' : undefined}
      style={scrimStyle}
      role="dialog"
      aria-modal="true"
      aria-label="分享到 QQ 空间"
      onClick={onClose}
    >
      <OverlayLayerContext.Provider value={scope}>
        <div
          className="weq-qzshare-card"
          {...selection.rootProps}
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(event) => {
            selection.rootProps.onKeyDown(event);
            event.stopPropagation();
          }}
        >
          <header className="weq-qzshare-head">
            <div className="weq-qzshare-title">
              <span className="weq-qzshare-title-main">分享到 QQ 空间</span>
              <span className="weq-qzshare-title-sub">一页一张图，最多 9 张</span>
            </div>
          </header>

          {deckIncomplete && deckSummary ? (
            <div className="weq-qzshare-notice" role="status">
              <AlertCircle size={14} aria-hidden />
              <span>
                报告尚未全部就绪（已就绪 {deckSummary.ready} / {deckSummary.total} 页
                {deckSummary.pending > 0 ? `，${deckSummary.pending} 页加载中` : ''}
                {deckSummary.failed > 0 ? `，${deckSummary.failed} 页失败` : ''}）
                {deckSummary.pending > 0
                  ? '，新完成的页面会实时出现在列表中。'
                  : '，当前仅列出已就绪页面。'}
              </span>
            </div>
          ) : null}

          <div className="weq-qzshare-body">
            {/* ── 页面选择 + 摘要 ─────────────────────────── */}
            <div className="weq-qzshare-pages">
              {slides.map((slide) => {
                const checked = selectedIds.has(slide.page.id);
                const thumb = thumbById.get(slide.page.id);
                return (
                  <button
                    key={slide.page.id}
                    type="button"
                    className={`weq-qzshare-page${checked ? ' is-checked' : ''}`}
                    aria-pressed={checked}
                    {...selection.itemProps(slide.page.id)}
                  >
                    <span className="weq-qzshare-page-check" aria-hidden>
                      {checked ? <Check size={12} strokeWidth={3} /> : null}
                    </span>
                    <span className="weq-qzshare-page-top">
                      <span className="weq-qzshare-page-ghost">{slide.page.category}</span>
                      {thumb ? (
                        <span
                          className="weq-qzshare-page-stat"
                          style={{ '--thumb-tone': thumb.tone } as CSSProperties}
                        >
                          {thumb.badge}
                        </span>
                      ) : null}
                    </span>
                    <span className="weq-qzshare-page-title">{slide.page.title}</span>
                    <span className="weq-qzshare-page-desc">{slide.page.description}</span>
                  </button>
                );
              })}
            </div>

            {/* ── 文案（可改） + 九宫格可视化缩略图 + 权限 ─────────── */}
            <div className="weq-qzshare-compose">
              <div className="weq-qzshare-preview">
                <AvatarPicture className="weq-qzshare-avatar" src={selfFace.avatarUrl} />
                <div className="weq-qzshare-preview-meta">
                  <span className="weq-qzshare-nick">{selfFace.nick || '我'}</span>
                  <span className="weq-qzshare-scope">
                    {UGC_RIGHT_OPTIONS.find((o) => o.value === ugcRight)?.label}
                  </span>
                </div>
              </div>
              <textarea
                className="weq-qzshare-text"
                value={content}
                maxLength={2000}
                rows={4}
                onChange={(e) => setContent(e.target.value)}
                aria-label="说说文案（可修改）"
              />
              {/* 九宫格真实可视化微缩预览：第 N 格 = 发出的第 N 张图，点击可取消勾选。 */}
              <div className="weq-qzshare-grid" aria-label="发送顺序九宫格预览">
                {Array.from({ length: QZONE_MAX_IMAGES }, (_, slot) => {
                  const picked = orderedSelected[slot];
                  const slide = picked?.slide ?? null;
                  const thumb = slide ? thumbById.get(slide.page.id) : null;
                  if (!slide || !thumb) {
                    return (
                      <span
                        // biome-ignore lint/suspicious/noArrayIndexKey: 固定九槽的位次即身份，不会重排。
                        key={slot}
                        className="weq-qzshare-grid-cell"
                        title="空位"
                      />
                    );
                  }
                  return (
                    <button
                      // biome-ignore lint/suspicious/noArrayIndexKey: 固定九槽的位次即身份，不会重排。
                      key={slot}
                      type="button"
                      className="weq-qzshare-grid-cell is-filled"
                      style={{ '--thumb-tone': thumb.tone } as CSSProperties}
                      title={`第 ${slot + 1} 张：${slide.page.title}（点击取消勾选）`}
                      aria-label={`第 ${slot + 1} 张：${slide.page.title}，点击取消勾选`}
                      onClick={() => toggleSlideId(slide.page.id)}
                    >
                      <span className="weq-qzshare-thumb-ghost" aria-hidden>
                        {thumb.ghost}
                      </span>
                      <span className="weq-qzshare-thumb-head">
                        <b className="weq-qzshare-grid-num">{slot + 1}</b>
                        <span className="weq-qzshare-grid-title">{slide.page.title}</span>
                      </span>
                      <span className="weq-qzshare-thumb-hero">{thumb.hero}</span>
                      <span className="weq-qzshare-thumb-sub">{thumb.sub}</span>
                      <ThumbMotif motif={thumb.motif} />
                    </button>
                  );
                })}
              </div>
              <div className="weq-qzshare-rightrow" role="radiogroup" aria-label="可见权限">
                {UGC_RIGHT_OPTIONS.map((option) => {
                  const Icon = option.icon;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      role="radio"
                      aria-checked={ugcRight === option.value}
                      className={`weq-qzshare-right${ugcRight === option.value ? ' is-active' : ''}`}
                      onClick={() => setUgcRight(option.value)}
                    >
                      <Icon size={14} aria-hidden />
                      {option.label}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          <footer className="weq-qzshare-foot">
            <span className={`weq-qzshare-count${overLimit ? ' is-over' : ''}`}>
              已选 {selectedIds.size} / {QZONE_MAX_IMAGES} 张{overLimit ? '（超出上限）' : ''}
            </span>
            <div className="weq-qzshare-actions">
              <button type="button" className="weq-qzshare-cancel" onClick={onClose}>
                取消
              </button>
              <button
                type="button"
                className="weq-qzshare-send"
                disabled={!canSubmit}
                onClick={() => void share()}
              >
                发表说说
              </button>
            </div>
          </footer>
        </div>
      </OverlayLayerContext.Provider>
    </div>,
    portalTarget,
  );
}
