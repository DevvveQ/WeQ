import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { COMPAT_TARGETS, compatCheckerReleaseTag, compatHostName } from './compat-contract.mjs';
import {
  planCompatPublication,
  publishCompatChecker,
  resolveAssetUploadUrl,
} from './publish-compat-checker.mjs';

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
    digests[target] = {
      sha256: meta.sha256,
      proofSha256: meta.proofSha256,
      size: bytes.length,
      proofSize: proof.length,
    };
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

function resolveGhEndpoint(endpoint) {
  return new URL(endpoint, 'https://api.github.com/');
}

function createFakeGh(options = {}) {
  const state = {
    repository: options.repository ?? 'DevvveQ/WeQ',
    latestTag: options.latestTag ?? 'v2.8.13',
    releasesById: new Map(),
    releasesByTag: new Map(),
    tags: new Map(),
    tagObjectByTag: new Map(),
    tagObjects: new Map(),
    branches: new Map(options.branches ?? []),
    nextId: 100,
    calls: [],
    createdBodies: [],
    patchBodies: [],
    uploadCalls: [],
    deleteCalls: [],
    fail: options.fail,
    omitUploadUrl: options.omitUploadUrl === true,
  };
  for (const [tag, value] of options.tags ?? []) {
    if (typeof value === 'string') {
      state.tags.set(tag, value);
    } else {
      state.tags.set(tag, value.commit);
      state.tagObjectByTag.set(tag, value.sha);
      state.tagObjects.set(value.sha, { type: 'commit', sha: value.commit });
    }
  }
  const ok = (value) => ({ status: 0, stdout: JSON.stringify(value), stderr: '' });
  const errorResponse = (status, message) => ({
    status: 1,
    stderr: `gh: ${message} (HTTP ${status})`,
    stdout: JSON.stringify({ message, status: String(status) }),
  });
  const notFound = () => errorResponse(404, 'Not Found');
  const addRelease = (release) => {
    state.releasesById.set(release.id, release);
    if (release.draft === false) {
      state.releasesByTag.set(release.tag_name, release);
      if (!state.tags.has(release.tag_name))
        state.tags.set(release.tag_name, release.target_commitish);
    }
  };
  if (options.release) addRelease(options.release);
  for (const release of options.releasesByTag ?? []) addRelease(release);
  const runGh = (args, callOptions = {}) => {
    const methodIndex = args.indexOf('--method');
    const method = methodIndex >= 0 ? args[methodIndex + 1] : 'GET';
    const endpoint = args[args.length - 1];
    const inputIndex = args.indexOf('--input');
    const inputRaw = inputIndex >= 0 ? args[inputIndex + 1] : undefined;
    const headers = [];
    for (let i = 0; i < args.length - 1; i += 1) {
      if (args[i] === '-H') headers.push(args[i + 1]);
    }
    const abs = resolveGhEndpoint(endpoint);
    const call = {
      method,
      endpoint,
      url: abs.href,
      host: abs.hostname,
      pathname: abs.pathname,
      query: abs.search,
      args: [...args],
      headers,
      inputFile: inputRaw && inputRaw !== '-' ? inputRaw : undefined,
      inputText: inputRaw === '-' ? callOptions.input : undefined,
    };
    state.calls.push(call);
    if (state.fail) {
      const failed = state.fail(call, state);
      if (failed) return failed;
    }
    const match = /^\/repos\/([^/]+)\/([^/]+)\/(.*)$/.exec(abs.pathname);
    if (!match) return { status: 1, stdout: '', stderr: `bad endpoint ${abs.href}` };
    if (abs.hostname !== 'api.github.com' && abs.hostname !== 'uploads.github.com')
      return { status: 1, stdout: '', stderr: `unexpected host ${abs.hostname}` };
    const repoName = `${match[1]}/${match[2]}`;
    const rest = match[3];
    if (abs.hostname === 'uploads.github.com') {
      if (method !== 'POST')
        return { status: 1, stdout: '', stderr: 'upload host only accepts POST' };
      const uploadMatch = /^releases\/(\d+)\/assets$/.exec(rest);
      if (!uploadMatch) return { status: 1, stdout: '', stderr: `bad upload path ${rest}` };
      const id = Number(uploadMatch[1]);
      const name = abs.searchParams.get('name');
      if (!name) return { status: 1, stdout: '', stderr: 'missing upload asset name' };
      const release = state.releasesById.get(id);
      if (!release) return { status: 1, stdout: '', stderr: 'missing release' };
      if (!release.draft) return { status: 1, stdout: '', stderr: 'release is not draft' };
      if (repoName.toLowerCase() !== state.repository.toLowerCase())
        return { status: 1, stdout: '', stderr: 'upload repository mismatch' };
      const path = call.inputFile;
      if (!path) return { status: 1, stdout: '', stderr: 'missing upload input file' };
      const bytes = readFileSync(path);
      const lengthHeader = headers.find((item) => /^content-length:/i.test(item));
      const declaredLength = lengthHeader
        ? Number(lengthHeader.slice(lengthHeader.indexOf(':') + 1).trim())
        : null;
      if (!Number.isInteger(declaredLength) || declaredLength !== bytes.length) {
        return {
          status: 1,
          stdout: '',
          stderr: `content-length mismatch: expected ${bytes.length}, got ${declaredLength}`,
        };
      }
      const asset = { name, size: bytes.length, digest: `sha256:${shaHex(bytes)}` };
      release.assets.push(asset);
      state.uploadCalls.push({
        id,
        name,
        path,
        url: abs.href,
        host: abs.hostname,
        declaredLength,
        size: bytes.length,
        sha256: shaHex(bytes),
      });
      return ok(asset);
    }
    if (method === 'GET' && rest === 'releases/latest')
      return ok({ tag_name: state.latestTag, draft: false, prerelease: false });
    if (method === 'GET' && rest.startsWith('commits/')) {
      const ref = decodeURIComponent(rest.slice('commits/'.length));
      const commit = state.tags.get(ref) ?? state.branches.get(ref) ?? null;
      if (!commit) return errorResponse(422, `No commit found for SHA: ${ref}`);
      return ok({ sha: commit });
    }
    if (method === 'GET' && rest.startsWith('git/ref/tags/')) {
      const tag = decodeURIComponent(rest.slice('git/ref/tags/'.length));
      if (!state.tags.has(tag)) return notFound();
      const annotatedSha = state.tagObjectByTag.get(tag);
      if (annotatedSha)
        return ok({ ref: `refs/tags/${tag}`, object: { type: 'tag', sha: annotatedSha } });
      return ok({
        ref: `refs/tags/${tag}`,
        object: { type: 'commit', sha: state.tags.get(tag) },
      });
    }
    if (method === 'GET' && rest.startsWith('git/tags/')) {
      const sha = decodeURIComponent(rest.slice('git/tags/'.length));
      const tagObject = state.tagObjects.get(sha);
      if (!tagObject) return notFound();
      return ok({
        sha,
        tag: 'annotated',
        object: { type: tagObject.type, sha: tagObject.sha },
      });
    }
    if (method === 'GET' && rest.startsWith('releases/tags/')) {
      const tag = decodeURIComponent(rest.slice('releases/tags/'.length));
      const release = state.releasesByTag.get(tag);
      if (!release) return notFound();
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
        ...(state.omitUploadUrl
          ? {}
          : {
              upload_url: `https://uploads.github.com/repos/${repoName}/releases/${id}/assets{?name,label}`,
            }),
      };
      state.releasesById.set(id, release);
      if (body.draft !== true) addRelease(release);
      state.createdBodies.push(body);
      return ok(release);
    }
    const releaseIdMatch = /^releases\/(\d+)$/.exec(rest);
    if (method === 'GET' && releaseIdMatch) {
      const release = state.releasesById.get(Number(releaseIdMatch[1]));
      if (!release) return notFound();
      return ok(release);
    }
    if (method === 'PATCH' && releaseIdMatch) {
      const release = state.releasesById.get(Number(releaseIdMatch[1]));
      if (!release) return notFound();
      const body = JSON.parse(call.inputText);
      if (typeof body.draft === 'boolean') release.draft = body.draft;
      if (typeof body.prerelease === 'boolean') release.prerelease = body.prerelease;
      state.patchBodies.push(body);
      if (release.draft === false) {
        state.releasesByTag.set(release.tag_name, release);
        if (!state.tags.has(release.tag_name))
          state.tags.set(release.tag_name, release.target_commitish);
      }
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
    return { status: 1, stdout: '', stderr: `unexpected ${method} ${rest}` };
  };
  return { state, runGh };
}

