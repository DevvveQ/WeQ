/**
 * 给 streamdown 注入的代码高亮插件（shiki，纯 JS 引擎）。
 *
 * 为什么要自建：streamdown 自身不带高亮引擎——它只暴露一个 `plugins.code` 插件位
 * （类型 CodeHighlighterPlugin），不注入就把代码块渲染成纯文本。所以要有语法高亮，
 * 必须自己建一个 shiki highlighter 并塞给 `<Streamdown plugins={{ code }} />`。
 *
 * 为什么用 JS 引擎（而非 shiki 默认的 oniguruma WASM）：本应用的 CSP 是
 * `script-src 'self'`（见 renderer/index.html），没有 `wasm-unsafe-eval`——WASM 会被
 * 直接拦下，代码块在运行时报错/不上色。shiki 的 createJavaScriptRegexEngine 是纯 JS
 * 正则实现，不碰 WebAssembly，天然绕开这条 CSP，且不必放宽应用的脚本安全边界。
 *
 * 性能优化：
 * - 内容键 LRU 缓存：重复渲染已定稿代码块零重算。
 * - 已完成行前缀 + `grammarState` 增量高亮：流式输出追加新行时只 tokenize 增量部分。
 * - 流式节流：在节流窗口内复用已完成行高亮，尾行先原文显示，窗口结束再增量补色。
 */

import type { GrammarState, HighlighterCore, LanguageInput, ThemedToken } from 'shiki/core';
import type {
  BundledLanguage,
  CodeHighlighterPlugin,
  HighlightOptions,
  ThemeInput,
} from 'streamdown';

/**
 * 常用语言按需加载表（不导入全量 `shiki/langs`，避免把 260+ 种冷门语法打进桌面与 Web 包；
 * 未列出的语言在 `normalizeLang` 中优雅回退到 `text`）。
 */
const LANGUAGE_LOADERS: Record<string, () => Promise<{ default: LanguageInput }>> = {
  javascript: () => import('shiki/langs/javascript.mjs'),
  typescript: () => import('shiki/langs/typescript.mjs'),
  jsx: () => import('shiki/langs/jsx.mjs'),
  tsx: () => import('shiki/langs/tsx.mjs'),
  html: () => import('shiki/langs/html.mjs'),
  css: () => import('shiki/langs/css.mjs'),
  scss: () => import('shiki/langs/scss.mjs'),
  vue: () => import('shiki/langs/vue.mjs'),
  svelte: () => import('shiki/langs/svelte.mjs'),
  graphql: () => import('shiki/langs/graphql.mjs'),
  json: () => import('shiki/langs/json.mjs'),
  jsonc: () => import('shiki/langs/jsonc.mjs'),
  yaml: () => import('shiki/langs/yaml.mjs'),
  toml: () => import('shiki/langs/toml.mjs'),
  xml: () => import('shiki/langs/xml.mjs'),
  ini: () => import('shiki/langs/ini.mjs'),
  csv: () => import('shiki/langs/csv.mjs'),
  dotenv: () => import('shiki/langs/dotenv.mjs'),
  markdown: () => import('shiki/langs/markdown.mjs'),
  diff: () => import('shiki/langs/diff.mjs'),
  regex: () => import('shiki/langs/regex.mjs'),
  latex: () => import('shiki/langs/latex.mjs'),
  http: () => import('shiki/langs/http.mjs'),
  bash: () => import('shiki/langs/bash.mjs'),
  powershell: () => import('shiki/langs/powershell.mjs'),
  bat: () => import('shiki/langs/bat.mjs'),
  docker: () => import('shiki/langs/docker.mjs'),
  makefile: () => import('shiki/langs/makefile.mjs'),
  cmake: () => import('shiki/langs/cmake.mjs'),
  nginx: () => import('shiki/langs/nginx.mjs'),
  python: () => import('shiki/langs/python.mjs'),
  java: () => import('shiki/langs/java.mjs'),
  c: () => import('shiki/langs/c.mjs'),
  cpp: () => import('shiki/langs/cpp.mjs'),
  csharp: () => import('shiki/langs/csharp.mjs'),
  go: () => import('shiki/langs/go.mjs'),
  rust: () => import('shiki/langs/rust.mjs'),
  kotlin: () => import('shiki/langs/kotlin.mjs'),
  swift: () => import('shiki/langs/swift.mjs'),
  php: () => import('shiki/langs/php.mjs'),
  ruby: () => import('shiki/langs/ruby.mjs'),
  dart: () => import('shiki/langs/dart.mjs'),
  lua: () => import('shiki/langs/lua.mjs'),
  'objective-c': () => import('shiki/langs/objective-c.mjs'),
  sql: () => import('shiki/langs/sql.mjs'),
  protobuf: () => import('shiki/langs/protobuf.mjs'),
};

