import fs from 'node:fs/promises';
import path from 'node:path';
import { createAerisarError, type AerisarError } from '../contracts/errors.ts';
import { assertSafeJsonStructure, isPlainObject } from '../contracts/ipc.ts';
import { ok, tryCatchAsync, type Result } from '../contracts/result.ts';
import {
  DESKTOP_CORE_STARTUP_KEYS,
  type CompatibilityVerdict,
  type DesktopCoreStartupKey,
  type ElectronRuntimeRole,
  type RuntimeCapabilities,
  type SupportedPlatform,
} from '../contracts/runtime.ts';
import { extractAsarEntryBytes, getRawFs, readAsarIndex, type RawFsModule } from './asar-reader.ts';
import { assertNoSymlinkFileInside } from './path-guards.ts';
import { inspectInstallationTopology, type TopologyInspection } from './topology.ts';

export interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
}

const SEMVER_CORE_RE = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/;
const RANGE_CLAUSE_RE = /^(>=|>|<=|<|=)?(\d+\.\d+\.\d+)$/;

export function parseSemverCore(version: string): ParsedSemver | null {
  const m = SEMVER_CORE_RE.exec(version.trim());
  if (m === null || m[1] === undefined || m[2] === undefined || m[3] === undefined) {
    return null;
  }
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
  };
}

export function compareSemverCore(a: ParsedSemver, b: ParsedSemver): number {
  if (a.major !== b.major) {
    return a.major < b.major ? -1 : 1;
  }
  if (a.minor !== b.minor) {
    return a.minor < b.minor ? -1 : 1;
  }
  if (a.patch !== b.patch) {
    return a.patch < b.patch ? -1 : 1;
  }
  return 0;
}

export function satisfiesElectronRange(version: string, range: string): boolean {
  const parsedVer = parseSemverCore(version);
  if (parsedVer === null) {
    return false;
  }
  const clauses = range
    .trim()
    .split(/\s+/)
    .filter((c) => c.length > 0);
  if (clauses.length === 0) {
    return false;
  }

  for (const clause of clauses) {
    const match = RANGE_CLAUSE_RE.exec(clause);
    if (match === null || match[2] === undefined) {
      return false;
    }
    const op = match[1] ?? '=';
    const bound = parseSemverCore(match[2]);
    if (bound === null) {
      return false;
    }
    const cmp = compareSemverCore(parsedVer, bound);
    switch (op) {
      case '>=':
        if (cmp < 0) return false;
        break;
      case '>':
        if (cmp <= 0) return false;
        break;
      case '<=':
        if (cmp > 0) return false;
        break;
      case '<':
        if (cmp >= 0) return false;
        break;
      case '=':
        if (cmp !== 0) return false;
        break;
      default:
        return false;
    }
  }

  return true;
}

export interface DesktopCoreContractProbe {
  readonly status: 'verified' | 'partial' | 'unavailable' | 'invalid';
  readonly coreAsarPath: string | null;
  readonly corePackageName: string | null;
  readonly coreMainEntry: string | null;
  readonly presentStartupKeys: readonly DesktopCoreStartupKey[];
  readonly missingStartupKeys: readonly DesktopCoreStartupKey[];
  readonly reasons: readonly string[];
}

const REQUIRED_CORE_KEYS: ReadonlySet<DesktopCoreStartupKey> = new Set([
  'Constants',
  'GPUSettings',
  'buildInfo',
  'paths',
  'updater',
]);

export function probeDesktopCoreStartupObject(startupObj: unknown): DesktopCoreContractProbe {
  if (typeof startupObj !== 'object' || startupObj === null) {
    return {
      status: 'unavailable',
      coreAsarPath: null,
      corePackageName: null,
      coreMainEntry: null,
      presentStartupKeys: [],
      missingStartupKeys: [...DESKTOP_CORE_STARTUP_KEYS],
      reasons: ['Runtime desktopCore.startup contract object not provided'],
    };
  }

  const present: DesktopCoreStartupKey[] = [];
  const missing: DesktopCoreStartupKey[] = [];
  const record = startupObj as Record<string, unknown>;

  for (const key of DESKTOP_CORE_STARTUP_KEYS) {
    if (Object.hasOwn(record, key) && record[key] !== undefined && record[key] !== null) {
      present.push(key);
    } else {
      missing.push(key);
    }
  }

  const missingRequired = missing.filter((k) => REQUIRED_CORE_KEYS.has(k));
  const status: DesktopCoreContractProbe['status'] =
    missingRequired.length > 0 ? 'invalid' : missing.length > 0 ? 'partial' : 'verified';

  return {
    status,
    coreAsarPath: null,
    corePackageName: 'discord_desktop_core',
    coreMainEntry: null,
    presentStartupKeys: present,
    missingStartupKeys: missing,
    reasons:
      status === 'verified'
        ? ['All expected desktopCore.startup keys are present']
        : [`Missing desktopCore.startup keys: ${missing.join(', ')}`],
  };
}

