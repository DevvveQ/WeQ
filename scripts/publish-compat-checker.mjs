#!/usr/bin/env node
/**
 * 发布 job 专用：核对五端签名成品后，以草稿方式完整上传并验证，再公开为 prerelease，
 * 明确不占用 WeQ 主程序 Latest，也不覆盖同 tag 的正式 Release 资产。
 *
 * 约束：
 *   - 所有五个目标的本地成品、proof、元数据与同一 SOURCE_COMMIT 先在本地校验完；
 *   - 先核对同名 tag 实际指向与 SOURCE_COMMIT；仅有 tag 无 Release 也不能指向错误提交；
 *   - 新建时先建 draft + prerelease + make_latest=false，按 upload_url 模板上传全部资产；
 *   - 只有确认属于当前尝试且仍为草稿的对象才能清理；公开结果不确定时保留对象并提示复核；
 *   - 不使用覆盖同 tag 已存在资产的参数。
 *
 * 用法：node scripts/publish-compat-checker.mjs --input <download-dir>
 */
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  COMPAT_CHECKER_ANCHOR,
  COMPAT_PROOF_FILE,
  COMPAT_TARGETS,
  compatCheckerReleaseTag,
  compatHostName,
  isSha256Hex,
} from './compat-contract.mjs';
import { validateCheckerAnchor } from './compat-checker.mjs';
import { verifyHostBytes } from './compat-host.mjs';
import keys from '../packages/network/src/release_keys.json' with { type: 'json' };

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OFFICIAL_UPLOAD_HOST = 'uploads.github.com';

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag !== '--input' || !value || options[flag]) throw new Error('参数只能是 --input <dir>');
    options[flag] = value;
  }
  if (!options['--input']) throw new Error('缺少 --input');
  return options;
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function regularFile(file) {
  let stat;
  try {
    stat = lstatSync(file);
  } catch (error) {
    if (error?.code === 'ENOENT') throw new Error(`${basename(file)} 缺失`);
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`${basename(file)} 不是普通文件`);
  return stat;
}

function normalizeDigest(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim().toLowerCase();
  return text.startsWith('sha256:') ? text.slice('sha256:'.length) : text;
}

function describeGhFailure(method, endpoint, result) {
  const detail = [result?.error?.message, result?.stderr, result?.stdout]
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  return `gh api ${method} ${endpoint} 失败${detail ? `：${detail.slice(0, 400)}` : ''}`;
}

function explicitHttpStatus(result) {
  const text = [result?.stderr, result?.stdout, result?.error?.message].filter(Boolean).join('\n');
  const matches = [...text.matchAll(/\bHTTP\s*(\d{3})\b/gi)];
  if (matches.length) return Number(matches[matches.length - 1][1]);
  if (result?.stdout) {
    try {
      const parsed = JSON.parse(result.stdout);
      if (parsed && typeof parsed === 'object' && parsed.status !== undefined) {
        const status = Number(parsed.status);
        if (Number.isInteger(status) && status >= 100 && status <= 599) return status;
      }
    } catch {
      // 不是 JSON 错误体时只接受明确的 HTTP 状态文本。
    }
  }
  return null;
}

function isHttpStatus(result, status) {
  return result?.status !== 0 && explicitHttpStatus(result) === status;
}

/**
 * 解析 GitHub 创建草稿响应里的 upload_url 模板（例如
 * `https://uploads.github.com/repos/o/r/releases/123/assets{?name,label}`）。
 * 只接受 HTTPS 官方上传主机、当前仓库与当前 Release id，并对资产名做 URL 编码。
 */
