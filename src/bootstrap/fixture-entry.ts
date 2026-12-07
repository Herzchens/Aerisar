import { resolvePolicy, type PolicyResolutionResult } from '../config/resolver.ts';
import { ConfigStore } from '../config/store.ts';
import type { AerisarError } from '../contracts/errors.ts';
import { ok, type Result } from '../contracts/result.ts';
import {
  DEFAULT_PROTECTED_ACTIVITIES,
  DEFAULT_SUBSYSTEM_MATRIX,
  PHASE0_FIXTURE_CAPABILITIES,
  type ProtectedActivityState,
  type RuntimeCapabilities,
} from '../contracts/runtime.ts';
import { RingBufferLogger } from '../logging/logger.ts';
import { TweakRegistry } from '../registry/registry.ts';
import type { TweakApplicationReport } from '../registry/types.ts';
import { runElectronMainBootstrap, type ElectronMainAppInterface } from './electron-main.ts';

export * from './delegation.ts';
export * from './electron-main.ts';
export * from './phase1-bootstrap.ts';
export * from '../compatibility/asar-reader.ts';
export * from '../compatibility/crash-loop.ts';
export * from '../compatibility/path-guards.ts';
export * from '../compatibility/probe.ts';
export * from '../compatibility/release-verifier.ts';
export * from '../compatibility/topology.ts';
export * from '../compatibility/transactions.ts';
export * from '../config/coordinator.ts';
export * from '../config/persistence.ts';
export * from '../diagnostics/collector.ts';
export * from '../diagnostics/exporter.ts';
export * from '../diagnostics/probes.ts';

export interface Phase0BootstrapOptions {
  readonly rawConfig?: unknown;
  readonly capabilities?: RuntimeCapabilities;
  readonly protectedActivities?: ProtectedActivityState;
  readonly dryRun?: boolean;
}

export interface Phase0RuntimeFixture {
  readonly phase: 'phase-0-foundation';
  readonly observeOnly: true;
  readonly subsystems: typeof DEFAULT_SUBSYSTEM_MATRIX;
  readonly capabilities: RuntimeCapabilities;
  readonly logger: RingBufferLogger;
  readonly configStore: ConfigStore;
  readonly registry: TweakRegistry;
  readonly resolution: PolicyResolutionResult;
  readonly applyReport: TweakApplicationReport;
  readonly usedConfigFallback: boolean;
  readonly shutdown: () => TweakApplicationReport;
}

export function bootPhase0Fixture(
  options: Phase0BootstrapOptions = {},
): Result<Phase0RuntimeFixture, AerisarError> {
  const logger = new RingBufferLogger({ capacity: 128, minLevel: 'info' });
  const capabilities = options.capabilities ?? PHASE0_FIXTURE_CAPABILITIES;
  const protectedActivities = options.protectedActivities ?? DEFAULT_PROTECTED_ACTIVITIES;
  const dryRun = options.dryRun ?? true;

  const storeInit =
    options.rawConfig !== undefined
      ? ConfigStore.fromUnknown(options.rawConfig)
      : { store: ConfigStore.createDefault(), usedFallback: false };

  if (storeInit.usedFallback) {
    logger.warn('bootstrap', 'Invalid configuration input; fell back to stock defaults', {
      code: storeInit.error?.code ?? 'UNKNOWN',
    });
  }

  const registryRes = TweakRegistry.create();
  if (!registryRes.ok) {
    return registryRes;
  }

  const registry = registryRes.value;
  const committed = storeInit.store.getCommitted();
  const resolution = resolvePolicy(committed, registry, capabilities, protectedActivities);

  const applyReport = registry.applyTargetIds(resolution.enabledIds, {
    capabilities,
    logger,
    dryRun,
  });

  logger.info('bootstrap', 'Initialized Phase 0 observe-only Aerisar fixture', {
    topology: capabilities.topology,
    platform: capabilities.platform,
    effectivePreset: resolution.effectivePreset,
    enabledCount: resolution.enabledIds.length,
    failedCount: applyReport.failed.length,
  });

  return ok({
    phase: 'phase-0-foundation',
    observeOnly: true,
    subsystems: DEFAULT_SUBSYSTEM_MATRIX,
    capabilities,
    logger,
    configStore: storeInit.store,
    registry,
    resolution,
    applyReport,
    usedConfigFallback: storeInit.usedFallback,
    shutdown: () =>
      registry.rollbackAll({
        capabilities,
        logger,
        dryRun,
      }),
  });
}

function tryAutoBootElectronMain(): void {
  const proc = process as NodeJS.Process & { readonly type?: string };
  if (
    typeof process.versions['electron'] !== 'string' ||
    proc.type !== 'browser' ||
    process.env['AERISAR_DISABLE_AUTOBOOT'] === '1'
  ) {
    return;
  }
  if (typeof require !== 'function' || typeof module === 'undefined' || require.main !== module) {
    return;
  }
  try {
    // Load Electron only when running inside official Electron browser/main entrypoint.
    const electronMod = require('electron') as { readonly app?: ElectronMainAppInterface };
    if (electronMod.app === undefined) {
      return;
    }
    const appInterface = electronMod.app;
    runElectronMainBootstrap({
      currentEntryFilename: __filename,
      app: {
        getPath: (name) => appInterface.getPath(name),
        ...(typeof appInterface.setAppPath === 'function'
          ? { setAppPath: (p) => appInterface.setAppPath?.(p) }
          : {}),
        ...(typeof appInterface.isHardwareAccelerationEnabled === 'function'
          ? {
              isHardwareAccelerationEnabled: () =>
                Boolean(appInterface.isHardwareAccelerationEnabled?.()),
            }
          : {}),
        ...(typeof appInterface.getGPUFeatureStatus === 'function'
          ? { getGPUFeatureStatus: () => appInterface.getGPUFeatureStatus?.() ?? {} }
          : {}),
        ...(typeof appInterface.getAppMetrics === 'function'
          ? { getAppMetrics: () => appInterface.getAppMetrics?.() ?? [] }
          : {}),
        ...(typeof appInterface.whenReady === 'function'
          ? { whenReady: () => appInterface.whenReady?.() ?? Promise.resolve() }
          : {}),
      },
      forbidLiveDiscordInStateDir: false,
      setMainModuleFilename: (entryFilename) => {
        if (require.main !== undefined) {
          require.main.filename = entryFilename;
        }
      },
      loadEntry: (entryPath) => require(entryPath) as unknown,
    });
  } catch {
    // Fail closed without throwing uncaught reload loops if Electron main bootstrap cannot attach
  }
}

tryAutoBootElectronMain();
