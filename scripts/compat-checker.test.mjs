import assert from 'node:assert/strict';
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  ECDH,
  generateKeyPairSync,
  sign,
} from 'node:crypto';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  compatHostName,
  compatTargetForRuntime,
  platformForTarget,
  sanitizeText,
  sanitizeUrl,
  targetForPlatform,
} from './compat-contract.mjs';
import { signHost, verifyHost, verifyHostBytes } from './compat-host.mjs';
import {
  classifyCompatError,
  createCompatError,
  isCompatCompatible,
  isVmDirect,
  normalizeCompatReport,
  runCompatSelfCheck,
  verifyCompatCheckerSelf,
  verifyNativeBundle,
} from './compat-checker.mjs';
import {
  validateCheckerAnchor,
  verifyCheckerArtifacts,
  validateChildEnvelope,
  createSkippedCompatResult,
  executeCompatCheck,
} from './run-compat-check.mjs';
import {
  validateVersionReport,
  mergeVersionReports,
  mergeSupportedEntry,
} from './merge-version-reports.mjs';
import { classify } from './qq-version-report.mjs';

const TARGETS = ['win32-x64', 'linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64'];
const TEST_SEED = Buffer.alloc(32, 0x45);
const testPrivateKey = createPrivateKey({
  key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), TEST_SEED]),
  format: 'der',
  type: 'pkcs8',
});
const testPublicKey = createPublicKey({
  key: Buffer.concat([
    Buffer.from('302a300506032b6570032100', 'hex'),
    Buffer.from('6355691c178a8ff91007a7478afb955ef7352c63e7b25703984cf78b26e21a56', 'hex'),
  ]),
  format: 'der',
  type: 'spki',
});
const sha256 = (value) => createHash('sha256').update(value).digest();
const shaHex = (value) => sha256(value).toString('hex');
const tempDir = (t, prefix = 'weq-compat-test-') => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

function imageMagic(os) {
  if (os === 'win32') return Buffer.from(`MZ${'0'.repeat(64)}`);
  if (os === 'linux')
    return Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.alloc(64, 1)]);
  const head = Buffer.from('cf fa ed fe', 'hex');
  return Buffer.concat([head, Buffer.alloc(64, 1)]);
}

function signEd25519(message, privateKey) {
  return sign(null, message, privateKey);
}

function makeEdKeyPair() {
  return generateKeyPairSync('ed25519');
}

function makeP256ManifestFixture(dir, target) {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const { x, y } = publicKey.export({ format: 'jwk' });
  const uncompressed = Buffer.concat([
    Buffer.from([4]),
    Buffer.from(x, 'base64url'),
    Buffer.from(y, 'base64url'),
  ]);
  const compressed = ECDH.convertKey(uncompressed, 'prime256v1', undefined, 'hex', 'compressed');
  const asset = `nt_helper-${target}.node`;
  const native = Buffer.concat([
    imageMagic(target.slice(0, target.lastIndexOf('-'))),
    Buffer.from('native'),
  ]);
  const manifest = {
    tag: 'nt-helper-fixture-20261230',
    commit: 'a'.repeat(40),
    platforms: { [target]: { asset, sha256: shaHex(native), size: native.length } },
  };
  const raw = Buffer.from(JSON.stringify(manifest));
  const sig = sign('sha256', Buffer.concat([Buffer.from('NBP-MANIFEST-SIG-V1:'), raw]), {
    key: privateKey,
    dsaEncoding: 'ieee-p1363',
  });
  writeFileSync(join(dir, 'manifest.json'), raw);
  writeFileSync(
    join(dir, 'manifest.json.sig'),
    `nbp-manifest-sig-v1:${compressed}:${sig.toString('hex')}\n`,
  );
  writeFileSync(join(dir, asset), native);
  return {
    compressed,
    asset,
    native,
    raw,
    manifest,
    pin: {
      tag: manifest.tag,
      commit: manifest.commit,
      manifestSha256: shaHex(raw),
      platforms: { [target]: { sha256: shaHex(native) } },
    },
  };
}

function makeCompatReport(overrides = {}) {
  const report = {
    describe: 'ELF64',
    signCoreRva: 1234,
    signCoreError: null,
    signCoreMs: 4,
    vmRva: 5678,
    vmKind: 'linux-vm-entry',
    vmError: null,
    vmMs: 2,
    pathUsed: 'vm',
    succeeded: 3,
    failures: 0,
    lastError: null,
    signLengths: [],
    sampleSign: 'AA'.repeat(32),
    ...overrides,
  };
  return report;
}

test('compat 证明域与 E 的跨语言向量一致，拒绝换域/换名/篡改/符号链接', (t) => {
  const root = tempDir(t);
  const image = Buffer.from('weq-host-fixture-image-v1\n');
  writeFileSync(join(root, 'weq-compat'), image);
  const proof = signHost(root, 'compat', testPrivateKey, [testPublicKey], 'linux');
  assert.equal(
    proof.toString('hex'),
    'eda20bf4782c5b461c97cbf276590ff3682351ea46cbc744647360f6e20ec0967a5af8311b93145e44610db92235afcd60a50965368a24650d6a5e1af5322709',
  );
  verifyHost(root, 'compat', [testPublicKey], 'linux');
  assert.throws(() => signHost(root, 'bot', testPrivateKey, [testPublicKey], 'linux'), /未知/);
  assert.throws(() => verifyHost(root, 'compat', [testPublicKey], 'win32'), /缺失/);
  writeFileSync(join(root, 'weq-compat'), Buffer.from('tampered'));
  assert.throws(() => verifyHost(root, 'compat', [testPublicKey], 'linux'), /验证失败/);
  assert.equal(
    verifyHostBytes({
      image,
      proof: signEd25519(
        Buffer.concat([Buffer.from('WEQ-BOT-HOST-V1:'), sha256(image)]),
        testPrivateKey,
      ),
      publicKeys: [testPublicKey],
    }),
    false,
  );
  assert.equal(
    verifyHostBytes({ image, proof: Buffer.alloc(64), publicKeys: [testPublicKey] }),
    false,
  );
  if (process.platform !== 'win32') {
    writeFileSync(join(root, 'weq-compat'), image);
    writeFileSync(join(root, 'real.sig'), proof);
    rmSync(join(root, 'weq-compat.sig'), { force: true });
    symlinkSync(join(root, 'real.sig'), join(root, 'weq-compat.sig'));
    assert.throws(() => verifyHost(root, 'compat', [testPublicKey], 'linux'), /普通文件/);
  }
});

