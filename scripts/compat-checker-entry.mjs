// compat 固定 checker 入口：只开放 `self-check --request <json> --output <json>`。
// 构建时把本文件与校验逻辑打成单一 SEA 可执行文件，来源证明随可执行文件放置。
import { createRequire } from 'node:module';
import { getAsset, isSea } from 'node:sea';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute } from 'node:path';
import releaseRoot from '../packages/native/src/release-root.json' with { type: 'json' };
import {
  COMPAT_TARGETS,
  compatTargetForRuntime,
  isSha256Hex,
  platformForTarget,
  sanitizeText,
  sanitizeUrl,
} from './compat-contract.mjs';
import {
  classifyCompatError,
  createCompatError,
  runCompatSelfCheck,
  verifyCompatCheckerSelf,
  verifyNativeBundle,
} from './compat-checker.mjs';

function parseArgs(argv) {
  let args = [...argv];
  if (args[0] === process.execPath || args[0] === basename(process.execPath)) args = args.slice(1);
  if (args[0] !== 'self-check')
    throw createCompatError('FORMAT_ERROR', '只支持固定的 self-check 入口');
  args = args.slice(1);
  const options = {};
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i];
    const value = args[i + 1];
    if ((flag !== '--request' && flag !== '--output') || !value || options[flag]) {
      throw createCompatError('FORMAT_ERROR', '固定自检参数异常');
    }
    options[flag] = value;
  }
  if (!options['--request'] || !options['--output'])
    throw createCompatError('FORMAT_ERROR', '缺少 --request 或 --output');
  return { requestPath: options['--request'], outputPath: options['--output'] };
}

function readCheckerDescriptor() {
  if (!isSea()) throw createCompatError('HOST_CONTRACT_MISMATCH', '必须在固定 SEA checker 中运行');
  let descriptor;
  try {
    descriptor = JSON.parse(getAsset('checker.json', 'utf8'));
  } catch {
    throw createCompatError('HOST_CONTRACT_MISMATCH', 'checker 缺少内置版本描述');
  }
  if (
    descriptor?.schemaVersion !== 1 ||
    typeof descriptor.checkerVersion !== 'string' ||
    !descriptor.checkerVersion ||
    !COMPAT_TARGETS[descriptor.target]
  )
    throw createCompatError('HOST_CONTRACT_MISMATCH', 'checker 内置版本描述无效');
  return descriptor;
}

function requireString(value, label) {
  if (typeof value !== 'string' || !value)
    throw createCompatError('FORMAT_ERROR', `请求缺少 ${label}`);
  return value;
}

function requirePath(value, label) {
  const text = requireString(value, label);
  if (!isAbsolute(text)) throw createCompatError('FORMAT_ERROR', `${label} 必须是绝对路径`);
  return text;
}

function parseRequest(requestPath) {
  let request;
  let raw;
  try {
    raw = readFileSync(requestPath, 'utf8');
  } catch (error) {
    throw createCompatError('MISSING_ARTIFACT', '自检请求文件无法读取', error);
  }
  try {
    request = JSON.parse(raw);
  } catch (error) {
    throw createCompatError('FORMAT_ERROR', '自检请求不是有效 JSON', error);
  }
  if (!request || typeof request !== 'object' || Array.isArray(request))
    throw createCompatError('FORMAT_ERROR', '自检请求格式异常');
  if (request.schemaVersion !== 1)
    throw createCompatError('HOST_CONTRACT_MISMATCH', '自检请求版本不受支持');
  const target = requireString(request.target, 'target');
  if (!COMPAT_TARGETS[target]) throw createCompatError('HOST_CONTRACT_MISMATCH', '未知目标');
  if (request.platform !== platformForTarget(target))
    throw createCompatError('HOST_CONTRACT_MISMATCH', '平台键与 target 不一致');
  const url = requireString(request.url, 'url');
  if (sanitizeUrl(url) !== url)
    throw createCompatError('FORMAT_ERROR', '请求 URL 含临时参数或 fragment');
  const checker = request.checker;
  if (!checker || typeof checker !== 'object')
    throw createCompatError('FORMAT_ERROR', '请求缺少 checker 关联');
  if (!requireString(checker.version, 'checker.version') || !isSha256Hex(checker.sha256))
    throw createCompatError('FORMAT_ERROR', 'checker 版本或摘要格式异常');
  const native = request.native;
  if (!native || typeof native !== 'object')
    throw createCompatError('FORMAT_ERROR', '请求缺少 native 关联');
  if (
    !requireString(native.tag, 'native.tag') ||
    !requireString(native.commit, 'native.commit') ||
    !isSha256Hex(native.manifestSha256) ||
    !isSha256Hex(native.sha256)
  )
    throw createCompatError('FORMAT_ERROR', 'native 版本锚关联格式异常');
  if (!isSha256Hex(request.wrapperSha256))
    throw createCompatError('FORMAT_ERROR', 'wrapper 摘要格式异常');
  if (request.installerSha256 !== undefined && !isSha256Hex(request.installerSha256))
    throw createCompatError('FORMAT_ERROR', '安装包摘要格式异常');
  return {
    schemaVersion: 1,
    target,
    platform: request.platform,
    qqVersion: requireString(request.qqVersion, 'qqVersion'),
    url,
    installerSha256: request.installerSha256 ?? null,
    wrapperPath: requirePath(request.wrapperPath, 'wrapperPath'),
    wrapperSha256: request.wrapperSha256.toLowerCase(),
    nativePath: requirePath(request.nativePath, 'nativePath'),
    manifestPath: requirePath(request.manifestPath, 'manifestPath'),
    manifestSigPath: requirePath(request.manifestSigPath, 'manifestSigPath'),
    checker: {
      version: checker.version,
      sha256: checker.sha256.toLowerCase(),
    },
    native: {
      tag: native.tag,
      commit: native.commit,
      manifestSha256: native.manifestSha256.toLowerCase(),
      sha256: native.sha256.toLowerCase(),
    },
  };
}

