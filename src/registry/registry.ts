import { resolvePolicy } from '../config/resolver.ts';
import { DEFAULT_CONFIG_V1, type AerisarConfigV1 } from '../config/schema.ts';
import { createAerisarError, type AerisarError } from '../contracts/errors.ts';
import { err, ok, tryCatch, type Result } from '../contracts/result.ts';
import { DEFAULT_PROTECTED_ACTIVITIES, type ProtectedActivityState } from '../contracts/runtime.ts';
import { PHASE0_BUILTIN_TWEAKS } from './builtin-tweaks.ts';
import type {
  TweakApplicationReport,
  TweakDefinition,
  TweakExecutionContext,
  TweakFilterOptions,
} from './types.ts';

function validateAndSortTweakGraph(
  definitions: readonly TweakDefinition[],
): Result<readonly TweakDefinition[], AerisarError> {
  const byId = new Map<string, TweakDefinition>();
  for (const def of definitions) {
    if (byId.has(def.id)) {
      return err(
        createAerisarError('REGISTRY_DUPLICATE_ID', `Duplicate tweak ID "${def.id}" in registry`, {
          metadata: { tweakId: def.id },
        }),
      );
    }
    byId.set(def.id, def);
  }

  for (const def of definitions) {
    for (const prereq of def.prerequisites) {
      if (prereq === def.id) {
        return err(
          createAerisarError('REGISTRY_INVALID_GRAPH', `Tweak "${def.id}" cannot depend on itself`),
        );
      }
      if (!byId.has(prereq)) {
        return err(
          createAerisarError(
            'REGISTRY_INVALID_GRAPH',
            `Tweak "${def.id}" references missing prerequisite "${prereq}"`,
            { metadata: { tweakId: def.id, prerequisite: prereq } },
          ),
        );
      }
    }
    for (const conflictId of def.conflictsWith) {
      if (conflictId === def.id) {
        return err(
          createAerisarError(
            'REGISTRY_INVALID_GRAPH',
            `Tweak "${def.id}" cannot conflict with itself`,
          ),
        );
      }
      if (!byId.has(conflictId)) {
        return err(
          createAerisarError(
            'REGISTRY_INVALID_GRAPH',
            `Tweak "${def.id}" references missing conflict "${conflictId}"`,
            { metadata: { tweakId: def.id, conflictId } },
          ),
        );
      }
    }
  }

  // Detect prerequisite cycles using 3-color DFS (0 = unvisited, 1 = visiting, 2 = done)
  // and build a topological ordering with prerequisites placed before dependents.
  const state = new Map<string, 0 | 1 | 2>();
  const sorted: TweakDefinition[] = [];

  function visit(id: string): Result<void, AerisarError> {
    const current = state.get(id) ?? 0;
    if (current === 1) {
      return err(
        createAerisarError(
          'REGISTRY_INVALID_GRAPH',
          `Prerequisite cycle detected involving "${id}"`,
          { metadata: { tweakId: id } },
        ),
      );
    }
    if (current === 2) {
      return ok(undefined);
    }
    state.set(id, 1);
    const def = byId.get(id);
    if (def !== undefined) {
      for (const prereq of def.prerequisites) {
        const res = visit(prereq);
        if (!res.ok) {
          return res;
        }
      }
      sorted.push(def);
    }
    state.set(id, 2);
    return ok(undefined);
  }

  for (const def of definitions) {
    const res = visit(def.id);
    if (!res.ok) {
      return res;
    }
  }

  return ok(sorted);
}

export class TweakRegistry {
  readonly #byId: ReadonlyMap<string, TweakDefinition>;
  readonly #ordered: readonly TweakDefinition[];
  readonly #symmetricConflicts: ReadonlyMap<string, ReadonlySet<string>>;
  readonly #activeIds = new Set<string>();

  private constructor(definitions: readonly TweakDefinition[]) {
    const map = new Map<string, TweakDefinition>();
    const conflicts = new Map<string, Set<string>>();
    for (const def of definitions) {
      map.set(def.id, def);
      let set = conflicts.get(def.id);
      if (set === undefined) {
        set = new Set<string>();
        conflicts.set(def.id, set);
      }
      for (const conflictId of def.conflictsWith) {
        set.add(conflictId);
        let reverse = conflicts.get(conflictId);
        if (reverse === undefined) {
          reverse = new Set<string>();
          conflicts.set(conflictId, reverse);
        }
        reverse.add(def.id);
      }
    }
    this.#byId = map;
    this.#ordered = [...definitions];
    this.#symmetricConflicts = conflicts;
  }

  static create(
    definitions: readonly TweakDefinition[] = PHASE0_BUILTIN_TWEAKS,
  ): Result<TweakRegistry, AerisarError> {
    const graphValidation = validateAndSortTweakGraph(definitions);
    if (!graphValidation.ok) {
      return graphValidation;
    }
    return ok(new TweakRegistry(graphValidation.value));
  }