export async function probeOfflineDesktopCoreModule(
  modulesDir: string,
  rawFs: RawFsModule = getRawFs(),
): Promise<DesktopCoreContractProbe> {
  const resolvedModules = path.resolve(modulesDir);
  const candidates = [
    path.join('discord_desktop_core-1', 'discord_desktop_core'),
    'discord_desktop_core',
  ];

  let foundDir: string | null = null;
  for (const relCandidate of candidates) {
    const safeCheck = await assertNoSymlinkFileInside(resolvedModules, relCandidate);
    if (!safeCheck.ok) {
      continue;
    }
    try {
      const st = await rawFs.promises.lstat(safeCheck.value);
      if (st.isDirectory()) {
        foundDir = safeCheck.value;
        break;
      }
    } catch {
      // Try next candidate layout
    }
  }

  if (foundDir === null) {
    return {
      status: 'unavailable',
      coreAsarPath: null,
      corePackageName: null,
      coreMainEntry: null,
      presentStartupKeys: [],
      missingStartupKeys: [...DESKTOP_CORE_STARTUP_KEYS],
      reasons: ['discord_desktop_core module directory not found in fixture'],
    };
  }

  const coreAsarSafe = await assertNoSymlinkFileInside(foundDir, 'core.asar');
  if (!coreAsarSafe.ok) {
    return {
      status: 'invalid',
      coreAsarPath: null,
      corePackageName: null,
      coreMainEntry: null,
      presentStartupKeys: [],
      missingStartupKeys: [...DESKTOP_CORE_STARTUP_KEYS],
      reasons: [coreAsarSafe.error.message],
    };
  }

  const coreAsarPath = coreAsarSafe.value;
  const indexRes = await readAsarIndex(coreAsarPath, rawFs);
  if (!indexRes.ok) {
    return {
      status: 'invalid',
      coreAsarPath,
      corePackageName: null,
      coreMainEntry: null,
      presentStartupKeys: [],
      missingStartupKeys: [...DESKTOP_CORE_STARTUP_KEYS],
      reasons: [`core.asar inspection failed: ${indexRes.error.message}`],
    };
  }

  const pkgRes = await extractAsarEntryBytes(coreAsarPath, 'package.json', {
    maxBytes: 256 * 1024,
    rawFs,
  });
  if (!pkgRes.ok) {
    return {
      status: 'invalid',
      coreAsarPath,
      corePackageName: null,
      coreMainEntry: null,
      presentStartupKeys: [],
      missingStartupKeys: [...DESKTOP_CORE_STARTUP_KEYS],
      reasons: [pkgRes.error.message],
    };
  }

  let parsedPkg: unknown;
  try {
    parsedPkg = JSON.parse(pkgRes.value.toString('utf8'));
  } catch {
    return {
      status: 'invalid',
      coreAsarPath,
      corePackageName: null,
      coreMainEntry: null,
      presentStartupKeys: [],
      missingStartupKeys: [...DESKTOP_CORE_STARTUP_KEYS],
      reasons: ['Corrupt core.asar package.json'],
    };
  }

  const safePkg = assertSafeJsonStructure(parsedPkg);
  if (!safePkg.ok || !isPlainObject(parsedPkg)) {
    return {
      status: 'invalid',
      coreAsarPath,
      corePackageName: null,
      coreMainEntry: null,
      presentStartupKeys: [],
      missingStartupKeys: [...DESKTOP_CORE_STARTUP_KEYS],
      reasons: ['Unsafe or non-object core.asar package.json'],
    };
  }

  const corePackageName = typeof parsedPkg['name'] === 'string' ? parsedPkg['name'] : null;
  const coreMainEntry = typeof parsedPkg['main'] === 'string' ? parsedPkg['main'] : null;
  const hasBundle = coreMainEntry !== null && indexRes.value.byPath.has(coreMainEntry);
  const hasPreloads =
    indexRes.value.byPath.has('mainScreenPreload.js') &&
    indexRes.value.byPath.has('frameViewPreload.js');

  const reasons: string[] = [];
  if (corePackageName !== 'discord_desktop_core') {
    reasons.push(`Unexpected core package name "${String(corePackageName)}"`);
  }
  if (!hasBundle) {
    reasons.push('Missing core.asar main bundle entry');
  }
  if (!hasPreloads) {
    reasons.push('Missing expected Discord preload scripts inside core.asar');
  }

  // Also check index.js loader wrapper in the module folder if present
  const indexJsSafe = await assertNoSymlinkFileInside(foundDir, 'index.js');
  if (indexJsSafe.ok) {
    const idxText = await tryCatchAsync(
      () => fs.readFile(indexJsSafe.value, 'utf8'),
      (cause) => createAerisarError('IO_FAILED', 'Failed reading core index.js', { cause }),
    );
    if (idxText.ok && !idxText.value.includes('core.asar')) {
      reasons.push('core index.js does not delegate to ./core.asar');
    }
  }

  const status: DesktopCoreContractProbe['status'] =
    corePackageName === 'discord_desktop_core' && hasBundle && hasPreloads
      ? reasons.length === 0
        ? 'verified'
        : 'partial'
      : 'invalid';

  return {
    status,
    coreAsarPath,
    corePackageName,
    coreMainEntry,
    presentStartupKeys: [],
    missingStartupKeys: [...DESKTOP_CORE_STARTUP_KEYS],
    reasons:
      reasons.length > 0
        ? reasons
        : ['Offline discord_desktop_core core.asar contract matches expected structure'],
  };
}

