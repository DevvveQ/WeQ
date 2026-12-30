/**
 * compat 固定自检的纯校验逻辑：报告判定、脱敏、来源证明、native 清单与 E 的 API v1 握手。
 *
 * 判定口径（E/API.md）：
 *   - 只认 `compat` 角色、apiVersion=1、已握手、hostAuthorization=verified、
 *     能力包含 `compat.selfcheck`；
 *   - `checkSigner(wrapper, 3)` 的 compat 报告以 succeeded === 3、failures === 0
 *     和有效 signCoreRva 为兼容；signLengths 按设计为空，不再用长度 3 判断；
 *   - vmDirect 仅如实另报，VM 定位失败退回 sign-core 仍可兼容；
 *   - 静态定位、mock、授权失败或仅初始化成功都不算兼容。
 */
import { createHash, ECDH, generateKeyPairSync, sign } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import keys from '../packages/network/src/release_keys.json' with { type: 'json' };
import {
  COMPAT_ANCHOR_PENDING,
  COMPAT_ANCHOR_STATUSES,
  COMPAT_PROOF_FILE,
  COMPAT_TARGETS,
  compatCheckerReleaseTag,
  compatHostName,
  compatTargetForRuntime,
  extractHostErrorCode,
  isSha256Hex,
  sanitizeText,
} from './compat-contract.mjs';
import { verifyHostBytes } from './compat-host.mjs';
import { verifyManifestSig } from './verify-release-manifest.mjs';

export const COMPAT_CLASSIFICATIONS = Object.freeze([
  'ok',
  'incompatible',
  'rejected',
  'missing-artifact',
  'timeout',
  'crash',
  'format-error',
  'workdir-error',
]);

export function createCompatError(code, message, cause) {
  const error = new Error(message);
  error.code = code;
  if (cause !== undefined) error.cause = cause;
  return error;
}

const REJECTED_CODES = new Set([
  'REJECTED',
  'HOST_AUTH_REQUIRED',
  'HOST_ROLE_DENIED',
  'HOST_SELF_CHECK_LIMIT',
  'HOST_BUILD_EXPIRED',
  'HOST_CONTRACT_MISMATCH',
  'HOST_PROOF_INVALID',
  'ENV_INVALID',
]);

export function classifyCompatError(error) {
  const message = error instanceof Error ? error.message : String(error ?? '');
  const rawCode = typeof error?.code === 'string' ? error.code : '';
  const hostCode = extractHostErrorCode(message);
  let classification = 'crash';
  let errorCode = rawCode || hostCode || null;
  if (rawCode === 'MISSING_ARTIFACT' || rawCode === 'ENOENT' || rawCode === 'ENOTDIR') {
    classification = 'missing-artifact';
  } else if (rawCode === 'FORMAT_ERROR') {
    classification = 'format-error';
  } else if (rawCode === 'WORKDIR_ERROR') {
    classification = 'workdir-error';
  } else if (rawCode === 'TIMEOUT' || rawCode === 'ETIMEDOUT') {
    classification = 'timeout';
  } else if (REJECTED_CODES.has(rawCode) || hostCode) {
    classification = 'rejected';
    errorCode = hostCode || rawCode;
  } else if (rawCode === 'CHECK_ERROR' || rawCode === 'INCOMPATIBLE') {
    classification = 'incompatible';
    errorCode = rawCode === 'CHECK_ERROR' ? 'CHECK_FAILED' : 'INCOMPATIBLE';
  } else if (rawCode === 'HOST_CONTRACT_MISMATCH' || rawCode === 'HOST_PROOF_INVALID') {
    classification = 'rejected';
  }
  return { classification, errorCode, error: message };
}

export function isCompatCompatible(report) {
  if (!report || typeof report !== 'object' || Array.isArray(report)) return false;
  const rva = report.signCoreRva;
  const validRva = typeof rva === 'number' && Number.isInteger(rva) && rva >= 0;
  return report.succeeded === 3 && report.failures === 0 && validRva;
}

export function isVmDirect(report) {
  if (!report || typeof report !== 'object' || Array.isArray(report)) return false;
  const vmRva = report.vmRva;
  return (
    typeof vmRva === 'number' && Number.isInteger(vmRva) && vmRva >= 0 && report.pathUsed === 'vm'
  );
}