  list(filter: TweakFilterOptions = {}): readonly TweakDefinition[] {
    const normalizedQuery = filter.query?.trim().toLowerCase() ?? '';
    return this.#ordered.filter((def) => {
      if (filter.category !== undefined && def.category !== filter.category) {
        return false;
      }
      if (filter.maturity !== undefined && def.maturity !== filter.maturity) {
        return false;
      }
      if (normalizedQuery.length > 0) {
        const haystack =
          `${def.id} ${def.title} ${def.description} ${def.historicalModuleId ?? ''}`.toLowerCase();
        if (!haystack.includes(normalizedQuery)) {
          return false;
        }
      }
      return true;
    });
  }

  get(id: string): TweakDefinition | undefined {
    return this.#byId.get(id);
  }

  isActive(id: string): boolean {
    return this.#activeIds.has(id);
  }

  getActiveIds(): readonly string[] {
    return [...this.#activeIds];
  }

  applyTargetIds(
    targetIds: readonly string[],
    ctx: TweakExecutionContext,
    config: AerisarConfigV1,
    protectedActivities: ProtectedActivityState = DEFAULT_PROTECTED_ACTIVITIES,
  ): TweakApplicationReport {
    const policy = resolvePolicy(config, this, ctx.capabilities, protectedActivities);
    const policyAllowed = new Set(policy.enabledIds);
    // A dry run is a plan, not an execution. No handler may be called or real state changed.
    const activeIds = ctx.dryRun ? new Set(this.#activeIds) : this.#activeIds;
    const plannedApplyIds: string[] = [];
    const plannedRevertIds: string[] = [];
    const pendingRestartIds: string[] = [];
    const rollbackFailedIds: string[] = [];
    const requestedSet = new Set(targetIds);
    const appliedIds: string[] = [];
    const revertedIds: string[] = [];
    const failed: Array<{ readonly id: string; readonly error: AerisarError }> = [];

    for (const requestedId of requestedSet) {
      if (!this.#byId.has(requestedId)) {
        failed.push({
          id: requestedId,
          error: createAerisarError(
            'TWEAK_UNAVAILABLE',
            `Unknown tweak ID "${requestedId}" passed to applyTargetIds`,
            { metadata: { tweakId: requestedId } },
          ),
        });
      }
    }

    // Pre-filter runnable targets before checking mutual conflicts so non-executable entries
    // do not falsely poison runnable targets.
    const runnableRequested = new Set<string>();
    for (const def of this.#ordered) {
      if (!requestedSet.has(def.id)) {
        continue;
      }
      if (
        (def.maturity !== 'verified-stable' && def.maturity !== 'experimental') ||
        def.implemented === false
      ) {
        failed.push({
          id: def.id,
          error: createAerisarError(
            'TWEAK_UNAVAILABLE',
            `Tweak "${def.id}" has maturity "${def.maturity}" and cannot be executed`,
            { metadata: { tweakId: def.id, maturity: def.maturity } },
          ),
        });
        continue;
      }
      if (!policyAllowed.has(def.id)) {
        const decision = policy.decisions.find((item) => item.id === def.id);
        failed.push({
          id: def.id,
          error: createAerisarError(
            decision?.effectiveState === 'skipped-incompatible'
              ? 'CONFLICT_DETECTED'
              : 'TWEAK_UNAVAILABLE',
            decision?.reason ?? 'Tweak is not eligible under current policy',
          ),
        });
        continue;
      }
      runnableRequested.add(def.id);
    }

    // Validate runnable target set against internal conflicts and prerequisites
    const eligibleTargets = new Set<string>();
    for (const def of this.#ordered) {
      if (!runnableRequested.has(def.id)) {
        continue;
      }

      const conflicts = this.#symmetricConflicts.get(def.id);
      let conflictingTarget: string | undefined;
      if (conflicts !== undefined) {
        for (const candidateConflict of conflicts) {
          if (runnableRequested.has(candidateConflict)) {
            conflictingTarget = candidateConflict;
            break;
          }
        }
      }
      if (conflictingTarget !== undefined) {
        failed.push({
          id: def.id,
          error: createAerisarError(
            'CONFLICT_DETECTED',
            `Tweak "${def.id}" conflicts with target tweak "${conflictingTarget}"`,
            { metadata: { tweakId: def.id, conflictId: conflictingTarget } },
          ),
        });
        continue;
      }

      const missingTargetPrereq = def.prerequisites.find((prereq) => !eligibleTargets.has(prereq));
      if (missingTargetPrereq !== undefined) {
        failed.push({
          id: def.id,
          error: createAerisarError(
            'CONFLICT_DETECTED',
            `Tweak "${def.id}" requires eligible prerequisite "${missingTargetPrereq}"`,
            { metadata: { tweakId: def.id, prerequisite: missingTargetPrereq } },
          ),
        });
        continue;
      }

      eligibleTargets.add(def.id);
    }

    // Revert active tweaks that are no longer eligible (reverse topological order: dependents first)
    const activeSnapshot = this.#ordered.filter((def) => activeIds.has(def.id)).toReversed();

    for (const def of activeSnapshot) {
      const missingPrereqInEligible = def.prerequisites.some(
        (prereq) => !eligibleTargets.has(prereq),
      );
      if (eligibleTargets.has(def.id) && !missingPrereqInEligible) {
        continue;
      }

      if (def.restartRequired && ctx.executionPhase !== 'startup') {
        pendingRestartIds.push(def.id);
        continue;
      }

      let activeDependentId: string | undefined;
      for (const activeId of activeIds) {
        if (activeId === def.id) {
          continue;
        }
        const activeDef = this.#byId.get(activeId);
        if (activeDef !== undefined && activeDef.prerequisites.includes(def.id)) {
          activeDependentId = activeId;
          break;
        }
      }
      if (activeDependentId !== undefined) {
        rollbackFailedIds.push(def.id);
        failed.push({
          id: def.id,
          error: createAerisarError(
            'CONFLICT_DETECTED',
            `Cannot revert "${def.id}" while dependent "${activeDependentId}" remains active`,
            { metadata: { tweakId: def.id, dependentId: activeDependentId } },
          ),
        });
        continue;
      }

      if (ctx.dryRun) {
        activeIds.delete(def.id);
        plannedRevertIds.push(def.id);
        continue;
      }

      const outcome = tryCatch(
        () => def.revert(ctx),
        (cause) =>
          createAerisarError('TWEAK_EXECUTION_FAILED', `Unhandled throw reverting "${def.id}"`, {
            cause,
            metadata: { tweakId: def.id },
          }),
      );
      if (!outcome.ok) {
        failed.push({ id: def.id, error: outcome.error });
        rollbackFailedIds.push(def.id);
        continue;
      }
      if (!outcome.value.ok) {
        failed.push({ id: def.id, error: outcome.value.error });
        rollbackFailedIds.push(def.id);
        continue;
      }
      activeIds.delete(def.id);
      revertedIds.push(def.id);
    }

    // Apply eligible targets in topological order while enforcing live active invariants
    for (const def of this.#ordered) {
      if (!eligibleTargets.has(def.id) || activeIds.has(def.id)) {
        continue;
      }

      if (def.restartRequired && ctx.executionPhase !== 'startup') {
        pendingRestartIds.push(def.id);
        continue;
      }

      const inactivePrereq = def.prerequisites.find((prereq) => !activeIds.has(prereq));
      if (inactivePrereq !== undefined) {
        failed.push({
          id: def.id,
          error: createAerisarError(
            'CONFLICT_DETECTED',
            `Cannot apply "${def.id}" because prerequisite "${inactivePrereq}" is not active`,
            { metadata: { tweakId: def.id, prerequisite: inactivePrereq } },
          ),
        });
        continue;
      }

      const conflicts = this.#symmetricConflicts.get(def.id);
      let activeConflict: string | undefined;
      if (conflicts !== undefined) {
        for (const candidateConflict of conflicts) {
          if (activeIds.has(candidateConflict)) {
            activeConflict = candidateConflict;
            break;
          }
        }
      }
      if (activeConflict !== undefined) {
        failed.push({
          id: def.id,
          error: createAerisarError(
            'CONFLICT_DETECTED',
            `Cannot apply "${def.id}" because conflicting tweak "${activeConflict}" is active`,
            { metadata: { tweakId: def.id, conflictId: activeConflict } },
          ),
        });
        continue;
      }

      if (ctx.dryRun) {
        activeIds.add(def.id);
        plannedApplyIds.push(def.id);
        continue;
      }

      const outcome = tryCatch(
        () => def.apply(ctx),
        (cause) =>
          createAerisarError('TWEAK_EXECUTION_FAILED', `Unhandled throw applying "${def.id}"`, {
            cause,
            metadata: { tweakId: def.id },
          }),
      );
      if (!outcome.ok) {
        failed.push({ id: def.id, error: outcome.error });
        continue;
      }
      if (!outcome.value.ok) {
        failed.push({ id: def.id, error: outcome.value.error });
        continue;
      }
      activeIds.add(def.id);
      appliedIds.push(def.id);
    }

    return {
      appliedIds,
      revertedIds,
      plannedApplyIds,
      plannedRevertIds,
      pendingRestartIds,
      rollbackFailedIds,
      activeIds: this.getActiveIds(),
      failed,
    };
  }

  rollbackAll(ctx: TweakExecutionContext): TweakApplicationReport {
    return this.applyTargetIds([], ctx, DEFAULT_CONFIG_V1);
  }
}
