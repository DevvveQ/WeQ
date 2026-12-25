/**
 * 抓 QQ 官方的「关联词库」（输入框关键词联想梗图用的词表），有更新就替换
 * `resources/meme-suggest/words.json`，并记录来源到 `source.json`。
 *
 * 数据源是 WeQ 前端实际会去拉的那个 CDN 路径：
 *
 *   https://wa.qq.com/qgif-web-permanent/associate-words/<YYYYMMDD>_lianxiangciku.zip
 *
 * 压缩包结构（2026-12 实测）：`<YYYYMMDD>_lianxiangciku/words.json`，与
 * `resources/meme-suggest/words.json` 同构（`{ version, words[] }`）。
 *
 * **文件名日期 ≠ 发布节奏**：官方不是天天发，2026 全年 346 天里只有 17 天能
 * 下到文件；而且存在回填——`20260327` 的 `Last-Modified` 是 03-31，即某天
 * 上传的可能是几天前命名的文件。所以默认从昨天往前回看 7 天，而不是只看当天。
 *
 * **版本号不能用来判断新旧**：实测 2026 全年 17 个包 `version` 全是
 * `1.0.198`，只有词条数在涨（17,028 → 17,273）。所以判新用「文件名日期比
 * `source.json` 里记录的 `sourceDate` 新」，不用 `version` 字段。
 *
 * **官方包偶尔是坏 JSON**：实测 `20260203`、`20260521`、`20260615`、
 * `20260702`、`20260706` 这几个缺少逗号（一行末尾没写 `,`），直接
 * `JSON.parse` 会失败。这里先按容错方式提取词条，再序列化成本 repo 统一的
 * 2 空格缩进格式重新写盘——这样即使上游坏了，本地文件也一定是合法 JSON。
 *
 * 用法：
 *   pnpm words:refresh            # 探测 + 打印结果，不落盘
 *   pnpm words:refresh --write    # 有更新时落盘
 *   pnpm words:refresh --check    # 本地落后于已发布的最新日期则退出码 1
 *   pnpm words:refresh --days 30  # 回看窗口（默认 7）
 *   pnpm words:refresh --date 20261015  # 只测某一天
 */

import http from 'node:http';
import https from 'node:https';
import { inflateRawSync } from 'node:zlib';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const RESOURCE_DIR = join(ROOT, 'resources', 'meme-suggest');
const WORDS_FILE = join(RESOURCE_DIR, 'words.json');
const SOURCE_FILE = join(RESOURCE_DIR, 'source.json');

/** 默认回看天数：覆盖「今天发的是前几天命名的文件」这种回填。 */
const DEFAULT_LOOKBACK_DAYS = 7;
const TIMEOUT_MS = 30_000;
const FETCH_MAX_ATTEMPTS = 3;
const FETCH_RETRY_DELAYS_MS = [1500, 3500];
const MAX_REDIRECTS = 3;
const MAX_CONSECUTIVE_NETWORK_ERRORS = 2;
const RETRYABLE_HTTP_STATUS = new Set([408, 429, 500, 502, 503, 504]);
const USER_AGENT = 'WeQ-words-watch/1.0 (+https://github.com/DevvveQ/WeQ)';

/** CDN 上的 zip 地址。`date` 是 `YYYYMMDD`。 */
export function wordsZipUrl(date) {
  return `https://wa.qq.com/qgif-web-permanent/associate-words/${date}_lianxiangciku.zip`;
}