test('兼容判定使用 succeeded/failures/signCoreRva，不把 signLengths 长度或静态定位当通过', () => {
  assert.equal(isCompatCompatible(makeCompatReport({ signLengths: [] })), true);
  assert.equal(
    isCompatCompatible({ succeeded: 3, failures: 0, signCoreRva: 100, signLengths: [] }),
    true,
  );
  // 旧逻辑只看 signLengths.length === 3；静态定位/空成功次数必须拒绝。
  assert.equal(
    isCompatCompatible({ succeeded: 0, failures: 0, signCoreRva: 100, signLengths: [48, 48, 48] }),
    false,
  );
  assert.equal(isCompatCompatible(makeCompatReport({ succeeded: 2 })), false);
  assert.equal(isCompatCompatible(makeCompatReport({ failures: 1 })), false);
  assert.equal(isCompatCompatible(makeCompatReport({ signCoreRva: null })), false);
  assert.equal(isCompatCompatible({ describe: 'mock', succeeded: 3, failures: 0 }), false);
  assert.equal(isCompatCompatible(makeCompatReport({ pathUsed: 'sign-core', vmRva: null })), true);
  assert.equal(isVmDirect(makeCompatReport({ pathUsed: 'vm', vmRva: 5678 })), true);
  assert.equal(isVmDirect(makeCompatReport({ pathUsed: 'sign-core', vmRva: 5678 })), false);
  assert.equal(isVmDirect(makeCompatReport({ pathUsed: 'vm', vmRva: null })), false);
});

test('报告白名单清除 sampleSign、签名 hex、临时 URL 参数与本机路径', () => {
  const raw = makeCompatReport({
    lastError:
      'dlopen /tmp/work/wrapper.node failed; signed https://qqdl.gtimg.cn/x.deb?sign=SECRET&t=123 ' +
      'sample ' +
      'AB'.repeat(48),
    signCoreError: 'missing at /home/runner/_work/repo/wrapper.node',
  });
  const clean = normalizeCompatReport(raw, { paths: ['/tmp/work/wrapper.node'] });
  const text = JSON.stringify(clean);
  assert.equal('sampleSign' in clean, false);
  assert.equal('signLengths' in clean, false);
  assert.doesNotMatch(
    text,
    /sampleSign|signLengths|SECRET|\?sign=|ABABABAB|\/tmp\/work|\/home\/runner/,
  );
  assert.match(clean.lastError, /<path>/);
  assert.match(clean.lastError, /<redacted>/);
  assert.equal(
    sanitizeUrl('https://qqdl.gtimg.cn/a/QQ.deb?sign=abc&t=99#frag'),
    'https://qqdl.gtimg.cn/a/QQ.deb',
  );
  assert.doesNotMatch(sanitizeText('token ?sign=abc&t=1 /tmp/foo'), /sign=abc|\/tmp\/foo/);
  assert.throws(
    () => normalizeCompatReport(null),
    (error) => error.code === 'FORMAT_ERROR',
  );
  assert.throws(
    () => normalizeCompatReport({ ...makeCompatReport(), succeeded: undefined }),
    (error) => error.code === 'FORMAT_ERROR',
  );
  assert.equal(
    classifyCompatError(createCompatError('MISSING_ARTIFACT', 'x')).classification,
    'missing-artifact',
  );
  assert.equal(
    classifyCompatError(createCompatError('FORMAT_ERROR', 'x')).classification,
    'format-error',
  );
  assert.equal(classifyCompatError(createCompatError('TIMEOUT', 'x')).classification, 'timeout');
  assert.equal(classifyCompatError(createCompatError('CRASH', 'x')).classification, 'crash');
  assert.equal(
    classifyCompatError(createCompatError('CHECK_ERROR', 'x')).classification,
    'incompatible',
  );
  assert.equal(
    classifyCompatError(new Error('Host role denied (HOST_ROLE_DENIED)')).classification,
    'rejected',
  );
});

function makeFakeBinding({ caps, init = 0, report = makeCompatReport(), throwError } = {}) {
  let authenticated = false;
  let nonce;
  const calls = { begin: 0, auth: 0, caps: 0, check: 0, checkRepeat: null, checkWrapper: null };
  const binding = {
    getInitStatus: () => init,
    beginHostAuth: () => {
      calls.begin += 1;
      nonce = Buffer.alloc(32, 0x5a);
      return nonce;
    },
    authenticateHost: (gotNonce, sig) => {
      calls.auth += 1;
      if (gotNonce !== nonce || !Buffer.isBuffer(sig) || sig.length !== 64) return false;
      authenticated = true;
      return true;
    },
    getHostCapabilities: () => {
      calls.caps += 1;
      return (
        caps ?? {
          apiVersion: 1,
          role: 'compat',
          authenticated,
          hostAuthorization: authenticated ? 'verified' : 'denied',
          capabilities: authenticated ? ['compat.selfcheck'] : [],
        }
      );
    },
    checkSigner: (wrapperPath, repeat) => {
      calls.check += 1;
      calls.checkRepeat = repeat;
      calls.checkWrapper = wrapperPath;
      if (throwError) throw throwError;
      return report;
    },
  };
  return { binding, calls };
}

