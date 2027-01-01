/**
 * GroupEventsMediaService — 群聊事件扩展：真实群图抽取、出版级报纸编排、双人电台脚本与语音合成。
 *
 * 设计边界：
 * - 完全复用 GroupEventsService 已读取的事件/经典发言/原始 elements 与文本模型配置；
 * - 完全复用 @weq/agentlab 的 TtsService（7 厂商 + 3 秒音色复刻）与全局 TTS 供应商配置；
 * - 纯本地 0 AI 秒出档始终可用；AI 润色/AI 互动脚本无模型配置时自动无缝回退本地档并给出清晰提示；
 * - 未配置 TTS 时返回结构化脚本、估算时间轴与降级标记，由前端自动回退浏览器 SpeechSynthesis 双声调朗读。
 */

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  getTtsCapabilities,
  getTtsCatalogEntry,
  pickMessageText,
  requestApiJson,
  resolveStructuredResponseFormat,
  type AgentLabEndpoint,
  type AgentLabPersona,
  type JsonSchemaSpec,
  type StructuredResponseFormat,
  type TtsProviderConfig,
  type TtsRefClip,
  type TtsService,
  type TtsSynthesizeOptions,
  type TtsVendor,
} from '@weq/agentlab';
import { calendarParts, formatChineseDate, formatClock, formatDate } from '@weq/time';
import {
  DEFAULT_AI_PRIVACY_SETTINGS,
  sanitizeAiOutboundText,
  type AiPrivacySettings,
} from '../common/ai_privacy';
import type { GroupEvent, GroupEventMessage, GroupEventsService, GroupQuote } from './group_events';

// ── 公开类型 ────────────────────────────────────────────────────────────────

export interface GroupEventPhoto {
  id: string;
  /** 用于定位原消息的唯一消息键。 */
  messageKey: string;
  msgId: string;
  seq: string;
  senderUid: string;
  senderName: string;
  /** 发送时间（unix 秒）。 */
  sendTime: number;
  /** 命中的事件 ID 列表。 */
  eventIds: string[];
  fileName: string;
  fileToken: string;
  md5: string;
  originalUrl: string;
  thumbnailUrl: string;
  localPath?: string;
  width: number;
  height: number;
  /** 伴随消息文本或所属事件标题，供自动图注参考。 */
  captionHint: string;
  /** 去重前在本时段出现的次数。 */
  occurrenceCount: number;
}

export type NewspaperEditionStyle = 'vintage' | 'magazine';
export type GenerationMode = 'local' | 'ai';

export interface NewspaperSourceRef {
  messageKey: string;
  msgId: string;
  seq: string;
  time: number;
  senderName?: string;
}

export interface NewspaperArticle {
  id: string;
  eventId: string;
  kicker: string;
  title: string;
  lead: string;
  paragraphs: string[];
  conclusion: string;
  participants: string[];
  timeLabel: string;
  evidenceCount: number;
  source?: NewspaperSourceRef;
}

export interface NewspaperPhotoItem {
  photo: GroupEventPhoto;
  caption: string;
  credit: string;
  featured?: boolean;
}

export interface NewspaperQuoteBox {
  id: string;
  text: string;
  speaker: string;
  note: string;
  timeLabel: string;
  source?: NewspaperSourceRef;
}

export interface NewspaperTriviaCorner {
  eventCount: number;
  participantCount: number;
  photoCount: number;
  quoteCount: number;
  peakPeriodLabel: string;
  topSpeakers: Array<{ name: string; count: number }>;
  editorNote: string;
}

export interface GroupNewspaperDraft {
  id: string;
  groupId: string;
  groupName: string;
  from: number;
  to: number;
  modeRequested: GenerationMode;
  modeUsed: GenerationMode;
  editionStyle: NewspaperEditionStyle;
  aiFallbackReason?: string;
  issueNumber: string;
  dateLabel: string;
  rangeLabel: string;
  mastheadTitle: string;
  mastheadSubtitle: string;
  weatherTag: string;
  headline: string;
  subheadline: string;
  leadArticle: NewspaperArticle;
  columns: NewspaperArticle[];
  photos: NewspaperPhotoItem[];
  allPhotos: GroupEventPhoto[];
  featuredQuotes: NewspaperQuoteBox[];
  triviaCorner: NewspaperTriviaCorner;
  generatedAt: number;
}

export interface RadioSourceAnchor {
  messageKey: string;
  msgId: string;
  seq: string;
  senderName: string;
  time: number;
  eventId?: string;
  excerpt?: string;
}

export interface RadioScriptLine {
  id: string;
  index: number;
  speaker: 'A' | 'B';
  speakerName: string;
  text: string;
  emotion?: string;
  startMs: number;
  endMs: number;
  durationMs: number;
  source?: RadioSourceAnchor;
}

export interface GroupRadioScript {
  id: string;
  groupId: string;
  groupName: string;
  title: string;
  subtitle: string;
  from: number;
  to: number;
  hostAName: string;
  hostBName: string;
  modeRequested: GenerationMode;
  modeUsed: GenerationMode;
  aiFallbackReason?: string;
  lines: RadioScriptLine[];
  totalDurationMs: number;
  lrc: string;
  srt: string;
  generatedAt: number;
}

export interface RadioTtsProviderOption {
  id: string;
  name: string;
  vendor: TtsVendor;
  vendorLabel: string;
  defaultVoice: string;
  presetVoices: Array<{ id: string; label: string }>;
  supportsFixedVoice: boolean;
  supportsClone: boolean;
  format: string;
}

export interface RadioCloneRoleOption {
  personaId: string;
  name: string;
  refClipCount: number;
  preferredProviderId?: string;
  compatibleProviderIds: string[];
  ready: boolean;
}

export interface RadioTtsOptionsResult {
  hasCloudTts: boolean;
  providers: RadioTtsProviderOption[];
  cloneRoles: RadioCloneRoleOption[];
  fallbackNotice?: string;
}

export interface RadioVoiceSelection {
  /** 'browser' 表示强制走浏览器原生 SpeechSynthesis。 */
  providerId?: string;
  voice?: string;
  /** 选中 3 秒音色复刻角色 ID（来自 AgentLab Persona）。 */
  personaId?: string;
}

export interface RadioAudioSegment {
  index: number;
  lineId: string;
  speaker: 'A' | 'B';
  audioBase64: string;
  mimeType: string;
  format: string;
  startMs: number;
  endMs: number;
  durationMs: number;
}

export interface GroupRadioSynthesisResult {
  engine: 'cloud-tts' | 'browser-fallback';
  fallbackReason?: string;
  /** 若全部段落同格式且可拼接，直接提供完整合并音频。 */
  audioBase64?: string;
  mimeType?: string;
  format?: string;
  /** 若两位主播跨不同格式厂商（如 wav + mp3），前端可无缝按段播放并在端侧合并导出 WAV。 */
  segments?: RadioAudioSegment[];
  lines: RadioScriptLine[];
  totalDurationMs: number;
  lrc: string;
  srt: string;
  synthesizedCount: number;
  failedLines?: Array<{ index: number; error: string }>;
}

export interface GroupEventsMediaDeps {
  groupEvents: Pick<
    GroupEventsService,
    | 'getGroupState'
    | 'readRawGroupMessages'
    | 'resolveTextEndpoint'
    | 'getTextReasoningEffort'
    | 'getAiPrivacySettings'
  >;
  tts?: Pick<TtsService, 'synthesize'>;
  getTtsProviders?: () => TtsProviderConfig[];
  listPersonas?: () => AgentLabPersona[];
  /** 可选注入自定义 JSON 请求函数（单测离线 mock 用）。 */
  requestJson?: typeof requestApiJson;
  now?: () => number;
}

// ── 常量与工具 ──────────────────────────────────────────────────────────────

const PLACEHOLDER_NAME_RE =
  /^(?:placeholder|loading|default|empty|spacer|blank|pixel|1x1|error|broken)(?:\.[a-z0-9]+)?$/i;
const MIN_REAL_PHOTO_SIDE = 49;
const MAX_NEWSPAPER_PHOTOS = 18;
const LINE_GAP_MS = 260;

const WEEKDAYS_ZH = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];

function sha1Short(input: string): string {
  return createHash('sha1').update(input).digest('hex').slice(0, 12);
}