function scrubEnvironment() {
  for (const name of [
    'NODE_OPTIONS',
    'NODE_PATH',
    'ELECTRON_RUN_AS_NODE',
    'NINEBIRD_DEV_LEASE',
    'NINEBIRD_ROOT_PUBKEY_HEX',
    'WEQ_NATIVE_DIR',
    'WEQ_FORCE_PACKAGED_PROVENANCE',
    'GH_TOKEN',
    'GITHUB_TOKEN',
  ])
    delete process.env[name];
}

function writeResult(outputPath, payload) {
  const temp = `${outputPath}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, outputPath);
}

function findOutputArg(argv) {
  const index = argv.lastIndexOf('--output');
  return index >= 0 && argv[index + 1] ? argv[index + 1] : undefined;
}

function main() {
  const rawArgs = process.argv.slice(1);
  let outputPath = findOutputArg(rawArgs);
  try {
    const options = parseArgs(rawArgs);
    outputPath = options.outputPath;
    const descriptor = readCheckerDescriptor();
    const request = parseRequest(options.requestPath);
    const runtimeTarget = compatTargetForRuntime(process.platform, process.arch);
    if (descriptor.target !== runtimeTarget || request.target !== runtimeTarget)
      throw createCompatError('HOST_CONTRACT_MISMATCH', 'checker 目标与当前运行平台不一致');
    if (descriptor.checkerVersion !== request.checker.version)
      throw createCompatError('HOST_CONTRACT_MISMATCH', 'checker 版本与版本锚不一致');
    const self = verifyCompatCheckerSelf({
      execPath: process.execPath,
      platform: process.platform,
      arch: process.arch,
      expectedTarget: descriptor.target,
      expectedSha256: request.checker.sha256,
    });
    const pin = {
      tag: request.native.tag,
      commit: request.native.commit,
      manifestSha256: request.native.manifestSha256,
      platforms: { [request.target]: { sha256: request.native.sha256 } },
    };
    verifyNativeBundle({
      nativePath: request.nativePath,
      manifestPath: request.manifestPath,
      manifestSigPath: request.manifestSigPath,
      target: request.target,
      pin,
      publicKey: releaseRoot.compressedP256,
    });
    scrubEnvironment();
    const requireFromExec = createRequire(process.execPath);
    const binding = requireFromExec(request.nativePath);
    const result = runCompatSelfCheck({
      binding,
      wrapperPath: request.wrapperPath,
      target: request.target,
      expectedWrapperSha256: request.wrapperSha256,
      paths: [
        request.wrapperPath,
        request.nativePath,
        request.manifestPath,
        request.manifestSigPath,
        dirname(process.execPath),
        dirname(options.requestPath),
        dirname(outputPath),
      ],
    });
    writeResult(outputPath, {
      schemaVersion: 1,
      target: request.target,
      checkerVersion: descriptor.checkerVersion,
      checkerSha256: self.sha256,
      ok: result.ok,
      classification: result.classification,
      errorCode: result.ok ? null : result.hostErrorCode || result.errorCode,
      error: result.ok ? null : sanitizeText(result.error, { paths: [request.wrapperPath] }),
      host: result.host,
      report: result.report,
      vmDirect: result.vmDirect,
      wrapperSha256: result.wrapperSha256,
    });
    process.exitCode = result.ok ? 0 : 1;
  } catch (error) {
    const info = classifyCompatError(error);
    const paths = [dirname(process.execPath), outputPath ? dirname(outputPath) : ''];
    const payload = {
      schemaVersion: 1,
      ok: false,
      classification: info.classification,
      errorCode: info.errorCode,
      error: sanitizeText(info.error, { paths }),
      report: null,
      vmDirect: false,
    };
    if (outputPath) {
      try {
        writeResult(outputPath, payload);
      } catch {
        // 输出文件不可写时仍返回非零，由上层归类为 crash/format-error。
      }
    }
    process.stderr.write(
      `[compat-checker] ${info.classification}${info.errorCode ? ` ${info.errorCode}` : ''} ${sanitizeText(info.error, { limit: 160 })}\n`,
    );
    process.exitCode = 1;
  }
}

main();