test('解析 GitHub upload_url：模板、编码、HTTPS 官方主机、仓库与 Release id', () => {
  const uploadUrl = 'https://uploads.github.com/repos/DevvveQ/WeQ/releases/123/assets{?name,label}';
  assert.equal(
    resolveAssetUploadUrl({
      uploadUrl,
      repository: 'DevvveQ/WeQ',
      releaseId: 123,
      assetName: 'weq compat+1?.bin',
    }),
    'https://uploads.github.com/repos/DevvveQ/WeQ/releases/123/assets?name=weq%20compat%2B1%3F.bin',
  );
  for (const [overrides, pattern] of [
    [{ uploadUrl: '' }, /upload_url/],
    [
      { uploadUrl: 'http://uploads.github.com/repos/DevvveQ/WeQ/releases/123/assets{?name}' },
      /HTTPS/,
    ],
    [{ uploadUrl: 'https://api.github.com/repos/DevvveQ/WeQ/releases/123/assets{?name}' }, /主机/],
    [
      {
        uploadUrl:
          'https://uploads.github.com.evil.test/repos/DevvveQ/WeQ/releases/123/assets{?name}',
      },
      /主机/,
    ],
    [
      { uploadUrl: 'https://uploads.github.com:444/repos/DevvveQ/WeQ/releases/123/assets{?name}' },
      /主机/,
    ],
    [
      { uploadUrl: 'https://user@uploads.github.com/repos/DevvveQ/WeQ/releases/123/assets{?name}' },
      /用户信息/,
    ],
    [
      { uploadUrl: 'https://uploads.github.com/repos/Other/WeQ/releases/123/assets{?name}' },
      /仓库/,
    ],
    [
      { uploadUrl: 'https://uploads.github.com/repos/DevvveQ/WeQ/releases/124/assets{?name}' },
      /Release id/,
    ],
    [
      { uploadUrl: 'https://uploads.github.com/repos/DevvveQ/WeQ/releases/123/other{?name}' },
      /路径/,
    ],
    [
      { uploadUrl: 'https://uploads.github.com/repos/DevvveQ/WeQ/releases/123/assets{?label}' },
      /name/,
    ],
    [
      { uploadUrl: 'https://uploads.github.com/repos/DevvveQ/WeQ/releases/123/assets{?name' },
      /模板/,
    ],
  ]) {
    assert.throws(
      () =>
        resolveAssetUploadUrl({
          repository: 'DevvveQ/WeQ',
          releaseId: 123,
          assetName: 'asset.bin',
          ...overrides,
        }),
      pattern,
    );
  }
});

