import { createAerisarError, type AerisarError } from '../contracts/errors.ts';
import { assertSafeJsonStructure, isPlainObject } from '../contracts/ipc.ts';
import { err, ok, type Result } from '../contracts/result.ts';
import { SUPPORTED_PLATFORMS, type SupportedPlatform } from '../contracts/runtime.ts';
import { validateSafeRelativeFilename } from './checksums.ts';

export const RELEASE_CHANNELS = ['stable', 'beta', 'nightly', 'dev'] as const;

export type ReleaseChannel = (typeof RELEASE_CHANNELS)[number];

export const MANIFEST_SCHEMA_VERSION = 1;

export interface ManifestArtifact {
  readonly filename: string;
  readonly sha256: string;
  readonly byteLength: number;
}

export interface ReleaseManifest {
  readonly schemaVersion: 1;
  readonly name: 'aerisar';
  readonly version: string;
  readonly channel: ReleaseChannel;
  readonly commitSha: string;
  readonly license: 'AGPL-3.0-only';
  readonly supportedPlatforms: readonly SupportedPlatform[];
  readonly supportedDiscordHosts: readonly string[];
  readonly supportedElectronRange: string;
  readonly artifacts: readonly ManifestArtifact[];
}

const CHANNEL_MAP: ReadonlyMap<string, ReleaseChannel> = new Map(
  RELEASE_CHANNELS.map((c) => [c, c]),
);
const PLATFORM_MAP: ReadonlyMap<string, SupportedPlatform> = new Map(
  SUPPORTED_PLATFORMS.map((p) => [p, p]),
);
const SHA256_RE = /^[0-9a-f]{64}$/;
const COMMIT_SHA_RE = /^[0-9a-f]{7,64}$/;
const SEMVER_LIKE_RE = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/;
const DISCORD_HOST_VERSION_RE =
  /^(?:(?:stable|ptb|canary):)?[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9]+\.[0-9]+\.[0-9]+)?$/;
const ELECTRON_RANGE_RE =
  /^(?:>=|>|<=|<|=)?[0-9]+\.[0-9]+\.[0-9]+(?:\s+(?:<|<=)[0-9]+\.[0-9]+\.[0-9]+)?$/;

