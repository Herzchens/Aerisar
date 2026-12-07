import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import {
  createPackageFromStreams,
  extractFile,
  listPackage,
  uncache,
  type AsarFileStream,
} from '@electron/asar';
import { createAerisarError, type AerisarError } from '../contracts/errors.ts';
import { err, ok, tryCatch, tryCatchAsync, type Result } from '../contracts/result.ts';
import { SUPPORTED_PLATFORMS } from '../contracts/runtime.ts';
import {
  computeSha256Hex,
  formatSha256Sums,
  validateSafeRelativeFilename,
  verifySha256SumsInDirectory,
} from './checksums.ts';
import {
  createReleaseManifest,
  validateReleaseManifest,
  type ReleaseChannel,
  type ReleaseManifest,
} from './manifest.ts';

/** Preload and local UI files of the runtime. An archive carries all of them or none. */
export const RUNTIME_ASSET_FILES = [
  'preload.js',
  'settings.css',
  'settings.html',
  'settings.js',
  'ui-preload.js',
] as const;

export type RuntimeAssets = Readonly<Record<(typeof RUNTIME_ASSET_FILES)[number], Uint8Array>>;

const BASE_ARCHIVE_FILES = [
  'CREDITS.md',
  'LICENSE',
  'NOTICE',
  'aerisar-manifest.json',
  'index.js',
  'package.json',
] as const;

export const ALLOWED_ASAR_ARCHIVE_FILES: ReadonlySet<string> = new Set([
  ...BASE_ARCHIVE_FILES,
  ...RUNTIME_ASSET_FILES,
]);

const FORBIDDEN_PATH_TOKENS = [
  'node_modules',
  'local_document',
  'aerisar.md',
  'gemini.md',
  'claude.md',
  'progress.md',
  '.heapsnapshot',
  '.heapprofile',
  '.cpuprofile',
  '.env',
  '.git',
] as const;

export interface AsarFixtureEntry {
  readonly archivePath: string;
  readonly content: Uint8Array;
}

export interface BuildAsarFixtureOptions {
  readonly outputDir: string;
  readonly version: string;
  readonly channel: ReleaseChannel;
  readonly commitSha: string;
  readonly bundleCode: Uint8Array;
  readonly runtimeAssets?: RuntimeAssets;
  readonly licenseText: Uint8Array;
  readonly noticeText: Uint8Array;
  readonly creditsText: Uint8Array;
  readonly supportedDiscordHosts?: readonly string[];
  readonly supportedElectronRange?: string;
}

export interface BuiltAsarFixture {
  readonly asarPath: string;
  readonly manifestPath: string;
  readonly checksumsPath: string;
  readonly asarSha256: string;
  readonly asarByteLength: number;
  readonly manifest: ReleaseManifest;
  readonly archiveEntries: readonly string[];
}

function assertNotLiveDiscordPath(targetPath: string): Result<void, AerisarError> {
  const normalized = path.resolve(targetPath).replace(/\\/g, '/').toLowerCase();
  if (
    normalized.includes('/appdata/local/discord') ||
    normalized.includes('/appdata/roaming/discord') ||
    normalized.includes('/discordcanary') ||
    normalized.includes('/discordptb') ||
    normalized.includes('/discorddevelopment') ||
    normalized.includes('/.config/discord') ||
    normalized.includes('/usr/share/discord') ||
    normalized.includes('/opt/discord') ||
    normalized.includes('com.discordapp.discord') ||
    /\/applications\/discord(?:\s+(?:ptb|canary|development))?\.app(?:\/|$)/.test(normalized) ||
    /\/discord(?:canary|ptb|development)?\/app-\d+\.\d+\.\d+(?:\/|$)/.test(normalized) ||
    /\/app-\d+\.\d+\.\d+\/resources(?:\/|$)/.test(normalized)
  ) {
    return err(
      createAerisarError(
        'PATH_TRAVERSAL_REJECTED',
        'Refusing to package directly into a live Discord installation directory',
      ),
    );
  }
  return ok(undefined);
}

