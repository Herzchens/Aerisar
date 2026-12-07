import path from 'node:path';
import {
  CrashLoopGuard,
  type BootAttemptDecision,
  type CrashLoopState,
} from '../compatibility/crash-loop.ts';
import {
  probeRuntimeCapabilities,
  type CompatibilityProbeReport,
  type ElectronAppProbeAdapter,
} from '../compatibility/probe.ts';
import { STOCK_BACKUP_FILENAME } from '../compatibility/topology.ts';
import { PolicyExecutionCoordinator, type PolicySyncSnapshot } from '../config/coordinator.ts';
import { loadConfigStoreFromFile } from '../config/persistence.ts';
import { ConfigStore } from '../config/store.ts';
import { createAerisarError, type AerisarError } from '../contracts/errors.ts';
import { err, ok, type Result } from '../contracts/result.ts';
import {
  DEFAULT_PROTECTED_ACTIVITIES,
  type ElectronRuntimeRole,
  type ProtectedActivityState,
  type RuntimeCapabilities,
  type SupportedPlatform,
} from '../contracts/runtime.ts';
import { DiagnosticsCollector, type DiagnosticsSnapshot } from '../diagnostics/collector.ts';
import {
  exportSanitizedDiagnosticsReport,
  type SanitizedDiagnosticsReport,
} from '../diagnostics/exporter.ts';
import type { DiagnosticsRuntimeBindings, ElectronAppMetricSample } from '../diagnostics/probes.ts';
import { RingBufferLogger } from '../logging/logger.ts';
import { createPhase1BuiltinTweaks } from '../registry/builtin-tweaks.ts';
import { TweakRegistry } from '../registry/registry.ts';
import type { TweakApplicationReport } from '../registry/types.ts';
import {
  delegateToStockTarget,
  resolveAndValidateStockTarget,
  type DelegationExecutionOutcome,
  type DelegationRuntimeAdapter,
} from './delegation.ts';

export interface Phase1ElectronBindings extends ElectronAppProbeAdapter, DelegationRuntimeAdapter {
  readonly setAppPath?: (appPath: string) => void;
  readonly getAppMetrics?: () => readonly ElectronAppMetricSample[];
}

export interface Phase1BootstrapOptions {
  readonly resourcesDir?: string;
  readonly modulesDir?: string;
  readonly stateDir?: string;
  readonly forbidLiveDiscordInStateDir?: boolean;
  readonly rawConfig?: unknown;
  readonly platform?: SupportedPlatform;
  readonly runtimeRole?: ElectronRuntimeRole;
  readonly protectedActivities?: ProtectedActivityState;
  readonly cliArgs?: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly dryRun?: boolean;
  readonly delegateToStock?: boolean;
  readonly stockAsarPath?: string;
  readonly currentAsarPath?: string;
  readonly electronBindings?: Phase1ElectronBindings;
  readonly diagnosticsBindings?: DiagnosticsRuntimeBindings;
  readonly desktopCoreStartup?: unknown;
  readonly processVersions?: Readonly<Record<string, string | undefined>>;
  readonly supportedElectronRange?: string;
  readonly supportedDiscordHosts?: readonly string[];
  readonly crashLoopConfig?: {
    readonly maxUnhealthyBoots?: number;
    readonly windowMs?: number;
    readonly stabilityResetMs?: number;
    readonly now?: () => number;
  };
}

