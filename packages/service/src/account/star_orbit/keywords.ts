/**
 * 零外部依赖的本地轻量中英文分词与高频词提取器。
 *
 * 用于「社交星轨」单会话单月高频词标签：
 * - 不依赖 jieba/native 字典或在线接口，纯 TypeScript 离线可测、毫秒级完成；
 * - 清洗 URL、@ 提及、系统占位词（[图片]/[表情]/[文件]）、纯数字与口语虚词；
 * - 对中文连续片段做 2~4 字 n-gram 统计，并按子串覆盖率合并冗余短片段（保留更完整的实词短语）；
 * - 对英文/技术词做大小写规范化与停用词过滤。
 */

import type { Element } from '@weq/codec';
import type { StarOrbitKeyword } from './types';

const ZH_STOPWORDS = new Set([
  '的',
  '了',
  '在',
  '是',
  '我',
  '你',
  '他',
  '她',
  '它',
  '们',
  '就',
  '都',
  '也',
  '很',
  '啊',
  '呢',
  '吧',
  '吗',
  '嘛',
  '哈',
  '哦',
  '嗯',
  '啦',
  '呀',
  '哎',
  '诶',
  '哇',
  '嘿',
  '呵',
  '哟',
  '什么',
  '怎么',
  '怎样',
  '没有',
  '没啥',
  '一个',
  '一些',
  '一下',
  '一点',
  '一直',
  '一起',
  '可以',
  '可能',
  '这个',
  '那个',
  '这里',
  '那里',
  '这样',
  '那样',
  '这么',
  '那么',
  '因为',
  '所以',
  '但是',
  '如果',
  '还是',
  '或者',
  '已经',
  '觉得',
  '知道',
  '现在',
  '时候',
  '真的',
  '不是',
  '就是',
  '然后',
  '自己',
  '大家',
  '东西',
  '应该',
  '其实',
  '比较',
  '虽然',
  '不过',
  '确实',
  '感觉',
  '好像',
  '需要',
  '直接',
  '出来',
  '进去',
  '回来',
  '过去',
  '起来',
  '下去',
  '看看',
  '哈哈',
  '哈哈哈',
  '哈哈哈哈',
  '呵呵',
  '嘻嘻',
  '呜呜',
  '啊啊',
  '啊啊啊',
  '好的',
  '好吧',
  '行吧',
  '没事',
  '没关系',
  '谢谢',
  '不用',
  '不要',
  '不能',
  '不会',
  '不想',
  '不知',
  '不知道',
  '为什么',
  '是不是',
  '能不能',
  '有没有',
  '好不好',
  '怎么样',
  '今天',
  '明天',
  '昨天',
  '刚才',
  '刚刚',
  '我们',
  '你们',
  '他们',
  '她们',
  '图片',
  '表情',
  '语音',
  '视频',
  '文件',
  '转发',
  '聊天记录',
  '动画表情',
  '撤回',
  '消息',
]);

/** 不适合作为中文词组边界的常见虚字（首尾出现时直接剔除）。 */
const ZH_BOUNDARY_FUNCTION_CHARS = new Set([
  '的',
  '了',
  '着',
  '过',
  '在',
  '是',
  '有',
  '和',
  '与',
  '跟',
  '就',
  '都',
  '也',
  '还',
  '很',
  '太',
  '真',
  '挺',
  '最',
  '更',
  '再',
  '才',
  '又',
  '把',
  '被',
  '让',
  '给',
  '向',
  '从',
  '对',
  '到',
  '去',
  '来',
  '说',
  '看',
  '听',
  '想',
  '要',
  '能',
  '会',
  '得',
  '地',
  '不',
  '没',
  '别',
  '我',
  '你',
  '他',
  '她',
  '它',
  '这',
  '那',
  '哪',
  '啥',
  '谁',
  '吗',
  '呢',
  '吧',
  '啊',
  '呀',
  '啦',
  '哦',
  '嗯',
  '嘛',
  '哈',
  '嘿',
  '哇',
  '哟',
  '呐',
  '咯',
]);

const EN_STOPWORDS = new Set([
  'the',
  'and',
  'for',
  'that',
  'this',
  'with',
  'from',
  'have',
  'your',
  'you',
  'are',
  'was',
  'were',
  'not',
  'but',
  'can',
  'will',
  'just',
  'like',
  'what',
  'when',
  'where',
  'which',
  'about',
  'into',
  'out',
  'over',
  'then',
  'than',
  'too',
  'very',
  'also',
  'http',
  'https',
  'www',
  'com',
  'cn',
  'net',
  'org',
  'html',
  'jpg',
  'png',
  'gif',
  'webp',
  'mp4',
  'ok',
  'okay',
  'yes',
  'no',
  'lol',
  'haha',
  'xd',
  'qq',
]);

