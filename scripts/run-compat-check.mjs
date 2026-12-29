#!/usr/bin/env node
/**
 * 受控 compat checker 的宿主侧执行器：只做输入校验、隔离目录与子进程边界。
 *
 * 流程：
 *   1. 读取 agent 版本锚（compat/checker.json）与 native 版本锚（native/pinned.json）；
 *   2. 在启动前核对 checker/native 的目标、来源证明、摘要与版本；
 *   3. 把 checker、证明与 native 放进独立临时目录，清空凭据/注入类环境变量后执行；
 *   4. 子进程超时、崩溃、缺产物、拒绝、格式异常分别归类，生成脱敏报告。
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  closeSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import releaseRoot from '../packages/native/src/release-root.json' with { type: 'json' };
import {
  COMPAT_CHECKER_ANCHOR,
  COMPAT_REPORT_MAX_AGE_MS,
  COMPAT_REPORT_SCHEMA,
  COMPAT_TARGETS,
  NATIVE_PIN_FILE,
  compatHostName,
  isSha256Hex,
  platformForTarget,
  sanitizeText,
  sanitizeUrl,
  targetForPlatform,
} from './compat-contract.mjs';
import {
  COMPAT_CLASSIFICATIONS,
  classifyCompatError,
  createCompatError,
  isCompatCompatible,
  isVmDirect,
  normalizeCompatReport,
  validateCheckerAnchor,
  validateNativePin,
  verifyNativeBundle,
} from './compat-checker.mjs';
import { verifyHostBytes } from './compat-host.mjs';
import { extractDesktopBuildFromBuffer } from './extract-qq-desktop-build.mjs';

export { COMPAT_REPORT_MAX_AGE_MS, validateCheckerAnchor };

function readJson(file, label) {
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT')
      throw createCompatError('MISSING_ARTIFACT', `${label}缺失`, error);
    throw createCompatError('FORMAT_ERROR', `${label}无法读取`, error);
  }
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw createCompatError('FORMAT_ERROR', `${label}不是有效 JSON`, error);
  }
}

function assertRegular(path, label, { executable = false } = {}) {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR')
      throw createCompatError('MISSING_ARTIFACT', `${label}缺失`, error);
    throw createCompatError('MISSING_ARTIFACT', `${label}无法访问`, error);
  }
  if (!stat.isFile() || stat.isSymbolicLink())
    throw createCompatError('HOST_PROOF_INVALID', `${label}必须是普通文件`);
  if (executable && process.platform !== 'win32' && !(stat.mode & 0o111))
    throw createCompatError('HOST_PROOF_INVALID', `${label}缺少执行权限`);
  return stat;
}

function sha256FileHex(file) {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(256 * 1024);
  const fd = openSync(file, 'r');
  try {
    for (;;) {
      const n = readSync(fd, buffer);
      if (!n) return hash.digest('hex');
      hash.update(buffer.subarray(0, n));
    }
  } finally {
    closeSync(fd);
  }
}

export function verifyCheckerArtifacts({ anchor, target, checkerDir, publicKeys }) {
  const config = validateCheckerAnchor(anchor, target);
  const imagePath = join(checkerDir, config.release.target.asset);
  const proofPath = join(checkerDir, config.release.target.proofAsset);
  const imageStat = assertRegular(imagePath, 'compat checker 可执行文件');
  const proofStat = assertRegular(proofPath, 'compat checker 证明文件');
  if (proofStat.size !== 64)
    throw createCompatError('HOST_PROOF_INVALID', 'compat checker 证明文件长度异常');
  const image = readFileSync(imagePath);
  const proof = readFileSync(proofPath);
  const imageSha = createHash('sha256').update(image).digest('hex');
  const proofSha = createHash('sha256').update(proof).digest('hex');
  if (imageSha !== config.release.target.sha256.toLowerCase())
    throw createCompatError('HOST_PROOF_INVALID', 'compat checker 摘要与版本锚不一致');
  if (proofSha !== config.release.target.proofSha256.toLowerCase())
    throw createCompatError('HOST_PROOF_INVALID', 'compat checker 证明摘要与版本锚不一致');
  if (!verifyHostBytes({ image, proof, publicKeys }))
    throw createCompatError('HOST_PROOF_INVALID', 'compat checker 来源证明验证失败');
  return {
    ...config,
    imagePath,
    proofPath,
    imageSha256: imageSha,
    proofSha256: proofSha,
    imageSize: imageStat.size,
  };
}

/**
 * 创建受控隔离工作目录：按需创建 WORK_ROOT 父目录（包括 runner.temp 下尚未存在的
 * compat-run），校验已有路径是普通可写目录，再在下面 mkdtemp。路径错误/不可写/非目录
 * 明确归为 workdir-error，不误判为缺产物。
 */
