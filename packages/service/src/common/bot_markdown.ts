/**
 * 机器人 / AI 智能体（Adelie）Markdown **消息元素序列**归一化。
 *
 * 注意与渲染层 `apps/desktop/src/renderer/src/components/qqBotMarkdown.ts` 的
 * `normalizeBotMarkdown(text: string): string`（单段 Markdown 文本方言改写）区分：
 * 本模块仅在元素序列层工作，负责两件事，不改写 Markdown 语法正文、不触碰带
 * `flashTransferInfo` 的 QQ 闪传卡片，也不丢弃真实混合消息：
 * 1. 剔除可确认的旧客户端回退文本（`text` / `at` 副本）；
 * 2. 将相邻的流式 `markdown` 分片按原序无分隔拼合为单个 `markdown` 元素。
 */

export interface BotMarkdownBodyData {
  markdownContent?: string;
  markdownContent49099?: string;
  markdownTextSummary?: string;
  flashTransferInfo?: object | null;
}

export interface BotMarkdownTextData {
  textContent?: string;
  content?: string;
}

export interface BotMarkdownMarkdownElement {
  type: 'markdown';
  data?: BotMarkdownBodyData;
}

export interface BotMarkdownTextElement {
  type: 'text' | 'at';
  data?: BotMarkdownTextData;
}

export interface BotMarkdownControlElement {
  type: 'inlineKeyboard' | 'actionBar' | 'recommendedMsg' | 'reply';
  data?: object;
}

export interface BotMarkdownOtherElement {
  type?: string;
  data?: object;
}

/** 面向元素序列归一化的最小结构化联合类型，兼容 `RenderElement` 与轻量纯文本元素。 */
export type BotMarkdownElementLike =
  | BotMarkdownMarkdownElement
  | BotMarkdownTextElement
  | BotMarkdownControlElement
  | BotMarkdownOtherElement;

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

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function isMarkdownElement(element: BotMarkdownElementLike): element is BotMarkdownMarkdownElement {
  return element.type === 'markdown';
}

function isTextOrAtElement(element: BotMarkdownElementLike): element is BotMarkdownTextElement {
  return element.type === 'text' || element.type === 'at';
}

function markdownDataOf(element: BotMarkdownMarkdownElement): BotMarkdownBodyData {
  return element.data && typeof element.data === 'object' && !Array.isArray(element.data)
    ? (element.data as BotMarkdownBodyData)
    : {};
}

function textDataOf(element: BotMarkdownTextElement): BotMarkdownTextData {
  return element.data && typeof element.data === 'object' && !Array.isArray(element.data)
    ? (element.data as BotMarkdownTextData)
    : {};
}

export function isFlashTransferMarkdownElement(element: BotMarkdownElementLike): boolean {
  if (!isMarkdownElement(element)) return false;
  const info = markdownDataOf(element).flashTransferInfo;
  return Boolean(
    info && typeof info === 'object' && !Array.isArray(info) && Object.keys(info).length > 0,
  );
}

function markdownContentOf(element: BotMarkdownMarkdownElement): string {
  const data = markdownDataOf(element);
  return asString(data.markdownContent49099) || asString(data.markdownContent);
}

function markdownSummaryOf(element: BotMarkdownMarkdownElement): string {
  return asString(markdownDataOf(element).markdownTextSummary);
}

function markdownBodyOf(element: BotMarkdownMarkdownElement): string {
  return markdownContentOf(element) || markdownSummaryOf(element);
}

export function isPlainBotMarkdownElement(element: BotMarkdownElementLike): boolean {
  return (
    isMarkdownElement(element) &&
    !isFlashTransferMarkdownElement(element) &&
    markdownBodyOf(element) !== ''
  );
}

function isBotMetaElement(element: BotMarkdownElementLike): boolean {
  return element.type === 'actionBar' || element.type === 'recommendedMsg';
}

function plainTextOfElement(element: BotMarkdownElementLike): string {
  if (!isTextOrAtElement(element)) return '';
  const data = textDataOf(element);
  return asString(data.textContent) || asString(data.content);
}

export function normalizeMarkdownTextForDedup(value: string): string {
  return value
    .replace(/\r\n?/g, '\n')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/(^|\n)#{1,6}[ \t]+/g, '$1')
    .replace(/(\*\*|__|~~|`)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function mergeMarkdownRun<T extends BotMarkdownElementLike>(run: readonly T[]): T {
  if (run.length === 1) return run[0]!;
  const first = run[0]!;
  const markdownRun: BotMarkdownMarkdownElement[] = [];
  for (const item of run) {
    if (isMarkdownElement(item)) markdownRun.push(item);
  }
  const firstData = isMarkdownElement(first) ? markdownDataOf(first) : {};
  const merged = markdownRun.map(markdownBodyOf).join('');
  const hasExplicitContent = markdownRun.some((item) => markdownContentOf(item) !== '');
  const has49099 = markdownRun.some(
    (item) => asString(markdownDataOf(item).markdownContent49099) !== '',
  );
  const nextData: BotMarkdownBodyData = {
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
 * 通用元素序列归一化入口：允许调用方保留外层包装（如渲染层的 `{ element, index }`）。
 * 与渲染层字符串级 `normalizeBotMarkdown(text)` 不同，本函数仅处理元素去重与流式分片拼合。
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
        (isMarkdownElement(el) && !isFlashTransferMarkdownElement(el)) ||
        el.type === 'inlineKeyboard' ||
        isBotMetaElement(el) ||
        (el.type === 'text' && !isStandaloneTextCard(el)) ||
        el.type === 'at'
      );
    });

  if (hasOnlyBotCardKinds) {
    const textEntries = nonReply.filter((entry) => isTextOrAtElement(getElement(entry)));
    if (textEntries.length > 0) {
      if (hasKeyboard) {
        droppedLegacyText = true;
      } else {
        const combinedText = normalizeMarkdownTextForDedup(
          textEntries.map((entry) => plainTextOfElement(getElement(entry))).join(''),
        );
        const markdownEls: BotMarkdownMarkdownElement[] = [];
        for (const entry of markdownEntries) {
          const el = getElement(entry);
          if (isMarkdownElement(el)) markdownEls.push(el);
        }
        const mergedMarkdown = normalizeMarkdownTextForDedup(
          markdownEls.map(markdownBodyOf).join(''),
        );
        const matchesAnyChunk = markdownEls.some((el) => {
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
        working = working.filter((entry) => !isTextOrAtElement(getElement(entry)));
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
        (isMarkdownElement(nextEl) &&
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

/** 面向普通元素数组（`RenderElement[]` / `PlainElement[]`）的元素序列归一化包装。 */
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