test('E API v1 顺序：初始化/接口→握手→重新读取 caps→checkSigner(wrapper,3)', (t) => {
  const dir = tempDir(t);
  const wrapper = join(dir, 'wrapper.node');
  const wrapperBytes = Buffer.concat([imageMagic('linux'), Buffer.from('wrapper')]);
  writeFileSync(wrapper, wrapperBytes);
  const target = 'linux-x64';
  const { binding, calls } = makeFakeBinding();
  const result = runCompatSelfCheck({
    binding,
    wrapperPath: wrapper,
    target,
    expectedWrapperSha256: shaHex(wrapperBytes),
    paths: [dir],
  });
  assert.equal(result.ok, true);
  assert.equal(result.classification, 'ok');
  assert.equal(result.vmDirect, true);
  assert.equal(result.host.role, 'compat');
  assert.equal(result.host.apiVersion, 1);
  assert.equal(result.host.authenticated, true);
  assert.equal(result.host.hostAuthorization, 'verified');
  assert.deepEqual(result.host.capabilities, ['compat.selfcheck']);
  assert.equal(result.report.succeeded, 3);
  assert.equal('sampleSign' in result.report, false);
  assert.equal(calls.begin, 1);
  assert.equal(calls.auth, 1);
  assert.equal(calls.caps, 1);
  assert.equal(calls.check, 1);
  assert.equal(calls.checkRepeat, 3);
  assert.equal(calls.checkWrapper, wrapper);

  const fallback = makeFakeBinding({
    report: makeCompatReport({ pathUsed: 'sign-core', vmRva: null, vmKind: null }),
  });
  const fallbackResult = runCompatSelfCheck({
    binding: fallback.binding,
    wrapperPath: wrapper,
    target,
  });
  assert.equal(fallbackResult.ok, true);
  assert.equal(fallbackResult.vmDirect, false);

  const staticOnly = makeFakeBinding({
    report: makeCompatReport({ succeeded: 0, failures: 0, signLengths: [48, 48, 48] }),
  });
  const staticResult = runCompatSelfCheck({
    binding: staticOnly.binding,
    wrapperPath: wrapper,
    target,
  });
  assert.equal(staticResult.ok, false);
  assert.equal(staticResult.classification, 'incompatible');
});

test('授权/能力/初始化失败在调用 checkSigner 前中止，并归类为拒绝', (t) => {
  const dir = tempDir(t);
  const wrapper = join(dir, 'wrapper.node');
  writeFileSync(wrapper, Buffer.concat([imageMagic('linux'), Buffer.from('wrapper')]));

  for (const [name, bindingOpts, pattern] of [
    [
      'wrong-role',
      {
        caps: {
          apiVersion: 1,
          role: 'desktop',
          authenticated: true,
          hostAuthorization: 'verified',
          capabilities: ['desktop.all'],
        },
      },
      /compat/,
    ],
    [
      'not-authenticated',
      {
        caps: {
          apiVersion: 1,
          role: 'compat',
          authenticated: false,
          hostAuthorization: 'denied',
          capabilities: [],
        },
      },
      /握手|尚|verified/,
    ],
    [
      'old-contract',
      {
        caps: {
          apiVersion: 0,
          role: 'compat',
          authenticated: true,
          hostAuthorization: 'verified',
          capabilities: ['compat.selfcheck'],
        },
      },
      /版本/,
    ],
    [
      'missing-capability',
      {
        caps: {
          apiVersion: 1,
          role: 'compat',
          authenticated: true,
          hostAuthorization: 'verified',
          capabilities: [],
        },
      },
      /selfcheck/,
    ],
    ['init-failed', { init: -1 }, /初始化/],
  ]) {
    const { binding, calls } = makeFakeBinding(bindingOpts);
    assert.throws(
      () => runCompatSelfCheck({ binding, wrapperPath: wrapper, target: 'linux-x64' }),
      pattern,
      name,
    );
    assert.equal(calls.check, 0, `${name} 不得调用 checkSigner`);
    let error;
    try {
      runCompatSelfCheck({ binding, wrapperPath: wrapper, target: 'linux-x64' });
    } catch (caught) {
      error = caught;
    }
    assert.equal(classifyCompatError(error).classification, 'rejected', name);
  }

  const missing = { getInitStatus: () => 0 };
  assert.throws(
    () => runCompatSelfCheck({ binding: missing, wrapperPath: wrapper, target: 'linux-x64' }),
    /缺少接口/,
  );
  const rejected = makeFakeBinding({
    throwError: new Error("Host role 'compat' is not permitted (HOST_ROLE_DENIED)"),
  });
  assert.throws(
    () =>
      runCompatSelfCheck({ binding: rejected.binding, wrapperPath: wrapper, target: 'linux-x64' }),
    (error) =>
      classifyCompatError(error).classification === 'rejected' && error.code === 'HOST_ROLE_DENIED',
  );
  assert.throws(
    () =>
      runCompatSelfCheck({
        binding: makeFakeBinding({
          report: makeCompatReport({ succeeded: 3, failures: 0, signCoreRva: 10 }),
        }).binding,
        wrapperPath: join(dir, 'missing.node'),
        target: 'linux-x64',
      }),
    (error) => classifyCompatError(error).classification === 'missing-artifact',
  );
});

test('固定 checker 自验校验文件名、证明、目标与摘要', (t) => {
  const dir = tempDir(t);
  const target = compatTargetForRuntime(process.platform, process.arch);
  const os = process.platform;
  const name = compatHostName(process.platform);
  const image = imageMagic(os);
  const executable = join(dir, name);
  writeFileSync(executable, image);
  if (process.platform !== 'win32') chmodSync(executable, 0o755);
  const proof = signEd25519(
    Buffer.concat([Buffer.from('WEQ-COMPAT-HOST-V1:'), sha256(image)]),
    testPrivateKey,
  );
  writeFileSync(join(dir, 'weq-compat.sig'), proof);
  const result = verifyCompatCheckerSelf({
    execPath: executable,
    platform: process.platform,
    arch: process.arch,
    expectedTarget: target,
    expectedSha256: shaHex(image),
    publicKeys: [testPublicKey],
  });
  assert.equal(result.target, target);
  assert.equal(result.sha256, shaHex(image));
  assert.throws(
    () =>
      verifyCompatCheckerSelf({
        execPath: executable,
        platform: process.platform,
        arch: process.arch,
        expectedTarget: TARGETS.find((item) => item !== target),
        publicKeys: [testPublicKey],
      }),
    (error) => classifyCompatError(error).classification === 'rejected',
  );
  assert.throws(
    () =>
      verifyCompatCheckerSelf({
        execPath: executable,
        platform: process.platform,
        arch: process.arch,
        expectedSha256: 'f'.repeat(64),
        publicKeys: [testPublicKey],
      }),
    /摘要/,
  );
  const renamed = join(dir, 'weq-bot');
  renameSync(executable, renamed);
  if (process.platform !== 'win32') chmodSync(renamed, 0o755);
  assert.throws(
    () =>
      verifyCompatCheckerSelf({
        execPath: renamed,
        platform: process.platform,
        arch: process.arch,
        publicKeys: [testPublicKey],
      }),
    /文件名/,
  );
});