function asObj(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function strField(obj: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const v = obj[key];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

function numField(obj: Record<string, unknown>, ...keys: string[]): number {
  for (const key of keys) {
    const v = obj[key];
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string' && v.trim()) {
      const n = Number(v);
      if (Number.isFinite(n)) return n;
    }
  }
  return 0;
}

function clampText(text: unknown, maxLen: number): string {
  return typeof text === 'string' ? text.replace(/\s+/g, ' ').trim().slice(0, maxLen) : '';
}

function formatBeijingDayLabel(ms: number): string {
  const parts = calendarParts(ms);
  if (!parts) return formatDate(ms) || '未知日期';
  // calendarParts.dayIndex 自 1970-01-01（周四，index 4）起递增。
  const weekday = WEEKDAYS_ZH[(((parts.dayIndex + 4) % 7) + 7) % 7] ?? '';
  return `${formatChineseDate(ms, true)} ${weekday}`.trim();
}

function formatRangeLabel(fromSec: number, toSec: number): string {
  if (toSec <= fromSec) return '近期整理';
  const a = calendarParts(fromSec * 1000);
  const b = calendarParts(toSec * 1000);
  if (!a || !b) return `${formatDate(fromSec * 1000)} — ${formatDate(toSec * 1000)}`;
  const start = `${formatDate(fromSec * 1000)} ${formatClock(fromSec * 1000, 'minute')}`;
  const endClock = formatClock(toSec * 1000, 'minute');
  if (a.dayIndex === b.dayIndex) return `${start} – ${endClock}`;
  return `${start} — ${formatDate(toSec * 1000)} ${endClock}`;
}

function formatTimeShort(sec: number): string {
  return `${formatDate(sec * 1000).slice(5)} ${formatClock(sec * 1000, 'minute')}`;
}

function cleanMessageForCaption(text: string): string {
  return text
    .replace(/\[(?:图片|表情包|语音|视频|合并转发|长消息|提及)\]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeMd5(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  return /^[a-f0-9]{32}$/.test(trimmed) ? trimmed : '';
}

function eventWeight(event: GroupEvent): number {
  return event.evidence.length * 10 + event.participants.length * 3 + (event.conclusion ? 4 : 0);
}

function extractJsonObject(content: string): unknown {
  let s = content.trim();
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(s);
  if (fence?.[1]) s = fence[1].trim();
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(s.slice(start, end + 1));
  } catch {
    return null;
  }
}

// ── 1. 真实群图抽取（纯函数）────────────────────────────────────────────────

/**
 * 从 GroupEventsService 读取到的原始群消息（保留 elements）中抽取真实群内配图。
 * - 自动过滤闪照、动图表情包（subType=1）、极小占位图与无寻址信息的坏图；
 * - 按 md5 → fileToken → originalUrl → fileName+fileSize 去重；
 * - 关联发送者、发送时间、原消息 ID/seq 以及命中的事件 ID。
 */
export function extractGroupEventPhotos(
  messages: readonly GroupEventMessage[],
  events: readonly GroupEvent[] = [],
  maxPhotos: number = MAX_NEWSPAPER_PHOTOS,
): GroupEventPhoto[] {
  const eventIdsByMsgKey = new Map<string, Set<string>>();
  const eventIdsBySeq = new Map<string, Set<string>>();
  const eventTitleById = new Map<string, string>();
  for (const event of events) {
    eventTitleById.set(event.id, event.title);
    for (const ev of event.evidence) {
      if (!eventIdsByMsgKey.has(ev.id)) eventIdsByMsgKey.set(ev.id, new Set());
      eventIdsByMsgKey.get(ev.id)!.add(event.id);
      if (ev.msgId) {
        if (!eventIdsByMsgKey.has(ev.msgId)) eventIdsByMsgKey.set(ev.msgId, new Set());
        eventIdsByMsgKey.get(ev.msgId)!.add(event.id);
      }
      if (ev.seq) {
        if (!eventIdsBySeq.has(ev.seq)) eventIdsBySeq.set(ev.seq, new Set());
        eventIdsBySeq.get(ev.seq)!.add(event.id);
      }
    }
  }

  const dedupeMap = new Map<string, GroupEventPhoto>();
  const ordered: GroupEventPhoto[] = [];

  for (const msg of messages) {
    const rawElements = msg.elements;
    if (!Array.isArray(rawElements) || rawElements.length === 0) continue;

    // 计算当前消息命中的事件：优先精准 evidence 命中，其次按时间区间回退。
    const matchedEvents = new Set<string>();
    for (const id of eventIdsByMsgKey.get(msg.key) ?? []) matchedEvents.add(id);
    for (const id of eventIdsByMsgKey.get(msg.msgId) ?? []) matchedEvents.add(id);
    if (msg.seq) {
      for (const id of eventIdsBySeq.get(msg.seq) ?? []) matchedEvents.add(id);
    }
    if (matchedEvents.size === 0 && events.length > 0) {
      for (const ev of events) {
        if (msg.time >= ev.startTime - 120 && msg.time <= ev.endTime + 120) {
          matchedEvents.add(ev.id);
        }
      }
    }

    const companionText = cleanMessageForCaption(msg.text);

    for (let idx = 0; idx < rawElements.length; idx += 1) {
      const raw = asObj(rawElements[idx]);
      const kind = strField(raw, 'kind', 'type');
      if (kind !== 'pic') continue;
      const data = Object.keys(asObj(raw.data)).length > 0 ? asObj(raw.data) : raw;

      // 1) 跳过闪照（绝不泄密）与表情包（subType=1）
      if (data.isFlash === true || raw.isFlash === true) continue;
      const subType = numField(data, 'subType', 'picSubType');
      if (subType === 1) continue;

      // 2) 跳过极小占位图标
      const width = numField(data, 'imgWidth', 'picWidth', 'width');
      const height = numField(data, 'imgHeight', 'picHeight', 'height');
      if (
        (width > 0 && width < MIN_REAL_PHOTO_SIDE) ||
        (height > 0 && height < MIN_REAL_PHOTO_SIDE)
      ) {
        continue;
      }

      const fileName = strField(data, 'fileName');
      const fileToken = strField(data, 'fileToken', 'fileUuid', 'fileUUID');
      const md5 = normalizeMd5(strField(data, 'md5', 'md5HexStr'));
      const originalUrl = strField(data, 'originalUrl', 'originImageUrl');
      const thumbnailUrl = strField(data, 'thumbnailUrl', 'previewUrl');
      const localPath = strField(
        data,
        'originalLocalPath',
        'previewLocalPath',
        'localPath',
        'filePath',
        'thumbnailLocalPath',
      );
      const fileSize = numField(data, 'fileSize');

      // 3) 过滤无效占位名与缺失全部寻址字段的条目
      if (fileName && PLACEHOLDER_NAME_RE.test(fileName) && !md5 && !fileToken && !originalUrl) {
        continue;
      }
      if (!md5 && !fileToken && !originalUrl && !localPath && !fileName) {
        continue;
      }
      if (fileName && PLACEHOLDER_NAME_RE.test(fileName) && fileSize > 0 && fileSize < 512) {
        continue;
      }

      // 4) 去重键
      const dedupeKey = md5
        ? `md5:${md5}`
        : fileToken
          ? `tok:${fileToken}`
          : originalUrl
            ? `url:${originalUrl}`
            : localPath
              ? `path:${localPath}`
              : `name:${fileName.toLowerCase()}:${fileSize}`;

      const existing = dedupeMap.get(dedupeKey);
      if (existing) {
        existing.occurrenceCount += 1;
        for (const eid of matchedEvents) {
          if (!existing.eventIds.includes(eid)) existing.eventIds.push(eid);
        }
        // 补全缺失字段（如较早消息缺 localPath 或宽高）
        if (!existing.localPath && localPath) existing.localPath = localPath;
        if (!existing.originalUrl && originalUrl) existing.originalUrl = originalUrl;
        if (!existing.thumbnailUrl && thumbnailUrl) existing.thumbnailUrl = thumbnailUrl;
        if (!existing.width && width) existing.width = width;
        if (!existing.height && height) existing.height = height;
        continue;
      }

      const firstEventTitle = [...matchedEvents]
        .map((id) => eventTitleById.get(id))
        .find((t): t is string => Boolean(t));
      const captionHint = companionText
        ? companionText.slice(0, 80)
        : firstEventTitle
          ? `${firstEventTitle} 现场配图`
          : `${msg.senderName} 分享的群内画面`;

      const photo: GroupEventPhoto = {
        id: `photo_${sha1Short(`${dedupeKey}:${msg.key}:${idx}`)}`,
        messageKey: msg.key,
        msgId: msg.msgId,
        seq: msg.seq,
        senderUid: msg.senderUid,
        senderName: msg.senderName,
        sendTime: msg.time,
        eventIds: [...matchedEvents],
        fileName,
        fileToken,
        md5,
        originalUrl,
        thumbnailUrl,
        ...(localPath ? { localPath } : {}),
        width,
        height,
        captionHint,
        occurrenceCount: 1,
      };
      dedupeMap.set(dedupeKey, photo);
      ordered.push(photo);
    }
  }

  // 优先展示命中核心事件、分辨率清晰且带文字语境的照片，再按时间排序
  const scored = ordered.sort((a, b) => {
    const aMatched = a.eventIds.length > 0 ? 1 : 0;
    const bMatched = b.eventIds.length > 0 ? 1 : 0;
    if (bMatched !== aMatched) return bMatched - aMatched;
    return a.sendTime - b.sendTime;
  });

  return scored.slice(0, Math.max(1, maxPhotos));
}

// ── 2. 纯本地 0 AI 报纸编排（纯函数）───────────────────────────────────────

function computePeakPeriodLabel(events: readonly GroupEvent[]): string {
  if (events.length === 0) return '安静待机';
  const buckets = {
    凌晨档: 0,
    早茶档: 0,
    午间档: 0,
    下午茶档: 0,
    晚高峰: 0,
    深夜档: 0,
  };
  for (const event of events) {
    const ms = (event.startTime || event.endTime) * 1000;
    const clock = formatClock(ms, 'minute');
    const hour = Number(clock.split(':')[0] ?? 12);
    if (hour < 6) buckets.凌晨档 += 1;
    else if (hour < 11) buckets.早茶档 += 1;
    else if (hour < 14) buckets.午间档 += 1;
    else if (hour < 18) buckets.下午茶档 += 1;
    else if (hour < 22) buckets.晚高峰 += 1;
    else buckets.深夜档 += 1;
  }
  const best = Object.entries(buckets).sort((a, b) => b[1] - a[1])[0];
  return best && best[1] > 0 ? best[0] : '全天在线';
}

function splitIntoParagraphs(text: string): string[] {
  const clean = text.trim();
  if (!clean) return [];
  const rawParts = clean
    .split(/\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (rawParts.length > 1) return rawParts;
  // 按中文句号/感叹号/问号做自然分段，避免报纸单段过长
  const sentences = clean
    .match(/[^。！？!?]+[。！？!?]?/g)
    ?.map((s) => s.trim())
    .filter(Boolean) ?? [clean];
  if (sentences.length <= 2) return [clean];
  const mid = Math.ceil(sentences.length / 2);
  return [sentences.slice(0, mid).join(''), sentences.slice(mid).join('')].filter(Boolean);
}

function pickEventSource(event: GroupEvent): NewspaperSourceRef | undefined {
  const first = event.evidence[0];
  if (!first) return undefined;
  return {
    messageKey: first.id,
    msgId: first.msgId,
    seq: first.seq,
    time: first.time,
  };
}

const COLUMN_KICKERS = ['焦点追踪', '群内观察', '现场速递', '热议现场', '社区简讯', '纪要存档'];

export interface BuildNewspaperInput {
  groupId: string;
  groupName: string;
  from: number;
  to: number;
  events: readonly GroupEvent[];
  quotes: readonly GroupQuote[];
  photos: readonly GroupEventPhoto[];
  editionStyle?: NewspaperEditionStyle;
  nowMs?: number;
}

/**
 * 纯本地 0 AI 秒出报纸编排：根据已有事件总结、时间线、发言人、经典发言与真实群图，
 * 瞬间排出完整出版级结构（报头、头条大标题、副标题、多栏正文、图注、拉框金句与花絮角）。
 */
export function buildLocalNewspaper(input: BuildNewspaperInput): GroupNewspaperDraft {
  const nowMs = input.nowMs ?? Date.now();
  const editionStyle: NewspaperEditionStyle = input.editionStyle ?? 'vintage';
  const groupName = input.groupName.trim() || `群聊 ${input.groupId}`;
  const sortedEvents = [...input.events].sort(
    (a, b) => eventWeight(b) - eventWeight(a) || b.endTime - a.endTime,
  );

  // 计算覆盖时段
  let from = input.from;
  let to = input.to;
  if (to <= from && sortedEvents.length > 0) {
    from = Math.min(...sortedEvents.map((e) => e.startTime || e.endTime));
    to = Math.max(...sortedEvents.map((e) => e.endTime || e.startTime)) + 60;
  }
  const anchorMs = to > 0 ? to * 1000 : nowMs;
  const parts = calendarParts(anchorMs);
  const issueNumber = parts
    ? `No.${parts.year}.${String(parts.month).padStart(2, '0')}${String(parts.day).padStart(2, '0')}`
    : `No.${sha1Short(`${input.groupId}:${nowMs}`).slice(0, 6).toUpperCase()}`;

  // 统计群友活跃度
  const speakerCounts = new Map<string, { name: string; count: number }>();
  for (const event of sortedEvents) {
    for (const p of event.participants) {
      const prev = speakerCounts.get(p.uid);
      if (prev) prev.count += 1;
      else speakerCounts.set(p.uid, { name: p.name, count: 1 });
    }
  }
  for (const quote of input.quotes) {
    const prev = speakerCounts.get(quote.senderUid);
    if (prev) prev.count += 1;
    else speakerCounts.set(quote.senderUid, { name: quote.senderName, count: 1 });
  }
  const topSpeakers = [...speakerCounts.values()]
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
    .slice(0, 4);

  const weatherTag =
    sortedEvents.length >= 6
      ? '热议飙升 · 爆梗频发'
      : sortedEvents.length >= 3
        ? '话题活跃 · 多云转晴'
        : sortedEvents.length >= 1
          ? '微风和煦 · 精选速览'
          : '晴朗宁静 · 暂无大事件';

  // 头条与副栏文章
  const leadSource = sortedEvents[0];
  const leadArticle: NewspaperArticle = leadSource
    ? {
        id: `art_${leadSource.id}`,
        eventId: leadSource.id,
        kicker: '头版头条',
        title: leadSource.title,
        lead:
          leadSource.conclusion ||
          (leadSource.participants.length > 0
            ? `由 ${leadSource.participants
                .slice(0, 3)
                .map((p) => p.name)
                .join('、')} 等 ${leadSource.participants.length} 位群友共同推动的热点讨论。`
            : '本期群内关注度最高的焦点事件。'),
        paragraphs: splitIntoParagraphs(leadSource.progress),
        conclusion: leadSource.conclusion,
        participants: leadSource.participants.map((p) => p.name),
        timeLabel: formatTimeShort(leadSource.startTime),
        evidenceCount: leadSource.evidence.length,
        source: pickEventSource(leadSource),
      }
    : {
        id: 'art_empty',
        eventId: '',
        kicker: '号外简讯',
        title: `${groupName} 近期风平浪静`,
        lead: '当前所选时间范围内尚未整理出群聊事件。',
        paragraphs: ['可以先在「时间线」页签整理群聊记录，再回到「报纸」一键排版成刊。'],
        conclusion: '',
        participants: [],
        timeLabel: formatDate(nowMs),
        evidenceCount: 0,
      };

  const columns: NewspaperArticle[] = sortedEvents.slice(1, 9).map((event, idx) => ({
    id: `art_${event.id}`,
    eventId: event.id,
    kicker: COLUMN_KICKERS[idx % COLUMN_KICKERS.length]!,
    title: event.title,
    lead:
      event.conclusion ||
      `${event.participants
        .slice(0, 2)
        .map((p) => p.name)
        .join('、')} 参与讨论`,
    paragraphs: splitIntoParagraphs(event.progress),
    conclusion: event.conclusion,
    participants: event.participants.map((p) => p.name),
    timeLabel: formatTimeShort(event.startTime),
    evidenceCount: event.evidence.length,
    source: pickEventSource(event),
  }));

  // 真实群图配图与自动图注
  const selectedPhotos = input.photos.slice(0, 8);
  const photos: NewspaperPhotoItem[] = selectedPhotos.map((photo, idx) => ({
    photo,
    caption:
      photo.captionHint || `${photo.senderName} 于 ${formatTimeShort(photo.sendTime)} 拍下现场画面`,
    credit: `供图：${photo.senderName} · ${formatTimeShort(photo.sendTime)}`,
    featured: idx === 0,
  }));

  // 精选引用拉框
  const featuredQuotes: NewspaperQuoteBox[] = input.quotes.slice(0, 4).map((q) => ({
    id: q.id,
    text: q.content,
    speaker: q.senderName,
    note: q.reason || '群内热议金句',
    timeLabel: formatTimeShort(q.time),
    source: {
      messageKey: q.evidence.id,
      msgId: q.evidence.msgId,
      seq: q.evidence.seq,
      time: q.evidence.time,
      senderName: q.senderName,
    },
  }));

  // 若无经典发言，则从非头条事件结论补充 1-2 条拉框摘要，保持报面饱满
  if (featuredQuotes.length === 0) {
    for (const event of sortedEvents.slice(0, 2)) {
      const text = event.conclusion || event.progress.slice(0, 90);
      if (!text) continue;
      featuredQuotes.push({
        id: `eq_${event.id}`,
        text,
        speaker: event.participants[0]?.name ?? '群内纪要',
        note: `摘自《${event.title}》`,
        timeLabel: formatTimeShort(event.endTime || event.startTime),
        source: pickEventSource(event),
      });
    }
  }

  const mastheadTitle = editionStyle === 'magazine' ? `${groupName} · 特刊` : `${groupName}日报`;
  const mastheadSubtitle =
    editionStyle === 'magazine'
      ? 'GROUP CHRONICLE & VISUAL EDITION · 群聊专题画报'
      : '记录群内大事小情 · 本地瞬时排版典藏版';

  const headline = leadSource ? leadSource.title : `${groupName} 近期动态专刊`;
  const subheadline = leadSource
    ? [
        leadSource.conclusion,
        sortedEvents.length > 1
          ? `本期共收录 ${sortedEvents.length} 桩焦点事件${photos.length > 0 ? `与 ${photos.length} 张群内实拍` : ''}，带你一版读完`
          : `由 ${
              leadSource.participants
                .slice(0, 3)
                .map((p) => p.name)
                .join('、') || '群友'
            } 共同见证`,
      ]
        .filter(Boolean)
        .join('；')
    : '整理群聊事件后，自动将关键脉络与群内真实照片排版成报。';

  const peakPeriodLabel = computePeakPeriodLabel(sortedEvents);
  const editorNote =
    topSpeakers.length > 0
      ? `本期最活跃的当属 ${topSpeakers
          .slice(0, 2)
          .map((s) => s.name)
          .join(' 与 ')}，群内讨论集中在${peakPeriodLabel}。本报由本地记录实时编排，仅存本机。`
      : '本报由群聊事件记录本地瞬时编排，所有引用与配图均保留原消息定位。';

  return {
    id: `paper_${sha1Short(`${input.groupId}:${from}:${to}:${sortedEvents.map((e) => e.id).join(',')}`)}`,
    groupId: input.groupId,
    groupName,
    from,
    to,
    modeRequested: 'local',
    modeUsed: 'local',
    editionStyle,
    issueNumber,
    dateLabel: formatBeijingDayLabel(anchorMs),
    rangeLabel: formatRangeLabel(from, to),
    mastheadTitle,
    mastheadSubtitle,
    weatherTag,
    headline,
    subheadline,
    leadArticle,
    columns,
    photos,
    allPhotos: [...input.photos],
    featuredQuotes,
    triviaCorner: {
      eventCount: sortedEvents.length,
      participantCount: speakerCounts.size,
      photoCount: input.photos.length,
      quoteCount: input.quotes.length,
      peakPeriodLabel,
      topSpeakers,
      editorNote,
    },
    generatedAt: nowMs,
  };
}

// ── 3. 时间轴估算、LRC / SRT 格式化与双人电台纯本地脚本 ────────────────────

/** 根据中文/英文字符与标点估算自然播报时长（毫秒）。 */
export function estimateSpeechDurationMs(text: string): number {
  const clean = text.trim();
  if (!clean) return 1200;
  const cjk = (clean.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const latinWords = (clean.match(/[a-zA-Z0-9]+/g) ?? []).length;
  const pauses = (clean.match(/[，。！？；：、,.!?;:—…]/g) ?? []).length;
  // 中文约 4.3 字/秒（230ms/字），英文词约 340ms/词，标点停顿约 160ms
  const ms = Math.round(cjk * 235 + latinWords * 340 + pauses * 150 + 550);
  return Math.max(1400, Math.min(ms, 45_000));
}

/** 给定每条台词时长，重新铺排连续递增的精确起止时间轴。 */
export function buildRadioTimeline(
  rawLines: ReadonlyArray<Omit<RadioScriptLine, 'index' | 'startMs' | 'endMs'>>,
  gapMs: number = LINE_GAP_MS,
): { lines: RadioScriptLine[]; totalDurationMs: number } {
  let cursor = 0;
  const lines: RadioScriptLine[] = rawLines.map((line, index) => {
    const durationMs = Math.max(
      500,
      Math.round(line.durationMs || estimateSpeechDurationMs(line.text)),
    );
    const startMs = cursor;
    const endMs = startMs + durationMs;
    cursor = endMs + (index < rawLines.length - 1 ? gapMs : 0);
    return {
      ...line,
      index,
      startMs,
      endMs,
      durationMs,
    };
  });
  return { lines, totalDurationMs: cursor };
}

function pad2(n: number): string {
  return String(Math.max(0, Math.floor(n))).padStart(2, '0');
}

function pad3(n: number): string {
  return String(Math.max(0, Math.floor(n))).padStart(3, '0');
}

/** 格式化为标准 LRC 时间轴字幕（`[mm:ss.xx] 主播名：台词`）。 */
export function formatLrc(
  lines: readonly RadioScriptLine[],
  meta?: { title?: string; artist?: string; album?: string },
): string {
  const out: string[] = [];
  if (meta?.title) out.push(`[ti:${meta.title}]`);
  if (meta?.artist) out.push(`[ar:${meta.artist}]`);
  if (meta?.album) out.push(`[al:${meta.album}]`);
  out.push('[by:WeQ 群聊电台]');
  for (const line of lines) {
    const totalCs = Math.max(0, Math.round(line.startMs / 10));
    const mins = Math.floor(totalCs / 6000);
    const secs = Math.floor((totalCs % 6000) / 100);
    const cs = totalCs % 100;
    const singleLine = line.text.replace(/\r?\n+/g, ' ').trim();
    out.push(`[${pad2(mins)}:${pad2(secs)}.${pad2(cs)}]${line.speakerName}：${singleLine}`);
  }
  return `${out.join('\n')}\n`;
}

function formatSrtTimestamp(ms: number): string {
  const clamped = Math.max(0, Math.round(ms));
  const hours = Math.floor(clamped / 3_600_000);
  const mins = Math.floor((clamped % 3_600_000) / 60_000);
  const secs = Math.floor((clamped % 60_000) / 1000);
  const millis = clamped % 1000;
  return `${pad2(hours)}:${pad2(mins)}:${pad2(secs)},${pad3(millis)}`;
}

/** 格式化为标准 SubRip `.srt` 同步字幕。 */
export function formatSrt(lines: readonly RadioScriptLine[]): string {
  const body = lines
    .map((line, idx) => {
      const start = formatSrtTimestamp(line.startMs);
      const end = formatSrtTimestamp(Math.max(line.endMs, line.startMs + 400));
      const text = `${line.speakerName}：${line.text.replace(/\r?\n+/g, ' ').trim()}`;
      return `${idx + 1}\n${start} --> ${end}\n${text}`;
    })
    .join('\n\n');
  return `${body}\n`;
}

export interface BuildRadioScriptInput {
  groupId: string;
  groupName: string;
  from: number;
  to: number;
  events: readonly GroupEvent[];
  quotes: readonly GroupQuote[];
  messages?: readonly GroupEventMessage[];
  hostAName?: string;
  hostBName?: string;
  nowMs?: number;
}

/**
 * 纯本地 0 AI 双人电台串词生成：
 * 两位主播交替报幕、逐条拆解群内热点事件、穿插引用群友原话，并尽可能为每条业务字幕保留原消息锚点。
 */
export function buildLocalRadioScript(input: BuildRadioScriptInput): GroupRadioScript {
  const nowMs = input.nowMs ?? Date.now();
  const groupName = input.groupName.trim() || `群聊 ${input.groupId}`;
  const hostAName = clampText(input.hostAName, 16) || '阿南';
  const hostBName = clampText(input.hostBName, 16) || '小北';
  const sortedEvents = [...input.events]
    .sort((a, b) => eventWeight(b) - eventWeight(a) || b.endTime - a.endTime)
    .slice(0, 6);

  const msgByKey = new Map<string, GroupEventMessage>();
  const msgBySeq = new Map<string, GroupEventMessage>();
  for (const m of input.messages ?? []) {
    msgByKey.set(m.key, m);
    if (m.msgId) msgByKey.set(m.msgId, m);
    if (m.seq) msgBySeq.set(m.seq, m);
  }

  let from = input.from;
  let to = input.to;
  if (to <= from && sortedEvents.length > 0) {
    from = Math.min(...sortedEvents.map((e) => e.startTime || e.endTime));
    to = Math.max(...sortedEvents.map((e) => e.endTime || e.startTime)) + 60;
  }

  const draftLines: Array<Omit<RadioScriptLine, 'index' | 'startMs' | 'endMs'>> = [];
  const pushLine = (
    speaker: 'A' | 'B',
    text: string,
    emotion?: string,
    source?: RadioSourceAnchor,
  ) => {
    const clean = text.trim();
    if (!clean) return;
    draftLines.push({
      id: `rl_${draftLines.length + 1}`,
      speaker,
      speakerName: speaker === 'A' ? hostAName : hostBName,
      text: clean,
      ...(emotion ? { emotion } : {}),
      durationMs: estimateSpeechDurationMs(clean),
      ...(source ? { source } : {}),
    });
  };

  const firstEvent = sortedEvents[0];
  const firstAnchor: RadioSourceAnchor | undefined = firstEvent?.evidence[0]
    ? {
        messageKey: firstEvent.evidence[0].id,
        msgId: firstEvent.evidence[0].msgId,
        seq: firstEvent.evidence[0].seq,
        senderName: firstEvent.participants[0]?.name ?? '群友',
        time: firstEvent.evidence[0].time,
        eventId: firstEvent.id,
      }
    : undefined;

  // 开场报幕
  pushLine('A', `欢迎收听「${groupName}」双人小电台，我是${hostAName}！`, '开心', firstAnchor);
  pushLine(
    'B',
    sortedEvents.length > 0
      ? `大家好，我是${hostBName}。本期我们挑出了群里最有意思的 ${sortedEvents.length} 件事，直接开聊！`
      : `大家好，我是${hostBName}。今天群里暂时风平浪静，我们先来报个平安！`,
    '自然',
    firstAnchor,
  );

  // 逐件事件双人串联 + 群友原话回放
  const usedQuoteIds = new Set<string>();
  sortedEvents.forEach((event, idx) => {
    const leadEv = event.evidence[0];
    const lastEv = event.evidence[event.evidence.length - 1] ?? leadEv;
    const leadAnchor: RadioSourceAnchor | undefined = leadEv
      ? {
          messageKey: leadEv.id,
          msgId: leadEv.msgId,
          seq: leadEv.seq,
          senderName: msgByKey.get(leadEv.id)?.senderName ?? event.participants[0]?.name ?? '群友',
          time: leadEv.time,
          eventId: event.id,
        }
      : undefined;
    const conclusionAnchor: RadioSourceAnchor | undefined = lastEv
      ? {
          messageKey: lastEv.id,
          msgId: lastEv.msgId,
          seq: lastEv.seq,
          senderName:
            msgByKey.get(lastEv.id)?.senderName ??
            event.participants[event.participants.length - 1]?.name ??
            '群友',
          time: lastEv.time,
          eventId: event.id,
        }
      : leadAnchor;

    const leadSpeaker: 'A' | 'B' = idx % 2 === 0 ? 'A' : 'B';
    const followSpeaker: 'A' | 'B' = leadSpeaker === 'A' ? 'B' : 'A';
    const ordinal =
      idx === 0
        ? '先看头号热点'
        : idx === sortedEvents.length - 1
          ? '最后压轴的是'
          : `第 ${idx + 1} 件事是`;
    const names = event.participants
      .slice(0, 3)
      .map((p) => p.name)
      .join('、');

    pushLine(
      leadSpeaker,
      `${ordinal}「${event.title}」。${names ? `当时 ${names} 都在场，` : ''}${event.progress}`,
      idx === 0 ? '兴奋' : '自然',
      leadAnchor,
    );

    // 找一条跟本事件时间/来源匹配的经典发言或真实原消息
    const matchedQuote = input.quotes.find(
      (q) =>
        !usedQuoteIds.has(q.id) &&
        (event.evidence.some((e) => e.id === q.evidence.id) ||
          (q.time >= event.startTime - 300 && q.time <= event.endTime + 300)),
    );

    if (matchedQuote) {
      usedQuoteIds.add(matchedQuote.id);
      pushLine(
        followSpeaker,
        `这里必须插播一句 ${matchedQuote.senderName} 的原话：“${matchedQuote.content}”。${matchedQuote.reason ? `${matchedQuote.reason}！` : '节目效果直接拉满。'}`,
        '开心',
        {
          messageKey: matchedQuote.evidence.id,
          msgId: matchedQuote.evidence.msgId,
          seq: matchedQuote.evidence.seq,
          senderName: matchedQuote.senderName,
          time: matchedQuote.time,
          eventId: event.id,
          excerpt: matchedQuote.content,
        },
      );
    } else {
      // 尝试从原始消息中抓一条最具信息量的真实原话
      const candidateMsg = event.evidence
        .map((ev) => msgByKey.get(ev.id) ?? (ev.seq ? msgBySeq.get(ev.seq) : undefined))
        .filter((m): m is GroupEventMessage => Boolean(m))
        .find((m) => {
          const clean = cleanMessageForCaption(m.text);
          return clean.length >= 6 && clean.length <= 70;
        });

      if (candidateMsg) {
        const excerpt = cleanMessageForCaption(candidateMsg.text).slice(0, 60);
        pushLine(
          followSpeaker,
          `而且群友 ${candidateMsg.senderName} 当时直接说了句：“${excerpt}”。${event.conclusion ? `最后的结果是：${event.conclusion}` : '现场气氛一下子就热起来了。'}`,
          '自然',
          {
            messageKey: candidateMsg.key,
            msgId: candidateMsg.msgId,
            seq: candidateMsg.seq,
            senderName: candidateMsg.senderName,
            time: candidateMsg.time,
            eventId: event.id,
            excerpt,
          },
        );
      } else if (event.conclusion) {
        pushLine(
          followSpeaker,
          `说到底大家最后聊出的结论是：${event.conclusion}，这一波信息量不小。`,
          '平静',
          conclusionAnchor,
        );
      } else {
        pushLine(
          followSpeaker,
          `看来这话题在群里挺有共鸣，一共牵出 ${Math.max(1, event.evidence.length)} 条相关讨论，后续值得继续围观。`,
          '自然',
          conclusionAnchor,
        );
      }
    }
  });

  // 额外金句彩蛋
  const extraQuote = input.quotes.find((q) => !usedQuoteIds.has(q.id));
  if (extraQuote) {
    pushLine(
      'A',
      `临近尾声再补一个金句彩蛋，${extraQuote.senderName} 曾经留下神评：“${extraQuote.content}”。`,
      '开心',
      {
        messageKey: extraQuote.evidence.id,
        msgId: extraQuote.evidence.msgId,
        seq: extraQuote.evidence.seq,
        senderName: extraQuote.senderName,
        time: extraQuote.time,
        excerpt: extraQuote.content,
      },
    );
  }

  // 收尾
  pushLine(
    'B',
    `以上就是本期「${groupName}」群聊电台的全部内容啦，点击任意字幕都能直接跳回群里原消息。`,
    '自然',
    firstAnchor,
  );
  pushLine('A', `感谢收听，我是${hostAName}，和${hostBName}一起，咱们下期群聊再见！`, '开心');

  const { lines, totalDurationMs } = buildRadioTimeline(draftLines);
  const title = `${groupName} · 双人电台`;
  const subtitle =
    sortedEvents.length > 0
      ? `本期共 ${sortedEvents.length} 桩焦点事件 · ${formatRangeLabel(from, to)}`
      : `本地即时串词 · ${formatDate(nowMs)}`;

  return {
    id: `radio_${sha1Short(`${input.groupId}:${from}:${to}:${hostAName}:${hostBName}`)}`,
    groupId: input.groupId,
    groupName,
    title,
    subtitle,
    from,
    to,
    hostAName,
    hostBName,
    modeRequested: 'local',
    modeUsed: 'local',
    lines,
    totalDurationMs,
    lrc: formatLrc(lines, { title, artist: `${hostAName} & ${hostBName}`, album: groupName }),
    srt: formatSrt(lines),
    generatedAt: nowMs,
  };
}

// ── 4. 音频时长测量与安全拼接（纯函数，WAV + MP3 兼容）──────────────────────

interface WavInfo {
  header: Buffer;
  data: Buffer;
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  byteRate: number;
  durationMs: number;
}

function parseWav(buf: Buffer): WavInfo | null {
  if (buf.length < 44) return null;
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    return null;
  }
  let pos = 12;
  let channels = 1;
  let sampleRate = 24_000;
  let bitsPerSample = 16;
  let byteRate = 48_000;
  let dataOffset = -1;
  let dataSize = 0;

  while (pos + 8 <= buf.length) {
    const chunkId = buf.toString('ascii', pos, pos + 4);
    const chunkSize = buf.readUInt32LE(pos + 4);
    const chunkStart = pos + 8;
    if (chunkId === 'fmt ' && chunkStart + 16 <= buf.length) {
      channels = buf.readUInt16LE(chunkStart + 2) || 1;
      sampleRate = buf.readUInt32LE(chunkStart + 4) || 24_000;
      byteRate = buf.readUInt32LE(chunkStart + 8) || sampleRate * channels * 2;
      bitsPerSample = buf.readUInt16LE(chunkStart + 14) || 16;
    } else if (chunkId === 'data') {
      dataOffset = chunkStart;
      dataSize = Math.min(chunkSize, buf.length - chunkStart);
      break;
    }
    pos = chunkStart + chunkSize + (chunkSize % 2 === 1 ? 1 : 0);
  }

  if (dataOffset < 0 || byteRate <= 0) return null;
  const data = buf.subarray(dataOffset, dataOffset + dataSize);
  const durationMs = Math.max(100, Math.round((data.length / byteRate) * 1000));
  return {
    header: buf.subarray(0, dataOffset),
    data,
    sampleRate,
    channels,
    bitsPerSample,
    byteRate,
    durationMs,
  };
}

const MPEG1_L3_BITRATES = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const MPEG2_L3_BITRATES = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
const MPEG1_SAMPLE_RATES = [44100, 48000, 32000, 0];
const MPEG2_SAMPLE_RATES = [22050, 24000, 16000, 0];
const MPEG25_SAMPLE_RATES = [11025, 12000, 8000, 0];

function parseMp3DurationMs(buf: Buffer): number | null {
  let offset = 0;
  // 跳过开头 ID3v2 标签
  if (buf.length > 10 && buf.toString('ascii', 0, 3) === 'ID3') {
    const size =
      ((buf[6]! & 0x7f) << 21) |
      ((buf[7]! & 0x7f) << 14) |
      ((buf[8]! & 0x7f) << 7) |
      (buf[9]! & 0x7f);
    offset = 10 + size;
  }
  let totalSec = 0;
  let frames = 0;
  while (offset + 4 <= buf.length) {
    const b0 = buf[offset]!;
    const b1 = buf[offset + 1]!;
    if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) {
      offset += 1;
      continue;
    }
    const versionBits = (b1 >> 3) & 0x03;
    const layerBits = (b1 >> 1) & 0x03;
    const b2 = buf[offset + 2]!;
    const bitrateIdx = (b2 >> 4) & 0x0f;
    const srIdx = (b2 >> 2) & 0x03;
    const padding = (b2 >> 1) & 0x01;

    if (
      versionBits === 1 ||
      layerBits !== 1 ||
      bitrateIdx === 0 ||
      bitrateIdx === 15 ||
      srIdx === 3
    ) {
      offset += 1;
      continue;
    }
    const isMpeg1 = versionBits === 3;
    const bitrateKbps = isMpeg1 ? MPEG1_L3_BITRATES[bitrateIdx]! : MPEG2_L3_BITRATES[bitrateIdx]!;
    const sampleRate =
      versionBits === 3
        ? MPEG1_SAMPLE_RATES[srIdx]!
        : versionBits === 2
          ? MPEG2_SAMPLE_RATES[srIdx]!
          : MPEG25_SAMPLE_RATES[srIdx]!;
    if (!bitrateKbps || !sampleRate) {
      offset += 1;
      continue;
    }
    const samplesPerFrame = isMpeg1 ? 1152 : 576;
    const frameLen =
      Math.floor(((samplesPerFrame / 8) * bitrateKbps * 1000) / sampleRate) + padding;
    if (frameLen < 4 || offset + frameLen > buf.length) break;
    totalSec += samplesPerFrame / sampleRate;
    frames += 1;
    offset += frameLen;
  }
  if (frames === 0 || totalSec <= 0) return null;
  return Math.max(100, Math.round(totalSec * 1000));
}

export function measureAudioDurationMs(buf: Buffer, format: string, fallbackText: string): number {
  const fmt = format.toLowerCase();
  if (fmt === 'wav') {
    const wav = parseWav(buf);
    if (wav) return wav.durationMs;
  }
  if (fmt === 'mp3') {
    const mp3Ms = parseMp3DurationMs(buf);
    if (mp3Ms) return mp3Ms;
  }
  // 兜底：若能当 WAV 解析仍采用 WAV，否则回退字数估算
  const wavFallback = parseWav(buf);
  if (wavFallback) return wavFallback.durationMs;
  return estimateSpeechDurationMs(fallbackText);
}

function stripId3v2(buf: Buffer): Buffer {
  if (buf.length > 10 && buf.toString('ascii', 0, 3) === 'ID3') {
    const size =
      ((buf[6]! & 0x7f) << 21) |
      ((buf[7]! & 0x7f) << 14) |
      ((buf[8]! & 0x7f) << 7) |
      (buf[9]! & 0x7f);
    const start = 10 + size;
    if (start < buf.length) return buf.subarray(start);
  }
  return buf;
}

/**
 * 尝试将多段音频安全拼接为一个完整音频缓冲。
 * - 全部同参数 WAV：插入真实的句间 PCM 静音并更新 RIFF/data 长度；
 * - 全部 MP3：剥离后续段的 ID3v2 头直接拼接；
 * - 格式或 WAV 采样参数不一致时返回 null，由调用方按 segments 交付前端播放与 WebAudio 合并导出。
 */
export function tryConcatAudioBuffers(
  chunks: ReadonlyArray<{ audio: Buffer; format: string }>,
  gapMs: number = LINE_GAP_MS,
): { audio: Buffer; format: string; mimeType: string; actualGapMs: number } | null {
  if (chunks.length === 0) return null;
  const normalized = chunks.map((c) => ({
    audio: c.audio,
    format: c.format.toLowerCase() === 'wav' ? 'wav' : 'mp3',
  }));
  const firstFormat = normalized[0]!.format;
  if (!normalized.every((c) => c.format === firstFormat)) return null;

  if (firstFormat === 'wav') {
    const parsed = normalized.map((c) => parseWav(c.audio));
    if (parsed.some((p) => !p)) return null;
    const base = parsed[0]!;
    const compatible = parsed.every(
      (p) =>
        p!.sampleRate === base.sampleRate &&
        p!.channels === base.channels &&
        p!.bitsPerSample === base.bitsPerSample,
    );
    if (!compatible) return null;

    const bytesPerFrame = base.channels * Math.max(1, Math.floor(base.bitsPerSample / 8));
    const silenceBytes = Math.max(0, Math.round((base.sampleRate * gapMs) / 1000)) * bytesPerFrame;
    const silence = silenceBytes > 0 ? Buffer.alloc(silenceBytes) : null;

    const parts: Buffer[] = [];
    parsed.forEach((p, idx) => {
      parts.push(p!.data);
      if (silence && idx < parsed.length - 1) parts.push(silence);
    });
    const combinedPcm = Buffer.concat(parts);
    const header = Buffer.from(base.header);
    header.writeUInt32LE(header.length - 8 + combinedPcm.length, 4);
    header.writeUInt32LE(combinedPcm.length, header.length - 4);
    return {
      audio: Buffer.concat([header, combinedPcm]),
      format: 'wav',
      mimeType: 'audio/wav',
      actualGapMs: silence ? gapMs : 0,
    };
  }

  // MP3 直接拼接（音频内无额外静音帧，时间轴 gapMs 设 0 保证字幕精准同步）
  const mp3Parts = normalized.map((c, idx) => (idx === 0 ? c.audio : stripId3v2(c.audio)));
  return {
    audio: Buffer.concat(mp3Parts),
    format: 'mp3',
    mimeType: 'audio/mpeg',
    actualGapMs: 0,
  };
}

// ── AI 润色 Schema ──────────────────────────────────────────────────────────

const NEWSPAPER_AI_SCHEMA: JsonSchemaSpec = {
  name: 'group_newspaper_polish',
  schema: {
    type: 'object',
    additionalProperties: false,
    required: [
      'mastheadSubtitle',
      'headline',
      'subheadline',
      'leadParagraphs',
      'columns',
      'photoCaptions',
      'editorNote',
    ],
    properties: {
      mastheadSubtitle: { type: 'string' },
      headline: { type: 'string' },
      subheadline: { type: 'string' },
      leadParagraphs: { type: 'array', items: { type: 'string' } },
      columns: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['eventId', 'kicker', 'title', 'lead', 'paragraphs'],
          properties: {
            eventId: { type: 'string' },
            kicker: { type: 'string' },
            title: { type: 'string' },
            lead: { type: 'string' },
            paragraphs: { type: 'array', items: { type: 'string' } },
          },
        },
      },
      photoCaptions: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['photoId', 'caption'],
          properties: {
            photoId: { type: 'string' },
            caption: { type: 'string' },
          },
        },
      },
      editorNote: { type: 'string' },
    },
  },
};

