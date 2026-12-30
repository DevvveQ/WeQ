import { accountGatewayPath } from '../lib/accountGateway';
import { observeVisibleViewport, visibleViewport } from '../lib/visibleViewport';
import { ToolbarLabel } from './CompactToolbar';
import { observeCompactToolbar } from './CompactToolbar.shared';
import { FormSelect } from './FormSelect';
import { useTabPanelMotion } from '../hooks/useTabPanelMotion';
import { NumericText } from './NumericText';
import * as timeFormat from '@weq/time';
/**
 * 维护与诊断工具「ntqq 抓包」面板。
 *
 * 非侵入式读网卡（nt_helper 的 capture 后端）：TCP 重组 → MSF 帧切分 → 用会话
 * d2key 做 TEA 解密。版式参考 reqable 的桌面端：
 *
 *   ┌ 工具条（单行，底边一道 hairline）────────────────────────────┐
 *   │ ● iface:port / 帧数 / 丢包 / d2key 状态 │ 账号 [▾] ▶ 开始 ⏹ 停止 🗑 │
 *   ├ 左：会话表 ──────────────────┬ 右：请求 / 响应详情 ────────────┤
 *   │ [全部│发包│收包] [过滤…]      │ 发包 | 收包   ← 方向（下划线 Tab）│
 *   │ 命令字 方向 seq 大小 #   │ 总览 / 解密数据 / 原始数据       │
 *   │ pttTrans.… ↕ 36 … 36 …  # │ 键值表 / 解析树 / hexdump        │
 *   │ 共 30 项（选择 1 项）         │                                  │
 *   └──────────────────────────────┴──────────────────────────────────┘
 *
 * 设计口径（与 reqable 一致，刻意避开「一堆圆角胶囊」）：
 *   - 分栏靠 **hairline 分隔线**，不是卡片阴影 + 圆角堆叠；面板撑满整格、自己滚。
 *   - 选中态是「左侧 2px 强调色竖条 + 淡底」，Tab 是**下划线**不是药丸。
 *   - 按钮一律方角细边框（3px），主操作才填色；标签是方角小字（2px）。
 *
 * 同一 seq 的请求与应答合成一组（一张表行）：点行即选中，右侧出该组的两个方向。
 * 解密失败时**说清原因**（缺 d2key / 明文帧 / 解析不了），不再一律甩锅给 d2key。
 *
 * Windows 上开启前检查 Npcap（`probeCaptureSupport`），缺失直接弹窗引导安装；
 * Linux/macOS 则要 root / CAP_NET_RAW，而 Electron 不能以 root 运行 —— 所以
 * 「开始抓包」时主进程会弹授权窗口，把抓包会话放进一个临时提权子进程里，前端只管
 * 照常 start / poll / stop（工具条会标出「提权」）。抓包会读原始流量，用完请「停止」。
 */

import {
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
} from 'react';
import { createPortal } from 'react-dom';
import { observeElementRect, useVirtualizer } from '@tanstack/react-virtual';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Check,
  ChevronDown,
  Download,
  FileJson,
  FileText,
  ListChecks,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  Square,
  Trash2,
} from 'lucide-react';
import { useOverlayLayer } from '../lib/overlayStack';
import { client } from '../trpc/client';
import { openExternalLink } from '../lib/openExternalLink';
import { Modal } from './Dialog';
import { useRenderDocument, resourceForRenderDocument } from '../lib/renderDocument';
import { useQQReadActivity } from '../hooks/useQQAutoRefresh';
import { IS_WEB } from '../lib/target.shared';
import { useTabActive } from './RetainedTabs.shared';
import { decodeAnyBytes } from './ReverseTool.shared';
import { RvTree } from './ReverseTool';
import { rvNodesToJson } from '@weq/codec/raw';
import { CaptureCopy, HexDump } from './HexDump';
import { useToastApi } from './Toast.shared';
import { savedFileNotificationSource } from '../lib/notificationNavigation.shared';
import '../styles/capture-window.css';
import { CAPTURE_SPLIT_STEP } from './CapturePanel.shared';

/** 后端传回的帧（hex 形态）。与主进程 `CaptureFrameWire` 保持一致。 */
interface CaptureFrameWire {
  cursor: number;
  ts: number;
  direction: 'c2s' | 's2c';
  proto: number;
  encryptType: number;
  seq: number;
  cmd: string | null;
  rawHex: string;
  plainHex: string;
  bodyHex: string;
}

interface CaptureSupportWire {
  available: boolean;
  backend: string;
  elevated: boolean;
  longTermAuthorized?: boolean;
  hint: string;
  platform: string;
}

interface CaptureSessionState {
  pid: number;
  sessionId: string;
  iface: string;
  port: string;
  linktype: number;
  /** 会话是否跑在临时提权子进程里（Linux/macOS 非 root 时必然为真）。 */
  elevated: boolean;
  /** 本次会话是否拿到了 d2key —— 没拿到就只能看原始密文。 */
  hasD2Key: boolean;
}

/** 同一 seq 的请求与应答合并成一组（一行）。 */
interface CaptureGroup {
  key: string;
  seq: number;
  c2s?: CaptureFrameWire;
  s2c?: CaptureFrameWire;
  /** 组内最早帧在列表中的序号，用于稳定排序。 */
  order: number;
}

/** 前端最多保留的帧数，避免长时间抓包把渲染层内存撑爆。 */
const MAX_FRAMES = 4000;
/** 列表栏默认宽度占比（可拖动分隔条调整）。 */
const DEFAULT_SPLIT = 0.46;
const SPLIT_MIN = 0.24;
const SPLIT_MAX = 0.78;
const STACKED_MEDIA_QUERY = '(max-width: 600px)';
/** 原包小于该字节数的一律当噪声丢掉（TCP ack / 心跳之流）。 */
const MIN_RAW_BYTES = 75;
/** 与 capture-panel.css 中表头 / 行高保持一致，用于拖拽选区换算行号。 */
const LIST_HEAD_HEIGHT = 24;
const LIST_ROW_HEIGHT = 25;

