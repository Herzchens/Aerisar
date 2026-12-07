import path from 'node:path';
import { CrashLoopGuard, type BootAttemptDecision } from '../compatibility/crash-loop.ts';
import { classifyAsarFileSync } from '../compatibility/topology.ts';
import { PolicyExecutionCoordinator, type PolicySyncSnapshot } from '../config/coordinator.ts';
import { loadConfigStoreFromFile } from '../config/persistence.ts';
import { ConfigStore } from '../config/store.ts';
import { createAerisarError, type AerisarError } from '../contracts/errors.ts';
import { err, ok, type Result } from '../contracts/result.ts';
import {
  DEFAULT_PROTECTED_ACTIVITIES,
  type RuntimeCapabilities,
  type SupportedPlatform,
} from '../contracts/runtime.ts';
import { DiagnosticsCollector } from '../diagnostics/collector.ts';
import type { ElectronAppMetricSample } from '../diagnostics/probes.ts';
import { RingBufferLogger } from '../logging/logger.ts';
import { createPhase1BuiltinTweaks } from '../registry/builtin-tweaks.ts';
import { TweakRegistry } from '../registry/registry.ts';
import {
  delegateToStockTarget,
  resolveStockTargetWithFallbacksSync,
  type DelegationExecutionOutcome,
  type DelegationRuntimeAdapter,
} from './delegation.ts';

export interface ElectronMainAppInterface {
  readonly getPath: (name: 'userData' | string) => string;
  readonly setAppPath?: (appPath: string) => void;
  readonly isHardwareAccelerationEnabled?: () => boolean;
  readonly getGPUFeatureStatus?: () => Readonly<Record<string, string>>;
  readonly getAppMetrics?: () => readonly ElectronAppMetricSample[];
  readonly whenReady?: () => Promise<void>;
}

export interface ElectronMainBootstrapDeps {
  readonly currentEntryFilename: string;
  readonly app: ElectronMainAppInterface;
  readonly loadEntry: DelegationRuntimeAdapter['loadEntry'];
  readonly setMainModuleFilename?: DelegationRuntimeAdapter['setMainModuleFilename'];
  readonly stateDir?: string;
  readonly forbidLiveDiscordInStateDir?: boolean;
  readonly cliArgs?: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: SupportedPlatform;
  readonly electronVersion?: string | null;
  readonly dryRun?: boolean;
}

export interface ElectronMainBootstrapResult {
  readonly capabilities: RuntimeCapabilities;
  readonly safeModeActive: boolean;
  readonly safeModeReasons: readonly string[];
  readonly crashLoopDecision: BootAttemptDecision | null;
  readonly logger: RingBufferLogger;
  readonly configStore: ConfigStore;
  readonly registry: TweakRegistry;
  readonly coordinator: PolicyExecutionCoordinator;
  readonly diagnostics: DiagnosticsCollector;
  readonly initialSync: PolicySyncSnapshot;
  readonly delegation: DelegationExecutionOutcome;
}

function detectPlatform(): SupportedPlatform {
  if (
    process.platform === 'win32' ||
    process.platform === 'linux' ||
    process.platform === 'darwin'
  ) {
    return process.platform;
  }
  return 'win32';
}