export function resolveAssetUploadUrl({ uploadUrl, repository, releaseId, assetName }) {
  if (typeof uploadUrl !== 'string' || !uploadUrl.trim())
    throw new Error('创建草稿响应缺少 upload_url');
  if (typeof assetName !== 'string' || !assetName)
    throw new Error('资产名为空，无法构造 upload_url');
  let base = uploadUrl.trim();
  const template = /\{\?([^}]+)\}$/.exec(base);
  if (template) {
    const variables = template[1].split(',').map((part) => part.trim());
    if (!variables.includes('name')) throw new Error('upload_url 模板缺少 name 参数');
    base = base.slice(0, template.index);
  } else if (base.includes('{') || base.includes('}')) {
    throw new Error('upload_url 模板无法解析');
  }
  let url;
  try {
    url = new URL(base);
  } catch {
    throw new Error('upload_url 不是有效 URL');
  }
  if (url.protocol !== 'https:') throw new Error('upload_url 必须使用 HTTPS');
  if (url.hostname !== OFFICIAL_UPLOAD_HOST || url.port)
    throw new Error(`upload_url 主机必须是 ${OFFICIAL_UPLOAD_HOST}`);
  if (url.username || url.password) throw new Error('upload_url 不得包含用户信息');
  const match = /^\/repos\/([^/]+)\/([^/]+)\/releases\/(\d+)\/assets$/.exec(url.pathname);
  if (!match) throw new Error('upload_url 路径不是 Release 资产上传地址');
  let owner;
  let name;
  try {
    owner = decodeURIComponent(match[1]);
    name = decodeURIComponent(match[2]);
  } catch {
    throw new Error('upload_url 仓库路径编码异常');
  }
  if (`${owner}/${name}`.toLowerCase() !== String(repository).toLowerCase())
    throw new Error('upload_url 仓库与当前发布仓库不一致');
  if (!Number.isInteger(releaseId) || Number(match[3]) !== releaseId)
    throw new Error('upload_url 的 Release id 与当前草稿不一致');
  if (url.hash) throw new Error('upload_url 不得包含 fragment');
  url.search = `name=${encodeURIComponent(assetName)}`;
  return url.toString();
}

/**
 * 校验本地五端成品并生成发布计划；任何缺件/摘要/版本/来源不一致都在调用 gh 前失败。
 */
export function planCompatPublication({ inputDir, anchor, sourceCommit, publicKeys = keys }) {
  if (typeof sourceCommit !== 'string' || !/^[a-f0-9]{40}$/i.test(sourceCommit))
    throw new Error('发布步骤需要明确的 40 位 SOURCE_COMMIT（已审阅的 main 提交）');
  const commit = sourceCommit.toLowerCase();
  const anchorInfo = validateCheckerAnchor(anchor, 'linux-x64', { requireReleased: false });
  const version = anchorInfo.checkerVersion;
  const repository = anchorInfo.release.repository;
  const tag = compatCheckerReleaseTag(version);
  const dirEntries = readdirSync(inputDir, { withFileTypes: true }).filter((entry) =>
    entry.isDirectory(),
  );
  const staging = [];
  const assets = [];
  for (const [target, spec] of Object.entries(COMPAT_TARGETS)) {
    const dir = dirEntries.find((entry) => entry.name.endsWith(`-${target}`));
    if (!dir) throw new Error(`缺少 ${target} 的已签名构建产物`);
    const artifactDir = join(inputDir, dir.name);
    const meta = JSON.parse(readFileSync(join(artifactDir, 'artifact-meta.json'), 'utf8'));
    if (
      meta?.schemaVersion !== 1 ||
      meta.target !== target ||
      meta.checkerVersion !== version ||
      String(meta.sourceCommit ?? '').toLowerCase() !== commit ||
      meta.executable !== compatHostName(target) ||
      meta.releaseAsset !== spec.releaseAsset ||
      meta.proofAsset !== spec.proofAsset ||
      !isSha256Hex(meta.sha256) ||
      !isSha256Hex(meta.proofSha256)
    )
      throw new Error(`${target} artifact-meta 与版本锚/来源提交不一致`);
    const executable = join(artifactDir, meta.executable);
    const proof = join(artifactDir, COMPAT_PROOF_FILE);
    const executableStat = regularFile(executable);
    const proofStat = regularFile(proof);
    if (proofStat.size !== 64) throw new Error(`${target} 证明长度异常`);
    const image = readFileSync(executable);
    const proofBytes = readFileSync(proof);
    if (
      sha256(image) !== meta.sha256.toLowerCase() ||
      sha256(proofBytes) !== meta.proofSha256.toLowerCase()
    )
      throw new Error(`${target} 成品或证明摘要不符`);
    if (!verifyHostBytes({ image, proof: proofBytes, publicKeys }))
      throw new Error(`${target} 来源证明验证失败`);
    if (anchorInfo.status === 'released') {
      const pinned = anchor.release.targets[target];
      if (
        !pinned ||
        pinned.sha256.toLowerCase() !== meta.sha256.toLowerCase() ||
        pinned.proofSha256.toLowerCase() !== meta.proofSha256.toLowerCase()
      )
        throw new Error(`${target} 本地成品摘要与已发布版本锚不一致`);
    }
    staging.push({
      target,
      sourcePath: executable,
      proofPath: proof,
      asset: spec.releaseAsset,
      proofAsset: spec.proofAsset,
      sha256: meta.sha256.toLowerCase(),
      proofSha256: meta.proofSha256.toLowerCase(),
      size: executableStat.size,
      proofSize: proofStat.size,
    });
    assets.push({
      target,
      name: spec.releaseAsset,
      proofName: spec.proofAsset,
      sha256: meta.sha256.toLowerCase(),
      proofSha256: meta.proofSha256.toLowerCase(),
      size: executableStat.size,
      proofSize: proofStat.size,
    });
  }
  return { repository, tag, version, sourceCommit: commit, staging, assets };
}

