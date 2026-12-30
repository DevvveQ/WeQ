import { networkFetch } from '@weq/network';
import { REPOS } from '@weq/network/repositories';
import semver from 'semver';
import { z } from 'zod/v3';
import { resolvePlatformAssetName } from './baseline';
import { parseYamlBlockMapSize } from './blockmap';
import {
  formatGithubReleaseHttpError,
  formatGithubReleaseNetworkError,
  formatGithubReleaseParseError,
} from './github_api_error';
import { getReleaseFeed } from './release_feed';

const assetSchema = z.object({
  name: z.string(),
  size: z.number().int().positive().optional(),
  sha256: z.string().optional(),
  digest: z.string().nullable().optional(),
});

const releasesSchema = z.array(
  z.object({
    tag_name: z.string(),
    draft: z.boolean(),
    prerelease: z.boolean(),
    published_at: z.string().nullable(),
    assets: z.array(assetSchema),
    catalogs: z.record(z.string()).optional(),
  }),
);

export interface ResolvedUpdateRelease {
  tag: string;
  version: string;
  manifest: string;
  channel: string;
  prerelease: boolean;
  fileName?: string;
  archive?: { sha256: string; size: number };
  blockMapAsset?: { name: string; sha256?: string; size?: number };
  blockMapSizeHint?: number;
}

function extractSha256(asset: z.infer<typeof assetSchema>): string | undefined {
  if (asset.sha256 && /^[a-f0-9]{64}$/.test(asset.sha256)) return asset.sha256;
  const match = /^sha256:([a-f0-9]{64})$/.exec(asset.digest ?? '');
  return match?.[1];
}

export function selectUpdateRelease(
  data: unknown,
  includePrerelease: boolean,
  manifest: string,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): ResolvedUpdateRelease {
  const releases = releasesSchema.parse(data).flatMap((release) => {
    const version = semver.valid(release.tag_name);
    if (!version || release.draft || !release.published_at) return [];
    if (!includePrerelease && (release.prerelease || semver.prerelease(version))) return [];
    const names = ['latest', 'beta', 'alpha', 'rc'].map((channel) => ({
      channel,
      name: manifest.replace(/^latest/, channel),
    }));
    const file = names.find(({ name }) => release.assets.some((asset) => asset.name === name));
    if (!file) return [];

    let expectedAssetName: string | undefined;
    try {
      expectedAssetName = resolvePlatformAssetName(version, platform, arch);
    } catch {
      expectedAssetName = undefined;
    }
    const primaryAsset = expectedAssetName
      ? release.assets.find((asset) => asset.name === expectedAssetName)
      : undefined;
    const primarySha256 = primaryAsset ? extractSha256(primaryAsset) : undefined;
    const archive =
      primaryAsset && primarySha256 && primaryAsset.size
        ? { sha256: primarySha256, size: primaryAsset.size }
        : undefined;

    const blockMapName = expectedAssetName ? `${expectedAssetName}.blockmap` : undefined;
    const bmAsset = blockMapName
      ? release.assets.find((asset) => asset.name === blockMapName)
      : undefined;
    const blockMapAsset = bmAsset
      ? {
          name: bmAsset.name,
          ...(extractSha256(bmAsset) ? { sha256: extractSha256(bmAsset) } : {}),
          ...(bmAsset.size ? { size: bmAsset.size } : {}),
        }
      : undefined;

    const manifestText = release.catalogs?.[file.name];
    const blockMapSizeHint = manifestText
      ? (parseYamlBlockMapSize(manifestText) ?? undefined)
      : undefined;

    return [
      {
        tag: release.tag_name,
        version,
        manifest: file.name,
        channel: file.channel,
        prerelease: release.prerelease,
        ...(primaryAsset ? { fileName: primaryAsset.name } : {}),
        ...(archive ? { archive } : {}),
        ...(blockMapAsset ? { blockMapAsset } : {}),
        ...(blockMapSizeHint ? { blockMapSizeHint } : {}),
      } satisfies ResolvedUpdateRelease,
    ];
  });
  const selected = releases.sort((a, b) => semver.rcompare(a.version, b.version))[0];
  if (!selected) throw new Error('未找到当前平台可用的发布版本');
  return selected;
}

export async function resolveUpdateRelease(
  includePrerelease: boolean,
  manifest: string,
  force = false,
): Promise<ResolvedUpdateRelease> {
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
          catalogs: release.catalogs,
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
