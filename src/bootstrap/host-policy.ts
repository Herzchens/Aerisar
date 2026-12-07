import type { PrivacyMode, StartupMode } from '../config/modes.ts';
import type { RuntimeCapabilities } from '../contracts/runtime.ts';

export interface StartupEvidence {
  readonly exactHostContract: boolean;
  readonly localModulesComplete: boolean;
  readonly noRepairRequired: boolean;
  readonly nativeUpdateHookVerified: boolean;
  readonly manualRepairAvailable: boolean;
}

export interface StartupDecision {
  readonly requested: StartupMode;
  readonly effective: StartupMode;
  readonly reason: string;
}

export function resolveStartup(
  requested: StartupMode,
  capabilities: RuntimeCapabilities,
  evidence: StartupEvidence,
  safeMode: boolean,
): StartupDecision {
  if (requested === 'standard') {
    return { requested, effective: 'standard', reason: 'Native updater selected' };
  }
  if (
    safeMode ||
    capabilities.topology === 'unknown' ||
    capabilities.hostVersion === null ||
    capabilities.electronVersion === null ||
    !evidence.exactHostContract ||
    !evidence.localModulesComplete ||
    !evidence.noRepairRequired ||
    !evidence.nativeUpdateHookVerified ||
    !evidence.manualRepairAvailable
  ) {
    return { requested, effective: 'standard', reason: 'Startup safety prerequisites unavailable' };
  }
  // Until native adapter verification is complete, no alternative startup path is active.
  return { requested, effective: 'standard', reason: 'Alternate startup adapter not verified' };
}

export interface PrivacyDecision {
  readonly requested: PrivacyMode;
  readonly effective: PrivacyMode;
  readonly aerisarTelemetry: false;
  readonly typingPrivacyActive: false;
  readonly reason: string;
}

export function resolvePrivacy(requested: PrivacyMode, noTrackDetected: boolean): PrivacyDecision {
  return {
    requested,
    effective: 'standard',
    aerisarTelemetry: false,
    typingPrivacyActive: false,
    reason: noTrackDetected
      ? 'Preserve existing NoTrack integration; no overlapping hooks'
      : 'Native privacy hooks not verified; preserve stock behavior',
  };
}

export interface GraphicsStatus {
  readonly hardwareAcceleration: boolean | null;
  readonly webgl2: boolean | null;
  readonly state: 'available' | 'degraded' | 'unknown';
  readonly flagOverrides: readonly string[];
}

export function inspectGraphics(capabilities: RuntimeCapabilities): GraphicsStatus {
  const hardwareAcceleration = capabilities.gpuHardwareAccelerated;
  const webgl2 = capabilities.webgl2Available;
  return {
    hardwareAcceleration,
    webgl2,
    state:
      hardwareAcceleration === false || webgl2 === false
        ? 'degraded'
        : hardwareAcceleration === true && webgl2 === true
          ? 'available'
          : 'unknown',
    flagOverrides: [],
  };
}
