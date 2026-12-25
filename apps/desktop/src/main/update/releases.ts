import { networkFetch } from '@weq/network';
import { REPOS } from '@weq/network/repositories';
import semver from 'semver';
import { z } from 'zod/v3';
import {
  formatGithubReleaseHttpError,
  formatGithubReleaseNetworkError,
  formatGithubReleaseParseError,
} from './github_api_error';
import { getReleaseFeed } from './release_feed';

const releasesSchema = z.array(
  z.object({
    tag_name: z.string(),
    draft: z.boolean(),
    prerelease: z.boolean(),
    published_at: z.string().nullable(),
    assets: z.array(z.object({ name: z.string() })),
  }),
);

export function selectUpdateRelease(data: unknown, includePrerelease: boolean, manifest: string) {
  const releases = releasesSchema.parse(data).flatMap((release) => {
    const version = semver.valid(release.tag_name);
    if (!version || release.draft || !release.published_at) return [];
    if (!includePrerelease && (release.prerelease || semver.prerelease(version))) return [];
    const names = ['latest', 'beta', 'alpha', 'rc'].map((channel) => ({
      channel,
      name: manifest.replace(/^latest/, channel),
    }));
    const file = names.find(({ name }) => release.assets.some((asset) => asset.name === name));
    return file
      ? [{ tag: release.tag_name, version, manifest: file.name, channel: file.channel }]
      : [];
  });
  const selected = releases.sort((a, b) => semver.rcompare(a.version, b.version))[0];
  if (!selected) throw new Error('未找到当前平台可用的发布版本');
  return selected;
}

export async function resolveUpdateRelease(
  includePrerelease: boolean,
  manifest: string,
  force = false,
) {
  const feed = getReleaseFeed(REPOS.weq);
  const index = await feed.read(force);
  const release = index && feed.latest(includePrerelease, index);
  if (release)
    return selectUpdateRelease(
      [
        {
          tag_name: release.tag,
          draft: false,
          prerelease: release.prerelease,
          published_at: release.publishedAt,
          assets: release.assets,
        },
      ],
      includePrerelease,
      manifest,
    );
  let response: Response;
  try {
    response = await networkFetch(
      `https://api.github.com/repos/${REPOS.weq}/releases?per_page=100`,
      {
        signal: AbortSignal.timeout(8000),
        redirect: 'error',
        headers: { Accept: 'application/vnd.github+json' },
      },
    );
  } catch (error) {
    throw formatGithubReleaseNetworkError('读取发布版本', error);
  }
  if (!response.ok) throw formatGithubReleaseHttpError('读取发布版本', response.status);
  let data: unknown;
  try {
    data = await response.json();
  } catch (error) {
    throw formatGithubReleaseParseError('读取发布版本', error);
  }
  try {
    return selectUpdateRelease(data, includePrerelease, manifest);
  } catch (error) {
    if (error instanceof z.ZodError) throw formatGithubReleaseParseError('读取发布版本', error);
    throw error;
  }
}
