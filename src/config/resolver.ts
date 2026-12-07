import {
  DEFAULT_PROTECTED_ACTIVITIES,
  type ProtectedActivity,
  type ProtectedActivityState,
  type RuntimeCapabilities,
} from '../contracts/runtime.ts';
import type { TweakRegistry } from '../registry/registry.ts';
import type { TweakDefinition, TweakEffectiveState } from '../registry/types.ts';
import type { PresetSelection } from './modes.ts';
import type { AerisarConfigV1, TweakOverrideChoice } from './schema.ts';

export interface ResolvedTweakDecision {
  readonly id: string;
  readonly definition: TweakDefinition;
  readonly requestedChoice: TweakOverrideChoice;
  readonly presetDefaultActive: boolean;
  readonly enabled: boolean;
  readonly effectiveState: TweakEffectiveState;
  readonly reason: string;
}

export interface PolicyConflictRecord {
  readonly tweakIds: readonly [string, string];
  readonly reason: string;
}

export interface RamAltmanResolutionSummary {
  readonly active: boolean;
  readonly unlocked: boolean;
  readonly eligibleVerifiedTweaks: readonly string[];
  readonly blockedMemoryTweaks: readonly string[];
  readonly statusNote: string;
}

export interface PolicyResolutionResult {
  readonly effectivePreset: PresetSelection;
  readonly displayPresetLabel: string;
  readonly isCustomDerived: boolean;
  readonly safeModeActive: boolean;
  readonly decisions: readonly ResolvedTweakDecision[];
  readonly enabledIds: readonly string[];
  readonly conflicts: readonly PolicyConflictRecord[];
  readonly ramAltman: RamAltmanResolutionSummary;
}

function isCapabilityCompatible(def: TweakDefinition, capabilities: RuntimeCapabilities): boolean {
  if (capabilities.topology === 'unknown') {
    return false;
  }
  if (!def.supportedPlatforms.includes(capabilities.platform)) {
    return false;
  }
  if (!def.supportedTopologies.includes(capabilities.topology)) {
    return false;
  }
  return true;
}

function isPresetDefaultActive(def: TweakDefinition, preset: PresetSelection): boolean {
  if (def.defaultPresets.includes(preset)) {
    return true;
  }
  if (preset === 'ram-altman' && def.memoryFirstEligible && def.maturity === 'verified-stable') {
    return true;
  }
  return false;
}

function findBlockingProtectedActivity(
  def: TweakDefinition,
  protectedActivities: ProtectedActivityState,
): ProtectedActivity | undefined {
  for (const activity of def.protectedByActivities) {
    if (protectedActivities[activity]) {
      return activity;
    }
  }
  return undefined;
}

interface CandidateDecision {
  readonly def: TweakDefinition;
  readonly requestedChoice: TweakOverrideChoice;
  readonly presetActive: boolean;
  readonly priorityTier: 1 | 2 | 3; // 3 = baseline stock-equivalent, 2 = explicit override, 1 = preset default
  readonly activationReason: string;
  blockedState?: TweakEffectiveState;
  blockedReason?: string;
}