/** 列表右键菜单的定位点与作用目标。 */
interface CaptureContextMenuState {
  x: number;
  y: number;
  key: string;
  keys: string[];
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.replace(/[^0-9a-fA-F]/g, '');
  const out = new Uint8Array(clean.length >> 1);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function fmtBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

function fmtClock(ts: number): string {
  return timeFormat.formatClock(ts, 'millisecond');
}

/** 加密类型文案（native：0 = 不加密，1 = d2key，2 = 全零 key）。 */
function encryptLabel(type: number): string {
  if (type === 0) return '明文（未加密）';
  if (type === 1) return 'd2key';
  if (type === 2) return '全零 key';
  return `#${type}`;
}

/** 一帧的解密结果：成功（有明文）/ 未加密 / 没解开。 */
type FrameState = 'plain' | 'decrypted' | 'failed';

function frameState(f: CaptureFrameWire): FrameState {
  if (f.plainHex) return 'decrypted';
  return f.encryptType === 0 ? 'plain' : 'failed';
}

/** 该帧要展示给「解密数据」那栏的字节：优先正文，退回完整明文。 */
function framePayload(f: CaptureFrameWire): Uint8Array {
  return hexToBytes(f.bodyHex || f.plainHex);
}

/** 组内至少有一帧解出了明文（明文帧或成功解密的密文帧）。 */
function groupDecrypted(g: CaptureGroup): boolean {
  return Boolean(
    (g.c2s && frameState(g.c2s) !== 'failed') || (g.s2c && frameState(g.s2c) !== 'failed'),
  );
}

/** 一组（发包 + 收包）原始帧的字节数。 */
function groupRawBytes(g: CaptureGroup): number {
  const c2s = g.c2s ? hexToBytes(g.c2s.rawHex).length : 0;
  const s2c = g.s2c ? hexToBytes(g.s2c.rawHex).length : 0;
  return c2s + s2c;
}

function dirGlyph(g: CaptureGroup): ReactElement {
  const both = Boolean(g.c2s && g.s2c);
  if (both) return <ArrowUpDown size={12} />;
  if (g.c2s) return <ArrowUp size={12} />;
  return <ArrowDown size={12} />;
}

/** 键值表（「总览」栏）。 */
function KvGrid({ rows }: { rows: [string, ReactElement | string][] }): ReactElement {
  return (
    <div className="weq-cap-kv">
      {rows.map(([k, v]) => (
        <div className="weq-cap-kv-row" key={k}>
          <span className="weq-cap-kv-k">{k}</span>
          <span className="weq-cap-kv-v">{v}</span>
        </div>
      ))}
    </div>
  );
}

/** 右侧详情：一个方向的数据（总览 / 解密数据 / 原始数据）。 */
function FrameDetail({
  frame,
  dirLabel,
}: {
  frame: CaptureFrameWire;
  dirLabel: string;
}): ReactElement {
  const [tab, setTab] = useState<'overview' | 'decoded' | 'raw'>('decoded');
  const [mode, setMode] = useState<'tree' | 'json' | 'body' | 'plain'>('tree');
  const raw = useMemo(() => hexToBytes(frame.rawHex), [frame.rawHex]);
  const payload = useMemo(() => framePayload(frame), [frame]);
  const decoded = useMemo(() => (payload.length > 0 ? decodeAnyBytes(payload) : null), [payload]);
  const separatePlain = Boolean(
    frame.plainHex && frame.bodyHex && frame.bodyHex !== frame.plainHex,
  );
  const showPlain = mode === 'plain' && separatePlain;
  const showHex = showPlain || mode === 'body' || mode === 'plain' || !decoded;
  const dump = useMemo(
    () => (showPlain ? hexToBytes(frame.plainHex) : payload),
    [showPlain, frame.plainHex, payload],
  );
  const serialize = useCallback(
    () => JSON.stringify(rvNodesToJson(decoded?.nodes ?? []), null, 2),
    [decoded],
  );
  const json = useMemo(
    () => (tab === 'decoded' && mode === 'json' && decoded ? serialize() : null),
    [tab, mode, decoded, serialize],
  );
  const state = frameState(frame);
  const { panel: paneRef } = useTabPanelMotion(tab);

  const stateText =
    state === 'decrypted' ? '已解密' : state === 'plain' ? '明文帧（未加密）' : '未解密';

  return (
    <div className="weq-cap-frame">
      <div className="weq-cap-tabs" role="tablist" aria-label="数据视图">
        {(
          [
            { key: 'overview', label: '总览', meta: null },
            {
              key: 'decoded',
              label: '解密数据',
              meta: payload.length > 0 ? fmtBytes(payload.length) : null,
            },
            { key: 'raw', label: '原始数据', meta: fmtBytes(raw.length) },
          ] as const
        ).map((t) => (
          <button
            key={t.key}
            type="button"
            role="tab"
            aria-selected={tab === t.key}
            className={`weq-cap-tab${tab === t.key ? ' is-on' : ''}`}
            onClick={() => setTab(t.key)}
          >
            {t.label}
            {t.meta ? <em>{t.meta}</em> : null}
          </button>
        ))}
        <span className="weq-cap-tabs-meta">
          <span className={`weq-cap-state is-${state}`}>{stateText}</span>
        </span>
      </div>

      <div ref={paneRef} className="weq-cap-pane">
        {tab === 'overview' ? (
          <KvGrid
            rows={[
              [
                '方向',
                `${dirLabel}（${frame.direction === 'c2s' ? '客户端 → 服务端' : '服务端 → 客户端'}）`,
              ],
              ['命令字', frame.cmd ?? '（无命令字）'],
              ['序号', `seq ${frame.seq}`],
              ['加密', encryptLabel(frame.encryptType)],
              [
                '时间',
                `${timeFormat.formatDateTime(frame.ts, 'millisecond')}（游标 ${frame.cursor}）`,
              ],
              ['proto', String(frame.proto)],
              ['原始大小', fmtBytes(raw.length)],
              ['解密大小', payload.length > 0 ? fmtBytes(payload.length) : '—（未解开）'],
              ['解析结果', decoded ? decoded.kind : payload.length === 0 ? '—' : '无法识别'],
            ]}
          />
        ) : tab === 'raw' ? (
          <HexDump key={frame.cursor} bytes={raw} copyText={frame.rawHex} />
        ) : payload.length === 0 ? (
          <div className="weq-cap-note">
            {state === 'plain'
              ? '明文帧：没有 SSO 包体可解密（如心跳 / ack）。'
              : '这一帧没解开：TEA 密文要用该会话的 d2key 才能解。若是本次会话没拿到 d2key，请在 QQ 在线时重新「开始抓包」。'}
          </div>
        ) : (
          <div className="weq-cap-decoded">
            <div className="weq-cap-decoded-tag">
              <span className={`weq-cap-kind is-${decoded?.kind ?? 'unknown'}`}>
                {decoded ? decoded.kind : 'raw'}
              </span>
              <div className="weq-cap-seg" role="group" aria-label="解密数据格式">
                {decoded ? (
                  <>
                    <button
                      type="button"
                      className={`weq-cap-seg-btn${mode === 'tree' ? ' is-on' : ''}`}
                      aria-pressed={mode === 'tree'}
                      onClick={() => setMode('tree')}
                    >
                      解析树
                    </button>
                    <button
                      type="button"
                      className={`weq-cap-seg-btn${mode === 'json' ? ' is-on' : ''}`}
                      aria-pressed={mode === 'json'}
                      onClick={() => setMode('json')}
                    >
                      JSON
                    </button>
                  </>
                ) : null}
                <button
                  type="button"
                  className={`weq-cap-seg-btn${showHex && !showPlain ? ' is-on' : ''}`}
                  aria-pressed={showHex && !showPlain}
                  onClick={() => setMode('body')}
                >
                  {frame.bodyHex ? '正文 Hex' : '明文 Hex'}
                </button>
                {separatePlain ? (
                  <button
                    type="button"
                    className={`weq-cap-seg-btn${showPlain ? ' is-on' : ''}`}
                    aria-pressed={showPlain}
                    onClick={() => setMode('plain')}
                  >
                    完整明文 Hex
                  </button>
                ) : null}
              </div>
              {decoded && !showHex ? (
                <CaptureCopy
                  key={frame.cursor}
                  title="复制完整 JSON"
                  label="复制 JSON"
                  text={json ?? serialize}
                />
              ) : null}
            </div>
            <div className="weq-cap-tree" key={frame.cursor}>
              {showHex ? (
                <HexDump
                  key={String(showPlain)}
                  bytes={dump}
                  copyText={showPlain ? frame.plainHex : frame.bodyHex || frame.plainHex}
                />
              ) : json !== null ? (
                <pre className="weq-cap-json">{json}</pre>
              ) : (
                <RvTree nodes={decoded.nodes} />
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

/** 右侧：选中的一组（发包 / 收包 两个方向）。 */
function GroupDetail({
  group,
  exporting,
  onExport,
}: {
  group: CaptureGroup;
  exporting: boolean;
  onExport: (frame: CaptureFrameWire) => void;
}): ReactElement {
  const [dir, setDir] = useState<'c2s' | 's2c'>(group.c2s ? 'c2s' : 's2c');
  const both = Boolean(group.c2s && group.s2c);

  // 切换选中行时，若当前方向在那一组里不存在，就落到存在的那一侧。
  useEffect(() => {
    setDir((prev) =>
      prev === 'c2s' && !group.c2s ? 's2c' : prev === 's2c' && !group.s2c ? 'c2s' : prev,
    );
  }, [group]);

  const active = dir === 's2c' ? group.s2c : group.c2s;
  const dirLabel = dir === 'c2s' ? '发包' : '收包';

  return (
    <div className="weq-cap-detail-inner">
      <header className="weq-cap-dhead">
        <span className={`weq-cap-dir-tag is-${dir}`}>{dirLabel}</span>
        <span className="weq-cap-dcmd" title={active?.cmd ?? undefined}>
          {active?.cmd ?? '（无命令字）'}
        </span>
        <span className="weq-cap-hint">
          seq <span className="weq-number weq-number-inherit">{group.seq}</span>
          {active ? <NumericText>{`（${fmtClock(active.ts)}）`}</NumericText> : ''}
        </span>
        {active ? (
          <button
            type="button"
            className="weq-cap-btn is-tiny"
            title={`仅导出当前${dirLabel}为 JSON`}
            disabled={exporting}
            onClick={() => onExport(active)}
          >
            <Download size={12} />
            导出此帧
          </button>
        ) : null}
      </header>

      {both ? (
        <div className="weq-cap-tabs is-primary" role="tablist" aria-label="方向">
          {(
            [
              { key: 'c2s', label: '发包', frame: group.c2s },
              { key: 's2c', label: '收包', frame: group.s2c },
            ] as const
          ).map((d) => (
            <button
              key={d.key}
              type="button"
              role="tab"
              aria-selected={dir === d.key}
              className={`weq-cap-tab${dir === d.key ? ' is-on' : ''}`}
              onClick={() => setDir(d.key)}
            >
              {d.label}
              <em>
                {d.frame ? (
                  <span className="weq-number weq-number-inherit">
                    {fmtBytes(hexToBytes(d.frame.rawHex).length)}
                  </span>
                ) : (
                  '—'
                )}
              </em>
            </button>
          ))}
        </div>
      ) : null}

      {active ? (
        <FrameDetail frame={active} dirLabel={dirLabel} />
      ) : (
        <div className="weq-cap-note">这一组里没有该方向的帧。</div>
      )}
    </div>
  );
}

/** 导出按钮的下拉菜单：JSON（自包含文档）/ JSONL（每行一帧）。 */
function ExportMenu({
  anchor,
  busy,
  onPick,
  onClose,
}: {
  anchor: HTMLElement | null;
  busy: boolean;
  onPick: (format: 'json' | 'jsonl') => void;
  onClose: () => void;
}): ReactElement | null {
  const document = useRenderDocument();
  const view = document.defaultView ?? window;
  const active = useTabActive();
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const layer = useOverlayLayer(active, 'menu');

  useLayoutEffect(() => {
    if (!active) return;
    const margin = 6;
    const gap = 4;
    const place = () => {
      const el = menuRef.current;
      const viewport = visibleViewport(view);
      const maxWidth = Math.max(1, viewport.width - margin * 2);
      const rect = anchor?.getBoundingClientRect();
      const spaceBelow = rect
        ? Math.max(0, viewport.top + viewport.height - rect.bottom - gap - margin)
        : Math.max(0, viewport.height - margin * 2);
      const spaceAbove = rect ? Math.max(0, rect.top - viewport.top - gap - margin) : 0;
      const naturalHeight = el?.offsetHeight || 110;
      const flip = Boolean(rect && naturalHeight > spaceBelow && spaceAbove > spaceBelow);
      const maxHeight = Math.max(
        1,
        Math.min(
          viewport.height - margin * 2,
          rect ? (flip ? spaceAbove : spaceBelow) : viewport.height - margin * 2,
        ),
      );
      if (el) {
        el.style.maxWidth = `${maxWidth}px`;
        el.style.maxHeight = `${maxHeight}px`;
        el.style.overflowY = 'auto';
      }
      const width = Math.min(el?.offsetWidth || 190, maxWidth);
      const height = Math.min(el?.offsetHeight || 110, maxHeight);
      let top = rect ? (flip ? rect.top - height - gap : rect.bottom + gap) : viewport.top + margin;
      top = Math.max(
        viewport.top + margin,
        Math.min(top, viewport.top + viewport.height - height - margin),
      );
      const left = Math.max(
        viewport.left + margin,
        Math.min(
          rect ? rect.right - width : viewport.left + margin,
          viewport.left + viewport.width - width - margin,
        ),
      );
      setPos((prev) => (prev && prev.left === left && prev.top === top ? prev : { left, top }));
    };
    place();
    const el = menuRef.current;
    const observer =
      typeof ResizeObserver === 'undefined' || !el ? null : new ResizeObserver(place);
    if (el) observer?.observe(el);
    const onScroll = (event: Event) => {
      if (event.target !== el) place();
    };
    view.addEventListener('scroll', onScroll, true);
    const stopViewport = observeVisibleViewport(view, place);
    return () => {
      observer?.disconnect();
      view.removeEventListener('scroll', onScroll, true);
      stopViewport();
    };
  }, [anchor, view, active]);

  useEffect(() => {
    if (!active) return;
    const onDown = (e: PointerEvent): void => {
      const t = e.target as Node;
      if (menuRef.current?.contains(t) || anchor?.contains(t)) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [anchor, onClose, document, active]);

  return active
    ? createPortal(
        <div
          ref={menuRef}
          className="weq-cap-menu"
          role="menu"
          aria-label="导出格式"
          style={{
            left: pos?.left ?? 0,
            top: pos?.top ?? 0,
            zIndex: layer,
            visibility: pos ? 'visible' : 'hidden',
          }}
        >
          <button
            type="button"
            role="menuitem"
            disabled={busy}
            onClick={() => onPick('json')}
            title="一份自包含的文档（meta + frames），适合直接看或发给别人"
          >
            <FileJson size={14} />
            <span>
              JSON
              <em>自包含文档，含解析树</em>
            </span>
          </button>
          <button
            type="button"
            role="menuitem"
            disabled={busy}
            onClick={() => onPick('jsonl')}
            title="每行一帧，方便用 jq / grep 流式筛"
          >
            <FileText size={14} />
            <span>
              JSONL
              <em>每行一帧，便于流式处理</em>
            </span>
          </button>
        </div>,
        document.body,
      )
    : null;
}

/** 列表行右键菜单：多选 / 删除 / 导出（含同组收发包）。 */
function CaptureContextMenu({
  x,
  y,
  keys,
  multi,
  busy,
  onMulti,
  onDelete,
  onCancelMulti,
  onExport,
  onClose,
}: {
  x: number;
  y: number;
  keys: string[];
  multi: boolean;
  busy: boolean;
  onMulti: () => void;
  onDelete: () => void;
  onCancelMulti: () => void;
  onExport: (format: 'json' | 'jsonl') => void;
  onClose: () => void;
}): ReactElement | null {
  const document = useRenderDocument();
  const view = document.defaultView ?? window;
  const active = useTabActive();
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const [exportOpen, setExportOpen] = useState(false);
  const layer = useOverlayLayer(active, 'menu');

  useLayoutEffect(() => {
    if (!active) return;
    const margin = 6;
    const place = () => {
      const el = menuRef.current;
      const viewport = visibleViewport(view);
      const maxWidth = Math.max(1, viewport.width - margin * 2);
      const maxHeight = Math.max(1, viewport.height - margin * 2);
      if (el) {
        el.style.maxWidth = `${maxWidth}px`;
        el.style.maxHeight = `${maxHeight}px`;
        el.style.overflowY = 'auto';
      }
      const width = Math.min(el?.offsetWidth || 220, maxWidth);
      const height = Math.min(el?.offsetHeight || 150, maxHeight);
      let left = x;
      if (left + width > viewport.left + viewport.width - margin) left = x - width;
      left = Math.max(
        viewport.left + margin,
        Math.min(left, viewport.left + viewport.width - width - margin),
      );
      let top = y;
      if (top + height > viewport.top + viewport.height - margin)
        top = viewport.top + viewport.height - height - margin;
      top = Math.max(viewport.top + margin, top);
      setPos((prev) => (prev && prev.left === left && prev.top === top ? prev : { left, top }));
    };
    place();
    const el = menuRef.current;
    const observer =
      typeof ResizeObserver === 'undefined' || !el ? null : new ResizeObserver(place);
    if (el) observer?.observe(el);
    const stopViewport = observeVisibleViewport(view, place);
    return () => {
      observer?.disconnect();
      stopViewport();
    };
  }, [active, view, x, y, exportOpen, multi, keys.length]);

  useEffect(() => {
    if (!active) return;
    const onDown = (e: PointerEvent): void => {
      if (menuRef.current?.contains(e.target as Node)) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [active, document, onClose]);

  if (!active) return null;

  const exportSubmenu = exportOpen ? (
    <div className="weq-cap-menu-subitems" role="group" aria-label="导出格式">
      <button
        type="button"
        role="menuitem"
        disabled={busy}
        onClick={() => onExport('json')}
        title="一份自包含的文档（meta + frames），适合直接看或发给别人"
      >
        <FileJson size={13} />
        <span>
          JSON
          <em>自包含文档，含解析树</em>
        </span>
      </button>
      <button
        type="button"
        role="menuitem"
        disabled={busy}
        onClick={() => onExport('jsonl')}
        title="每行一帧，方便用 jq / grep 流式筛"
      >
        <FileText size={13} />
        <span>
          JSONL
          <em>每行一帧，便于流式处理</em>
        </span>
      </button>
    </div>
  ) : null;

  return createPortal(
    <div
      ref={menuRef}
      className="weq-cap-menu weq-cap-ctx"
      role="menu"
      aria-label="抓包操作"
      style={{
        left: pos?.left ?? x,
        top: pos?.top ?? y,
        zIndex: layer,
        visibility: pos ? 'visible' : 'hidden',
      }}
    >
      {multi ? (
        <>
          <button
            type="button"
            role="menuitem"
            className="is-danger"
            disabled={busy || keys.length === 0}
            onClick={onDelete}
          >
            <Trash2 size={14} />
            <span>删除选中（{keys.length} 项）</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className={exportOpen ? 'is-open' : undefined}
            disabled={busy || keys.length === 0}
            onClick={() => setExportOpen((prev) => !prev)}
          >
            <Download size={14} />
            <span>导出选中（收发一起）</span>
            <ChevronDown size={12} className="weq-cap-menu-chev" />
          </button>
          {exportSubmenu}
          <button
            type="button"
            role="menuitem"
            className="weq-cap-menu-muted"
            onClick={onCancelMulti}
          >
            <ListChecks size={14} />
            <span>取消多选</span>
          </button>
        </>
      ) : (
        <>
          <button type="button" role="menuitem" disabled={busy} onClick={onMulti}>
            <ListChecks size={14} />
            <span>
              多选
              <em>点击其它行勾选，或拖拽选择区域</em>
            </span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="is-danger"
            disabled={busy || keys.length === 0}
            onClick={onDelete}
          >
            <Trash2 size={14} />
            <span>删除</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className={exportOpen ? 'is-open' : undefined}
            disabled={busy || keys.length === 0}
            onClick={() => setExportOpen((prev) => !prev)}
          >
            <Download size={14} />
            <span>导出（收发一起）</span>
            <ChevronDown size={12} className="weq-cap-menu-chev" />
          </button>
          {exportSubmenu}
        </>
      )}
    </div>,
    document.body,
  );
}

export function CapturePanel({
  accounts,
  initialUin,
}: {
  accounts: { uin: string; name: string; avatarUrl: string; pid: number | null }[];
  initialUin?: string;
}): ReactElement {
  const notificationToast = useToastApi();
  const document = useRenderDocument();
  const view = useMemo(() => document.defaultView ?? window, [document]);
  const { enabled: active, revision: activityRevision } = useQQReadActivity(true, {
    onlineOnly: IS_WEB,
  });
  const activeRef = useRef(active);
  activeRef.current = active;
  const alive = useRef(false);
  const ownedSession = useRef<CaptureSessionState | null>(null);
  const busyRef = useRef(false);
  const onlineAccounts = accounts.filter((a) => a.pid !== null);

  const [support, setSupport] = useState<CaptureSupportWire | null>(null);
  const [selectedUin, setSelectedUin] = useState<string>('');
  const [session, setSession] = useState<CaptureSessionState | null>(null);
  const [running, setRunning] = useState(false);
  const [busy, setBusy] = useState(false);
  const [frames, setFrames] = useState<CaptureFrameWire[]>([]);
  const [dropped, setDropped] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [diagnosing, setDiagnosing] = useState(false);
  const [installGuide, setInstallGuide] = useState(false);
  /** 过滤：方向 + 仅已解密 + 关键字（命令字 / seq）。 */
  const [dirFilter, setDirFilter] = useState<'all' | 'c2s' | 's2c'>('all');
  const [decryptedOnly, setDecryptedOnly] = useState(false);
  const [query, setQuery] = useState('');
  /** 选中的组；null = 跟随最新一组。 */
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  /** 多选模式与勾选的组 key。 */
  const [multiMode, setMultiMode] = useState(false);
  const [checkedKeys, setCheckedKeys] = useState<Set<string>>(() => new Set());
  const [contextMenu, setContextMenu] = useState<CaptureContextMenuState | null>(null);
  /** 鼠标拖拽选区范围（visible 下标，闭区间）。 */
  const [dragRange, setDragRange] = useState<{ start: number; end: number } | null>(null);
  const [split, setSplit] = useState(DEFAULT_SPLIT);
  const [stacked, setStacked] = useState(() => view.matchMedia(STACKED_MEDIA_QUERY).matches);
  const [dragging, setDragging] = useState(false);
  /** 导出：按钮处于导出中 / 下拉菜单挂在哪个按钮上（null = 收起）。 */
  const [exporting, setExporting] = useState(false);
  const [exportAnchor, setExportAnchor] = useState<HTMLElement | null>(null);
  const exportBtnRef = useRef<HTMLButtonElement | null>(null);

  const cursorRef = useRef<number | undefined>(undefined);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const splitRef = useRef<HTMLDivElement | null>(null);
  const followRef = useRef(true);
  const dragRef = useRef(false);
  const visibleRef = useRef<CaptureGroup[]>([]);
  const dragSelectRef = useRef<{
    pointerId: number;
    anchorIndex: number;
    startX: number;
    startY: number;
    additive: boolean;
    active: boolean;
  } | null>(null);
  const dragRangeRef = useRef<{ start: number; end: number } | null>(null);
  const suppressClickRef = useRef(false);

  useEffect(() => {
    alive.current = true;
    const release = () => {
      alive.current = false;
      const owned = ownedSession.current;
      ownedSession.current = null;
      if (owned)
        void client.wonderfulTools.captureStop
          .mutate({ pid: owned.pid, sessionId: owned.sessionId })
          .catch(() => undefined);
    };
    view.addEventListener('pagehide', release);
    view.addEventListener('unload', release);
    return () => {
      view.removeEventListener('pagehide', release);
      view.removeEventListener('unload', release);
      release();
    };
  }, [view]);

  useEffect(() => {
    const query = view.matchMedia(STACKED_MEDIA_QUERY);
    const update = () => {
      if (!alive.current || view.closed) return;
      dragRef.current = false;
      setDragging(false);
      setStacked(query.matches);
    };
    query.addEventListener('change', update);
    update();
    return () => query.removeEventListener('change', update);
  }, [view]);

  useEffect(() => {
    if (!active) {
      setExportAnchor(null);
      setContextMenu(null);
      setDragRange(null);
      dragSelectRef.current = null;
      dragRangeRef.current = null;
      setInstallGuide(false);
    }
  }, [active]);

  // 默认选中第一个在线账号。
  useEffect(() => {
    if (!selectedUin && onlineAccounts.length > 0)
      setSelectedUin(
        onlineAccounts.find((account) => account.uin === initialUin)?.uin ?? onlineAccounts[0]!.uin,
      );
  }, [onlineAccounts, selectedUin, initialUin]);

  const refreshSupport = useCallback(async (): Promise<void> => {
    if (!alive.current || !activeRef.current || view.closed) return;
    try {
      const next = await client.wonderfulTools.captureSupport.query();
      if (alive.current && activeRef.current && !view.closed) setSupport(next);
    } catch (e) {
      if (alive.current && activeRef.current && !view.closed) setError(errMsg(e));
    }
  }, [view]);

  useEffect(() => {
    if (active) void refreshSupport();
  }, [active, activityRevision, refreshSupport]);

  // 轮询新帧（长轮询：每次最多等 waitMs）。暂停即退出循环，native 会话仍 armed。
  useEffect(() => {
    if (!active || !running || !session) return undefined;
    let cancelled = false;
    const tick = async (): Promise<void> => {
      while (!cancelled) {
        try {
          const res = await client.wonderfulTools.capturePoll.query({
            pid: session.pid,
            sessionId: session.sessionId,
            cursor: cursorRef.current,
            waitMs: 1000,
          });
          if (cancelled) return;
          cursorRef.current = res.nextCursor;
          setDropped(res.dropped);
          if (res.frames.length > 0) {
            setFrames((prev) => {
              const merged = [...prev, ...res.frames];
              const excess = merged.length - MAX_FRAMES;
              return excess > 0 ? merged.slice(excess) : merged;
            });
          }
        } catch (e) {
          if (!cancelled) {
            setError(errMsg(e));
            setRunning(false);
          }
          return;
        }
      }
    };
    void tick();
    return () => {
      cancelled = true;
    };
  }, [active, running, session]);

  /** 开始抓包（无会话时）或继续（已有会话时）。 */
  const startOrResume = useCallback(async (): Promise<void> => {
    if (!alive.current || !activeRef.current || view.closed || busyRef.current) return;
    setError(null);
    if (session) {
      setRunning(true);
      return;
    }
    if (!selectedUin) {
      setError('请先选择一个在线的 QQ 账号');
      return;
    }
    setBusy(true);
    busyRef.current = true;
    try {
      // 后端不可用时按平台给引导：只有 Windows 才可能「缺后端 = 缺 Npcap」，
      // 其它情况（Linux 装了旧产物没带抓包接口等）照 hint 说，别一律甩 Npcap 安装页。
      const sup = support ?? (await client.wonderfulTools.captureSupport.query());
      if (!alive.current || !activeRef.current || view.closed) return;
      setSupport(sup);
      if (!sup.available) {
        if (sup.platform === 'win32') {
          if (activeRef.current) setInstallGuide(true);
        } else {
          setError(sup.hint || '当前平台的抓包后端不可用。');
        }
        return;
      }
      const s = await client.wonderfulTools.captureStart.mutate({ uin: selectedUin });
      if (!alive.current || view.closed) {
        await client.wonderfulTools.captureStop
          .mutate({ pid: s.pid, sessionId: s.sessionId })
          .catch(() => undefined);
        return;
      }
      cursorRef.current = undefined;
      setFrames([]);
      setDropped(0);
      setSelectedKey(null);
      setCheckedKeys(new Set());
      setMultiMode(false);
      setContextMenu(null);
      const nextSession = {
        pid: s.pid,
        sessionId: s.sessionId,
        iface: s.iface,
        port: s.port,
        linktype: s.linktype,
        elevated: s.elevated,
        hasD2Key: s.hasD2Key,
      };
      ownedSession.current = nextSession;
      setSession(nextSession);
      setRunning(true);
    } catch (e) {
      if (alive.current && !view.closed) setError(errMsg(e));
    } finally {
      busyRef.current = false;
      if (alive.current && !view.closed) setBusy(false);
    }
  }, [session, selectedUin, support, view]);

  const pause = useCallback((): void => {
    setRunning(false);
  }, []);

  /** 停止并释放 native 会话，清空列表。 */
  const stopAndClear = useCallback(async (): Promise<void> => {
    if (!alive.current || view.closed) return;
    setRunning(false);
    const owned = ownedSession.current;
    ownedSession.current = null;
    setSession(null);
    cursorRef.current = undefined;
    setFrames([]);
    setDropped(0);
    setSelectedKey(null);
    setCheckedKeys(new Set());
    setMultiMode(false);
    setContextMenu(null);
    setDragRange(null);
    if (owned) {
      try {
        await client.wonderfulTools.captureStop.mutate({
          pid: owned.pid,
          sessionId: owned.sessionId,
        });
      } catch {
        // 幂等停止：会话已释放也无所谓。
      }
    }
  }, [view]);

  /** 清空列表但不停会话。 */
  const clearList = useCallback((): void => {
    setFrames([]);
    setDropped(0);
    setSelectedKey(null);
    setCheckedKeys(new Set());
    setMultiMode(false);
    setContextMenu(null);
    setDragRange(null);
  }, []);

  /** 重新读一次后端能力（提权状态 / Npcap）——排查「抓不到 / 解不开」时用。 */
  const rediagnose = useCallback(async (): Promise<void> => {
    if (!alive.current || !activeRef.current || view.closed) return;
    const target = ownedSession.current;
    const current = () =>
      alive.current && activeRef.current && !view.closed && ownedSession.current === target;
    setDiagnosing(true);
    setError(null);
    try {
      const sup = await client.wonderfulTools.captureSupport.query();
      if (!current()) return;
      setSupport(sup);
      // 会话在跑：顺手让 native 再回一次统计（帧数 / 丢包），确认读循环还活着。
      if (target) {
        const batch = await client.wonderfulTools.capturePoll.query({
          pid: target.pid,
          sessionId: target.sessionId,
          cursor: cursorRef.current,
          waitMs: 0,
        });
        if (!current()) return;
        cursorRef.current = batch.nextCursor;
        setDropped(batch.dropped);
      }
    } catch (e) {
      if (current()) setError(errMsg(e));
    } finally {
      if (alive.current && !view.closed) setDiagnosing(false);
    }
  }, [view]);

  const groups = useMemo<CaptureGroup[]>(() => {
    // 同一个 seq 的 c2s / s2c 合成一组；seq 被复用时（两侧都占满）另起一组，
    // 免得早先的包被后来的覆盖掉。
    const bySeq = new Map<number, CaptureGroup[]>();
    frames.forEach((f, i) => {
      const list = bySeq.get(f.seq);
      let g = list?.find((it) => (f.direction === 'c2s' ? !it.c2s : !it.s2c));
      if (!g) {
        // key 用组内首帧 cursor（单调递增且删除其它帧也不会漂移），多选/删除靠它定位。
        g = { key: `${f.seq}:${f.cursor}`, seq: f.seq, order: i };
        if (list) list.push(g);
        else bySeq.set(f.seq, [g]);
      }
      if (f.direction === 'c2s') g.c2s = f;
      else g.s2c = f;
    });
    // 丢掉小于阈值的原包：多半是 TCP ack / 心跳这类噪声，留着只会刷屏。
    return [...bySeq.values()]
      .flat()
      .filter((g) => groupRawBytes(g) >= MIN_RAW_BYTES)
      .sort((a, b) => a.order - b.order);
  }, [frames]);

  const deferredQuery = useDeferredValue(query);
  const visible = useMemo(() => {
    const q = deferredQuery.trim().toLowerCase();
    return groups.filter((g) => {
      if (dirFilter === 'c2s' && !g.c2s) return false;
      if (dirFilter === 's2c' && !g.s2c) return false;
      if (decryptedOnly && !groupDecrypted(g)) return false;
      if (!q) return true;
      const cmd = `${g.c2s?.cmd ?? ''} ${g.s2c?.cmd ?? ''}`.toLowerCase();
      return cmd.includes(q) || String(g.seq).includes(q);
    });
  }, [groups, dirFilter, decryptedOnly, deferredQuery]);
  visibleRef.current = visible;

  // 过滤条件变化 / 帧删除后，把已不可见的勾选项剔掉，避免误删误导出隐藏行。
  useEffect(() => {
    if (checkedKeys.size === 0) return;
    const available = new Set(visible.map((g) => g.key));
    let changed = false;
    const next = new Set<string>();
    for (const key of checkedKeys) {
      if (available.has(key)) next.add(key);
      else changed = true;
    }
    if (!changed) return;
    setCheckedKeys(next);
    if (next.size === 0) setMultiMode(false);
  }, [visible, checkedKeys]);

  // 多选模式下一个都没勾选时自动退出，避免停留在空多选态。
  useEffect(() => {
    if (multiMode && checkedKeys.size === 0) setMultiMode(false);
  }, [multiMode, checkedKeys]);

  // 列表内左键拖拽选区：按固定行高把指针纵坐标换成 visible 下标区间。
  useEffect(() => {
    if (!active) return undefined;
    const indexAt = (clientY: number): number => {
      const el = scrollRef.current;
      const list = visibleRef.current;
      if (!el || list.length === 0) return 0;
      const rect = el.getBoundingClientRect();
      const contentY = clientY - rect.top + el.scrollTop - LIST_HEAD_HEIGHT;
      const raw = Math.floor(contentY / LIST_ROW_HEIGHT);
      return Math.min(list.length - 1, Math.max(0, raw));
    };
    const onMove = (e: PointerEvent): void => {
      const drag = dragSelectRef.current;
      if (!drag || e.pointerId !== drag.pointerId) return;
      if (!drag.active) {
        if (Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) < 4) return;
        drag.active = true;
      }
      e.preventDefault();
      const el = scrollRef.current;
      if (el) {
        const rect = el.getBoundingClientRect();
        const edge = 24;
        if (e.clientY < rect.top + edge) el.scrollTop = Math.max(0, el.scrollTop - 12);
        else if (e.clientY > rect.bottom - edge) el.scrollTop += 12;
      }
      const current = indexAt(e.clientY);
      const range = {
        start: Math.min(drag.anchorIndex, current),
        end: Math.max(drag.anchorIndex, current),
      };
      dragRangeRef.current = range;
      setDragRange(range);
    };
    const finish = (e: PointerEvent, canceled: boolean): void => {
      const drag = dragSelectRef.current;
      if (!drag || e.pointerId !== drag.pointerId) return;
      dragSelectRef.current = null;
      const range = dragRangeRef.current;
      dragRangeRef.current = null;
      setDragRange(null);
      if (!drag.active || canceled) return;
      suppressClickRef.current = true;
      if (!range) return;
      const rows = visibleRef.current.slice(range.start, range.end + 1);
      if (rows.length === 0) return;
      const keys = rows.map((g) => g.key);
      if (drag.additive) {
        setCheckedKeys((prev) => {
          const next = new Set(prev);
          for (const key of keys) next.add(key);
          return next;
        });
        setMultiMode(true);
        setSelectedKey(keys[keys.length - 1] ?? null);
      } else if (rows.length === 1) {
        setCheckedKeys(new Set());
        setMultiMode(false);
        setSelectedKey(keys[0] ?? null);
      } else {
        setCheckedKeys(new Set(keys));
        setMultiMode(true);
        setSelectedKey(keys[keys.length - 1] ?? null);
      }
    };
    const onUp = (e: PointerEvent): void => finish(e, false);
    const onCancel = (e: PointerEvent): void => finish(e, true);
    view.addEventListener('pointermove', onMove);
    view.addEventListener('pointerup', onUp);
    view.addEventListener('pointercancel', onCancel);
    return () => {
      view.removeEventListener('pointermove', onMove);
      view.removeEventListener('pointerup', onUp);
      view.removeEventListener('pointercancel', onCancel);
    };
  }, [active, view]);
  const rowVirtualizer = useVirtualizer({
    count: visible.length,
    getScrollElement: () => scrollRef.current,
    getItemKey: (index) => visible[index]!.key,
    estimateSize: () => 25,
    overscan: 16,
    initialRect: { width: 0, height: 600 },
    observeElementRect: (instance, update) =>
      observeElementRect(instance, (rect) => {
        if (rect.height > 0) update(rect);
      }),
  });

  const newestKey = groups.length > 0 ? groups[groups.length - 1]!.key : null;
  const activeKey = selectedKey ?? newestKey;
  const activeGroup = useMemo(
    () => visible.find((g) => g.key === activeKey) ?? null,
    [visible, activeKey],
  );

  /**
   * 导出抓包帧：
   *   - 不传 target：导出当前列表里**符合过滤条件**的全部组（收发一起）；
   *   - target.frames：只导出单帧（右侧详情「导出此帧」）；
   *   - target.groups：导出指定组（右键导出 / 导出选中），每组都带收发两个方向。
   *
   * 走 `captureExport`：桌面端弹系统保存框；Web 端写进导出目录并回带下载地址。
   */
  const runExport = useCallback(
    async (
      format: 'json' | 'jsonl',
      target?: { frames?: CaptureFrameWire[]; groups?: CaptureGroup[]; suffix?: string },
    ): Promise<void> => {
      if (!alive.current || !activeRef.current || view.closed) return;
      setExportAnchor(null);
      if (exporting) return;
      const exportFrames: CaptureFrameWire[] = [];
      if (target?.frames) {
        exportFrames.push(...target.frames);
      } else {
        const sourceGroups = target?.groups ?? visible;
        for (const g of sourceGroups) {
          if (g.c2s) exportFrames.push(g.c2s);
          if (g.s2c) exportFrames.push(g.s2c);
        }
      }
      exportFrames.sort((a, b) => a.cursor - b.cursor);
      if (exportFrames.length === 0) {
        setError('没有可导出的帧');
        return;
      }

      setExporting(true);
      setError(null);
      const toast = notificationToast;
      const toastId = toast.push({
        tone: 'info',
        title: '正在导出抓包结果…',
        ttl: 4000,
      });
      try {
        const account = accounts.find((a) => a.uin === selectedUin);
        const nameParts = [
          'capture',
          target?.suffix ?? null,
          account?.name || selectedUin || 'unknown',
          session ? `${session.iface}` : null,
        ].filter(Boolean);
        const result = await client.wonderfulTools.captureExport.mutate({
          name: nameParts.join('_'),
          uin: selectedUin || undefined,
          iface: session?.iface,
          port: session?.port,
          format,
          frames: exportFrames,
        });
        const canPresent = alive.current && activeRef.current && !view.closed;
        if (result.saved) {
          const sizeLabel = result.bytes ? fmtBytes(result.bytes) : '';
          if (result.downloadId && canPresent) {
            // Web 端：把文件从服务端拉下来（浏览器直接下载）。
            const a = document.createElement('a');
            a.href = resourceForRenderDocument(
              accountGatewayPath(`/_download/${result.downloadId}`),
              document,
            );
            a.download = result.path ? result.path.split(/[\\/]/).pop() || '' : '';
            document.body.appendChild(a);
            a.click();
            a.remove();
          }
          toast.update(toastId, {
            tone: 'success',
            title: `已导出 ${result.frames ?? exportFrames.length} 帧${
              sizeLabel ? `（${sizeLabel}）` : ''
            }`,
            detail: canPresent ? (result.downloadId ? '已开始下载' : result.path) : undefined,
            source:
              !canPresent || result.downloadId ? null : savedFileNotificationSource(result.path),
            ttl: 8000,
          });
        } else if (result.canceled) {
          toast.update(toastId, { tone: 'info', title: '已取消导出', ttl: 3000 });
        } else {
          toast.update(toastId, {
            tone: 'error',
            title: '导出失败',
            detail: canPresent ? (result.error ?? '未知错误') : undefined,
            ttl: 8000,
          });
        }
      } catch (e) {
        toast.update(toastId, {
          tone: 'error',
          title: '导出失败',
          detail: alive.current && activeRef.current && !view.closed ? errMsg(e) : undefined,
          ttl: 8000,
        });
      } finally {
        if (alive.current && !view.closed) setExporting(false);
      }
    },
    [accounts, exporting, selectedUin, session, visible, document, view, notificationToast],
  );

  /** 删除若干组：把组内收发两帧从本地列表移除（不影响抓包会话 / 游标）。 */
  const deleteGroupsByKeys = useCallback(
    (keys: string[]): void => {
      const keySet = new Set(keys);
      const cursors = new Set<number>();
      for (const g of groups) {
        if (!keySet.has(g.key)) continue;
        if (g.c2s) cursors.add(g.c2s.cursor);
        if (g.s2c) cursors.add(g.s2c.cursor);
      }
      if (cursors.size === 0) return;
      setFrames((prev) => prev.filter((f) => !cursors.has(f.cursor)));
      setSelectedKey((prev) => (prev && keySet.has(prev) ? null : prev));
      setCheckedKeys(new Set());
      setMultiMode(false);
      setDragRange(null);
    },
    [groups],
  );

  /** 导出若干组（每组的发包 + 收包一起）。 */
  const exportGroupsByKeys = useCallback(
    async (format: 'json' | 'jsonl', keys: string[]): Promise<void> => {
      const keySet = new Set(keys);
      const targetGroups = groups.filter((g) => keySet.has(g.key));
      if (targetGroups.length === 0) {
        setError('没有可导出的帧');
        return;
      }
      const suffix =
        targetGroups.length === 1
          ? `${targetGroups[0]!.seq}_${targetGroups[0]!.c2s?.cursor ?? targetGroups[0]!.s2c?.cursor ?? 'g'}`
          : `selected_${targetGroups.length}`;
      await runExport(format, { groups: targetGroups, suffix });
    },
    [groups, runExport],
  );

  const startMultiSelect = useCallback((key: string): void => {
    setContextMenu(null);
    setMultiMode(true);
    setSelectedKey(key);
    setCheckedKeys(new Set([key]));
  }, []);

  const cancelMultiSelect = useCallback((): void => {
    setMultiMode(false);
    setCheckedKeys((prev) => (prev.size > 0 ? new Set() : prev));
  }, []);

  const selectRow = useCallback(
    (key: string, modifier: boolean): void => {
      setContextMenu(null);
      if (multiMode || modifier) {
        setSelectedKey(key);
        setCheckedKeys((prev) => {
          const next = new Set(multiMode ? prev : []);
          if (next.has(key)) next.delete(key);
          else next.add(key);
          return next;
        });
        setMultiMode(true);
        return;
      }
      setSelectedKey(key);
      setCheckedKeys((prev) => (prev.size > 0 ? new Set() : prev));
      setMultiMode(false);
    },
    [multiMode],
  );

  const frameStats = useMemo(() => {
    let ok = 0;
    let bad = 0;
    for (const g of groups) {
      for (const f of [g.c2s, g.s2c]) {
        if (!f) continue;
        if (frameState(f) === 'failed') bad += 1;
        else ok += 1;
      }
    }
    return { ok, bad };
  }, [groups]);

  // 新帧到达且处于跟随状态时自动滚到底部。
  useEffect(() => {
    if (!active || !followRef.current) return;
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [visible.length, active]);

  // 拖动分隔条：按下后跟着指针走，夹在 24%–78% 之间。
  useEffect(() => {
    if (!active) {
      dragRef.current = false;
      setDragging(false);
      return;
    }
    const onMove = (e: PointerEvent): void => {
      if (!dragRef.current) return;
      const el = splitRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const size = stacked ? rect.height : rect.width;
      if (size <= 0) return;
      const ratio = stacked ? (e.clientY - rect.top) / size : (e.clientX - rect.left) / size;
      setSplit(Math.min(SPLIT_MAX, Math.max(SPLIT_MIN, ratio)));
    };
    const onUp = (): void => {
      if (!dragRef.current) return;
      dragRef.current = false;
      setDragging(false);
    };
    view.addEventListener('pointermove', onMove);
    view.addEventListener('pointerup', onUp);
    view.addEventListener('pointercancel', onUp);
    return () => {
      view.removeEventListener('pointermove', onMove);
      view.removeEventListener('pointerup', onUp);
      view.removeEventListener('pointercancel', onUp);
    };
  }, [active, view, stacked]);

  const onScroll = (): void => {
    const el = scrollRef.current;
    if (!el) return;
    followRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
  };

  const supportWarn = support && !support.available;
  const needsElevation = support?.available && !support.elevated && !support.longTermAuthorized;
  const noKey = Boolean(session) && !session?.hasD2Key;
  const primaryLabel = busy ? '正在开启…' : running ? '暂停' : session ? '继续' : '开始抓包';

  return (
    <div className="weq-cap">
      {/* 工具条 */}
      <div ref={observeCompactToolbar} className="weq-cap-bar">
        <span className={`weq-cap-led${running ? ' is-live' : ''}`} aria-hidden />
        <span
          className="weq-cap-env"
          title={session ? `${session.iface}（端口 ${session.port}）` : '未开始'}
        >
          {session ? <NumericText>{`${session.iface}:${session.port}`}</NumericText> : '未连接'}
        </span>

        <span className="weq-cap-metrics">
          <span>
            帧{' '}
            <b>
              <span className="weq-number weq-number-inherit">{groups.length}</span>
            </b>
          </span>
          <span>
            已解密{' '}
            <b>
              <span className="weq-number weq-number-inherit">{frameStats.ok}</span>
            </b>
          </span>
          {frameStats.bad > 0 ? (
            <span className="is-warn">
              未解密{' '}
              <b>
                <span className="weq-number weq-number-inherit">{frameStats.bad}</span>
              </b>
            </span>
          ) : null}
          {dropped > 0 ? (
            <span className="is-warn">
              丢{' '}
              <b>
                <span className="weq-number weq-number-inherit">{dropped}</span>
              </b>
            </span>
          ) : null}
        </span>

        {session?.elevated ? <span className="weq-cap-tag">提权</span> : null}
        {session ? (
          session.hasD2Key ? (
            <span className="weq-cap-tag is-ok" title="本次会话已拿到 d2key，TEA 密文能解">
              d2key
            </span>
          ) : (
            <span className="weq-cap-tag is-bad" title="本次会话没拿到 d2key，只能看原始密文">
              无 d2key
            </span>
          )
        ) : null}

        <span className="weq-cap-spacer" />

        <label className="weq-cap-acct">
          <span>账号</span>
          <FormSelect
            value={selectedUin}
            disabled={busy || Boolean(session) || onlineAccounts.length === 0}
            onChange={(e) => setSelectedUin(e.target.value)}
          >
            {onlineAccounts.length === 0 ? (
              <option value="">（无在线 QQ）</option>
            ) : (
              onlineAccounts.map((a) => (
                <option key={a.uin} value={a.uin}>
                  {a.name || a.uin}（{a.uin}）
                </option>
              ))
            )}
          </FormSelect>
        </label>

        <button
          type="button"
          className={`weq-cap-btn is-primary${running ? ' is-pause' : ''}`}
          onClick={() => (running ? pause() : void startOrResume())}
          disabled={busy || (running ? false : onlineAccounts.length === 0)}
          title={running ? '暂停采集（保留已抓到的包）' : session ? '继续采集' : '开始抓包'}
        >
          {busy ? (
            <Loader2 size={13} className="weq-spin" />
          ) : running ? (
            <Pause size={13} />
          ) : (
            <Play size={13} />
          )}
          <ToolbarLabel>{primaryLabel}</ToolbarLabel>
        </button>

        <button
          type="button"
          className="weq-cap-btn"
          onClick={() => void stopAndClear()}
          disabled={!session}
          title="停止抓包并清空列表（释放网卡）"
        >
          <Square size={12} />
          <ToolbarLabel>停止</ToolbarLabel>
        </button>

        <button
          ref={exportBtnRef}
          type="button"
          className={`weq-cap-btn${exportAnchor ? ' is-open' : ''}`}
          onClick={() => setExportAnchor((prev) => (prev ? null : exportBtnRef.current))}
          disabled={exporting || visible.length === 0}
          title="导出当前列表（按过滤条件）为 JSON / JSONL 文件"
        >
          {exporting ? <Loader2 size={13} className="weq-spin" /> : <Download size={13} />}
          <ToolbarLabel>导出</ToolbarLabel>
        </button>

        <button
          type="button"
          className="weq-cap-iconbtn"
          onClick={() => void rediagnose()}
          disabled={diagnosing}
          title="重新检查抓包后端 / 提权状态，并探一次会话是否还活着"
        >
          <RefreshCw size={13} className={diagnosing ? 'weq-spin' : ''} />
        </button>

        <button
          data-danger="outline"
          type="button"
          className="weq-cap-iconbtn"
          onClick={clearList}
          disabled={frames.length === 0}
          title="清空当前列表（不影响抓包）"
        >
          <Trash2 size={13} />
        </button>
      </div>

      {/* 依赖 / 权限 / d2key 提示 */}
      {supportWarn ? (
        <div className="weq-cap-banner is-warn" role="alert" title={support?.hint}>
          <AlertTriangle size={13} aria-hidden />
          <span>
            {support?.hint || '当前平台的抓包后端不可用（Windows 需安装 Npcap）。'}
            {support?.platform === 'win32' ? (
              <button
                type="button"
                className="weq-cap-link"
                onClick={() =>
                  void openExternalLink('https://npcap.com/#download').catch(() => undefined)
                }
              >
                去安装
              </button>
            ) : null}
          </span>
        </div>
      ) : noKey ? (
        <div className="weq-cap-banner is-warn" role="alert">
          <AlertTriangle size={13} aria-hidden />
          <span>
            本次会话没拿到 <b>d2key</b>：TEA 加密的帧只能看原始密文。请确认当前账号的 QQ
            正在运行，且已在「QQ 能力档位」启用在线模式或完整模式，然后重新开始抓包。
          </span>
        </div>
      ) : needsElevation ? (
        <div className="weq-cap-banner is-warn" role="alert" title={support?.hint}>
          <AlertTriangle size={13} aria-hidden />
          <span>
            {support?.platform === 'win32'
              ? 'Windows 抓包需要管理员权限（Npcap 驱动默认仅允许管理员访问）。WeQ 本体不以管理员身份运行，点「开始抓包」时会弹出 UAC 授权提示，由临时的提权抓包助手完成抓包。'
              : '抓包需要管理员权限（原始套接字）。WeQ 不能以管理员身份运行，点「开始抓包」时会弹出授权窗口，由临时的管理员子进程完成抓包。'}
          </span>
        </div>
      ) : null}

      {error ? (
        <div className="weq-cap-banner is-error" role="alert">
          <span>{error}</span>
        </div>
      ) : null}

      {/* 主体：左表 + 右详情 */}
      <div
        className={`weq-cap-split${dragging ? ' is-dragging' : ''}${stacked ? ' is-stacked' : ''}`}
        ref={splitRef}
        style={
          stacked
            ? {
                gridTemplateColumns: 'minmax(0, 1fr)',
                gridTemplateRows: `minmax(160px, ${split}fr) 7px minmax(160px, ${1 - split}fr)`,
              }
            : { gridTemplateColumns: `minmax(0, ${split}fr) 7px minmax(0, ${1 - split}fr)` }
        }
      >
        <section className="weq-cap-list">
          <div className="weq-cap-filter">
            <div className="weq-cap-seg" role="tablist" aria-label="方向过滤">
              {(
                [
                  { key: 'all', label: '全部' },
                  { key: 'c2s', label: '发包' },
                  { key: 's2c', label: '收包' },
                ] as const
              ).map((d) => (
                <button
                  key={d.key}
                  type="button"
                  role="tab"
                  aria-selected={dirFilter === d.key}
                  className={`weq-cap-seg-btn${dirFilter === d.key ? ' is-on' : ''}`}
                  onClick={() => setDirFilter(d.key)}
                >
                  {d.label}
                </button>
              ))}
            </div>
            <div className="weq-cap-seg" role="group" aria-label="解密状态过滤">
              <button
                type="button"
                className={`weq-cap-seg-btn${decryptedOnly ? ' is-on' : ''}`}
                aria-pressed={decryptedOnly}
                onClick={() => setDecryptedOnly((prev) => !prev)}
                title="只显示解密成功（含未加密明文）的抓包"
              >
                仅已解密
              </button>
            </div>
            <input
              className="weq-cap-search"
              type="search"
              value={query}
              placeholder="过滤 命令字 / seq"
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>

          <div className="weq-cap-scroll" ref={scrollRef} onScroll={onScroll}>
            <div className="weq-cap-row is-head">
              <span>命令字</span>
              <span>方向</span>
              <span>seq</span>
              <span>大小</span>
              <span>#</span>
            </div>
            {visible.length === 0 ? (
              <div className="weq-cap-empty">
                {onlineAccounts.length === 0
                  ? '无在线 QQ'
                  : groups.length === 0
                    ? running
                      ? '正在监听网卡，等待 QQ 的包…'
                      : '尚无抓到的包'
                    : '没有符合过滤条件的包'}
              </div>
            ) : (
              <div style={{ height: rowVirtualizer.getTotalSize(), position: 'relative' }}>
                {rowVirtualizer.getVirtualItems().map((virtualRow) => {
                  const g = visible[virtualRow.index]!;
                  const cmd = g.c2s?.cmd ?? g.s2c?.cmd ?? null;
                  const totalBytes = groupRawBytes(g);
                  const failed = [g.c2s, g.s2c].some((f) => f && frameState(f) === 'failed');
                  const dragPreview =
                    dragRange !== null &&
                    virtualRow.index >= dragRange.start &&
                    virtualRow.index <= dragRange.end;
                  const checked = checkedKeys.has(g.key) || dragPreview;
                  return (
                    <button
                      key={g.key}
                      type="button"
                      className={`weq-cap-row${activeKey === g.key ? ' is-sel' : ''}${
                        checked ? ' is-checked' : ''
                      }`}
                      style={{
                        position: 'absolute',
                        top: 0,
                        left: 0,
                        right: 0,
                        transform: `translateY(${virtualRow.start}px)`,
                      }}
                      onPointerDown={(e) => {
                        if (e.button !== 0) return;
                        suppressClickRef.current = false;
                        dragSelectRef.current = {
                          pointerId: e.pointerId,
                          anchorIndex: virtualRow.index,
                          startX: e.clientX,
                          startY: e.clientY,
                          additive: e.ctrlKey || e.metaKey,
                          active: false,
                        };
                      }}
                      onClick={(e) => {
                        if (suppressClickRef.current) {
                          suppressClickRef.current = false;
                          return;
                        }
                        selectRow(g.key, e.ctrlKey || e.metaKey);
                      }}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        setExportAnchor(null);
                        if (multiMode && checkedKeys.has(g.key)) {
                          setSelectedKey(g.key);
                          setContextMenu({
                            x: e.clientX,
                            y: e.clientY,
                            key: g.key,
                            keys: [...checkedKeys],
                          });
                        } else {
                          setSelectedKey(g.key);
                          setCheckedKeys(new Set());
                          setMultiMode(false);
                          setContextMenu({
                            x: e.clientX,
                            y: e.clientY,
                            key: g.key,
                            keys: [g.key],
                          });
                        }
                      }}
                    >
                      <span className="is-cmd" title={cmd ?? undefined}>
                        {cmd ?? '（无命令字）'}
                      </span>
                      <span
                        className={`is-dir is-${g.c2s && g.s2c ? 'both' : g.c2s ? 'c2s' : 's2c'}`}
                      >
                        {dirGlyph(g)}
                      </span>
                      <span className="is-seq">
                        <span className="weq-number weq-number-inherit">{g.seq}</span>
                      </span>
                      <span className={`is-size${failed ? ' is-bad' : ''}`}>
                        {failed ? '密文 ' : ''}
                        <span className="weq-number weq-number-inherit">
                          {fmtBytes(totalBytes)}
                        </span>
                      </span>
                      <span className="is-id">
                        {checked ? <Check size={11} aria-hidden /> : null}
                        <span className="weq-number weq-number-inherit">{g.order + 1}</span>
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <div className="weq-cap-foot">
            <span>
              共 <span className="weq-number weq-number-inherit">{visible.length}</span> 项
              {visible.length !== groups.length ? (
                <NumericText>{` / ${groups.length}`}</NumericText>
              ) : (
                ''
              )}
              {multiMode || checkedKeys.size > 1
                ? `（已选 ${checkedKeys.size} 项）`
                : activeGroup
                  ? '（选择 1 项）'
                  : ''}
            </span>
            <span className="weq-cap-spacer" />
            {multiMode || checkedKeys.size > 1 ? (
              <button type="button" className="weq-cap-btn is-tiny" onClick={cancelMultiSelect}>
                取消多选
              </button>
            ) : null}
            {selectedKey && selectedKey !== newestKey ? (
              <button
                type="button"
                className="weq-cap-btn is-tiny"
                onClick={() => setSelectedKey(null)}
              >
                回到最新
              </button>
            ) : !multiMode ? (
              <span className="weq-cap-hint">{running ? '跟随最新' : ''}</span>
            ) : null}
          </div>
        </section>

        <div
          className="weq-cap-grip"
          role="separator"
          aria-orientation={stacked ? 'horizontal' : 'vertical'}
          aria-label={stacked ? '调整列表高度' : '调整列表宽度'}
          aria-valuemin={Math.round(SPLIT_MIN * 100)}
          aria-valuemax={Math.round(SPLIT_MAX * 100)}
          aria-valuenow={Math.round(split * 100)}
          tabIndex={0}
          onKeyDown={(event) => {
            const decrease = stacked ? 'ArrowUp' : 'ArrowLeft',
              increase = stacked ? 'ArrowDown' : 'ArrowRight';
            if (![decrease, increase, 'Home', 'End'].includes(event.key)) return;
            event.preventDefault();
            setSplit((current) =>
              event.key === 'Home'
                ? SPLIT_MIN
                : event.key === 'End'
                  ? SPLIT_MAX
                  : Math.min(
                      SPLIT_MAX,
                      Math.max(
                        SPLIT_MIN,
                        current +
                          (event.key === decrease ? -CAPTURE_SPLIT_STEP : CAPTURE_SPLIT_STEP),
                      ),
                    ),
            );
          }}
          onPointerDown={(e) => {
            e.preventDefault();
            dragRef.current = true;
            e.currentTarget.setPointerCapture?.(e.pointerId);
            setDragging(true);
          }}
          onLostPointerCapture={() => {
            dragRef.current = false;
            if (alive.current) setDragging(false);
          }}
        />

        <section className="weq-cap-detail">
          {activeGroup ? (
            <GroupDetail
              group={activeGroup}
              exporting={exporting}
              onExport={(frame) =>
                void runExport('json', {
                  frames: [frame],
                  suffix: `${frame.seq}_${frame.direction}_${frame.cursor}`,
                })
              }
            />
          ) : (
            <div className="weq-cap-empty is-detail">
              {groups.length === 0 ? '抓到的包会出现在左侧列表' : '在左侧选一条包查看明细'}
            </div>
          )}
        </section>
      </div>

      {exportAnchor ? (
        <ExportMenu
          anchor={exportAnchor}
          busy={exporting}
          onPick={(format) => void runExport(format)}
          onClose={() => setExportAnchor(null)}
        />
      ) : null}
      {contextMenu ? (
        <CaptureContextMenu
          key={`${contextMenu.x}:${contextMenu.y}:${contextMenu.key}:${contextMenu.keys.join(',')}`}
          x={contextMenu.x}
          y={contextMenu.y}
          keys={contextMenu.keys}
          multi={multiMode}
          busy={exporting}
          onMulti={() => startMultiSelect(contextMenu.key)}
          onDelete={() => {
            const keys = contextMenu.keys;
            setContextMenu(null);
            deleteGroupsByKeys(keys);
          }}
          onCancelMulti={() => {
            cancelMultiSelect();
            setContextMenu(null);
          }}
          onExport={(format) => {
            const keys = contextMenu.keys;
            setContextMenu(null);
            void exportGroupsByKeys(format, keys);
          }}
          onClose={() => setContextMenu(null)}
        />
      ) : null}
      {installGuide ? (
        <Modal centered width={368} onClose={() => setInstallGuide(false)}>
          <div className="weq-capture-install-guide">
            <h3>需要 Npcap</h3>
            <p>
              Windows 抓包依赖 <strong>Npcap</strong>（安装时勾选 WinPcap API-compatible
              Mode），当前未检测到。
            </p>
            <div className="weq-capture-install-actions">
              <button
                type="button"
                className="weq-set-btn weq-set-btn-soft"
                onClick={() => setInstallGuide(false)}
              >
                取消
              </button>
              <button
                type="button"
                className="weq-set-btn"
                onClick={() => {
                  setInstallGuide(false);
                  void openExternalLink('https://npcap.com/#download').catch((error) => {
                    if (alive.current && !view.closed) setError(errMsg(error));
                  });
                }}
              >
                <Download size={14} />
                打开官网
              </button>
            </div>
          </div>
        </Modal>
      ) : null}
    </div>
  );
}