function optionalString(report, field) {
  const value = report[field];
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string')
    throw createCompatError('FORMAT_ERROR', `报告字段 ${field} 类型异常`);
  return value;
}

function optionalNumber(report, field) {
  const value = report[field];
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value))
    throw createCompatError('FORMAT_ERROR', `报告字段 ${field} 类型异常`);
  return value;
}

/**
 * 校验并裁剪 native 报告。输出是白名单形状：不含 signLengths、sampleSign，
 * 错误文本中的路径/临时 URL/长 hex 一律清除。
 */
export function normalizeCompatReport(report, { paths = [] } = {}) {
  if (!report || typeof report !== 'object' || Array.isArray(report))
    throw createCompatError('FORMAT_ERROR', 'checkSigner 返回值不是对象');
  if (typeof report.describe !== 'string')
    throw createCompatError('FORMAT_ERROR', '报告缺少 describe');
  if (typeof report.signCoreMs !== 'number' || !Number.isFinite(report.signCoreMs))
    throw createCompatError('FORMAT_ERROR', '报告缺少有效的 signCoreMs');
  if (typeof report.vmMs !== 'number' || !Number.isFinite(report.vmMs))
    throw createCompatError('FORMAT_ERROR', '报告缺少有效的 vmMs');
  if (!Number.isInteger(report.succeeded) || report.succeeded < 0)
    throw createCompatError('FORMAT_ERROR', '报告缺少有效的 succeeded');
  if (!Number.isInteger(report.failures) || report.failures < 0)
    throw createCompatError('FORMAT_ERROR', '报告缺少有效的 failures');
  const clean = {
    describe: report.describe,
    signCoreRva: optionalNumber(report, 'signCoreRva'),
    signCoreError: optionalString(report, 'signCoreError'),
    signCoreMs: report.signCoreMs,
    vmRva: optionalNumber(report, 'vmRva'),
    vmKind: optionalString(report, 'vmKind'),
    vmError: optionalString(report, 'vmError'),
    vmMs: report.vmMs,
    pathUsed: optionalString(report, 'pathUsed'),
    succeeded: report.succeeded,
    failures: report.failures,
    lastError: optionalString(report, 'lastError'),
  };
  for (const field of ['signCoreError', 'vmError', 'lastError']) {
    if (clean[field]) clean[field] = sanitizeText(clean[field], { paths });
  }
  return clean;
}

function assertRegular(path, label) {
  let entry;
  try {
    entry = lstatSync(path);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR')
      throw createCompatError('MISSING_ARTIFACT', `${label}缺失`);
    throw createCompatError('MISSING_ARTIFACT', `${label}无法读取`, error);
  }
  if (!entry.isFile() || entry.isSymbolicLink())
    throw createCompatError('HOST_PROOF_INVALID', `${label}必须是普通文件`);
  return entry;
}

export function sha256FileHex(file) {
  const hash = createHash('sha256');
  hash.update(readFileSync(file));
  return hash.digest('hex');
}

function hasExecutableMagic(bytes, target) {
  if (!bytes || bytes.length < 16) return false;
  const os = COMPAT_TARGETS[target]?.os;
  if (os === 'win32') return bytes[0] === 0x4d && bytes[1] === 0x5a;
  if (os === 'linux')
    return bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46;
  if (os === 'darwin') {
    const magic = bytes.readUInt32LE(0);
    return (
      magic === 0xfeedfacf || magic === 0xcffaedfe || magic === 0xcafebabe || magic === 0xbebafeca
    );
  }
  return false;
}

/**
 * 校验 compat checker 版本锚的生命周期与版本约定。
 *
 * 只有显式 `status: released` 且五端资产名、版本标签和全部摘要一致的锚才能
 * 被下载判定、执行器和写仓合并当作可发布锚使用。pending、未知状态、缺目标、
 * 部分摘要缺失、标签与 checkerVersion 不一致一律拒绝；pending 锚即使误填摘要
 * 也属于状态不一致，不得绕过。
 */