/** 从解码后的 `@weq/codec` 消息元素中抽取用于高频词统计的纯文本正文（跳过媒体占位与纯 @）。 */
export function extractTextForKeywords(elements: readonly Element[]): string {
  const parts: string[] = [];
  for (const el of elements) {
    if (el.kind === 'text') {
      const content = String(el.textContent ?? '').trim();
      if (content) parts.push(content);
    } else if (el.kind === 'ptt') {
      const transcript = String((el as { pttTranscript?: string }).pttTranscript ?? '').trim();
      if (transcript) parts.push(transcript);
    }
  }
  return parts.join(' ').trim();
}

/** 将 `@weq/codec` 解码元素拍平为适合详情卡展示的一行预览文本。 */
export function summarizeElementsPreview(elements: readonly Element[]): string {
  const parts: string[] = [];
  for (const el of elements) {
    switch (el.kind) {
      case 'text':
      case 'at': {
        const content = String(el.textContent ?? '').trim();
        if (content) parts.push(content);
        break;
      }
      case 'face': {
        const name = String((el as { faceText?: string }).faceText ?? '')
          .replace(/^[/[\]]+|[\]]+$/g, '')
          .trim();
        parts.push(name ? `[${name}]` : '[表情]');
        break;
      }
      case 'pic':
        parts.push((el.subType ?? 0) === 1 ? '[表情包]' : '[图片]');
        break;
      case 'mface': {
        const name = String(
          (el as { faceName?: string; faceText?: string }).faceName ??
            (el as { faceText?: string }).faceText ??
            '',
        )
          .replace(/^\[|\]$/g, '')
          .trim();
        parts.push(name ? `[表情包: ${name}]` : '[表情包]');
        break;
      }
      case 'ptt': {
        const transcript = String((el as { pttTranscript?: string }).pttTranscript ?? '').trim();
        parts.push(transcript ? `[语音] ${transcript}` : '[语音]');
        break;
      }
      case 'video':
      case 'bubbleVideo':
        parts.push('[视频]');
        break;
      case 'file':
      case 'onlineFile': {
        const fileName = String((el as { fileName?: string }).fileName ?? '').trim();
        parts.push(fileName ? `[文件: ${fileName}]` : '[文件]');
        break;
      }
      case 'multiMsg':
        parts.push('[聊天记录]');
        break;
      case 'ark': {
        const summary = String((el as { summary?: string }).summary ?? '').trim();
        parts.push(summary || '[卡片消息]');
        break;
      }
      case 'markdown': {
        const md = String(
          (el as { markdownContent?: string; markdownTextSummary?: string }).markdownTextSummary ??
            (el as { markdownContent?: string }).markdownContent ??
            '',
        ).trim();
        parts.push(md || '[卡片消息]');
        break;
      }
      default:
        break;
    }
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

function cleanMessageText(raw: string): string {
  return raw
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/\[[^\]\n]{1,16}\]/g, ' ')
    .replace(/@[\S]+/g, ' ')
    .replace(/[\r\n\t]+/g, ' ')
    .trim();
}

function isRepeatedChar(word: string): boolean {
  if (word.length < 2) return true;
  const first = word[0];
  for (let i = 1; i < word.length; i++) {
    if (word[i] !== first) return false;
  }
  return true;
}

function isValidZhPhrase(phrase: string): boolean {
  if (phrase.length < 2 || phrase.length > 4) return false;
  if (ZH_STOPWORDS.has(phrase)) return false;
  if (isRepeatedChar(phrase)) return false;
  const first = phrase[0]!;
  const last = phrase[phrase.length - 1]!;
  if (ZH_BOUNDARY_FUNCTION_CHARS.has(first) || ZH_BOUNDARY_FUNCTION_CHARS.has(last)) return false;
  return true;
}

/**
 * 对一组消息文本提取高频词，返回按权重降序排列的 Top N。
 */
