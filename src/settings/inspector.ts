import type { PolicyResolutionResult } from '../config/resolver.ts';
import type { TweakRegistry } from '../registry/registry.ts';
import {
  TWEAK_CATEGORIES,
  type TweakCategory,
  type TweakEffectiveState,
  type EvidenceMaturity,
} from '../registry/types.ts';

export interface InspectorRow {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly category: TweakCategory;
  readonly maturity: EvidenceMaturity;
  readonly requested: 'inherit' | 'enabled' | 'disabled';
  readonly effectiveState: TweakEffectiveState;
  readonly reason: string;
  readonly restartRequired: boolean;
  readonly historicalModuleId: string | null;
  readonly fingerprintNote: string | null;
  readonly prerequisites: readonly string[];
  readonly conflicts: readonly string[];
  readonly rollback: string;
  readonly expectedEffect: string;
  readonly canRequestEnable: boolean;
  readonly memoryFirst: boolean;
}

export interface InspectorGroup {
  readonly category: TweakCategory;
  readonly rows: readonly InspectorRow[];
}

// Returns presentation-only data, never executable registry callbacks.
export function buildInspector(
  resolution: PolicyResolutionResult,
  registry: TweakRegistry,
  query = '',
): readonly InspectorGroup[] {
  const matches = new Set(registry.list({ query }).map((definition) => definition.id));
  const groups: InspectorGroup[] = [];
  for (const category of TWEAK_CATEGORIES) {
    const rows: InspectorRow[] = [];
    for (const decision of resolution.decisions) {
      const def = decision.definition;
      if (def.category !== category || !matches.has(def.id)) {
        continue;
      }
      rows.push({
        id: def.id,
        title: def.title,
        description: def.description,
        category,
        maturity: def.maturity,
        requested: decision.requestedChoice,
        effectiveState:
          decision.enabled && registry.isActive(def.id) ? 'active' : decision.effectiveState,
        reason: decision.reason,
        restartRequired: def.restartRequired,
        historicalModuleId: def.historicalModuleId ?? null,
        fingerprintNote: def.structuralFingerprintNote ?? null,
        prerequisites: [...def.prerequisites],
        conflicts: [...def.conflictsWith],
        rollback: def.rollbackNote,
        expectedEffect: def.expectedEffect,
        memoryFirst: def.memoryFirstEligible,
        canRequestEnable:
          def.implemented !== false &&
          (def.maturity === 'verified-stable' || def.maturity === 'experimental') &&
          decision.effectiveState !== 'skipped-incompatible' &&
          decision.effectiveState !== 'protected' &&
          decision.effectiveState !== 'experimental-gated',
      });
    }
    if (rows.length > 0) {
      groups.push({ category, rows });
    }
  }
  return groups;
}