async function resolveSafeOutputDirectory(
  targetPath: string,
): Promise<Result<string, AerisarError>> {
  const resolvedTarget = path.resolve(targetPath);
  const directGuard = assertNotLiveDiscordPath(resolvedTarget);
  if (!directGuard.ok) {
    return directGuard;
  }

  // Walk up to the nearest existing ancestor, verify its realpath does not alias a live
  // Discord installation, and reject a symlink directly at the output target or inside it.
  try {
    const targetStat = await fs.lstat(resolvedTarget);
    if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) {
      return err(
        createAerisarError('PATH_TRAVERSAL_REJECTED', 'ASAR output must be a real directory'),
      );
    }
  } catch (cause: unknown) {
    const code =
      typeof cause === 'object' && cause !== null && 'code' in cause
        ? String((cause as { code: unknown }).code)
        : '';
    if (code !== 'ENOENT') {
      return err(createAerisarError('IO_FAILED', 'Failed to inspect ASAR output path', { cause }));
    }
  }

  const parsedRoot = path.parse(resolvedTarget).root;
  let cursor = resolvedTarget;
  const trailingMissing: string[] = [];
  while (cursor !== parsedRoot) {
    try {
      await fs.lstat(cursor);
      break;
    } catch (cause: unknown) {
      const code =
        typeof cause === 'object' && cause !== null && 'code' in cause
          ? String((cause as { code: unknown }).code)
          : '';
      if (code !== 'ENOENT') {
        return err(
          createAerisarError('IO_FAILED', 'Failed to inspect ASAR output ancestor', { cause }),
        );
      }
      trailingMissing.unshift(path.basename(cursor));
      cursor = path.dirname(cursor);
    }
  }

  const realAncestorRes = await tryCatchAsync(
    () => fs.realpath(cursor),
    (cause) =>
      createAerisarError('IO_FAILED', 'Failed to resolve ASAR output directory', { cause }),
  );
  if (!realAncestorRes.ok) {
    return realAncestorRes;
  }

  const canonicalTarget =
    trailingMissing.length > 0
      ? path.join(realAncestorRes.value, ...trailingMissing)
      : realAncestorRes.value;
  const canonicalGuard = assertNotLiveDiscordPath(canonicalTarget);
  if (!canonicalGuard.ok) {
    return canonicalGuard;
  }

  for (const file of ['app.asar', 'app.asar.tmp', 'manifest.json', 'SHA256SUMS.txt']) {
    const artifactPath = path.join(canonicalTarget, file);
    try {
      const st = await fs.lstat(artifactPath);
      if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) {
        return err(
          createAerisarError(
            'PATH_TRAVERSAL_REJECTED',
            `Refusing non-regular or linked output artifact "${file}"`,
            { metadata: { file } },
          ),
        );
      }
    } catch (cause: unknown) {
      const code =
        typeof cause === 'object' && cause !== null && 'code' in cause
          ? String((cause as { code: unknown }).code)
          : '';
      if (code !== 'ENOENT') {
        return err(
          createAerisarError('IO_FAILED', `Failed to inspect output artifact "${file}"`, {
            cause,
          }),
        );
      }
    }
  }

  return ok(canonicalTarget);
}

export function validateAsarArchiveEntryPath(archiveEntry: string): Result<string, AerisarError> {
  const safePath = validateSafeRelativeFilename(archiveEntry);
  if (!safePath.ok) {
    return safePath;
  }

  const lower = safePath.value.toLowerCase();
  for (const token of FORBIDDEN_PATH_TOKENS) {
    if (lower.includes(token)) {
      return err(
        createAerisarError(
          'PACKAGING_FAILED',
          `Forbidden artifact content "${safePath.value}" cannot enter app.asar`,
        ),
      );
    }
  }

  if (!ALLOWED_ASAR_ARCHIVE_FILES.has(safePath.value)) {
    return err(
      createAerisarError(
        'PACKAGING_FAILED',
        `File "${safePath.value}" is not in the Phase 0 ASAR allowlist`,
      ),
    );
  }

  return ok(safePath.value);
}

function buildEmbeddedPackageJson(version: string): Uint8Array {
  const payload = {
    name: 'aerisar-runtime',
    version,
    private: true,
    main: 'index.js',
    license: 'AGPL-3.0-only',
  };
  return Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, 'utf8');
}

