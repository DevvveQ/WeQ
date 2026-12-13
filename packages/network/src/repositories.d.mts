export const GITHUB_ORG: 'DevvveQ';
export const LEGACY_GITHUB_ORGS: readonly ['weq-devs'];

export const REPOS: Readonly<{
  weq: 'DevvveQ/WeQ';
  dressResources: 'DevvveQ/dress-resources';
  ntHelper: 'DevvveQ/nt_helper';
  ntHelperRelease: 'DevvveQ/nt_helper_release';
  weqDocs: 'DevvveQ/WeqDocs';
  weqBot: 'DevvveQ/WeqBot';
  weqRemote: 'DevvveQ/WeQ-Remote';
}>;

export const LEGACY_SIGNING_REPOS: Readonly<{
  weq: 'weq-devs/WeQ';
  dressResources: 'weq-devs/dress-resources';
}>;

export function splitRepository(repository: unknown): { owner: string; repo: string } | null;
export function isSameLogicalRepository(actual: unknown, expected: unknown): boolean;
export function signingRepositoryFor(repository: string): string;
export function normalizeGitHubReleaseUrl(url: string): string;
export function isOfficialReleaseDownloadBase(
  baseUrl: unknown,
  expectedRepository: string,
  tag: string,
): boolean;