const RADIO_AI_SCHEMA: JsonSchemaSpec = {
  name: 'group_radio_script',
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['title', 'subtitle', 'lines'],
    properties: {
      title: { type: 'string' },
      subtitle: { type: 'string' },
      lines: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['speaker', 'text', 'emotion', 'anchorCode'],
          properties: {
            speaker: { type: 'string', enum: ['A', 'B'] },
            text: { type: 'string' },
            emotion: { type: 'string' },
            anchorCode: { type: 'string' },
          },
        },
      },
    },
  },
};

// ── 服务门面 ────────────────────────────────────────────────────────────────

export class GroupEventsMediaService {
  constructor(private readonly deps: GroupEventsMediaDeps) {}

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private aiPrivacy(): AiPrivacySettings {
    return this.deps.groupEvents.getAiPrivacySettings?.() ?? DEFAULT_AI_PRIVACY_SETTINGS;
  }

  private resolveEventsForRange(
    groupId: string,
    opts: { from?: number; to?: number; eventIds?: readonly string[] },
  ): {
    events: GroupEvent[];
    quotes: GroupQuote[];
    from: number;
    to: number;
  } {
    const state = this.deps.groupEvents.getGroupState(groupId);
    const idSet = opts.eventIds && opts.eventIds.length > 0 ? new Set(opts.eventIds) : null;
    const from =
      typeof opts.from === 'number' && Number.isFinite(opts.from) ? Math.floor(opts.from) : 0;
    const to = typeof opts.to === 'number' && Number.isFinite(opts.to) ? Math.floor(opts.to) : 0;

    let events = state.events;
    if (idSet) {
      events = events.filter((e) => idSet.has(e.id));
    } else if (to > from) {
      events = events.filter((e) =>
        e.evidence.length > 0
          ? e.evidence.some((ev) => ev.time >= from && ev.time < to)
          : e.startTime < to && e.endTime >= from,
      );
    }

    let rangeFrom = from;
    let rangeTo = to;
    if (rangeTo <= rangeFrom && events.length > 0) {
      rangeFrom = Math.min(...events.map((e) => e.startTime || e.endTime));
      rangeTo = Math.max(...events.map((e) => e.endTime || e.startTime)) + 60;
    }

    const quotes =
      rangeTo > rangeFrom
        ? state.quotes.filter((q) => q.time >= rangeFrom && q.time < rangeTo)
        : state.quotes;

    return { events, quotes, from: rangeFrom, to: rangeTo };
  }

