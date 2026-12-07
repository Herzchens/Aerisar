import {
  DEFAULT_PROTECTED_ACTIVITIES,
  type ProtectedActivity,
  type ProtectedActivityState,
  type RuntimeCapabilities,
} from '../contracts/runtime.ts';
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
    if (protectedActivities[activity] !== 'inactive') {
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
}

export interface PolicyTweakSource {
  readonly list: () => readonly TweakDefinition[];
}

export function resolvePolicy(
  config: AerisarConfigV1,
  registry: PolicyTweakSource,
  capabilities: RuntimeCapabilities,
  protectedActivities: ProtectedActivityState = DEFAULT_PROTECTED_ACTIVITIES,
): PolicyResolutionResult {
  const effectivePreset: PresetSelection =
    config.selectedPreset === 'ram-altman' && !config.ramAltmanUnlocked
      ? 'stock'
      : config.selectedPreset;

  const tweaks = registry.list();
  const defById = new Map<string, TweakDefinition>(tweaks.map((def) => [def.id, def]));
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

    if (def.implemented === false) {
      rejectGate('not-implemented', 'Unavailable: implementation pending verification');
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
      rejectGate(
        'protected',
        `Deferred: protected activity "${blockingActivity}" is active or unknown`,
      );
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

  // Pass 2 & 3: Iteratively prune unsatisfied prerequisites and resolve conflicts from
  // highest tier down (baseline > explicit override > preset default) until fixed point.
  // If a lower-tier conflict loser breaks a dependent's prerequisite, the dependent is pruned
  // and conflicts are recomputed so dead dependents never falsely suppress live tweaks.
  const permanentlyRejected = new Map<
    string,
    { readonly state: TweakEffectiveState; readonly reason: string }
  >();
  let finalSurvivors = new Map<string, CandidateDecision>();
  let finalTierBlocked = new Map<
    string,
    { readonly state: TweakEffectiveState; readonly reason: string }
  >();
  let finalConflicts: PolicyConflictRecord[] = [];

  for (let iteration = 0; iteration <= tweaks.length; iteration += 1) {
    const working = new Map<string, CandidateDecision>();
    for (const def of tweaks) {
      const candidate = candidateById.get(def.id);
      if (candidate !== undefined && !permanentlyRejected.has(def.id)) {
        working.set(def.id, candidate);
      }
    }

    // Fixed-point prerequisite pruning over surviving candidates (independent of registry ordering)
    let prunedWorking = false;
    do {
      prunedWorking = false;
      for (const def of tweaks) {
        if (!working.has(def.id)) {
          continue;
        }
        const missingPrereq = def.prerequisites.find((prereqId) => !working.has(prereqId));
        if (missingPrereq !== undefined) {
          working.delete(def.id);
          permanentlyRejected.set(def.id, {
            state: 'skipped-incompatible',
            reason: `Skipped: prerequisite "${missingPrereq}" is not active`,
          });
          prunedWorking = true;
        }
      }
    } while (prunedWorking);

    const survivors = new Map(working);
    const tierBlocked = new Map<
      string,
      { readonly state: TweakEffectiveState; readonly reason: string }
    >();
    const blockedPeers = new Map<
      string,
      { readonly kind: 'higher' | 'equal'; readonly peers: readonly string[] }
    >();
    const tierConflicts: PolicyConflictRecord[] = [];
    const recordedConflictPairs = new Set<string>();

    for (const tier of [3, 2, 1] as const) {
      const higherBlocked: Array<readonly [string, readonly string[]]> = [];
      for (const def of tweaks) {
        const candidate = survivors.get(def.id);
        if (candidate === undefined || candidate.priorityTier !== tier) {
          continue;
        }
        const conflictIds = symmetricConflicts.get(def.id);
        if (conflictIds === undefined) {
          continue;
        }
        const supersedingIds: string[] = [];
        for (const otherDef of tweaks) {
          if (!conflictIds.has(otherDef.id)) {
            continue;
          }
          const other = survivors.get(otherDef.id);
          if (other !== undefined && other.priorityTier > tier) {
            supersedingIds.push(otherDef.id);
          }
        }
        if (supersedingIds.length > 0) {
          higherBlocked.push([def.id, supersedingIds]);
        }
      }

      for (const [blockedId, blockerIds] of higherBlocked) {
        const primaryBlocker = blockerIds[0] ?? '';
        survivors.delete(blockedId);
        tierBlocked.set(blockedId, {
          state: 'skipped-incompatible',
          reason: `Skipped: superseded by higher-precedence conflicting tweak "${primaryBlocker}"`,
        });
        blockedPeers.set(blockedId, { kind: 'higher', peers: blockerIds });
      }

      const equalBlocked: Array<readonly [string, readonly string[]]> = [];
      for (const def of tweaks) {
        const candidate = survivors.get(def.id);
        if (candidate === undefined || candidate.priorityTier !== tier) {
          continue;
        }
        const conflictIds = symmetricConflicts.get(def.id);
        if (conflictIds === undefined) {
          continue;
        }
        const equalConflictIds: string[] = [];
        for (const otherDef of tweaks) {
          if (!conflictIds.has(otherDef.id)) {
            continue;
          }
          const other = survivors.get(otherDef.id);
          if (other !== undefined && other.priorityTier === tier) {
            equalConflictIds.push(otherDef.id);
            const sortedPair: readonly [string, string] =
              def.id < otherDef.id ? [def.id, otherDef.id] : [otherDef.id, def.id];
            const pairKey = `${sortedPair[0]}::${sortedPair[1]}`;
            if (!recordedConflictPairs.has(pairKey)) {
              recordedConflictPairs.add(pairKey);
              tierConflicts.push({
                tweakIds: sortedPair,
                reason: `Equal-precedence conflict between "${sortedPair[0]}" and "${sortedPair[1]}"`,
              });
            }
          }
        }
        if (equalConflictIds.length > 0) {
          equalBlocked.push([def.id, equalConflictIds]);
        }
      }

      for (const [blockedId, peerIds] of equalBlocked) {
        const primaryPeer = peerIds[0] ?? '';
        survivors.delete(blockedId);
        tierBlocked.set(blockedId, {
          state: 'skipped-incompatible',
          reason: `Skipped: equal-precedence conflict with "${primaryPeer}"`,
        });
        blockedPeers.set(blockedId, { kind: 'equal', peers: peerIds });
      }
    }

    // Compute the subset of survivors whose transitive prerequisites all remain in survivors.
    const validSurvivors = new Set<string>();
    let addedValid = false;
    do {
      addedValid = false;
      for (const def of tweaks) {
        if (!survivors.has(def.id) || validSurvivors.has(def.id)) {
          continue;
        }
        if (def.prerequisites.every((prereqId) => validSurvivors.has(prereqId))) {
          validSurvivors.add(def.id);
          addedValid = true;
        }
      }
    } while (addedValid);

    if (validSurvivors.size === survivors.size) {
      finalSurvivors = survivors;
      finalTierBlocked = tierBlocked;
      finalConflicts = tierConflicts;
      break;
    }

    // Identify unconditionally dead nodes so temporary conflict losers whose blockers themselves
    // lack prerequisites can recover on the next pass.
    const unconditionallyDead = new Set<string>();
    for (const def of tweaks) {
      const info = blockedPeers.get(def.id);
      if (info === undefined) {
        continue;
      }
      if (info.kind === 'higher') {
        if (info.peers.some((peerId) => validSurvivors.has(peerId))) {
          unconditionallyDead.add(def.id);
        }
      } else if (def.prerequisites.every((prereqId) => validSurvivors.has(prereqId))) {
        const peerIsReady = info.peers.some((peerId) => {
          const peerDef = defById.get(peerId);
          return (
            peerDef !== undefined &&
            peerDef.prerequisites.every((prereqId) => validSurvivors.has(prereqId))
          );
        });
        if (peerIsReady) {
          unconditionallyDead.add(def.id);
        }
      }
    }

    let propagatedDead = false;
    do {
      propagatedDead = false;
      for (const def of tweaks) {
        if (!working.has(def.id) || unconditionallyDead.has(def.id)) {
          continue;
        }
        if (def.prerequisites.some((prereqId) => unconditionallyDead.has(prereqId))) {
          unconditionallyDead.add(def.id);
          propagatedDead = true;
        }
      }
    } while (propagatedDead);

    let rejectedAny = false;
    for (const def of tweaks) {
      if (!survivors.has(def.id) || validSurvivors.has(def.id)) {
        continue;
      }
      if (unconditionallyDead.has(def.id)) {
        const missingPrereq =
          def.prerequisites.find((prereqId) => !validSurvivors.has(prereqId)) ??
          def.prerequisites[0] ??
          '';
        permanentlyRejected.set(def.id, {
          state: 'skipped-incompatible',
          reason: `Skipped: prerequisite "${missingPrereq}" is not active`,
        });
        rejectedAny = true;
      }
    }

    // Break symmetric mutual-contradiction cycles where broken blockers depend on each other's victims.
    if (!rejectedAny) {
      for (const def of tweaks) {
        if (!survivors.has(def.id) || validSurvivors.has(def.id)) {
          continue;
        }
        const missingPrereq =
          def.prerequisites.find((prereqId) => !validSurvivors.has(prereqId)) ??
          def.prerequisites[0] ??
          '';
        permanentlyRejected.set(def.id, {
          state: 'skipped-incompatible',
          reason: `Skipped: prerequisite "${missingPrereq}" is not active`,
        });
      }
    }
  }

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

    const permBlocked = permanentlyRejected.get(def.id);
    if (permBlocked !== undefined) {
      decisions.push({
        id: def.id,
        definition: def,
        requestedChoice: candidate.requestedChoice,
        presetDefaultActive: candidate.presetActive,
        enabled: false,
        effectiveState: permBlocked.state,
        reason: permBlocked.reason,
      });
      continue;
    }

    const conflictBlocked = finalTierBlocked.get(def.id);
    if (conflictBlocked !== undefined) {
      decisions.push({
        id: def.id,
        definition: def,
        requestedChoice: candidate.requestedChoice,
        presetDefaultActive: candidate.presetActive,
        enabled: false,
        effectiveState: conflictBlocked.state,
        reason: conflictBlocked.reason,
      });
      continue;
    }

    if (!finalSurvivors.has(def.id)) {
      decisions.push({
        id: def.id,
        definition: def,
        requestedChoice: candidate.requestedChoice,
        presetDefaultActive: candidate.presetActive,
        enabled: false,
        effectiveState: 'skipped-incompatible',
        reason: 'Skipped: unresolved policy constraint',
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
      effectiveState: 'eligible',
      reason: candidate.activationReason,
    });
  }

  const eligibleVerifiedSet = new Set(
    tweaks
      .filter((t) => {
        if (!t.memoryFirstEligible || t.maturity !== 'verified-stable' || t.implemented === false) {
          return false;
        }
        if (effectivePreset === 'ram-altman') {
          return enabledSet.has(t.id);
        }
        return (
          isCapabilityCompatible(t, capabilities) &&
          !config.safeMode &&
          findBlockingProtectedActivity(t, protectedActivities) === undefined
        );
      })
      .map((t) => t.id),
  );
  const eligibleVerifiedTweaks = [...eligibleVerifiedSet];

  const blockedMemoryTweaks = tweaks
    .filter(
      (t) =>
        (t.memoryFirstEligible || t.category === 'memory-cache') && !eligibleVerifiedSet.has(t.id),
    )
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
    conflicts: finalConflicts,
    ramAltman: {
      active: ramAltmanActive,
      unlocked: config.ramAltmanUnlocked,
      eligibleVerifiedTweaks,
      blockedMemoryTweaks,
      statusNote,
    },
  };
}