test('native 清单签名、版本锚、目标与文件摘要任一项不符都拒绝加载', (t) => {
  const dir = tempDir(t);
  const target = 'linux-x64';
  const fixture = makeP256ManifestFixture(dir, target);
  const args = {
    nativePath: join(dir, fixture.asset),
    manifestPath: join(dir, 'manifest.json'),
    manifestSigPath: join(dir, 'manifest.json.sig'),
    target,
    pin: fixture.pin,
    publicKey: fixture.compressed,
  };
  const verified = verifyNativeBundle(args);
  assert.equal(verified.tag, fixture.pin.tag);
  assert.equal(verified.sha256, shaHex(fixture.native));
  assert.throws(
    () => verifyNativeBundle({ ...args, pin: { ...fixture.pin, tag: 'wrong-tag' } }),
    /tag/,
  );
  assert.throws(
    () =>
      verifyNativeBundle({
        ...args,
        pin: { ...fixture.pin, platforms: { [target]: { sha256: 'f'.repeat(64) } } },
      }),
    /摘要/,
  );
  assert.throws(() => verifyNativeBundle({ ...args, publicKey: `02${'a'.repeat(64)}` }), /签名/);
  assert.throws(
    () => verifyNativeBundle({ ...args, nativePath: join(dir, 'other.node') }),
    /缺失|文件名/,
  );
  const copyDir = tempDir(t, 'weq-native-copy-');
  const copyName = join(copyDir, fixture.asset);
  writeFileSync(copyName, Buffer.concat([fixture.native, Buffer.from('x')]));
  assert.throws(() => verifyNativeBundle({ ...args, nativePath: copyName }), /体积|摘要/);
  if (process.platform !== 'win32') {
    const linkDir = tempDir(t, 'weq-native-link-');
    const link = join(linkDir, fixture.asset);
    symlinkSync(args.nativePath, link);
    assert.throws(() => verifyNativeBundle({ ...args, nativePath: link }), /普通文件/);
  }
});

test('受控 checker 锚/成品核对拒绝未发布、缺证明与摘要错配', (t) => {
  const dir = tempDir(t);
  const target = 'linux-x64';
  const { privateKey, publicKey } = makeEdKeyPair();
  const image = Buffer.from('fixed compat checker image');
  const imageSha = shaHex(image);
  const proof = signEd25519(
    Buffer.concat([Buffer.from('WEQ-COMPAT-HOST-V1:'), sha256(image)]),
    privateKey,
  );
  const proofSha = shaHex(proof);
  const anchor = {
    schemaVersion: 1,
    checkerVersion: '0.1.0',
    compatibility: {
      hostApiVersion: 1,
      role: 'compat',
      selfCheckCapability: 'compat.selfcheck',
      checkSignerRepeat: 3,
    },
    release: {
      repository: 'DevvveQ/WeQ',
      tag: 'compat-checker-v0.1.0',
      targets: {
        [target]: {
          asset: 'weq-compat-linux-x64',
          proofAsset: 'weq-compat-linux-x64.sig',
          sha256: imageSha,
          proofSha256: proofSha,
        },
      },
    },
  };
  assert.throws(
    () =>
      validateCheckerAnchor(JSON.parse(readFileSync('compat/checker.json', 'utf8')), 'linux-x64'),
    (error) => classifyCompatError(error).classification === 'missing-artifact',
  );
  writeFileSync(join(dir, 'weq-compat-linux-x64'), image);
  writeFileSync(join(dir, 'weq-compat-linux-x64.sig'), proof);
  const verified = verifyCheckerArtifacts({
    anchor,
    target,
    checkerDir: dir,
    publicKeys: [publicKey],
  });
  assert.equal(verified.checkerVersion, '0.1.0');
  assert.equal(verified.imageSha256, imageSha);
  const badAnchor = structuredClone(anchor);
  badAnchor.release.targets[target].sha256 = '0'.repeat(64);
  assert.throws(
    () =>
      verifyCheckerArtifacts({
        anchor: badAnchor,
        target,
        checkerDir: dir,
        publicKeys: [publicKey],
      }),
    /摘要/,
  );
  writeFileSync(join(dir, 'weq-compat-linux-x64.sig'), Buffer.alloc(64));
  assert.throws(
    () => verifyCheckerArtifacts({ anchor, target, checkerDir: dir, publicKeys: [publicKey] }),
    /证明/,
  );
});

test('子进程信封校验复核目标、版本、host 能力与成功条件', () => {
  const report = normalizeCompatReport(makeCompatReport());
  const context = {
    target: 'linux-x64',
    checkerVersion: '0.1.0',
    checkerSha256: 'a'.repeat(64),
    wrapperSha256: report.wrapperSha256 ?? 'b'.repeat(64),
    paths: ['/tmp/run'],
  };
  const host = {
    apiVersion: 1,
    role: 'compat',
    authenticated: true,
    hostAuthorization: 'verified',
    capabilities: ['compat.selfcheck'],
  };
  const base = {
    schemaVersion: 1,
    target: 'linux-x64',
    checkerVersion: '0.1.0',
    checkerSha256: 'a'.repeat(64),
    wrapperSha256: 'b'.repeat(64),
    ok: true,
    classification: 'ok',
    host,
    report: makeCompatReport(),
    vmDirect: true,
  };
  const validated = validateChildEnvelope(base, context);
  assert.equal(validated.ok, true);
  assert.equal('sampleSign' in validated.report, false);
  assert.equal(validated.vmDirect, true);
  const fallback = validateChildEnvelope(
    {
      ...base,
      report: makeCompatReport({ pathUsed: 'sign-core', vmRva: null }),
      vmDirect: false,
    },
    context,
  );
  assert.equal(fallback.ok, true);
  assert.equal(fallback.vmDirect, false);
  assert.throws(
    () => validateChildEnvelope({ ...base, report: makeCompatReport({ succeeded: 0 }) }, context),
    /不满足兼容条件/,
  );
  assert.throws(() => validateChildEnvelope({ ...base, checkerVersion: '9.9.9' }, context), /版本/);
  assert.throws(
    () => validateChildEnvelope({ ...base, host: { ...host, role: 'desktop' } }, context),
    /宿主能力/,
  );
  assert.throws(() => validateChildEnvelope({ ...base, classification: 'bogus' }, context), /分类/);
  const rejected = validateChildEnvelope(
    {
      schemaVersion: 1,
      ok: false,
      classification: 'rejected',
      errorCode: 'HOST_ROLE_DENIED',
      error: 'denied at /tmp/run/file',
      report: null,
      vmDirect: false,
    },
    context,
  );
  assert.equal(rejected.classification, 'rejected');
  assert.equal(rejected.errorCode, 'HOST_ROLE_DENIED');
  assert.doesNotMatch(rejected.error, /\/tmp\/run/);
  const skipped = createSkippedCompatResult({
    platform: 'linux-x64',
    version: '3.2.36',
    url: 'https://qqdl.gtimg.cn/a.deb?sign=secret&t=1',
    now: Date.UTC(2026, 11, 30, 0, 0, 0),
  });
  assert.equal(skipped.skipped, 'cdn-not-ready');
  assert.equal(skipped.url, 'https://qqdl.gtimg.cn/a.deb');
  assert.doesNotMatch(JSON.stringify(skipped), /secret|\?sign=/);
});

