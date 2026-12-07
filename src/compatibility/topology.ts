import fs from 'node:fs/promises';
import path from 'node:path';
import { createAerisarError, type AerisarError } from '../contracts/errors.ts';
import { assertSafeJsonStructure, isPlainObject } from '../contracts/ipc.ts';
import { err, ok, tryCatchAsync, type Result } from '../contracts/result.ts';
import {
  RELEASE_CHANNEL_KINDS,
  type HostTopologyKind,
  type ReleaseChannelKind,
  type SupportedPlatform,
} from '../contracts/runtime.ts';
import { validateReleaseManifest, type ReleaseManifest } from '../packaging/manifest.ts';
import {
  extractAsarEntryBytes,
  extractAsarEntryBytesSync,
  getRawFs,
  readAsarIndex,
  readAsarIndexSync,
  type AsarArchiveIndex,
  type RawFsModule,
} from './asar-reader.ts';
import { assertNoSymlinkFileInside } from './path-guards.ts';

export type AsarRoleKind =
  | 'stock'
  | 'vencord-wrapper'
  | 'aerisar'
  | 'openasar'
  | 'betterdiscord'
  | 'unknown'
  | 'corrupt';

export interface AsarClassification {
  readonly kind: AsarRoleKind;
  readonly mainEntry: string | null;
  readonly packageName: string | null;
  readonly electronVersionHint: string | null;
  readonly aerisarManifest: ReleaseManifest | null;
  readonly entryCount: number;
  readonly reason: string;
}

export type StockBackupStatus = 'present-valid' | 'missing' | 'invalid-or-recursive';

export interface TopologyInspection {
  readonly resourcesDir: string;
  readonly platform: SupportedPlatform;
  readonly topology: HostTopologyKind;
  readonly targetRelativeFile: 'app.asar' | '_app.asar' | null;
  readonly stockSourceRelativeFile: string | null;
  readonly migrationBackupRelativeFile: string | null;
  readonly vencordDetected: boolean;
  readonly stockBackupStatus: StockBackupStatus;
  readonly hostVersion: string | null;
  readonly releaseChannel: ReleaseChannelKind;
  readonly electronVersionHint: string | null;
  readonly aerisarManifest: ReleaseManifest | null;
  readonly bootstrapManifestModules: readonly string[];
  readonly appAsar: AsarClassification | null;
  readonly underscoreAppAsar: AsarClassification | null;
  readonly stockBackupAsar: AsarClassification | null;
  readonly macosShipItDetected: boolean;
  readonly reasons: readonly string[];
}

export const STOCK_BACKUP_FILENAME = 'aerisar-stock.asar';

const OPENASAR_BACKUP_CANDIDATES = [
  STOCK_BACKUP_FILENAME,
  'app.asar.backup',
  'app.asar.bak',
  '_app.asar.backup',
  '_app.asar.bak',
] as const;

const VENCORD_LOADER_RE =
  /require\s*\(\s*["'`][^"'`\r\n]*(?:patcher(?:\.js)?|vencord|equicord)[^"'`\r\n]*["'`]\s*\)/i;
const BETTERDISCORD_MARKER_RE = /betterdiscord|bd-asar|asar\.original/i;
const HOST_DIR_VERSION_RE = /(?:^|[/\\])(?:fixture-)?app-([0-9]+\.[0-9]+\.[0-9]+)(?:[/\\]|$)/i;
const ELECTRON_VER_RE = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/;
const HOST_VER_RE = /^[0-9]+\.[0-9]+\.[0-9]+$/;

const CHANNEL_LOOKUP: ReadonlyMap<string, ReleaseChannelKind> = new Map(
  RELEASE_CHANNEL_KINDS.map((c) => [c, c]),
);

function getErrCode(cause: unknown): string {
  return typeof cause === 'object' && cause !== null && 'code' in cause
    ? String((cause as { code: unknown }).code)
    : '';
}

async function fileExistsNoSymlink(
  baseDir: string,
  relPath: string,
  rawFs: RawFsModule,
): Promise<Result<boolean, AerisarError>> {
  const safeRes = await assertNoSymlinkFileInside(baseDir, relPath);
  if (!safeRes.ok) {
    return safeRes;
  }
  try {
    const st = await rawFs.promises.lstat(safeRes.value);
    if (st.isSymbolicLink()) {
      return err(
        createAerisarError('PATH_TRAVERSAL_REJECTED', `Refusing symlink file "${relPath}"`),
      );
    }
    return ok(st.isFile());
  } catch (cause: unknown) {
    if (getErrCode(cause) === 'ENOENT') {
      return ok(false);
    }
    return err(createAerisarError('IO_FAILED', `Failed to stat "${relPath}"`, { cause }));
  }
}

