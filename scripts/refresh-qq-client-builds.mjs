#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inflateRawSync } from 'node:zlib';
import {
  compactQqClientVersions,
  isConflictingShirobotDesktopPreset,
  isLegacyPatcherGuess,
  compareQqClientVersions,
  inferQqClientArchitectureFromUrl,
  normalizeQqClientId,
  normalizeQqClientVersion,
  parseQqDecoderBuilds,
  parseQqntPatcherBuilds,
  QQ_CLIENT_PLATFORMS,
  QQ_CLIENT_PRODUCTS,
  uniqueSorted,
} from '../packages/codec/src/qq_client_builds_parser.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CATALOG = join(ROOT, 'packages/codec/src/qq_client_builds.json');
const IOS_WATCH = join(ROOT, 'versions/ios-appstore.json');
export const IOS_APP_STORE_LOOKUP_URL = 'https://itunes.apple.com/lookup?id=444934666&country=cn';
const IOS_APP_STORE_TRACK_ID = 444934666;
const PUBLIC_DATA =
  'https://raw.githubusercontent.com/CattaFish/qqDecoder/main/data/qq_subid_map.json';
const GUZHI_REPO_BASE = 'https://raw.githubusercontent.com/GuZhi223/qq-subid-supplement/main';
const SUPPLEMENT_DESKTOP = `${GUZHI_REPO_BASE}/desktop/index.json`;
const SUPPLEMENT_ANDROID_GRAY = `${GUZHI_REPO_BASE}/android_gray/index.json`;
const QQNT_PATCHER =
  'https://raw.githubusercontent.com/CattaFish/QQNT-Patcher/main/assets/subid.json';
const SHIROBOT_REPO = 'ShirokaProject/ShiroBot.LagrangeAdapter';
const SHIROBOT_PRESET_DIR = 'src/Configuration/Presets';
const SHIROBOT_PRESET_BASE = `https://raw.githubusercontent.com/${SHIROBOT_REPO}/main/${SHIROBOT_PRESET_DIR}`;
const SHIROBOT_FALLBACK_PRESET_FILES = [
  'harmony-9.2.71.json',
  'ipad-9.3.86.json',
  'mac-7.0.3-54395.json',
  'mac-7.0.5-55173.json',
  'android-pad-9.3.80-16750.json',
];
const SUPPORTED_DESKTOP_URL =
  'https://raw.githubusercontent.com/DevvveQ/WeQ/main/versions/supported.json';
const TELEGRAM_UPDATELOG_URL = 'https://t.me/s/qq_updatelog';
const MOBILE_CONFIG = [
  'https://im.qq.com/proxy/domain/qq-web.cdn-go.cn/im.qq.com_new/latest/rainbow/mobileConfig.json',
  'https://qq-web.cdn-go.cn/im.qq.com_new/latest/rainbow/mobileConfig.json',
];
const SOURCES = {
  qqdecoder: 'https://github.com/CattaFish/qqDecoder/blob/main/data/qq_subid_map.json',
  // napcat-reference 为早期手动导入的只读历史快照，CI 不再拉取，故不登记公开链接。
  weq: 'https://github.com/DevvveQ/WeQ/blob/dev/scripts/refresh-qq-client-builds.mjs',
  'official-android':
    'https://im.qq.com/proxy/domain/qq-web.cdn-go.cn/im.qq.com_new/latest/rainbow/mobileConfig.json',
  'official-desktop': SUPPORTED_DESKTOP_URL,
  'qq-subid-supplement': 'https://github.com/GuZhi223/qq-subid-supplement',
  'qqnt-patcher': 'https://github.com/CattaFish/QQNT-Patcher/blob/main/assets/subid.json',
  'qqnt-patcher-android': 'https://github.com/CattaFish/QQNT-Patcher/blob/main/assets/subid.json',
  'harmony-profiles':
    'https://github.com/linyuchen/lucky-lillia-plugin-ntqq-protocol/blob/1dcab0fe26272a934b3b0cd1e30126476abacf35/src/qqProtocol/direct-lib/profiles/harmony.ts#L4-L27',
  'shirobot-presets':
    'https://github.com/ShirokaProject/ShiroBot.LagrangeAdapter/tree/main/src/Configuration/Presets',
  'android-store-yingyongbao': 'https://a.app.qq.com/o/simple.jsp?pkgname=com.tencent.mobileqq',
  'android-store-huawei': 'https://appgallery.huawei.com/app/C9319',
  'android-store-vivo': 'https://appstore.vivo.com.cn/appinfo/downloadApkFile?id=40439',
  'android-store-appchina': 'https://mobile.appchina.com/market/api',
  'telegram-qq-updatelog': TELEGRAM_UPDATELOG_URL,
};

const PLATFORMS = new Set(QQ_CLIENT_PLATFORMS);
const PRODUCTS = new Set(QQ_CLIENT_PRODUCTS);
const rangeLimit = 4 * 1024 * 1024;
const timeout = 30_000;

function canonical(entry, anchor) {
  const result = { platform: entry.platform };
  if (entry.product && entry.product !== 'qq') result.product = entry.product;
  result.versions = compactQqClientVersions(entry.versions);
  // 来源标签属于整条记录。最终输出只用实测过的字段纠偏，旧表和各补充源仍可补齐其他字段。
  const architectures = anchor?.architectures.length ? anchor.architectures : entry.architectures;
  const forms = anchor?.forms.length ? anchor.forms : entry.forms;
  if (architectures?.length) {
    const arches = uniqueSorted(architectures);
    result.architectures = arches.includes('loongarch64')
      ? arches.filter((a) => a !== 'loongarch')
      : arches;
  }
  if (forms?.length) result.forms = uniqueSorted(forms);
  if (entry.channels?.length) result.channels = uniqueSorted(entry.channels);
  if (entry.beta) result.beta = true;
  if (entry.packages?.length) result.packages = uniqueSorted(entry.packages);
  if (entry.releaseDates?.length) result.releaseDates = uniqueSorted(entry.releaseDates);
  result.sources = uniqueSorted(entry.sources);
  return result;
}