function fixtureMergeEnv(now) {
  const latest = {
    fetchedAt: '2026-12-30T00:00:00Z',
    source: 'test',
    versions: {
      'windows-x64': {
        version: '9.9.38',
        url: 'https://qqdl.gtimg.cn/win/QQ.exe',
        updateDate: '2026-12-30',
      },
      'linux-x64': {
        version: '3.2.36',
        url: 'https://qqdl.gtimg.cn/linux/QQ.deb',
        updateDate: '2026-12-30',
      },
      'linux-arm64': {
        version: '3.2.36',
        url: 'https://qqdl.gtimg.cn/linux-arm/QQ.deb',
        updateDate: '2026-12-30',
      },
      'macos-x64': {
        version: '7.0.6',
        url: 'https://qqdl.gtimg.cn/mac/QQ.dmg',
        updateDate: '2026-12-30',
      },
      'macos-arm64': {
        version: '7.0.6',
        url: 'https://qqdl.gtimg.cn/mac/QQ.dmg',
        updateDate: '2026-12-30',
      },
    },
  };
  const pin = {
    tag: 'nt-helper-20261229-c182ea8',
    commit: 'c'.repeat(40),
    manifestSha256: 'd'.repeat(64),
    platforms: Object.fromEntries(
      TARGETS.map((target, index) => [target, { sha256: String(index + 1).repeat(64) }]),
    ),
  };
  const anchor = {
    schemaVersion: 1,
    checkerVersion: '0.1.0',
    compatibility: {
      hostApiVersion: 1,
      role: 'compat',
      selfCheckCapability: 'compat.selfcheck',
      checkSignerRepeat: 3,
    },
    release: {
      repository: 'DevvveQ/WeQ',
      tag: 'compat-checker-v0.1.0',
      targets: Object.fromEntries(
        TARGETS.map((target, index) => [
          target,
          {
            asset: `asset-${target}`,
            proofAsset: `proof-${target}`,
            sha256: String(index + 6).repeat(64),
            proofSha256: String(index + 7).repeat(64),
          },
        ]),
      ),
    },
  };
  const supported = {
    platforms: {
      'linux-x64': [
        {
          version: '3.2.35',
          url: 'https://qqdl.gtimg.cn/linux/old.deb',
          verifiedAt: '2026-11-08T15:16:34.284Z',
          sign: {
            ok: true,
            signCoreRva: 71401980,
            vmRva: 72245024,
            vmKind: 'linux-vm-entry',
            pathUsed: 'vm',
            signLength: 48,
            sampleSign: 'OLD'.repeat(20),
          },
        },
      ],
    },
    pending: [],
  };
  const reportFor = (platform, overrides = {}) => {
    const target = targetForPlatform(platform);
    return {
      schemaVersion: 2,
      platform,
      target,
      version: latest.versions[platform].version,
      url: latest.versions[platform].url,
      generatedAt: new Date(now - 60_000).toISOString(),
      packageSha256: '1'.repeat(64),
      wrapperSha256: '2'.repeat(64),
      native: {
        tag: pin.tag,
        commit: pin.commit,
        manifestSha256: pin.manifestSha256,
        sha256: pin.platforms[target].sha256,
      },
      checker: {
        version: anchor.checkerVersion,
        sha256: anchor.release.targets[target].sha256,
      },
      ok: true,
      classification: 'ok',
      vmDirect: true,
      report: makeCompatReport(),
      desktopBuild: {
        platform: 'linux',
        version: `${latest.versions[platform].version}-1`,
        subAppId: '537410808',
        qua: 'V1_LNX_NQ_3.2.36_1_GW_B',
        architecture: 'x64',
      },
      ...overrides,
    };
  };
  return { now, latest, pin, anchor, supported, reportFor };
}

test('报告合并：成功清理 pending、保留历史记录且新记录不含 sampleSign', () => {
  const now = Date.UTC(2026, 11, 30, 12, 0, 0);
  const env = fixtureMergeEnv(now);
  env.supported.pending.push({
    platform: 'linux-x64',
    version: '3.2.36',
    url: env.latest.versions['linux-x64'].url,
    discoveredAt: '2026-12-30T00:00:00Z',
  });
  const report = env.reportFor('linux-x64');
  report.report.sampleSign = 'FF'.repeat(32);
  const result = mergeVersionReports({
    ...env,
    reports: [{ directory: 'signcheck-linux-x64', report }],
    expectedPlatforms: ['linux-x64'],
  });
  assert.equal(result.verified, 1);
  assert.equal(result.skipped, 0);
  assert.equal(result.failed, 0);
  assert.equal(result.supported.pending.length, 0);
  const list = result.supported.platforms['linux-x64'];
  assert.equal(list.length, 2);
  assert.equal(list[0].version, '3.2.36');
  assert.equal(list[0].sign.ok, true);
  assert.equal(list[0].sign.signCoreRva, 1234);
  assert.equal(list[0].sign.succeeded, 3);
  assert.equal(list[0].sign.failures, 0);
  assert.equal('sampleSign' in list[0].sign, false);
  assert.equal('signLength' in list[0].sign, false);
  assert.equal(list[0].desktopBuild.subAppId, '537410808');
  assert.match(list[0].verifiedAt, /^2026-12-30T12:00:00\.000Z$/);
  const historical = list.find((entry) => entry.version === '3.2.35');
  assert.equal(historical.sign.sampleSign, 'OLD'.repeat(20));
  assert.equal(historical.sign.signLength, 48);
});

