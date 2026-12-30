/**
 * 把 compat job 产出的报告合并进 `versions/supported.json`。
 *
 * 输入是 `reports/<artifact>/result.json`（artifact 名是 `signcheck-<platform>`），
 * 由 `.github/workflows/qq-version-watch.yml` 的 compat job 上传。
 *
 * 写仓前必须核对：来源 schema、矩阵平台、最新版本与包 URL、native 版本锚、
 * compat checker 版本锚、生成时间与成功条件。错配、陈旧或格式异常的报告拒绝；
 * 失败/拒绝/缺产物/超时/崩溃/格式异常都不登记，pending 保留。
 *
 * 只由 CI 调用；本地复现时把 artifact 下载到 `reports/` 再跑：
 *
 *   node scripts/merge-version-reports.mjs
 */

import fs from 'node:fs';

import { pathToFileURL } from 'node:url';
import {
  COMPAT_REPORT_MAX_AGE_MS,
  COMPAT_REPORT_SCHEMA,
  NATIVE_PIN_FILE,
  COMPAT_CHECKER_ANCHOR,
  isSha256Hex,
  platformForTarget,
  sanitizeUrl,
  targetForPlatform,
} from './compat-contract.mjs';
import {
  isCompatCompatible,
  isVmDirect,
  normalizeCompatReport,
  validateCheckerAnchor,
} from './compat-checker.mjs';

const SUPPORTED = 'versions/supported.json';
const REPORTS = 'reports';
const LATEST = 'versions/latest.json';

export function mergeDesktopBuilds(previous, incoming) {
  const seen = new Map();
  const push = (item) => {
    if (!item || typeof item !== 'object' || !item.subAppId || !item.version) return;
    const key = [
      String(item.subAppId),
      String(item.platform ?? ''),
      String(item.version),
      String(item.architecture ?? ''),
    ].join('|');
    seen.set(key, item);
  };
  if (Array.isArray(previous?.desktopBuilds)) {
    for (const item of previous.desktopBuilds) push(item);
  }
  push(previous?.desktopBuild);
  push(incoming);
  return [...seen.values()];
}

export function mergeSupportedEntry(list, entry) {
  const at = list.findIndex((v) => v.version === entry.version);
  const previous = at >= 0 ? list[at] : undefined;
  const desktopBuilds = mergeDesktopBuilds(previous, entry.desktopBuild);
  const merged = {
    ...entry,
    ...(desktopBuilds.length ? { desktopBuilds } : {}),
  };
  if (at >= 0) list[at] = merged;
  else list.push(merged);
  // 新版本在前，方便人看。
  list.sort((a, b) => (a.version < b.version ? 1 : -1));
  return merged;
}

function cleanDesktopBuild(value) {
  if (!value || typeof value !== 'object' || !value.subAppId || !value.version) return undefined;
  return {
    ...(typeof value.platform === 'string' ? { platform: value.platform } : {}),
    version: String(value.version),
    subAppId: String(value.subAppId),
    ...(typeof value.qua === 'string' ? { qua: value.qua } : {}),
    ...(typeof value.architecture === 'string' ? { architecture: value.architecture } : {}),
  };
}

function invalid(reportPath, reason) {
  const error = new Error(`拒绝报告 ${reportPath}: ${reason}`);
  error.code = 'INVALID_COMPAT_REPORT';
  return error;
}

/**
 * 校验一份兼容性报告与本次矩阵、版本清单、native pin、compat checker 锚的关联。
 * 返回 { kind: 'verified' | 'skipped' | 'failed', ... }；错配/陈旧直接抛出。
 */