const SUPPORTED_LANGUAGE_LIST = Object.keys(LANGUAGE_LOADERS) as BundledLanguage[];

type HighlightResult = NonNullable<ReturnType<CodeHighlighterPlugin['highlight']>>;

/** 与 streamdown 默认一致的双主题：明/暗各一，随 .dark(data-theme) 切换。 */
const LIGHT_THEME = 'github-light';
const DARK_THEME = 'github-dark';
const THEMES: [ThemeInput, ThemeInput] = [LIGHT_THEME, DARK_THEME];

const MAX_CACHE_ENTRIES = 256;
const MAX_CACHE_CHARS = 2 * 1024 * 1024;
const MAX_CACHEABLE_CODE_CHARS = 256 * 1024;
const MAX_PREFIX_ENTRIES = 16;
const DEFAULT_STREAMING_THROTTLE_MS = 60;

/** highlighter 单例：异步构建（promise）+ 建好后的同步句柄（codeToTokens 本身是同步的）。 */
let highlighterPromise: Promise<HighlighterCore> | null = null;
let highlighter: HighlighterCore | null = null;
/** 已成功加载语法的语言集（含归一后的名字）。 */
const loadedLangs = new Set<string>();
/** 正在加载中的语言 → 其 Promise，避免同一语言重复触发 import。 */
const loadingLangs = new Map<string, Promise<void>>();

/** shiki 已内置、无需加载语法的伪语言。 */
const PLAINTEXT_LANGS = new Set(['text', 'txt', 'plaintext', 'ansi', '']);

/** 常见别名 → shiki 的规范语言名（覆盖模型最爱输出的那些 fence 标签）。 */
const LANG_ALIASES: Record<string, string> = {
  js: 'javascript',
  ts: 'typescript',
  py: 'python',
  rb: 'ruby',
  sh: 'bash',
  shell: 'bash',
  zsh: 'bash',
  yml: 'yaml',
  md: 'markdown',
  'c++': 'cpp',
  'c#': 'csharp',
  cs: 'csharp',
  golang: 'go',
  rs: 'rust',
  kt: 'kotlin',
  proto: 'protobuf',
  dockerfile: 'docker',
  batch: 'bat',
  cmd: 'bat',
  ps1: 'powershell',
  pwsh: 'powershell',
  objc: 'objective-c',
  tex: 'latex',
};

type CachedHighlightEntry = { result: HighlightResult; chars: number };
const highlightCache = new Map<string, CachedHighlightEntry>();
let highlightCacheChars = 0;

type CompletedPrefixEntry = {
  lang: string;
  /** 始终以 `\n` 结尾，代表已完成的 `0..k-1` 行。 */
  prefix: string;
  tokens: ThemedToken[][];
  grammarState?: GrammarState;
  bg?: string;
  fg?: string;
  rootStyle?: string | false;
};
const prefixCache: CompletedPrefixEntry[] = [];

function cacheKey(lang: string, code: string): string {
  return `${lang}\0${code}`;
}

function readCachedHighlight(key: string): HighlightResult | undefined {
  const entry = highlightCache.get(key);
  if (!entry) return undefined;
  highlightCache.delete(key);
  highlightCache.set(key, entry);
  return entry.result;
}

function rememberCachedHighlight(key: string, chars: number, result: HighlightResult): void {
  if (chars <= 0 || chars > MAX_CACHEABLE_CODE_CHARS) return;
  const previous = highlightCache.get(key);
  if (previous) {
    highlightCacheChars -= previous.chars;
    highlightCache.delete(key);
  }
  while (
    highlightCache.size >= MAX_CACHE_ENTRIES ||
    highlightCacheChars + chars > MAX_CACHE_CHARS
  ) {
    const oldest = highlightCache.keys().next().value;
    if (oldest === undefined) break;
    highlightCacheChars -= highlightCache.get(oldest)?.chars ?? 0;
    highlightCache.delete(oldest);
  }
  highlightCache.set(key, { result, chars });
  highlightCacheChars += chars;
}