test('报告合并：VM 回退仍兼容且 vmDirect 另报，支持同版本换包历史 desktopBuilds', () => {
  const now = Date.UTC(2026, 11, 30, 12, 0, 0);
  const env = fixtureMergeEnv(now);
  const previous = {
    version: '3.2.36',
    url: 'https://qqdl.gtimg.cn/linux/replaced.deb',
    verifiedAt: '2026-12-20T00:00:00.000Z',
    sign: { ok: true, signCoreRva: 1, pathUsed: 'vm', sampleSign: 'OLD' },
    desktopBuild: {
      platform: 'linux',
      version: '3.2.36-0',
      subAppId: '537400000',
      architecture: 'x64',
    },
  };
  env.supported.platforms['linux-x64'].unshift(previous);
  const report = env.reportFor('linux-x64');
  report.vmDirect = false;
  report.report = makeCompatReport({ pathUsed: 'sign-core', vmRva: null, vmKind: null });
  const result = mergeVersionReports({
    ...env,
    reports: [{ directory: 'signcheck-linux-x64', report }],
  });
  assert.equal(result.verified, 1);
  const current = result.supported.platforms['linux-x64'].find(
    (entry) => entry.version === '3.2.36',
  );
  assert.equal(current.sign.pathUsed, 'sign-core');
  assert.equal(current.sign.vmRva, null);
  assert.equal(current.url, env.latest.versions['linux-x64'].url);
  assert.equal(current.desktopBuilds.length, 2);
  assert.deepEqual(
    current.desktopBuilds.map((item) => item.version),
    ['3.2.36-0', '3.2.36-1'],
  );
});

test('报告合并：缺产物/拒绝/超时/崩溃/格式异常明确分类且不登记 pending', () => {
  const now = Date.UTC(2026, 11, 30, 12, 0, 0);
  const env = fixtureMergeEnv(now);
  env.supported.pending.push(
    {
      platform: 'linux-x64',
      version: '3.2.36',
      url: env.latest.versions['linux-x64'].url,
      discoveredAt: '2026-12-30T00:00:00Z',
    },
    {
      platform: 'windows-x64',
      version: '9.9.38',
      url: env.latest.versions['windows-x64'].url,
      discoveredAt: '2026-12-30T00:00:00Z',
    },
  );
  const failedReport = (platform, classification, errorCode) =>
    env.reportFor(platform, {
      ok: false,
      classification,
      errorCode,
      error: `failed ${classification} at /tmp/secret/path`,
      report: null,
      vmDirect: false,
    });
  for (const [classification, errorCode] of [
    ['missing-artifact', 'MISSING_ARTIFACT'],
    ['rejected', 'HOST_ROLE_DENIED'],
    ['timeout', 'TIMEOUT'],
    ['crash', 'CRASH'],
    ['format-error', 'FORMAT_ERROR'],
  ]) {
    const validated = validateVersionReport(
      failedReport('windows-x64', classification, errorCode),
      {
        directory: 'signcheck-windows-x64',
        latest: env.latest,
        pin: env.pin,
        anchor: env.anchor,
        now,
      },
    );
    assert.equal(validated.kind, 'failed');
    assert.equal(validated.classification, classification);
  }
  const success = env.reportFor('linux-x64');
  const result = mergeVersionReports({
    ...env,
    reports: [
      { directory: 'signcheck-linux-x64', report: success },
      {
        directory: 'signcheck-windows-x64',
        report: failedReport('windows-x64', 'rejected', 'HOST_ROLE_DENIED'),
      },
    ],
    expectedPlatforms: ['linux-x64', 'windows-x64'],
  });
  assert.equal(result.verified, 1);
  assert.equal(result.failed, 1);
  assert.equal(result.supported.platforms['windows-x64'], undefined);
  assert.deepEqual(
    result.supported.pending.map((entry) => entry.platform),
    ['windows-x64'],
  );
  assert.equal(
    classify(failedReport('windows-x64', 'rejected', 'HOST_ROLE_DENIED'), 'failure').text.includes(
      '被拒绝',
    ),
    true,
  );
  assert.equal(
    classify(failedReport('windows-x64', 'missing-artifact', 'X'), 'failure').text.includes(
      '缺少受控产物',
    ),
    true,
  );
  assert.equal(
    classify(failedReport('windows-x64', 'timeout', 'X'), 'failure').text.includes('超时'),
    true,
  );
  assert.equal(
    classify(failedReport('windows-x64', 'crash', 'X'), 'failure').text.includes('崩溃'),
    true,
  );
  assert.equal(
    classify(failedReport('windows-x64', 'format-error', 'X'), 'failure').text.includes('格式异常'),
    true,
  );
});