function add(entries, key, platform, v, fields = {}) {
  key = normalizeQqClientId(key);
  v = normalizeQqClientVersion(v, platform);
  if (!key || !v || !PLATFORMS.has(platform)) return;
  const product = fields.product ?? 'qq';
  if (!PRODUCTS.has(product)) return;
  const old = entries[key];
  if (old && old.platform !== platform)
    throw new Error(`SubID ${key} 被不同平台复用：${old.platform} / ${platform}`);
  if (old && (old.product ?? 'qq') !== product)
    throw new Error(`SubID ${key} 被不同产品线复用：${old.product ?? 'qq'} / ${product}`);
  let current = old;
  if (!current) {
    current = entries[key] = {
      platform,
      ...(product !== 'qq' ? { product } : {}),
      versions: [],
      architectures: [],
      forms: [],
      channels: [],
      packages: [],
      releaseDates: [],
      sources: [],
    };
  }
  current.versions.push(v);
  if (fields.architecture) current.architectures.push(fields.architecture);
  if (fields.form) current.forms.push(fields.form);
  if (fields.channel)
    current.channels.push(fields.channel === '官方' ? 'official' : fields.channel);
  if (fields.beta) current.beta = true;
  if (fields.package) current.packages.push(fields.package);
  if (fields.releaseDate) current.releaseDates.push(fields.releaseDate);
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
      !normalizeQqClientId(key) ||
      !PLATFORMS.has(row.platform) ||
      (row.product !== undefined && !PRODUCTS.has(row.product)) ||
      !Array.isArray(row.versions) ||
      !row.versions.length ||
      !Array.isArray(row.sources) ||
      !row.sources.length
    )
      throw new Error(`无效的 QQ 构建目录条目 ${key}`);
    if (isLegacyPatcherGuess(row)) continue;
    for (const v of row.versions) {
      if (normalizeQqClientVersion(v, row.platform) !== v)
        throw new Error(`无效的 QQ 构建版本 ${key}: ${v}`);
      add(entries, key, row.platform, v, { product: row.product, source: row.sources[0] });
    }
    const entry = entries[key];
    entry.architectures.push(...(row.architectures ?? []));
    entry.forms.push(...(row.forms ?? []));
    entry.channels.push(...(row.channels ?? []));
    entry.packages.push(...(row.packages ?? []));
    entry.releaseDates.push(...(row.releaseDates ?? []));
    entry.sources.push(...row.sources);
    if (row.beta) entry.beta = true;
  }
  for (const [key, entry] of Object.entries(entries)) {
    if (isConflictingShirobotDesktopPreset(key, entry, entries)) delete entries[key];
  }
  return entries;
}

export function importQqDecoder(raw, previous = {}) {
  const parsed = parseQqDecoderBuilds(raw, { sourceName: 'qqdecoder', minAccepted: 100 });
  const entries = structuredClone(previous);
  for (const [key, row] of Object.entries(parsed.entries)) {
    const old = entries[key];
    // readCatalog / add() 可能重复写入来源名，按去重后的来源集合判断是否仅由 qqdecoder 维护。
    const oldSources = old ? uniqueSorted(old.sources) : [];
    const wasQqDecoderOnly = oldSources.length === 1 && oldSources[0] === 'qqdecoder';
    const keepWeqArch = Boolean(old?.sources?.includes('weq') && old.architectures?.length);
    const keepWeqForm = Boolean(old?.sources?.includes('weq') && old.forms?.length);
    for (const v of row.versions)
      add(entries, key, row.platform, v, { product: row.product, source: 'qqdecoder' });
    const entry = entries[key];
    if (wasQqDecoderOnly && row.architectures?.length) entry.architectures = [...row.architectures];
    else if (!keepWeqArch) entry.architectures.push(...(row.architectures ?? []));
    if (!keepWeqForm) entry.forms.push(...(row.forms ?? []));
    entry.channels.push(...(row.channels ?? []));
    entry.packages.push(...(row.packages ?? []));
    entry.releaseDates.push(...(row.releaseDates ?? []));
    if (row.beta) entry.beta = true;
  }
  return entries;
}