export function createControlledRunDir(workRoot) {
  if (typeof workRoot !== 'string' || !workRoot)
    throw createCompatError('WORKDIR_ERROR', '缺少隔离工作目录参数');
  try {
    let stat;
    try {
      stat = lstatSync(workRoot);
    } catch (error) {
      if (error?.code === 'ENOENT') stat = null;
      else throw error;
    }
    if (!stat) {
      mkdirSync(workRoot, { recursive: true, mode: 0o700 });
      stat = lstatSync(workRoot);
    }
    if (stat.isSymbolicLink() || !stat.isDirectory())
      throw createCompatError('WORKDIR_ERROR', '隔离工作目录路径不是普通目录');
    accessSync(workRoot, fsConstants.W_OK | fsConstants.X_OK);
    return mkdtempSync(join(workRoot, 'weq-compat-run-'));
  } catch (error) {
    if (error?.code === 'WORKDIR_ERROR') throw error;
    throw createCompatError(
      'WORKDIR_ERROR',
      `无法创建隔离工作目录（${error?.code ?? 'ERROR'}）`,
      error,
    );
  }
}

/** 校验 checker 与 native 输入，供 --verify-inputs 与正式执行共用。 */
export function prepareCompatInputs({
  target,
  pinPath,
  anchorPath,
  nativeDir,
  checkerDir,
  publicKeys,
  nativePublicKey = releaseRoot.compressedP256,
  pin: pinInput,
  anchor: anchorInput,
}) {
  const spec = COMPAT_TARGETS[target];
  if (!spec) throw createCompatError('HOST_CONTRACT_MISMATCH', `未知目标 ${target}`);
  const pin = pinInput ?? readJson(pinPath ?? NATIVE_PIN_FILE, 'native 版本锚');
  const anchor =
    anchorInput ?? readJson(anchorPath ?? COMPAT_CHECKER_ANCHOR, 'compat checker 版本锚');
  const pinMeta = validateNativePin(pin, target);
  const nativePath = join(nativeDir, spec.nativeAsset);
  const manifestPath = join(nativeDir, 'manifest.json');
  const manifestSigPath = join(nativeDir, 'manifest.json.sig');
  const native = verifyNativeBundle({
    nativePath,
    manifestPath,
    manifestSigPath,
    target,
    pin,
    publicKey: nativePublicKey,
  });
  const checker = verifyCheckerArtifacts({ anchor, target, checkerDir, publicKeys });
  return {
    pin,
    pinMeta,
    anchor,
    checker,
    native,
    nativePath,
    manifestPath,
    manifestSigPath,
  };
}

function cleanChildEnv(baseEnv, isolatedRoot) {
  const keep = new Set([
    'PATH',
    'LANG',
    'LC_ALL',
    'TZ',
    'SystemRoot',
    'WINDIR',
    'ComSpec',
    'PATHEXT',
    'ProgramFiles',
    'ProgramFiles(x86)',
    'CommonProgramFiles',
    'CommonProgramFiles(x86)',
    'NUMBER_OF_PROCESSORS',
    'PROCESSOR_ARCHITECTURE',
    'OS',
  ]);
  const env = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value !== undefined && keep.has(key)) env[key] = value;
  }
  const home = join(isolatedRoot, 'home');
  const temp = join(isolatedRoot, 'tmp');
  const logs = join(isolatedRoot, 'logs');
  mkdirSync(home, { recursive: true });
  mkdirSync(temp, { recursive: true });
  mkdirSync(logs, { recursive: true });
  return {
    ...env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    TMPDIR: temp,
    TEMP: temp,
    TMP: temp,
    WEQ_LOG_DIR: logs,
  };
}

function extractDesktopBuild(wrapperPath, target, version, url) {
  try {
    const major = join(dirname(wrapperPath), 'major.node');
    if (!existsSync(major)) return undefined;
    const stat = lstatSync(major);
    if (!stat.isFile() || stat.isSymbolicLink()) return undefined;
    return extractDesktopBuildFromBuffer(readFileSync(major), {
      platform: platformForTarget(target),
      version,
      url,
    });
  } catch {
    return undefined;
  }
}

