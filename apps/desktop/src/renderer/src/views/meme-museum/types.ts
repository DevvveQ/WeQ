import type { MainView } from '../../im-template/template/types';
import type { MemeItemDetail, MemeItemSummary, MemeSpreadNode, MemeSubtype } from '@weq/service';

/** 与 `views/FeatureExperiencesHost.shared.ts` 保持结构完全一致的定位回调契约。 */
export interface MemeMuseumMessageLocateTarget {
  kind: 'group' | 'c2c';
  conv: string;
  msgSeq?: string;
  msgId?: string;
  sendTime?: number;
}

export interface MemeMuseumGapPreviewTarget {
  kind: 'group' | 'c2c';
  conv: string;
  title?: string;
  msgSeq?: string;
  msgId?: string;
  senderUid?: string;
  senderUin?: string;
}

export interface MemeMuseumViewProps {
  onLocateMessage?: (target: MemeMuseumMessageLocateTarget) => void;
  onOpenGapPreview?: (target: MemeMuseumGapPreviewTarget) => void;
  onOpenConversation?: (target: { kind: 'group' | 'c2c'; conv: string }) => void;
  onNavigateView?: (view: MainView) => void;
}

/** 传给隐藏导出窗口 `export.html` 的「表情包身份证」快照载荷。 */
export interface MemeIdCardExportData {
  item: MemeItemSummary;
  spreadChain: MemeSpreadNode[];
  accountUin?: string;
  exportedAt: number;
}

export const MEME_SUBTYPE_LABELS: Record<MemeSubtype, string> = {
  custom_emoji: '自定义表情',
  hot_pic: 'QQ 热图',
  dipper_emoji: '斗图表情',
  smart_emoji: '智能表情',
  related_emoji: '关联动图',
  market_face: '商城表情',
  super_emoji: '超级表情',
  normal_pic: '复用梗图',
};

export function memeDisplayTitle(
  item: Pick<MemeItemSummary, 'label' | 'subtype' | 'archiveCode'>,
): string {
  const trimmed = item.label?.trim();
  if (trimmed) return trimmed;
  return `${MEME_SUBTYPE_LABELS[item.subtype] ?? '馆藏表情'} · ${item.archiveCode.slice(-6)}`;
}

/** 北京时间（UTC+8）日期时间格式化。 */
export function formatBeijingDateTime(unixSec: number): string {
  if (!(unixSec > 0)) return '时间未知';
  const d = new Date((unixSec + 8 * 3600) * 1000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${y}-${m}-${day} ${hh}:${mm}`;
}

export function formatBeijingDateShort(unixSec: number): string {
  if (!(unixSec > 0)) return '—';
  const d = new Date((unixSec + 8 * 3600) * 1000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}.${m}.${day}`;
}

export function formatElapsedDelta(originSec: number, nodeSec: number): string {
  const diff = Math.max(0, nodeSec - originSec);
  if (diff < 60) return `+${diff} 秒`;
  if (diff < 3600) return `+${Math.round(diff / 60)} 分钟`;
  if (diff < 86400) return `+${(diff / 3600).toFixed(diff < 36000 ? 1 : 0)} 小时`;
  if (diff < 86400 * 60) return `+${Math.round(diff / 86400)} 天`;
  if (diff < 86400 * 365) return `+${Math.round(diff / (86400 * 30))} 个月`;
  return `+${(diff / (86400 * 365)).toFixed(1)} 年`;
}

export function buildMemeIdCardData(
  detail: MemeItemDetail,
  accountUin?: string,
): MemeIdCardExportData {
  return {
    item: detail.item,
    spreadChain: detail.spreadChain.slice(0, 8),
    accountUin,
    exportedAt: Date.now(),
  };
}