export interface ElectronAppProbeAdapter {
  readonly isHardwareAccelerationEnabled?: () => boolean;
  readonly getGPUFeatureStatus?: () => Readonly<Record<string, string>>;
}

export interface RuntimeProbeOptions {
  readonly resourcesDir?: string;
  readonly modulesDir?: string;
  readonly platform?: SupportedPlatform;
  readonly runtimeRole?: ElectronRuntimeRole;
  readonly processVersions?: Readonly<Record<string, string | undefined>>;
  readonly electronApp?: ElectronAppProbeAdapter;
  readonly desktopCoreStartup?: unknown;
  readonly webgl2Available?: boolean | null;
  readonly supportedElectronRange?: string;
  readonly supportedDiscordHosts?: readonly string[];
  readonly rawFs?: RawFsModule;
}

export interface CompatibilityProbeReport {
  readonly verdict: CompatibilityVerdict;
  readonly capabilities: RuntimeCapabilities;
  readonly topologyInspection: TopologyInspection | null;
  readonly desktopCore: DesktopCoreContractProbe;
  readonly electronRangeSupported: boolean | null;
  readonly hostVersionSupported: boolean | null;
  readonly gpuFeatureStatusSummary: Readonly<Record<string, string>> | null;
  readonly reasons: readonly string[];
}

function detectCurrentPlatform(): SupportedPlatform {
  if (
    process.platform === 'win32' ||
    process.platform === 'linux' ||
    process.platform === 'darwin'
  ) {
    return process.platform;
  }
  return 'win32';
}