export function createSkippedCompatResult({
  platform,
  target = targetForPlatform(platform),
  version,
  url,
  now = Date.now(),
}) {
  if (!platform || !target) throw new Error('缺少平台');
  const clean = {
    schemaVersion: COMPAT_REPORT_SCHEMA,
    platform,
    target,
    version,
    url: sanitizeUrl(url),
    generatedAt: new Date(now).toISOString(),
    ok: false,
    skipped: 'cdn-not-ready',
    classification: 'cdn-not-ready',
  };
  return clean;
}

function sanitizeFailureResult(base, error, options = {}) {
  const info = classifyCompatError(error);
  return {
    ...base,
    ok: false,
    classification: info.classification,
    ...(info.errorCode ? { errorCode: info.errorCode } : {}),
    error: sanitizeText(info.error, { paths: options.paths ?? [] }),
    report: null,
    vmDirect: false,
  };
}

function writeJsonFile(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, file);
}

export function validateChildEnvelope(envelope, context) {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope))
    throw createCompatError('FORMAT_ERROR', 'checker 输出不是对象');
  if (envelope.schemaVersion !== 1)
    throw createCompatError('FORMAT_ERROR', 'checker 输出 schema 不受支持');
  if (envelope.target !== undefined && envelope.target !== context.target)
    throw createCompatError('FORMAT_ERROR', 'checker 输出目标与请求不一致');
  if (envelope.checkerVersion !== undefined && envelope.checkerVersion !== context.checkerVersion)
    throw createCompatError('FORMAT_ERROR', 'checker 输出版本与版本锚不一致');
  if (envelope.checkerSha256 !== undefined && envelope.checkerSha256 !== context.checkerSha256)
    throw createCompatError('FORMAT_ERROR', 'checker 输出摘要与版本锚不一致');
  if (!COMPAT_CLASSIFICATIONS.includes(envelope.classification))
    throw createCompatError('FORMAT_ERROR', 'checker 输出分类无效');
  if (envelope.ok === true) {
    if (envelope.target !== context.target)
      throw createCompatError('FORMAT_ERROR', 'checker 输出目标与请求不一致');
    if (envelope.checkerVersion !== context.checkerVersion)
      throw createCompatError('FORMAT_ERROR', 'checker 输出版本与版本锚不一致');
    if (envelope.checkerSha256 !== context.checkerSha256)
      throw createCompatError('FORMAT_ERROR', 'checker 输出摘要与版本锚不一致');
    if (envelope.classification !== 'ok')
      throw createCompatError('FORMAT_ERROR', 'checker 成功结论与分类不一致');
    if (
      envelope.host?.apiVersion !== 1 ||
      envelope.host?.role !== 'compat' ||
      envelope.host?.authenticated !== true ||
      envelope.host?.hostAuthorization !== 'verified' ||
      !Array.isArray(envelope.host?.capabilities) ||
      !envelope.host.capabilities.includes('compat.selfcheck')
    )
      throw createCompatError('FORMAT_ERROR', 'checker 宿主能力证明不完整');
    const report = normalizeCompatReport(envelope.report);
    if (!isCompatCompatible(report))
      throw createCompatError('INCOMPATIBLE', 'checker 报告不满足兼容条件');
    if (isVmDirect(report) !== envelope.vmDirect)
      throw createCompatError('FORMAT_ERROR', 'checker vmDirect 与报告不一致');
    if (envelope.wrapperSha256 !== context.wrapperSha256)
      throw createCompatError('FORMAT_ERROR', 'checker wrapper 摘要与请求不一致');
    return {
      ok: true,
      classification: 'ok',
      errorCode: null,
      error: null,
      host: {
        apiVersion: 1,
        role: 'compat',
        authenticated: true,
        hostAuthorization: 'verified',
        capabilities: ['compat.selfcheck'],
      },
      report,
      vmDirect: envelope.vmDirect,
    };
  }
  if (envelope.ok !== false) throw createCompatError('FORMAT_ERROR', 'checker 输出缺少 ok 结论');
  const report =
    envelope.report && typeof envelope.report === 'object'
      ? normalizeCompatReport(envelope.report)
      : null;
  return {
    ok: false,
    classification: envelope.classification,
    errorCode:
      typeof envelope.errorCode === 'string' && envelope.errorCode.length <= 80
        ? envelope.errorCode
        : null,
    error: sanitizeText(envelope.error ?? '', { paths: context.paths ?? [] }),
    host: null,
    report,
    vmDirect: report ? isVmDirect(report) : false,
  };
}

