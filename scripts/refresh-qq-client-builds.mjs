#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inflateRawSync } from 'node:zlib';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CATALOG = join(ROOT, 'packages/codec/src/qq_client_builds.json');
const PUBLIC_DATA =
  'https://raw.githubusercontent.com/CattaFish/qqDecoder/main/data/qq_subid_map.json';
const MOBILE_CONFIG = [
  'https://im.qq.com/proxy/domain/qq-web.cdn-go.cn/im.qq.com_new/latest/rainbow/mobileConfig.json',
  'https://qq-web.cdn-go.cn/im.qq.com_new/latest/rainbow/mobileConfig.json',
];
const SOURCES = {
  qqdecoder: 'https://github.com/CattaFish/qqDecoder/blob/main/data/qq_subid_map.json',
  'napcat-reference':
    'https://github.com/DevvveQ/napcat_fork/blob/main/packages%2Fnapcat-core%2Fexternal%2Fappid.json',
  weq: 'https://github.com/DevvveQ/WeQ/blob/dev/packages/platform/test/linux_runtime.test.ts',
  'official-android':
    'https://im.qq.com/proxy/domain/qq-web.cdn-go.cn/im.qq.com_new/latest/rainbow/mobileConfig.json',
};
const platforms = {
  Windows: 'windows',
  macOS: 'macos',
  Linux: 'linux',
  Android: 'android',
  iOS: 'ios',
  HarmonyOS: 'harmonyos',
};
const forms = { Phone: 'phone', Pad: 'pad' };
const rangeLimit = 4 * 1024 * 1024;
const timeout = 30_000;

