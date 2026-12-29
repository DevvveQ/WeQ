/**
 * 机器人 / AI 智能体（Adelie）Markdown 消息归一化。
 *
 * QQ 机器人（开放平台卡片与 Adelie AI 智能体流式回复）在 40800 中常混合写入：
 * - `actionBar` (44) / `recommendedMsg` (43) / `inlineKeyboard` (17)
 * - 若干流式 `markdown` (14) 分片
 * - 供旧客户端兜底的 `text` (1) / `at` 副本（Adelie 流式回复常把首个分片再写一份到 text）
 *
 * 本模块统一负责两件事，不触碰带 `flashTransferInfo` 的 QQ 闪传卡片，也不丢弃真实混合消息：
 * 1. 剔除可确认的旧客户端回退文本；
 * 2. 将相邻的流式 `markdown` 分片按原序无分隔拼合为单个 `markdown` 元素。
 */

export interface BotMarkdownElementLike {
  type?: string;
  data?: object;
}

export interface NormalizeBotMarkdownOptions<T extends BotMarkdownElementLike> {
  /** 可选判定：将本身会渲染成独立卡片的 text（如闪传链接）排除在回退文本之外。 */
  isStandaloneTextCard?: (element: T) => boolean;
}

export interface NormalizeBotMarkdownResult<E> {
  entries: E[];
  /** 是否触发了机器人卡片去重/拼合（用于渲染层启用 QQ 机器人 Markdown 兼容方言）。 */
  botMarkdownCard: boolean;
  /** 是否包含 `inlineKeyboard`（用于卡片容器样式与按钮后置）。 */
  botKeyboardCard: boolean;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export function isFlashTransferMarkdownElement(element: BotMarkdownElementLike): boolean {
  if (element.type !== 'markdown') return false;
  const info = asRecord(element.data).flashTransferInfo;
  return Boolean(
    info && typeof info === 'object' && !Array.isArray(info) && Object.keys(info).length > 0,
  );
}

function markdownContentOf(element: BotMarkdownElementLike): string {
  const data = asRecord(element.data);
  return asString(data.markdownContent49099) || asString(data.markdownContent);
}

function markdownSummaryOf(element: BotMarkdownElementLike): string {
  return asString(asRecord(element.data).markdownTextSummary);
}

function markdownBodyOf(element: BotMarkdownElementLike): string {
  return markdownContentOf(element) || markdownSummaryOf(element);
}

export function isPlainBotMarkdownElement(element: BotMarkdownElementLike): boolean {
  return (
    element.type === 'markdown' &&
    !isFlashTransferMarkdownElement(element) &&
    markdownBodyOf(element) !== ''
  );
}

function isBotMetaElement(element: BotMarkdownElementLike): boolean {
  return element.type === 'actionBar' || element.type === 'recommendedMsg';
}

function plainTextOfElement(element: BotMarkdownElementLike): string {
  const data = asRecord(element.data);
  return asString(data.textContent) || asString(data.content);
}

export function normalizeMarkdownTextForDedup(value: string): string {
  return value
    .replace(/\r\n?/g, '\n')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/(^|\n)#{1,6}[ \t]+/g, '$1')
    .replace(/(\*\*|__|~~|`)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function mergeMarkdownRun<T extends BotMarkdownElementLike>(run: readonly T[]): T {
  if (run.length === 1) return run[0]!;
  const first = run[0]!;
  const firstData = asRecord(first.data);
  const merged = run.map(markdownBodyOf).join('');
  const hasExplicitContent = run.some((item) => markdownContentOf(item) !== '');
  const has49099 = run.some((item) => asString(asRecord(item.data).markdownContent49099) !== '');
  const nextData: Record<string, unknown> = {
    ...firstData,
    markdownContent: merged,
    ...(has49099 ? { markdownContent49099: merged } : {}),
    // 分片自身的 markdownTextSummary 往往只覆盖单片或为空；拼合正文后清空过时摘要，
    // 避免下游优先读 markdownTextSummary 时截断整段回复。
    ...(hasExplicitContent ? { markdownTextSummary: '' } : { markdownTextSummary: merged }),
  };
  return { ...first, data: nextData };
}

/**
 * 通用入口：允许调用方保留外层包装（如渲染层的 `{ element, index }`）。
 */
export function normalizeBotMarkdownEntries<E, T extends BotMarkdownElementLike>(
  entries: readonly E[],
  getElement: (entry: E) => T,
  replaceElement: (entry: E, element: T) => E,
  options?: NormalizeBotMarkdownOptions<T>,
): NormalizeBotMarkdownResult<E> {
  const isStandaloneTextCard = options?.isStandaloneTextCard ?? (() => false);
  const nonReply = entries.filter((entry) => getElement(entry).type !== 'reply');
  const hasKeyboard = nonReply.some((entry) => getElement(entry).type === 'inlineKeyboard');
  const hasBotMeta = nonReply.some((entry) => isBotMetaElement(getElement(entry)));
  const markdownEntries = nonReply.filter((entry) => isPlainBotMarkdownElement(getElement(entry)));

  let working: E[] = [...entries];
  let droppedLegacyText = false;

  const hasOnlyBotCardKinds =
    markdownEntries.length > 0 &&
    nonReply.every((entry) => {
      const el = getElement(entry);
      return (
        (el.type === 'markdown' && !isFlashTransferMarkdownElement(el)) ||
        el.type === 'inlineKeyboard' ||
        isBotMetaElement(el) ||
        (el.type === 'text' && !isStandaloneTextCard(el)) ||
        el.type === 'at'
      );
    });

  if (hasOnlyBotCardKinds) {
    const textEntries = nonReply.filter((entry) => {
      const t = getElement(entry).type;
      return t === 'text' || t === 'at';
    });
    if (textEntries.length > 0) {
      if (hasKeyboard) {
        droppedLegacyText = true;
      } else {
        const combinedText = normalizeMarkdownTextForDedup(
          textEntries.map((entry) => plainTextOfElement(getElement(entry))).join(''),
        );
        const mergedMarkdown = normalizeMarkdownTextForDedup(
          markdownEntries.map((entry) => markdownBodyOf(getElement(entry))).join(''),
        );
        const matchesAnyChunk = markdownEntries.some((entry) => {
          const el = getElement(entry);
          const content = normalizeMarkdownTextForDedup(markdownContentOf(el));
          const summary = normalizeMarkdownTextForDedup(markdownSummaryOf(el));
          return (
            (content.length > 0 && combinedText === content) ||
            (summary.length > 0 && combinedText === summary)
          );
        });
        const matchesMerged = mergedMarkdown.length > 0 && combinedText === mergedMarkdown;
        // Adelie 流式回复带 actionBar/recommendedMsg 时，旧端回退 text 往往只保留了开头若干分片。
        const matchesStreamPrefix =
          hasBotMeta &&
          combinedText.length > 0 &&
          mergedMarkdown.length > 0 &&
          mergedMarkdown.startsWith(combinedText);
        if (combinedText.length === 0 || matchesAnyChunk || matchesMerged || matchesStreamPrefix) {
          droppedLegacyText = true;
        }
      }

      if (droppedLegacyText) {
        working = working.filter((entry) => {
          const t = getElement(entry).type;
          return t !== 'text' && t !== 'at';
        });
      }
    }
  }

  // 合并相邻的流式 markdown 分片（跨过已被剔除的回退文本，及零长度空 text 占位）。
  const mergedEntries: E[] = [];
  let mergedAnyStream = false;
  for (let i = 0; i < working.length; i++) {
    const current = working[i]!;
    const currentEl = getElement(current);
    if (!isPlainBotMarkdownElement(currentEl)) {
      mergedEntries.push(current);
      continue;
    }
    const run: T[] = [currentEl];
    let lastMarkdownIndex = i;
    let cursor = i + 1;
    while (cursor < working.length) {
      const nextEl = getElement(working[cursor]!);
      if (isPlainBotMarkdownElement(nextEl)) {
        run.push(nextEl);
        lastMarkdownIndex = cursor;
        cursor++;
        continue;
      }
      // 跳过流式分片之间偶发的空 text 或空非闪传 markdown 占位；若后面没有更多 markdown，不吞掉尾部非 markdown 元素。
      if (
        (nextEl.type === 'text' && plainTextOfElement(nextEl) === '') ||
        (nextEl.type === 'markdown' &&
          !isFlashTransferMarkdownElement(nextEl) &&
          markdownBodyOf(nextEl) === '')
      ) {
        cursor++;
        continue;
      }
      break;
    }
    if (run.length > 1) {
      mergedAnyStream = true;
      mergedEntries.push(replaceElement(current, mergeMarkdownRun(run)));
      i = lastMarkdownIndex;
    } else {
      mergedEntries.push(current);
    }
  }

  const botMarkdownCard =
    markdownEntries.length > 0 &&
    (hasKeyboard || droppedLegacyText || hasBotMeta || mergedAnyStream);
  return {
    entries: mergedEntries,
    botMarkdownCard,
    botKeyboardCard: hasKeyboard,
  };
}

/** 面向普通元素数组（`RenderElement[]` / `PlainElement[]`）的便捷包装。 */
export function normalizeBotMarkdownElements<T extends BotMarkdownElementLike>(
  elements: readonly T[],
  options?: NormalizeBotMarkdownOptions<T>,
): T[] {
  return normalizeBotMarkdownEntries(
    elements,
    (element) => element,
    (_entry, element) => element,
    options,
  ).entries;
}