  /** 读取事件时段内的原始消息（容错，避免本地消息表异常影响纯本地编排）。 */
  private async safeReadMessages(
    groupId: string,
    from: number,
    to: number,
  ): Promise<GroupEventMessage[]> {
    if (to <= from) return [];
    // 为避免超长全量跨度触发 maxReadMessages 上限，限制最大读窗 14 天（靠近事件末段）
    const maxSpan = 14 * 86_400;
    const boundedFrom = to - from > maxSpan ? to - maxSpan : from;
    try {
      return await this.deps.groupEvents.readRawGroupMessages(groupId, boundedFrom, to);
    } catch {
      return [];
    }
  }

  /** 1) 真实群图抽取。 */
  async listEventPhotos(
    groupId: string,
    opts: { from?: number; to?: number; eventIds?: readonly string[]; maxPhotos?: number } = {},
  ): Promise<GroupEventPhoto[]> {
    const { events, from, to } = this.resolveEventsForRange(groupId, opts);
    if (to <= from) return [];
    const messages = await this.safeReadMessages(groupId, from, to);
    return extractGroupEventPhotos(messages, events, opts.maxPhotos ?? MAX_NEWSPAPER_PHOTOS);
  }

  /** 2) 报纸内容生成（纯本地 0 AI 秒出 / 可选 AI 编辑部润色）。 */
  async generateNewspaper(
    groupId: string,
    req: {
      groupName: string;
      from?: number;
      to?: number;
      eventIds?: readonly string[];
      mode?: GenerationMode;
      editionStyle?: NewspaperEditionStyle;
    },
  ): Promise<GroupNewspaperDraft> {
    const modeRequested: GenerationMode = req.mode ?? 'local';
    const editionStyle: NewspaperEditionStyle = req.editionStyle ?? 'vintage';
    const { events, quotes, from, to } = this.resolveEventsForRange(groupId, req);
    const messages = await this.safeReadMessages(groupId, from, to);
    const photos = extractGroupEventPhotos(messages, events, MAX_NEWSPAPER_PHOTOS);

    const localDraft = buildLocalNewspaper({
      groupId,
      groupName: req.groupName,
      from,
      to,
      events,
      quotes,
      photos,
      editionStyle,
      nowMs: this.now(),
    });
    localDraft.modeRequested = modeRequested;

    if (modeRequested !== 'ai' || events.length === 0) {
      if (modeRequested === 'ai' && events.length === 0) {
        localDraft.aiFallbackReason = '当前时间范围内暂无事件可供润色，已保持本地版面。';
      }
      return localDraft;
    }

    const endpoint = this.deps.groupEvents.resolveTextEndpoint();
    if (!endpoint) {
      localDraft.aiFallbackReason =
        '未配置文本模型，已无缝保持纯本地 0 AI 报纸稿；可在「设置 → 群聊事件」配置后开启 AI 润色。';
      return localDraft;
    }

    try {
      const polished = await this.polishNewspaperWithAi(endpoint, localDraft, editionStyle);
      return {
        ...polished,
        modeRequested: 'ai',
        modeUsed: 'ai',
      };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      localDraft.aiFallbackReason = `AI 润色暂未完成（${msg.slice(0, 80)}），已无缝保留纯本地报纸稿。`;
      return localDraft;
    }
  }