function createGhRunner({ token, ghBin = process.env.COMPAT_GH_BIN || 'gh', env = process.env }) {
  if (!token) throw new Error('发布 job 缺少 GH_TOKEN');
  return (args, { input } = {}) => {
    const result = spawnSync(ghBin, args, {
      encoding: 'utf8',
      env: { ...env, GH_TOKEN: token },
      input,
      maxBuffer: 4 * 1024 * 1024,
    });
    return {
      status: result.status,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
      error: result.error,
    };
  };
}

function expectedAssets(plan) {
  return plan.assets.flatMap((item) => [
    { name: item.name, sha256: item.sha256, size: item.size },
    { name: item.proofName, sha256: item.proofSha256, size: item.proofSize },
  ]);
}

function assertRemoteAssetsMatch(remoteRelease, plan) {
  const expected = expectedAssets(plan);
  const remoteAssets = Array.isArray(remoteRelease?.assets) ? remoteRelease.assets : [];
  if (remoteAssets.length !== expected.length)
    throw new Error(`公开资产数量不符：期望 ${expected.length}，实际 ${remoteAssets.length}`);
  const byName = new Map(remoteAssets.map((item) => [item.name, item]));
  for (const item of expected) {
    const remote = byName.get(item.name);
    if (!remote) throw new Error(`缺少公开资产 ${item.name}`);
    if (Number.isInteger(item.size) && remote.size !== item.size)
      throw new Error(`公开资产 ${item.name} 体积不一致`);
    if (normalizeDigest(remote.digest ?? remote.sha256) !== item.sha256)
      throw new Error(`公开资产 ${item.name} 摘要不一致`);
  }
}

/**
 * 执行辅助 Release 发布。runGh 可注入用于离线 gh 模拟测试。
 */
