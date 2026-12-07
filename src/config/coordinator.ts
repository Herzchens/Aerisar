import {
  DEFAULT_PROTECTED_ACTIVITIES,
  type ProtectedActivityState,
  type RuntimeCapabilities,
} from '../contracts/runtime.ts';
import type { RingBufferLogger } from '../logging/logger.ts';
import type { TweakRegistry } from '../registry/registry.ts';
import type { TweakApplicationReport } from '../registry/types.ts';
import { resolvePolicy, type PolicyResolutionResult } from './resolver.ts';
import type { AerisarConfigV1 } from './schema.ts';
import type { ConfigStore } from './store.ts';

export interface PolicyCoordinatorOptions {
  readonly store: ConfigStore;
  readonly registry: TweakRegistry;
  readonly capabilities: RuntimeCapabilities;
  readonly logger: RingBufferLogger;
  readonly protectedActivities?: ProtectedActivityState;
  readonly dryRun?: boolean;
  readonly forcedSafeModeReason?: string | null;
}

export interface PolicySyncSnapshot {
  readonly effectiveConfig: AerisarConfigV1;
  readonly resolution: PolicyResolutionResult;
  readonly applyReport: TweakApplicationReport;
  readonly forcedSafeModeReason: string | null;
  readonly restartRequiredPendingIds: readonly string[];
  readonly activeIds: readonly string[];
  readonly syncCount: number;
}

export class PolicyExecutionCoordinator {
  readonly #store: ConfigStore;
  readonly #registry: TweakRegistry;
  readonly #logger: RingBufferLogger;
  readonly #dryRun: boolean;
  readonly #initialBootActiveIds = new Set<string>();
  #initializedBootBaseline = false;
  #capabilities: RuntimeCapabilities;
  #protectedActivities: ProtectedActivityState;
  #forcedSafeModeReason: string | null;
  #unsubscribe: (() => void) | null = null;
  #lastSnapshot: PolicySyncSnapshot | null = null;
  #syncCount = 0;

  constructor(options: PolicyCoordinatorOptions) {
    this.#store = options.store;
    this.#registry = options.registry;
    this.#logger = options.logger;
    this.#dryRun = options.dryRun ?? true;
    this.#capabilities = options.capabilities;
    this.#protectedActivities = options.protectedActivities ?? DEFAULT_PROTECTED_ACTIVITIES;
    this.#forcedSafeModeReason = options.forcedSafeModeReason ?? null;
  }

  start(): PolicySyncSnapshot {
    if (this.#unsubscribe === null) {
      this.#unsubscribe = this.#store.subscribe(() => {
        this.syncFromCommitted();
      });
    }
    return this.syncFromCommitted();
  }

  getLastSnapshot(): PolicySyncSnapshot | null {
    return this.#lastSnapshot;
  }

  getCapabilities(): RuntimeCapabilities {
    return this.#capabilities;
  }

  getProtectedActivities(): ProtectedActivityState {
    return this.#protectedActivities;
  }

  syncFromCommitted(): PolicySyncSnapshot {
    const committed = this.#store.getCommitted();
    const forcedSafe =
      this.#forcedSafeModeReason !== null || this.#capabilities.topology === 'unknown';
    const effectiveConfig: AerisarConfigV1 = forcedSafe
      ? { ...committed, safeMode: true }
      : committed;

    const resolution = resolvePolicy(
      effectiveConfig,
      this.#registry,
      this.#capabilities,
      this.#protectedActivities,
    );

    const beforeActive = new Set(this.#registry.getActiveIds());
    const applyReport = this.#registry.applyTargetIds(
      resolution.enabledIds,
      {
        capabilities: this.#capabilities,
        logger: this.#logger,
        dryRun: this.#dryRun,
        // The first synchronization is process startup, when restart-bound tweaks may apply.
        executionPhase: this.#initializedBootBaseline ? 'runtime' : 'startup',
      },
      effectiveConfig,
      this.#protectedActivities,
    );
    const afterActive = new Set(this.#registry.getActiveIds());

    if (!this.#initializedBootBaseline) {
      this.#initializedBootBaseline = true;
      for (const id of afterActive) {
        this.#initialBootActiveIds.add(id);
      }
    }

    const restartRequiredPendingIds: string[] = [];
    for (const decision of resolution.decisions) {
      if (!decision.definition.restartRequired) {
        continue;
      }
      const wasInitiallyActive = this.#initialBootActiveIds.has(decision.id);
      const isNowActive = afterActive.has(decision.id);
      const wasActiveBefore = beforeActive.has(decision.id);
      if (
        isNowActive !== wasInitiallyActive ||
        (decision.enabled && !isNowActive && !wasActiveBefore)
      ) {
        restartRequiredPendingIds.push(decision.id);
      }
    }

    for (const failure of applyReport.failed) {
      this.#logger.warn('policy', `Tweak execution isolated failure for ${failure.id}`, {
        code: failure.error.code,
        tweakId: failure.id,
        cause: failure.error.message,
      });
    }

    this.#syncCount += 1;
    const snapshot: PolicySyncSnapshot = {
      effectiveConfig,
      resolution,
      applyReport,
      forcedSafeModeReason:
        this.#forcedSafeModeReason ??
        (this.#capabilities.topology === 'unknown'
          ? 'Unknown host topology forces stock-equivalent Safe Mode'
          : null),
      restartRequiredPendingIds,
      activeIds: [...afterActive],
      syncCount: this.#syncCount,
    };
    this.#lastSnapshot = snapshot;
    return snapshot;
  }

  updateProtectedActivities(nextPatch: Partial<ProtectedActivityState>): PolicySyncSnapshot {
    this.#protectedActivities = {
      ...this.#protectedActivities,
      ...nextPatch,
    };
    return this.syncFromCommitted();
  }

  updateCapabilities(nextCapabilities: RuntimeCapabilities): PolicySyncSnapshot {
    this.#capabilities = nextCapabilities;
    return this.syncFromCommitted();
  }

  setForcedSafeMode(reason: string | null): PolicySyncSnapshot {
    this.#forcedSafeModeReason = reason;
    return this.syncFromCommitted();
  }

  shutdown(): TweakApplicationReport {
    if (this.#unsubscribe !== null) {
      this.#unsubscribe();
      this.#unsubscribe = null;
    }
    return this.#registry.rollbackAll({
      capabilities: this.#capabilities,
      logger: this.#logger,
      dryRun: this.#dryRun,
      // Process teardown is a restart boundary, so restart-bound tweaks revert too.
      executionPhase: 'startup',
    });
  }
}
