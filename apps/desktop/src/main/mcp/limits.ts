/**
 * WeQ MCP 统一上限与预算配置（单源维护）。
 *
 * 严格区分三类边界，避免把“旧小上下文模型的临时猜测”写死成业务瓶颈：
 * 1. DEFAULT_* ：调用方未传参时的温和默认值，防止随手拉爆上下文或磁盘扫描；
 * 2. MCP_*_MAX ：纯本地查询的可调上限（面向长上下文模型大幅放开，交由外层响应预算与溢出落盘兜底）；
 * 3. HARD_*    ：物理/防 OOM/协议安全红线，不可被普通业务参数突破。
 *
 * 关键运行时参数支持环境变量覆写，模型上下文继续增长时无需改代码重新编译。
 */

function readEnvInt(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function readEnvBool(name: string, fallback: boolean): boolean {
  const raw = process.env[name]?.trim().toLowerCase();
  if (!raw) return fallback;
  if (raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on') return true;
  if (raw === '0' || raw === 'false' || raw === 'no' || raw === 'off') return false;
  return fallback;
}

/** ── 1. 统一响应预算与超限落盘（外部 MCP & 能力调用） ─────────────────── */

/** 默认单次 MCP 内联响应字符预算（约 50K–80K tokens，可由 WEQ_MCP_MAX_RESPONSE_CHARS 覆盖；0 表示不主动落盘，仅受 HARD 上限兜底）。 */
export const DEFAULT_MCP_MAX_RESPONSE_CHARS = 240_000;
/** 触发落盘时，内联预览保留的最大字符数。 */
export const DEFAULT_MCP_SPILL_PREVIEW_CHARS = 24_000;
/** 物理防 OOM 硬上限（约 8 MiB UTF-16 字符），即使设为 0 也不允许单次内联序列化撑爆进程。 */
export const HARD_MCP_MAX_INLINE_CHARS = 4_000_000;
/** 溢出落盘文件的默认存活时间（毫秒，30 分钟）。 */
export const MCP_SPILL_TTL_MS = 30 * 60_000;
/** 溢出落盘目录最多保留文件数，超出时按最旧淘汰。 */
export const MCP_SPILL_MAX_FILES = 64;

export function getMcpMaxResponseChars(): number {
  const raw = process.env.WEQ_MCP_MAX_RESPONSE_CHARS;
  if (raw?.trim() === '0') return HARD_MCP_MAX_INLINE_CHARS;
  return readEnvInt(
    'WEQ_MCP_MAX_RESPONSE_CHARS',
    DEFAULT_MCP_MAX_RESPONSE_CHARS,
    8_000,
    HARD_MCP_MAX_INLINE_CHARS,
  );
}

export function isMcpSpillEnabled(): boolean {
  return readEnvBool('WEQ_MCP_SPILL_ENABLED', true);
}

/** ── 2. 重型查询并发与超时预算 ─────────────────────────────────────────── */

export const MIN_HEAVY_QUERY_TIMEOUT_MS = 1_000;
export const MAX_HEAVY_QUERY_TIMEOUT_MS = 300_000;
export const DEFAULT_SEARCH_TIMEOUT_MS = 30_000;
export const DEFAULT_ANALYTICS_TIMEOUT_MS = 45_000;
export const DEFAULT_ANALYZE_IMAGE_VISION_TIMEOUT_MS = 30_000;
export const DEFAULT_HEAVY_QUERY_CONCURRENCY = 3;
export const HARD_HEAVY_QUERY_CONCURRENCY = 8;

export function getHeavyQueryConcurrency(): number {
  return readEnvInt(
    'WEQ_MCP_HEAVY_CONCURRENCY',
    DEFAULT_HEAVY_QUERY_CONCURRENCY,
    1,
    HARD_HEAVY_QUERY_CONCURRENCY,
  );
}

/** ── 3. 纯本地查询工具的通用条数上限（默认保守，上限大幅放开） ──────────── */

export const MCP_MESSAGE_LIMIT_MAX = 5_000;
export const MCP_DATE_MESSAGE_LIMIT_MAX = 10_000;
export const MCP_MESSAGE_CONTEXT_MAX = 500;
export const MCP_SEARCH_LIMIT_MAX = 5_000;
export const MCP_SEARCH_CONVS_MAX = 500;
export const MCP_SEARCH_EXTRA_KEYWORDS_MAX = 32;
export const MCP_DIRECTORY_LIMIT_MAX = 10_000;
export const MCP_CONVERSATION_LIMIT_MAX = 5_000;
export const MCP_UNREAD_SCAN_LIMIT_MAX = 5_000;
export const MCP_CONTACT_LIMIT_MAX = 500;
export const MCP_RANK_LIMIT_MAX = 2_000;
export const MCP_DIGEST_LIMIT_MAX = 500;
export const MCP_FORWARD_DEPTH_MAX = 16;
export const MCP_FORWARD_LIMIT_MAX = 5_000;
export const MCP_SAMPLE_ROWS_MAX = 2_000;
export const MCP_SQL_DEFAULT_ROWS = 1_000;
export const MCP_SQL_HARD_MAX_ROWS = 50_000;
export const MCP_CAPABILITY_LIST_MAX = 2_000;
export const MCP_FEATURE_LIST_MAX = 500;
export const MCP_FRONTEND_LIST_MAX = 2_000;
export const MCP_MAIL_LIST_MAX = 500;
export const MCP_LOCAL_RESOURCE_LIMIT_MAX = 1_000;
export const MCP_BULLETIN_LIMIT_MAX = 500;
export const MCP_ESSENCE_LIMIT_MAX = 1_000;
export const MCP_QZONE_LIMIT_MAX = 500;
export const MCP_EMOJI_LIMIT_MAX = 1_000;

/** ── 4. 聚合扫描池上限（先全量扫描再聚合，不再 500 条截断） ────────────── */

export const MCP_MENTION_SCAN_DEFAULT = 20_000;
export const MCP_MENTION_SCAN_MAX = 50_000;
export const MCP_MENTION_SAMPLES_MAX = 50;

/** ── 5. 文本/字段预览默认与上限（可由参数按需调大，不再硬砍） ──────────── */

export const DEFAULT_OCR_PREVIEW_CHARS = 1_000;
export const DEFAULT_ARK_COMPACT_CHARS = 600;
export const DEFAULT_ARK_PROMPT_CHARS = 300;
export const DEFAULT_RICH_SNIPPET_CHARS = 32_000;
export const DEFAULT_RICH_MEDIA_CAP = 64;
export const DEFAULT_COLLECTION_MAX_CHARS = 64_000;
export const HARD_COLLECTION_MAX_CHARS = 2_000_000;
export const DEFAULT_MAIL_BODY_CHARS = 128_000;
export const HARD_MAIL_BODY_CHARS = 2_000_000;
export const DEFAULT_MAIL_MAX_LINKS = 1_000;
export const DEFAULT_SAMPLE_TEXT_PREVIEW = 240;
export const HARD_SAMPLE_TEXT_PREVIEW = 100_000;
export const DEFAULT_SAMPLE_BLOB_HEX_PREVIEW = 128;
export const HARD_SAMPLE_BLOB_HEX_PREVIEW = 65_536;
export const DEFAULT_UNREAD_PREVIEW_CHARS = 300;
export const DEFAULT_UNREAD_HIGHLIGHTS_MAX = 20;
export const DEFAULT_UNREAD_HIGHLIGHT_TEXT_CHARS = 200;
export const DEFAULT_DIGEST_SNIPPET_CHARS = 160;
export const DEFAULT_MENTION_SAMPLE_CHARS = 240;
export const HARD_MENTION_SAMPLE_CHARS = 4_000;
export const CAPABILITY_SUMMARY_CHARS = 240;

/** ── 6. 能力调用 & 网关传输安全红线 ────────────────────────────────────── */

export const HARD_CAPABILITY_ARG_BYTES = 2 * 1024 * 1024;
export const DEFAULT_ONEBOT_MCP_CALL_TIMEOUT_MS = 120_000;
export const MAX_ONEBOT_MCP_CALL_TIMEOUT_MS = MAX_HEAVY_QUERY_TIMEOUT_MS;
export const HARD_CONTROL_JSON_BYTES = 4 * 1024 * 1024;