/** `YYYY-MM-DD` → `YYYYMMDD`（按 UTC 切日，避开 runner 时区）。 */
export function dateKey(date) {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${y}${m}${d}`;
}

/**
 * 从 `today` 往前（含今天）逐日列出待探测的日期，新的在前。
 *
 * 先探新日期：回看窗口里若有多天都有包，取最新的那一天即可——旧包没有意义，
 * 词表只会累积。
 */
export function candidateDates(today, days = DEFAULT_LOOKBACK_DAYS) {
  const out = [];
  for (let i = 0; i < days; i += 1) {
    out.push(dateKey(new Date(today.getTime() - i * 24 * 60 * 60 * 1000)));
  }
  return out;
}

/**
 * 容错解析官方 `words.json`。
 *
 * 正常情况直接 `JSON.parse`；官方偶尔少写逗号（见文件头注释），退化成逐行
 * 提取 `words` 数组里的字符串。两条路径都会校验 `words` 非空且全是字符串，
 * 否则抛错——宁可这一轮跳过，也不写坏文件。
 */
export function parseWordsJson(raw) {
  let version = null;
  let words = null;
  try {
    const parsed = JSON.parse(raw);
    version = typeof parsed?.version === 'string' ? parsed.version : null;
    if (Array.isArray(parsed?.words)) words = parsed.words;
  } catch {
    // 走容错路径。
  }
  if (!words) {
    const versionMatch = raw.match(/"version"\s*:\s*"([^"]*)"/);
    version = versionMatch ? versionMatch[1] : null;
    // 只解析 `"words": [` 之后的区间：整段扫描会把 `"version"` / `"words"`
    // 这两个键名也当成词条。
    const start = raw.search(/"words"\s*:\s*\[/);
    if (start >= 0) {
      const body = raw.slice(raw.indexOf('[', start));
      words = [...body.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((match) =>
        // 词条里的转义（实测没有，但宁可解一次也不要写进字面反斜杠）。
        JSON.parse(`"${match[1]}"`),
      );
    }
  }
  if (!Array.isArray(words)) throw new Error('词库解析结果为空');
  const clean = words.filter((word) => typeof word === 'string');
  if (!clean.length) throw new Error('词库解析结果为空');
  if (clean.length !== words.length) throw new Error('词库里有非字符串词条');
  return { version, words: clean };
}

/** 本地 `words.json` 的统一序列化：2 空格缩进 + 末尾换行（与仓库现状一致）。 */
export function serializeWords(version, words) {
  return `${JSON.stringify({ version, words }, null, 2)}\n`;
}

/**
 * 从 zip 里取出 `words.json`。zip 本身带压缩，用 `inflateRawSync` 解。
 *
 * 只支持 stored(0) / deflate(8) 两种方法——官方包只有 deflate。文件名大小写
 * 与所在目录不固定（有时在 `<日期>_lianxiangciku/` 下，有时在根），按后缀匹配。
 */
export function extractWordsFromZip(buffer) {
  const EOCD_SIG = 0x06054b50;
  let eocd = -1;
  for (let i = buffer.length - 22; i >= 0 && i > buffer.length - 66_000; i -= 1) {
    if (buffer.readUInt32LE(i) === EOCD_SIG) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('不是合法的 zip（找不到 EOCD）');

  const entryCount = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16);
  const CD_SIG = 0x02014b50;

  for (let i = 0; i < entryCount; i += 1) {
    if (buffer.readUInt32LE(offset) !== CD_SIG) throw new Error('zip 中央目录损坏');
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const uncompressedSize = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    offset += 46 + nameLength + extraLength + commentLength;

    // `__MACOSX/` 里是资源派生文件，跳过。
    if (!/(^|\/)words\.json$/i.test(name) || name.startsWith('__MACOSX/')) continue;

    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const data = buffer.subarray(dataStart, dataStart + compressedSize);

    let raw;
    if (method === 0) raw = data;
    else if (method === 8) raw = inflateRawSync(data);
    else throw new Error(`不支持的 zip 压缩方法 ${method}（${name}）`);
    if (raw.length !== uncompressedSize) {
      throw new Error(`解压长度不符：${raw.length} != ${uncompressedSize}`);
    }
    return raw.toString('utf8');
  }
  throw new Error('zip 里没有 words.json');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function formatNetworkError(error) {
  if (!error) return 'unknown network error';
  const cause = error.cause && typeof error.cause === 'object' ? error.cause : null;
  const code = error.code || cause?.code;
  const msg = cause?.message || error.message || String(error);
  return code && !msg.includes(code) ? `${code}: ${msg}` : msg;
}

/**
 * 单次 HTTP(S) GET。使用 `node:https` 而非 `fetch`（undici 默认 10s 建连超时，
 * `AbortSignal.timeout` 无法延长，海外 runner 连腾讯 CDN 容易直接 `fetch failed`）。
 */
function requestBufferOnce(url, { timeoutMs = TIMEOUT_MS, family, redirects = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const transport = parsed.protocol === 'http:' ? http : https;
    const req = transport.get(
      parsed,
      {
        headers: { 'user-agent': USER_AGENT },
        timeout: timeoutMs,
        ...(family ? { family } : {}),
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const location = res.headers.location;
        if (location && status >= 300 && status < 400 && redirects < MAX_REDIRECTS) {
          res.resume();
          const nextUrl = new URL(location, parsed).toString();
          resolve(requestBufferOnce(nextUrl, { timeoutMs, family, redirects: redirects + 1 }));
          return;
        }
        if (status === 404) {
          res.resume();
          resolve({ status: 404 });
          return;
        }
        if (status < 200 || status >= 300) {
          res.resume();
          resolve({ status, error: `HTTP ${status}` });
          return;
        }
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const buffer = Buffer.concat(chunks);
          resolve({
            status,
            buffer,
            lastModified: res.headers['last-modified'] ?? null,
            contentLength: Number(res.headers['content-length'] ?? 0) || null,
          });
        });
        res.on('error', reject);
      },
    );
    req.on('timeout', () => {
      const err = new Error(`request timeout after ${timeoutMs}ms`);
      err.code = 'ETIMEDOUT';
      req.destroy(err);
    });
    req.on('error', reject);
  });
}

/**
 * 带重试与 IPv4 回退的下载。网络/超时/5xx 重试；404 不重试；
 * 最终仍失败时返回 `{ status: 0, error, networkError: true }` 而不是直接抛异常。
 */
export async function fetchZip(
  url,
  {
    maxAttempts = FETCH_MAX_ATTEMPTS,
    retryDelaysMs = FETCH_RETRY_DELAYS_MS,
    timeoutMs = TIMEOUT_MS,
    requestOnce = requestBufferOnce,
    wait = sleep,
  } = {},
) {
  let lastResult = { status: 0, error: 'unknown network error', networkError: true };
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    // 第 1 次按系统默认（双栈），重试时强制 IPv4，规避海外 runner 到腾讯 CDN 的 IPv6 黑洞。
    const family = attempt >= 2 ? 4 : undefined;
    try {
      const res = await requestOnce(url, { timeoutMs, family });
      if (res.status === 404) return res;
      if (!res.error) return res;
      lastResult = { ...res, networkError: RETRYABLE_HTTP_STATUS.has(res.status) };
      if (!RETRYABLE_HTTP_STATUS.has(res.status)) return lastResult;
    } catch (error) {
      lastResult = {
        status: 0,
        error: formatNetworkError(error),
        networkError: true,
      };
    }
    if (attempt < maxAttempts) {
      const delay = retryDelaysMs[Math.min(attempt - 1, retryDelaysMs.length - 1)] ?? 1500;
      await wait(delay);
    }
  }
  return lastResult;
}

/**
 * 按日期顺序（新到旧）探测最新词库包。
 * 连续多次网络失败说明上游/链路当前不可达，提前短路，避免把所有日期都卡满超时。
 */
export async function probeLatestZip(
  dates,
  fetchFn = fetchZip,
  { maxConsecutiveNetworkErrors = MAX_CONSECUTIVE_NETWORK_ERRORS } = {},
) {
  let hit = null;
  const notFound = [];
  const errors = [];
  let consecutiveNetworkErrors = 0;
  let shortCircuited = false;

  for (const date of dates) {
    const url = wordsZipUrl(date);
    const res = await fetchFn(url, date);
    if (res.status === 404) {
      notFound.push(date);
      consecutiveNetworkErrors = 0;
      continue;
    }
    if (res.error) {
      errors.push(`${date}(${res.error})`);
      if (res.networkError) {
        consecutiveNetworkErrors += 1;
        if (consecutiveNetworkErrors >= maxConsecutiveNetworkErrors) {
          shortCircuited = true;
          break;
        }
      } else {
        consecutiveNetworkErrors = 0;
      }
      continue;
    }
    hit = { date, url, res };
    break;
  }

  return {
    hit,
    notFound,
    errors,
    shortCircuited,
    allNetworkFailed: !hit && notFound.length === 0 && errors.length > 0,
  };
}

function readJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, 'utf-8'));
  } catch {
    return fallback;
  }
}

async function main() {
  const args = process.argv.slice(2);
  const write = args.includes('--write');
  const check = args.includes('--check');
  const daysIndex = args.indexOf('--days');
  const days =
    daysIndex >= 0 ? Number.parseInt(args[daysIndex + 1] ?? '', 10) : DEFAULT_LOOKBACK_DAYS;
  const dateIndex = args.indexOf('--date');
  const explicitDate = dateIndex >= 0 ? args[dateIndex + 1] : undefined;
  // 首次建立 `source.json` 时用：把指定日期当成已记录的日期，直接落盘。
  const adopt = args.includes('--adopt');

  const previousSource = readJson(SOURCE_FILE, null);
  const previousDate =
    typeof previousSource?.sourceDate === 'string' ? previousSource.sourceDate : null;
  const localWords = readJson(WORDS_FILE, null);

  const candidates = explicitDate ? [explicitDate] : candidateDates(new Date(), days);
  // 比本地记录更新的日期才有意义；`--date` / `--adopt` 是手动操作，不过滤。
  const probed =
    explicitDate || adopt
      ? candidates
      : candidates.filter((date) => !previousDate || date > previousDate);

  if (!probed.length) {
    console.log(`本地已是最新（sourceDate=${previousDate ?? '未记录'}），窗口内没有更新的日期。`);
    setOutputs({ changed: false, date: previousDate, reason: 'up-to-date' });
    return;
  }

  console.log(`探测 ${probed.length} 天：${probed.join(' / ')}`);

  const probe = await probeLatestZip(probed);
  const { hit, notFound, errors, shortCircuited, allNetworkFailed } = probe;

  if (hit) {
    console.log(
      `✓ ${hit.date} ${hit.res.contentLength ?? hit.res.buffer.length}B${hit.res.lastModified ? ` (${hit.res.lastModified})` : ''}`,
    );
  }

  if (!hit) {
    if (allNetworkFailed) {
      const detail = `${errors.join(' / ')}${shortCircuited ? '（连续网络失败，已提前终止本轮探测）' : ''}`;
      const message = `上游词库网络不可达，本轮跳过：${detail}`;
      if (process.env.GITHUB_ACTIONS === 'true') {
        console.log(`::warning::${message}`);
      } else {
        console.warn(message);
      }
      setOutputs({ changed: false, date: previousDate ?? '', reason: 'network-error' });
      if (check) {
        console.error('\n无法连接上游词库，--check 校验失败。');
        process.exit(1);
      }
      return;
    }
    const errNote = errors.length ? `，另有 ${errors.length} 天异常：${errors.join(' / ')}` : '';
    console.log(`窗口内没有可用的包（${notFound.length} 天 404${errNote}）。`);
    setOutputs({ changed: false, date: previousDate ?? '', reason: 'no-release' });
    return;
  }

  const raw = extractWordsFromZip(hit.res.buffer);
  const { version, words } = parseWordsJson(raw);
  const unique = new Set(words);
  console.log(`   version=${version ?? '?'} words=${words.length} unique=${unique.size}`);

  const nextSource = {
    sourceDate: hit.date,
    sourceUrl: hit.url,
    version,
    wordCount: words.length,
    uniqueWordCount: unique.size,
    fetchedAt: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    ...(hit.res.lastModified ? { lastModified: hit.res.lastModified } : {}),
  };

  const localVersion = typeof localWords?.version === 'string' ? localWords.version : null;
  const localCount = Array.isArray(localWords?.words) ? localWords.words.length : 0;
  const wordsChanged =
    !Array.isArray(localWords?.words) || JSON.stringify(localWords.words) !== JSON.stringify(words);

  console.log(
    `\n本地：sourceDate=${previousDate ?? '未记录'} version=${localVersion ?? '?'} words=${localCount}`,
  );
  console.log(`远端：sourceDate=${hit.date} version=${version ?? '?'} words=${words.length}`);
  console.log(`词条${wordsChanged ? '有变化' : '完全相同'}。`);

  // 日期前进就值得记一笔（下次不再重复探测这天）；词条有变化才重写 word 文件。
  // `--adopt` 是把当前本地词库「认领」为某个日期，日期没有前进也算有效。
  const dateAdvanced = adopt || !previousDate || hit.date > previousDate;
  const changed = dateAdvanced && (wordsChanged || adopt);

  if (check) {
    if (changed) {
      console.error('\n本地词库落后于已发布的版本（--check）。');
      process.exit(1);
    }
    return;
  }

  if (!write) {
    console.log('\n（未加 --write，不落盘）');
    setOutputs({ changed, date: hit.date, words: words.length });
    return;
  }

  if (!dateAdvanced) {
    console.log('\n没有需要写入的变化。');
    setOutputs({ changed: false, date: hit.date, reason: 'no-content-change' });
    return;
  }

  mkdirSync(RESOURCE_DIR, { recursive: true });
  // 内容没变但日期前进了（或首次初始化缺 source.json）：只记来源，不动词库，
  // 避免产生一个只有时间戳变化的空提交。
  if (wordsChanged) {
    writeFileSync(WORDS_FILE, serializeWords(version, words));
    writeFileSync(SOURCE_FILE, `${JSON.stringify(nextSource, null, 2)}\n`);
    console.log(`\n已更新词库 ${WORDS_FILE}，并记录来源 ${SOURCE_FILE}`);
  } else {
    writeFileSync(SOURCE_FILE, `${JSON.stringify(nextSource, null, 2)}\n`);
    console.log(`\n词库内容未变，只记录来源日期 ${SOURCE_FILE}`);
  }
  setOutputs({ changed: true, date: hit.date, words: words.length, version: version ?? '' });
}

function setOutputs(values) {
  const output = process.env.GITHUB_OUTPUT;
  if (!output) return;
  const lines = Object.entries(values).map(([key, value]) => `${key}=${value}`);
  writeFileSync(output, `${lines.join('\n')}\n`, { flag: 'a' });
}

// 只在直接执行时跑；被测试 import 时不触发网络请求。
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