export function validateVersionReport(
  report,
  {
    reportPath = 'reports/result.json',
    directory = 'result.json',
    platform: platformFromDir,
    expectedPlatforms,
    latest,
    pin,
    anchor,
    now = Date.now(),
    maxAgeMs = COMPAT_REPORT_MAX_AGE_MS,
  },
) {
  if (!report || typeof report !== 'object' || Array.isArray(report))
    throw invalid(reportPath, '不是 JSON 对象');
  if (report.schemaVersion !== COMPAT_REPORT_SCHEMA)
    throw invalid(reportPath, `不支持的 schemaVersion=${report.schemaVersion}`);
  const platform =
    directory === 'result.json' ? report.platform : directory.replace(/^signcheck-/, '');
  if (!platform || (report.platform && report.platform !== platform))
    throw invalid(reportPath, '缺少平台或平台与 artifact 目录不一致');
  if (platformFromDir && platform !== platformFromDir)
    throw invalid(reportPath, '平台与期望矩阵不一致');
  let target;
  try {
    target = targetForPlatform(platform);
  } catch {
    throw invalid(reportPath, `未知平台 ${platform}`);
  }
  if (report.target !== target || platformForTarget(target) !== platform)
    throw invalid(reportPath, 'target 与平台映射不一致');
  if (Array.isArray(expectedPlatforms) && !expectedPlatforms.includes(platform))
    throw invalid(reportPath, `平台 ${platform} 不在本轮矩阵中`);
  const latestEntry = latest?.versions?.[platform];
  if (!latestEntry) throw invalid(reportPath, `latest.json 缺少平台 ${platform}`);
  if (report.version !== latestEntry.version)
    throw invalid(reportPath, `版本 ${report.version} 不是当前最新 ${latestEntry.version}`);
  const expectedUrl = sanitizeUrl(latestEntry.url ?? '');
  if (!report.url || sanitizeUrl(report.url) !== expectedUrl || report.url !== expectedUrl)
    throw invalid(reportPath, '包 URL 与当前版本清单不一致');
  if (typeof report.generatedAt !== 'string') throw invalid(reportPath, '缺少 generatedAt');
  const generatedAt = Date.parse(report.generatedAt);
  if (!Number.isFinite(generatedAt)) throw invalid(reportPath, 'generatedAt 无效');
  if (generatedAt > now + 5 * 60 * 1000) throw invalid(reportPath, 'generatedAt 晚于当前时间');
  if (now - generatedAt > maxAgeMs) throw invalid(reportPath, '报告已过期');
  if (report.skipped) {
    if (report.skipped !== 'cdn-not-ready')
      throw invalid(reportPath, `未知跳过原因 ${report.skipped}`);
    if (report.ok === true) throw invalid(reportPath, '跳过报告不能标记 ok');
    return { kind: 'skipped', platform, target, reason: report.skipped };
  }
  if (report.ok !== true) {
    const classification = report.classification;
    if (
      ![
        'incompatible',
        'rejected',
        'missing-artifact',
        'timeout',
        'crash',
        'format-error',
        'workdir-error',
      ].includes(classification)
    )
      throw invalid(reportPath, `失败报告缺少明确分类（${classification ?? '空'}）`);
    return { kind: 'failed', platform, target, classification, errorCode: report.errorCode };
  }
  if (report.classification !== 'ok') throw invalid(reportPath, '成功报告必须 classification=ok');
  if (!isSha256Hex(report.packageSha256)) throw invalid(reportPath, '缺少有效安装包摘要');
  if (!isSha256Hex(report.wrapperSha256)) throw invalid(reportPath, '缺少有效 wrapper 摘要');
  if (!pin || typeof pin !== 'object') throw invalid(reportPath, '缺少 native 版本锚');
  const pinMeta = pin.platforms?.[target];
  if (
    !report.native ||
    report.native.tag !== pin.tag ||
    (pin.commit && report.native.commit !== pin.commit) ||
    (pin.manifestSha256 &&
      String(report.native.manifestSha256).toLowerCase() !== pin.manifestSha256.toLowerCase()) ||
    !pinMeta ||
    !isSha256Hex(pinMeta.sha256) ||
    String(report.native.sha256).toLowerCase() !== pinMeta.sha256.toLowerCase()
  )
    throw invalid(reportPath, '报告 native 关联与当前版本锚不符');
  if (!anchor || typeof anchor !== 'object')
    throw invalid(reportPath, '缺少 compat checker 版本锚');
  let anchorConfig;
  try {
    anchorConfig = validateCheckerAnchor(anchor, target);
  } catch (error) {
    throw invalid(
      reportPath,
      `compat checker 版本锚不可用：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (
    !report.checker ||
    report.checker.version !== anchorConfig.checkerVersion ||
    String(report.checker.sha256).toLowerCase() !== anchorConfig.release.target.sha256
  )
    throw invalid(reportPath, '报告 checker 关联与当前版本锚不符');
  let normalized;
  try {
    normalized = normalizeCompatReport(report.report);
  } catch {
    throw invalid(reportPath, '兼容性报告格式异常');
  }
  if (!isCompatCompatible(normalized))
    throw invalid(
      reportPath,
      '兼容性条件不满足（需要 succeeded=3、failures=0 与有效 signCoreRva）',
    );
  if (report.vmDirect !== isVmDirect(normalized))
    throw invalid(reportPath, 'vmDirect 与报告内容不一致');
  if (report.signList !== undefined) {
    const list = report.signList;
    if (!list || typeof list !== 'object' || Array.isArray(list) || list.ok !== true)
      throw invalid(reportPath, '签名列表提取未通过');
    if (list.target !== target || !Array.isArray(list.mode2) || !Array.isArray(list.mode3))
      throw invalid(reportPath, '签名列表格式或目标与报告不一致');
    if (
      typeof list.wrapperSha256 === 'string' &&
      list.wrapperSha256.toLowerCase() !== report.wrapperSha256.toLowerCase()
    )
      throw invalid(reportPath, '签名列表 wrapper 摘要与报告不一致');
  }
  return { kind: 'verified', platform, target, report, normalized };
}

/**
 * 纯内存合并入口（供 CLI 与离线测试使用）。
 * reports: [{ directory, report, reportPath }]
 */
export function mergeVersionReports({
  supported,
  latest,
  pin,
  anchor,
  reports,
  expectedPlatforms,
  now = Date.now(),
  maxAgeMs = COMPAT_REPORT_MAX_AGE_MS,
}) {
  const next = structuredClone(supported ?? {});
  next.platforms ??= {};
  next.pending ??= [];
  const seen = new Set();
  let verified = 0;
  let skipped = 0;
  let failed = 0;
  const failures = [];

  for (const item of reports) {
    const { directory, report, reportPath = `reports/${directory}/result.json` } = item;
    const result = validateVersionReport(report, {
      reportPath,
      directory,
      expectedPlatforms,
      latest,
      pin,
      anchor,
      now,
      maxAgeMs,
    });
    seen.add(result.platform);
    if (result.kind === 'skipped') {
      skipped += 1;
      continue;
    }
    if (result.kind === 'failed') {
      failed += 1;
      failures.push({
        platform: result.platform,
        classification: result.classification,
        errorCode: result.errorCode ?? null,
      });
      continue;
    }
    verified += 1;
    if (!next.platforms[result.platform]) next.platforms[result.platform] = [];
    const list = next.platforms[result.platform];
    const r = result.normalized;
    const desktopBuild = cleanDesktopBuild(report.desktopBuild);
    const entry = {
      version: report.version,
      url: sanitizeUrl(report.url),
      verifiedAt: new Date(now).toISOString(),
      sign: {
        ok: true,
        signCoreRva: r.signCoreRva,
        vmRva: r.vmRva,
        vmKind: r.vmKind,
        pathUsed: r.pathUsed,
        succeeded: r.succeeded,
        failures: r.failures,
      },
      ...(desktopBuild ? { desktopBuild } : {}),
    };
    mergeSupportedEntry(list, entry);
    // 只清掉**这一个**平台在这个版本上的 pending；别的平台原样保留。
    next.pending = next.pending.filter(
      (p) =>
        !(
          p.platform === result.platform &&
          p.version === entry.version &&
          sanitizeUrl(p.url ?? '') === entry.url
        ),
    );
  }

  if (Array.isArray(expectedPlatforms)) {
    const missing = expectedPlatforms.filter((platform) => !seen.has(platform));
    if (missing.length) throw new Error(`缺少期望矩阵平台的报告：${missing.join(', ')}`);
  }
  if (!verified && !skipped) throw new Error('没有可登记的验证报告');
  return { supported: next, verified, skipped, failed, failures };
}

function readJson(file, label) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`读取${label}失败：${error instanceof Error ? error.message : error}`);
  }
}

function main() {
  const supported = readJson(SUPPORTED, ' supported.json ');
  const latest = readJson(LATEST, ' latest.json ');
  const pin = readJson(NATIVE_PIN_FILE, ' native/pinned.json ');
  const anchor = readJson(COMPAT_CHECKER_ANCHOR, ' compat/checker.json ');
  const dirs = fs.existsSync(REPORTS) ? fs.readdirSync(REPORTS).sort() : [];
  const reports = [];
  for (const dir of dirs) {
    const flat = dir === 'result.json';
    const reportPath = flat ? `${REPORTS}/result.json` : `${REPORTS}/${dir}/result.json`;
    if (!fs.existsSync(reportPath)) {
      console.log(`${dir}: 没有报告，跳过`);
      continue;
    }
    let report;
    try {
      report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    } catch (error) {
      throw invalid(
        reportPath,
        `不是有效 JSON（${error instanceof Error ? error.message : error}）`,
      );
    }
    reports.push({ directory: dir, report, reportPath });
  }
  let expectedPlatforms;
  if (process.env.EXPECTED_MATRIX) {
    const matrix = JSON.parse(process.env.EXPECTED_MATRIX);
    expectedPlatforms = matrix.map((entry) => (typeof entry === 'string' ? entry : entry.platform));
  }
  const result = mergeVersionReports({
    supported,
    latest,
    pin,
    anchor,
    reports,
    expectedPlatforms,
  });
  fs.writeFileSync(SUPPORTED, `${JSON.stringify(result.supported, null, 2)}\n`);
  console.log(`verified=${result.verified} skipped=${result.skipped} failed=${result.failed}`);
  for (const failure of result.failures) {
    console.log(
      `${failure.platform}: 未通过验证（${failure.classification}${failure.errorCode ? ` ${failure.errorCode}` : ''}），不登记`,
    );
  }

  const output = process.env.GITHUB_OUTPUT;
  if (output) {
    fs.appendFileSync(
      output,
      `verified=${result.verified}\nskipped=${result.skipped}\nfailed=${result.failed}\n`,
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