export interface Phase1Runtime {
  readonly phase: 'phase-1-bootstrap-diagnostics';
  readonly logger: RingBufferLogger;
  readonly configStore: ConfigStore;
  readonly registry: TweakRegistry;
  readonly coordinator: PolicyExecutionCoordinator;
  readonly diagnostics: DiagnosticsCollector;
  readonly crashLoopGuard: CrashLoopGuard | null;
  readonly crashLoopDecision: BootAttemptDecision | null;
  readonly probeReport: CompatibilityProbeReport;
  readonly capabilities: RuntimeCapabilities;
  readonly safeModeActive: boolean;
  readonly isSafeModeActive: () => boolean;
  readonly safeModeReasons: readonly string[];
  readonly usedConfigFallback: boolean;
  readonly initialSync: PolicySyncSnapshot;
  readonly delegationResult: Result<DelegationExecutionOutcome, AerisarError> | null;
  readonly diagnosticsActive: () => boolean;
  readonly collectDiagnosticsSnapshot: () => Promise<DiagnosticsSnapshot>;
  readonly exportDiagnostics: (options?: {
    readonly maxSnapshots?: number;
    readonly maxLogs?: number;
  }) => SanitizedDiagnosticsReport;
  readonly markStartupCompleted: (
    nowMs?: number,
  ) => Promise<Result<CrashLoopState | null, AerisarError>>;
  readonly recoverFromCrashLoopSafeMode: (
    mode: 'manual-reset' | 'clean-recovery-verified',
    nowMs?: number,
  ) => Promise<Result<CrashLoopState | null, AerisarError>>;
  readonly shutdown: () => TweakApplicationReport;
}