export function importNapcat(raw, previous = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new Error('NapCat 参考表格式无效');
  const entries = structuredClone(previous);
  for (const [key, row] of Object.entries(raw)) {
    const match = row?.qua?.match(/^V1_([A-Z]{3})_NQ_(\d+\.\d+\.\d+)_(\d+)_GW_[A-Z]$/);
    if (!match || !normalizeQqClientId(row.appid)) continue;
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

export function importSupplementDesktop(raw, previous = {}) {
  const list = raw?.entries;
  if (!Array.isArray(list)) throw new Error('GuZhi223 desktop 索引格式无效');
  const entries = structuredClone(previous);
  for (const row of list) {
    const key = normalizeQqClientId(row?.subid);
    const platform = row?.platform;
    if (!key || !['windows', 'macos', 'linux'].includes(platform)) continue;
    const arch =
      inferQqClientArchitectureFromUrl(row?.source_url, platform) ??
      (typeof row?.architecture === 'string' ? row.architecture.toLowerCase() : undefined);
    add(entries, key, platform, row?.version, {
      architecture: arch === 'mips' ? 'mips64el' : arch,
      source: 'qq-subid-supplement',
    });
  }
  return entries;
}

export function importSupplementAndroidDir(records, form, previous = {}) {
  if (!Array.isArray(records)) throw new Error(`GuZhi223 android_${form} 记录列表无效`);
  if (form !== 'phone' && form !== 'pad') throw new Error(`无效的 Android 形态：${form}`);
  const entries = structuredClone(previous);
  for (const row of records) {
    const key = normalizeQqClientId(row?.sub_app_id ?? row?.app_id);
    const version = row?.sort_version_name;
    if (!key || !version) continue;
    const manifestChannel =
      typeof row?.manifest_channel === 'string' && row.manifest_channel.trim()
        ? row.manifest_channel.trim()
        : undefined;
    // 未由包内 manifest 明确标注时不从 QUA 后缀反推商店渠道名。
    const channel = manifestChannel === 'GuanWang' ? 'official' : manifestChannel;
    const beta =
      row?.channel === 'gray' || (manifestChannel ? /^Gray/i.test(manifestChannel) : false);
    add(entries, key, 'android', version, {
      form,
      channel,
      beta,
      source: 'qq-subid-supplement',
    });
  }
  return entries;
}

export function importSupplementAndroidGray(raw, previous = {}) {
  const list = raw?.entries;
  if (!Array.isArray(list)) throw new Error('GuZhi223 android_gray 索引格式无效');
  const entries = structuredClone(previous);
  for (const row of list) {
    const version = row?.version;
    const channel = typeof row?.manifest_channel === 'string' ? row.manifest_channel : undefined;
    if (normalizeQqClientId(row?.phone_subid)) {
      add(entries, row.phone_subid, 'android', version, {
        form: 'phone',
        channel,
        beta: true,
        source: 'qq-subid-supplement',
      });
    }
    if (normalizeQqClientId(row?.pad_subid)) {
      add(entries, row.pad_subid, 'android', version, {
        form: 'pad',
        channel,
        beta: true,
        source: 'qq-subid-supplement',
      });
    }
  }
  return entries;
}

/** 合并公开 QQNT-Patcher 历史表；无平台的 QQ 或 QQ(Pad) 版本串不能证明 Android。 */
export function importQqntPatcher(raw, previous = {}) {
  const parsed = parseQqntPatcherBuilds(raw);
  const entries = structuredClone(previous);
  for (const [key, row] of Object.entries(parsed.entries)) {
    const old = entries[key];
    if (old && (old.platform !== row.platform || (old.product ?? 'qq') !== (row.product ?? 'qq')))
      continue;
    if (
      old?.sources?.includes('weq') &&
      old.forms?.length &&
      row.forms?.length &&
      !row.forms.some((form) => old.forms.includes(form))
    )
      continue; // 已有确证优先，单条冲突不影响其余来源。
    const keepWeqArch = Boolean(old?.sources?.includes('weq') && old.architectures?.length);
    const keepWeqForm = Boolean(old?.sources?.includes('weq') && old.forms?.length);
    for (const v of row.versions)
      add(entries, key, row.platform, v, { product: row.product, source: row.sources[0] });
    const entry = entries[key];
    // 已有 weq 确证架构/形态时，避免 qqnt-patcher 混合或历史误标（如 537403760 的 LoongArch / Arm）混入。
    if (!keepWeqArch) entry.architectures.push(...(row.architectures ?? []));
    if (!keepWeqForm) entry.forms.push(...(row.forms ?? []));
    entry.channels.push(...(row.channels ?? []));
    entry.packages.push(...(row.packages ?? []));
    entry.releaseDates.push(...(row.releaseDates ?? []));
    if (row.beta) entry.beta = true;
  }
  return entries;
}

export function importShirobotPresets(presets, previous = {}) {
  if (!Array.isArray(presets)) throw new Error('ShiroBot 预设列表无效');
  const entries = structuredClone(previous);
  for (const preset of presets) {
    const key = normalizeQqClientId(preset?.SubAppId);
    if (!key) continue;
    const os = String(preset?.Os ?? '').toLowerCase();
    let platform = null;
    let form;
    if (os === 'harmony' || String(preset?.VendorOs ?? '').toLowerCase() === 'harmonyos')
      platform = 'harmonyos';
    else if (os === 'ipados') {
      platform = 'ios';
      form = 'pad';
    } else if (os === 'ios') {
      platform = 'ios';
      form = 'phone';
    } else if (os === 'mac' || os === 'macos') platform = 'macos';
    else if (os === 'linux') platform = 'linux';
    else if (os === 'windows') platform = 'windows';
    else if (os === 'android') {
      platform = 'android';
      if (/pad/i.test(String(preset?._file ?? ''))) form = 'pad';
    }
    if (!platform) continue;
    const rawVer = String(preset?.CurrentVersion ?? '');
    const quaMatch = String(preset?.Qua ?? '').match(
      /^V1_[A-Z]{3}_(?:NQ|SQ)_(\d+\.\d+\.\d+)_(\d+)_GW_[A-Z]$/,
    );
    const version = quaMatch
      ? `${quaMatch[1]}-${quaMatch[2]}`
      : rawVer.replace(/\.([0-9a-f]{8})$/i, '');
    const normalizedVersion = normalizeQqClientVersion(version, platform);
    if (
      normalizedVersion &&
      isConflictingShirobotDesktopPreset(
        key,
        { platform, versions: [normalizedVersion], sources: ['shirobot-presets'] },
        entries,
      )
    )
      continue;
    // 不采用 preset 中的 QUA 渠道后缀（如 android-pad-9.3.80 借用 YYB_D 指向 official pad ID）。
    const architecture = platform === 'macos' ? 'universal' : undefined;
    add(entries, key, platform, version, { form, architecture, source: 'shirobot-presets' });
  }
  return entries;
}

export function importSupportedDesktop(supported, previous = {}) {
  const platformsMap = supported?.platforms;
  if (!platformsMap || typeof platformsMap !== 'object') return structuredClone(previous);
  const entries = structuredClone(previous);
  for (const rows of Object.values(platformsMap)) {
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      const db = row?.desktopBuild;
      if (!db || !normalizeQqClientId(db.subAppId)) continue;
      add(entries, db.subAppId, db.platform, db.version, {
        architecture: db.architecture,
        source: 'official-desktop',
      });
    }
  }
  return entries;
}

export function importOfficialAndroid(anchors, previous = {}, source = 'official-android') {
  const entries = structuredClone(previous);
  for (const [form, value] of Object.entries(anchors.ids ?? {})) {
    if (!normalizeQqClientId(value)) continue;
    add(entries, value, 'android', anchors.version, {
      form,
      channel: anchors.channel ?? 'official',
      beta: Boolean(anchors.beta),
      source,
    });
  }
  if (!normalizeQqClientId(anchors.ids?.phone) || !normalizeQqClientId(anchors.ids?.pad))
    throw new Error(`${source} APK 缺少 Phone 或 Pad SubID`);
  return entries;
}

export function importWeqAnchors(previous = {}) {
  const entries = structuredClone(previous);
  const anchors = [
    [537403759, 'linux', '3.2.35-54395', 'x64'],
    [537403760, 'linux', '3.2.35-54395', 'arm64', 'official'],
    [537403761, 'linux', '3.2.35-54395', 'loongarch64', 'official'],
    [537404659, 'linux', '3.2.36-55123'],
    [537404842, 'linux', '3.2.36-55173'],
    [537410844, 'linux', '3.2.36-55723', 'x64', 'official'],
    [537382843, 'macos', '7.0.1-52892'],
    [537404076, 'macos', '7.0.4-54985'],
    [537410832, 'macos', '7.0.6-55723', 'universal', 'official'],
    [537410833, 'macos', '7.0.6-55723', 'universal', 'AppStore'],
    [537391628, 'windows', '9.9.36-53644', 'x64'],
    [537403723, 'windows', '9.9.37-54395', 'x64', 'official'],
    [537410808, 'windows', '9.9.38-55723', 'x64', 'official'],
  ];
  for (const [key, platform, v, arch, channel] of anchors)
    add(entries, key, platform, v, { architecture: arch, channel, source: 'weq' });
  // 公开配置分别列出手机和平板的编号，不能仅凭 +11 补齐其他版本。
  add(entries, 537390531, 'harmonyos', '9.2.71', { form: 'phone', source: 'harmony-profiles' });
  add(entries, 537390542, 'harmonyos', '9.2.71', { form: 'pad', source: 'harmony-profiles' });
  // 手机版本页提供完整版本，平板只核对到 9.2.90。
  add(entries, 537405211, 'harmonyos', '9.2.90.7735', { form: 'phone', source: 'weq' });
  add(entries, 537405222, 'harmonyos', '9.2.90', { form: 'pad', source: 'weq' });
  // iPhone 与 iPad QQ 9.3.95.616 均由群消息 MsgPush 的 from_instid 核对。
  add(entries, 537408668, 'ios', '9.3.95.616', { form: 'phone', source: 'weq' });
  add(entries, 537408679, 'ios', '9.3.95.616', { form: 'pad', source: 'weq' });
  // 2026-12-22 实测 iPhone QQ 9.5.0.610 群消息 MsgPush from_instid=537412119（9.5.0 - 968）。
  add(entries, 537412119, 'ios', '9.5.0.610', { form: 'phone', source: 'weq' });
  // 手表 QQ 原包的 AppSetting 与 AppSettingInjector.getAppId() 一致，部分改版沿用相同编号。
  for (const [id, version] of [
    [537214131, '9.0.1.2340'],
    [537243416, '9.0.3.2465'],
    [537258298, '9.0.5.2533'],
  ])
    add(entries, id, 'android', version, { product: 'watch', source: 'weq' });
  // Android 实时端簇与公开 QQNT-Patcher 历史版本对上；同版本 Pad 是另一 ID。
  add(entries, 537260041, 'android', '9.1.25.21820', { form: 'phone', source: 'weq' });
  // 官方 Android TIM 安装包与商店 Range 实测（TIM 4.1.0 为 Pad = Phone + 58）。
  add(entries, 537063883, 'android', '2.5.4', { product: 'tim', form: 'phone', source: 'weq' });
  // 2026-12-22 实测 iPhone TIM 4.1.0.81 群消息 MsgPush from_instid=537298312。
  add(entries, 537298312, 'ios', '4.1.0.81', { product: 'tim', form: 'phone', source: 'weq' });
  const tim410Anchors = [
    [537298352, 'phone', ['应用宝', '应用汇']],
    [537298410, 'pad', ['应用宝', '应用汇']],
    [537298353, 'phone', []],
    // 2026-12-22 实测小米应用商店版 Android TIM 4.1.0.4050 群消息 MsgPush from_instid=537298354（相对应用宝 +2）。
    [537298354, 'phone', ['小米']],
    [537298355, 'phone', ['华为']],
    [537298413, 'pad', ['华为']],
    [537298357, 'phone', ['vivo']],
    [537298415, 'pad', ['vivo']],
  ];
  for (const [key, form, channels] of tim410Anchors) {
    if (!channels.length) {
      add(entries, key, 'android', '4.1.0', { product: 'tim', form, source: 'weq' });
      continue;
    }
    for (const channel of channels) {
      add(entries, key, 'android', '4.1.0', { product: 'tim', form, channel, source: 'weq' });
    }
  }
  return entries;
}

export function serializeCatalog(entries, previous = emptyCatalog(), now = new Date()) {
  const catalog = {
    schemaVersion: 1,
    updatedAt: previous.updatedAt ?? null,
    sources: SOURCES,
    entries: {},
  };
  const anchors = importWeqAnchors();
  for (const key of Object.keys(entries).sort((a, b) => Number(a) - Number(b))) {
    const entry = entries[key];
    catalog.entries[key] = canonical(
      entry,
      entry.sources.includes('weq') ? anchors[key] : undefined,
    );
  }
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

async function fetchJson(url, fetchImpl, init = {}) {
  const res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeout) });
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