function parseJsonSafe(rawText: string): Result<unknown, AerisarError> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (cause: unknown) {
    return err(createAerisarError('INTEGRITY_MISMATCH', 'Corrupt JSON metadata', { cause }));
  }
  return assertSafeJsonStructure(parsed);
}

function classifyAsarWithData(
  index: AsarArchiveIndex,
  pkgBytesRes: Result<Buffer, AerisarError>,
  manifestBytesRes: Result<Buffer, AerisarError> | null,
  smallIndexBytesRes: Result<Buffer, AerisarError> | null,
): AsarClassification {
  if (!pkgBytesRes.ok) {
    return {
      kind: 'corrupt',
      mainEntry: null,
      packageName: null,
      electronVersionHint: null,
      aerisarManifest: null,
      entryCount: index.entries.length,
      reason: pkgBytesRes.error.message,
    };
  }

  const pkgParsed = parseJsonSafe(pkgBytesRes.value.toString('utf8'));
  if (!pkgParsed.ok || !isPlainObject(pkgParsed.value)) {
    return {
      kind: 'corrupt',
      mainEntry: null,
      packageName: null,
      electronVersionHint: null,
      aerisarManifest: null,
      entryCount: index.entries.length,
      reason: 'ASAR package.json is not a valid JSON object',
    };
  }

  const pkg = pkgParsed.value;
  const packageName = typeof pkg['name'] === 'string' ? pkg['name'] : null;
  const mainEntry = typeof pkg['main'] === 'string' ? pkg['main'] : null;
  const license = typeof pkg['license'] === 'string' ? pkg['license'] : null;
  const description = typeof pkg['description'] === 'string' ? pkg['description'] : '';
  const productName = typeof pkg['productName'] === 'string' ? pkg['productName'] : '';
  const homepage = typeof pkg['homepage'] === 'string' ? pkg['homepage'] : '';
  const repoRaw = pkg['repository'];
  const repoText =
    typeof repoRaw === 'string'
      ? repoRaw
      : isPlainObject(repoRaw) && typeof repoRaw['url'] === 'string'
        ? repoRaw['url']
        : '';

  let electronVersionHint: string | null = null;
  const devDeps = pkg['devDependencies'];
  if (isPlainObject(devDeps) && typeof devDeps['electron'] === 'string') {
    const cleanElectron = devDeps['electron'].replace(/^[~^=]/, '');
    if (ELECTRON_VER_RE.test(cleanElectron)) {
      electronVersionHint = cleanElectron;
    }
  }

  // 1. Aerisar runtime package detection
  if (index.byPath.has('aerisar-manifest.json')) {
    if (
      packageName !== 'aerisar-runtime' ||
      mainEntry !== 'index.js' ||
      license !== 'AGPL-3.0-only' ||
      !index.byPath.has('index.js') ||
      manifestBytesRes === null
    ) {
      return {
        kind: 'corrupt',
        mainEntry,
        packageName,
        electronVersionHint,
        aerisarManifest: null,
        entryCount: index.entries.length,
        reason: 'Aerisar archive metadata fails package.json contract',
      };
    }

    if (!manifestBytesRes.ok) {
      return {
        kind: 'corrupt',
        mainEntry,
        packageName,
        electronVersionHint,
        aerisarManifest: null,
        entryCount: index.entries.length,
        reason: manifestBytesRes.error.message,
      };
    }

    const manifestJson = parseJsonSafe(manifestBytesRes.value.toString('utf8'));
    if (!manifestJson.ok) {
      return {
        kind: 'corrupt',
        mainEntry,
        packageName,
        electronVersionHint,
        aerisarManifest: null,
        entryCount: index.entries.length,
        reason: 'Corrupt embedded aerisar-manifest.json',
      };
    }

    const validatedManifest = validateReleaseManifest(manifestJson.value);
    if (!validatedManifest.ok) {
      return {
        kind: 'corrupt',
        mainEntry,
        packageName,
        electronVersionHint,
        aerisarManifest: null,
        entryCount: index.entries.length,
        reason: validatedManifest.error.message,
      };
    }

    return {
      kind: 'aerisar',
      mainEntry,
      packageName,
      electronVersionHint,
      aerisarManifest: validatedManifest.value,
      entryCount: index.entries.length,
      reason: 'Recognized verified Aerisar ASAR archive',
    };
  }

  // 2. BetterDiscord marker detection (explicitly refused as unknown/unverified)
  const smallIndexText =
    smallIndexBytesRes !== null && smallIndexBytesRes.ok
      ? smallIndexBytesRes.value.toString('utf8')
      : '';

  if (
    BETTERDISCORD_MARKER_RE.test(packageName ?? '') ||
    BETTERDISCORD_MARKER_RE.test(description) ||
    BETTERDISCORD_MARKER_RE.test(smallIndexText)
  ) {
    return {
      kind: 'betterdiscord',
      mainEntry,
      packageName,
      electronVersionHint,
      aerisarManifest: null,
      entryCount: index.entries.length,
      reason: 'Detected BetterDiscord marker; unsupported without separate verification',
    };
  }

  // 3. OpenAsar detection
  const openasarPackageMarker =
    packageName?.toLowerCase() === 'openasar' ||
    productName.toLowerCase() === 'openasar' ||
    /openasar/i.test(homepage) ||
    /openasar/i.test(repoText) ||
    /openasar/i.test(description) ||
    /openasar/i.test(smallIndexText);
  const openasarLayoutMarker =
    index.byPath.has('oa.js') ||
    (index.byPath.has('src/index.js') && index.byPath.has('src/updater/index.js'));

  if (openasarPackageMarker || openasarLayoutMarker) {
    return {
      kind: 'openasar',
      mainEntry,
      packageName,
      electronVersionHint,
      aerisarManifest: null,
      entryCount: index.entries.length,
      reason: 'Recognized OpenAsar installation archive',
    };
  }

  // 4. Vencord (or compatible _app.asar chain wrapper) detection
  if (
    mainEntry === 'index.js' &&
    !index.byPath.has('bundle.js') &&
    index.byPath.has('index.js') &&
    VENCORD_LOADER_RE.test(smallIndexText)
  ) {
    return {
      kind: 'vencord-wrapper',
      mainEntry,
      packageName,
      electronVersionHint,
      aerisarManifest: null,
      entryCount: index.entries.length,
      reason: 'Recognized Vencord app.asar wrapper delegating to _app.asar',
    };
  }

  // 5. Official Discord stock bootstrapper detection
  if (
    packageName === 'discord' &&
    mainEntry === 'bundle.js' &&
    index.byPath.has('bundle.js') &&
    !index.byPath.has('index.js')
  ) {
    return {
      kind: 'stock',
      mainEntry,
      packageName,
      electronVersionHint,
      aerisarManifest: null,
      entryCount: index.entries.length,
      reason: 'Recognized stock Discord bootstrapper ASAR',
    };
  }

  return {
    kind: 'unknown',
    mainEntry,
    packageName,
    electronVersionHint,
    aerisarManifest: null,
    entryCount: index.entries.length,
    reason: 'Unrecognized ASAR archive layout or package contract',
  };
}