test('辅助 Release 首次发布：草稿按 upload_url 完整上传五端后才公开，不占用 Latest，无 --clobber', (t) => {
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
  for (const [index, call] of fake.state.uploadCalls.entries()) {
    assert.equal(
      call.url.startsWith('https://uploads.github.com/repos/DevvveQ/WeQ/releases/100/assets?name='),
      true,
      `upload ${index}`,
    );
    assert.equal(call.host, 'uploads.github.com');
    assert.equal(call.declaredLength, call.size);
    assert.equal(call.size, readFileSync(call.path).length);
    assert.equal(call.sha256, shaHex(readFileSync(call.path)));
  }
  assert.deepEqual(
    release.assets
      .map((asset) => [asset.name, asset.size, asset.digest])
      .sort((a, b) => a[0].localeCompare(b[0])),
    Object.entries(COMPAT_TARGETS)
      .flatMap(([target, spec]) => [
        [
          spec.releaseAsset,
          fixture.digests[target].size,
          `sha256:${fixture.digests[target].sha256}`,
        ],
        [
          spec.proofAsset,
          fixture.digests[target].proofSize,
          `sha256:${fixture.digests[target].proofSha256}`,
        ],
      ])
      .sort((a, b) => a[0].localeCompare(b[0])),
  );
  // 资产顺序按目标/执行文件/证明；与上面的排序断言互补，确认全部十件都成功。
  assert.equal(
    release.assets.every((asset) => evidenceDigestMatches(asset, fixture)),
    true,
  );
  assert.equal(fake.state.deleteCalls.length, 0);
  assert.equal(
    fake.state.calls.some((call) => call.args.includes('--clobber')),
    false,
  );
  assert.equal(
    fake.state.calls.some(
      (call) =>
        call.method === 'POST' &&
        call.host === 'api.github.com' &&
        call.pathname.endsWith('/assets'),
    ),
    false,
  );
  const patchIndex = fake.state.calls.findIndex((call) => call.method === 'PATCH');
  const lastUploadIndex = fake.state.calls
    .map((call, index) => ({ call, index }))
    .filter(({ call }) => call.host === 'uploads.github.com')
    .at(-1).index;
  assert.ok(lastUploadIndex < patchIndex, '必须在全部上传并核对后才公开');
});

function evidenceDigestMatches(asset, fixture) {
  for (const value of Object.values(fixture.digests)) {
    if (
      (asset.digest === `sha256:${value.sha256}` && asset.size === value.size) ||
      (asset.digest === `sha256:${value.proofSha256}` && asset.size === value.proofSize)
    )
      return true;
  }
  return false;
}

