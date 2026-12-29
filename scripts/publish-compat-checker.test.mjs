import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { COMPAT_TARGETS, compatCheckerReleaseTag, compatHostName } from './compat-contract.mjs';
import { publishCompatChecker } from './publish-compat-checker.mjs';

const sha256 = (value) => createHash('sha256').update(value).digest();
const shaHex = (value) => sha256(value).toString('hex');
const SOURCE_COMMIT = 'c'.repeat(40);

function makeAnchor(status, digests) {
  const pending = status === 'pending-controlled-release';
  return {
    schemaVersion: 1,
    checkerVersion: '0.1.0',
    status,
    compatibility: {
      hostApiVersion: 1,
      role: 'compat',
      selfCheckCapability: 'compat.selfcheck',
      checkSignerRepeat: 3,
      requiredSucceeded: 3,
      requiredFailures: 0,
    },
    release: {
      repository: 'DevvveQ/WeQ',
      tag: compatCheckerReleaseTag('0.1.0'),
      targets: Object.fromEntries(
        Object.entries(COMPAT_TARGETS).map(([target, spec]) => [
          target,
          {
            asset: spec.releaseAsset,
            proofAsset: spec.proofAsset,
            sha256: pending ? null : digests[target].sha256,
            proofSha256: pending ? null : digests[target].proofSha256,
          },
        ]),
      ),
    },
  };
}