export async function classifyAsarFile(
  asarPath: string,
  rawFs: RawFsModule = getRawFs(),
): Promise<AsarClassification> {
  const indexRes = await readAsarIndex(asarPath, rawFs);
  if (!indexRes.ok) {
    return {
      kind: 'corrupt',
      mainEntry: null,
      packageName: null,
      electronVersionHint: null,
      aerisarManifest: null,
      entryCount: 0,
      reason: indexRes.error.message,
    };
  }

  const index = indexRes.value;
  if (!index.byPath.has('package.json')) {
    return {
      kind: 'corrupt',
      mainEntry: null,
      packageName: null,
      electronVersionHint: null,
      aerisarManifest: null,
      entryCount: index.entries.length,
      reason: 'ASAR archive is missing package.json',
    };
  }

  const pkgBytesRes = await extractAsarEntryBytes(asarPath, 'package.json', {
    maxBytes: 256 * 1024,
    rawFs,
  });
  const manifestBytesRes = index.byPath.has('aerisar-manifest.json')
    ? await extractAsarEntryBytes(asarPath, 'aerisar-manifest.json', {
        maxBytes: 256 * 1024,
        rawFs,
      })
    : null;
  const idxMeta = index.byPath.get('index.js');
  const smallIndexBytesRes =
    idxMeta !== undefined && idxMeta.size <= 32 * 1024
      ? await extractAsarEntryBytes(asarPath, 'index.js', { maxBytes: 32 * 1024, rawFs })
      : null;

  return classifyAsarWithData(index, pkgBytesRes, manifestBytesRes, smallIndexBytesRes);
}