export function validateReleaseManifest(raw: unknown): Result<ReleaseManifest, AerisarError> {
  const safe = assertSafeJsonStructure(raw);
  if (!safe.ok) {
    return safe;
  }
  if (!isPlainObject(raw)) {
    return err(createAerisarError('SCHEMA_VALIDATION_FAILED', 'Manifest must be a plain object'));
  }

  if (raw['schemaVersion'] !== MANIFEST_SCHEMA_VERSION) {
    return err(
      createAerisarError('SCHEMA_VALIDATION_FAILED', 'Unsupported manifest schemaVersion'),
    );
  }
  if (raw['name'] !== 'aerisar') {
    return err(createAerisarError('SCHEMA_VALIDATION_FAILED', 'Manifest name must be "aerisar"'));
  }
  if (raw['license'] !== 'AGPL-3.0-only') {
    return err(
      createAerisarError('SCHEMA_VALIDATION_FAILED', 'Manifest license must be "AGPL-3.0-only"'),
    );
  }

  const version = raw['version'];
  if (typeof version !== 'string' || !SEMVER_LIKE_RE.test(version)) {
    return err(createAerisarError('SCHEMA_VALIDATION_FAILED', 'Manifest version is invalid'));
  }

  const rawChannel = raw['channel'];
  const channel = typeof rawChannel === 'string' ? CHANNEL_MAP.get(rawChannel) : undefined;
  if (channel === undefined) {
    return err(createAerisarError('SCHEMA_VALIDATION_FAILED', 'Manifest channel is invalid'));
  }

  const commitSha = raw['commitSha'];
  if (
    typeof commitSha !== 'string' ||
    (!COMMIT_SHA_RE.test(commitSha) && commitSha !== 'fixture-uncommitted')
  ) {
    return err(createAerisarError('SCHEMA_VALIDATION_FAILED', 'Manifest commitSha is invalid'));
  }

  const rawPlatforms = raw['supportedPlatforms'];
  if (!Array.isArray(rawPlatforms) || rawPlatforms.length === 0) {
    return err(
      createAerisarError(
        'SCHEMA_VALIDATION_FAILED',
        'Manifest supportedPlatforms must be non-empty',
      ),
    );
  }
  const supportedPlatforms: SupportedPlatform[] = [];
  for (const item of rawPlatforms) {
    const plat = typeof item === 'string' ? PLATFORM_MAP.get(item) : undefined;
    if (plat === undefined) {
      return err(
        createAerisarError('SCHEMA_VALIDATION_FAILED', 'Manifest contains unsupported platform'),
      );
    }
    if (!supportedPlatforms.includes(plat)) {
      supportedPlatforms.push(plat);
    }
  }

  const rawHosts = raw['supportedDiscordHosts'];
  if (!Array.isArray(rawHosts) || rawHosts.length === 0) {
    return err(
      createAerisarError(
        'SCHEMA_VALIDATION_FAILED',
        'Manifest supportedDiscordHosts must be non-empty',
      ),
    );
  }
  const supportedDiscordHosts: string[] = [];
  const seenHosts = new Set<string>();
  for (const host of rawHosts) {
    if (typeof host !== 'string' || !DISCORD_HOST_VERSION_RE.test(host)) {
      return err(
        createAerisarError(
          'SCHEMA_VALIDATION_FAILED',
          'Invalid Discord host version descriptor in manifest',
        ),
      );
    }
    if (!seenHosts.has(host)) {
      seenHosts.add(host);
      supportedDiscordHosts.push(host);
    }
  }

  const supportedElectronRange = raw['supportedElectronRange'];
  if (
    typeof supportedElectronRange !== 'string' ||
    !ELECTRON_RANGE_RE.test(supportedElectronRange)
  ) {
    return err(
      createAerisarError('SCHEMA_VALIDATION_FAILED', 'Manifest supportedElectronRange is invalid'),
    );
  }

  const rawArtifacts = raw['artifacts'];
  if (!Array.isArray(rawArtifacts)) {
    return err(
      createAerisarError('SCHEMA_VALIDATION_FAILED', 'Manifest artifacts must be an array'),
    );
  }
  const artifacts: ManifestArtifact[] = [];
  const seenArtifacts = new Set<string>();
  for (const art of rawArtifacts) {
    if (!isPlainObject(art)) {
      return err(
        createAerisarError('SCHEMA_VALIDATION_FAILED', 'Manifest artifact entry must be an object'),
      );
    }
    const rawFile = art['filename'];
    if (typeof rawFile !== 'string') {
      return err(
        createAerisarError('SCHEMA_VALIDATION_FAILED', 'Artifact filename must be string'),
      );
    }
    const safeName = validateSafeRelativeFilename(rawFile);
    if (!safeName.ok) {
      return safeName;
    }
    if (seenArtifacts.has(safeName.value)) {
      return err(
        createAerisarError(
          'SCHEMA_VALIDATION_FAILED',
          `Duplicate artifact entry "${safeName.value}" in manifest`,
        ),
      );
    }
    seenArtifacts.add(safeName.value);
    const sha256 = art['sha256'];
    if (typeof sha256 !== 'string' || !SHA256_RE.test(sha256)) {
      return err(createAerisarError('SCHEMA_VALIDATION_FAILED', 'Artifact sha256 is invalid'));
    }
    const byteLength = art['byteLength'];
    if (typeof byteLength !== 'number' || !Number.isInteger(byteLength) || byteLength < 0) {
      return err(
        createAerisarError(
          'SCHEMA_VALIDATION_FAILED',
          'Artifact byteLength must be non-negative int',
        ),
      );
    }
    artifacts.push({
      filename: safeName.value,
      sha256,
      byteLength,
    });
  }

  return ok({
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    name: 'aerisar',
    version,
    channel,
    commitSha,
    license: 'AGPL-3.0-only',
    supportedPlatforms,
    supportedDiscordHosts,
    supportedElectronRange,
    artifacts,
  });
}

export function createReleaseManifest(
  input: Omit<ReleaseManifest, 'schemaVersion' | 'name' | 'license'>,
): Result<ReleaseManifest, AerisarError> {
  return validateReleaseManifest({
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    name: 'aerisar',
    license: 'AGPL-3.0-only',
    ...input,
  });
}