function makeFixture(
  t,
  { salt = 'v1', sourceCommit = SOURCE_COMMIT, checkerVersion = '0.1.0' } = {},
) {
  const root = mkdtempSync(join(tmpdir(), 'weq-publish-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const inputDir = join(root, 'signed');
  mkdirSync(inputDir);
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const digests = {};
  for (const [target, spec] of Object.entries(COMPAT_TARGETS)) {
    const dir = join(inputDir, `compat-checker-signed-${target}`);
    mkdirSync(dir);
    const bytes = Buffer.from(`checker-${target}-${checkerVersion}-${salt}`);
    const proof = sign(
      null,
      Buffer.concat([Buffer.from('WEQ-COMPAT-HOST-V1:'), sha256(bytes)]),
      privateKey,
    );
    const executable = compatHostName(target);
    writeFileSync(join(dir, executable), bytes);
    writeFileSync(join(dir, 'weq-compat.sig'), proof);
    const meta = {
      schemaVersion: 1,
      checkerVersion,
      target,
      executable,
      proof: 'weq-compat.sig',
      sha256: shaHex(bytes),
      proofSha256: shaHex(proof),
      sourceCommit,
      releaseAsset: spec.releaseAsset,
      proofAsset: spec.proofAsset,
    };
    writeFileSync(join(dir, 'artifact-meta.json'), JSON.stringify(meta, null, 2));
    digests[target] = { sha256: meta.sha256, proofSha256: meta.proofSha256 };
  }
  return {
    root,
    inputDir,
    publicKeys: [publicKey],
    digests,
    anchorPending: makeAnchor('pending-controlled-release', digests),
    anchorReleased: makeAnchor('released', digests),
  };
}

function createFakeGh(options = {}) {
  const state = {
    latestTag: options.latestTag ?? 'v2.8.13',
    releasesById: new Map(),
    releasesByTag: new Map(options.releasesByTag ?? []),
    nextId: 100,
    calls: [],
    createdBodies: [],
    patchBodies: [],
    uploadCalls: [],
    deleteCalls: [],
    fail: options.fail,
  };
  if (options.release) {
    state.releasesById.set(options.release.id, options.release);
    state.releasesByTag.set(options.release.tag_name, options.release);
  }
  const ok = (value) => ({ status: 0, stdout: JSON.stringify(value), stderr: '' });
  const runGh = (args, callOptions = {}) => {
    const methodIndex = args.indexOf('--method');
    const method = methodIndex >= 0 ? args[methodIndex + 1] : 'GET';
    const endpoint = args[args.length - 1];
    const inputIndex = args.indexOf('--input');
    const inputRaw = inputIndex >= 0 ? args[inputIndex + 1] : undefined;
    const call = {
      method,
      endpoint,
      args: [...args],
      inputFile: inputRaw && inputRaw !== '-' ? inputRaw : undefined,
      inputText: inputRaw === '-' ? callOptions.input : undefined,
    };
    state.calls.push(call);
    if (state.fail) {
      const failed = state.fail(call, state);
      if (failed) return failed;
    }
    const match = /^repos\/[^/]+\/[^/]+\/(.*)$/.exec(endpoint);
    if (!match) return { status: 1, stdout: '', stderr: `bad endpoint ${endpoint}` };
    const rest = match[1];
    if (method === 'GET' && rest === 'releases/latest')
      return ok({ tag_name: state.latestTag, draft: false, prerelease: false });
    if (method === 'GET' && rest.startsWith('releases/tags/')) {
      const tag = decodeURIComponent(rest.slice('releases/tags/'.length));
      const release = state.releasesByTag.get(tag);
      if (!release) return { status: 1, stdout: '', stderr: 'HTTP 404: Not Found' };
      return ok(release);
    }
    if (method === 'POST' && rest === 'releases') {
      const body = JSON.parse(call.inputText);
      const id = state.nextId++;
      const release = {
        id,
        tag_name: body.tag_name,
        target_commitish: body.target_commitish,
        name: body.name,
        body: body.body,
        draft: body.draft,
        prerelease: body.prerelease,
        assets: [],
      };
      state.releasesById.set(id, release);
      if (body.draft !== true) state.releasesByTag.set(release.tag_name, release);
      state.createdBodies.push(body);
      return ok(release);
    }
    const uploadMatch = /^releases\/(\d+)\/assets\?name=(.+)$/.exec(rest);
    if (method === 'POST' && uploadMatch) {
      const id = Number(uploadMatch[1]);
      const name = decodeURIComponent(uploadMatch[2]);
      const release = state.releasesById.get(id);
      if (!release) return { status: 1, stdout: '', stderr: 'missing release' };
      const path = call.inputFile;
      const bytes = readFileSync(path);
      const asset = {
        name,
        size: bytes.length,
        digest: `sha256:${shaHex(bytes)}`,
      };
      release.assets.push(asset);
      state.uploadCalls.push({ id, name, path });
      return ok(asset);
    }
    const releaseIdMatch = /^releases\/(\d+)$/.exec(rest);
    if (method === 'GET' && releaseIdMatch) {
      const release = state.releasesById.get(Number(releaseIdMatch[1]));
      if (!release) return { status: 1, stdout: '', stderr: 'HTTP 404: Not Found' };
      return ok(release);
    }
    if (method === 'PATCH' && releaseIdMatch) {
      const release = state.releasesById.get(Number(releaseIdMatch[1]));
      if (!release) return { status: 1, stdout: '', stderr: 'missing release' };
      const body = JSON.parse(call.inputText);
      if (typeof body.draft === 'boolean') release.draft = body.draft;
      if (typeof body.prerelease === 'boolean') release.prerelease = body.prerelease;
      state.patchBodies.push(body);
      if (release.draft === false) state.releasesByTag.set(release.tag_name, release);
      return ok(release);
    }
    if (method === 'DELETE' && releaseIdMatch) {
      const id = Number(releaseIdMatch[1]);
      const release = state.releasesById.get(id);
      if (release) state.releasesByTag.delete(release.tag_name);
      state.releasesById.delete(id);
      state.deleteCalls.push(id);
      return { status: 0, stdout: '', stderr: '' };
    }
    return { status: 1, stdout: '', stderr: `unexpected ${method} ${endpoint}` };
  };
  return { state, runGh };
}

test('辅助 Release 首次发布：草稿完整上传五端后才公开，不占用 Latest，无 --clobber', (t) => {
  const fixture = makeFixture(t);
  const fake = createFakeGh();
  const result = publishCompatChecker({
    inputDir: fixture.inputDir,
    anchor: fixture.anchorPending,
    sourceCommit: SOURCE_COMMIT,
    publicKeys: fixture.publicKeys,
    runGh: fake.runGh,
  });
  assert.equal(result.status, 'published');
  assert.equal(result.tag, 'compat-checker-v0.1.0');
  assert.equal(result.sourceCommit, SOURCE_COMMIT);
  const release = fake.state.releasesByTag.get('compat-checker-v0.1.0');
  assert.ok(release);
  assert.equal(release.draft, false);
  assert.equal(release.prerelease, true);
  assert.equal(release.target_commitish, SOURCE_COMMIT);
  assert.equal(release.assets.length, 10);
  assert.equal(fake.state.latestTag, 'v2.8.13');
  assert.equal(fake.state.createdBodies.length, 1);
  assert.deepEqual(
    {
      draft: fake.state.createdBodies[0].draft,
      prerelease: fake.state.createdBodies[0].prerelease,
      make_latest: fake.state.createdBodies[0].make_latest,
      target_commitish: fake.state.createdBodies[0].target_commitish,
    },
    {
      draft: true,
      prerelease: true,
      make_latest: 'false',
      target_commitish: SOURCE_COMMIT,
    },
  );
  assert.equal(fake.state.patchBodies.length, 1);
  assert.deepEqual(
    {
      draft: fake.state.patchBodies[0].draft,
      prerelease: fake.state.patchBodies[0].prerelease,
      make_latest: fake.state.patchBodies[0].make_latest,
    },
    { draft: false, prerelease: true, make_latest: 'false' },
  );
  assert.equal(fake.state.uploadCalls.length, 10);
  assert.equal(fake.state.deleteCalls.length, 0);
  assert.equal(
    fake.state.calls.some((call) => call.args.includes('--clobber')),
    false,
  );
  const patchIndex = fake.state.calls.findIndex((call) => call.method === 'PATCH');
  const lastUploadIndex = fake.state.calls
    .map((call, index) => ({ call, index }))
    .filter(({ call }) => call.endpoint.includes('/assets?name='))
    .at(-1).index;
  assert.ok(lastUploadIndex < patchIndex, '必须在全部上传并核对后才公开');
});

test('同版本重跑：摘要一致幂等成功，不发任何写请求', (t) => {
  const fixture = makeFixture(t);
  const fake = createFakeGh();
  publishCompatChecker({
    inputDir: fixture.inputDir,
    anchor: fixture.anchorPending,
    sourceCommit: SOURCE_COMMIT,
    publicKeys: fixture.publicKeys,
    runGh: fake.runGh,
  });
  fake.state.calls.length = 0;
  fake.state.uploadCalls.length = 0;
  fake.state.patchBodies.length = 0;
  const result = publishCompatChecker({
    inputDir: fixture.inputDir,
    anchor: fixture.anchorReleased,
    sourceCommit: SOURCE_COMMIT,
    publicKeys: fixture.publicKeys,
    runGh: fake.runGh,
  });
  assert.equal(result.status, 'up-to-date');
  assert.equal(result.releaseId, 100);
  assert.equal(
    fake.state.calls.some((call) => ['POST', 'PATCH', 'DELETE'].includes(call.method)),
    false,
  );
  assert.equal(fake.state.uploadCalls.length, 0);
  assert.equal(fake.state.latestTag, 'v2.8.13');
});

test('摘要变化、正式同名 Release 与 Latest 占用都中止且不覆盖资产', (t) => {
  const fixture = makeFixture(t);
  const fake = createFakeGh();
  publishCompatChecker({
    inputDir: fixture.inputDir,
    anchor: fixture.anchorPending,
    sourceCommit: SOURCE_COMMIT,
    publicKeys: fixture.publicKeys,
    runGh: fake.runGh,
  });
  const before = structuredClone(fake.state.releasesByTag.get('compat-checker-v0.1.0'));
  fake.state.calls.length = 0;
  const changed = makeFixture(t, { salt: 'v2' });
  assert.throws(
    () =>
      publishCompatChecker({
        inputDir: changed.inputDir,
        anchor: changed.anchorPending,
        sourceCommit: SOURCE_COMMIT,
        publicKeys: changed.publicKeys,
        runGh: fake.runGh,
      }),
    /摘要不一致/,
  );
  assert.equal(
    fake.state.calls.some((call) => ['POST', 'PATCH', 'DELETE'].includes(call.method)),
    false,
  );
  assert.deepEqual(fake.state.releasesByTag.get('compat-checker-v0.1.0'), before);

  // 同名辅助 Release 但来源提交不同：必须冲突，不得按幂等接受。
  const otherCommitRelease = structuredClone(before);
  otherCommitRelease.target_commitish = 'd'.repeat(40);
  const otherCommitFake = createFakeGh({ release: otherCommitRelease });
  assert.throws(
    () =>
      publishCompatChecker({
        inputDir: fixture.inputDir,
        anchor: fixture.anchorReleased,
        sourceCommit: SOURCE_COMMIT,
        publicKeys: fixture.publicKeys,
        runGh: otherCommitFake.runGh,
      }),
    /来源提交/,
  );
  assert.equal(otherCommitFake.state.createdBodies.length, 0);

  // 同名正式 Release 不允许被当作辅助 Release。
  const officialFixture = makeFixture(t);
  const officialFake = createFakeGh({
    release: {
      id: 7,
      tag_name: 'compat-checker-v0.1.0',
      draft: false,
      prerelease: false,
      assets: [],
    },
  });
  assert.throws(
    () =>
      publishCompatChecker({
        inputDir: officialFixture.inputDir,
        anchor: officialFixture.anchorPending,
        sourceCommit: SOURCE_COMMIT,
        publicKeys: officialFixture.publicKeys,
        runGh: officialFake.runGh,
      }),
    /正式 Release/,
  );
  assert.equal(officialFake.state.createdBodies.length, 0);

  // 已存在 prerelease 完整资产，但 Latest 指向它，也必须拒绝。
  const latestFake = createFakeGh({
    release: structuredClone(before),
    latestTag: 'compat-checker-v0.1.0',
  });
  assert.throws(
    () =>
      publishCompatChecker({
        inputDir: fixture.inputDir,
        anchor: fixture.anchorReleased,
        sourceCommit: SOURCE_COMMIT,
        publicKeys: fixture.publicKeys,
        runGh: latestFake.runGh,
      }),
    /Latest/,
  );
  assert.equal(latestFake.state.createdBodies.length, 0);
  assert.equal(latestFake.state.patchBodies.length, 0);
});

test('查询异常/上传中断：中止并清理草稿，不留下空或半套公开资产', (t) => {
  const fixture = makeFixture(t);
  const networkFake = createFakeGh({
    fail: (call) =>
      call.method === 'GET' && call.endpoint.includes('/releases/tags/')
        ? { status: 1, stdout: '', stderr: 'network timeout' }
        : null,
  });
  assert.throws(
    () =>
      publishCompatChecker({
        inputDir: fixture.inputDir,
        anchor: fixture.anchorPending,
        sourceCommit: SOURCE_COMMIT,
        publicKeys: fixture.publicKeys,
        runGh: networkFake.runGh,
      }),
    /network timeout/,
  );
  assert.equal(networkFake.state.createdBodies.length, 0);
  assert.equal(networkFake.state.deleteCalls.length, 0);

  const uploadFake = createFakeGh({
    fail: (call, state) =>
      call.method === 'POST' &&
      call.endpoint.includes('/assets?name=') &&
      state.uploadCalls.length === 3
        ? { status: 1, stdout: '', stderr: 'connection reset during upload' }
        : null,
  });
  assert.throws(
    () =>
      publishCompatChecker({
        inputDir: fixture.inputDir,
        anchor: fixture.anchorPending,
        sourceCommit: SOURCE_COMMIT,
        publicKeys: fixture.publicKeys,
        runGh: uploadFake.runGh,
      }),
    /connection reset/,
  );
  assert.equal(uploadFake.state.deleteCalls.length, 1);
  assert.equal(uploadFake.state.releasesById.size, 0);
  assert.equal(uploadFake.state.releasesByTag.size, 0);
  assert.equal(uploadFake.state.patchBodies.length, 0);
  assert.equal(uploadFake.state.latestTag, 'v2.8.13');
});

test('本地前置校验：缺一端、来源提交不符、版本锚状态不一致都在调用 gh 前失败', (t) => {
  const missing = makeFixture(t);
  rmSync(join(missing.inputDir, 'compat-checker-signed-darwin-arm64'), {
    recursive: true,
    force: true,
  });
  const fake = createFakeGh();
  assert.throws(
    () =>
      publishCompatChecker({
        inputDir: missing.inputDir,
        anchor: missing.anchorPending,
        sourceCommit: SOURCE_COMMIT,
        publicKeys: missing.publicKeys,
        runGh: fake.runGh,
      }),
    /缺少 darwin-arm64/,
  );
  assert.equal(fake.state.calls.length, 0);

  const wrongCommit = makeFixture(t);
  assert.throws(
    () =>
      publishCompatChecker({
        inputDir: wrongCommit.inputDir,
        anchor: wrongCommit.anchorPending,
        sourceCommit: 'd'.repeat(40),
        publicKeys: wrongCommit.publicKeys,
        runGh: fake.runGh,
      }),
    /不一致/,
  );
  assert.equal(fake.state.calls.length, 0);

  const pendingFilled = makeFixture(t);
  pendingFilled.anchorPending.release.targets['linux-x64'].sha256 = 'a'.repeat(64);
  assert.throws(
    () =>
      publishCompatChecker({
        inputDir: pendingFilled.inputDir,
        anchor: pendingFilled.anchorPending,
        sourceCommit: SOURCE_COMMIT,
        publicKeys: pendingFilled.publicKeys,
        runGh: fake.runGh,
      }),
    /pending|摘要|版本锚/,
  );
  assert.equal(fake.state.calls.length, 0);

  const releasedMismatch = makeFixture(t);
  releasedMismatch.anchorReleased.release.targets['linux-x64'].sha256 = 'f'.repeat(64);
  assert.throws(
    () =>
      publishCompatChecker({
        inputDir: releasedMismatch.inputDir,
        anchor: releasedMismatch.anchorReleased,
        sourceCommit: SOURCE_COMMIT,
        publicKeys: releasedMismatch.publicKeys,
        runGh: fake.runGh,
      }),
    /不一致/,
  );
  assert.equal(fake.state.calls.length, 0);
});