function findBestPrefixEntry(
  lang: string,
  completedPrefix: string,
): CompletedPrefixEntry | undefined {
  if (!completedPrefix) return undefined;
  let best: CompletedPrefixEntry | undefined;
  for (let i = prefixCache.length - 1; i >= 0; i--) {
    const entry = prefixCache[i]!;
    if (entry.lang !== lang) continue;
    if (entry.prefix.length > completedPrefix.length) continue;
    if (!completedPrefix.startsWith(entry.prefix)) continue;
    if (!best || entry.prefix.length > best.prefix.length) best = entry;
  }
  return best;
}

function rememberPrefixEntry(entry: CompletedPrefixEntry): void {
  if (entry.prefix.length > MAX_CACHEABLE_CODE_CHARS) return;
  const existing = prefixCache.findIndex(
    (item) => item.lang === entry.lang && item.prefix === entry.prefix,
  );
  if (existing >= 0) prefixCache.splice(existing, 1);
  prefixCache.push(entry);
  if (prefixCache.length > MAX_PREFIX_ENTRIES) {
    prefixCache.splice(0, prefixCache.length - MAX_PREFIX_ENTRIES);
  }
}

/** 仅用于测试重置内存高亮缓存。 */
export function clearShikiHighlightCache(): void {
  highlightCache.clear();
  highlightCacheChars = 0;
  prefixCache.length = 0;
}

/** 把 fence 上的语言标签归一到 shiki 认识的名字；非法/未知统一回退到 text。 */
function normalizeLang(raw: string): string {
  const lower = (raw || '').trim().toLowerCase();
  if (PLAINTEXT_LANGS.has(lower)) return 'text';
  const aliased = LANG_ALIASES[lower] ?? lower;
  // 只有确实存在于常用语言白名单里的才尝试加载，否则当纯文本（避免 import 报错）。
  return Object.hasOwn(LANGUAGE_LOADERS, aliased) ? aliased : 'text';
}

/** 惰性拿到 highlighter 单例（纯 JS 引擎 + 预载双主题，不含任何语言语法）。 */
function getHighlighter(): Promise<HighlighterCore> {
  if (!highlighterPromise) {
    highlighterPromise = Promise.all([
      import('shiki/core'),
      import('shiki/engine/javascript'),
      import('shiki/themes/github-light.mjs'),
      import('shiki/themes/github-dark.mjs'),
    ])
      .then(([{ createHighlighterCore }, { createJavaScriptRegexEngine }, light, dark]) =>
        createHighlighterCore({
          themes: [light.default, dark.default],
          langs: [],
          // 纯 JS 正则引擎：不加载 onig.wasm，规避 CSP `script-src 'self'`。
          engine: createJavaScriptRegexEngine(),
        }),
      )
      .then((hl) => {
        highlighter = hl;
        return hl;
      });
  }
  return highlighterPromise;
}

/**
 * 确保某语言的语法已加载。就绪返回 true（可同步高亮）；未就绪触发后台加载、返回 false，
 * 加载完成后调用 onReady（用来让 streamdown 重新高亮该代码块）。
 */
function ensureLang(lang: string, onReady: () => void): boolean {
  if (lang === 'text' || loadedLangs.has(lang)) return true;
  if (!loadingLangs.has(lang)) {
    const p = (async () => {
      try {
        const hl = await getHighlighter();
        const loader = Object.hasOwn(LANGUAGE_LOADERS, lang) ? LANGUAGE_LOADERS[lang] : undefined;
        if (loader) {
          const mod = await loader();
          await hl.loadLanguage(mod.default);
        }
        loadedLangs.add(lang);
      } catch {
        // 加载失败（罕见）：标记为已处理，之后按纯文本渲染，别卡在 loading。
        loadedLangs.add(lang);
      } finally {
        loadingLangs.delete(lang);
      }
    })();
    loadingLangs.set(lang, p);
  }
  void loadingLangs.get(lang)?.then(onReady);
  return false;
}

/** 加载期间也返回逐行原文，不能用空 token 代替正文。 */
function plainResult(code: string): HighlightResult {
  return { tokens: code.split('\n').map((content) => [{ content }]) };
}