export function classifyAsarFileSync(
  asarPath: string,
  rawFs: RawFsModule = getRawFs(),
): AsarClassification {
  const indexRes = readAsarIndexSync(asarPath, rawFs);
  if (!indexRes.ok) {
    return {
      kind: 'corrupt',
      mainEntry: null,
      packageName: null,
      electronVersionHint: null,
      aerisarManifest: null,
      entryCount: 0,
      reason: indexRes.error.message,
    };
  }

  const index = indexRes.value;
  if (!index.byPath.has('package.json')) {
    return {
      kind: 'corrupt',
      mainEntry: null,
      packageName: null,
      electronVersionHint: null,
      aerisarManifest: null,
      entryCount: index.entries.length,
      reason: 'ASAR archive is missing package.json',
    };
  }

  const pkgBytesRes = extractAsarEntryBytesSync(asarPath, 'package.json', {
    maxBytes: 256 * 1024,
    rawFs,
  });
  const manifestBytesRes = index.byPath.has('aerisar-manifest.json')
    ? extractAsarEntryBytesSync(asarPath, 'aerisar-manifest.json', {
        maxBytes: 256 * 1024,
        rawFs,
      })
    : null;
  const idxMeta = index.byPath.get('index.js');
  const smallIndexBytesRes =
    idxMeta !== undefined && idxMeta.size <= 32 * 1024
      ? extractAsarEntryBytesSync(asarPath, 'index.js', { maxBytes: 32 * 1024, rawFs })
      : null;

  return classifyAsarWithData(index, pkgBytesRes, manifestBytesRes, smallIndexBytesRes);
}

export interface InspectTopologyOptions {
  readonly platform?: SupportedPlatform;
  readonly rawFs?: RawFsModule;
}