export function validateCheckerAnchor(anchor, target, { requireReleased = true } = {}) {
  if (anchor?.schemaVersion !== 1)
    throw createCompatError('HOST_CONTRACT_MISMATCH', 'compat checker 版本锚格式不受支持');
  if (typeof anchor.checkerVersion !== 'string' || !anchor.checkerVersion)
    throw createCompatError('HOST_CONTRACT_MISMATCH', 'compat checker 版本锚缺少版本');
  const status = anchor.status;
  if (!COMPAT_ANCHOR_STATUSES.includes(status))
    throw createCompatError('HOST_CONTRACT_MISMATCH', `compat checker 版本锚状态未知：${status}`);
  const compatibility = anchor.compatibility;
  if (
    compatibility?.hostApiVersion !== 1 ||
    compatibility?.role !== 'compat' ||
    compatibility?.selfCheckCapability !== 'compat.selfcheck' ||
    compatibility?.checkSignerRepeat !== 3 ||
    compatibility?.requiredSucceeded !== 3 ||
    compatibility?.requiredFailures !== 0
  )
    throw createCompatError('HOST_CONTRACT_MISMATCH', 'compat checker 兼容性约定不匹配');
  const release = anchor.release;
  if (
    typeof release?.repository !== 'string' ||
    !release.repository ||
    typeof release?.tag !== 'string' ||
    !release.tag
  )
    throw createCompatError('HOST_CONTRACT_MISMATCH', 'compat checker 版本锚缺少发布仓库或标签');
  const expectedTag = compatCheckerReleaseTag(anchor.checkerVersion);
  if (release.tag !== expectedTag)
    throw createCompatError(
      'HOST_CONTRACT_MISMATCH',
      `compat checker 发布标签 ${release.tag} 与版本 ${anchor.checkerVersion} 不一致`,
    );
  if (!release.targets || typeof release.targets !== 'object')
    throw createCompatError('HOST_CONTRACT_MISMATCH', 'compat checker 版本锚缺少目标表');
  let incompleteDigest = false;
  for (const [name, spec] of Object.entries(COMPAT_TARGETS)) {
    const entry = release.targets[name];
    if (!entry || typeof entry !== 'object')
      throw createCompatError('MISSING_ARTIFACT', `compat checker 版本锚缺少目标 ${name}`);
    if (entry.asset !== spec.releaseAsset || entry.proofAsset !== spec.proofAsset)
      throw createCompatError(
        'HOST_CONTRACT_MISMATCH',
        `compat checker 版本锚的 ${name} 资产名与约定不一致`,
      );
    const hasSha = entry.sha256 !== null && entry.sha256 !== undefined && entry.sha256 !== '';
    const hasProofSha =
      entry.proofSha256 !== null && entry.proofSha256 !== undefined && entry.proofSha256 !== '';
    if (status === COMPAT_ANCHOR_PENDING) {
      if (hasSha || hasProofSha)
        throw createCompatError(
          'HOST_CONTRACT_MISMATCH',
          `pending compat checker 版本锚的 ${name} 不得预填发布摘要`,
        );
      continue;
    }
    if (!hasSha || !hasProofSha) {
      incompleteDigest = true;
      continue;
    }
    if (!isSha256Hex(entry.sha256) || !isSha256Hex(entry.proofSha256))
      throw createCompatError(
        'HOST_CONTRACT_MISMATCH',
        `compat checker 版本锚的 ${name} 摘要格式异常`,
      );
  }
  if (status === COMPAT_ANCHOR_PENDING) {
    if (requireReleased)
      throw createCompatError(
        'MISSING_ARTIFACT',
        `compat checker 版本锚状态为 ${COMPAT_ANCHOR_PENDING}，尚未发布`,
      );
    return {
      status,
      pending: true,
      checkerVersion: anchor.checkerVersion,
      compatibility,
      release: { repository: release.repository, tag: release.tag, target: null },
    };
  }
  if (incompleteDigest)
    throw createCompatError(
      'MISSING_ARTIFACT',
      `released compat checker 版本锚缺少部分目标摘要（${target} 需要完整五端）`,
    );
  const properties = Object.keys(release.targets);
  if (properties.length !== Object.keys(COMPAT_TARGETS).length)
    throw createCompatError('HOST_CONTRACT_MISMATCH', 'compat checker 版本锚包含未知目标');
  const targetSpec = release.targets[target];
  if (!targetSpec) throw createCompatError('MISSING_ARTIFACT', `版本锚缺少目标 ${target}`);
  return {
    status,
    pending: false,
    checkerVersion: anchor.checkerVersion,
    compatibility,
    release: {
      repository: release.repository,
      tag: release.tag,
      target: {
        asset: targetSpec.asset,
        proofAsset: targetSpec.proofAsset,
        sha256: targetSpec.sha256.toLowerCase(),
        proofSha256: targetSpec.proofSha256.toLowerCase(),
      },
    },
  };
}