function tokenizeCode(hl: HighlighterCore, lang: string, code: string): HighlightResult {
  const key = cacheKey(lang, code);
  const cached = readCachedHighlight(key);
  if (cached) return cached;

  const shikiLang = lang === 'text' ? 'text' : (lang as BundledLanguage);
  const baseOptions = {
    lang: shikiLang,
    themes: { light: LIGHT_THEME, dark: DARK_THEME },
    defaultColor: false as const, // 输出 --shiki-light/--shiki-dark 变量，交给 dark: 工具类切换。
  };

  const lastNl = code.lastIndexOf('\n');
  let output: HighlightResult;

  if (lastNl >= 0 && lang !== 'text') {
    const completedPrefix = code.slice(0, lastNl + 1);
    const tail = code.slice(lastNl + 1);
    const best = findBestPrefixEntry(lang, completedPrefix);
    let prefixEntry: CompletedPrefixEntry;

    if (best && best.prefix === completedPrefix) {
      prefixEntry = best;
    } else if (best?.grammarState && completedPrefix.length > best.prefix.length) {
      const deltaBody = completedPrefix.slice(best.prefix.length, -1);
      const deltaResult = hl.codeToTokens(deltaBody, {
        ...baseOptions,
        grammarState: best.grammarState,
      });
      const nextState = hl.getLastGrammarState(deltaResult.tokens);
      prefixEntry = {
        lang,
        prefix: completedPrefix,
        tokens: [...best.tokens, ...deltaResult.tokens],
        grammarState: nextState,
        bg: deltaResult.bg ?? best.bg,
        fg: deltaResult.fg ?? best.fg,
        rootStyle: deltaResult.rootStyle ?? best.rootStyle,
      };
      rememberPrefixEntry(prefixEntry);
    } else {
      const prefixBody = completedPrefix.slice(0, -1);
      const prefixResult = hl.codeToTokens(prefixBody, baseOptions);
      const nextState = hl.getLastGrammarState(prefixResult.tokens);
      prefixEntry = {
        lang,
        prefix: completedPrefix,
        tokens: prefixResult.tokens,
        grammarState: nextState,
        bg: prefixResult.bg,
        fg: prefixResult.fg,
        rootStyle: prefixResult.rootStyle,
      };
      rememberPrefixEntry(prefixEntry);
    }

    if (tail.length === 0) {
      output = {
        tokens: [...prefixEntry.tokens, []],
        bg: prefixEntry.bg,
        fg: prefixEntry.fg,
        rootStyle: prefixEntry.rootStyle,
      };
    } else if (prefixEntry.grammarState) {
      const tailResult = hl.codeToTokens(tail, {
        ...baseOptions,
        grammarState: prefixEntry.grammarState,
      });
      output = {
        tokens: [...prefixEntry.tokens, ...tailResult.tokens],
        bg: tailResult.bg ?? prefixEntry.bg,
        fg: tailResult.fg ?? prefixEntry.fg,
        rootStyle: tailResult.rootStyle ?? prefixEntry.rootStyle,
      };
    } else {
      const fullResult = hl.codeToTokens(code, baseOptions);
      output = {
        tokens: fullResult.tokens,
        bg: fullResult.bg,
        fg: fullResult.fg,
        rootStyle: fullResult.rootStyle,
      };
    }
  } else {
    const result = hl.codeToTokens(code, baseOptions);
    output = {
      tokens: result.tokens,
      bg: result.bg,
      fg: result.fg,
      rootStyle: result.rootStyle,
    };
  }

  rememberCachedHighlight(key, code.length, output);
  return output;
}

/**
 * 节流窗口内拼接「已完成行高亮 + 未完成尾行纯文本」，避免 LLM 逐 token 同步重算。
 */
function previewWithCompletedPrefix(lang: string, code: string): HighlightResult {
  const lastNl = code.lastIndexOf('\n');
  if (lastNl < 0) return plainResult(code);
  const completedPrefix = code.slice(0, lastNl + 1);
  const best = findBestPrefixEntry(lang, completedPrefix);
  if (!best) return plainResult(code);
  const remainder = code.slice(best.prefix.length);
  const tailLines = remainder.split('\n').map((content) => (content ? [{ content }] : []));
  return {
    tokens: [...best.tokens, ...tailLines],
    bg: best.bg,
    fg: best.fg,
    rootStyle: best.rootStyle,
  };
}

