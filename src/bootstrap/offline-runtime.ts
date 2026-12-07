import { ConfigStore } from '../config/store.ts';
import type { AerisarError } from '../contracts/errors.ts';
import { ok, type Result } from '../contracts/result.ts';
import {
  DEFAULT_PROTECTED_ACTIVITIES,
  PHASE0_FIXTURE_CAPABILITIES,
  type ProtectedActivityState,
  type RuntimeCapabilities,
} from '../contracts/runtime.ts';
import { ProcessMetricBuffer, type DiagnosticRole } from '../diagnostics/metrics.ts';
import { sampleCurrentProcess } from '../diagnostics/process-probe.ts';
import { ResourceGovernor, type ActivityObservation, type GovernorDecision } from '../governor/activity.ts';
import { TweakRegistry } from '../registry/registry.ts';
import { SettingsController } from '../settings/controller.ts';
import { inspectGraphics, resolvePrivacy, resolveStartup } from './host-policy.ts';

export interface OfflineRuntimeOptions {
  readonly rawConfig?: unknown;
  readonly capabilities?: RuntimeCapabilities;
  readonly metricCapacity?: number;
}

export function createOfflineRuntime(options: OfflineRuntimeOptions = {}) {
  const initialized = options.rawConfig === undefined
    ? { store: ConfigStore.createDefault(), usedFallback: false }
    : ConfigStore.fromUnknown(options.rawConfig);
  const registered = TweakRegistry.create();
  if (!registered.ok) {
    return registered;
  }
  const registry = registered.value;
  const capabilities = structuredClone(options.capabilities ?? PHASE0_FIXTURE_CAPABILITIES);
  const metrics = new ProcessMetricBuffer(options.metricCapacity);
  const governor = new ResourceGovernor();
  let protectedActivities: ProtectedActivityState = { ...DEFAULT_PROTECTED_ACTIVITIES };
  const settings = new SettingsController(initialized.store, registry, () => ({
    capabilities,
    protectedActivities,
  }));

  function observe(input: ActivityObservation): boolean {
    const accepted = governor.observe(input);
    protectedActivities = accepted ? { ...input.protectedActivities } : { ...DEFAULT_PROTECTED_ACTIVITIES };
    return accepted;
  }

  function sample(generation: number, role: DiagnosticRole, nowMs?: number): boolean {
    return metrics.record(sampleCurrentProcess(generation, role, nowMs).sample);
  }

  function status(nowMs: number) {
    const config = initialized.store.getCommitted();
    return {
      observeOnly: true as const,
      usedConfigFallback: initialized.usedFallback,
      startup: resolveStartup(config.startupMode, capabilities, {
        exactHostContract: false,
        localModulesComplete: false,
        noRepairRequired: false,
        nativeUpdateHookVerified: false,
        manualRepairAvailable: false,
      }, config.safeMode),
      privacy: resolvePrivacy(config.privacyMode, false),
      graphics: inspectGraphics(capabilities),
      governor: governor.evaluate(nowMs),
      metrics: metrics.snapshot(),
      activeIds: registry.getActiveIds(),
    };
  }

  return ok({
    kind: 'offline-runtime' as const,
    observeOnly: true as const,
    settings,
    observe,
    sample,
    status,
    clearDiagnostics: () => metrics.clear(),
    evaluateGovernor: (nowMs: number): GovernorDecision => governor.evaluate(nowMs),
  });
}

export type OfflineRuntimeResult = ReturnType<typeof createOfflineRuntime>;
export type OfflineRuntime = Extract<OfflineRuntimeResult, { ok: true }>['value'];
export type OfflineRuntimeFactory = (options?: OfflineRuntimeOptions) => Result<OfflineRuntime, AerisarError>;