export function runElectronMainBootstrap(
  deps: ElectronMainBootstrapDeps,
): Result<ElectronMainBootstrapResult, AerisarError> {
  const logger = new RingBufferLogger({ capacity: 256, minLevel: 'info' });
  const platform = deps.platform ?? detectPlatform();
  const currentAsarPath = path.dirname(path.resolve(deps.currentEntryFilename));
  const resourcesDir = path.dirname(currentAsarPath);
  const asarBaseName = path.basename(currentAsarPath);

  const runningBehindVencord = asarBaseName === '_app.asar';
  let vencordVerified = false;
  if (runningBehindVencord) {
    const outerApp = classifyAsarFileSync(path.join(resourcesDir, 'app.asar'));
    vencordVerified = outerApp.kind === 'vencord-wrapper';
  }

  let stateDir: string | null = deps.stateDir ?? null;
  if (stateDir === null) {
    try {
      const userDataPath = deps.app.getPath('userData');
      if (typeof userDataPath === 'string' && userDataPath.length > 0) {
        stateDir = path.join(userDataPath, 'aerisar');
      }
    } catch (cause: unknown) {
      logger.warn('bootstrap', 'Unable to resolve Electron userData path; entering Safe Mode', {
        cause,
      });
      stateDir = null;
    }
  }
  const forbidLiveInState = deps.forbidLiveDiscordInStateDir ?? true;

  // 1. Synchronous crash-loop gate before executing tweaks or delegating
  let crashGuard: CrashLoopGuard | null = null;
  let crashLoopDecision: BootAttemptDecision | null = null;
  let crashStateUnavailableReason: string | null = null;

  if (stateDir === null) {
    crashStateUnavailableReason = 'Aerisar state directory unavailable; Safe Mode enforced';
  } else {
    crashGuard = new CrashLoopGuard({
      stateDir,
      forbidLiveDiscord: forbidLiveInState,
    });
    const attemptRes = crashGuard.recordBootAttemptSync();
    if (attemptRes.ok) {
      crashLoopDecision = attemptRes.value;
    } else {
      crashStateUnavailableReason = `CrashLoopGuard unavailable (${attemptRes.error.code}); Safe Mode enforced`;
      logger.warn('crash-loop', 'CrashLoopGuard unavailable; continuing with stock Safe Mode', {
        code: attemptRes.error.code,
      });
    }
  }

  // 2. Load disk-backed config with stock fallback
  let configStore: ConfigStore = ConfigStore.createDefault();
  let configUnavailableReason: string | null = null;
  if (stateDir !== null) {
    const diskConfigRes = loadConfigStoreFromFile({
      filePath: path.join(stateDir, 'config.json'),
      forbidLiveDiscord: forbidLiveInState,
      onListenerError: (cause) => {
        logger.warn('config', 'Config subscriber threw during notification', { cause });
      },
    });
    if (diskConfigRes.ok) {
      configStore = diskConfigRes.value.store;
      if (diskConfigRes.value.usedFallback) {
        logger.warn('config', 'Using stock default configuration fallback during Electron boot', {
          code: diskConfigRes.value.fallbackError?.code ?? 'FALLBACK',
        });
      }
    } else {
      configUnavailableReason = `Disk configuration unavailable (${diskConfigRes.error.code}); Safe Mode enforced`;
      logger.warn('config', 'Disk config unavailable; continuing in stock Safe Mode', {
        code: diskConfigRes.error.code,
      });
    }
  }

  // 3. Resolve Safe Mode & RuntimeCapabilities (with backup-candidate fallback if primary missing)
  const stockTargetRes = resolveStockTargetWithFallbacksSync({
    resourcesDir,
    currentAsarPath,
  });

  let gpuHardwareAccelerated: boolean | null = null;
  if (typeof deps.app.isHardwareAccelerationEnabled === 'function') {
    try {
      gpuHardwareAccelerated = Boolean(deps.app.isHardwareAccelerationEnabled());
    } catch {
      gpuHardwareAccelerated = null;
    }
  }

  const capabilities: RuntimeCapabilities = {
    platform,
    runtimeRole: 'electron-main',
    topology:
      runningBehindVencord && vencordVerified
        ? 'combined'
        : asarBaseName === 'app.asar'
          ? 'aerisar'
          : 'unknown',
    hostVersion: null,
    electronVersion: deps.electronVersion ?? process.versions['electron'] ?? null,
    gpuHardwareAccelerated,
    webgl2Available: null,
    vencordDetected: vencordVerified,
  };

  const cliArgs = deps.cliArgs ?? process.argv;
  const env = deps.env ?? process.env;
  const safeModeReasons: string[] = [];
  if (configStore.getCommitted().safeMode) {
    safeModeReasons.push('User configuration enables Safe Mode');
  }
  if (cliArgs.includes('--aerisar-safe-mode')) {
    safeModeReasons.push('CLI flag --aerisar-safe-mode enabled');
  }
  if (env['AERISAR_SAFE_MODE'] === '1' || env['AERISAR_SAFE_MODE'] === 'true') {
    safeModeReasons.push('Environment variable AERISAR_SAFE_MODE enabled');
  }
  if (crashStateUnavailableReason !== null) {
    safeModeReasons.push(crashStateUnavailableReason);
  } else if (crashLoopDecision?.safeModeActive === true) {
    safeModeReasons.push(crashLoopDecision.reason ?? 'Crash-loop Safe Mode protection latched');
  }
  if (configUnavailableReason !== null) {
    safeModeReasons.push(configUnavailableReason);
  }
  if (stockTargetRes.ok && stockTargetRes.value.usedFallbackCandidate) {
    safeModeReasons.push('Primary aerisar-stock.asar unavailable; fell back to secondary backup');
  }
  if (capabilities.topology === 'unknown') {
    safeModeReasons.push('Unknown Electron ASAR mount path forces Safe Mode');
  }

  const forcedSafeModeReason = safeModeReasons.length > 0 ? safeModeReasons.join('; ') : null;

  // 4. Wire Diagnostics + TweakRegistry + ConfigStore synchronously
  const diagnostics = new DiagnosticsCollector({
    capacity: 64,
    overheadBudgetMs: 5,
    bindings: {
      runtimeRole: 'electron-main',
      ...(deps.app.getAppMetrics !== undefined
        ? { app: { getAppMetrics: deps.app.getAppMetrics } }
        : {}),
    },
  });

  const phase1Tweaks = createPhase1BuiltinTweaks({
    onDiagnosticsDeactivate: () => {
      diagnostics.clear();
      return ok(undefined);
    },
  });

  const registryRes = TweakRegistry.create(phase1Tweaks);
  if (!registryRes.ok) {
    return registryRes;
  }
  const registry = registryRes.value;

  const coordinator = new PolicyExecutionCoordinator({
    store: configStore,
    registry,
    capabilities,
    logger,
    protectedActivities: DEFAULT_PROTECTED_ACTIVITIES,
    dryRun: deps.dryRun ?? false,
    forcedSafeModeReason,
  });
  const initialSync = coordinator.start();

  if (!stockTargetRes.ok) {
    coordinator.shutdown();
    return err(
      createAerisarError(
        stockTargetRes.error.code,
        `Cannot delegate Electron startup: ${stockTargetRes.error.message}`,
        { cause: stockTargetRes.error.causeMessage },
      ),
    );
  }

  // 5. Delegate synchronously on the initial tick before Electron 'ready' fires
  const delegationRes = delegateToStockTarget(
    stockTargetRes.value,
    {
      ...(deps.app.setAppPath !== undefined ? { setAppPath: deps.app.setAppPath } : {}),
      ...(deps.setMainModuleFilename !== undefined
        ? { setMainModuleFilename: deps.setMainModuleFilename }
        : {}),
      loadEntry: deps.loadEntry,
    },
    logger,
  );
  if (!delegationRes.ok) {
    return delegationRes;
  }

  if (typeof deps.app.whenReady === 'function' && crashGuard !== null) {
    const activeCrashGuard = crashGuard;
    void deps.app
      .whenReady()
      .then(() => {
        activeCrashGuard.markStartupCompletedSync();
      })
      .catch(() => undefined);
  }

  return ok({
    capabilities,
    safeModeActive: forcedSafeModeReason !== null,
    safeModeReasons,
    crashLoopDecision,
    logger,
    configStore,
    registry,
    coordinator,
    diagnostics,
    initialSync,
    delegation: delegationRes.value,
  });
}
