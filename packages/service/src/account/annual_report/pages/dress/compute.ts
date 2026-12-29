import type { DressTally } from '@weq/db';
import type { PageAvailability, ReportPageDefinition, ReportQueries } from '../../types';
import { reportTimePhrase, reportYearUnixRange } from '../../time';
import type { DressKindData, DressOutfit, DressPageData, DressItemUsage } from './types';

/**
 * 年度装扮 —— 「这一年，你最喜欢用的装扮」。
 *
 * 数据来自消息表的 40801 列（气泡 / 聊天字体 / 头像挂件三个 itemId），只统计
 * **我发出的**消息：装扮是自己的选择，别人的气泡不该算进我的年度偏好。私聊 + 群聊
 * 各一次扫描（SQL 侧已滤掉空 40801），顺带按套采样正文纯文本。
 *
 * 聚合单位是**一套**（气泡+字体+挂件的组合）而不是三类分开：40801 记的本来就是一套，
 * 报告要还原的是「那年我发的消息长什么样」。三类单榜只留下来算「一共穿过几款」。
 *
 * 展示条件：至少用过一款聊天字体。这一页的主角是「气泡里的字是什么形状」，一款
 * 字体都没用过的人翻到这页只剩裸气泡，不如不出现。
 *
 * 聊天字体由 decodeMsgDressColumn 从 41531 解码，铭牌 41525 不参与统计。
 */
export const dressPage: ReportPageDefinition<DressPageData> = {
  manifest: {
    id: 'dress',
    title: '你最喜欢的装扮',
    description: '这一年，你把哪身行头穿得最久、穿得最开心。',
    order: 12,
    version: '0.2.1',
    apiVersion: 1,
    category: '装扮',
    enabledByDefault: true,
  },
  resolveManifest: (year) => ({
    description: `${reportTimePhrase(year)}，你把哪身行头穿得最久、穿得最开心。`,
  }),
  availability: async ({ year, q }): Promise<PageAvailability> => {
    const { startSec, endSec } = reportYearUnixRange(year);
    const tally = await q.dress.tally(startSec, endSec);
    const fontKinds = Object.values(tally.font).filter((count) => count > 0).length;
    return {
      available: fontKinds > 0,
      reason: fontKinds > 0 ? undefined : '这段时间你一次字体都没用过',
    };
  },
  compute: async ({ year, q }) => {
    const { startSec, endSec } = reportYearUnixRange(year);
    const [tally, counts] = await Promise.all([
      q.dress.tally(startSec, endSec),
      q.overview.countByDirection(startSec, endSec),
    ]);
    const outfits = rankOutfits(q, tally);
    return {
      year,
      totalSent: counts.c2cSent + counts.groupSent,
      decorated: tally.decorated,
      outfits,
      // 截断前的真实身数 —— 「换过几身」读这个，不读 outfits.length。
      outfitCount: countOutfits(tally),
      bubble: rank(q, 'bubble', tally.bubble),
      font: rank(q, 'font', tally.font),
      widget: rank(q, 'widget', tally.widget),
    };
  },
};

/** 一页最多下发多少套。穿得再杂的人也远到不了这个数，纯粹是 JSON 体积的护栏。 */
const MAX_OUTFITS = 40;

/** 单类榜最多下发多少款。同上，只为兜住异常庞大的榜单。 */
const MAX_ITEMS_PER_KIND = 60;

/** 真实穿过的套数（口径与 {@link rankOutfits} 的过滤一致，但不截断）。 */
function countOutfits(tally: DressTally): number {
  let n = 0;
  for (const outfit of Object.values(tally.outfits)) {
    if (outfit.count > 0 && (outfit.bubbleId > 0 || outfit.fontId > 0 || outfit.widgetId > 0)) {
      n += 1;
    }
  }
  return n;
}

/**
 * `tally.outfits` → 降序套装列表，附上三件的款名。
 *
 * 并列时按 key 字典序兜底，同一份数据两次计算的顺序才稳定（否则「最爱这身」会随
 * Object 迭代序变化跳来跳去）。款名一次性批量解析：三类各查一次，不是每套查三次。
 */