test('报告合并：CDN 延迟按 skipped、全跳过、混合矩阵与单端失败保持 pending', () => {
  const now = Date.UTC(2026, 11, 30, 12, 0, 0);
  const env = fixtureMergeEnv(now);
  env.supported.pending.push(
    {
      platform: 'linux-x64',
      version: '3.2.36',
      url: env.latest.versions['linux-x64'].url,
      discoveredAt: '2026-12-30T00:00:00Z',
    },
    {
      platform: 'windows-x64',
      version: '9.9.38',
      url: env.latest.versions['windows-x64'].url,
      discoveredAt: '2026-12-30T00:00:00Z',
    },
  );
  const skipped = (platform) =>
    createSkippedCompatResult({
      platform,
      version: env.latest.versions[platform].version,
      url: env.latest.versions[platform].url,
      now: now - 60_000,
    });
  const allSkip = mergeVersionReports({
    ...env,
    reports: ['linux-x64', 'windows-x64'].map((platform) => ({
      directory: `signcheck-${platform}`,
      report: skipped(platform),
    })),
    expectedPlatforms: ['linux-x64', 'windows-x64'],
  });
  assert.equal(allSkip.verified, 0);
  assert.equal(allSkip.skipped, 2);
  assert.equal(allSkip.failed, 0);
  assert.deepEqual(allSkip.supported.pending, env.supported.pending);
  assert.equal(classify(skipped('linux-x64'), 'success').text.includes('CDN 暂未放出'), true);

  const mixed = mergeVersionReports({
    ...env,
    reports: [
      { directory: 'signcheck-linux-x64', report: env.reportFor('linux-x64') },
      { directory: 'signcheck-windows-x64', report: skipped('windows-x64') },
    ],
    expectedPlatforms: ['linux-x64', 'windows-x64'],
  });
  assert.equal(mixed.verified, 1);
  assert.equal(mixed.skipped, 1);
  assert.deepEqual(
    mixed.supported.pending.map((entry) => entry.platform),
    ['windows-x64'],
  );

  const singleFail = mergeVersionReports({
    ...env,
    reports: [
      { directory: 'signcheck-linux-x64', report: env.reportFor('linux-x64') },
      {
        directory: 'signcheck-windows-x64',
        report: env.reportFor('windows-x64', {
          ok: false,
          classification: 'incompatible',
          errorCode: 'INCOMPATIBLE',
          error: 'signCore missing',
          report: null,
          vmDirect: false,
        }),
      },
    ],
    expectedPlatforms: ['linux-x64', 'windows-x64'],
  });
  assert.equal(singleFail.verified, 1);
  assert.equal(singleFail.failed, 1);
  assert.deepEqual(
    singleFail.supported.pending.map((entry) => entry.platform),
    ['windows-x64'],
  );
  assert.equal(singleFail.supported.platforms['windows-x64'], undefined);
});

test('报告合并拒绝错配、陈旧、过期、pin/checker 不一致与缺失矩阵项', () => {
  const now = Date.UTC(2026, 11, 30, 12, 0, 0);
  const env = fixtureMergeEnv(now);
  const validate = (report, extra = {}) =>
    validateVersionReport(report, {
      directory: `signcheck-${report.platform ?? 'linux-x64'}`,
      latest: env.latest,
      pin: env.pin,
      anchor: env.anchor,
      now,
      ...extra,
    });
  const base = env.reportFor('linux-x64');
  assert.equal(validate(base).kind, 'verified');
  assert.throws(() => validate({ ...base, version: '3.2.35' }), /最新/);
  assert.throws(() => validate({ ...base, url: 'https://qqdl.gtimg.cn/old.deb' }), /URL/);
  assert.throws(() => validate({ ...base, url: `${base.url}?sign=temp&t=1` }), /URL/);
  assert.throws(() => validate({ ...base, target: 'darwin-arm64' }), /target/);
  assert.throws(
    () =>
      validate(
        { ...base, platform: 'windows-x64', target: 'win32-x64' },
        { directory: 'signcheck-windows-x64' },
      ),
    /最新|URL/,
  );
  assert.throws(() => validate({ ...base }, { directory: 'signcheck-windows-x64' }), /目录/);
  assert.throws(
    () => validate({ ...base, generatedAt: new Date(now - 7 * 60 * 60 * 1000).toISOString() }),
    /过期/,
  );
  assert.throws(
    () => validate({ ...base, generatedAt: new Date(now + 60 * 60 * 1000).toISOString() }),
    /晚于/,
  );
  assert.throws(() => validate({ ...base, native: { ...base.native, tag: 'old-pin' } }), /native/);
  assert.throws(
    () => validate({ ...base, native: { ...base.native, sha256: 'f'.repeat(64) } }),
    /native/,
  );
  assert.throws(
    () => validate({ ...base, checker: { ...base.checker, sha256: 'f'.repeat(64) } }),
    /checker/,
  );
  assert.throws(
    () => validate({ ...base, checker: { ...base.checker, version: '9.9.9' } }),
    /checker/,
  );
  assert.throws(() => validate({ ...base, packageSha256: 'bad' }), /安装包摘要/);
  assert.throws(
    () => validate({ ...base, report: makeCompatReport({ succeeded: 2 }) }),
    /兼容性条件/,
  );
  assert.throws(
    () =>
      validate({
        ...base,
        report: makeCompatReport({ succeeded: 3, failures: 1, signCoreRva: 10 }),
      }),
    /兼容性条件/,
  );
  assert.throws(() => validate({ ...base, vmDirect: false }), /vmDirect/);
  assert.throws(() => validate({ ...base, schemaVersion: 1 }), /schemaVersion/);
  assert.throws(
    () => validate({ ...base }, { expectedPlatforms: ['windows-x64'] }),
    /不在本轮矩阵/,
  );
  assert.throws(
    () =>
      mergeVersionReports({
        ...env,
        reports: [{ directory: 'signcheck-linux-x64', report: base }],
        expectedPlatforms: ['linux-x64', 'windows-x64'],
        // 即使至少有一份成功，矩阵缺失平台也必须拒绝写仓。
      }),
    /缺少期望矩阵平台的报告/,
  );
});

test('历史 mergeSupportedEntry/mergeDesktopBuilds 行为保持兼容', () => {
  const list = [];
  mergeSupportedEntry(list, {
    version: '9.9.38',
    url: 'https://old',
    desktopBuild: { subAppId: '537410808', version: '9.9.38-1', platform: 'windows' },
  });
  mergeSupportedEntry(list, {
    version: '9.9.38',
    url: 'https://new',
    desktopBuild: { subAppId: '537410808', version: '9.9.38-2', platform: 'windows' },
  });
  assert.equal(list.length, 1);
  assert.equal(list[0].url, 'https://new');
  assert.equal(list[0].desktopBuilds.length, 2);
  assert.equal(targetForPlatform('windows-x64'), 'win32-x64');
  assert.equal(platformForTarget('darwin-arm64'), 'macos-arm64');
  assert.equal(compatHostName('win32-x64'), 'weq-compat.exe');
  assert.throws(() => targetForPlatform('linux-riscv64'), /未知/);
  assert.equal(lstatSync.length >= 1, true);
});