export async function inspectInstallationTopology(
  resourcesDir: string,
  options: InspectTopologyOptions = {},
): Promise<Result<TopologyInspection, AerisarError>> {
  const rawFs = options.rawFs ?? getRawFs();
  const platform: SupportedPlatform =
    options.platform ??
    (process.platform === 'win32' || process.platform === 'linux' || process.platform === 'darwin'
      ? process.platform
      : 'win32');

  if (resourcesDir.includes('\0')) {
    return err(createAerisarError('PATH_TRAVERSAL_REJECTED', 'Invalid NUL byte in resourcesDir'));
  }

  const resolvedResources = path.resolve(resourcesDir);
  const dirStatRes = await tryCatchAsync(
    () => rawFs.promises.lstat(resolvedResources),
    (cause) =>
      createAerisarError('IO_FAILED', 'Failed to inspect Discord resources directory', { cause }),
  );
  if (!dirStatRes.ok) {
    return dirStatRes;
  }
  if (dirStatRes.value.isSymbolicLink()) {
    return err(
      createAerisarError(
        'PATH_TRAVERSAL_REJECTED',
        'Refusing symlinked Discord resources directory',
      ),
    );
  }
  if (!dirStatRes.value.isDirectory()) {
    return err(createAerisarError('INVALID_INPUT', 'resourcesDir is not a directory'));
  }

  const reasons: string[] = [];
  let hostVersion: string | null = null;
  let releaseChannel: ReleaseChannelKind = 'unknown';

  const dirMatch = HOST_DIR_VERSION_RE.exec(resolvedResources);
  if (dirMatch !== null && dirMatch[1] !== undefined) {
    hostVersion = dirMatch[1];
  }

  const buildInfoExists = await fileExistsNoSymlink(resolvedResources, 'build_info.json', rawFs);
  if (!buildInfoExists.ok) {
    return buildInfoExists;
  }
  if (buildInfoExists.value) {
    const buildInfoText = await tryCatchAsync(
      () => fs.readFile(path.join(resolvedResources, 'build_info.json'), 'utf8'),
      (cause) => createAerisarError('IO_FAILED', 'Failed to read build_info.json', { cause }),
    );
    if (buildInfoText.ok) {
      const parsedBuildInfo = parseJsonSafe(buildInfoText.value);
      if (parsedBuildInfo.ok && isPlainObject(parsedBuildInfo.value)) {
        const ver = parsedBuildInfo.value['version'];
        if (typeof ver === 'string' && HOST_VER_RE.test(ver)) {
          hostVersion = ver;
        }
        const ch = parsedBuildInfo.value['releaseChannel'];
        if (typeof ch === 'string') {
          releaseChannel = CHANNEL_LOOKUP.get(ch.toLowerCase()) ?? 'unknown';
        }
      } else {
        reasons.push('Corrupt or unsafe build_info.json');
      }
    }
  }

  const bootstrapManifestModules: string[] = [];
  const bootstrapManifestPath = path.join('bootstrap', 'manifest.json');
  const bootstrapExists = await fileExistsNoSymlink(
    resolvedResources,
    bootstrapManifestPath,
    rawFs,
  );
  if (!bootstrapExists.ok) {
    return bootstrapExists;
  }
  if (bootstrapExists.value) {
    const bmText = await tryCatchAsync(
      () => fs.readFile(path.join(resolvedResources, bootstrapManifestPath), 'utf8'),
      (cause) =>
        createAerisarError('IO_FAILED', 'Failed to read bootstrap/manifest.json', { cause }),
    );
    if (bmText.ok) {
      const bmParsed = parseJsonSafe(bmText.value);
      if (bmParsed.ok && isPlainObject(bmParsed.value)) {
        for (const key of Object.keys(bmParsed.value)) {
          bootstrapManifestModules.push(key);
        }
      }
    }
  }

  // Detect macOS ShipIt adjacent updater artifacts if inspecting darwin bundle layout
  let macosShipItDetected = false;
  if (platform === 'darwin') {
    const contentsDir = path.dirname(resolvedResources);
    for (const candidate of ['Frameworks', 'Library']) {
      try {
        const st = await rawFs.promises.lstat(path.join(contentsDir, candidate));
        if (st.isDirectory()) {
          macosShipItDetected = true;
          break;
        }
      } catch {
        // Not present
      }
    }
  }

  const appExists = await fileExistsNoSymlink(resolvedResources, 'app.asar', rawFs);
  if (!appExists.ok) {
    return appExists;
  }
  const underscoreExists = await fileExistsNoSymlink(resolvedResources, '_app.asar', rawFs);
  if (!underscoreExists.ok) {
    return underscoreExists;
  }
  const stockBackupExists = await fileExistsNoSymlink(
    resolvedResources,
    STOCK_BACKUP_FILENAME,
    rawFs,
  );
  if (!stockBackupExists.ok) {
    return stockBackupExists;
  }

  const appAsar = appExists.value
    ? await classifyAsarFile(path.join(resolvedResources, 'app.asar'), rawFs)
    : null;
  const underscoreAppAsar = underscoreExists.value
    ? await classifyAsarFile(path.join(resolvedResources, '_app.asar'), rawFs)
    : null;
  const stockBackupAsar = stockBackupExists.value
    ? await classifyAsarFile(path.join(resolvedResources, STOCK_BACKUP_FILENAME), rawFs)
    : null;

  let stockBackupStatus: StockBackupStatus = 'missing';
  if (stockBackupAsar !== null) {
    stockBackupStatus = stockBackupAsar.kind === 'stock' ? 'present-valid' : 'invalid-or-recursive';
    if (stockBackupStatus !== 'present-valid') {
      reasons.push(
        `Preserved ${STOCK_BACKUP_FILENAME} is invalid (${stockBackupAsar.kind}): ${stockBackupAsar.reason}`,
      );
    }
  }

  const electronVersionHint =
    stockBackupAsar?.electronVersionHint ??
    underscoreAppAsar?.electronVersionHint ??
    appAsar?.electronVersionHint ??
    null;

  if (appAsar === null) {
    reasons.push('Missing resources/app.asar');
    return ok({
      resourcesDir: resolvedResources,
      platform,
      topology: 'unknown',
      targetRelativeFile: null,
      stockSourceRelativeFile: null,
      migrationBackupRelativeFile: null,
      vencordDetected: false,
      stockBackupStatus,
      hostVersion,
      releaseChannel,
      electronVersionHint,
      aerisarManifest: null,
      bootstrapManifestModules,
      appAsar,
      underscoreAppAsar,
      stockBackupAsar,
      macosShipItDetected,
      reasons,
    });
  }

  // Evaluate topology matrix fail-closed
  let topology: HostTopologyKind = 'unknown';
  let targetRelativeFile: 'app.asar' | '_app.asar' | null = null;
  let stockSourceRelativeFile: string | null = null;
  let migrationBackupRelativeFile: string | null = null;
  let vencordDetected = false;
  let aerisarManifest: ReleaseManifest | null = null;

  if (appAsar.kind === 'stock' && underscoreAppAsar === null) {
    topology = 'stock';
    targetRelativeFile = 'app.asar';
    stockSourceRelativeFile = 'app.asar';
    reasons.push('Clean official stock Discord installation');
  } else if (appAsar.kind === 'vencord-wrapper') {
    vencordDetected = true;
    if (underscoreAppAsar === null) {
      topology = 'unknown';
      reasons.push('Vencord app.asar wrapper detected without _app.asar target');
    } else if (underscoreAppAsar.kind === 'stock') {
      topology = 'vencord';
      targetRelativeFile = '_app.asar';
      stockSourceRelativeFile = '_app.asar';
      reasons.push('Vencord wrapper over stock _app.asar');
    } else if (underscoreAppAsar.kind === 'aerisar') {
      topology = 'combined';
      targetRelativeFile = '_app.asar';
      aerisarManifest = underscoreAppAsar.aerisarManifest;
      if (stockBackupStatus === 'present-valid') {
        stockSourceRelativeFile = STOCK_BACKUP_FILENAME;
        reasons.push('Combined Vencord wrapper over Aerisar _app.asar with valid stock backup');
      } else {
        reasons.push('Combined topology detected but valid stock backup is missing or invalid');
      }
    } else if (underscoreAppAsar.kind === 'openasar') {
      topology = 'openasar-migration';
      targetRelativeFile = '_app.asar';
      reasons.push('Vencord wrapper over OpenAsar _app.asar; migration candidate');
    } else {
      topology = 'unknown';
      reasons.push(`Unsupported _app.asar behind Vencord: ${underscoreAppAsar.reason}`);
    }
  } else if (appAsar.kind === 'aerisar' && underscoreAppAsar === null) {
    topology = 'aerisar';
    targetRelativeFile = 'app.asar';
    aerisarManifest = appAsar.aerisarManifest;
    if (stockBackupStatus === 'present-valid') {
      stockSourceRelativeFile = STOCK_BACKUP_FILENAME;
      reasons.push('Standalone Aerisar installation with valid stock backup');
    } else {
      reasons.push('Aerisar app.asar present without valid stock backup');
    }
  } else if (appAsar.kind === 'openasar' && underscoreAppAsar === null) {
    topology = 'openasar-migration';
    targetRelativeFile = 'app.asar';
    reasons.push('Standalone OpenAsar installation; migration candidate');
  } else {
    topology = 'unknown';
    reasons.push(appAsar.reason);
    if (underscoreAppAsar !== null) {
      reasons.push(`Unexpected _app.asar alongside ${appAsar.kind} app.asar`);
    }
  }

  // Locate valid stock backup candidate when migrating from OpenAsar
  if (topology === 'openasar-migration') {
    for (const candidate of OPENASAR_BACKUP_CANDIDATES) {
      const existsRes = await fileExistsNoSymlink(resolvedResources, candidate, rawFs);
      if (!existsRes.ok) {
        return existsRes;
      }
      if (!existsRes.value) {
        continue;
      }
      const cls = await classifyAsarFile(path.join(resolvedResources, candidate), rawFs);
      if (cls.kind === 'stock') {
        migrationBackupRelativeFile = candidate;
        stockSourceRelativeFile = candidate;
        reasons.push(`Found valid stock backup candidate "${candidate}" for OpenAsar migration`);
        break;
      }
    }
    if (migrationBackupRelativeFile === null) {
      reasons.push(
        'OpenAsar migration cannot proceed safely without a verified stock app.asar backup',
      );
    }
  }

  return ok({
    resourcesDir: resolvedResources,
    platform,
    topology,
    targetRelativeFile,
    stockSourceRelativeFile,
    migrationBackupRelativeFile,
    vencordDetected,
    stockBackupStatus,
    hostVersion,
    releaseChannel,
    electronVersionHint,
    aerisarManifest,
    bootstrapManifestModules,
    appAsar,
    underscoreAppAsar,
    stockBackupAsar,
    macosShipItDetected,
    reasons,
  });
}
