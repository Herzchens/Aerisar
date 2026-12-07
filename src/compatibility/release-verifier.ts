import fs from 'node:fs/promises';
import path from 'node:path';
import { createAerisarError, type AerisarError } from '../contracts/errors.ts';
import { err, ok, tryCatch, tryCatchAsync, type Result } from '../contracts/result.ts';
import { computeSha256Hex, verifySha256SumsInDirectory } from '../packaging/checksums.ts';
import { validateReleaseManifest, type ReleaseManifest } from '../packaging/manifest.ts';
import { extractAsarEntryBytes, readAsarIndex } from './asar-reader.ts';

import { RUNTIME_ASSET_FILES } from '../packaging/asar-packager.ts';

const REQUIRED_ASAR_ENTRIES: readonly string[] = [
  'CREDITS.md',
  'LICENSE',
  'NOTICE',
  'aerisar-manifest.json',
  'index.js',
  'package.json',
];

export interface VerifiedReleaseDirectory {
  readonly manifest: ReleaseManifest;
  readonly archiveEntries: readonly string[];
}

/**
 * Pure-Node verification of a packaged Aerisar release directory (`app.asar`, `manifest.json`,
 * `SHA256SUMS.txt`) without requiring `@electron/asar` in the CJS runtime bundle.
 */
export async function verifyReleaseDirectory(
  releaseDir: string,
): Promise<Result<VerifiedReleaseDirectory, AerisarError>> {
  const resolvedOut = path.resolve(releaseDir);
  const checksumsPath = path.join(resolvedOut, 'SHA256SUMS.txt');
  const manifestPath = path.join(resolvedOut, 'manifest.json');
  const asarPath = path.join(resolvedOut, 'app.asar');

  const sumsRes = await tryCatchAsync(
    () => fs.readFile(checksumsPath, 'utf8'),
    (cause) => createAerisarError('INTEGRITY_MISMATCH', 'Failed to read SHA256SUMS.txt', { cause }),
  );
  if (!sumsRes.ok) {
    return sumsRes;
  }

  const verifiedSums = await verifySha256SumsInDirectory(resolvedOut, sumsRes.value);
  if (!verifiedSums.ok) {
    return verifiedSums;
  }

  const manifestRead = await tryCatchAsync(
    () => fs.readFile(manifestPath, 'utf8'),
    (cause) => createAerisarError('INTEGRITY_MISMATCH', 'Failed to read manifest.json', { cause }),
  );
  if (!manifestRead.ok) {
    return manifestRead;
  }

  const parsedManifestJson = tryCatch(
    (): unknown => JSON.parse(manifestRead.value),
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

  const asarSum = verifiedSums.value.find((e) => e.filename === 'app.asar');
  const manifestSum = verifiedSums.value.find((e) => e.filename === 'manifest.json');
  const asarArtifact = validManifest.value.artifacts.find((a) => a.filename === 'app.asar');
  if (
    asarSum === undefined ||
    manifestSum === undefined ||
    asarArtifact === undefined ||
    validManifest.value.artifacts.length !== 1
  ) {
    return err(
      createAerisarError(
        'INTEGRITY_MISMATCH',
        'Release directory checksums or manifest artifact entries are incomplete',
      ),
    );
  }

  if (asarArtifact.sha256 !== asarSum.sha256) {
    return err(
      createAerisarError(
        'INTEGRITY_MISMATCH',
        'manifest.json app.asar sha256 disagrees with SHA256SUMS.txt',
      ),
    );
  }

  const asarBytes = await tryCatchAsync(
    () => fs.readFile(asarPath),
    (cause) => createAerisarError('INTEGRITY_MISMATCH', 'Failed to read app.asar', { cause }),
  );
  if (!asarBytes.ok) {
    return asarBytes;
  }
  if (
    computeSha256Hex(asarBytes.value) !== asarArtifact.sha256 ||
    asarBytes.value.byteLength !== asarArtifact.byteLength
  ) {
    return err(
      createAerisarError(
        'INTEGRITY_MISMATCH',
        'app.asar bytes disagree with release manifest.json',
      ),
    );
  }

  const indexRes = await readAsarIndex(asarPath);
  if (!indexRes.ok) {
    return indexRes;
  }

  const hasRuntimeAssets = RUNTIME_ASSET_FILES.some((name) => indexRes.value.byPath.has(name));
  const requiredEntries = hasRuntimeAssets
    ? [...REQUIRED_ASAR_ENTRIES, ...RUNTIME_ASSET_FILES]
    : REQUIRED_ASAR_ENTRIES;
  for (const required of requiredEntries) {
    if (!indexRes.value.byPath.has(required)) {
      return err(
        createAerisarError(
          'PACKAGING_FAILED',
          `app.asar is missing required archive entry "${required}"`,
        ),
      );
    }
  }
  if (indexRes.value.entries.length !== requiredEntries.length) {
    return err(
      createAerisarError('PACKAGING_FAILED', 'app.asar contains unexpected extra archive entries'),
    );
  }

  for (const legal of ['LICENSE', 'NOTICE', 'CREDITS.md', 'index.js'] as const) {
    const meta = indexRes.value.byPath.get(legal);
    if (meta === undefined || meta.size === 0) {
      return err(
        createAerisarError('PACKAGING_FAILED', `app.asar entry "${legal}" must be non-empty`),
      );
    }
  }

  const pkgBytes = await extractAsarEntryBytes(asarPath, 'package.json', { maxBytes: 64 * 1024 });
  if (!pkgBytes.ok) {
    return pkgBytes;
  }
  const pkgParsed = tryCatch(
    (): unknown => JSON.parse(pkgBytes.value.toString('utf8')),
    (cause) => createAerisarError('PACKAGING_FAILED', 'Invalid embedded package.json', { cause }),
  );
  if (!pkgParsed.ok) {
    return pkgParsed;
  }
  const pkg = pkgParsed.value;
  if (
    typeof pkg !== 'object' ||
    pkg === null ||
    !('main' in pkg) ||
    pkg.main !== 'index.js' ||
    !('license' in pkg) ||
    pkg.license !== 'AGPL-3.0-only'
  ) {
    return err(
      createAerisarError(
        'PACKAGING_FAILED',
        'Embedded package.json must declare main: "index.js" and license: "AGPL-3.0-only"',
      ),
    );
  }

  const embeddedManifestBytes = await extractAsarEntryBytes(asarPath, 'aerisar-manifest.json', {
    maxBytes: 128 * 1024,
  });
  if (!embeddedManifestBytes.ok) {
    return embeddedManifestBytes;
  }
  const embeddedManifestJson = tryCatch(
    (): unknown => JSON.parse(embeddedManifestBytes.value.toString('utf8')),
    (cause) =>
      createAerisarError('PACKAGING_FAILED', 'Invalid embedded aerisar-manifest.json', { cause }),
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
        'Embedded aerisar-manifest.json disagrees with release manifest.json',
      ),
    );
  }

  return ok({
    manifest: validManifest.value,
    archiveEntries: indexRes.value.entries.map((e) => `/${e.path}`),
  });
}