  private async polishNewspaperWithAi(
    endpoint: AgentLabEndpoint,
    draft: GroupNewspaperDraft,
    editionStyle: NewspaperEditionStyle,
  ): Promise<GroupNewspaperDraft> {
    const privacy = this.aiPrivacy();
    const sanitize = (s: string) => (privacy.anonymizeGroupEvents ? sanitizeAiOutboundText(s) : s);
    const toneHint =
      editionStyle === 'magazine'
        ? '现代城市生活杂志特刊主编口吻：利落、高级、有画面感与轻度幽默，善用编辑部短评与亮眼导语。'
        : '经典复古铅字报总编口吻：凝练、有新闻史诗感与市井人情味，标题抓眼、副题精准、落笔有余韵。';

    const payload = {
      groupName: sanitize(draft.groupName),
      dateLabel: draft.dateLabel,
      editionStyle,
      leadArticle: {
        eventId: draft.leadArticle.eventId,
        title: sanitize(draft.leadArticle.title),
        lead: sanitize(draft.leadArticle.lead),
        paragraphs: draft.leadArticle.paragraphs.map(sanitize),
        conclusion: sanitize(draft.leadArticle.conclusion),
      },
      columns: draft.columns.map((c) => ({
        eventId: c.eventId,
        kicker: c.kicker,
        title: sanitize(c.title),
        lead: sanitize(c.lead),
        paragraphs: c.paragraphs.map(sanitize),
        conclusion: sanitize(c.conclusion),
      })),
      photos: draft.photos.map((p) => ({
        photoId: p.photo.id,
        senderName: sanitize(p.photo.senderName),
        captionHint: sanitize(p.caption),
      })),
      editorNote: sanitize(draft.triviaCorner.editorNote),
    };

    const raw = await this.callModelJson(
      endpoint,
      'group-events-newspaper',
      `你是报刊与杂志编辑部主编。请基于提供的群聊事件草稿做中文润色，严禁编造事实或改动人名，保持真实有趣。风格要求：${toneHint}只输出符合 JSON Schema 的纯 JSON。`,
      JSON.stringify(payload),
      NEWSPAPER_AI_SCHEMA,
    );

    const parsed = asObj(raw);
    const colMap = new Map<string, Record<string, unknown>>();
    if (Array.isArray(parsed.columns)) {
      for (const item of parsed.columns) {
        const obj = asObj(item);
        const eid = strField(obj, 'eventId');
        if (eid) colMap.set(eid, obj);
      }
    }
    const photoMap = new Map<string, string>();
    if (Array.isArray(parsed.photoCaptions)) {
      for (const item of parsed.photoCaptions) {
        const obj = asObj(item);
        const pid = strField(obj, 'photoId');
        const cap = clampText(obj.caption, 120);
        if (pid && cap) photoMap.set(pid, cap);
      }
    }

    const leadParagraphs = Array.isArray(parsed.leadParagraphs)
      ? parsed.leadParagraphs.map((p) => clampText(p, 500)).filter(Boolean)
      : [];

    return {
      ...draft,
      mastheadSubtitle: clampText(parsed.mastheadSubtitle, 80) || draft.mastheadSubtitle,
      headline: clampText(parsed.headline, 60) || draft.headline,
      subheadline: clampText(parsed.subheadline, 140) || draft.subheadline,
      leadArticle: {
        ...draft.leadArticle,
        title: clampText(parsed.headline, 60) || draft.leadArticle.title,
        lead: clampText(parsed.subheadline, 140) || draft.leadArticle.lead,
        paragraphs: leadParagraphs.length > 0 ? leadParagraphs : draft.leadArticle.paragraphs,
      },
      columns: draft.columns.map((col) => {
        const aiCol = colMap.get(col.eventId);
        if (!aiCol) return col;
        const aiParas = Array.isArray(aiCol.paragraphs)
          ? aiCol.paragraphs.map((p) => clampText(p, 400)).filter(Boolean)
          : [];
        return {
          ...col,
          kicker: clampText(aiCol.kicker, 16) || col.kicker,
          title: clampText(aiCol.title, 48) || col.title,
          lead: clampText(aiCol.lead, 120) || col.lead,
          paragraphs: aiParas.length > 0 ? aiParas : col.paragraphs,
        };
      }),
      photos: draft.photos.map((item) => ({
        ...item,
        caption: photoMap.get(item.photo.id) ?? item.caption,
      })),
      triviaCorner: {
        ...draft.triviaCorner,
        editorNote: clampText(parsed.editorNote, 200) || draft.triviaCorner.editorNote,
      },
    };
  }