async function buildStagedFixture(
  resolvedOut: string,
  entries: readonly AsarFixtureEntry[],
  manifestInput: Omit<ReleaseManifest, 'schemaVersion' | 'name' | 'license' | 'artifacts'>,
): Promise<Result<BuiltAsarFixture, AerisarError>> {
  const seen = new Set<string>();
  const validatedEntries: AsarFixtureEntry[] = [];
  for (const entry of entries) {
    const validPath = validateAsarArchiveEntryPath(entry.archivePath);
    if (!validPath.ok) {
      return validPath;
    }
    if (seen.has(validPath.value)) {
      return err(
        createAerisarError('PACKAGING_FAILED', `Duplicate ASAR entry "${validPath.value}"`),
      );
    }
    seen.add(validPath.value);
    validatedEntries.push({
      archivePath: validPath.value,
      content: entry.content,
    });
  }

  // Sort strictly by POSIX lexical order for cross-platform byte determinism.
  validatedEntries.sort((a, b) =>
    a.archivePath < b.archivePath ? -1 : a.archivePath > b.archivePath ? 1 : 0,
  );

  const streams: AsarFileStream[] = validatedEntries.map((entry) => {
    const buf = Buffer.from(entry.content);
    return {
      type: 'file',
      path: entry.archivePath,
      unpacked: false,
      stat: {
        mode: 0o644,
        size: buf.byteLength,
      },
      streamGenerator: () => Readable.from(buf),
    };
  });

  const asarPath = path.join(resolvedOut, 'app.asar');
  const packRes = await tryCatchAsync(
    () => createPackageFromStreams(asarPath, streams),
    (cause) =>
      createAerisarError('PACKAGING_FAILED', 'Failed to create app.asar archive', { cause }),
  );
  if (!packRes.ok) {
    return packRes;
  }

  const asarBytesRes = await tryCatchAsync(
    () => fs.readFile(asarPath),
    (cause) => createAerisarError('IO_FAILED', 'Failed to read generated app.asar', { cause }),
  );
  if (!asarBytesRes.ok) {
    return asarBytesRes;
  }

  const asarSha256 = computeSha256Hex(asarBytesRes.value);
  const asarByteLength = asarBytesRes.value.byteLength;

  const manifestRes = createReleaseManifest({
    ...manifestInput,
    artifacts: [
      {
        filename: 'app.asar',
        sha256: asarSha256,
        byteLength: asarByteLength,
      },
    ],
  });
  if (!manifestRes.ok) {
    return manifestRes;
  }

  const manifestPath = path.join(resolvedOut, 'manifest.json');
  const manifestJson = `${JSON.stringify(manifestRes.value, null, 2)}\n`;
  const writeManifestRes = await tryCatchAsync(
    () => fs.writeFile(manifestPath, manifestJson, { encoding: 'utf8', flag: 'wx' }),
    (cause) => createAerisarError('IO_FAILED', 'Failed to write release manifest.json', { cause }),
  );
  if (!writeManifestRes.ok) {
    return writeManifestRes;
  }

  const manifestSha256 = computeSha256Hex(Buffer.from(manifestJson, 'utf8'));
  const sumsRes = formatSha256Sums([
    { filename: 'app.asar', sha256: asarSha256 },
    { filename: 'manifest.json', sha256: manifestSha256 },
  ]);
  if (!sumsRes.ok) {
    return sumsRes;
  }

  const checksumsPath = path.join(resolvedOut, 'SHA256SUMS.txt');
  const writeSumsRes = await tryCatchAsync(
    () => fs.writeFile(checksumsPath, sumsRes.value, { encoding: 'utf8', flag: 'wx' }),
    (cause) => createAerisarError('IO_FAILED', 'Failed to write SHA256SUMS.txt', { cause }),
  );
  if (!writeSumsRes.ok) {
    return writeSumsRes;
  }

  const verified = await verifyAsarFixture(resolvedOut);
  if (!verified.ok) {
    return verified;
  }

  return ok({
    asarPath,
    manifestPath,
    checksumsPath,
    asarSha256,
    asarByteLength,
    manifest: manifestRes.value,
    archiveEntries: verified.value.archiveEntries,
  });
}