function githubApiHeaders() {
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  return {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'WeQ-builds-watch/1.0 (+https://github.com/DevvveQ/WeQ)',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

export async function listGithubDirJsonFiles(owner, repo, dir, fetchImpl = fetch) {
  const url = `https://api.github.com/repos/${owner}/${repo}/contents/${dir}`;
  const items = await fetchJson(url, fetchImpl, { headers: githubApiHeaders() });
  if (!Array.isArray(items)) throw new Error(`${url}: 目录列表格式无效`);
  return items
    .filter(
      (item) =>
        item?.type === 'file' && typeof item.name === 'string' && item.name.endsWith('.json'),
    )
    .map((item) => item.name)
    .sort();
}

async function fetchJsonBatched(urls, fetchImpl = fetch, batchSize = 6) {
  const results = [];
  for (let i = 0; i < urls.length; i += batchSize) {
    const chunk = urls.slice(i, i + batchSize);
    results.push(...(await Promise.all(chunk.map((url) => fetchJson(url, fetchImpl)))));
  }
  return results;
}

function findZipEntry(data, targetName) {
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
    if (name === targetName) {
      const value = cd.readUInt32LE(at + 42);
      if (method !== 0 && method !== 8)
        throw new Error(`APK ${targetName} 使用未支持的 ZIP 压缩方式`);
      return { offset: value, size: cd.readUInt32LE(at + 20), method };
    }
    at += 46 + nameLen + extra + comment;
  }
  return null;
}

export function parseJniZip(data, version) {
  const entry = findZipEntry(data, 'assets/jni.ini');
  if (!entry) throw new Error('APK 中央目录没有 assets/jni.ini');
  return { ...entry, version };
}

export function parseAppidIni(data) {
  const text = data.toString('utf8');
  const channels = [];
  for (const match of text.matchAll(/"channel"\s*:\s*"([^"]+)"/g)) {
    if (match[1]) channels.push(match[1]);
  }
  return uniqueSorted(channels);
}