  /** 3) 列出用户已配置的 TTS 厂商、音色与 3 秒音色复刻角色。 */
  listRadioTtsOptions(): RadioTtsOptionsResult {
    const rawProviders = this.deps.getTtsProviders?.() ?? [];
    const providers: RadioTtsProviderOption[] = rawProviders.map((cfg) => {
      const entry = getTtsCatalogEntry(cfg.vendor);
      const caps = getTtsCapabilities(cfg.vendor);
      const presetVoices = [...(entry?.presetVoices ?? [])];
      if (cfg.voice && !presetVoices.some((v) => v.id === cfg.voice)) {
        presetVoices.unshift({ id: cfg.voice, label: `当前默认（${cfg.voice}）` });
      }
      return {
        id: cfg.id,
        name: cfg.name || entry?.label || cfg.vendor,
        vendor: cfg.vendor,
        vendorLabel: entry?.label ?? cfg.vendor,
        defaultVoice: cfg.voice || presetVoices[0]?.id || '',
        presetVoices,
        supportsFixedVoice: caps.fixedVoice,
        supportsClone: caps.clone,
        format:
          cfg.format ||
          (cfg.vendor === 'mimo' || cfg.vendor === 'cosyvoice' || cfg.vendor === 'gpt-sovits'
            ? 'wav'
            : 'mp3'),
      };
    });

    const cloneProviders = providers.filter((p) => p.supportsClone);
    const personas = this.deps.listPersonas?.() ?? [];
    const cloneRoles: RadioCloneRoleOption[] = [];
    for (const persona of personas) {
      const validClips = (persona.voiceProfile?.refClips ?? []).filter(
        (clip) => typeof clip.path === 'string' && clip.path.length > 0 && existsSync(clip.path),
      );
      if (validClips.length === 0) continue;
      const preferred =
        persona.voice?.providerId && cloneProviders.some((p) => p.id === persona.voice?.providerId)
          ? persona.voice.providerId
          : cloneProviders[0]?.id;
      cloneRoles.push({
        personaId: persona.id,
        name: persona.name,
        refClipCount: validClips.length,
        ...(preferred ? { preferredProviderId: preferred } : {}),
        compatibleProviderIds: cloneProviders.map((p) => p.id),
        ready: cloneProviders.length > 0,
      });
    }

    const hasCloudTts = providers.length > 0;
    return {
      hasCloudTts,
      providers,
      cloneRoles,
      ...(!hasCloudTts ? { fallbackNotice: '未配置云端 TTS，已自动启用浏览器双声调朗读' } : {}),
    };
  }