export function resolvePolicy(
  config: AerisarConfigV1,
  registry: TweakRegistry,
  capabilities: RuntimeCapabilities,
  protectedActivities: ProtectedActivityState = DEFAULT_PROTECTED_ACTIVITIES,
): PolicyResolutionResult {
  const effectivePreset: PresetSelection =
    config.selectedPreset === 'ram-altman' && !config.ramAltmanUnlocked
      ? 'stock'
      : config.selectedPreset;

  const tweaks = registry.list();
  const symmetricConflicts = new Map<string, Set<string>>();
  for (const def of tweaks) {
    let set = symmetricConflicts.get(def.id);
    if (set === undefined) {
      set = new Set<string>();
      symmetricConflicts.set(def.id, set);
    }
    for (const conflictId of def.conflictsWith) {
      set.add(conflictId);
      let reverseSet = symmetricConflicts.get(conflictId);
      if (reverseSet === undefined) {
        reverseSet = new Set<string>();
        symmetricConflicts.set(conflictId, reverseSet);
      }
      reverseSet.add(def.id);
    }
  }

  let isCustomDerived = false;
  const candidateById = new Map<string, CandidateDecision>();
  const initialDecisions = new Map<string, ResolvedTweakDecision>();

  // Pass 1: Evaluate static/safety/maturity/activity gates independently of order.
  for (const def of tweaks) {
    const presetActive = isPresetDefaultActive(def, effectivePreset);
    const rawOverride = config.tweakOverrides[def.id];
    const requestedChoice: TweakOverrideChoice = rawOverride ?? 'inherit';

    if (requestedChoice === 'enabled' && !presetActive) {
      isCustomDerived = true;
    } else if (requestedChoice === 'disabled' && presetActive) {
      isCustomDerived = true;
    }

    const rejectGate = (effectiveState: TweakEffectiveState, reason: string): void => {
      initialDecisions.set(def.id, {
        id: def.id,
        definition: def,
        requestedChoice,
        presetDefaultActive: presetActive,
        enabled: false,
        effectiveState,
        reason,
      });
    };

    if (!isCapabilityCompatible(def, capabilities)) {
      rejectGate(
        'skipped-incompatible',
        `Skipped: incompatible with platform "${capabilities.platform}" or topology "${capabilities.topology}"`,
      );
      continue;
    }

    if (config.safeMode && !def.baselineStockEquivalent) {
      rejectGate('disabled', 'Disabled: Safe Mode forces stock-equivalent behavior');
      continue;
    }

    if (def.maturity === 'not-implemented') {
      rejectGate('not-implemented', 'Unavailable: feature is not implemented');
      continue;
    }

    if (def.maturity === 'research') {
      rejectGate(
        'research',
        'Disabled: research-only entry requires verification before activation',
      );
      continue;
    }

    if (def.maturity === 'experimental' && !config.allowExperimental) {
      rejectGate('experimental-gated', 'Blocked: requires explicit experimental opt-in');
      continue;
    }

    if (requestedChoice === 'disabled') {
      rejectGate('disabled', 'Disabled by explicit per-tweak override');
      continue;
    }

    const wantsEnabled = requestedChoice === 'enabled' || presetActive;
    if (!wantsEnabled) {
      rejectGate('disabled', `Not enabled in "${effectivePreset}" preset`);
      continue;
    }

    const blockingActivity = findBlockingProtectedActivity(def, protectedActivities);
    if (blockingActivity !== undefined && !def.baselineStockEquivalent) {
      rejectGate('protected', `Deferred: protected activity "${blockingActivity}" is active`);
      continue;
    }

    const priorityTier: 1 | 2 | 3 = def.baselineStockEquivalent
      ? 3
      : requestedChoice === 'enabled'
        ? 2
        : 1;

    const activationReason =
      requestedChoice === 'enabled'
        ? 'Enabled by explicit override'
        : def.baselineStockEquivalent
          ? 'Active stock-equivalent baseline contract'
          : `Enabled by "${effectivePreset}" preset`;

    candidateById.set(def.id, {
      def,
      requestedChoice,
      presetActive,
      priorityTier,
      activationReason,
    });
  }

  // Pass 2: Resolve conflicts by priority tier (baseline > explicit override > preset default).
  // Equal-tier conflicts fail closed for both entries and record an explicit conflict diagnostics item.
  const recordedConflictPairs = new Set<string>();
  const conflicts: PolicyConflictRecord[] = [];

  for (const candidate of candidateById.values()) {
    const conflictIds = symmetricConflicts.get(candidate.def.id);
    if (conflictIds === undefined) {
      continue;
    }

    for (const otherId of conflictIds) {
      const other = candidateById.get(otherId);
      if (other === undefined) {
        continue;
      }

      if (other.priorityTier > candidate.priorityTier) {
        candidate.blockedState = 'skipped-incompatible';
        candidate.blockedReason = `Skipped: superseded by higher-precedence conflicting tweak "${other.def.id}"`;
      } else if (other.priorityTier === candidate.priorityTier) {
        candidate.blockedState = 'skipped-incompatible';
        candidate.blockedReason = `Skipped: equal-precedence conflict with "${other.def.id}"`;

        const pairKey =
          candidate.def.id < other.def.id
            ? `${candidate.def.id}::${other.def.id}`
            : `${other.def.id}::${candidate.def.id}`;
        if (!recordedConflictPairs.has(pairKey)) {
          recordedConflictPairs.add(pairKey);
          const sortedPair: readonly [string, string] =
            candidate.def.id < other.def.id
              ? [candidate.def.id, other.def.id]
              : [other.def.id, candidate.def.id];
          conflicts.push({
            tweakIds: sortedPair,
            reason: `Equal-precedence conflict between "${sortedPair[0]}" and "${sortedPair[1]}"`,
          });
        }
      }
    }
  }

  // Pass 3: Propagate prerequisite checks in topological order so dependents of blocked tweaks also fail closed.
  const enabledSet = new Set<string>();
  const decisions: ResolvedTweakDecision[] = [];

  for (const def of tweaks) {
    const rejected = initialDecisions.get(def.id);
    if (rejected !== undefined) {
      decisions.push(rejected);
      continue;
    }

    const candidate = candidateById.get(def.id);
    if (candidate === undefined) {
      continue;
    }

    if (candidate.blockedState !== undefined && candidate.blockedReason !== undefined) {
      decisions.push({
        id: def.id,
        definition: def,
        requestedChoice: candidate.requestedChoice,
        presetDefaultActive: candidate.presetActive,
        enabled: false,
        effectiveState: candidate.blockedState,
        reason: candidate.blockedReason,
      });
      continue;
    }

    const missingPrereq = def.prerequisites.find((prereqId) => !enabledSet.has(prereqId));
    if (missingPrereq !== undefined) {
      decisions.push({
        id: def.id,
        definition: def,
        requestedChoice: candidate.requestedChoice,
        presetDefaultActive: candidate.presetActive,
        enabled: false,
        effectiveState: 'skipped-incompatible',
        reason: `Skipped: prerequisite "${missingPrereq}" is not active`,
      });
      continue;
    }

    enabledSet.add(def.id);
    decisions.push({
      id: def.id,
      definition: def,
      requestedChoice: candidate.requestedChoice,
      presetDefaultActive: candidate.presetActive,
      enabled: true,
      effectiveState: 'active',
      reason: candidate.activationReason,
    });
  }

  const eligibleVerifiedTweaks = tweaks
    .filter((t) => t.memoryFirstEligible && t.maturity === 'verified-stable')
    .map((t) => t.id);

  const blockedMemoryTweaks = tweaks
    .filter((t) => t.category === 'memory-cache' && t.maturity !== 'verified-stable')
    .map((t) => t.id);

  const ramAltmanActive = effectivePreset === 'ram-altman' && !config.safeMode;
  const statusNote =
    eligibleVerifiedTweaks.length === 0
      ? 'No additional verified memory-first optimizations are available yet; unverified memory tweaks remain disabled.'
      : `${eligibleVerifiedTweaks.length} verified memory-first optimization(s) eligible.`;

  const displayPresetLabel = config.safeMode
    ? 'Safe Mode'
    : isCustomDerived
      ? 'Custom'
      : effectivePreset === 'ram-altman'
        ? 'RAM Altman'
        : effectivePreset;

  return {
    effectivePreset,
    displayPresetLabel,
    isCustomDerived,
    safeModeActive: config.safeMode,
    decisions,
    enabledIds: [...enabledSet],
    conflicts,
    ramAltman: {
      active: ramAltmanActive,
      unlocked: config.ramAltmanUnlocked,
      eligibleVerifiedTweaks,
      blockedMemoryTweaks,
      statusNote,
    },
  };
}