export function extractTopKeywords(texts: readonly string[], limit = 16): StarOrbitKeyword[] {
  if (texts.length === 0 || limit <= 0) return [];

  const counts = new Map<string, number>();
  const docFreq = new Map<string, number>();

  for (const raw of texts) {
    const cleaned = cleanMessageText(raw);
    if (!cleaned) continue;

    const seenInMsg = new Set<string>();
    const bump = (token: string) => {
      counts.set(token, (counts.get(token) ?? 0) + 1);
      if (!seenInMsg.has(token)) {
        seenInMsg.add(token);
        docFreq.set(token, (docFreq.get(token) ?? 0) + 1);
      }
    };

    // 1. 英文 / 技术标识词（如 TypeScript、Docker、Rust、Minecraft）
    const enMatches = cleaned.match(/[A-Za-z][A-Za-z0-9_+-]{1,23}/g);
    if (enMatches) {
      for (const match of enMatches) {
        const lower = match.toLowerCase();
        if (lower.length < 2 || EN_STOPWORDS.has(lower) || isRepeatedChar(lower)) continue;
        bump(lower);
      }
    }

    // 2. 中文连续片段：按虚字切分语义块后提取 2~4 字候选词
    const zhChunks = cleaned.match(/[\u4e00-\u9fff]{2,}/g);
    if (zhChunks) {
      for (const chunk of zhChunks) {
        // 先用强停用边界字将长句切成更自然的短语块，避免跨虚字拼接伪词。
        const subChunks = chunk.split(
          /[的了着过在是有和与跟就都也还很太真挺最更再才又把被让给向从对到去来说看听想要能会得地不没别我你他她它这那哪啥谁吗呢吧啊呀啦哦嗯嘛哈嘿哇哟呐咯]+/,
        );
        for (const sub of subChunks) {
          if (sub.length < 2) continue;
          if (sub.length <= 4) {
            if (isValidZhPhrase(sub)) bump(sub);
            // 若 3-4 字块同时存在有意义 2 字子词也记频次，后续由子串合并规则择优保留。
            if (sub.length >= 3) {
              for (let i = 0; i + 2 <= sub.length; i++) {
                const bi = sub.slice(i, i + 2);
                if (isValidZhPhrase(bi)) bump(bi);
              }
            }
          } else {
            // 较长实词串滑动提取 2/3/4-gram（上限每块前 24 字防异常刷屏长串 O(N) 放大）
            const capped = sub.slice(0, 24);
            for (let len = 2; len <= 4; len++) {
              for (let i = 0; i + len <= capped.length; i++) {
                const gram = capped.slice(i, i + len);
                if (isValidZhPhrase(gram)) bump(gram);
              }
            }
          }
        }
      }
    }
  }

  if (counts.size === 0) return [];

  // 小样本（如少于 6 条消息）允许频次 >= 1，大样本优先要求至少出现 2 次避免一次性噪声
  const minCount = texts.length >= 8 ? 2 : 1;
  let candidates = [...counts.entries()]
    .filter(([, count]) => count >= minCount)
    .map(([word, count]) => ({
      word,
      count,
      df: docFreq.get(word) ?? count,
      isZh: /[\u4e00-\u9fff]/.test(word),
    }));

  if (candidates.length === 0 && minCount > 1) {
    candidates = [...counts.entries()].map(([word, count]) => ({
      word,
      count,
      df: docFreq.get(word) ?? count,
      isZh: /[\u4e00-\u9fff]/.test(word),
    }));
  }

  // 排序：综合频次与跨消息出现度，长词在同频时优先，方便下游抑制被包含的短碎片。
  candidates.sort((a, b) => {
    const scoreA =
      a.count * 0.65 + a.df * 0.35 + (a.isZh ? Math.min(a.word.length, 4) * 0.12 : 0.15);
    const scoreB =
      b.count * 0.65 + b.df * 0.35 + (b.isZh ? Math.min(b.word.length, 4) * 0.12 : 0.15);
    return scoreB - scoreA || b.word.length - a.word.length || a.word.localeCompare(b.word, 'zh');
  });

  // 子串去冗余：如果「机器学习」出现 5 次，「机器」出现 5 次且几乎全部来自「机器学习」，保留「机器学习」剔除碎片。
  const selected: Array<{ word: string; count: number }> = [];
  for (const cand of candidates) {
    let shadowed = false;
    for (const kept of selected) {
      if (kept.word.length > cand.word.length && kept.word.includes(cand.word)) {
        if (cand.count <= kept.count * 1.25) {
          shadowed = true;
          break;
        }
      }
      if (cand.word.length > kept.word.length && cand.word.includes(kept.word)) {
        if (kept.count <= cand.count * 1.15) {
          // 当前更长短语几乎完全解释了已选短词，跳过重复叠加
          shadowed = true;
          break;
        }
      }
    }
    if (shadowed) continue;
    selected.push({ word: cand.word, count: cand.count });
    if (selected.length >= limit) break;
  }

  const maxCount = Math.max(1, selected[0]?.count ?? 1);
  return selected.map((item) => ({
    word: item.word,
    count: item.count,
    weight: Number((item.count / maxCount).toFixed(3)),
  }));
}