  /** 4) 生成双人电台脚本（纯本地 0 AI 串词 / 可选 AI 双人互动脚本）。 */
  async generateRadioScript(
    groupId: string,
    req: {
      groupName: string;
      from?: number;
      to?: number;
      eventIds?: readonly string[];
      mode?: GenerationMode;
      hostAName?: string;
      hostBName?: string;
    },
  ): Promise<GroupRadioScript> {
    const modeRequested: GenerationMode = req.mode ?? 'local';
    const { events, quotes, from, to } = this.resolveEventsForRange(groupId, req);
    const messages = await this.safeReadMessages(groupId, from, to);

    const localScript = buildLocalRadioScript({
      groupId,
      groupName: req.groupName,
      from,
      to,
      events,
      quotes,
      messages,
      hostAName: req.hostAName,
      hostBName: req.hostBName,
      nowMs: this.now(),
    });
    localScript.modeRequested = modeRequested;

    if (modeRequested !== 'ai' || events.length === 0) {
      if (modeRequested === 'ai' && events.length === 0) {
        localScript.aiFallbackReason = '所选范围内暂无事件，已使用本地串词开场。';
      }
      return localScript;
    }

    const endpoint = this.deps.groupEvents.resolveTextEndpoint();
    if (!endpoint) {
      localScript.aiFallbackReason =
        '未配置文本模型，已无缝使用纯本地双人串词档；可在「设置 → 群聊事件」配置后开启 AI 双人互动脚本。';
      return localScript;
    }

    try {
      const aiScript = await this.generateRadioScriptWithAi(
        endpoint,
        localScript,
        events,
        quotes,
        messages,
      );
      return {
        ...aiScript,
        modeRequested: 'ai',
        modeUsed: 'ai',
      };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      localScript.aiFallbackReason = `AI 双人脚本暂未完成（${msg.slice(0, 80)}），已无缝保留本地串词档。`;
      return localScript;
    }
  }

  private async generateRadioScriptWithAi(
    endpoint: AgentLabEndpoint,
    fallback: GroupRadioScript,
    events: readonly GroupEvent[],
    quotes: readonly GroupQuote[],
    messages: readonly GroupEventMessage[],
  ): Promise<GroupRadioScript> {
    const privacy = this.aiPrivacy();
    const sanitize = (s: string) => (privacy.anonymizeGroupEvents ? sanitizeAiOutboundText(s) : s);

    // 构造真实锚点索引表，AI 只需回传 anchorCode，杜绝捏造 messageId/seq
    const anchorByCode = new Map<string, RadioSourceAnchor>();
    const msgByKey = new Map(messages.map((m) => [m.key, m]));
    const materials: Array<{ code: string; kind: string; summary: string; sender?: string }> = [];

    events.slice(0, 6).forEach((ev, idx) => {
      const code = `e${idx + 1}`;
      const firstEv = ev.evidence[0];
      if (firstEv) {
        anchorByCode.set(code, {
          messageKey: firstEv.id,
          msgId: firstEv.msgId,
          seq: firstEv.seq,
          senderName: msgByKey.get(firstEv.id)?.senderName ?? ev.participants[0]?.name ?? '群友',
          time: firstEv.time,
          eventId: ev.id,
        });
      }
      materials.push({
        code,
        kind: 'event',
        summary: sanitize(
          `${ev.title}：${ev.progress}${ev.conclusion ? `（结论：${ev.conclusion}）` : ''}；参与：${ev.participants.map((p) => p.name).join('、')}`,
        ),
      });
    });

    quotes.slice(0, 6).forEach((q, idx) => {
      const code = `q${idx + 1}`;
      anchorByCode.set(code, {
        messageKey: q.evidence.id,
        msgId: q.evidence.msgId,
        seq: q.evidence.seq,
        senderName: q.senderName,
        time: q.time,
        excerpt: q.content,
      });
      materials.push({
        code,
        kind: 'quote',
        sender: sanitize(q.senderName),
        summary: sanitize(`原话「${q.content}」——点评：${q.reason}`),
      });
    });

    const raw = await this.callModelJson(
      endpoint,
      'group-events-radio-script',
      `你是双人播客编剧，负责把群聊事件写成轻松自然、有捧哏与逗哏互动感的双人电台脚本。
要求：
1. 主播 A 叫「${sanitize(fallback.hostAName)}」（主讲/逗哏），主播 B 叫「${sanitize(fallback.hostBName)}」（搭话/捧哏/吐槽），交替对话 10~18 句，每句 18~75 字，适合直接朗读（不写舞台动作括号）。
2. 每句尽量绑定对应素材的 anchorCode（来自素材列表中的 e1/e2/q1 等，纯开场/结尾可填空字符串）。
3. emotion 取「开心 / 兴奋 / 自然 / 平静 / 惊讶 / 温柔」之一。
4. 只输出符合 JSON Schema 的纯 JSON。`,
      JSON.stringify({
        groupName: sanitize(fallback.groupName),
        rangeLabel: formatRangeLabel(fallback.from, fallback.to),
        materials,
      }),
      RADIO_AI_SCHEMA,
    );

    const parsed = asObj(raw);
    const rawLines = Array.isArray(parsed.lines) ? parsed.lines : [];
    const defaultAnchor = anchorByCode.get('e1');
    const converted: Array<Omit<RadioScriptLine, 'index' | 'startMs' | 'endMs'>> = [];

    for (const item of rawLines) {
      const obj = asObj(item);
      const speaker: 'A' | 'B' = obj.speaker === 'B' ? 'B' : 'A';
      const text = clampText(obj.text, 220);
      if (!text) continue;
      const emotion = clampText(obj.emotion, 12) || '自然';
      const anchorCode = strField(obj, 'anchorCode');
      const source =
        (anchorCode ? anchorByCode.get(anchorCode) : undefined) ??
        (converted.length < 2 ? defaultAnchor : undefined);
      converted.push({
        id: `rl_${converted.length + 1}`,
        speaker,
        speakerName: speaker === 'A' ? fallback.hostAName : fallback.hostBName,
        text,
        emotion,
        durationMs: estimateSpeechDurationMs(text),
        ...(source ? { source } : {}),
      });
    }

    if (converted.length < 4) return fallback;

    const { lines, totalDurationMs } = buildRadioTimeline(converted);
    const title = clampText(parsed.title, 48) || fallback.title;
    const subtitle = clampText(parsed.subtitle, 100) || fallback.subtitle;
    return {
      ...fallback,
      title,
      subtitle,
      lines,
      totalDurationMs,
      lrc: formatLrc(lines, {
        title,
        artist: `${fallback.hostAName} & ${fallback.hostBName}`,
        album: fallback.groupName,
      }),
      srt: formatSrt(lines),
    };
  }

