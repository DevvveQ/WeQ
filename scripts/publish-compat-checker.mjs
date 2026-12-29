#!/usr/bin/env node
/**
 * 发布 job 专用：核对五端签名成品后，以草稿方式完整上传并验证，再公开为 prerelease，
 * 明确不占用 WeQ 主程序 Latest，也不覆盖同 tag 的正式 Release 资产。
 *
 * 约束：
 *   - 所有五个目标的本地成品、proof、元数据与同一 SOURCE_COMMIT 先在本地校验完；
 *   - 先查询同名 Release：完整且摘要一致按幂等成功；冲突/查询异常直接中止；
 *   - 新建时先建 draft + prerelease + make_latest=false，全部上传并核对后才公开；
 *   - 任一步失败清理未公开草稿，不覆盖同 tag 已存在资产。
 *
 * 用法：node scripts/publish-compat-checker.mjs --input <download-dir>
 */
import { createHash } from 'node:crypto';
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

function isNotFound(result) {
  const text = [result?.stderr, result?.stdout, result?.error?.message].filter(Boolean).join('\n');
  return /HTTP 404|404 Not Found|not found/i.test(text);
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

function assertRemoteAssetsMatch(remoteRelease, plan) {
  const expected = plan.assets.flatMap((item) => [
    { name: item.name, sha256: item.sha256, size: item.size },
    { name: item.proofName, sha256: item.proofSha256, size: item.proofSize },
  ]);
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
  const callRaw = (method, endpoint, { body, inputFile, inputText } = {}) => {
    const args = ['api', '--method', method];
    let input;
    if (body !== undefined) {
      args.push('-H', 'Accept: application/vnd.github+json', '--input', '-');
      input = JSON.stringify(body);
    } else if (inputFile) {
      args.push('-H', 'Content-Type: application/octet-stream', '--input', inputFile);
    } else if (inputText !== undefined) {
      args.push('--input', '-');
      input = inputText;
    }
    args.push(endpoint);
    const result = renderGhResult(gh(args, input === undefined ? {} : { input }));
    return result;
  };
  const callJson = (method, endpoint, options = {}) => {
    const result = callRaw(method, endpoint, options);
    if (result.status !== 0) throw new Error(describeGhFailure(method, endpoint, result));
    let parsed;
    try {
      parsed = JSON.parse(result.stdout || 'null');
    } catch {
      throw new Error(`gh api ${method} ${endpoint} 返回不是有效 JSON`);
    }
    if (!parsed || typeof parsed !== 'object')
      throw new Error(`gh api ${method} ${endpoint} 返回为空或格式异常`);
    return parsed;
  };
  const getOptionalRelease = (endpoint) => {
    const result = callRaw('GET', endpoint);
    if (result.status !== 0) {
      if (isNotFound(result)) return null;
      throw new Error(describeGhFailure('GET', endpoint, result));
    }
    try {
      const parsed = JSON.parse(result.stdout || 'null');
      if (!parsed || typeof parsed !== 'object') throw new Error('empty');
      return parsed;
    } catch {
      throw new Error(`gh api GET ${endpoint} 返回不是有效 JSON`);
    }
  };
  const getLatestTag = () => {
    const result = callRaw('GET', `repos/${repo}/releases/latest`);
    if (result.status !== 0) {
      if (isNotFound(result)) return null;
      throw new Error(describeGhFailure('GET', `repos/${repo}/releases/latest`, result));
    }
    let parsed;
    try {
      parsed = JSON.parse(result.stdout || 'null');
    } catch {
      throw new Error('查询最新 Release 返回不是有效 JSON');
    }
    if (!parsed || typeof parsed !== 'object' || typeof parsed.tag_name !== 'string')
      throw new Error('查询最新 Release 响应格式异常');
    return parsed.tag_name;
  };
  const assertLatestIsolation = () => {
    if (getLatestTag() === plan.tag)
      throw new Error(`辅助 Release ${plan.tag} 不得占用 WeQ Latest`);
  };

  // 先查询同名 Release；查询异常（非 404）立即中止，不能盲目创建或覆盖。
  const existing = getOptionalRelease(
    `repos/${repo}/releases/tags/${encodeURIComponent(plan.tag)}`,
  );
  if (existing) {
    if (existing.tag_name !== plan.tag) throw new Error('同名 Release 查询结果 tag_name 不一致');
    if (existing.draft === true)
      throw new Error(`标签 ${plan.tag} 已存在未清理草稿，拒绝覆盖，请人工处理`);
    if (existing.prerelease !== true)
      throw new Error(`标签 ${plan.tag} 已存在正式 Release，辅助产物不得占用或覆盖`);
    if (existing.target_commitish !== plan.sourceCommit)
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
  let releaseId = null;
  let published = false;
  const deleteDraft = () => {
    if (!releaseId) return null;
    const result = callRaw('DELETE', `repos/${repo}/releases/${releaseId}`);
    if (result.status !== 0) return describeGhFailure('DELETE', `releases/${releaseId}`, result);
    return null;
  };
  try {
    const draft = callJson('POST', `repos/${repo}/releases`, {
      body: {
        tag_name: plan.tag,
        target_commitish: plan.sourceCommit,
        name: `Compat checker v${plan.version}`,
        body: `Fixed compat checker ${plan.version}\nSource commit: ${plan.sourceCommit}`,
        draft: true,
        prerelease: true,
        make_latest: 'false',
      },
    });
    if (!Number.isInteger(draft.id) || draft.id <= 0)
      throw new Error('创建 Release 草稿未返回有效 id');
    releaseId = draft.id;
    if (draft.draft !== true)
      throw new Error('创建 Release 未保持草稿状态，中止上传并避免公开不完整资产');
    for (const item of plan.staging) {
      const uploads = [
        { name: item.asset, path: item.sourcePath },
        { name: item.proofAsset, path: item.proofPath },
      ];
      for (const upload of uploads) {
        const endpoint = `repos/${repo}/releases/${releaseId}/assets?name=${encodeURIComponent(upload.name)}`;
        const result = callRaw('POST', endpoint, { inputFile: upload.path });
        if (result.status !== 0) throw new Error(describeGhFailure('POST', endpoint, result));
        if (result.stdout) {
          try {
            JSON.parse(result.stdout);
          } catch {
            throw new Error(`上传资产 ${upload.name} 返回不是有效 JSON`);
          }
        }
      }
    }
    const uploaded = callJson('GET', `repos/${repo}/releases/${releaseId}`);
    if (uploaded.draft !== true) throw new Error('上传完成前草稿状态异常');
    if (uploaded.tag_name !== plan.tag) throw new Error('草稿 tag_name 与计划不一致');
    assertRemoteAssetsMatch(uploaded, plan);
    const publishedRelease = callJson('PATCH', `repos/${repo}/releases/${releaseId}`, {
      body: { draft: false, prerelease: true, make_latest: 'false' },
    });
    published = true;
    if (publishedRelease.draft !== false || publishedRelease.prerelease !== true)
      throw new Error('公开后的 Release 未保持 prerelease 或仍为草稿');
    assertLatestIsolation();
    return {
      ok: true,
      status: 'published',
      tag: plan.tag,
      sourceCommit: plan.sourceCommit,
      releaseId,
      assets: plan.assets,
    };
  } catch (error) {
    if (!published) {
      const cleanupError = deleteDraft();
      if (cleanupError) throw new Error(`${error.message}；草稿清理失败：${cleanupError}`);
    }
    throw error;
  }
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