export async function probeRuntimeCapabilities(
  options: RuntimeProbeOptions = {},
): Promise<Result<CompatibilityProbeReport, AerisarError>> {
  const platform = options.platform ?? detectCurrentPlatform();
  const versions = options.processVersions ?? process.versions;
  const rawElectronVer = versions['electron'];
  const runtimeRole: ElectronRuntimeRole =
    options.runtimeRole ?? (typeof rawElectronVer === 'string' ? 'electron-main' : 'node-fixture');

  let topologyInspection: TopologyInspection | null = null;
  if (options.resourcesDir !== undefined) {
    const topoRes = await inspectInstallationTopology(options.resourcesDir, {
      platform,
      ...(options.rawFs !== undefined ? { rawFs: options.rawFs } : {}),
    });
    if (!topoRes.ok) {
      return topoRes;
    }
    topologyInspection = topoRes.value;
  }

  let desktopCore: DesktopCoreContractProbe;
  if (options.desktopCoreStartup !== undefined) {
    desktopCore = probeDesktopCoreStartupObject(options.desktopCoreStartup);
  } else if (options.modulesDir !== undefined) {
    desktopCore = await probeOfflineDesktopCoreModule(options.modulesDir, options.rawFs);
  } else {
    desktopCore = {
      status: 'unavailable',
      coreAsarPath: null,
      corePackageName: null,
      coreMainEntry: null,
      presentStartupKeys: [],
      missingStartupKeys: [...DESKTOP_CORE_STARTUP_KEYS],
      reasons: ['No desktopCore module directory or runtime contract supplied'],
    };
  }

  const electronVersion =
    typeof rawElectronVer === 'string'
      ? rawElectronVer
      : (topologyInspection?.electronVersionHint ?? null);

  let gpuHardwareAccelerated: boolean | null = null;
  let gpuFeatureStatusSummary: Readonly<Record<string, string>> | null = null;

  if (options.electronApp !== undefined) {
    if (typeof options.electronApp.isHardwareAccelerationEnabled === 'function') {
      try {
        gpuHardwareAccelerated = Boolean(options.electronApp.isHardwareAccelerationEnabled());
      } catch {
        gpuHardwareAccelerated = null;
      }
    }
    if (typeof options.electronApp.getGPUFeatureStatus === 'function') {
      try {
        const rawStatus = options.electronApp.getGPUFeatureStatus();
        if (isPlainObject(rawStatus)) {
          const cleanStatus: Record<string, string> = {};
          for (const [k, v] of Object.entries(rawStatus)) {
            if (typeof v === 'string') {
              cleanStatus[k] = v;
            }
          }
          gpuFeatureStatusSummary = cleanStatus;
          if (gpuHardwareAccelerated === null && typeof cleanStatus['2d_canvas'] === 'string') {
            gpuHardwareAccelerated = !cleanStatus['2d_canvas'].startsWith('unavailable');
          }
        }
      } catch {
        gpuFeatureStatusSummary = null;
      }
    }
  }

  const topology = topologyInspection?.topology ?? 'stock';
  const hostVersion = topologyInspection?.hostVersion ?? null;
  const vencordDetected = topologyInspection?.vencordDetected ?? false;

  const electronRangeSupported =
    electronVersion !== null && options.supportedElectronRange !== undefined
      ? satisfiesElectronRange(electronVersion, options.supportedElectronRange)
      : null;

  let hostVersionSupported: boolean | null = null;
  if (hostVersion !== null && options.supportedDiscordHosts !== undefined) {
    const channel = topologyInspection?.releaseChannel ?? 'unknown';
    hostVersionSupported = options.supportedDiscordHosts.some((entry) => {
      if (entry === hostVersion) {
        return true;
      }
      return channel !== 'unknown' && entry === `${channel}:${hostVersion}`;
    });
  }

  const reasons: string[] = [];
  if (topologyInspection !== null) {
    reasons.push(...topologyInspection.reasons);
  }
  reasons.push(...desktopCore.reasons);

  let verdict: CompatibilityVerdict = 'compatible';
  if (topology === 'unknown') {
    verdict = 'unknown';
  } else if (
    electronRangeSupported === false ||
    hostVersionSupported === false ||
    desktopCore.status === 'invalid' ||
    ((topology === 'aerisar' || topology === 'combined') &&
      topologyInspection?.stockBackupStatus !== 'present-valid')
  ) {
    verdict = 'incompatible';
    if (electronRangeSupported === false) {
      reasons.push(
        `Electron version "${String(electronVersion)}" outside supported range "${String(options.supportedElectronRange)}"`,
      );
    }
    if (hostVersionSupported === false) {
      reasons.push(`Discord host version "${String(hostVersion)}" not in supported list`);
    }
  } else if (desktopCore.status === 'partial' || gpuHardwareAccelerated === false) {
    verdict = 'degraded';
    if (gpuHardwareAccelerated === false) {
      reasons.push('Hardware acceleration appears unavailable/disabled');
    }
  }

  const capabilities: RuntimeCapabilities = {
    platform,
    runtimeRole,
    topology,
    hostVersion,
    electronVersion,
    gpuHardwareAccelerated,
    webgl2Available: options.webgl2Available ?? null,
    vencordDetected,
  };

  return ok({
    verdict,
    capabilities,
    topologyInspection,
    desktopCore,
    electronRangeSupported,
    hostVersionSupported,
    gpuFeatureStatusSummary,
    reasons,
  });
}