export function publishCompatChecker({
  inputDir,
  anchor,
  sourceCommit,
  publicKeys = keys,
  runGh,
  token,
  repository,
}) {
  const plan = planCompatPublication({ inputDir, anchor, sourceCommit, publicKeys });
  const gh =
    runGh ??
    createGhRunner({
      token,
    });
  const repo = repository ?? plan.repository;
  if (repo !== plan.repository)
    throw new Error(`发布仓库 ${repo} 与版本锚 ${plan.repository} 不一致`);

  const renderGhResult = (result) => {
    if (result?.error) throw new Error(describeGhFailure('spawn', '', result));
    return result;
  };
  const callRaw = (method, endpoint, { body, inputFile, inputText, headers = [] } = {}) => {
    const args = ['api', '--method', method];
    for (const header of headers) args.push('-H', header);
    let input;
    if (body !== undefined) {
      args.push('-H', 'Accept: application/vnd.github+json', '--input', '-');
      input = JSON.stringify(body);
    } else if (inputFile) {
      args.push('--input', inputFile);
    } else if (inputText !== undefined) {
      args.push('--input', '-');
      input = inputText;
    }
    args.push(endpoint);
    const result = renderGhResult(gh(args, input === undefined ? {} : { input }));
    return result;
  };
  const parseJson = (text, label) => {
    try {
      const parsed = JSON.parse(text || 'null');
      if (!parsed || typeof parsed !== 'object')
        throw new Error(`gh api ${label} 返回为空或格式异常`);
      return parsed;
    } catch (error) {
      if (error?.message?.startsWith('gh api ')) throw error;
      throw new Error(`gh api ${label} 返回不是有效 JSON`);
    }
  };
  const callJson = (method, endpoint, options = {}) => {
    const result = callRaw(method, endpoint, options);
    if (result.status !== 0) throw new Error(describeGhFailure(method, endpoint, result));
    return parseJson(result.stdout, `${method} ${endpoint}`);
  };
  const getOptional = (endpoint) => {
    const result = callRaw('GET', endpoint);
    if (result.status !== 0) {
      if (isHttpStatus(result, 404)) return null;
      throw new Error(describeGhFailure('GET', endpoint, result));
    }
    return parseJson(result.stdout, `GET ${endpoint}`);
  };
  const getLatestTag = () => {
    const release = getOptional(`repos/${repo}/releases/latest`);
    if (release === null) return null;
    if (typeof release.tag_name !== 'string') throw new Error('查询最新 Release 响应格式异常');
    return release.tag_name;
  };
  const assertLatestIsolation = () => {
    const latest = getLatestTag();
    if (latest === plan.tag) throw new Error(`辅助 Release ${plan.tag} 不得占用 WeQ Latest`);
  };

  const resolveTagState = () => {
    const endpoint = `repos/${repo}/git/ref/tags/${encodeURIComponent(plan.tag)}`;
    const result = callRaw('GET', endpoint);
    if (result.status !== 0) {
      if (isHttpStatus(result, 404)) return { state: 'absent' };
      throw new Error(describeGhFailure('GET', endpoint, result));
    }
    const ref = parseJson(result.stdout, `GET ${endpoint}`);
    if (
      ref?.ref !== `refs/tags/${plan.tag}` ||
      !ref.object ||
      typeof ref.object.sha !== 'string' ||
      !/^[a-f0-9]{40}$/i.test(ref.object.sha) ||
      typeof ref.object.type !== 'string'
    )
      throw new Error('tag ref 查询响应格式异常，无法确认 tag 状态');
    let type = ref.object.type;
    let sha = ref.object.sha;
    let depth = 0;
    while (type === 'tag') {
      if (++depth > 5) throw new Error('带注释 tag 解引用层数异常');
      const tagEndpoint = `repos/${repo}/git/tags/${encodeURIComponent(sha)}`;
      const tagResult = callRaw('GET', tagEndpoint);
      if (tagResult.status !== 0) throw new Error(describeGhFailure('GET', tagEndpoint, tagResult));
      const tagObject = parseJson(tagResult.stdout, `GET ${tagEndpoint}`);
      if (
        !tagObject?.object ||
        typeof tagObject.object.sha !== 'string' ||
        !/^[a-f0-9]{40}$/i.test(tagObject.object.sha) ||
        typeof tagObject.object.type !== 'string'
      )
        throw new Error('带注释 tag 对象响应格式异常');
      type = tagObject.object.type;
      sha = tagObject.object.sha;
    }
    if (type !== 'commit')
      throw new Error(`同名 tag ${plan.tag} 指向非提交对象（${type || '未知'}）`);
    return { state: 'present', commit: sha.toLowerCase() };
  };

  // 精确查询 refs/tags/<tag>：只把明确 HTTP 404 视为不存在，解析轻量/带注释 tag 到真实提交。
  const initialTag = resolveTagState();
  if (initialTag.state === 'present' && initialTag.commit !== plan.sourceCommit)
    throw new Error(
      `同名 tag ${plan.tag} 已存在并指向 ${initialTag.commit}，与来源提交 SOURCE_COMMIT 不一致；拒绝修改旧 tag`,
    );

  // 先查询同名 Release；查询异常（非 404）立即中止，不能盲目创建或覆盖。
  const existing = getOptional(`repos/${repo}/releases/tags/${encodeURIComponent(plan.tag)}`);
  if (existing) {
    if (initialTag.state !== 'present' || initialTag.commit !== plan.sourceCommit)
      throw new Error(
        `已存在同名 Release 但无法证实 tag ${plan.tag} 指向 SOURCE_COMMIT，拒绝按幂等成功，请人工复核`,
      );
    if (existing.tag_name !== plan.tag) throw new Error('同名 Release 查询结果 tag_name 不一致');
    if (existing.draft === true)
      throw new Error(`标签 ${plan.tag} 已存在未清理草稿，拒绝覆盖，请人工处理`);
    if (existing.prerelease !== true)
      throw new Error(`标签 ${plan.tag} 已存在正式 Release，辅助产物不得占用或覆盖`);
    if (
      typeof existing.target_commitish === 'string' &&
      /^[a-f0-9]{40}$/i.test(existing.target_commitish) &&
      existing.target_commitish.toLowerCase() !== plan.sourceCommit
    )
      throw new Error('同名 Release 的来源提交与当前 SOURCE_COMMIT 不一致');
    assertLatestIsolation();
    assertRemoteAssetsMatch(existing, plan);
    return {
      ok: true,
      status: 'up-to-date',
      tag: plan.tag,
      sourceCommit: plan.sourceCommit,
      releaseId: existing.id ?? null,
      assets: plan.assets,
    };
  }

  assertLatestIsolation();
  const attemptToken = `weq-compat-upload-${randomUUID()}`;
  let releaseId = null;
  let ownedDraftConfirmed = false;
  const getReleaseById = (id) => {
    const result = callRaw('GET', `repos/${repo}/releases/${id}`);
    if (result.status !== 0) {
      return {
        release: null,
        error: describeGhFailure('GET', `repos/${repo}/releases/${id}`, result),
      };
    }
    try {
      return {
        release: parseJson(result.stdout, `GET repos/${repo}/releases/${id}`),
        error: null,
      };
    } catch (error) {
      return { release: null, error: error instanceof Error ? error.message : String(error) };
    }
  };
  const isOwnedDraft = (release) =>
    release &&
    release.id === releaseId &&
    release.tag_name === plan.tag &&
    release.draft === true &&
    typeof release.body === 'string' &&
    release.body.includes(attemptToken) &&
    (release.target_commitish === undefined ||
      String(release.target_commitish).toLowerCase() === plan.sourceCommit);
  const isMatchingPublicRelease = (release) => {
    if (!release) return false;
    if (release.id !== releaseId && releaseId !== null) return false;
    if (release.tag_name !== plan.tag) return false;
    if (release.draft !== false || release.prerelease !== true) return false;
    if (
      typeof release.target_commitish === 'string' &&
      /^[a-f0-9]{40}$/i.test(release.target_commitish) &&
      release.target_commitish.toLowerCase() !== plan.sourceCommit
    )
      return false;
    try {
      assertRemoteAssetsMatch(release, plan);
      return true;
    } catch {
      return false;
    }
  };
  const cleanupOwnedDraft = () => {
    if (!releaseId || !ownedDraftConfirmed) return { cleaned: false, note: null };
    const current = getReleaseById(releaseId);
    if (current.error)
      return {
        cleaned: false,
        note: `无法确认草稿状态（${current.error}），保留 Release ${releaseId} 不删除，请人工复核`,
      };
    if (!isOwnedDraft(current.release))
      return {
        cleaned: false,
        note: `Release ${releaseId} 已不属于本次草稿或不是草稿，保留不删除，请人工复核`,
      };
    const result = callRaw('DELETE', `repos/${repo}/releases/${releaseId}`);
    ownedDraftConfirmed = false;
    if (result.status !== 0)
      return {
        cleaned: false,
        note: `草稿 ${releaseId} 删除失败（${describeGhFailure('DELETE', `releases/${releaseId}`, result)}），请人工复核`,
      };
    return { cleaned: true, note: null };
  };
  const withReview = (message, note) => new Error(note ? `${message}；${note}` : message);
  const publishedResult = (releaseIdValue, recovered = false) => ({
    ok: true,
    status: recovered ? 'published-after-confirmation' : 'published',
    tag: plan.tag,
    sourceCommit: plan.sourceCommit,
    releaseId: releaseIdValue,
    assets: plan.assets,
  });

  let draft;
  try {
    draft = callJson('POST', `repos/${repo}/releases`, {
      body: {
        tag_name: plan.tag,
        target_commitish: plan.sourceCommit,
        name: `Compat checker v${plan.version}`,
        body: `Fixed compat checker ${plan.version}\nSource commit: ${plan.sourceCommit}\n${attemptToken}`,
        draft: true,
        prerelease: true,
        make_latest: 'false',
      },
    });
  } catch (error) {
    throw new Error(
      `创建 Release 草稿结果不确定：${error instanceof Error ? error.message : error}；` +
        `可能已生成 ${plan.tag} 草稿，未执行删除，请人工复核`,
    );
  }
  if (!Number.isInteger(draft.id) || draft.id <= 0)
    throw new Error(`创建 Release 草稿未返回有效 id，无法确认归属，请人工复核 ${plan.tag}`);
  releaseId = draft.id;
  if (draft.draft !== true)
    throw new Error(
      `创建 Release 未保持草稿状态（id=${releaseId}），未执行删除，请人工复核 ${plan.tag}`,
    );
  if (typeof draft.tag_name === 'string' && draft.tag_name !== plan.tag)
    throw new Error(`创建 Release 返回的 tag_name 不一致（id=${releaseId}），请人工复核`);
  ownedDraftConfirmed = true;

  let uploadTemplate;
  try {
    uploadTemplate = draft.upload_url;
    if (typeof uploadTemplate !== 'string' || !uploadTemplate)
      throw new Error('创建草稿响应缺少 upload_url');
    resolveAssetUploadUrl({
      uploadUrl: uploadTemplate,
      repository: repo,
      releaseId,
      assetName: plan.assets[0].name,
    });
  } catch (error) {
    const cleanup = cleanupOwnedDraft();
    throw withReview(
      `创建草稿后的上传地址无效：${error instanceof Error ? error.message : error}`,
      cleanup.note,
    );
  }

  try {
    for (const item of plan.staging) {
      const uploads = [
        { name: item.asset, path: item.sourcePath, size: item.size },
        { name: item.proofAsset, path: item.proofPath, size: item.proofSize },
      ];
      for (const upload of uploads) {
        const url = resolveAssetUploadUrl({
          uploadUrl: uploadTemplate,
          repository: repo,
          releaseId,
          assetName: upload.name,
        });
        const stat = regularFile(upload.path);
        if (stat.size !== upload.size) throw new Error(`资产 ${upload.name} 体积在计划后发生变化`);
        const result = callRaw('POST', url, {
          inputFile: upload.path,
          headers: ['Content-Type: application/octet-stream', `Content-Length: ${stat.size}`],
        });
        if (result.status !== 0) throw new Error(describeGhFailure('POST', url, result));
        if (result.stdout) parseJson(result.stdout, `POST ${url}`);
      }
    }
    const uploaded = getReleaseById(releaseId);
    if (uploaded.error) throw new Error(uploaded.error);
    if (uploaded.release.draft !== true) throw new Error('上传完成前草稿状态异常');
    if (uploaded.release.tag_name !== plan.tag) throw new Error('草稿 tag_name 与计划不一致');
    assertRemoteAssetsMatch(uploaded.release, plan);
    const beforePublishTag = resolveTagState();
    if (beforePublishTag.state === 'present' && beforePublishTag.commit !== plan.sourceCommit)
      throw new Error(
        `十件上传完成后 tag ${plan.tag} 已指向 ${beforePublishTag.commit}，与 SOURCE_COMMIT 不一致；中止公开且不修改旧 tag`,
      );
  } catch (error) {
    const cleanup = cleanupOwnedDraft();
    throw withReview(
      `上传 compat checker 资产失败：${error instanceof Error ? error.message : error}`,
      cleanup.note,
    );
  }

  // 公开操作：任何不确定结果都先复查，不根据本地布尔值直接删除。
  let publishResponse = null;
  let publishError = null;
  try {
    publishResponse = callJson('PATCH', `repos/${repo}/releases/${releaseId}`, {
      body: { draft: false, prerelease: true, make_latest: 'false' },
    });
  } catch (error) {
    publishError = error instanceof Error ? error.message : String(error);
  }

  const finalizePublished = (releaseIdValue, recovered) => {
    let finalTag;
    try {
      finalTag = resolveTagState();
    } catch (error) {
      throw new Error(
        `Release ${releaseIdValue} 已公开但无法确认最终 tag ${plan.tag} 指向` +
          `（${error instanceof Error ? error.message : error}），保留对象不删除，请人工复核`,
      );
    }
    if (finalTag.state !== 'present' || finalTag.commit !== plan.sourceCommit)
      throw new Error(
        `Release ${releaseIdValue} 已公开但最终 tag ${plan.tag} ${
          finalTag.state === 'absent' ? '不存在' : `指向 ${finalTag.commit}`
        }，与 SOURCE_COMMIT 不一致；保留对象不删除，请人工复核`,
      );
    try {
      assertLatestIsolation();
    } catch (error) {
      throw new Error(
        `Release ${releaseIdValue} 已公开但 Latest 复核失败（${
          error instanceof Error ? error.message : error
        }），保留对象不删除，请人工复核 ${plan.tag}`,
      );
    }
    return publishedResult(releaseIdValue, recovered);
  };

  const confirmPublicOrCleanDraft = (reason) => {
    const current = getReleaseById(releaseId);
    if (current.error) {
      ownedDraftConfirmed = false;
      throw new Error(
        `公开结果不确定：${reason}；复查 Release ${releaseId} 失败（${current.error}），` +
          `保留对象不删除，请人工复核 ${plan.tag}`,
      );
    }
    const release = current.release;
    if (isMatchingPublicRelease(release)) {
      ownedDraftConfirmed = false;
      return finalizePublished(releaseId, true);
    }
    if (isOwnedDraft(release)) {
      const cleanup = cleanupOwnedDraft();
      throw withReview(
        `公开未完成：${reason}`,
        cleanup.cleaned ? `已清理确认属于本次尝试的草稿 ${releaseId}` : cleanup.note,
      );
    }
    ownedDraftConfirmed = false;
    throw new Error(
      `公开结果异常：${reason}；Release ${releaseId} 状态与本次草稿/预期公开结果不符，` +
        `保留对象不删除，请人工复核 ${plan.tag}`,
    );
  };

  if (publishError !== null) return confirmPublicOrCleanDraft(publishError);

  if (publishResponse.draft === false) {
    if (publishResponse.prerelease !== true || publishResponse.tag_name !== plan.tag)
      return confirmPublicOrCleanDraft('PATCH 返回的公开状态字段异常');
    if (
      typeof publishResponse.target_commitish === 'string' &&
      /^[a-f0-9]{40}$/i.test(publishResponse.target_commitish) &&
      publishResponse.target_commitish.toLowerCase() !== plan.sourceCommit
    )
      return confirmPublicOrCleanDraft('PATCH 返回的提交来源不一致');
    // 即使 PATCH 返回成功字段，也复核服务端实际状态，避免响应与真实草稿/公开状态不一致。
    const current = getReleaseById(releaseId);
    if (current.error) {
      ownedDraftConfirmed = false;
      throw new Error(
        `Release ${releaseId} 公开响应后复查失败（${current.error}），保留对象不删除，请人工复核 ${plan.tag}`,
      );
    }
    if (!isMatchingPublicRelease(current.release))
      return confirmPublicOrCleanDraft('PATCH 返回已公开但复查状态与预期不符');
    ownedDraftConfirmed = false;
    return finalizePublished(releaseId, false);
  }
  if (publishResponse.draft === true) {
    return confirmPublicOrCleanDraft('PATCH 成功响应仍显示 draft=true');
  }
  return confirmPublicOrCleanDraft('PATCH 响应缺少有效 draft 状态');
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const repo = process.env.GITHUB_REPOSITORY;
  const anchor = JSON.parse(readFileSync(join(repoRoot, COMPAT_CHECKER_ANCHOR), 'utf8'));
  if (repo && anchor.release?.repository && repo !== anchor.release.repository)
    throw new Error(`当前仓库 ${repo} 与版本锚仓库 ${anchor.release.repository} 不一致`);
  const token = process.env.GH_TOKEN;
  if (!token) throw new Error('发布 job 缺少 GH_TOKEN');
  const sourceCommit = process.env.SOURCE_COMMIT;
  const input = resolve(args['--input']);
  const result = publishCompatChecker({
    inputDir: input,
    anchor,
    sourceCommit,
    token,
    repository: anchor.release?.repository,
  });
  console.log(
    JSON.stringify(
      {
        ...result,
        anchorPatch: {
          checkerVersion: result.tag.replace(/^compat-checker-v/, ''),
          releaseTag: result.tag,
          targets: Object.fromEntries(
            result.assets.map((item) => [
              item.target,
              {
                asset: item.name,
                proofAsset: item.proofName,
                sha256: item.sha256,
                proofSha256: item.proofSha256,
              },
            ]),
          ),
        },
      },
      null,
      2,
    ),
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