/** 核对 native/pinned.json，供预检与输入验证共用。 */
export function validateNativePin(pin, target) {
  if (!pin || typeof pin !== 'object' || Array.isArray(pin))
    throw createCompatError('HOST_CONTRACT_MISMATCH', 'native 版本锚格式异常');
  if (typeof pin.tag !== 'string' || !pin.tag)
    throw createCompatError('MISSING_ARTIFACT', 'native 版本锚缺少 tag');
  if (typeof pin.commit !== 'string' || !/^[a-f0-9]{40}$/i.test(pin.commit))
    throw createCompatError('MISSING_ARTIFACT', 'native 版本锚缺少 commit');
  const meta = pin.platforms?.[target];
  if (!meta || !isSha256Hex(meta.sha256))
    throw createCompatError('MISSING_ARTIFACT', `native 版本锚缺少 ${target} 摘要`);
  return { tag: pin.tag, commit: pin.commit, sha256: meta.sha256.toLowerCase() };
}

/** 核对固定 checker 自身的目标、文件名、来源证明与摘要。 */
export function verifyCompatCheckerSelf({
  execPath,
  platform = process.platform,
  arch = process.arch,
  expectedTarget,
  expectedSha256,
  publicKeys = keys,
}) {
  const runtimeTarget = compatTargetForRuntime(platform, arch);
  if (expectedTarget && expectedTarget !== runtimeTarget)
    throw createCompatError(
      'HOST_CONTRACT_MISMATCH',
      `checker 目标 ${expectedTarget} 与当前平台 ${runtimeTarget} 不一致`,
    );
  const expectedName = compatHostName(platform);
  if (basename(execPath) !== expectedName)
    throw createCompatError('HOST_PROOF_INVALID', `checker 文件名必须是 ${expectedName}`);
  const imageStat = assertRegular(execPath, 'checker 可执行文件');
  if (process.platform !== 'win32' && !(imageStat.mode & 0o111))
    throw createCompatError('HOST_PROOF_INVALID', 'checker 可执行文件缺少执行权限');
  const proofPath = join(dirname(execPath), COMPAT_PROOF_FILE);
  const proofStat = assertRegular(proofPath, 'checker 证明文件');
  if (proofStat.size !== 64)
    throw createCompatError('HOST_PROOF_INVALID', 'checker 证明文件长度异常');
  const image = readFileSync(execPath);
  const proof = readFileSync(proofPath);
  if (!hasExecutableMagic(image, runtimeTarget))
    throw createCompatError('HOST_CONTRACT_MISMATCH', 'checker 镜像格式与目标不符');
  if (!verifyHostBytes({ image, proof, publicKeys }))
    throw createCompatError('HOST_PROOF_INVALID', 'checker 来源证明验证失败');
  const sha256 = createHash('sha256').update(image).digest('hex');
  if (expectedSha256 && sha256 !== expectedSha256.toLowerCase())
    throw createCompatError('HOST_PROOF_INVALID', 'checker 摘要与版本锚不一致');
  return { target: runtimeTarget, sha256, name: expectedName, size: imageStat.size };
}

/**
 * 加载前核对 native：签名清单、版本锚 tag/commit/摘要、目标平台、文件魔数。
 * 任一项不一致都拒绝 require，不把未验证输入当受信代码。
 */