// This transaction is for isolated fixture output only, never the live Discord installation.
// Directory publication uses two renames when replacing an existing fixture. The previous
// directory remains recoverable until the verified replacement has been published.
const FIXTURE_OUTPUT_FILES: ReadonlySet<string> = new Set([
  'app.asar',
  'manifest.json',
  'SHA256SUMS.txt',
]);

function isMissingPath(cause: unknown): boolean {
  return typeof cause === 'object' && cause !== null && 'code' in cause && cause.code === 'ENOENT';
}

async function publishVerifiedFixture(
  stagedDir: string,
  outputDir: string,
  previousDir: string,
): Promise<Result<void, AerisarError>> {
  const guard = await resolveSafeOutputDirectory(outputDir);
  if (!guard.ok) {
    return guard;
  }
  if (guard.value !== outputDir) {
    return err(
      createAerisarError('PATH_TRAVERSAL_REJECTED', 'Output directory changed during build'),
    );
  }

  let previousEntries: string[] | null = null;
  try {
    previousEntries = await fs.readdir(outputDir);
  } catch (cause: unknown) {
    if (!isMissingPath(cause)) {
      return err(
        createAerisarError('IO_FAILED', 'Cannot inspect previous fixture output', { cause }),
      );
    }
  }

  if (previousEntries !== null) {
    if (previousEntries.some((name) => !FIXTURE_OUTPUT_FILES.has(name))) {
      return err(
        createAerisarError(
          'PATH_TRAVERSAL_REJECTED',
          'Output contains unrelated files; refusing replacement',
        ),
      );
    }
    if (previousEntries.length > 0) {
      const verifiedPrevious = await verifyAsarFixture(outputDir);
      if (!verifiedPrevious.ok) {
        return err(
          createAerisarError(
            'INTEGRITY_MISMATCH',
            'Existing output is not a verified fixture; refusing replacement',
          ),
        );
      }
    }
    const saved = await tryCatchAsync(
      () => fs.rename(outputDir, previousDir),
      (cause) => createAerisarError('IO_FAILED', 'Could not preserve previous fixture', { cause }),
    );
    if (!saved.ok) {
      return saved;
    }
  }

  const published = await tryCatchAsync(
    () => fs.rename(stagedDir, outputDir),
    (cause) => createAerisarError('IO_FAILED', 'Could not publish verified fixture', { cause }),
  );
  if (!published.ok && previousEntries !== null) {
    const restored = await tryCatchAsync(
      () => fs.rename(previousDir, outputDir),
      (cause) =>
        createAerisarError(
          'IO_FAILED',
          'Fixture rollback failed; previous output retained in transaction directory',
          {
            cause,
            recoverable: false,
          },
        ),
    );
    if (!restored.ok) {
      return restored;
    }
  }
  return published;
}