function rankOutfits(q: ReportQueries, tally: DressTally): DressOutfit[] {
  const entries = Object.entries(tally.outfits)
    .filter(([, outfit]) => outfit.count > 0)
    // 三项全 0 的「空套」是畸形 40801 的产物，画出来是个没穿装扮的裸气泡。
    .filter(([, o]) => o.bubbleId > 0 || o.fontId > 0 || o.widgetId > 0)
    .sort(([ka, a], [kb, b]) => b.count - a.count || ka.localeCompare(kb))
    .slice(0, MAX_OUTFITS);

  const names = {
    bubble: q.dress.names('bubble', unique(entries.map(([, o]) => o.bubbleId))),
    font: q.dress.names('font', unique(entries.map(([, o]) => o.fontId))),
    widget: q.dress.names('widget', unique(entries.map(([, o]) => o.widgetId))),
  };

  return entries.map(([key, outfit]) => ({
    key,
    bubbleId: outfit.bubbleId,
    fontId: outfit.fontId,
    widgetId: outfit.widgetId,
    bubbleName: names.bubble[outfit.bubbleId] ?? '',
    fontName: names.font[outfit.fontId] ?? '',
    widgetName: names.widget[outfit.widgetId] ?? '',
    count: outfit.count,
    samples: selectDressSamples(outfit.samples),
    firstTime: outfit.firstTime,
    lastTime: outfit.lastTime,
  }));
}

function unique(ids: number[]): number[] {
  return [...new Set(ids.filter((id) => id > 0))];
}

/** 气泡内理想展示字数上限：自然折行、避免过长截断或贴边裁切。 */
const IDEAL_SAMPLE_MAX_CHARS = 24;
/** 全噪声温和回退时的截断上限。 */
const FALLBACK_SAMPLE_MAX_CHARS = 20;