/**
 * 核心高亮：主题+语言就绪则同步返回 shiki 结果，否则先返回原文并在就绪后经 callback 回填。
 * 抽成独立函数（而非插件对象方法）以便未就绪时的 callback 稳定地自引用。
 */
function doHighlight(
  options: HighlightOptions,
  callback?: (result: HighlightResult) => void,
): HighlightResult {
  const lang = normalizeLang(options.language);
  const cached = readCachedHighlight(cacheKey(lang, options.code));
  if (cached) return cached;

  // highlighter 实例还没建好：建好后重新触发一次高亮。
  if (!highlighter) {
    void getHighlighter()
      .then(() => {
        const result = doHighlight(options, callback);
        if (result) callback?.(result);
      })
      .catch(() => callback?.(plainResult(options.code)));
    return plainResult(options.code);
  }

  // 语言语法未就绪：加载完再回填。
  if (!ensureLang(lang, () => callback?.(doHighlight(options) ?? plainResult(options.code)))) {
    return plainResult(options.code);
  }

  // 主题与语言都就绪：同步 tokenize（命中前缀缓存时只计算增量行）。
  try {
    return tokenizeCode(highlighter, lang, options.code);
  } catch {
    return plainResult(options.code);
  }
}

export interface StreamingShikiHighlighter extends CodeHighlighterPlugin {
  /** 取消挂起的流式节流定时器（组件卸载或退出流式模式时调用）。 */
  dispose(): void;
}

/**
 * 流式消息专用代码高亮包装：
 * - 命中缓存直接同步返回；
 * - 距离上次 tokenize 未满节流间隔且带 callback 时，立即复用已完成行高亮 + 原文尾行，
 *   并在窗口结束时异步补齐当前块的高亮。
 */
export function createStreamingShikiHighlighter(
  throttleMs = DEFAULT_STREAMING_THROTTLE_MS,
): StreamingShikiHighlighter {
  let lastTokenizeAt = -Infinity;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pending = new Map<
    string,
    { options: HighlightOptions; callbacks: Set<(result: HighlightResult) => void> }
  >();

  const flush = () => {
    timer = undefined;
    if (!pending.size) return;
    const batch = [...pending.values()];
    pending.clear();
    lastTokenizeAt = performance.now();
    for (const entry of batch) {
      const result = doHighlight(entry.options);
      for (const cb of entry.callbacks) cb(result);
    }
  };

  const dispose = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    pending.clear();
  };

  return {
    name: 'shiki',
    type: 'code-highlighter',
    getThemes: () => THEMES,
    getSupportedLanguages: () => SUPPORTED_LANGUAGE_LIST,
    supportsLanguage: () => true,
    dispose,
    highlight(options, callback) {
      const lang = normalizeLang(options.language);
      const key = cacheKey(lang, options.code);
      const cached = readCachedHighlight(key);
      if (cached) return cached;

      if (!highlighter || !loadedLangs.has(lang)) {
        return doHighlight(options, callback);
      }

      const now = performance.now();
      const elapsed = now - lastTokenizeAt;
      if (callback && throttleMs > 0 && elapsed < throttleMs) {
        let slot = pending.get(key);
        if (!slot) {
          slot = { options, callbacks: new Set() };
          pending.set(key, slot);
        }
        slot.callbacks.add(callback);
        if (timer === undefined) {
          const remaining = Math.max(1, throttleMs - elapsed);
          timer = setTimeout(flush, remaining);
        }
        return previewWithCompletedPrefix(lang, options.code);
      }

      lastTokenizeAt = now;
      return doHighlight(options, callback);
    },
  };
}

export type ShikiCodeHighlighterPlugin = CodeHighlighterPlugin & {
  createStreaming?: (throttleMs?: number) => StreamingShikiHighlighter;
};

/**
 * streamdown 的代码高亮插件（shiki / JS 引擎）。
 * 传给 `<Streamdown plugins={{ code: shikiCodeHighlighter }} />`。
 */
export const shikiCodeHighlighter: ShikiCodeHighlighterPlugin = {
  name: 'shiki',
  type: 'code-highlighter',
  getThemes: () => THEMES,
  getSupportedLanguages: () => SUPPORTED_LANGUAGE_LIST,
  supportsLanguage: () => true, // 未知语言在 highlight 内部回退到 text，不在此拦。
  highlight: doHighlight,
  createStreaming: createStreamingShikiHighlighter,
};