export function verifyNativeBundle({
  nativePath,
  manifestPath,
  manifestSigPath,
  target,
  pin,
  publicKey,
  expectedAsset = COMPAT_TARGETS[target]?.nativeAsset,
}) {
  const spec = COMPAT_TARGETS[target];
  if (!spec) throw createCompatError('HOST_CONTRACT_MISMATCH', `未知目标 ${target}`);
  if (!pin || typeof pin !== 'object' || typeof pin.tag !== 'string')
    throw createCompatError('HOST_CONTRACT_MISMATCH', 'native 版本锚格式异常');
  const pinMeta = pin.platforms?.[target];
  if (!pinMeta || !isSha256Hex(pinMeta.sha256))
    throw createCompatError('HOST_CONTRACT_MISMATCH', `native 版本锚缺少 ${target} 摘要`);
  const manifestStat = assertRegular(manifestPath, 'native 签名清单');
  const sigStat = assertRegular(manifestSigPath, 'native 清单签名');
  if (sigStat.size > 4096) throw createCompatError('FORMAT_ERROR', 'native 清单签名文件异常');
  const raw = readFileSync(manifestPath);
  const signature = readFileSync(manifestSigPath, 'utf8');
  if (typeof pin.manifestSha256 === 'string') {
    const rawSha = createHash('sha256').update(raw).digest('hex');
    if (rawSha !== pin.manifestSha256.toLowerCase())
      throw createCompatError('HOST_PROOF_INVALID', 'native 清单摘要与版本锚不符');
  }
  if (!verifyManifestSig(raw, signature, publicKey))
    throw createCompatError('HOST_PROOF_INVALID', 'native 清单签名验证失败');
  let manifest;
  try {
    manifest = JSON.parse(raw.toString('utf8'));
  } catch {
    throw createCompatError('FORMAT_ERROR', 'native 清单不是有效 JSON');
  }
  if (manifest?.tag !== pin.tag)
    throw createCompatError('HOST_CONTRACT_MISMATCH', 'native 清单 tag 与版本锚不符');
  if (pin.commit && manifest?.commit !== pin.commit)
    throw createCompatError('HOST_CONTRACT_MISMATCH', 'native 清单 commit 与版本锚不符');
  const meta = manifest?.platforms?.[target];
  if (!meta || !isSha256Hex(meta.sha256))
    throw createCompatError('HOST_CONTRACT_MISMATCH', `native 清单缺少 ${target} 摘要`);
  if (meta.sha256.toLowerCase() !== pinMeta.sha256.toLowerCase())
    throw createCompatError('HOST_CONTRACT_MISMATCH', 'native 清单摘要与版本锚不符');
  if (meta.asset && meta.asset !== expectedAsset)
    throw createCompatError('HOST_CONTRACT_MISMATCH', 'native 资产名与目标平台不符');
  if (basename(nativePath) !== (meta.asset ?? expectedAsset))
    throw createCompatError('HOST_CONTRACT_MISMATCH', 'native 文件名与目标平台不符');
  const stat = assertRegular(nativePath, 'native 组件');
  if (typeof meta.size === 'number' && meta.size !== stat.size)
    throw createCompatError('HOST_PROOF_INVALID', 'native 体积与签名清单不符');
  const image = readFileSync(nativePath);
  if (!hasExecutableMagic(image, target))
    throw createCompatError('HOST_CONTRACT_MISMATCH', 'native 镜像格式与目标不符');
  const sha256 = createHash('sha256').update(image).digest('hex');
  if (sha256 !== pinMeta.sha256.toLowerCase())
    throw createCompatError('HOST_PROOF_INVALID', 'native 摘要与版本锚不符');
  return {
    sha256,
    size: stat.size,
    tag: manifest.tag,
    commit: manifest.commit ?? null,
    manifestSha256: createHash('sha256').update(raw).digest('hex'),
    manifestStatSize: manifestStat.size,
  };
}

function makeHostKeyPair() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const { x, y } = publicKey.export({ format: 'jwk' });
  const point = Buffer.concat([
    Buffer.from([4]),
    Buffer.from(x, 'base64url'),
    Buffer.from(y, 'base64url'),
  ]);
  const compressed = ECDH.convertKey(point, 'prime256v1', undefined, undefined, 'compressed');
  return { privateKey, compressed };
}