const NATURAL_LETTER_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{L}]/u;
const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const NUMERIC_ONLY_RE = /^[\d\s\-_:./+#,()[\]]+$/;
const LONG_DIGIT_ID_RE = /\d{8,}/;
const URL_RE =
  /(?:https?|ftp|file|weq-[a-z-]+):\/\/|\bwww\.[a-z0-9-]+(?:\.[a-z0-9-]+)+|^[a-z0-9-]+(?:\.[a-z0-9-]+){1,}(?:\/\S*)?$/i;
const FILE_PATH_RE = /^(?:[A-Za-z]:\\|\/(?:Users|home|var|etc|tmp|opt|usr)\/|~\/)/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_TOKEN_RE = /\b[0-9a-f]{16,}\b/i;
const OPAQUE_TOKEN_RE = /[A-Za-z0-9+/=_-]{20,}/g;
const CODE_OPERATOR_RE = /(?:=>|===|!==|&&|\|\||::|<\/|\/>)/;
const CODE_PREFIX_RE =
  /^(?:import|export|const|let|var|function|class|return|select|insert|update|delete|git|pnpm|npm|yarn|curl|ssh|sudo)\s+/i;
const CODE_SYMBOL_RE = /[{}[\]()<>=;$\\|/~^@#%*_+]/g;
const BRACKET_BLOB_RE = /^(?:\{.*\}|\[.*\])$/;
const MENTION_ONLY_RE = /^@\S+$/;

function hasOpaqueToken(s: string): boolean {
  const matches = s.match(OPAQUE_TOKEN_RE);
  if (!matches) return false;
  return matches.some(
    (token) =>
      token.length >= 28 || /[\d_+/=-]/.test(token) || (/[A-Z]/.test(token) && /[a-z]/.test(token)),
  );
}

/** 判断一条装扮示例文本是否属于数字 ID / URL / 纯符号 / 代码等噪声。 */
export function isNoisyDressSample(raw: string): boolean {
  const s = raw.replace(/\s+/g, ' ').trim();
  if (!s) return true;
  if (!NATURAL_LETTER_RE.test(s)) return true;
  if (NUMERIC_ONLY_RE.test(s)) return true;
  if (LONG_DIGIT_ID_RE.test(s)) return true;
  if (URL_RE.test(s) || FILE_PATH_RE.test(s)) return true;
  if (UUID_RE.test(s) || BRACKET_BLOB_RE.test(s) || MENTION_ONLY_RE.test(s)) return true;
  if (CODE_OPERATOR_RE.test(s)) return true;

  const hasCjk = CJK_RE.test(s);
  if (!hasCjk && (HEX_TOKEN_RE.test(s) || hasOpaqueToken(s) || CODE_PREFIX_RE.test(s))) {
    return true;
  }

  const nonSpaceLen = s.replace(/\s+/g, '').length;
  const codeSymbolCount = s.match(CODE_SYMBOL_RE)?.length ?? 0;
  if (codeSymbolCount >= 3 && codeSymbolCount / Math.max(1, nonSpaceLen) >= 0.25) {
    return true;
  }
  return false;
}

/** 尽量在自然句读处截短长文本，避免生硬腰斩出孤字。 */
function trimBubbleSample(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const minCut = Math.max(6, Math.floor(maxChars * 0.45));
  for (let i = maxChars; i >= minCut; i -= 1) {
    const ch = text[i - 1];
    if (ch === '。' || ch === '！' || ch === '？' || ch === '!' || ch === '?') {
      return text.slice(0, i).trim();
    }
  }
  for (let i = maxChars - 1; i >= minCut; i -= 1) {
    const ch = text[i];
    if (ch === '，' || ch === '、' || ch === '；' || ch === '：' || ch === ',' || ch === ' ') {
      const head = text.slice(0, i).trimEnd();
      if (head.length >= minCut) return `${head}…`;
    }
  }
  return `${text.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function noiseFallbackPriority(s: string): number {
  if (URL_RE.test(s) || FILE_PATH_RE.test(s)) return 4;
  if (BRACKET_BLOB_RE.test(s) || CODE_OPERATOR_RE.test(s)) return 3;
  if (LONG_DIGIT_ID_RE.test(s) || UUID_RE.test(s)) return 2;
  if (NUMERIC_ONLY_RE.test(s)) return 1;
  return 0;
}

/**
 * 清洗并筛选装扮示例气泡文本：
 *  1. 排除纯数字/长数字 ID、URL、路径、纯符号与代码噪声；
 *  2. 在可读聊天句子中优先保留未截断且长度适中（≤24 字）的自然句子，
 *     避免下游取「最长句」时抽中过长截断文本；
 *  3. 若全部样本均为噪声，按伤害最小原则温和回退一条并控制长度，避免截断难看。
 */
export function selectDressSamples(rawSamples: readonly string[]): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of rawSamples) {
    const clean = String(raw ?? '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    normalized.push(clean);
  }
  if (normalized.length === 0) return [];

  const readable = normalized.filter((s) => !isNoisyDressSample(s));
  if (readable.length > 0) {
    const comfortable = readable.filter((s) => s.length <= IDEAL_SAMPLE_MAX_CHARS);
    if (comfortable.length > 0) return comfortable;
    return [
      ...new Set(
        readable.map((s) => {
          const stripped = s.replace(/(?:…|\.{3})$/, '').trim();
          return trimBubbleSample(stripped || s, IDEAL_SAMPLE_MAX_CHARS);
        }),
      ),
    ];
  }

  // 全部都是噪声时温和回退：优先挑噪声最轻且更短的一条，并控制长度。
  const bestFallback = normalized
    .slice()
    .sort((a, b) => noiseFallbackPriority(a) - noiseFallbackPriority(b) || a.length - b.length)[0];
  return bestFallback ? [trimBubbleSample(bestFallback, FALLBACK_SAMPLE_MAX_CHARS)] : [];
}

/**
 * `{itemId: count}` → 降序榜单 + 款名。并列时按 itemId 升序兜底，同一份数据两次
 * 计算的顺序才是稳定的。
 *
 * `total` / `distinct` 在**截断之前**算好：报告里写的是「这一年你用过 12 款气泡」，
 * 那个数不该因为 JSON 护栏砍掉了尾巴就变小。
 */
function rank(
  q: ReportQueries,
  kind: 'bubble' | 'font' | 'widget',
  counts: Record<number, number>,
): DressKindData {
  const all = Object.entries(counts)
    .map(([id, count]) => ({ itemId: Number(id), count }))
    .filter((entry) => entry.itemId > 0 && entry.count > 0)
    .sort((a, b) => b.count - a.count || a.itemId - b.itemId);
  const total = all.reduce((sum, entry) => sum + entry.count, 0);
  const entries = all.slice(0, MAX_ITEMS_PER_KIND);

  const names = q.dress.names(
    kind,
    entries.map((entry) => entry.itemId),
  );
  const items: DressItemUsage[] = entries.map((entry) => ({
    itemId: entry.itemId,
    count: entry.count,
    name: names[entry.itemId] ?? '',
  }));
  return { items, total, distinct: all.length };
}