export function parseJni(data, version) {
  const text = data.toString('utf8');
  const phone = text.match(/^PID=(\d+)\s*$/m)?.[1];
  const pad = text.match(/^PID_PAD=(\d+)\s*$/m)?.[1];
  if (!normalizeQqClientId(phone) || !normalizeQqClientId(pad) || phone === pad)
    throw new Error('官方 APK jni.ini 缺少有效 Phone / Pad ID');
  return { version, ids: { phone, pad } };
}

async function ranged(fetchImpl, url, start, end, headers = {}) {
  const res = await fetchImpl(url, {
    headers: { ...headers, Range: `bytes=${start}-${end}` },
    redirect: 'follow',
    signal: AbortSignal.timeout(timeout),
  });
  if (res.status !== 206 || !res.headers.get('content-range')?.startsWith(`bytes ${start}-`))
    throw new Error(`${url}: 范围读取未返回 206 或偏移不符`);
  return Buffer.from(await res.arrayBuffer());
}

async function readZipEntryBytes(fetchImpl, targetUrl, headers, entry, expectedName, maxSize) {
  const header = await ranged(fetchImpl, targetUrl, entry.offset, entry.offset + 29, headers);
  if (header.readUInt32LE(0) !== 0x04034b50)
    throw new Error(`APK ${expectedName} 的本地 ZIP 头无效`);
  const nameLen = header.readUInt16LE(26),
    extraLen = header.readUInt16LE(28),
    start = 30 + nameLen + extraLen;
  if (entry.size > maxSize || start > 4096) throw new Error(`APK ${expectedName} 超出大小限制`);
  const local = await ranged(
    fetchImpl,
    targetUrl,
    entry.offset + 30,
    entry.offset + start + entry.size - 1,
    headers,
  );
  if (local.subarray(0, nameLen).toString() !== expectedName)
    throw new Error(`APK ${expectedName} 路径不符`);
  const data = local.subarray(nameLen + extraLen);
  return entry.method === 8 ? inflateRawSync(data) : data;
}

async function getAndroid(url, version, fetchImpl, headers = {}, options = {}) {
  const head = await fetchImpl(url, {
    method: 'HEAD',
    redirect: 'follow',
    headers,
    signal: AbortSignal.timeout(timeout),
  });
  const targetUrl = head.url || url;
  const size = Number(head.headers.get('content-length'));
  if (!head.ok || !Number.isSafeInteger(size) || size < 22)
    throw new Error('APK 不支持已知大小的范围读取');
  // 应用汇等商店 HEAD 不返回 accept-ranges，但实际 GET Range 仍正常返回 206，故直接以 206 响应为准。
  const tailStart = Math.max(0, size - 65_557);
  const tail = await ranged(fetchImpl, targetUrl, tailStart, size - 1, headers);
  const end = eocd(tail);
  const cdSize = tail.readUInt32LE(end + 12),
    cdOffset = tail.readUInt32LE(end + 16);
  if (cdSize > rangeLimit || cdOffset > size - cdSize) throw new Error('APK 中央目录超出安全范围');
  const cd = await ranged(fetchImpl, targetUrl, cdOffset, cdOffset + cdSize - 1, headers);
  const synthetic = Buffer.alloc(cdSize + 22);
  cd.copy(synthetic);
  tail.copy(synthetic, cdSize, end, end + 22);
  synthetic.writeUInt32LE(0, cdSize + 16);
  const entry = parseJniZip(synthetic, version);
  const jniBytes = await readZipEntryBytes(
    fetchImpl,
    targetUrl,
    headers,
    entry,
    'assets/jni.ini',
    1024,
  );
  const parsed = parseJni(jniBytes, version);
  if (!options.readChannel) return parsed;
  const appidEntry = findZipEntry(synthetic, 'assets/appid.ini');
  if (!appidEntry) return parsed;
  const appidBytes = await readZipEntryBytes(
    fetchImpl,
    targetUrl,
    headers,
    appidEntry,
    'assets/appid.ini',
    4096,
  );
  const channels = parseAppidIni(appidBytes);
  return {
    ...parsed,
    ...(channels.length === 1 ? { manifestChannel: channels[0] } : {}),
  };
}