export async function buildAsarFixtureFromEntries(
  outputDir: string,
  entries: readonly AsarFixtureEntry[],
  manifestInput: Omit<ReleaseManifest, 'schemaVersion' | 'name' | 'license' | 'artifacts'>,
): Promise<Result<BuiltAsarFixture, AerisarError>> {
  const guarded = await resolveSafeOutputDirectory(outputDir);
  if (!guarded.ok) {
    return guarded;
  }
  const target = guarded.value;
  const transactionDir = `${target}.aerisar-build`;
  const stagedDir = path.join(transactionDir, 'next');
  const previousDir = path.join(transactionDir, 'previous');

  // mkdir without recursive is an exclusive build lock. A surviving lock is never
  // removed automatically because it may contain the only previous valid fixture.
  const acquired = await tryCatchAsync(
    async () => {
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.mkdir(transactionDir, { mode: 0o700 });
    },
    (cause) =>
      createAerisarError('IO_FAILED', 'Cannot acquire fixture build transaction', { cause }),
  );
  if (!acquired.ok) {
    return acquired;
  }

  const transaction = await tryCatchAsync(
    async (): Promise<Result<BuiltAsarFixture, AerisarError>> => {
      await fs.mkdir(stagedDir, { mode: 0o700 });
      const staged = await buildStagedFixture(stagedDir, entries, manifestInput);
      if (!staged.ok) {
        return staged;
      }
      const published = await publishVerifiedFixture(stagedDir, target, previousDir);
      if (!published.ok) {
        return published;
      }
      return ok({
        ...staged.value,
        asarPath: path.join(target, 'app.asar'),
        manifestPath: path.join(target, 'manifest.json'),
        checksumsPath: path.join(target, 'SHA256SUMS.txt'),
      });
    },
    (cause) =>
      createAerisarError('IO_FAILED', 'Fixture transaction failed', { cause, recoverable: false }),
  );
  const result = transaction.ok ? transaction.value : transaction;
  if (!result.ok && !result.error.recoverable) {
    return result;
  }

  const cleaned = await tryCatchAsync(
    () => fs.rm(transactionDir, { recursive: true, force: true }),
    (cause) =>
      createAerisarError(
        'IO_FAILED',
        'Fixture transaction cleanup failed; inspect output before retrying',
        { cause },
      ),
  );
  return cleaned.ok ? result : cleaned;
}

export async function buildAsarFixture(
  options: BuildAsarFixtureOptions,
): Promise<Result<BuiltAsarFixture, AerisarError>> {
  const supportedHosts = options.supportedDiscordHosts ?? ['1.0.9271'];
  const supportedElectronRange = options.supportedElectronRange ?? '>=33.0.0';

  const embeddedManifest = createReleaseManifest({
    version: options.version,
    channel: options.channel,
    commitSha: options.commitSha,
    supportedPlatforms: SUPPORTED_PLATFORMS,
    supportedDiscordHosts: supportedHosts,
    supportedElectronRange,
    artifacts: [],
  });
  if (!embeddedManifest.ok) {
    return embeddedManifest;
  }

  const entries: AsarFixtureEntry[] = [
    { archivePath: 'package.json', content: buildEmbeddedPackageJson(options.version) },
    { archivePath: 'index.js', content: options.bundleCode },
    { archivePath: 'LICENSE', content: options.licenseText },
    { archivePath: 'NOTICE', content: options.noticeText },
    { archivePath: 'CREDITS.md', content: options.creditsText },
    {
      archivePath: 'aerisar-manifest.json',
      content: Buffer.from(`${JSON.stringify(embeddedManifest.value, null, 2)}\n`, 'utf8'),
    },
  ];

  const assets = options.runtimeAssets;
  if (assets !== undefined) {
    entries.push(
      ...RUNTIME_ASSET_FILES.map((name) => ({ archivePath: name, content: assets[name] })),
    );
  }

  return buildAsarFixtureFromEntries(options.outputDir, entries, {
    version: options.version,
    channel: options.channel,
    commitSha: options.commitSha,
    supportedPlatforms: SUPPORTED_PLATFORMS,
    supportedDiscordHosts: supportedHosts,
    supportedElectronRange,
  });
}

export interface VerifiedAsarFixture {
  readonly manifest: ReleaseManifest;
  readonly archiveEntries: readonly string[];
}