export async function bootPhase1(
  options: Phase1BootstrapOptions = {},
): Promise<Result<Phase1Runtime, AerisarError>> {
  const logger = new RingBufferLogger({ capacity: 256, minLevel: 'info' });
  const dryRun = options.dryRun ?? true;
  const protectedActivities = options.protectedActivities ?? DEFAULT_PROTECTED_ACTIVITIES;

  // 1. Probe installation topology, desktopCore contracts, and Electron capabilities
  const probeRes = await probeRuntimeCapabilities({
    ...(options.resourcesDir !== undefined ? { resourcesDir: options.resourcesDir } : {}),
    ...(options.modulesDir !== undefined ? { modulesDir: options.modulesDir } : {}),
    ...(options.platform !== undefined ? { platform: options.platform } : {}),
    ...(options.runtimeRole !== undefined ? { runtimeRole: options.runtimeRole } : {}),
    ...(options.processVersions !== undefined ? { processVersions: options.processVersions } : {}),
    ...(options.electronBindings !== undefined ? { electronApp: options.electronBindings } : {}),
    ...(options.desktopCoreStartup !== undefined
      ? { desktopCoreStartup: options.desktopCoreStartup }
      : {}),
    ...(options.supportedElectronRange !== undefined
      ? { supportedElectronRange: options.supportedElectronRange }
      : {}),
    ...(options.supportedDiscordHosts !== undefined
      ? { supportedDiscordHosts: options.supportedDiscordHosts }
      : {}),
  });
  if (!probeRes.ok) {
    return probeRes;
  }
  const probeReport = probeRes.value;
  const capabilities = probeReport.capabilities;

  // 2. Crash-loop guard check (never triggers restart loops; latches Safe Mode cleanly)
  let crashLoopGuard: CrashLoopGuard | null = null;
  let crashLoopDecision: BootAttemptDecision | null = null;
  let stateUnavailableReason: string | null = null;
  if (options.stateDir !== undefined) {
    const guardCandidate = new CrashLoopGuard({
      stateDir: options.stateDir,
      forbidLiveDiscord: options.forbidLiveDiscordInStateDir ?? true,
      ...(options.crashLoopConfig?.maxUnhealthyBoots !== undefined
        ? { maxUnhealthyBoots: options.crashLoopConfig.maxUnhealthyBoots }
        : {}),
      ...(options.crashLoopConfig?.windowMs !== undefined
        ? { windowMs: options.crashLoopConfig.windowMs }
        : {}),
      ...(options.crashLoopConfig?.stabilityResetMs !== undefined
        ? { stabilityResetMs: options.crashLoopConfig.stabilityResetMs }
        : {}),
      ...(options.crashLoopConfig?.now !== undefined ? { now: options.crashLoopConfig.now } : {}),
    });
    const attemptRes = await guardCandidate.recordBootAttempt();
    if (attemptRes.ok) {
      crashLoopGuard = guardCandidate;
      crashLoopDecision = attemptRes.value;
    } else {
      stateUnavailableReason = `CrashLoopGuard unavailable (${attemptRes.error.code}); Safe Mode enforced`;
      logger.warn('crash-loop', 'CrashLoopGuard unavailable; falling back to stock Safe Mode', {
        code: attemptRes.error.code,
      });
    }
  }

  // 3. Load disk-backed or in-memory configuration with fallback to stock defaults
  let configStore: ConfigStore;
  let usedConfigFallback = false;

  if (options.stateDir !== undefined) {
    const diskConfigRes = loadConfigStoreFromFile({
      filePath: path.join(options.stateDir, 'config.json'),
      forbidLiveDiscord: options.forbidLiveDiscordInStateDir ?? true,
      onListenerError: (cause) => {
        logger.warn('config', 'Config subscriber threw during commit notification', { cause });
      },
    });
    if (diskConfigRes.ok) {
      configStore = diskConfigRes.value.store;
      usedConfigFallback = diskConfigRes.value.usedFallback;
      if (diskConfigRes.value.usedFallback) {
        logger.warn('config', 'Invalid disk configuration; fell back to stock defaults', {
          code: diskConfigRes.value.fallbackError?.code ?? 'UNKNOWN',
        });
      }
    } else {
      configStore = ConfigStore.createDefault(undefined, (cause) => {
        logger.warn('config', 'Config subscriber threw during commit notification', { cause });
      });
      usedConfigFallback = true;
      stateUnavailableReason =
        stateUnavailableReason ??
        `Disk configuration unavailable (${diskConfigRes.error.code}); Safe Mode enforced`;
      logger.warn('config', 'Disk configuration unavailable; falling back to stock Safe Mode', {
        code: diskConfigRes.error.code,
      });
    }
  } else if (options.rawConfig !== undefined) {
    const memInit = ConfigStore.fromUnknown(options.rawConfig, undefined, (cause) => {
      logger.warn('config', 'Config subscriber threw during commit notification', { cause });
    });
    configStore = memInit.store;
    usedConfigFallback = memInit.usedFallback;
    if (memInit.usedFallback) {
      logger.warn('config', 'Invalid configuration input; fell back to stock defaults', {
        code: memInit.error?.code ?? 'UNKNOWN',
      });
    }
  } else {
    configStore = ConfigStore.createDefault(undefined, (cause) => {
      logger.warn('config', 'Config subscriber threw during commit notification', { cause });
    });
  }

  // 4. Evaluate Safe Mode triggers
  const safeModeReasons: string[] = [];
  const cliArgs = options.cliArgs ?? [];
  const env = options.env ?? {};

  if (configStore.getCommitted().safeMode) {
    safeModeReasons.push('User configuration enables Safe Mode');
  }
  if (cliArgs.includes('--aerisar-safe-mode')) {
    safeModeReasons.push('CLI flag --aerisar-safe-mode enabled');
  }
  if (env['AERISAR_SAFE_MODE'] === '1' || env['AERISAR_SAFE_MODE'] === 'true') {
    safeModeReasons.push('Environment variable AERISAR_SAFE_MODE enabled');
  }
  if (stateUnavailableReason !== null) {
    safeModeReasons.push(stateUnavailableReason);
  }
  if (crashLoopDecision?.safeModeActive === true) {
    safeModeReasons.push(crashLoopDecision.reason ?? 'Crash-loop Safe Mode protection latched');
  }
  if (probeReport.verdict === 'unknown' || capabilities.topology === 'unknown') {
    safeModeReasons.push('Unknown host topology forces stock-equivalent Safe Mode');
  } else if (probeReport.verdict === 'incompatible') {
    safeModeReasons.push('Host compatibility probe failed; forcing stock-equivalent Safe Mode');
  }

  const forcedSafeModeReason = safeModeReasons.length > 0 ? safeModeReasons.join('; ') : null;

  // 5. Initialize DiagnosticsCollector + TweakRegistry + PolicyExecutionCoordinator
  const mergedDiagBindings: DiagnosticsRuntimeBindings = {
    ...options.diagnosticsBindings,
    runtimeRole: capabilities.runtimeRole,
    ...(options.electronBindings?.getAppMetrics !== undefined
      ? {
          app: {
            ...options.diagnosticsBindings?.app,
            getAppMetrics: options.electronBindings.getAppMetrics,
          },
        }
      : {}),
  };

  const diagnostics = new DiagnosticsCollector({
    capacity: 64,
    overheadBudgetMs: 5,
    bindings: mergedDiagBindings,
  });

  let diagEnabled = false;
  const phase1Tweaks = createPhase1BuiltinTweaks({
    onDiagnosticsActivate: () => {
      diagEnabled = true;
      return ok(undefined);
    },
    onDiagnosticsDeactivate: () => {
      diagEnabled = false;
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
    protectedActivities,
    dryRun,
    forcedSafeModeReason,
  });
  const initialSync = coordinator.start();

  // 6. Delegate to preserved stock ASAR if requested / running inside host ASAR
  let delegationResult: Result<DelegationExecutionOutcome, AerisarError> | null = null;
  if (options.delegateToStock === true) {
    const adapter = options.electronBindings;
    if (adapter === undefined) {
      delegationResult = err(
        createAerisarError(
          'BOOTSTRAP_FAILED',
          'Delegation requested without Electron/module loader adapter',
        ),
      );
    } else {
      const explicitTarget =
        options.stockAsarPath ??
        (options.resourcesDir !== undefined
          ? path.join(options.resourcesDir, STOCK_BACKUP_FILENAME)
          : undefined);
      const targetRes = await resolveAndValidateStockTarget({
        ...(options.resourcesDir !== undefined ? { resourcesDir: options.resourcesDir } : {}),
        ...(explicitTarget !== undefined ? { explicitStockAsarPath: explicitTarget } : {}),
        ...(options.currentAsarPath !== undefined
          ? { currentAsarPath: options.currentAsarPath }
          : {}),
      });
      delegationResult = targetRes.ok
        ? delegateToStockTarget(targetRes.value, adapter, logger)
        : targetRes;
    }
  }

  logger.info('bootstrap', 'Completed Phase 1 bootstrap initialization', {
    topology: capabilities.topology,
    verdict: probeReport.verdict,
    safeModeActive: forcedSafeModeReason !== null,
    effectivePreset: initialSync.resolution.effectivePreset,
    activeTweakCount: initialSync.activeIds.length,
    delegated: delegationResult?.ok ?? false,
  });

  return ok({
    phase: 'phase-1-bootstrap-diagnostics',
    logger,
    configStore,
    registry,
    coordinator,
    diagnostics,
    crashLoopGuard,
    crashLoopDecision,
    probeReport,
    capabilities,
    safeModeActive: forcedSafeModeReason !== null,
    isSafeModeActive: () => coordinator.getLastSnapshot()?.resolution.safeModeActive ?? false,
    safeModeReasons,
    usedConfigFallback,
    initialSync,
    delegationResult,
    diagnosticsActive: () => diagEnabled,
    collectDiagnosticsSnapshot: () => diagnostics.collectSnapshot(),
    exportDiagnostics: (exportOpts = {}) =>
      exportSanitizedDiagnosticsReport({
        collector: diagnostics,
        logger,
        compatibility: probeReport,
        policy: coordinator.getLastSnapshot()?.resolution ?? initialSync.resolution,
        ...exportOpts,
      }),
    markStartupCompleted: async (nowMs) => {
      if (crashLoopGuard === null) {
        return ok(null);
      }
      return crashLoopGuard.markStartupCompleted(nowMs);
    },
    recoverFromCrashLoopSafeMode: async (mode, nowMs) => {
      if (crashLoopGuard === null) {
        return ok(null);
      }
      const recovered = await crashLoopGuard.recoverFromSafeMode(mode, nowMs);
      if (recovered.ok && !recovered.value.safeModeLatched) {
        const remainingReasons = safeModeReasons.filter(
          (r) =>
            !r.toLowerCase().includes('crash-loop') && !r.toLowerCase().includes('unrecovered'),
        );
        coordinator.setForcedSafeMode(
          remainingReasons.length > 0 ? remainingReasons.join('; ') : null,
        );
      }
      return recovered;
    },
    shutdown: () => coordinator.shutdown(),
  });
}