test('受控执行器隔离环境并将成功/VM 回退/拒绝/缺产物/超时/崩溃/格式异常分类', (t) => {
  const dir = tempDir(t);
  const target = compatTargetForRuntime(process.platform, process.arch);
  const nativeDir = join(dir, 'native');
  const checkerDir = join(dir, 'checker');
  mkdirSync(nativeDir);
  mkdirSync(checkerDir);
  const nativeFixture = makeP256ManifestFixture(nativeDir, target);
  const { privateKey, publicKey } = makeEdKeyPair();
  const checkerImage = Buffer.concat([imageMagic(process.platform), Buffer.from('checker')]);
  const checkerProof = signEd25519(
    Buffer.concat([Buffer.from('WEQ-COMPAT-HOST-V1:'), sha256(checkerImage)]),
    privateKey,
  );
  const asset = `weq-compat-${target}${process.platform === 'win32' ? '.exe' : ''}`;
  const proofAsset = `${asset}.sig`;
  writeFileSync(join(checkerDir, asset), checkerImage);
  writeFileSync(join(checkerDir, proofAsset), checkerProof);
  const anchor = {
    schemaVersion: 1,
    checkerVersion: '0.1.0',
    compatibility: {
      hostApiVersion: 1,
      role: 'compat',
      selfCheckCapability: 'compat.selfcheck',
      checkSignerRepeat: 3,
    },
    release: {
      repository: 'DevvveQ/WeQ',
      tag: 'compat-checker-v0.1.0',
      targets: {
        [target]: {
          asset,
          proofAsset,
          sha256: shaHex(checkerImage),
          proofSha256: shaHex(checkerProof),
        },
      },
    },
  };
  const pinPath = join(dir, 'pinned.json');
  const anchorPath = join(dir, 'checker.json');
  writeFileSync(pinPath, JSON.stringify(nativeFixture.pin));
  writeFileSync(anchorPath, JSON.stringify(anchor));
  const wrapperPath = join(dir, 'wrapper.node');
  const wrapperBytes = Buffer.concat([imageMagic(process.platform), Buffer.from('wrapper')]);
  writeFileSync(wrapperPath, wrapperBytes);
  const installerPath = join(dir, 'QQ.bin');
  writeFileSync(installerPath, Buffer.alloc(10_000_000, 7));
  const now = Date.UTC(2026, 11, 30, 12, 0, 0);
  const cleanUrl = 'https://qqdl.gtimg.cn/QQ.exe';
  const host = {
    apiVersion: 1,
    role: 'compat',
    authenticated: true,
    hostAuthorization: 'verified',
    capabilities: ['compat.selfcheck'],
  };
  const spawnFor = (scenario, seen) => (command, args, options) => {
    seen.push({ command, args, options });
    const outputIndex = args.indexOf('--output');
    const output = args[outputIndex + 1];
    if (scenario === 'timeout')
      return { error: { code: 'ETIMEDOUT' }, status: null, signal: 'SIGKILL' };
    if (scenario === 'crash') return { status: null, signal: 'SIGSEGV', error: null };
    if (scenario === 'format') {
      writeFileSync(output, 'not json');
      return { status: 0, signal: null, error: null };
    }
    if (scenario === 'rejected') {
      writeFileSync(
        output,
        JSON.stringify({
          schemaVersion: 1,
          target,
          checkerVersion: '0.1.0',
          checkerSha256: shaHex(checkerImage),
          ok: false,
          classification: 'rejected',
          errorCode: 'HOST_ROLE_DENIED',
          error: `denied at ${wrapperPath}`,
          report: null,
          vmDirect: false,
        }),
      );
      return { status: 1, signal: null, error: null };
    }
    const report =
      scenario === 'vm-fallback'
        ? makeCompatReport({ pathUsed: 'sign-core', vmRva: null, vmKind: null })
        : makeCompatReport();
    writeFileSync(
      output,
      JSON.stringify({
        schemaVersion: 1,
        target,
        checkerVersion: '0.1.0',
        checkerSha256: shaHex(checkerImage),
        ok: true,
        classification: 'ok',
        host,
        report,
        vmDirect: scenario !== 'vm-fallback',
        wrapperSha256: shaHex(wrapperBytes),
      }),
    );
    return { status: 0, signal: null, error: null };
  };
  const baseOptions = {
    target,
    version: '9.9.38',
    url: `${cleanUrl}?sign=temp&t=1`,
    installerPath,
    wrapperPath,
    nativeDir,
    checkerDir,
    pinPath,
    anchorPath,
    workRoot: dir,
    now,
    timeoutMs: 1000,
    publicKeys: [publicKey],
    nativePublicKey: nativeFixture.compressed,
    baseEnv: {
      ...process.env,
      GH_TOKEN: 'secret-token',
      GITHUB_TOKEN: 'secret-token',
      NODE_OPTIONS: '--require evil.js',
      NINEBIRD_DEV_LEASE: 'leak',
    },
  };
  for (const [scenario, expected, ok] of [
    ['success', 'ok', true],
    ['vm-fallback', 'ok', true],
    ['rejected', 'rejected', false],
    ['timeout', 'timeout', false],
    ['crash', 'crash', false],
    ['format', 'format-error', false],
  ]) {
    const seen = [];
    const outputPath = join(dir, 'out', `${scenario}.json`);
    const result = executeCompatCheck({
      ...baseOptions,
      outputPath,
      spawn: spawnFor(scenario, seen),
    });
    assert.equal(result.ok, ok, scenario);
    assert.equal(result.classification, expected, scenario);
    assert.equal(result.url, cleanUrl, scenario);
    assert.doesNotMatch(
      JSON.stringify(result),
      /sampleSign|signLengths|secret-token|evil\.js|\?sign=|GH_TOKEN/,
      scenario,
    );
    if (seen.length) {
      const child = seen[0];
      assert.equal(child.options.cwd.startsWith(dir), true);
      for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'NODE_OPTIONS', 'NINEBIRD_DEV_LEASE']) {
        assert.equal(key in child.options.env, false, `${scenario} env ${key}`);
      }
      assert.equal(child.options.env.HOME.startsWith(dir), true);
    }
    if (scenario === 'vm-fallback') assert.equal(result.vmDirect, false);
    if (scenario === 'success') assert.equal(result.vmDirect, true);
    if (scenario === 'rejected')
      assert.doesNotMatch(
        result.error,
        new RegExp(wrapperPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
      );
  }
  const missing = executeCompatCheck({
    ...baseOptions,
    wrapperPath: join(dir, 'missing-wrapper.node'),
    outputPath: join(dir, 'out', 'missing.json'),
    spawn: () => {
      throw new Error('缺产物不应启动子进程');
    },
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.classification, 'missing-artifact');
});