export function authenticateHostBinding(binding) {
  const { privateKey, compressed } = makeHostKeyPair();
  const nonce = binding.beginHostAuth(compressed);
  if (!Buffer.isBuffer(nonce) || nonce.length !== 32)
    throw createCompatError('HOST_AUTH_REQUIRED', 'compat 宿主握手被拒绝');
  const signature = sign(
    'sha256',
    Buffer.concat([Buffer.from('NBP-HOST-SESSION-V1:'), nonce, compressed]),
    { key: privateKey, dsaEncoding: 'ieee-p1363' },
  );
  if (!binding.authenticateHost(nonce, signature))
    throw createCompatError('HOST_AUTH_REQUIRED', 'compat 宿主握手验证失败');
}

export function validateCompatCapabilities(caps) {
  if (!caps || typeof caps !== 'object' || Array.isArray(caps))
    throw createCompatError('HOST_CONTRACT_MISMATCH', 'getHostCapabilities 返回格式异常');
  if (caps.apiVersion !== 1)
    throw createCompatError('HOST_CONTRACT_MISMATCH', `不支持的宿主能力版本 ${caps.apiVersion}`);
  if (caps.role !== 'compat')
    throw createCompatError('HOST_CONTRACT_MISMATCH', `当前进程角色不是 compat：${caps.role}`);
  if (caps.authenticated !== true)
    throw createCompatError('HOST_AUTH_REQUIRED', 'compat 宿主尚未完成进程握手');
  if (caps.hostAuthorization !== 'verified')
    throw createCompatError('HOST_AUTH_REQUIRED', 'compat 宿主授权状态不是 verified');
  if (!Array.isArray(caps.capabilities) || !caps.capabilities.includes('compat.selfcheck'))
    throw createCompatError('HOST_CONTRACT_MISMATCH', 'compat 宿主缺少 compat.selfcheck 能力');
  return {
    apiVersion: 1,
    role: 'compat',
    authenticated: true,
    hostAuthorization: 'verified',
    capabilities: ['compat.selfcheck'],
  };
}

/**
 * E/API.md 规定的固定顺序：先查初始化与接口存在，握手后再读取新的能力，
 * 只调用一次 checkSigner(wrapper, 3)。
 */
export function runCompatSelfCheck({
  binding,
  wrapperPath,
  target,
  expectedWrapperSha256,
  paths = [],
}) {
  if (target && !COMPAT_TARGETS[target])
    throw createCompatError('HOST_CONTRACT_MISMATCH', `未知目标 ${target}`);
  if (!binding || typeof binding !== 'object')
    throw createCompatError('HOST_CONTRACT_MISMATCH', 'native 绑定为空');
  for (const name of [
    'getInitStatus',
    'getHostCapabilities',
    'beginHostAuth',
    'authenticateHost',
    'checkSigner',
  ]) {
    if (typeof binding[name] !== 'function')
      throw createCompatError('HOST_CONTRACT_MISMATCH', `native 缺少接口 ${name}`);
  }
  const init = binding.getInitStatus();
  if (init !== 0) throw createCompatError('ENV_INVALID', `native 初始化状态异常：${init}`);
  authenticateHostBinding(binding);
  const host = validateCompatCapabilities(binding.getHostCapabilities());
  const wrapperStat = assertRegular(wrapperPath, 'wrapper.node');
  if (wrapperStat.size === 0) throw createCompatError('MISSING_ARTIFACT', 'wrapper.node 为空');
  const wrapperBytes = readFileSync(wrapperPath);
  const wrapperSha256 = createHash('sha256').update(wrapperBytes).digest('hex');
  if (expectedWrapperSha256 && wrapperSha256 !== expectedWrapperSha256.toLowerCase())
    throw createCompatError('HOST_PROOF_INVALID', 'wrapper 摘要与请求不一致');
  let rawReport;
  try {
    rawReport = binding.checkSigner(wrapperPath, 3);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code = extractHostErrorCode(message);
    throw createCompatError(code || 'CHECK_ERROR', sanitizeText(message, { paths }), error);
  }
  const report = normalizeCompatReport(rawReport, { paths: [...paths, wrapperPath] });
  const ok = isCompatCompatible(report);
  return {
    host,
    report,
    vmDirect: isVmDirect(report),
    ok,
    wrapperSha256,
    classification: ok ? 'ok' : 'incompatible',
    errorCode: ok ? null : 'INCOMPATIBLE',
    error: ok ? null : report.lastError || report.signCoreError || '签名兼容性条件未满足',
    hostErrorCode: extractHostErrorCode(report.lastError),
  };
}