  /** 5) 双人电台语音合成（复用 packages/agentlab/src/tts.ts，无 TTS 返回降级标记）。 */
  async synthesizeRadio(req: {
    groupName: string;
    title: string;
    hostAName: string;
    hostBName: string;
    lines: readonly RadioScriptLine[];
    hostAVoice?: RadioVoiceSelection;
    hostBVoice?: RadioVoiceSelection;
    signal?: AbortSignal;
  }): Promise<GroupRadioSynthesisResult> {
    const cleanLines = req.lines.filter((l) => l.text.trim().length > 0);
    const providers = this.deps.getTtsProviders?.() ?? [];
    const wantsBrowserOnly =
      req.hostAVoice?.providerId === 'browser' && req.hostBVoice?.providerId === 'browser';

    if (!this.deps.tts || providers.length === 0 || wantsBrowserOnly) {
      const { lines, totalDurationMs } = buildRadioTimeline(
        cleanLines.map((l) => ({
          id: l.id,
          speaker: l.speaker,
          speakerName: l.speakerName,
          text: l.text,
          emotion: l.emotion,
          durationMs: estimateSpeechDurationMs(l.text),
          source: l.source,
        })),
      );
      return {
        engine: 'browser-fallback',
        fallbackReason:
          providers.length === 0
            ? '未配置云端 TTS，已自动启用浏览器双声调朗读'
            : '已切换为浏览器双声调朗读',
        lines,
        totalDurationMs,
        lrc: formatLrc(lines, {
          title: req.title,
          artist: `${req.hostAName} & ${req.hostBName}`,
          album: req.groupName,
        }),
        srt: formatSrt(lines),
        synthesizedCount: 0,
      };
    }

    const personas = this.deps.listPersonas?.() ?? [];
    const resolveTarget = (
      selection: RadioVoiceSelection | undefined,
      speaker: 'A' | 'B',
    ): { cfg: TtsProviderConfig; opts: TtsSynthesizeOptions } => {
      let refClip: TtsRefClip | undefined;
      let auxRefClips: TtsRefClip[] | undefined;
      let preferredCloneProviderId: string | undefined;

      if (selection?.personaId) {
        const persona = personas.find((p) => p.id === selection.personaId);
        const clips = (persona?.voiceProfile?.refClips ?? []).filter(
          (c) => typeof c.path === 'string' && c.path.length > 0 && existsSync(c.path),
        );
        if (clips.length > 0) {
          refClip = { path: clips[0]!.path, text: clips[0]!.text };
          if (clips.length > 1) {
            auxRefClips = clips.slice(1, 4).map((c) => ({ path: c.path, text: c.text }));
          }
          preferredCloneProviderId = persona?.voice?.providerId;
        }
      }

      let cfg: TtsProviderConfig | undefined;
      if (refClip) {
        cfg =
          providers.find(
            (p) => p.id === selection?.providerId && getTtsCapabilities(p.vendor).clone,
          ) ??
          providers.find(
            (p) => p.id === preferredCloneProviderId && getTtsCapabilities(p.vendor).clone,
          ) ??
          providers.find((p) => getTtsCapabilities(p.vendor).clone);
      }
      if (!cfg && selection?.providerId && selection.providerId !== 'browser') {
        cfg = providers.find((p) => p.id === selection.providerId);
      }
      if (!cfg) {
        cfg = providers.find((p) => getTtsCapabilities(p.vendor).fixedVoice) ?? providers[0]!;
      }

      const entry = getTtsCatalogEntry(cfg.vendor);
      let voice = selection?.voice?.trim() || cfg.voice?.trim() || entry?.presetVoices?.[0]?.id;
      // 若两位主播未指定不同音色且当前厂商有多个预置音色，为主播 B 自动错开第二音色
      if (
        speaker === 'B' &&
        !selection?.voice &&
        !refClip &&
        entry?.presetVoices &&
        entry.presetVoices.length > 1
      ) {
        const alt = entry.presetVoices.find((v) => v.id !== voice);
        if (alt) voice = alt.id;
      }

      const opts: TtsSynthesizeOptions = {
        usageFeature: 'group-events-radio-tts',
        signal: req.signal,
        ...(voice && !refClip ? { voice } : {}),
        ...(refClip ? { refClip } : {}),
        ...(auxRefClips ? { auxRefClips } : {}),
      };
      return { cfg, opts };
    };

    const targetA = resolveTarget(req.hostAVoice, 'A');
    const targetB = resolveTarget(req.hostBVoice, 'B');

    // 若有一侧强制输出 wav（如 cosyvoice/gpt-sovits），尽量让另一侧也请求 wav 以实现单文件无缝拼接
    const forceWav =
      ['cosyvoice', 'gpt-sovits', 'mimo'].includes(targetA.cfg.vendor) ||
      ['cosyvoice', 'gpt-sovits', 'mimo'].includes(targetB.cfg.vendor);

    const synthesized: Array<{
      line: RadioScriptLine;
      audio: Buffer;
      format: string;
      durationMs: number;
    }> = [];
    const failedLines: Array<{ index: number; error: string }> = [];

    for (let i = 0; i < cleanLines.length; i += 1) {
      req.signal?.throwIfAborted();
      const line = cleanLines[i]!;
      const target = line.speaker === 'A' ? targetA : targetB;
      try {
        const res = await this.deps.tts.synthesize(target.cfg, line.text, {
          ...target.opts,
          ...(line.emotion ? { emotion: line.emotion } : {}),
          ...(forceWav ? { format: 'wav' } : {}),
        });
        const fmt = (res.format || target.cfg.format || 'mp3').toLowerCase();
        const durationMs = measureAudioDurationMs(res.audio, fmt, line.text);
        synthesized.push({ line, audio: res.audio, format: fmt, durationMs });
      } catch (error) {
        failedLines.push({
          index: i,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    if (synthesized.length === 0) {
      const { lines, totalDurationMs } = buildRadioTimeline(
        cleanLines.map((l) => ({
          id: l.id,
          speaker: l.speaker,
          speakerName: l.speakerName,
          text: l.text,
          emotion: l.emotion,
          durationMs: estimateSpeechDurationMs(l.text),
          source: l.source,
        })),
      );
      return {
        engine: 'browser-fallback',
        fallbackReason: `云端 TTS 合成失败（${failedLines[0]?.error ?? '未知错误'}），已自动回退浏览器双声调朗读`,
        lines,
        totalDurationMs,
        lrc: formatLrc(lines, {
          title: req.title,
          artist: `${req.hostAName} & ${req.hostBName}`,
          album: req.groupName,
        }),
        srt: formatSrt(lines),
        synthesizedCount: 0,
        failedLines,
      };
    }

    const merged = tryConcatAudioBuffers(
      synthesized.map((s) => ({ audio: s.audio, format: s.format })),
      LINE_GAP_MS,
    );
    const gapMs = merged ? merged.actualGapMs : LINE_GAP_MS;

    const { lines: timelineLines, totalDurationMs } = buildRadioTimeline(
      synthesized.map((s) => ({
        id: s.line.id,
        speaker: s.line.speaker,
        speakerName: s.line.speakerName,
        text: s.line.text,
        emotion: s.line.emotion,
        durationMs: s.durationMs,
        source: s.line.source,
      })),
      gapMs,
    );

    const segments: RadioAudioSegment[] = synthesized.map((s, idx) => {
      const tl = timelineLines[idx]!;
      return {
        index: idx,
        lineId: tl.id,
        speaker: tl.speaker,
        audioBase64: s.audio.toString('base64'),
        mimeType: s.format === 'wav' ? 'audio/wav' : 'audio/mpeg',
        format: s.format,
        startMs: tl.startMs,
        endMs: tl.endMs,
        durationMs: tl.durationMs,
      };
    });

    const meta = {
      title: req.title,
      artist: `${req.hostAName} & ${req.hostBName}`,
      album: req.groupName,
    };

    return {
      engine: 'cloud-tts',
      ...(merged
        ? {
            audioBase64: merged.audio.toString('base64'),
            mimeType: merged.mimeType,
            format: merged.format,
          }
        : {}),
      segments,
      lines: timelineLines,
      totalDurationMs,
      lrc: formatLrc(timelineLines, meta),
      srt: formatSrt(timelineLines),
      synthesizedCount: synthesized.length,
      ...(failedLines.length > 0 ? { failedLines } : {}),
    };
  }

  private async callModelJson(
    endpoint: AgentLabEndpoint,
    feature: string,
    system: string,
    user: string,
    schema: JsonSchemaSpec,
  ): Promise<unknown> {
    const requestFn = this.deps.requestJson ?? requestApiJson;
    const responseFormat: StructuredResponseFormat | undefined = resolveStructuredResponseFormat(
      endpoint,
      schema,
    );
    const signal = AbortSignal.timeout(60_000);
    const body = await requestFn<{
      choices?: Array<{ message?: { content?: string; reasoning_content?: string } }>;
    }>(
      {
        ...endpoint,
        feature,
        kind: 'chat',
        timeoutMs: 65_000,
        reasoningEffort: this.deps.groupEvents.getTextReasoningEffort?.() ?? 'balanced',
      },
      '/chat/completions',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(endpoint.apiKey ? { authorization: `Bearer ${endpoint.apiKey}` } : {}),
        },
        body: JSON.stringify({
          model: endpoint.model,
          ...(responseFormat ? { response_format: responseFormat } : {}),
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: user },
          ],
        }),
        signal,
      },
    );
    const content = pickMessageText(body.choices?.[0]?.message);
    if (!content) throw new Error('模型返回为空');
    const parsed = extractJsonObject(content);
    if (!parsed) throw new Error('模型返回内容不是有效 JSON');
    return parsed;
  }
}