export function parseTelegramUpdates(html) {
  if (typeof html !== 'string' || !html) return { android: [], androidGray: [], desktop: [] };
  const links = [...html.matchAll(/href="(https?:\/\/[^"]+)"/g)].map((m) =>
    m[1].replaceAll('&amp;', '&'),
  );
  const android = [];
  const desktop = [];
  for (const url of new Set(links)) {
    const a = url.match(
      /^https:\/\/downv6\.qq\.com\/qqweb\/QQ_1\/android_apk\/(\d+\.\d+\.\d+\.\d+)_[^/?#]+\.apk(?:\?|$)/,
    );
    if (a) android.push({ url, version: a[1] });
    const d = url.match(
      /^https:\/\/qqdl\.gtimg\.cn\/qqfile\/QQNT\/[^/?#]+\/[^/?#]+\/[^/?#]+\/[^/?#]+\.(exe|dmg|deb)(?:\?|$)/,
    );
    if (d) desktop.push({ url, ext: d[1] });
  }
  const androidGray = [];
  const seenGray = new Set();
  for (const block of html.split(/data-post="qq_updatelog\/\d+"/).slice(1)) {
    const text = block.replace(/<[^>]+>/g, ' ').replaceAll('&amp;', '&');
    if (!/#Beta\b|灰度|测试版/i.test(text)) continue;
    const blockLinks = [...block.matchAll(/href="(https?:\/\/[^"]+)"/g)].map((m) =>
      m[1].replaceAll('&amp;', '&'),
    );
    for (const url of new Set(blockLinks)) {
      const m = url.match(
        /^https:\/\/downv6\.qq\.com\/qqweb\/QQ_1\/android_apk\/(\d+\.\d+\.\d+\.\d+)_[^/?#]+\.apk$/,
      );
      if (!m || seenGray.has(url)) continue;
      seenGray.add(url);
      androidGray.push({ url, version: m[1] });
    }
  }
  android.sort((a, b) => compareQqClientVersions(b.version, a.version));
  androidGray.sort((a, b) => compareQqClientVersions(b.version, a.version));
  return { android, androidGray, desktop };
}

export async function fetchTelegramGrayAndroids(fetchImpl = fetch, existingEntries = {}) {
  const res = await fetchImpl(TELEGRAM_UPDATELOG_URL, { signal: AbortSignal.timeout(timeout) });
  if (!res.ok) throw new Error(`${TELEGRAM_UPDATELOG_URL}: HTTP ${res.status}`);
  const { androidGray } = parseTelegramUpdates(await res.text());
  const knownVersions = new Set(
    Object.values(existingEntries)
      .filter(
        (entry) =>
          entry.platform === 'android' &&
          (entry.beta ||
            entry.sources?.includes('official-android') ||
            entry.sources?.includes('telegram-qq-updatelog')),
      )
      .flatMap((entry) => entry.versions ?? []),
  );
  const candidates = androidGray.filter((item) => !knownVersions.has(item.version)).slice(0, 3);
  const results = [];
  for (const candidate of candidates) {
    try {
      const parsed = await getAndroid(
        candidate.url,
        candidate.version,
        fetchImpl,
        {},
        {
          readChannel: true,
        },
      );
      // 公告文字仅作发现线索，必须由包内 assets/appid.ini 确认为 Gray* 渠道才记灰度。
      if (!parsed.manifestChannel || !/^Gray/i.test(parsed.manifestChannel)) continue;
      results.push({
        version: parsed.version,
        ids: parsed.ids,
        channel: parsed.manifestChannel,
        beta: true,
        source: 'telegram-qq-updatelog',
      });
    } catch (error) {
      console.warn(
        `Android 灰度包 ${candidate.version} 核验跳过：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return results;
}

export function parseIosAppStoreLookup(raw) {
  const item = Array.isArray(raw?.results) ? raw.results[0] : null;
  if (!item || typeof item !== 'object') throw new Error('App Store Lookup 响应缺少结果');
  if (item.trackId !== undefined && Number(item.trackId) !== IOS_APP_STORE_TRACK_ID)
    throw new Error(`App Store Lookup trackId 不符：${String(item.trackId)}`);
  const version = typeof item.version === 'string' ? item.version.trim() : '';
  if (!/^\d+\.\d+\.\d+(?:\.\d+)?$/.test(version))
    throw new Error(`App Store Lookup 版本号无效：${version}`);
  const releaseTimestamp =
    typeof item.currentVersionReleaseDate === 'string' ? item.currentVersionReleaseDate.trim() : '';
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(releaseTimestamp))
    throw new Error(`App Store Lookup 发布时间无效：${releaseTimestamp}`);
  const release = {
    version,
    releaseDate: releaseTimestamp.slice(0, 10),
    releaseTimestamp,
  };
  if (typeof item.minimumOsVersion === 'string' && /^\d+(?:\.\d+)*$/.test(item.minimumOsVersion))
    release.minimumOsVersion = item.minimumOsVersion;
  const bytes = Number(item.fileSizeBytes);
  if (Number.isSafeInteger(bytes) && bytes > 0) release.fileSizeBytes = bytes;
  return release;
}

export async function fetchIosAppStoreRelease(fetchImpl = fetch) {
  const raw = await fetchJson(IOS_APP_STORE_LOOKUP_URL, fetchImpl);
  return parseIosAppStoreLookup(raw);
}

export function mergeIosAppStoreWatch(previous, observed) {
  const byKey = new Map();
  for (const row of Array.isArray(previous?.releases) ? previous.releases : []) {
    if (
      row &&
      typeof row.version === 'string' &&
      typeof row.releaseTimestamp === 'string' &&
      typeof row.releaseDate === 'string'
    ) {
      byKey.set(`${row.version}@${row.releaseTimestamp}`, {
        version: row.version,
        releaseDate: row.releaseDate,
        releaseTimestamp: row.releaseTimestamp,
        ...(row.minimumOsVersion ? { minimumOsVersion: row.minimumOsVersion } : {}),
        ...(Number.isSafeInteger(row.fileSizeBytes) && row.fileSizeBytes > 0
          ? { fileSizeBytes: row.fileSizeBytes }
          : {}),
      });
    }
  }
  const key = `${observed.version}@${observed.releaseTimestamp}`;
  if (!byKey.has(key)) byKey.set(key, observed);
  const releases = [...byKey.values()].sort(
    (a, b) =>
      compareQqClientVersions(b.version, a.version) ||
      b.releaseTimestamp.localeCompare(a.releaseTimestamp),
  );
  return {
    schemaVersion: 1,
    source: IOS_APP_STORE_LOOKUP_URL,
    latest: releases[0] ?? observed,
    releases,
  };
}

export function serializeIosAppStoreWatch(watch) {
  return `${JSON.stringify(watch, null, 2)}\n`;
}

export function findUnmatchedIosReleases(iosWatch, entries) {
  const iosVersions = Object.values(entries ?? {})
    .filter((entry) => entry?.platform === 'ios')
    .flatMap((entry) => entry.versions ?? []);
  return (iosWatch?.releases ?? []).filter(
    (release) =>
      !iosVersions.some((v) => v === release.version || v.startsWith(`${release.version}.`)),
  );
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
  if (!candidates.length) {
    try {
      const res = await fetchImpl(TELEGRAM_UPDATELOG_URL, { signal: AbortSignal.timeout(timeout) });
      if (res.ok) candidates.push(...parseTelegramUpdates(await res.text()).android);
    } catch {
      /* 备用发现源不可用时沿用下方报错 */
    }
  }
  candidates.sort((a, b) => compareQqClientVersions(b.version, a.version));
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

async function fetchStoreAndroids(fetchImpl = fetch) {
  const stores = [
    {
      channel: '应用宝',
      source: 'android-store-yingyongbao',
      referer: 'https://im.qq.com/',
      discover: async () => {
        const res = await fetchImpl(
          'https://a.app.qq.com/o/simple.jsp?pkgname=com.tencent.mobileqq',
          {
            headers: { 'User-Agent': 'Mozilla/5.0 (Linux; Android 14; Mobile)' },
            signal: AbortSignal.timeout(timeout),
          },
        );
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const html = await res.text();
        const url = html
          .match(/https?:\/\/[a-zA-Z0-9_.-]+(?:myapp\.com|qq\.com)[^"';\s<>]+\.apk[^"';\s<>]*/)?.[0]
          ?.replace(/^http:\/\//, 'https://');
        const version =
          url?.match(/com\.tencent\.mobileqq_(\d+\.\d+\.\d+(?:\.\d+)?)\.apk/)?.[1] ??
          html.match(/版本[：:\s]*\s*([0-9]+(?:\.[0-9]+)+)/)?.[1];
        if (!url || !version) throw new Error('未解析出应用宝版本或直链');
        return { url, version };
      },
    },
    {
      channel: '华为',
      source: 'android-store-huawei',
      referer: 'https://appgallery.huawei.com/',
      discover: async () => {
        const body = new URLSearchParams({
          method: 'client.appDetailById',
          serviceType: '0',
          ver: '1.1',
          sign: 'CatGirl',
          id: 'C9319',
          package: 'com.tencent.mobileqq',
          source: 'autoList',
          deviceSpecParams: JSON.stringify({ abis: 'arm64-v8a,armeabi-v7a,armeabi' }),
        });
        const data = await fetchJson(
          'https://store-drcn.hispace.dbankcloud.com/hwmarket/api/clientApi',
          fetchImpl,
          {
            method: 'POST',
            headers: {
              'User-Agent': 'HiSpace##16.7.1.300##CatGril##MeeowPhone',
              'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
            },
            body,
          },
        );
        const item = data?.detailInfo?.[0];
        if (!item?.url || !item?.versionName) throw new Error('未解析出华为市场版本或直链');
        return { url: item.url, version: String(item.versionName).trim() };
      },
    },
    {
      channel: 'vivo',
      source: 'android-store-vivo',
      referer: 'https://appstore.vivo.com.cn/',
      discover: async () => {
        const data = await fetchJson('https://main.appstore.vivo.com.cn/port/package/', fetchImpl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
            'User-Agent': 'AndroidAppStore/13',
          },
          body: 'id=40439&app_version=55910&versioncode=16410&content_complete=1&opFlags=2147219326&opFlagV2=____f9__3wc',
        });
        const value = data?.value;
        const version = String(value?.version_name ?? '').trim();
        const url =
          String(value?.download_url ?? '').trim() ||
          'https://appstore.vivo.com.cn/appinfo/downloadApkFile?id=40439';
        if (!version) throw new Error('未解析出 vivo 市场版本');
        return { url, version };
      },
    },
    {
      channel: '应用汇',
      source: 'android-store-appchina',
      referer: 'https://m.appchina.com/',
      discover: async () => {
        const param = JSON.stringify({
          apiVer: 23,
          guid: '06b15137-908f-4f51-b035-e296d5fda1b6',
          imei: '869394021134371',
          type: 'app.detail',
          packagename: 'com.tencent.mobileqq',
          clientTime: Date.now(),
          imglevel: 3,
        });
        const data = await fetchJson('https://mobile.appchina.com/market/api', fetchImpl, {
          method: 'POST',
          headers: {
            'User-Agent': 'AppChina/Android/1.0',
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: new URLSearchParams({
            deviceId: '869394021134371',
            referer: '06b15137-908f-4f51-b035-e296d5fda1b6',
            api: 'market.MarketAPI',
            param,
          }),
        });
        if (!data?.apkUrl || !data?.versionName) throw new Error('未解析出应用汇版本或直链');
        return { url: data.apkUrl, version: String(data.versionName).trim() };
      },
    },
  ];
  const results = [];
  for (const store of stores) {
    try {
      const target = await store.discover();
      const parsed = await getAndroid(target.url, target.version, fetchImpl, {
        Referer: store.referer,
      });
      results.push({ ...parsed, channel: store.channel, source: store.source });
    } catch (error) {
      console.warn(
        `Android 商店 ${store.channel} 未更新：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return results;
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

  if (!args.includes('--skip-supplements')) {
    const tasks = [
      {
        name: 'GuZhi223 desktop',
        run: async () =>
          importSupplementDesktop(await fetchJson(SUPPLEMENT_DESKTOP, fetch), entries),
      },
      {
        name: 'GuZhi223 android_gray',
        run: async () =>
          importSupplementAndroidGray(await fetchJson(SUPPLEMENT_ANDROID_GRAY, fetch), entries),
      },
      {
        name: 'GuZhi223 android_phone/pad',
        run: async () => {
          let nextEntries = entries;
          for (const form of ['phone', 'pad']) {
            const dir = `android_${form}`;
            const files = await listGithubDirJsonFiles(
              'GuZhi223',
              'qq-subid-supplement',
              dir,
              fetch,
            );
            const records = await fetchJsonBatched(
              files.map((file) => `${GUZHI_REPO_BASE}/${dir}/${file}`),
              fetch,
            );
            nextEntries = importSupplementAndroidDir(records, form, nextEntries);
          }
          return nextEntries;
        },
      },
      {
        name: 'QQNT-Patcher',
        run: async () => importQqntPatcher(await fetchJson(QQNT_PATCHER, fetch), entries),
      },
      {
        name: 'ShiroBot presets',
        run: async () => {
          let files = SHIROBOT_FALLBACK_PRESET_FILES;
          try {
            const discovered = await listGithubDirJsonFiles(
              SHIROBOT_REPO.split('/')[0],
              SHIROBOT_REPO.split('/')[1],
              SHIROBOT_PRESET_DIR,
              fetch,
            );
            if (discovered.length) files = discovered;
          } catch (error) {
            console.warn(
              `ShiroBot 预设目录枚举失败，回退内置列表：${error instanceof Error ? error.message : String(error)}`,
            );
          }
          const fetched = await Promise.all(
            files.map(async (file) => ({
              ...(await fetchJson(`${SHIROBOT_PRESET_BASE}/${file}`, fetch)),
              _file: file,
            })),
          );
          return importShirobotPresets(fetched, entries);
        },
      },
    ];
    for (const task of tasks) {
      try {
        entries = await task.run();
      } catch (error) {
        console.warn(
          `补充源 ${task.name} 未更新：${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  const desktopSupportedPath = arg('--desktop-supported');
  if (desktopSupportedPath && existsSync(desktopSupportedPath)) {
    entries = importSupportedDesktop(
      JSON.parse(readFileSync(desktopSupportedPath, 'utf8')),
      entries,
    );
  } else if (!args.includes('--skip-supplements')) {
    try {
      entries = importSupportedDesktop(await fetchJson(SUPPORTED_DESKTOP_URL, fetch), entries);
    } catch {
      /* main 分支 supported.json 尚无 desktopBuild 或暂不可达时跳过 */
    }
  }

  if (!args.includes('--skip-android')) {
    try {
      entries = importOfficialAndroid(await fetchOfficialAndroid(), entries);
    } catch (error) {
      console.warn(
        `官方 Android 核验未更新：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    try {
      for (const grayAnchor of await fetchTelegramGrayAndroids(fetch, entries)) {
        entries = importOfficialAndroid(grayAnchor, entries, grayAnchor.source);
      }
    } catch (error) {
      console.warn(
        `Android 灰度直连核验未更新：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!args.includes('--skip-stores')) {
      for (const storeAnchor of await fetchStoreAndroids()) {
        entries = importOfficialAndroid(storeAnchor, entries, storeAnchor.source);
      }
    }
  }

  const previousIosText = existsSync(IOS_WATCH) ? readFileSync(IOS_WATCH, 'utf8') : null;
  const previousIos = previousIosText ? JSON.parse(previousIosText) : null;
  let nextIos = previousIos;
  let iosChanged = false;
  let unmatchedIos = [];
  if (!args.includes('--skip-ios')) {
    try {
      const observedIos = await fetchIosAppStoreRelease();
      nextIos = mergeIosAppStoreWatch(previousIos, observedIos);
      const nextIosText = serializeIosAppStoreWatch(nextIos);
      iosChanged = nextIosText !== previousIosText;
      if (write && iosChanged) {
        mkdirSync(dirname(IOS_WATCH), { recursive: true });
        writeFileSync(IOS_WATCH, nextIosText);
      }
      unmatchedIos = findUnmatchedIosReleases(nextIos, entries);
      if (unmatchedIos.length) {
        console.warn(
          `iOS App Store 新版待补 SubID：${unmatchedIos.map((item) => `${item.version} (${item.releaseDate})`).join(', ')}`,
        );
      }
    } catch (error) {
      console.warn(
        `iOS App Store 巡检未更新：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  const next = serializeCatalog(entries, previous);
  const text = serialize(next);
  if (write) {
    if (text !== readFileSync(CATALOG, 'utf8')) writeFileSync(CATALOG, text);
  } else if (!check) process.stdout.write(text);
  const catalogChanged =
    JSON.stringify(previous.entries) !== JSON.stringify(next.entries) ||
    JSON.stringify(previous.sources) !== JSON.stringify(next.sources);
  const changed = catalogChanged || iosChanged;
  if (process.env.GITHUB_OUTPUT) {
    const iosLines = nextIos?.latest
      ? `ios_version=${nextIos.latest.version}\nios_release_date=${nextIos.latest.releaseDate}\nios_unmatched=${unmatchedIos.map((item) => item.version).join(',')}\n`
      : '';
    writeFileSync(
      process.env.GITHUB_OUTPUT,
      `changed=${changed}\ncatalog_changed=${catalogChanged}\nios_changed=${iosChanged}\nentries=${Object.keys(next.entries).length}\n${iosLines}`,
      { flag: 'a' },
    );
  }
  if (check && changed) {
    if (catalogChanged)
      console.error(
        `QQ 构建目录落后，新增或变化 ${Object.keys(next.entries).length - Object.keys(previous.entries).length} 个 ID`,
      );
    if (iosChanged)
      console.error(`iOS App Store 巡检记录落后，最新版本为 ${nextIos?.latest?.version ?? '未知'}`);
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
