export type ParsedQqClientPlatform =
  | 'windows'
  | 'macos'
  | 'linux'
  | 'android'
  | 'ios'
  | 'harmonyos';
export type ParsedQqClientProduct = 'qq' | 'tim' | 'watch' | 'hd';
export type ParsedQqClientBuild = {
  platform: ParsedQqClientPlatform;
  product?: ParsedQqClientProduct;
  versions: readonly string[];
  architectures?: readonly string[];
  forms?: readonly string[];
  channels?: readonly string[];
  beta?: boolean;
  packages?: readonly string[];
  releaseDates?: readonly string[];
  sources: readonly string[];
};
export type ParsedQqClientBuildCatalog = {
  schemaVersion: 1;
  updatedAt: string | null;
  sources: Record<string, string>;
  entries: Record<string, ParsedQqClientBuild>;
};

export const QQ_CLIENT_PLATFORMS: readonly ParsedQqClientPlatform[];
export const QQ_CLIENT_PRODUCTS: readonly ParsedQqClientProduct[];
export const QQ_CLIENT_FORMS: Readonly<Record<string, string>>;
export const QQ_CLIENT_VERSION_PATTERN: RegExp;

export function normalizeQqClientId(value: unknown): string | null;
export function normalizeQqClientVersion(
  value: unknown,
  platform: string | undefined,
): string | null;
export function compareQqClientVersions(a: string, b: string): number;
export function uniqueSorted(values: readonly (string | null | undefined)[]): string[];
export function compactQqClientVersions(values: readonly string[]): string[];
export function inferQqClientArchitectureFromUrl(
  url: unknown,
  platform: string | undefined,
): string | null;
export function inferQqClientArchitecture(
  value: unknown,
  url: unknown,
  platform: string | undefined,
): string | null;
export function classifyQqDecoderRow(row: unknown): {
  platform: ParsedQqClientPlatform;
  product?: ParsedQqClientProduct;
  version: string;
} | null;
export function parseQqDecoderBuilds(
  value: unknown,
  options?: { sourceName?: string; minAccepted?: number },
): ParsedQqClientBuildCatalog;

export function isLegacyPatcherGuess(entry: ParsedQqClientBuild): boolean;
export function isConflictingShirobotDesktopPreset(
  id: string,
  entry: Pick<ParsedQqClientBuild, 'platform' | 'product' | 'versions' | 'sources'>,
  entries: Readonly<Record<string, ParsedQqClientBuild>>,
): boolean;
export function parseQqntPatcherBuilds(
  value: unknown,
  options?: { sourceName?: string; minAccepted?: number },
): ParsedQqClientBuildCatalog;