export function executeCompatCheck(options) {
  const {
    target,
    platform = platformForTarget(target),
    version,
    url,
    installerPath,
    wrapperPath,
    nativeDir,
    checkerDir,
    pinPath,
    anchorPath,
    outputPath,
    workRoot = tmpdir(),
    timeoutMs = 300_000,
    now = Date.now(),
    publicKeys,
    nativePublicKey = releaseRoot.compressedP256,
    baseEnv = process.env,
    spawn = spawnSync,
  } = options;
  if (!COMPAT_TARGETS[target]) throw new Error(`未知兼容性目标 ${target}`);
  if (platform !== platformForTarget(target)) throw new Error('平台与 target 不一致');
  const cleanUrl = sanitizeUrl(url);
  const base = {
    schemaVersion: COMPAT_REPORT_SCHEMA,
    platform,
    target,
    version,
    url: cleanUrl,
    generatedAt: new Date(now).toISOString(),
  };
  let isolatedRoot;
  try {
    const inputs = prepareCompatInputs({
      target,
      pinPath,
      anchorPath,
      nativeDir,
      checkerDir,
      publicKeys,
      nativePublicKey,
    });
    const {
      pin,
      pinMeta,
      checker,
      native: nativeInfo,
      nativePath,
      manifestPath,
      manifestSigPath,
    } = inputs;
    Object.assign(base, {
      native: {
        tag: pin.tag,
        commit: pin.commit ?? null,
        manifestSha256: pin.manifestSha256 ?? null,
        sha256: pinMeta.sha256,
      },
    });
    base.checker = { version: checker.checkerVersion, sha256: checker.imageSha256 };
    const nativeSpec = COMPAT_TARGETS[target];
    const installerStat = assertRegular(installerPath, 'QQ 安装包');
    if (installerStat.size < 10_000_000)
      throw createCompatError('MISSING_ARTIFACT', 'QQ 安装包体积异常');
    const installerSha256 = sha256FileHex(installerPath);
    base.packageSha256 = installerSha256;
    assertRegular(wrapperPath, 'wrapper.node');
    const wrapperSha256 = sha256FileHex(wrapperPath);
    base.wrapperSha256 = wrapperSha256;

    isolatedRoot = createControlledRunDir(workRoot);
    const checkerImage = join(isolatedRoot, compatHostName(process.platform));
    const checkerProof = join(isolatedRoot, 'weq-compat.sig');
    const nativeCopy = join(isolatedRoot, nativeSpec.nativeAsset);
    const manifestCopy = join(isolatedRoot, 'manifest.json');
    const manifestSigCopy = join(isolatedRoot, 'manifest.json.sig');
    copyFileSync(checker.imagePath, checkerImage);
    copyFileSync(checker.proofPath, checkerProof);
    copyFileSync(nativePath, nativeCopy);
    copyFileSync(manifestPath, manifestCopy);
    copyFileSync(manifestSigPath, manifestSigCopy);
    if (process.platform !== 'win32') {
      chmodSync(checkerImage, 0o700);
      chmodSync(checkerProof, 0o600);
    }
    const requestPath = join(isolatedRoot, 'request.json');
    const childOutputPath = join(isolatedRoot, 'child-result.json');
    const request = {
      schemaVersion: 1,
      target,
      platform,
      qqVersion: version,
      url: cleanUrl,
      installerSha256,
      wrapperPath: resolve(wrapperPath),
      wrapperSha256,
      checker: { version: checker.checkerVersion, sha256: checker.imageSha256 },
      native: {
        tag: nativeInfo.tag,
        commit: nativeInfo.commit,
        manifestSha256: nativeInfo.manifestSha256,
        sha256: nativeInfo.sha256,
      },
      nativePath: nativeCopy,
      manifestPath: manifestCopy,
      manifestSigPath: manifestSigCopy,
    };
    writeFileSync(requestPath, `${JSON.stringify(request, null, 2)}\n`, { mode: 0o600 });
    const runDir = join(isolatedRoot, 'work');
    mkdirSync(runDir, { recursive: true });
    const env = cleanChildEnv(baseEnv, isolatedRoot);
    const child = spawn(
      checkerImage,
      ['self-check', '--request', requestPath, '--output', childOutputPath],
      {
        cwd: runDir,
        env,
        encoding: 'utf8',
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        maxBuffer: 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );
    const paths = [
      wrapperPath,
      nativePath,
      manifestPath,
      manifestSigPath,
      checkerDir,
      checker.imagePath,
      checker.proofPath,
      isolatedRoot,
    ];
    const finish = (value) => {
      const final = { ...base, ...value };
      if (final.error) final.error = sanitizeText(final.error, { paths });
      if (!final.desktopBuild)
        final.desktopBuild = extractDesktopBuild(wrapperPath, target, version, cleanUrl);
      if (!final.desktopBuild) delete final.desktopBuild;
      writeJsonFile(outputPath, final);
      return final;
    };
    if (child.error) {
      const code = child.error.code;
      if (code === 'ETIMEDOUT') throw createCompatError('TIMEOUT', 'compat checker 执行超时');
      if (code === 'ENOENT')
        throw createCompatError('MISSING_ARTIFACT', 'compat checker 可执行文件缺失');
      throw createCompatError('CRASH', 'compat checker 启动失败', child.error);
    }
    if (child.signal || child.status === null)
      throw createCompatError(
        child.error?.code === 'ETIMEDOUT' ? 'TIMEOUT' : 'CRASH',
        child.signal ? `compat checker 被信号 ${child.signal} 终止` : 'compat checker 异常退出',
      );
    if (!existsSync(childOutputPath)) {
      if (child.status !== 0) throw createCompatError('CRASH', 'compat checker 崩溃且没有输出报告');
      throw createCompatError('FORMAT_ERROR', 'compat checker 没有输出报告');
    }
    let envelope;
    try {
      envelope = JSON.parse(readFileSync(childOutputPath, 'utf8'));
    } catch (error) {
      throw createCompatError('FORMAT_ERROR', 'compat checker 输出不是有效 JSON', error);
    }
    const validated = validateChildEnvelope(envelope, {
      target,
      checkerVersion: checker.checkerVersion,
      checkerSha256: checker.imageSha256,
      wrapperSha256,
      paths,
    });
    if (validated.ok && child.status !== 0)
      throw createCompatError('FORMAT_ERROR', 'compat checker 退出码与成功结论不一致');
    if (!validated.ok && child.status === 0)
      throw createCompatError('FORMAT_ERROR', 'compat checker 退出码与失败结论不一致');
    return finish({
      ok: validated.ok,
      classification: validated.classification,
      ...(validated.errorCode ? { errorCode: validated.errorCode } : {}),
      ...(validated.error ? { error: validated.error } : {}),
      ...(validated.host ? { host: validated.host } : {}),
      ...(validated.report ? { report: validated.report } : {}),
      vmDirect: validated.vmDirect,
    });
  } catch (error) {
    const failure = sanitizeFailureResult(base, error, {
      paths: [installerPath, wrapperPath, nativeDir, checkerDir, workRoot].filter(Boolean),
    });
    if (wrapperPath && existsSync(wrapperPath)) {
      const desktop = extractDesktopBuild(wrapperPath, target, version, cleanUrl);
      if (desktop) failure.desktopBuild = desktop;
    }
    writeJsonFile(outputPath, failure);
    return failure;
  } finally {
    if (isolatedRoot) rmSync(isolatedRoot, { recursive: true, force: true });
  }
}

function appendGitHubOutput(env, values) {
  const file = env.GITHUB_OUTPUT;
  if (!file) return;
  const lines = Object.entries(values).map(([key, value]) => `${key}=${value}`);
  writeFileSync(file, `${lines.join('\n')}\n`, { flag: 'a' });
}

function reportBase({ platform, target, version, url, now = Date.now() }) {
  return {
    schemaVersion: COMPAT_REPORT_SCHEMA,
    platform,
    target,
    version,
    url: sanitizeUrl(url),
    generatedAt: new Date(now).toISOString(),
  };
}

function prefillNative(base, pin, target) {
  const meta = pin?.platforms?.[target];
  if (pin && typeof pin.tag === 'string' && meta?.sha256 && isSha256Hex(meta.sha256)) {
    base.native = {
      tag: pin.tag,
      commit: pin.commit ?? null,
      manifestSha256: pin.manifestSha256 ?? null,
      sha256: meta.sha256.toLowerCase(),
    };
  }
}

/**
 * 工作流驱动的离线 CLI 入口，支持：
 *   --preflight      在下载任何 QQ/native/checker 前校验发布锚与版本约定；
 *   --verify-inputs  在下载 QQ 安装包前校验已获取 checker/native 输入；
 *   默认             执行隔离自检；COMPAT_SKIP_CDN=1 只写 CDN skipped 报告。
 */
export function runCompatCli(argv = [], env = process.env, deps = {}) {
  const mode = argv.includes('--preflight')
    ? 'preflight'
    : argv.includes('--verify-inputs')
      ? 'verify-inputs'
      : 'run';
  const platform = env.PLATFORM;
  const target = env.TARGET || (platform ? targetForPlatform(platform) : '');
  const version = env.VERSION || '';
  const url = env.URL || '';
  const now = deps.now ?? Date.now();
  const outputPath = env.OUTPUT_PATH || join(env.RUNNER_TEMP || tmpdir(), 'qq', 'result.json');
  const pinPath = env.PIN_FILE || NATIVE_PIN_FILE;
  const anchorPath = env.ANCHOR_FILE || COMPAT_CHECKER_ANCHOR;
  const base = reportBase({ platform, target, version, url, now });

  if (mode === 'preflight') {
    let pin;
    try {
      pin = readJson(pinPath, 'native 版本锚');
      prefillNative(base, pin, target);
      validateNativePin(pin, target);
      const anchor = readJson(anchorPath, 'compat checker 版本锚');
      const config = validateCheckerAnchor(anchor, target);
      appendGitHubOutput(env, {
        ready: 'true',
        native_tag: pin.tag,
        checker_version: config.checkerVersion,
        repository: config.release.repository,
        tag: config.release.tag,
        asset: config.release.target.asset,
        proof_asset: config.release.target.proofAsset,
      });
      console.log(
        `[compat] preflight ready ${platform} ${target} checker=${config.checkerVersion}`,
      );
      return { exitCode: 0, result: null };
    } catch (error) {
      const failure = sanitizeFailureResult(base, error, {
        paths: [pinPath, anchorPath, env.WORK_ROOT, env.RUNNER_TEMP].filter(Boolean),
      });
      writeJsonFile(outputPath, failure);
      appendGitHubOutput(env, { ready: 'false' });
      console.log(
        `[compat] preflight ${failure.classification}${failure.errorCode ? ` ${failure.errorCode}` : ''}`,
      );
      return { exitCode: 1, result: failure };
    }
  }

  if (mode === 'verify-inputs') {
    let pin;
    try {
      pin = readJson(pinPath, 'native 版本锚');
      prefillNative(base, pin, target);
      prepareCompatInputs({
        target,
        pin,
        anchorPath,
        nativeDir: env.NATIVE_DIR,
        checkerDir: env.CHECKER_DIR,
        publicKeys: deps.publicKeys,
        nativePublicKey: deps.nativePublicKey,
      });
      console.log(`[compat] inputs verified ${platform} ${target}`);
      return { exitCode: 0, result: null };
    } catch (error) {
      const failure = sanitizeFailureResult(base, error, {
        paths: [env.NATIVE_DIR, env.CHECKER_DIR, pinPath, anchorPath, env.WORK_ROOT].filter(
          Boolean,
        ),
      });
      writeJsonFile(outputPath, failure);
      console.log(
        `[compat] verify-inputs ${failure.classification}${failure.errorCode ? ` ${failure.errorCode}` : ''}`,
      );
      return { exitCode: 1, result: failure };
    }
  }

  if (env.COMPAT_SKIP_CDN === '1') {
    const result = createSkippedCompatResult({ platform, target, version, url, now });
    writeJsonFile(outputPath, result);
    console.log(`[compat] ${platform} cdn-not-ready`);
    return { exitCode: 0, result };
  }

  const result = executeCompatCheck({
    target,
    platform,
    version,
    url,
    installerPath: env.INSTALLER_PATH,
    wrapperPath: env.WRAPPER_PATH,
    nativeDir: env.NATIVE_DIR,
    checkerDir: env.CHECKER_DIR,
    pinPath,
    anchorPath,
    outputPath,
    workRoot: env.WORK_ROOT || env.RUNNER_TEMP || tmpdir(),
    timeoutMs: Number(env.TIMEOUT_MS) > 0 ? Number(env.TIMEOUT_MS) : 300_000,
    now,
    publicKeys: deps.publicKeys,
    nativePublicKey: deps.nativePublicKey,
    spawn: deps.spawn,
  });
  console.log(
    `[compat] ${platform} ${result.classification}${result.errorCode ? ` ${result.errorCode}` : ''}`,
  );
  return { exitCode: result.ok ? 0 : 1, result };
}

function main() {
  try {
    const { exitCode } = runCompatCli(process.argv.slice(2), process.env);
    process.exitCode = exitCode;
  } catch (error) {
    process.stderr.write(`[compat] runner failed: ${sanitizeText(error?.message ?? error)}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