test('缺少 upload_url 明确失败并只清理确认属于本次的草稿', (t) => {
  const fixture = makeFixture(t);
  const fake = createFakeGh({ omitUploadUrl: true });
  assert.throws(
    () =>
      publishCompatChecker({
        inputDir: fixture.inputDir,
        anchor: fixture.anchorPending,
        sourceCommit: SOURCE_COMMIT,
        publicKeys: fixture.publicKeys,
        runGh: fake.runGh,
      }),
    /upload_url/,
  );
  assert.equal(fake.state.uploadCalls.length, 0);
  assert.equal(fake.state.patchBodies.length, 0);
  assert.equal(fake.state.deleteCalls.length, 1);
  assert.equal(fake.state.releasesById.size, 0);
  assert.equal(fake.state.releasesByTag.size, 0);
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

test('摘要变化、来源提交冲突、正式 Release/Latest 占用以及仅有 tag 不匹配都中止且不改旧对象', (t) => {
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

  // 同名辅助 Release 但目标 tag 实际提交不同：即使 target_commitish 字段一致也必须拒绝。
  const otherCommitRelease = structuredClone(before);
  const tagMismatchFake = createFakeGh({
    release: otherCommitRelease,
    tags: [['compat-checker-v0.1.0', 'd'.repeat(40)]],
  });
  assert.throws(
    () =>
      publishCompatChecker({
        inputDir: fixture.inputDir,
        anchor: fixture.anchorReleased,
        sourceCommit: SOURCE_COMMIT,
        publicKeys: fixture.publicKeys,
        runGh: tagMismatchFake.runGh,
      }),
    /tag|来源提交/,
  );
  assert.equal(tagMismatchFake.state.createdBodies.length, 0);
  assert.equal(tagMismatchFake.state.deleteCalls.length, 0);
  assert.equal(tagMismatchFake.state.tags.get('compat-checker-v0.1.0'), 'd'.repeat(40));

  // 仅有同名 tag、没有 Release，且 tag 指向错误提交：不得创建 Release 或改 tag。
  const tagOnlyFake = createFakeGh({
    tags: [['compat-checker-v0.1.0', 'e'.repeat(40)]],
  });
  assert.throws(
    () =>
      publishCompatChecker({
        inputDir: fixture.inputDir,
        anchor: fixture.anchorPending,
        sourceCommit: SOURCE_COMMIT,
        publicKeys: fixture.publicKeys,
        runGh: tagOnlyFake.runGh,
      }),
    /tag|来源提交/,
  );
  assert.equal(tagOnlyFake.state.createdBodies.length, 0);
  assert.equal(tagOnlyFake.state.deleteCalls.length, 0);
  assert.equal(tagOnlyFake.state.tags.get('compat-checker-v0.1.0'), 'e'.repeat(40));

  // 仅有同名 tag，但实际指向 SOURCE_COMMIT：允许继续创建并发布，且不修改 tag。
  const sameTagFake = createFakeGh({
    tags: [['compat-checker-v0.1.0', SOURCE_COMMIT]],
  });
  const sameTagResult = publishCompatChecker({
    inputDir: fixture.inputDir,
    anchor: fixture.anchorPending,
    sourceCommit: SOURCE_COMMIT,
    publicKeys: fixture.publicKeys,
    runGh: sameTagFake.runGh,
  });
  assert.equal(sameTagResult.status, 'published');
  assert.equal(sameTagFake.state.tags.get('compat-checker-v0.1.0'), SOURCE_COMMIT);

  // 同名正式 Release 不允许被当作辅助 Release。
  const officialFake = createFakeGh({
    release: {
      id: 7,
      tag_name: 'compat-checker-v0.1.0',
      target_commitish: SOURCE_COMMIT,
      draft: false,
      prerelease: false,
      assets: [],
    },
  });
  assert.throws(
    () =>
      publishCompatChecker({
        inputDir: fixture.inputDir,
        anchor: fixture.anchorPending,
        sourceCommit: SOURCE_COMMIT,
        publicKeys: fixture.publicKeys,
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
      call.method === 'POST' && call.host === 'uploads.github.com' && state.uploadCalls.length === 3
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

test('公开结果不确定：PATCH 响应丢失/不可解析/状态异常时复查，不误删已公开 Release', (t) => {
  const runWithWrapper = (mode, fixture, fake) => {
    let exposed = false;
    const wrapped = (args, opts = {}) => {
      const op = args[args.indexOf('--method') + 1];
      const endpoint = args.at(-1);
      const abs = resolveGhEndpoint(endpoint);
      if (op === 'GET' && exposed && mode === 'get-failed')
        return { status: 1, stdout: '', stderr: 'transient response error' };
      const result = fake.runGh(args, opts);
      if (op === 'POST' && abs.pathname.endsWith('/releases')) {
        const draft = JSON.parse(result.stdout);
        draft.upload_url = `https://uploads.github.com/repos/DevvveQ/WeQ/releases/${draft.id}/assets{?name,label}`;
        result.stdout = JSON.stringify(draft);
      }
      if (op === 'PATCH') {
        exposed = fake.state.releasesByTag.size === 1;
        if (mode === 'lost-response')
          return { status: 1, stdout: '', stderr: 'connection closed after successful publish' };
        if (mode === 'invalid-json') return { status: 0, stdout: '{bad json', stderr: '' };
        if (mode === 'draft-true-response') {
          const parsed = JSON.parse(result.stdout);
          parsed.draft = true;
          return { status: 0, stdout: JSON.stringify(parsed), stderr: '' };
        }
        if (mode === 'wrong-prerelease') {
          result.stdout = JSON.stringify({ ...JSON.parse(result.stdout), prerelease: false });
          return result;
        }
      }
      return result;
    };
    return publishCompatChecker({
      inputDir: fixture.inputDir,
      anchor: fixture.anchorPending,
      sourceCommit: SOURCE_COMMIT,
      publicKeys: fixture.publicKeys,
      runGh: wrapped,
    });
  };

  for (const mode of ['lost-response', 'invalid-json', 'draft-true-response']) {
    const fixture = makeFixture(t);
    const fake = createFakeGh();
    const result = runWithWrapper(mode, fixture, fake);
    assert.equal(result.status, 'published-after-confirmation', mode);
    assert.equal(fake.state.deleteCalls.length, 0, mode);
    assert.equal(fake.state.releasesByTag.get('compat-checker-v0.1.0')?.draft, false, mode);
    assert.equal(fake.state.releasesByTag.size, 1, mode);
    assert.equal(fake.state.latestTag, 'v2.8.13', mode);
  }

  // PATCH 后复查失败：公开结果不确定，必须保留 Release 不删除并给出复核信息。
  {
    const fixture = makeFixture(t);
    const fake = createFakeGh();
    assert.throws(
      () => runWithWrapper('get-failed', fixture, fake),
      /公开结果不确定|保留对象不删除|复核/,
    );
    assert.equal(fake.state.deleteCalls.length, 0);
    assert.equal(fake.state.releasesByTag.size, 1);
    assert.equal(fake.state.releasesByTag.get('compat-checker-v0.1.0')?.draft, false);
  }

  // PATCH 返回不完整字段但服务端实际公开正确：复查后确认，不删除。
  {
    const fixture = makeFixture(t);
    const fake = createFakeGh();
    const result = runWithWrapper('wrong-prerelease', fixture, fake);
    assert.equal(result.status, 'published-after-confirmation');
    assert.equal(fake.state.deleteCalls.length, 0);
    assert.equal(fake.state.releasesByTag.size, 1);
  }

  // 公开后的实际状态不符合计划（prerelease=false）：不得删除公开对象。
  {
    const fixture = makeFixture(t);
    const fake = createFakeGh();
    const wrapped = (args, opts = {}) => {
      const op = args[args.indexOf('--method') + 1];
      const result = fake.runGh(args, opts);
      if (op === 'PATCH') {
        const release = fake.state.releasesById.get(100);
        if (release) release.prerelease = false;
        result.stdout = JSON.stringify({
          ...JSON.parse(result.stdout),
          prerelease: false,
        });
      }
      return result;
    };
    assert.throws(
      () =>
        publishCompatChecker({
          inputDir: fixture.inputDir,
          anchor: fixture.anchorPending,
          sourceCommit: SOURCE_COMMIT,
          publicKeys: fixture.publicKeys,
          runGh: wrapped,
        }),
      /公开结果异常|复核/,
    );
    assert.equal(fake.state.deleteCalls.length, 0);
    assert.equal(fake.state.releasesById.get(100)?.draft, false);
  }
});

test('公开响应成功但复查失败/实际仍为草稿：不误删公开对象，草稿仅确认后清理', (t) => {
  // PATCH 成功但后续 GET 失败：公开响应与复查不确定，保留对象不删除并提示复核。
  {
    const fixture = makeFixture(t);
    const fake = createFakeGh();
    let patched = false;
    const wrapped = (args, opts = {}) => {
      const op = args[args.indexOf('--method') + 1];
      if (op === 'GET' && patched && args.at(-1).endsWith('/releases/100'))
        return { status: 1, stdout: '', stderr: 'transient verify failure' };
      const result = fake.runGh(args, opts);
      if (op === 'PATCH') patched = true;
      return result;
    };
    assert.throws(
      () =>
        publishCompatChecker({
          inputDir: fixture.inputDir,
          anchor: fixture.anchorPending,
          sourceCommit: SOURCE_COMMIT,
          publicKeys: fixture.publicKeys,
          runGh: wrapped,
        }),
      /复查失败|保留对象不删除|复核/,
    );
    assert.equal(fake.state.deleteCalls.length, 0);
    assert.equal(fake.state.releasesById.get(100)?.draft, false);
  }

  // PATCH 返回成功公开字段，但服务端实际仍是本次草稿：确认仍为草稿后清理并报异常。
  {
    const fixture = makeFixture(t);
    const fake = createFakeGh();
    const wrapped = (args, opts = {}) => {
      const op = args[args.indexOf('--method') + 1];
      const result = fake.runGh(args, opts);
      if (op === 'PATCH') {
        const release = fake.state.releasesById.get(100);
        if (release) release.draft = true;
        fake.state.releasesByTag.delete(release?.tag_name ?? 'compat-checker-v0.1.0');
      }
      return result;
    };
    assert.throws(
      () =>
        publishCompatChecker({
          inputDir: fixture.inputDir,
          anchor: fixture.anchorPending,
          sourceCommit: SOURCE_COMMIT,
          publicKeys: fixture.publicKeys,
          runGh: wrapped,
        }),
      /公开未完成|草稿/,
    );
    assert.equal(fake.state.deleteCalls.length, 1);
    assert.equal(fake.state.releasesById.size, 0);
    assert.equal(fake.state.releasesByTag.size, 0);
  }
});

test('创建结果不确定与清理前查询失败：保留对象不误删并提示复核', (t) => {
  const fixture = makeFixture(t);
  // 服务端创建了草稿但响应丢失：本地没有可靠 id，不执行 DELETE。
  const createLost = createFakeGh({
    fail: (call, state) => {
      if (call.method === 'POST' && call.endpoint.endsWith('/releases')) {
        // 让 fake 正常处理创建，再模拟响应丢失。
        createFakeGhRealCreate(call, state);
        return { status: 1, stdout: '', stderr: 'connection reset after create' };
      }
      return null;
    },
  });
  assert.throws(
    () =>
      publishCompatChecker({
        inputDir: fixture.inputDir,
        anchor: fixture.anchorPending,
        sourceCommit: SOURCE_COMMIT,
        publicKeys: fixture.publicKeys,
        runGh: createLost.runGh,
      }),
    /创建 Release 草稿结果不确定|复核/,
  );
  assert.equal(createLost.state.deleteCalls.length, 0);
  assert.equal(createLost.state.releasesById.size, 1);
  assert.equal(createLost.state.releasesById.get(100)?.draft, true);

  // 上传已开始后查询草稿状态失败：不能确认归属/状态，不删除。
  const verifyQueryFail = createFakeGh({
    fail: (call, state) =>
      call.method === 'GET' &&
      call.pathname.endsWith('/releases/100') &&
      state.uploadCalls.length === 2
        ? { status: 1, stdout: '', stderr: 'transient verify error' }
        : null,
  });
  // 先让上传在第 3 件失败，触发的清理查询会被 fail 拦截；必须保留草稿。
  const failUploadFake = createFakeGh({
    fail: (call, state) => {
      if (
        call.method === 'GET' &&
        call.pathname.endsWith('/releases/100') &&
        state.uploadCalls.length === 2
      )
        return { status: 1, stdout: '', stderr: 'transient verify error' };
      if (
        call.method === 'POST' &&
        call.host === 'uploads.github.com' &&
        state.uploadCalls.length === 2
      )
        return { status: 1, stdout: '', stderr: 'upload failed' };
      return null;
    },
  });
  assert.throws(
    () =>
      publishCompatChecker({
        inputDir: fixture.inputDir,
        anchor: fixture.anchorPending,
        sourceCommit: SOURCE_COMMIT,
        publicKeys: fixture.publicKeys,
        runGh: failUploadFake.runGh,
      }),
    /上传|无法确认|复核/,
  );
  assert.equal(failUploadFake.state.deleteCalls.length, 0);
  assert.equal(failUploadFake.state.releasesById.get(100)?.draft, true);
  assert.equal(verifyQueryFail.state.calls.length, 0);
});

// 供上面的创建响应丢失场景复用 fake 的创建逻辑。
function createFakeGhRealCreate(call, state) {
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
    upload_url: `https://uploads.github.com/repos/${state.repository}/releases/${id}/assets{?name,label}`,
  };
  state.releasesById.set(id, release);
  if (body.draft !== true) {
    state.releasesByTag.set(release.tag_name, release);
    state.tags.set(release.tag_name, release.target_commitish);
  }
  state.createdBodies.push(body);
  return { status: 0, stdout: JSON.stringify(release), stderr: '' };
}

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

  // planCompatPublication 本身应返回完整五端计划。
  const full = makeFixture(t);
  const plan = planCompatPublication({
    inputDir: full.inputDir,
    anchor: full.anchorPending,
    sourceCommit: SOURCE_COMMIT,
    publicKeys: full.publicKeys,
  });
  assert.equal(plan.assets.length, 5);
});

const RECORDED_TAG_PUBLIC = [
  [
    'https://api.github.com/repos/DevvveQ/WeQ/commits/compat-checker-v0.1.0',
    422,
    '{"message":"No commit found for SHA: compat-checker-v0.1.0","documentation_url":"https://docs.github.com/rest/commits/commits#get-a-commit","status":"422"}',
  ],
  [
    'https://api.github.com/repos/DevvveQ/WeQ/git/ref/tags/compat-checker-v0.1.0',
    404,
    '{"message":"Not Found","documentation_url":"https://docs.github.com/rest/git/refs#get-a-reference","status":"404"}',
  ],
  [
    'https://api.github.com/repos/DevvveQ/WeQ/releases/tags/compat-checker-v0.1.0',
    404,
    '{"message":"Not Found","documentation_url":"https://docs.github.com/rest/releases/releases#get-a-release-by-tag-name","status":"404"}',
  ],
];

test('G3 真实只读响应回放：新 tag 首发不被 422/404 阻塞，不查询 commits 猜 tag', (t) => {
  const fixture = makeFixture(t);
  const fake = createFakeGh();
  const endpoints = [];
  let writes = 0;
  const runGh = (args, opts = {}) => {
    const method = args[args.indexOf('--method') + 1];
    const endpoint = args.at(-1);
    const abs = resolveGhEndpoint(endpoint);
    endpoints.push(abs.href);
    if (method !== 'GET') writes += 1;
    if (method === 'GET' && !fake.state.tags.size) {
      const recorded = RECORDED_TAG_PUBLIC.find((item) => item[0] === abs.href);
      if (recorded) {
        const [, status, stdout] = recorded;
        return {
          status: 1,
          stdout,
          stderr: `gh: ${JSON.parse(stdout).message} (HTTP ${status})`,
        };
      }
    }
    return fake.runGh(args, opts);
  };
  const result = publishCompatChecker({
    inputDir: fixture.inputDir,
    anchor: fixture.anchorPending,
    sourceCommit: SOURCE_COMMIT,
    publicKeys: fixture.publicKeys,
    runGh,
  });
  assert.equal(result.status, 'published');
  assert.equal(fake.state.uploadCalls.length, 10);
  assert.equal(writes, 12);
  assert.equal(
    endpoints.some((url) => url.includes('/commits/')),
    false,
  );
  assert.equal(fake.state.tags.get('compat-checker-v0.1.0'), SOURCE_COMMIT);
  assert.equal(fake.state.releasesByTag.get('compat-checker-v0.1.0')?.draft, false);
});

test('G3 精确 tag 校验：轻量/带注释 tag、仅有 tag 无 Release 与同名分支', (t) => {
  const tag = 'compat-checker-v0.1.0';

  // 已有轻量 tag 且指向 SOURCE_COMMIT：无 Release 时允许首发，且不改 tag。
  {
    const fixture = makeFixture(t);
    const fake = createFakeGh({ tags: [[tag, SOURCE_COMMIT]] });
    const result = publishCompatChecker({
      inputDir: fixture.inputDir,
      anchor: fixture.anchorPending,
      sourceCommit: SOURCE_COMMIT,
      publicKeys: fixture.publicKeys,
      runGh: fake.runGh,
    });
    assert.equal(result.status, 'published');
    assert.equal(fake.state.uploadCalls.length, 10);
    assert.equal(fake.state.tags.get(tag), SOURCE_COMMIT);
    assert.equal(
      fake.state.calls.some((call) => call.pathname.includes('/git/tags/')),
      false,
    );
  }

  // 已有带注释 tag：解析到最终 commit 后允许首发；幂等重跑也能解析。
  {
    const fixture = makeFixture(t);
    const tagSha = 'a'.repeat(40);
    const fake = createFakeGh({
      tags: [[tag, { annotated: true, sha: tagSha, commit: SOURCE_COMMIT }]],
    });
    const result = publishCompatChecker({
      inputDir: fixture.inputDir,
      anchor: fixture.anchorPending,
      sourceCommit: SOURCE_COMMIT,
      publicKeys: fixture.publicKeys,
      runGh: fake.runGh,
    });
    assert.equal(result.status, 'published');
    assert.equal(fake.state.uploadCalls.length, 10);
    assert.equal(
      fake.state.calls.some((call) => call.pathname.endsWith(`/git/tags/${tagSha}`)),
      true,
    );
    assert.equal(fake.state.tagObjectByTag.get(tag), tagSha);
    assert.equal(fake.state.tags.get(tag), SOURCE_COMMIT);
    fake.state.calls.length = 0;
    const rerun = publishCompatChecker({
      inputDir: fixture.inputDir,
      anchor: fixture.anchorReleased,
      sourceCommit: SOURCE_COMMIT,
      publicKeys: fixture.publicKeys,
      runGh: fake.runGh,
    });
    assert.equal(rerun.status, 'up-to-date');
    assert.equal(
      fake.state.calls.some((call) => ['POST', 'PATCH', 'DELETE'].includes(call.method)),
      false,
    );
  }

  // 带注释 tag 指向其他提交：中止且不修改旧 tag。
  {
    const fixture = makeFixture(t);
    const tagSha = 'b'.repeat(40);
    const fake = createFakeGh({
      tags: [[tag, { annotated: true, sha: tagSha, commit: 'd'.repeat(40) }]],
    });
    assert.throws(
      () =>
        publishCompatChecker({
          inputDir: fixture.inputDir,
          anchor: fixture.anchorPending,
          sourceCommit: SOURCE_COMMIT,
          publicKeys: fixture.publicKeys,
          runGh: fake.runGh,
        }),
      /来源提交|tag/,
    );
    assert.equal(
      fake.state.calls.some((call) => ['POST', 'PATCH', 'DELETE'].includes(call.method)),
      false,
    );
    assert.equal(fake.state.tags.get(tag), 'd'.repeat(40));
    assert.equal(fake.state.tagObjectByTag.get(tag), tagSha);
  }

  // 只有同名分支、没有 tag，但已有同名 Release：无法证实 tag，不得幂等成功。
  {
    const fixture = makeFixture(t);
    const existingRelease = {
      id: 12,
      tag_name: tag,
      target_commitish: SOURCE_COMMIT,
      draft: false,
      prerelease: true,
      assets: [],
    };
    const fake = createFakeGh({
      branches: [[tag, SOURCE_COMMIT]],
      release: existingRelease,
    });
    fake.state.tags.delete(tag);
    assert.throws(
      () =>
        publishCompatChecker({
          inputDir: fixture.inputDir,
          anchor: fixture.anchorReleased,
          sourceCommit: SOURCE_COMMIT,
          publicKeys: fixture.publicKeys,
          runGh: fake.runGh,
        }),
      /无法证实 tag|复核/,
    );
    assert.equal(
      fake.state.calls.some((call) => ['POST', 'PATCH', 'DELETE'].includes(call.method)),
      false,
    );
    assert.equal(fake.state.releasesById.get(12), existingRelease);
    assert.equal(fake.state.branches.get(tag), SOURCE_COMMIT);
    assert.equal(fake.state.tags.size, 0);
  }

  // 只有同名分支、没有 tag 也没有 Release：分支不能被当作 tag，首发按缺 tag 继续。
  {
    const fixture = makeFixture(t);
    const fake = createFakeGh({ branches: [[tag, 'd'.repeat(40)]] });
    const result = publishCompatChecker({
      inputDir: fixture.inputDir,
      anchor: fixture.anchorPending,
      sourceCommit: SOURCE_COMMIT,
      publicKeys: fixture.publicKeys,
      runGh: fake.runGh,
    });
    assert.equal(result.status, 'published');
    assert.equal(fake.state.branches.get(tag), 'd'.repeat(40));
    assert.equal(fake.state.tags.get(tag), SOURCE_COMMIT);
  }
});

test('G3 非 404 异常/网络失败不能当作 tag 缺失', (t) => {
  const tag = 'compat-checker-v0.1.0';
  for (const response of [
    { status: 1, stdout: '', stderr: 'gh: upstream not found (HTTP 503)' },
    {
      status: 1,
      stdout: '{"message":"No commit found for SHA: compat-checker-v0.1.0","status":"422"}',
      stderr: 'gh: No commit found for SHA: compat-checker-v0.1.0 (HTTP 422)',
    },
    { status: 1, stdout: '', stderr: 'network timeout without status' },
  ]) {
    const fixture = makeFixture(t);
    const fake = createFakeGh();
    const runGh = (args, opts = {}) => {
      const endpoint = args.at(-1);
      const abs = resolveGhEndpoint(endpoint);
      if (
        args[args.indexOf('--method') + 1] === 'GET' &&
        abs.pathname.endsWith(`/git/ref/tags/${tag}`)
      )
        return response;
      return fake.runGh(args, opts);
    };
    assert.throws(
      () =>
        publishCompatChecker({
          inputDir: fixture.inputDir,
          anchor: fixture.anchorPending,
          sourceCommit: SOURCE_COMMIT,
          publicKeys: fixture.publicKeys,
          runGh,
        }),
      /失败|503|422|network timeout/,
    );
    assert.equal(
      fake.state.calls.some((call) => ['POST', 'PATCH', 'DELETE'].includes(call.method)),
      false,
    );
    assert.equal(fake.state.releasesById.size, 0);
    assert.equal(fake.state.releasesByTag.size, 0);
  }

  // 带注释 tag 已存在但解引用查询失败：同样不能当作缺失。
  {
    const fixture = makeFixture(t);
    const fake = createFakeGh({
      tags: [[tag, { annotated: true, sha: 'c'.repeat(40), commit: SOURCE_COMMIT }]],
    });
    const runGh = (args, opts = {}) => {
      const endpoint = args.at(-1);
      const abs = resolveGhEndpoint(endpoint);
      if (abs.pathname.includes('/git/tags/'))
        return { status: 1, stdout: '', stderr: 'gh: service unavailable (HTTP 503)' };
      return fake.runGh(args, opts);
    };
    assert.throws(
      () =>
        publishCompatChecker({
          inputDir: fixture.inputDir,
          anchor: fixture.anchorPending,
          sourceCommit: SOURCE_COMMIT,
          publicKeys: fixture.publicKeys,
          runGh,
        }),
      /503|失败/,
    );
    assert.equal(
      fake.state.calls.some((call) => ['POST', 'PATCH', 'DELETE'].includes(call.method)),
      false,
    );
  }
});

test('G3 上传期间 tag 改变与公开后 tag 无法确认：中止公开并保留已公开对象', (t) => {
  const tag = 'compat-checker-v0.1.0';

  // 十件上传完成后、PATCH 前 tag 被指向其他提交：中止且清理本次草稿，不改旧 tag。
  {
    const fixture = makeFixture(t);
    const fake = createFakeGh();
    const runGh = (args, opts = {}) => {
      const result = fake.runGh(args, opts);
      if (fake.state.uploadCalls.length === 10) fake.state.tags.set(tag, 'd'.repeat(40));
      return result;
    };
    assert.throws(
      () =>
        publishCompatChecker({
          inputDir: fixture.inputDir,
          anchor: fixture.anchorPending,
          sourceCommit: SOURCE_COMMIT,
          publicKeys: fixture.publicKeys,
          runGh,
        }),
      /上传完成后 tag|中止公开|不修改旧 tag/,
    );
    assert.equal(fake.state.uploadCalls.length, 10);
    assert.equal(fake.state.patchBodies.length, 0);
    assert.equal(fake.state.releasesByTag.size, 0);
    assert.equal(fake.state.deleteCalls.length, 1);
    assert.equal(fake.state.tags.get(tag), 'd'.repeat(40));
  }

  // PATCH 成功后最终 tag 指向其他提交：保留已公开 Release 不删除，提示复核。
  {
    const fixture = makeFixture(t);
    const fake = createFakeGh();
    const runGh = (args, opts = {}) => {
      const op = args[args.indexOf('--method') + 1];
      const result = fake.runGh(args, opts);
      if (op === 'PATCH') fake.state.tags.set(tag, 'e'.repeat(40));
      return result;
    };
    assert.throws(
      () =>
        publishCompatChecker({
          inputDir: fixture.inputDir,
          anchor: fixture.anchorPending,
          sourceCommit: SOURCE_COMMIT,
          publicKeys: fixture.publicKeys,
          runGh,
        }),
      /最终 tag|保留对象不删除|复核/,
    );
    assert.equal(fake.state.deleteCalls.length, 0);
    assert.equal(fake.state.releasesByTag.size, 1);
    assert.equal(fake.state.releasesByTag.get(tag)?.draft, false);
  }

  // PATCH 成功后最终 tag 查询失败：保留已公开 Release 不删除，提示复核。
  {
    const fixture = makeFixture(t);
    const fake = createFakeGh();
    let patched = false;
    const runGh = (args, opts = {}) => {
      const op = args[args.indexOf('--method') + 1];
      const abs = resolveGhEndpoint(args.at(-1));
      if (op === 'GET' && patched && abs.pathname.endsWith(`/git/ref/tags/${tag}`))
        return { status: 1, stdout: '', stderr: 'gh: upstream timeout (HTTP 503)' };
      const result = fake.runGh(args, opts);
      if (op === 'PATCH') patched = true;
      return result;
    };
    assert.throws(
      () =>
        publishCompatChecker({
          inputDir: fixture.inputDir,
          anchor: fixture.anchorPending,
          sourceCommit: SOURCE_COMMIT,
          publicKeys: fixture.publicKeys,
          runGh,
        }),
      /最终 tag|保留对象不删除|复核/,
    );
    assert.equal(fake.state.deleteCalls.length, 0);
    assert.equal(fake.state.releasesByTag.size, 1);
    assert.equal(fake.state.releasesByTag.get(tag)?.draft, false);
  }

  // PATCH 成功响应丢失后恢复公开成功，但最终 tag 查询失败：仍保留公开对象。
  {
    const fixture = makeFixture(t);
    const fake = createFakeGh();
    let exposed = false;
    const runGh = (args, opts = {}) => {
      const op = args[args.indexOf('--method') + 1];
      const abs = resolveGhEndpoint(args.at(-1));
      if (exposed && op === 'GET' && abs.pathname.endsWith(`/git/ref/tags/${tag}`))
        return { status: 1, stdout: '', stderr: 'gh: upstream timeout (HTTP 503)' };
      const result = fake.runGh(args, opts);
      if (op === 'PATCH') {
        exposed = fake.state.releasesByTag.size === 1;
        return { status: 1, stdout: '', stderr: 'connection closed after successful publish' };
      }
      return result;
    };
    assert.throws(
      () =>
        publishCompatChecker({
          inputDir: fixture.inputDir,
          anchor: fixture.anchorPending,
          sourceCommit: SOURCE_COMMIT,
          publicKeys: fixture.publicKeys,
          runGh,
        }),
      /最终 tag|保留对象不删除|复核/,
    );
    assert.equal(fake.state.deleteCalls.length, 0);
    assert.equal(fake.state.releasesByTag.size, 1);
    assert.equal(fake.state.releasesByTag.get(tag)?.draft, false);
  }
});