function id(value) {
  if (!/^[1-9]\d{8}$/.test(String(value))) return null;
  return String(value);
}
function version(value, platform) {
  if (typeof value !== 'string') return null;
  const match = value.match(/^(\d+\.\d+\.\d+)(?:[.-](\d+))?(?:-Beta)?$/i);
  if (!match) return null;
  return match[2]
    ? `${match[1]}${['windows', 'macos', 'linux'].includes(platform) ? '-' : '.'}${match[2]}`
    : match[1];
}
function numericVersion(value) {
  return value.split(/[.-]/).map((part) => Number(part));
}
function compareVersions(a, b) {
  const aa = numericVersion(a),
    bb = numericVersion(b);
  for (let i = 0; i < Math.max(aa.length, bb.length); i++) {
    const diff = (aa[i] ?? 0) - (bb[i] ?? 0);
    if (diff) return diff;
  }
  return 0;
}
function architecture(value, url, platform) {
  const path = (() => {
    try {
      return new URL(url).pathname.toLowerCase();
    } catch {
      return '';
    }
  })();
  if (['windows', 'linux'].includes(platform)) {
    if (/(?:^|[_-])(x86|i386|32bit)(?:[_.-]|$)/.test(path) && !/x86_64/.test(path)) return 'x86';
    if (/(?:^|[_-])(x64|amd64|x86_64)(?:[_.-]|$)/.test(path)) return 'x64';
    if (/(?:^|[_-])arm64(?:[_.-]|$)/.test(path) || (platform === 'linux' && /aarch64/.test(path)))
      return 'arm64';
    if (/loongarch64/.test(path)) return 'loongarch64';
    if (/mips64el/.test(path)) return 'mips64el';
  }
  return (
    {
      X86: 'x86',
      X64: 'x64',
      Arm: 'arm64',
      Arm64: 'arm64',
      LoongArch: 'loongarch',
      LoongArch64: 'loongarch64',
      Mips: 'mips',
      Mips64: 'mips64el',
      Universal: 'universal',
    }[value] ?? null
  );
}
function unique(values) {
  return [...new Set(values.filter(Boolean))].sort();
}
function compactVersions(values) {
  const all = unique(values);
  return all
    .filter(
      (item) =>
        !all.some((other) => other !== item && other.startsWith(`${item}.`) && !item.includes('-')),
    )
    .sort(compareVersions);
}
function canonical(entry) {
  const result = { platform: entry.platform, versions: compactVersions(entry.versions) };
  if (entry.architectures?.length) result.architectures = unique(entry.architectures);
  if (entry.forms?.length) result.forms = unique(entry.forms);
  if (entry.channels?.length) result.channels = unique(entry.channels);
  if (entry.beta) result.beta = true;
  result.sources = unique(entry.sources);
  return result;
}
function add(entries, key, platform, v, fields = {}) {
  key = id(key);
  v = version(v, platform);
  if (!key || !v || !Object.values(platforms).includes(platform)) return;
  const old = entries[key];
  if (old && old.platform !== platform)
    throw new Error(`SubID ${key} 被不同平台复用：${old.platform} / ${platform}`);
  let current = old;
  if (!current)
    current = entries[key] = {
      platform,
      versions: [],
      architectures: [],
      forms: [],
      channels: [],
      sources: [],
    };
  current.versions.push(v);
  if (fields.architecture) current.architectures.push(fields.architecture);
  if (fields.form) current.forms.push(fields.form);
  if (fields.channel)
    current.channels.push(fields.channel === '官方' ? 'official' : fields.channel);
  if (fields.beta) current.beta = true;
  if (fields.source) current.sources.push(fields.source);
}
function emptyCatalog() {
  return { schemaVersion: 1, updatedAt: null, sources: SOURCES, entries: {} };
}
export function readCatalog(data) {
  if (
    data?.schemaVersion !== 1 ||
    !data.entries ||
    typeof data.entries !== 'object' ||
    Array.isArray(data.entries)
  )
    throw new Error('无效的 QQ 构建目录');
  const entries = {};
  for (const [key, row] of Object.entries(data.entries)) {
    if (
      !id(key) ||
      !Object.values(platforms).includes(row.platform) ||
      !Array.isArray(row.versions) ||
      !row.versions.length ||
      !Array.isArray(row.sources) ||
      !row.sources.length
    )
      throw new Error(`无效的 QQ 构建目录条目 ${key}`);
    for (const v of row.versions) {
      if (version(v, row.platform) !== v) throw new Error(`无效的 QQ 构建版本 ${key}: ${v}`);
      add(entries, key, row.platform, v, { source: row.sources[0] });
    }
    const entry = entries[key];
    entry.architectures.push(...(row.architectures ?? []));
    entry.forms.push(...(row.forms ?? []));
    entry.channels.push(...(row.channels ?? []));
    entry.sources.push(...row.sources);
    if (row.beta) entry.beta = true;
  }
  return entries;
}
export function importQqDecoder(raw, previous = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new Error('QQ 公开构建源格式无效');
  const entries = structuredClone(previous);
  let accepted = 0;
  for (const [key, rows] of Object.entries(raw)) {
    if (!id(key) || !Array.isArray(rows)) continue;
    for (const row of rows) {
      const platform = platforms[row?.platform];
      const v = version(row?.version, platform);
      if (!platform || !v || (platform === 'android' && v.startsWith('4.'))) continue;
      add(entries, key, platform, v, {
        architecture: architecture(row.arch, row.source_url, platform),
        form: forms[row.arch],
        channel: row.channel,
        beta: row.is_beta === true,
        source: 'qqdecoder',
      });
      accepted++;
    }
  }
  if (accepted < 100) throw new Error(`QQ 公开构建源有效记录过少 (${accepted})，保留旧目录`);
  return entries;
}
export function importNapcat(raw, previous = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new Error('NapCat 参考表格式无效');
  const entries = structuredClone(previous);
  for (const [key, row] of Object.entries(raw)) {
    const match = row?.qua?.match(/^V1_([A-Z]{3})_NQ_(\d+\.\d+\.\d+)_(\d+)_GW_[A-Z]$/);
    if (!match || !id(row.appid)) continue;
    const platform = { WIN: 'windows', MAC: 'macos', LNX: 'linux' }[match[1]];
    if (!platform) continue;
    const keyVersion = key.replace(/-arm64$/, '');
    const v = `${match[2]}-${match[3]}`;
    const versions = keyVersion === v ? [v] : [v, keyVersion];
    for (const known of versions)
      add(entries, row.appid, platform, known, {
        architecture: key.endsWith('-arm64') ? 'arm64' : undefined,
        source: 'napcat-reference',
      });
  }
  return entries;
}
export function importOfficialAndroid(anchors, previous = {}) {
  const entries = structuredClone(previous);
  for (const [form, value] of Object.entries(anchors.ids ?? {})) {
    if (!id(value)) continue;
    add(entries, value, 'android', anchors.version, {
      form,
      channel: 'official',
      source: 'official-android',
    });
  }
  if (!anchors.ids?.phone || !id(anchors.ids.phone) || !anchors.ids?.pad || !id(anchors.ids.pad))
    throw new Error('官方 Android APK 缺少 Phone 或 Pad SubID');
  return entries;
}
export function importWeqAnchors(previous = {}) {
  const entries = structuredClone(previous);
  const anchors = [
    [537403759, 'linux', '3.2.35-54395', 'x64'],
    [537404659, 'linux', '3.2.36-55123'],
    [537404842, 'linux', '3.2.36-55173'],
    [537382843, 'macos', '7.0.1-52892'],
    [537404076, 'macos', '7.0.4-54985'],
    [537391628, 'windows', '9.9.36-53644', 'x64'],
  ];
  for (const [key, platform, v, arch] of anchors)
    add(entries, key, platform, v, { architecture: arch, source: 'weq' });
  return entries;
}
export function serializeCatalog(entries, previous = emptyCatalog(), now = new Date()) {
  const catalog = {
    schemaVersion: 1,
    updatedAt: previous.updatedAt ?? null,
    sources: SOURCES,
    entries: {},
  };
  for (const key of Object.keys(entries).sort((a, b) => Number(a) - Number(b)))
    catalog.entries[key] = canonical(entries[key]);
  if (
    JSON.stringify(catalog.entries) !== JSON.stringify(previous.entries ?? {}) ||
    JSON.stringify(catalog.sources) !== JSON.stringify(previous.sources ?? {})
  )
    catalog.updatedAt = now.toISOString().replace(/\.\d{3}Z$/, 'Z');
  return catalog;
}
export function serialize(catalog) {
  const lines = Object.entries(catalog.entries).map(
    ([key, value]) => `    ${JSON.stringify(key)}: ${JSON.stringify(value)}`,
  );
  return `{
  "schemaVersion": 1,
  "updatedAt": ${JSON.stringify(catalog.updatedAt)},
  "sources": ${JSON.stringify(catalog.sources, null, 2).replaceAll('\n', '\n  ')},
  "entries": {
${lines.join(',\n')}
  }
}
`;
}
async function fetchJson(url, fetchImpl) {
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeout) });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.json();
}
function eocd(data) {
  for (let at = data.length - 22; at >= 0 && at >= data.length - 65_557; at--) {
    if (
      data.readUInt32LE(at) === 0x06054b50 &&
      at + 22 + data.readUInt16LE(at + 20) === data.length
    )
      return at;
  }
  throw new Error('APK 中没有有效的 ZIP 中央目录尾部');
}
export function parseJniZip(data, version) {
  const tail = eocd(data);
  const count = data.readUInt16LE(tail + 10),
    size = data.readUInt32LE(tail + 12),
    offset = data.readUInt32LE(tail + 16);
  if (count === 0xffff || size === 0xffffffff || offset === 0xffffffff)
    throw new Error('APK 使用了未支持的 ZIP64 中央目录');
  const cd = data.subarray(offset, offset + size);
  if (cd.length !== size) throw new Error('APK 中央目录不完整');
  let at = 0;
  for (let i = 0; i < count; i++) {
    if (cd.readUInt32LE(at) !== 0x02014b50) throw new Error('APK 中央目录损坏');
    const method = cd.readUInt16LE(at + 10),
      nameLen = cd.readUInt16LE(at + 28),
      extra = cd.readUInt16LE(at + 30),
      comment = cd.readUInt16LE(at + 32);
    const name = cd.subarray(at + 46, at + 46 + nameLen).toString();
    if (name === 'assets/jni.ini') {
      const value = cd.readUInt32LE(at + 42);
      if (method !== 0 && method !== 8) throw new Error('APK jni.ini 使用未支持的 ZIP 压缩方式');
      return { offset: value, size: cd.readUInt32LE(at + 20), method, version };
    }
    at += 46 + nameLen + extra + comment;
  }
  throw new Error('APK 中央目录没有 assets/jni.ini');
}
export function parseJni(data, version) {
  const text = data.toString('utf8');
  const phone = text.match(/^PID=(\d+)\s*$/m)?.[1];
  const pad = text.match(/^PID_PAD=(\d+)\s*$/m)?.[1];
  if (!id(phone) || !id(pad) || phone === pad)
    throw new Error('官方 APK jni.ini 缺少有效 Phone / Pad ID');
  return { version, ids: { phone, pad } };
}
async function ranged(fetchImpl, url, start, end) {
  const res = await fetchImpl(url, {
    headers: { Range: `bytes=${start}-${end}` },
    signal: AbortSignal.timeout(timeout),
  });
  if (res.status !== 206 || !res.headers.get('content-range')?.startsWith(`bytes ${start}-`))
    throw new Error(`${url}: 范围读取未返回 206 或偏移不符`);
  return Buffer.from(await res.arrayBuffer());
}
async function getAndroid(url, version, fetchImpl) {
  const head = await fetchImpl(url, { method: 'HEAD', signal: AbortSignal.timeout(timeout) });
  const size = Number(head.headers.get('content-length'));
  if (
    !head.ok ||
    !Number.isSafeInteger(size) ||
    size < 22 ||
    !/bytes/i.test(head.headers.get('accept-ranges') ?? '')
  )
    throw new Error('官方 APK 不支持已知大小的范围读取');
  const tailStart = Math.max(0, size - 65_557);
  const tail = await ranged(fetchImpl, url, tailStart, size - 1);
  const end = eocd(tail);
  const cdSize = tail.readUInt32LE(end + 12),
    cdOffset = tail.readUInt32LE(end + 16);
  if (cdSize > rangeLimit || cdOffset > size - cdSize)
    throw new Error('官方 APK 中央目录超出安全范围');
  const cd = await ranged(fetchImpl, url, cdOffset, cdOffset + cdSize - 1);
  const synthetic = Buffer.alloc(cdSize + 22);
  cd.copy(synthetic);
  tail.copy(synthetic, cdSize, end, end + 22);
  synthetic.writeUInt32LE(0, cdSize + 16);
  const entry = parseJniZip(synthetic, version);
  const header = await ranged(fetchImpl, url, entry.offset, entry.offset + 29);
  if (header.readUInt32LE(0) !== 0x04034b50) throw new Error('官方 APK jni.ini 的本地 ZIP 头无效');
  const nameLen = header.readUInt16LE(26),
    extraLen = header.readUInt16LE(28),
    start = 30 + nameLen + extraLen;
  if (entry.size > 1024 || start > 4096) throw new Error('官方 APK jni.ini 超出大小限制');
  const local = await ranged(
    fetchImpl,
    url,
    entry.offset + 30,
    entry.offset + start + entry.size - 1,
  );
  if (local.subarray(0, nameLen).toString() !== 'assets/jni.ini')
    throw new Error('官方 APK jni.ini 路径不符');
  const data = local.subarray(nameLen + extraLen);
  return parseJni(entry.method === 8 ? inflateRawSync(data) : data, version);
}
export async function fetchOfficialAndroid(fetchImpl = fetch) {
  const configs = await Promise.allSettled(MOBILE_CONFIG.map((url) => fetchJson(url, fetchImpl)));
  const candidates = [];
  for (const result of configs) {
    if (result.status !== 'fulfilled') continue;
    const section = result.value.android;
    const url = section?.x64Link;
    const match = typeof url === 'string' && url.match(/\/(\d+\.\d+\.\d+\.\d+)_.*\.apk(?:\?|$)/);
    if (match?.[1].startsWith(`${section.version}.`) && new URL(url).hostname === 'downv6.qq.com')
      candidates.push({ url, version: match[1] });
  }
  candidates.sort((a, b) => compareVersions(b.version, a.version));
  if (!candidates.length) throw new Error('腾讯移动端配置没有可核实的官方 Android 完整版本');
  const uniqueCandidates = [
    ...new Map(candidates.map((candidate) => [candidate.url, candidate])).values(),
  ];
  let failure;
  for (const candidate of uniqueCandidates) {
    try {
      return await getAndroid(candidate.url, candidate.version, fetchImpl);
    } catch (error) {
      failure = error;
    }
  }
  throw failure;
}
async function main() {
  const args = process.argv.slice(2);
  const arg = (key) => {
    const i = args.indexOf(key);
    return i < 0 ? null : args[i + 1];
  };
  const write = args.includes('--write'),
    check = args.includes('--check');
  const previous = JSON.parse(readFileSync(CATALOG, 'utf8'));
  let entries = readCatalog(previous);
  if (arg('--napcat'))
    entries = importNapcat(JSON.parse(readFileSync(arg('--napcat'), 'utf8')), entries);
  entries = importWeqAnchors(entries);
  const raw = arg('--source')
    ? JSON.parse(readFileSync(arg('--source'), 'utf8'))
    : await fetchJson(PUBLIC_DATA, fetch);
  entries = importQqDecoder(raw, entries);
  if (!args.includes('--skip-android')) {
    try {
      entries = importOfficialAndroid(await fetchOfficialAndroid(), entries);
    } catch (error) {
      console.warn(
        `官方 Android 核验未更新：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  const next = serializeCatalog(entries, previous);
  const text = serialize(next);
  if (write) {
    if (text !== readFileSync(CATALOG, 'utf8')) writeFileSync(CATALOG, text);
  } else if (!check) process.stdout.write(text);
  const changed =
    JSON.stringify(previous.entries) !== JSON.stringify(next.entries) ||
    JSON.stringify(previous.sources) !== JSON.stringify(next.sources);
  if (process.env.GITHUB_OUTPUT)
    writeFileSync(
      process.env.GITHUB_OUTPUT,
      `changed=${changed}\nentries=${Object.keys(next.entries).length}\n`,
      { flag: 'a' },
    );
  if (check && changed) {
    console.error(
      `QQ 构建目录落后，新增或变化 ${Object.keys(next.entries).length - Object.keys(previous.entries).length} 个 ID`,
    );
    process.exitCode = 1;
  }
  if (check && !changed)
    console.log(`QQ 构建目录已更新 (${Object.keys(next.entries).length} 个 ID)`);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