export async function verifyAsarFixture(
  outputDir: string,
): Promise<Result<VerifiedAsarFixture, AerisarError>> {
  const guard = await resolveSafeOutputDirectory(outputDir);
  if (!guard.ok) {
    return guard;
  }
  const resolvedOut = guard.value;
  const checksumsPath = path.join(resolvedOut, 'SHA256SUMS.txt');
  const manifestPath = path.join(resolvedOut, 'manifest.json');
  const asarPath = path.join(resolvedOut, 'app.asar');

  const sumsContentRes = await tryCatchAsync(
    () => fs.readFile(checksumsPath, 'utf8'),
    (cause) => createAerisarError('INTEGRITY_MISMATCH', 'Failed to read SHA256SUMS.txt', { cause }),
  );
  if (!sumsContentRes.ok) {
    return sumsContentRes;
  }

  const checksumVerify = await verifySha256SumsInDirectory(resolvedOut, sumsContentRes.value);
  if (!checksumVerify.ok) {
    return checksumVerify;
  }

  const manifestContentRes = await tryCatchAsync(
    () => fs.readFile(manifestPath, 'utf8'),
    (cause) => createAerisarError('INTEGRITY_MISMATCH', 'Failed to read manifest.json', { cause }),
  );
  if (!manifestContentRes.ok) {
    return manifestContentRes;
  }

  const parsedManifestJson = tryCatch(
    (): unknown => JSON.parse(manifestContentRes.value),
    (cause) =>
      createAerisarError('SCHEMA_VALIDATION_FAILED', 'Invalid manifest.json JSON', { cause }),
  );
  if (!parsedManifestJson.ok) {
    return parsedManifestJson;
  }

  const validManifest = validateReleaseManifest(parsedManifestJson.value);
  if (!validManifest.ok) {
    return validManifest;
  }

  const asarChecksumEntry = checksumVerify.value.find((entry) => entry.filename === 'app.asar');
  const manifestChecksumEntry = checksumVerify.value.find(
    (entry) => entry.filename === 'manifest.json',
  );
  const asarManifestEntry = validManifest.value.artifacts.find(
    (artifact) => artifact.filename === 'app.asar',
  );
  if (
    asarChecksumEntry === undefined ||
    manifestChecksumEntry === undefined ||
    asarManifestEntry === undefined
  ) {
    return err(
      createAerisarError(
        'INTEGRITY_MISMATCH',
        'SHA256SUMS.txt must cover app.asar and manifest.json, and manifest.json must record app.asar',
      ),
    );
  }
  if (validManifest.value.artifacts.length !== 1) {
    return err(
      createAerisarError(
        'INTEGRITY_MISMATCH',
        'Release manifest.json contains unexpected extra artifact entries',
      ),
    );
  }
  if (asarManifestEntry.sha256 !== asarChecksumEntry.sha256) {
    return err(
      createAerisarError(
        'INTEGRITY_MISMATCH',
        'manifest.json app.asar sha256 disagrees with SHA256SUMS.txt',
      ),
    );
  }
  const asarReadRes = await tryCatchAsync(
    () => fs.readFile(asarPath),
    (cause) => createAerisarError('INTEGRITY_MISMATCH', 'Failed to read app.asar', { cause }),
  );
  if (!asarReadRes.ok) {
    return asarReadRes;
  }
  const actualAsarSha256 = computeSha256Hex(asarReadRes.value);
  if (actualAsarSha256 !== asarManifestEntry.sha256) {
    return err(
      createAerisarError(
        'INTEGRITY_MISMATCH',
        'manifest.json app.asar sha256 disagrees with archive contents on disk',
      ),
    );
  }
  if (asarReadRes.value.byteLength !== asarManifestEntry.byteLength) {
    return err(
      createAerisarError(
        'INTEGRITY_MISMATCH',
        'manifest.json app.asar byteLength disagrees with archive size on disk',
      ),
    );
  }

  const listedRes = tryCatch(
    () => {
      uncache(asarPath);
      const entries = listPackage(asarPath, { isPack: false }).map((entry) =>
        entry.replace(/\\/g, '/'),
      );
      const pkgBytes = extractFile(asarPath, 'package.json');
      const indexBytes = extractFile(asarPath, 'index.js');
      const embeddedManifestBytes = extractFile(asarPath, 'aerisar-manifest.json');
      const licenseBytes = extractFile(asarPath, 'LICENSE');
      const noticeBytes = extractFile(asarPath, 'NOTICE');
      const creditsBytes = extractFile(asarPath, 'CREDITS.md');
      return {
        entries,
        pkgBytes,
        indexBytes,
        embeddedManifestBytes,
        licenseBytes,
        noticeBytes,
        creditsBytes,
      };
    },
    (cause) =>
      createAerisarError('PACKAGING_FAILED', 'Failed to inspect app.asar contents', { cause }),
  );
  if (!listedRes.ok) {
    return listedRes;
  }

  const entrySet = new Set<string>();
  for (const rawEntry of listedRes.value.entries) {
    const cleanEntry = rawEntry.replace(/^\/+/, '');
    const check = validateAsarArchiveEntryPath(cleanEntry);
    if (!check.ok) {
      return check;
    }
    entrySet.add(check.value);
  }

  const required = RUNTIME_ASSET_FILES.some((name) => entrySet.has(name))
    ? ALLOWED_ASAR_ARCHIVE_FILES
    : BASE_ARCHIVE_FILES;
  for (const requiredEntry of required) {
    if (!entrySet.has(requiredEntry)) {
      return err(
        createAerisarError(
          'PACKAGING_FAILED',
          `app.asar is missing required archive entry "${requiredEntry}"`,
          { metadata: { missingEntry: requiredEntry } },
        ),
      );
    }
  }

  if (
    listedRes.value.licenseBytes.byteLength === 0 ||
    listedRes.value.noticeBytes.byteLength === 0 ||
    listedRes.value.creditsBytes.byteLength === 0
  ) {
    return err(
      createAerisarError(
        'PACKAGING_FAILED',
        'app.asar legal/attribution files (LICENSE, NOTICE, CREDITS.md) must be non-empty',
      ),
    );
  }

  const embeddedPkgRes = tryCatch(
    (): unknown => JSON.parse(listedRes.value.pkgBytes.toString('utf8')),
    (cause) =>
      createAerisarError('PACKAGING_FAILED', 'Invalid package.json inside app.asar', { cause }),
  );
  if (!embeddedPkgRes.ok) {
    return embeddedPkgRes;
  }

  const embeddedPkg = embeddedPkgRes.value;
  if (
    typeof embeddedPkg !== 'object' ||
    embeddedPkg === null ||
    !('main' in embeddedPkg) ||
    embeddedPkg.main !== 'index.js' ||
    !('license' in embeddedPkg) ||
    embeddedPkg.license !== 'AGPL-3.0-only'
  ) {
    return err(
      createAerisarError(
        'PACKAGING_FAILED',
        'app.asar package.json must declare main: "index.js" and license: "AGPL-3.0-only"',
      ),
    );
  }

  if (listedRes.value.indexBytes.byteLength === 0) {
    return err(createAerisarError('PACKAGING_FAILED', 'app.asar index.js bundle is empty'));
  }

  const embeddedManifestJson = tryCatch(
    (): unknown => JSON.parse(listedRes.value.embeddedManifestBytes.toString('utf8')),
    (cause) =>
      createAerisarError('PACKAGING_FAILED', 'Invalid aerisar-manifest.json inside app.asar', {
        cause,
      }),
  );
  if (!embeddedManifestJson.ok) {
    return embeddedManifestJson;
  }

  const validEmbedded = validateReleaseManifest(embeddedManifestJson.value);
  if (!validEmbedded.ok) {
    return validEmbedded;
  }

  const platformsMatch =
    validEmbedded.value.supportedPlatforms.length ===
      validManifest.value.supportedPlatforms.length &&
    validEmbedded.value.supportedPlatforms.every(
      (plat, i) => plat === validManifest.value.supportedPlatforms[i],
    );
  const hostsMatch =
    validEmbedded.value.supportedDiscordHosts.length ===
      validManifest.value.supportedDiscordHosts.length &&
    validEmbedded.value.supportedDiscordHosts.every(
      (host, i) => host === validManifest.value.supportedDiscordHosts[i],
    );

  if (
    validEmbedded.value.version !== validManifest.value.version ||
    validEmbedded.value.channel !== validManifest.value.channel ||
    validEmbedded.value.commitSha !== validManifest.value.commitSha ||
    validEmbedded.value.supportedElectronRange !== validManifest.value.supportedElectronRange ||
    validEmbedded.value.artifacts.length !== 0 ||
    !platformsMatch ||
    !hostsMatch
  ) {
    return err(
      createAerisarError(
        'INTEGRITY_MISMATCH',
        'Embedded aerisar-manifest.json metadata disagrees with release manifest.json',
      ),
    );
  }

  return ok({
    manifest: validManifest.value,
    archiveEntries: listedRes.value.entries,
  });
}
