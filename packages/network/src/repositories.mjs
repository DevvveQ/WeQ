export const GITHUB_ORG = 'DevvveQ';
export const LEGACY_GITHUB_ORGS = Object.freeze(['weq-devs']);
const KNOWN_GITHUB_ORGS = new Set([GITHUB_ORG, ...LEGACY_GITHUB_ORGS]);

export const REPOS = Object.freeze({
  weq: `${GITHUB_ORG}/WeQ`,
  dressResources: `${GITHUB_ORG}/dress-resources`,
  ntHelper: `${GITHUB_ORG}/nt_helper`,
  ntHelperRelease: `${GITHUB_ORG}/nt_helper_release`,
  weqDocs: `${GITHUB_ORG}/WeqDocs`,
  weqBot: `${GITHUB_ORG}/WeqBot`,
  weqRemote: `${GITHUB_ORG}/WeQ-Remote`,
});

/**
 * 过渡期签名载荷兼容身份：已发布的旧版 WeQ 客户端验签时会严格比对
 * `repository === 'weq-devs/...'` 及增强包 `baseUrl`/`url` 前缀。
 * 新版客户端通过 `isSameLogicalRepository` 同时接受 `DevvveQ/*` 与 `weq-devs/*`；
 * 待旧版本退役后，将此处切为 `REPOS.*` 即可完成收口。
 */
export const LEGACY_SIGNING_REPOS = Object.freeze({
  weq: 'weq-devs/WeQ',
  dressResources: 'weq-devs/dress-resources',
});

export function splitRepository(repository) {
  if (typeof repository !== 'string') return null;
  const parts = repository.split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  return { owner: parts[0], repo: parts[1] };
}

/** 两个 owner/repo 是否指向同一逻辑仓库（同属当前或历史官方组织，且仓库名一致）。 */
export function isSameLogicalRepository(actual, expected) {
  if (actual === expected) return true;
  const a = splitRepository(actual);
  const b = splitRepository(expected);
  return Boolean(
    a && b && a.repo === b.repo && KNOWN_GITHUB_ORGS.has(a.owner) && KNOWN_GITHUB_ORGS.has(b.owner),
  );
}

/** 将官方仓库名映射为过渡期签名载荷使用的兼容仓库身份。 */
export function signingRepositoryFor(repository) {
  if (isSameLogicalRepository(repository, REPOS.weq)) return LEGACY_SIGNING_REPOS.weq;
  if (isSameLogicalRepository(repository, REPOS.dressResources))
    return LEGACY_SIGNING_REPOS.dressResources;
  return repository;
}

/** 将历史官方组织的 GitHub Release 下载 URL 规范化到当前组织，避免镜像重定向失败。 */
export function normalizeGitHubReleaseUrl(url) {
  if (typeof url !== 'string') return url;
  for (const legacyOrg of LEGACY_GITHUB_ORGS) {
    const prefix = `https://github.com/${legacyOrg}/`;
    if (url.startsWith(prefix)) {
      const rest = url.slice(prefix.length);
      if (/^[^/]+\/releases\/download\//.test(rest)) {
        return `https://github.com/${GITHUB_ORG}/${rest}`;
      }
    }
  }
  return url;
}

/** 校验增强包下载基址是否指向指定逻辑仓库的指定 release tag（兼容历史组织名）。 */
export function isOfficialReleaseDownloadBase(baseUrl, expectedRepository, tag) {
  if (typeof baseUrl !== 'string') return false;
  const expected = splitRepository(expectedRepository);
  if (!expected) return false;
  const encodedTag = encodeURIComponent(tag);
  for (const owner of KNOWN_GITHUB_ORGS) {
    if (
      baseUrl === `https://github.com/${owner}/${expected.repo}/releases/download/${encodedTag}`
    ) {
      return true;
    }
  }
  return false;
}
