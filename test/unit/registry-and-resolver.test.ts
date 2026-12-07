import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PERFORMANCE_MODES } from '../../src/config/modes.ts';
import { resolvePolicy } from '../../src/config/resolver.ts';
import { DEFAULT_CONFIG_V1, type AerisarConfigV1 } from '../../src/config/schema.ts';
import { createAerisarError } from '../../src/contracts/errors.ts';
import { err, ok } from '../../src/contracts/result.ts';
import {
  DEFAULT_PROTECTED_ACTIVITIES,
  PHASE0_FIXTURE_CAPABILITIES,
  SUPPORTED_PLATFORMS,
} from '../../src/contracts/runtime.ts';
import { RingBufferLogger } from '../../src/logging/logger.ts';
import { TweakRegistry } from '../../src/registry/registry.ts';
import type { TweakDefinition, TweakExecutionContext } from '../../src/registry/types.ts';

function makeStubTweak(
  overrides: Partial<TweakDefinition> & { readonly id: string },
): TweakDefinition {
  return {
    category: 'diagnostics',
    title: overrides.id,
    description: 'Test tweak',
    maturity: 'verified-stable',
    supportedPlatforms: SUPPORTED_PLATFORMS,
    supportedTopologies: ['stock', 'vencord', 'combined'],
    prerequisites: [],
    conflictsWith: [],
    protectedByActivities: [],
    restartRequired: false,
    defaultPresets: ['balanced'],
    memoryFirstEligible: false,
    rollbackNote: 'Reversible',
    expectedEffect: 'None',
    apply: () => ok(undefined),
    revert: () => ok(undefined),
    ...overrides,
  };
}

function applyTargets(registry: TweakRegistry, ids: readonly string[], ctx: TweakExecutionContext) {
  const tweakOverrides: AerisarConfigV1['tweakOverrides'] = Object.fromEntries(
    ids.map((id) => [id, 'enabled' as const]),
  );
  return registry.applyTargetIds(ids, ctx, { ...DEFAULT_CONFIG_V1, tweakOverrides });
}

describe('TweakRegistry and Policy Resolution', () => {
  it('does not execute or retain simulated changes and revalidates policy at execution', () => {
    const calls: string[] = [];
    const result = TweakRegistry.create([
      makeStubTweak({
        id: 'GUARDED',
        protectedByActivities: ['orionQuests'],
        apply: () => {
          calls.push('apply');
          return ok(undefined);
        },
        revert: () => {
          calls.push('revert');
          return ok(undefined);
        },
      }),
    ]);
    assert.equal(result.ok, true);
    if (!result.ok) {
      return;
    }
    const registry = result.value;
    const config: AerisarConfigV1 = {
      ...DEFAULT_CONFIG_V1,
      tweakOverrides: { GUARDED: 'enabled' },
    };
    const context = { capabilities: PHASE0_FIXTURE_CAPABILITIES, logger: new RingBufferLogger() };
    const inactive = { ...DEFAULT_PROTECTED_ACTIVITIES, orionQuests: 'inactive' as const };
    const blocked = registry.applyTargetIds(['GUARDED'], { ...context, dryRun: false }, config);
    assert.deepEqual(blocked.appliedIds, []);
    assert.equal(blocked.failed.length, 1);
    const simulated = registry.applyTargetIds(
      ['GUARDED'],
      { ...context, dryRun: true },
      config,
      inactive,
    );
    assert.deepEqual(simulated.plannedApplyIds, ['GUARDED']);
    assert.deepEqual(simulated.appliedIds, []);
    assert.deepEqual(registry.getActiveIds(), []);
    assert.deepEqual(calls, []);
    const applied = registry.applyTargetIds(
      ['GUARDED'],
      { ...context, dryRun: false },
      config,
      inactive,
    );
    assert.deepEqual(applied.appliedIds, ['GUARDED']);
    assert.deepEqual(calls, ['apply']);
    const previewRollback = registry.rollbackAll({ ...context, dryRun: true });
    assert.deepEqual(previewRollback.plannedRevertIds, ['GUARDED']);
    assert.deepEqual(registry.getActiveIds(), ['GUARDED']);
    assert.deepEqual(calls, ['apply']);
    const safeMode = registry.applyTargetIds(
      ['GUARDED'],
      { ...context, dryRun: false },
      { ...config, safeMode: true },
      inactive,
    );
    assert.deepEqual(safeMode.revertedIds, ['GUARDED']);
    assert.deepEqual(calls, ['apply', 'revert']);
  });

  it('rejects duplicate IDs, missing prerequisites, missing conflicts, and prerequisite cycles', () => {
    const dup = TweakRegistry.create([makeStubTweak({ id: 'T-1' }), makeStubTweak({ id: 'T-1' })]);
    assert.equal(dup.ok, false);
    if (!dup.ok) {
      assert.equal(dup.error.code, 'REGISTRY_DUPLICATE_ID');
    }

    const missingPrereq = TweakRegistry.create([
      makeStubTweak({ id: 'T-1', prerequisites: ['MISSING'] }),
    ]);
    assert.equal(missingPrereq.ok, false);
    if (!missingPrereq.ok) {
      assert.equal(missingPrereq.error.code, 'REGISTRY_INVALID_GRAPH');
    }

    const missingConflict = TweakRegistry.create([
      makeStubTweak({ id: 'T-1', conflictsWith: ['NOPE'] }),
    ]);
    assert.equal(missingConflict.ok, false);
    if (!missingConflict.ok) {
      assert.equal(missingConflict.error.code, 'REGISTRY_INVALID_GRAPH');
    }

    const cycle = TweakRegistry.create([
      makeStubTweak({ id: 'A', prerequisites: ['B'] }),
      makeStubTweak({ id: 'B', prerequisites: ['A'] }),
    ]);
    assert.equal(cycle.ok, false);
    if (!cycle.ok) {
      assert.equal(cycle.error.code, 'REGISTRY_INVALID_GRAPH');
    }
  });

  it('orders prerequisites before dependents and isolates throwing handlers', () => {
    const order: string[] = [];
    const registryRes = TweakRegistry.create([
      makeStubTweak({
        id: 'CHILD',
        prerequisites: ['PARENT'],
        apply: () => {
          order.push('apply:CHILD');
          return ok(undefined);
        },
        revert: () => {
          order.push('revert:CHILD');
          return ok(undefined);
        },
      }),
      makeStubTweak({
        id: 'PARENT',
        apply: () => {
          order.push('apply:PARENT');
          return ok(undefined);
        },
        revert: () => {
          order.push('revert:PARENT');
          return ok(undefined);
        },
      }),
      makeStubTweak({
        id: 'BROKEN',
        apply: () => {
          throw new Error('unexpected throw');
        },
      }),
      makeStubTweak({
        id: 'RETURN-ERR',
        apply: () => err(createAerisarError('TWEAK_EXECUTION_FAILED', 'explicit fail')),
      }),
    ]);

    assert.equal(registryRes.ok, true);
    if (!registryRes.ok) {
      return;
    }

    const logger = new RingBufferLogger();
    const report = applyTargets(registryRes.value, ['CHILD', 'PARENT', 'BROKEN', 'RETURN-ERR'], {
      capabilities: PHASE0_FIXTURE_CAPABILITIES,
      logger,
      dryRun: false,
    });

    assert.deepEqual(report.appliedIds, ['PARENT', 'CHILD']);
    assert.equal(report.failed.length, 2);
    assert.deepEqual(order.slice(0, 2), ['apply:PARENT', 'apply:CHILD']);

    const rollback = registryRes.value.rollbackAll({
      capabilities: PHASE0_FIXTURE_CAPABILITIES,
      logger,
      dryRun: false,
    });
    assert.deepEqual(rollback.revertedIds, ['CHILD', 'PARENT']);
    assert.deepEqual(order.slice(2), ['revert:CHILD', 'revert:PARENT']);
  });

  it('never enables research, experimental, or unknown-topology tweaks even at Extreme or RAM Altman', () => {
    const registryRes = TweakRegistry.create();
    assert.equal(registryRes.ok, true);
    if (!registryRes.ok) {
      return;
    }

    const extremeConfig = {
      ...DEFAULT_CONFIG_V1,
      selectedPreset: 'extreme' as const,
      tweakOverrides: {
        'OPT-001': 'enabled' as const,
        'OPT-003': 'enabled' as const,
        'OPT-004': 'enabled' as const,
      },
    };

    const extremeRes = resolvePolicy(extremeConfig, registryRes.value, PHASE0_FIXTURE_CAPABILITIES);
    assert.equal(extremeRes.enabledIds.includes('OPT-001'), false);
    assert.equal(extremeRes.enabledIds.includes('OPT-003'), false);
    assert.equal(extremeRes.enabledIds.includes('OPT-004'), false);
    assert.equal(extremeRes.isCustomDerived, true);

    const opt1 = extremeRes.decisions.find((d) => d.id === 'OPT-001');
    const opt3 = extremeRes.decisions.find((d) => d.id === 'OPT-003');
    const opt4 = extremeRes.decisions.find((d) => d.id === 'OPT-004');
    assert.equal(opt1?.effectiveState, 'experimental-gated');
    assert.equal(opt3?.effectiveState, 'not-implemented');
    assert.equal(opt4?.effectiveState, 'research');

    const ramAltmanRes = resolvePolicy(
      {
        ...DEFAULT_CONFIG_V1,
        ramAltmanUnlocked: true,
        selectedPreset: 'ram-altman',
      },
      registryRes.value,
      PHASE0_FIXTURE_CAPABILITIES,
    );
    assert.equal(ramAltmanRes.ramAltman.active, true);
    assert.deepEqual(ramAltmanRes.ramAltman.eligibleVerifiedTweaks, []);
    assert.equal(ramAltmanRes.ramAltman.blockedMemoryTweaks.includes('OPT-004'), true);
    assert.equal(ramAltmanRes.ramAltman.blockedMemoryTweaks.includes('OPT-005'), true);
    assert.match(ramAltmanRes.ramAltman.statusNote, /No additional verified memory-first/);

    const unknownTopology = resolvePolicy(extremeConfig, registryRes.value, {
      ...PHASE0_FIXTURE_CAPABILITIES,
      topology: 'unknown',
    });
    assert.deepEqual(unknownTopology.enabledIds, []);

    // Even with allowExperimental: true, unimplemented OPT-001 stays not-implemented in Phase 0
    const allowExpRes = resolvePolicy(
      { ...extremeConfig, allowExperimental: true },
      registryRes.value,
      PHASE0_FIXTURE_CAPABILITIES,
    );
    assert.equal(allowExpRes.enabledIds.includes('OPT-001'), false);
    assert.equal(
      allowExpRes.decisions.find((d) => d.id === 'OPT-001')?.effectiveState,
      'not-implemented',
    );
  });

  it('enforces Safe Mode, protected activity guards, and symmetric conflicts', () => {
    const customRegistryRes = TweakRegistry.create([
      makeStubTweak({
        id: 'BASE',
        baselineStockEquivalent: true,
        defaultPresets: [...PERFORMANCE_MODES],
      }),
      makeStubTweak({
        id: 'BG-WORK',
        protectedByActivities: ['voice', 'questUi'],
        defaultPresets: ['balanced'],
      }),
      makeStubTweak({
        id: 'CONF-A',
        defaultPresets: ['balanced'],
        conflictsWith: ['CONF-B'],
      }),
      makeStubTweak({
        id: 'CONF-B',
        defaultPresets: ['balanced'],
      }),
    ]);

    assert.equal(customRegistryRes.ok, true);
    if (!customRegistryRes.ok) {
      return;
    }

    const safeModeRes = resolvePolicy(
      { ...DEFAULT_CONFIG_V1, selectedPreset: 'balanced', safeMode: true },
      customRegistryRes.value,
      PHASE0_FIXTURE_CAPABILITIES,
    );
    assert.equal(safeModeRes.safeModeActive, true);
    assert.equal(safeModeRes.displayPresetLabel, 'Safe Mode');
    assert.deepEqual(safeModeRes.enabledIds, ['BASE']);

    const voiceActiveRes = resolvePolicy(
      { ...DEFAULT_CONFIG_V1, selectedPreset: 'balanced' },
      customRegistryRes.value,
      PHASE0_FIXTURE_CAPABILITIES,
      { ...DEFAULT_PROTECTED_ACTIVITIES, voice: 'active' },
    );
    const bgDecision = voiceActiveRes.decisions.find((d) => d.id === 'BG-WORK');
    assert.equal(bgDecision?.enabled, false);
    assert.equal(bgDecision?.effectiveState, 'protected');

    // Equal-precedence preset conflict fails closed for both entries and records explicit conflict
    const equalConflictRes = resolvePolicy(
      { ...DEFAULT_CONFIG_V1, selectedPreset: 'balanced' },
      customRegistryRes.value,
      PHASE0_FIXTURE_CAPABILITIES,
    );
    assert.equal(equalConflictRes.enabledIds.includes('CONF-A'), false);
    assert.equal(equalConflictRes.enabledIds.includes('CONF-B'), false);
    assert.equal(equalConflictRes.conflicts.length, 1);
    assert.deepEqual(equalConflictRes.conflicts[0]?.tweakIds, ['CONF-A', 'CONF-B']);

    // Explicit user override supersedes preset-default conflicting tweak regardless of order
    const overrideWinsRes = resolvePolicy(
      {
        ...DEFAULT_CONFIG_V1,
        selectedPreset: 'balanced',
        tweakOverrides: { 'CONF-B': 'enabled' },
      },
      customRegistryRes.value,
      PHASE0_FIXTURE_CAPABILITIES,
    );
    assert.equal(overrideWinsRes.enabledIds.includes('CONF-B'), true);
    assert.equal(overrideWinsRes.enabledIds.includes('CONF-A'), false);
    assert.equal(overrideWinsRes.conflicts.length, 0);

    // Two conflicting explicit overrides fail closed without silently choosing the first
    const dualOverrideConflict = resolvePolicy(
      {
        ...DEFAULT_CONFIG_V1,
        selectedPreset: 'stock',
        tweakOverrides: { 'CONF-A': 'enabled', 'CONF-B': 'enabled' },
      },
      customRegistryRes.value,
      PHASE0_FIXTURE_CAPABILITIES,
    );
    assert.equal(dualOverrideConflict.enabledIds.includes('CONF-A'), false);
    assert.equal(dualOverrideConflict.enabledIds.includes('CONF-B'), false);
    assert.equal(dualOverrideConflict.conflicts.length, 1);
  });

  it('prevents blocked tweaks and failed-prerequisite dependents from suppressing live tweaks', () => {
    const regRes = TweakRegistry.create([
      makeStubTweak({
        id: 'BASE-TIER3',
        baselineStockEquivalent: true,
        defaultPresets: ['balanced'],
        conflictsWith: ['X-TIER2'],
      }),
      makeStubTweak({
        id: 'X-TIER2',
        defaultPresets: [],
        conflictsWith: ['Y-TIER1', 'PREREQ-P'],
      }),
      makeStubTweak({
        id: 'Y-TIER1',
        defaultPresets: ['balanced'],
      }),
      makeStubTweak({
        id: 'PREREQ-P',
        defaultPresets: ['balanced'],
      }),
      makeStubTweak({
        id: 'DEP-C',
        prerequisites: ['PREREQ-P'],
        defaultPresets: [],
        conflictsWith: ['Z-TIER1'],
      }),
      makeStubTweak({
        id: 'Z-TIER1',
        defaultPresets: ['balanced'],
      }),
      makeStubTweak({
        id: 'MEM-WIN-ONLY',
        category: 'memory-cache',
        memoryFirstEligible: true,
        supportedPlatforms: ['win32'],
        protectedByActivities: ['voice'],
        defaultPresets: [],
      }),
    ]);
    assert.equal(regRes.ok, true);
    if (!regRes.ok) {
      return;
    }

    // BASE-TIER3 blocks X-TIER2, so Y-TIER1 and PREREQ-P survive; DEP-C is explicitly enabled and runs
    const tier3Res = resolvePolicy(
      {
        ...DEFAULT_CONFIG_V1,
        selectedPreset: 'balanced',
        tweakOverrides: { 'X-TIER2': 'enabled', 'DEP-C': 'enabled' },
      },
      regRes.value,
      PHASE0_FIXTURE_CAPABILITIES,
    );
    assert.equal(tier3Res.enabledIds.includes('BASE-TIER3'), true);
    assert.equal(tier3Res.enabledIds.includes('X-TIER2'), false);
    assert.equal(tier3Res.enabledIds.includes('Y-TIER1'), true);
    assert.equal(tier3Res.enabledIds.includes('PREREQ-P'), true);
    assert.equal(tier3Res.enabledIds.includes('DEP-C'), true);
    assert.equal(tier3Res.enabledIds.includes('Z-TIER1'), false);

    // If PREREQ-P is disabled, DEP-C (tier 2) cannot activate and must NOT suppress Z-TIER1 (tier 1)
    const deadPrereqRes = resolvePolicy(
      {
        ...DEFAULT_CONFIG_V1,
        selectedPreset: 'balanced',
        tweakOverrides: { 'PREREQ-P': 'disabled', 'DEP-C': 'enabled' },
      },
      regRes.value,
      PHASE0_FIXTURE_CAPABILITIES,
    );
    assert.equal(deadPrereqRes.enabledIds.includes('DEP-C'), false);
    assert.equal(deadPrereqRes.enabledIds.includes('Z-TIER1'), true);

    // Multi-level chain: P -> M -> G where P loses conflict to X-TIER2, and G conflicts with Z-TIER1;
    // neither M nor G may stay active and Z-TIER1 must remain active.
    const multiChainRegRes = TweakRegistry.create([
      makeStubTweak({ id: 'X-WIN', defaultPresets: [] }),
      makeStubTweak({ id: 'P-ROOT', defaultPresets: ['balanced'], conflictsWith: ['X-WIN'] }),
      makeStubTweak({ id: 'M-MID', prerequisites: ['P-ROOT'], defaultPresets: ['balanced'] }),
      makeStubTweak({
        id: 'G-LEAF',
        prerequisites: ['M-MID'],
        defaultPresets: [],
        conflictsWith: ['Z-SURVIVE'],
      }),
      makeStubTweak({ id: 'Z-SURVIVE', defaultPresets: ['balanced'] }),
    ]);
    assert.equal(multiChainRegRes.ok, true);
    if (multiChainRegRes.ok) {
      const chainRes = resolvePolicy(
        {
          ...DEFAULT_CONFIG_V1,
          selectedPreset: 'balanced',
          tweakOverrides: { 'X-WIN': 'enabled', 'G-LEAF': 'enabled' },
        },
        multiChainRegRes.value,
        PHASE0_FIXTURE_CAPABILITIES,
      );
      assert.equal(chainRes.enabledIds.includes('X-WIN'), true);
      assert.equal(chainRes.enabledIds.includes('P-ROOT'), false);
      assert.equal(chainRes.enabledIds.includes('M-MID'), false);
      assert.equal(chainRes.enabledIds.includes('G-LEAF'), false);
      assert.equal(chainRes.enabledIds.includes('Z-SURVIVE'), true);
    }

    // Recover dependents when their temporarily blocked prerequisite recovers after a broken blocker is pruned:
    // Preset P, A(req P), R; explicit B(req R, conflicts P) and D(conflicts R).
    // D kills R -> B fails prereq R -> P recovers -> A must also recover and activate.
    const recoverRegRes = TweakRegistry.create([
      makeStubTweak({ id: 'REC-P', defaultPresets: ['balanced'] }),
      makeStubTweak({ id: 'REC-A', prerequisites: ['REC-P'], defaultPresets: ['balanced'] }),
      makeStubTweak({ id: 'REC-R', defaultPresets: ['balanced'] }),
      makeStubTweak({
        id: 'REC-B',
        prerequisites: ['REC-R'],
        defaultPresets: [],
        conflictsWith: ['REC-P'],
      }),
      makeStubTweak({ id: 'REC-D', defaultPresets: [], conflictsWith: ['REC-R'] }),
    ]);
    assert.equal(recoverRegRes.ok, true);
    if (recoverRegRes.ok) {
      const recoverRes = resolvePolicy(
        {
          ...DEFAULT_CONFIG_V1,
          selectedPreset: 'balanced',
          tweakOverrides: { 'REC-B': 'enabled', 'REC-D': 'enabled' },
        },
        recoverRegRes.value,
        PHASE0_FIXTURE_CAPABILITIES,
      );
      assert.equal(recoverRes.enabledIds.includes('REC-D'), true);
      assert.equal(recoverRes.enabledIds.includes('REC-P'), true);
      assert.equal(recoverRes.enabledIds.includes('REC-A'), true);
      assert.equal(recoverRes.enabledIds.includes('REC-R'), false);
      assert.equal(recoverRes.enabledIds.includes('REC-B'), false);
    }

    // Order-independent fixed-point evaluation even if a registry adapter lists dependents before prerequisites
    const childFirst = makeStubTweak({
      id: 'LATE-CHILD',
      prerequisites: ['LATE-PARENT'],
      defaultPresets: ['balanced'],
    });
    const parentSecond = makeStubTweak({
      id: 'LATE-PARENT',
      defaultPresets: ['balanced'],
    });
    const unsortedRegistryView = {
      list: () => [childFirst, parentSecond],
    };
    const unsortedRes = resolvePolicy(
      { ...DEFAULT_CONFIG_V1, selectedPreset: 'balanced' },
      unsortedRegistryView,
      PHASE0_FIXTURE_CAPABILITIES,
    );
    assert.equal(unsortedRes.enabledIds.includes('LATE-PARENT'), true);
    assert.equal(unsortedRes.enabledIds.includes('LATE-CHILD'), true);

    // RAM Altman summary must respect platform compatibility and protected activity guards
    const linuxRamAltman = resolvePolicy(
      { ...DEFAULT_CONFIG_V1, ramAltmanUnlocked: true, selectedPreset: 'ram-altman' },
      regRes.value,
      { ...PHASE0_FIXTURE_CAPABILITIES, platform: 'linux' },
    );
    assert.deepEqual(linuxRamAltman.ramAltman.eligibleVerifiedTweaks, []);
    assert.equal(linuxRamAltman.ramAltman.blockedMemoryTweaks.includes('MEM-WIN-ONLY'), true);

    const voiceRamAltman = resolvePolicy(
      { ...DEFAULT_CONFIG_V1, ramAltmanUnlocked: true, selectedPreset: 'ram-altman' },
      regRes.value,
      PHASE0_FIXTURE_CAPABILITIES,
      { ...DEFAULT_PROTECTED_ACTIVITIES, voice: 'active' },
    );
    assert.deepEqual(voiceRamAltman.ramAltman.eligibleVerifiedTweaks, []);
    assert.equal(voiceRamAltman.ramAltman.blockedMemoryTweaks.includes('MEM-WIN-ONLY'), true);
  });

  it('enforces prerequisites and conflict invariants on direct applyTargetIds calls', () => {
    const registryRes = TweakRegistry.create([
      makeStubTweak({
        id: 'REQ-BASE',
        apply: () => err(createAerisarError('TWEAK_EXECUTION_FAILED', 'base failed')),
      }),
      makeStubTweak({
        id: 'REQ-CHILD',
        prerequisites: ['REQ-BASE'],
      }),
      makeStubTweak({
        id: 'PAIR-A',
        conflictsWith: ['PAIR-B'],
      }),
      makeStubTweak({
        id: 'PAIR-B',
      }),
    ]);
    assert.equal(registryRes.ok, true);
    if (!registryRes.ok) {
      return;
    }

    const logger = new RingBufferLogger();
    const ctx = {
      capabilities: PHASE0_FIXTURE_CAPABILITIES,
      logger,
      dryRun: false,
    };

    // Child cannot apply when parent is missing from targetIds or fails during apply
    const missingParentReport = applyTargets(registryRes.value, ['REQ-CHILD'], ctx);
    assert.deepEqual(missingParentReport.appliedIds, []);
    assert.equal(missingParentReport.failed[0]?.error.code, 'CONFLICT_DETECTED');

    const failedParentReport = applyTargets(registryRes.value, ['REQ-BASE', 'REQ-CHILD'], ctx);
    assert.deepEqual(failedParentReport.appliedIds, []);
    assert.equal(failedParentReport.failed.length, 2);

    // Direct conflicting targets reject both rather than applying both
    const conflictingTargetsReport = applyTargets(registryRes.value, ['PAIR-A', 'PAIR-B'], ctx);
    assert.deepEqual(conflictingTargetsReport.appliedIds, []);
    assert.equal(conflictingTargetsReport.failed.length, 2);

    // Switching from PAIR-A to PAIR-B cleanly reverts PAIR-A first, then activates PAIR-B
    assert.deepEqual(applyTargets(registryRes.value, ['PAIR-A'], ctx).appliedIds, ['PAIR-A']);
    const switchReport = applyTargets(registryRes.value, ['PAIR-B'], ctx);
    assert.deepEqual(switchReport.revertedIds, ['PAIR-A']);
    assert.deepEqual(switchReport.appliedIds, ['PAIR-B']);
    assert.deepEqual(registryRes.value.getActiveIds(), ['PAIR-B']);

    // Unimplemented/research tweak conflicting with a runnable target fails only itself
    const mixedRegRes = TweakRegistry.create([
      makeStubTweak({ id: 'RUNNABLE', conflictsWith: ['RESEARCH-ONLY'] }),
      makeStubTweak({ id: 'RESEARCH-ONLY', maturity: 'research' }),
    ]);
    assert.equal(mixedRegRes.ok, true);
    if (mixedRegRes.ok) {
      const mixedReport = applyTargets(mixedRegRes.value, ['RUNNABLE', 'RESEARCH-ONLY'], ctx);
      assert.deepEqual(mixedReport.appliedIds, ['RUNNABLE']);
      assert.equal(mixedReport.failed.length, 1);
      assert.equal(mixedReport.failed[0]?.id, 'RESEARCH-ONLY');
    }
  });

  it('keeps prerequisite active if an active dependent fails to revert', () => {
    const registryRes = TweakRegistry.create([
      makeStubTweak({
        id: 'PREREQ',
      }),
      makeStubTweak({
        id: 'STUCK-CHILD',
        prerequisites: ['PREREQ'],
        revert: () => err(createAerisarError('TWEAK_EXECUTION_FAILED', 'stuck child revert')),
      }),
    ]);
    assert.equal(registryRes.ok, true);
    if (!registryRes.ok) {
      return;
    }

    const ctx = {
      capabilities: PHASE0_FIXTURE_CAPABILITIES,
      logger: new RingBufferLogger(),
      dryRun: false,
    };

    assert.deepEqual(applyTargets(registryRes.value, ['PREREQ', 'STUCK-CHILD'], ctx).appliedIds, [
      'PREREQ',
      'STUCK-CHILD',
    ]);

    const rollbackReport = registryRes.value.rollbackAll(ctx);
    assert.deepEqual(rollbackReport.revertedIds, []);
    assert.equal(rollbackReport.failed.length, 2);
    assert.equal(rollbackReport.failed[0]?.id, 'STUCK-CHILD');
    assert.equal(rollbackReport.failed[1]?.id, 'PREREQ');
    assert.equal(rollbackReport.failed[1]?.error.code, 'CONFLICT_DETECTED');
    assert.deepEqual(registryRes.value.getActiveIds(), ['PREREQ', 'STUCK-CHILD']);
  });

  it('preserves policy graph invariants across deterministic generated registries', () => {
    let seed = 0x13579bdf;
    const random = (): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x100000000;
    };

    for (let iteration = 0; iteration < 80; iteration += 1) {
      const ids = Array.from({ length: 8 }, (_, index) => `TEST-${index}`);
      const definitions = ids.map((id, index) =>
        makeStubTweak({
          id,
          prerequisites: ids.slice(0, index).filter(() => random() < 0.2),
          conflictsWith: ids.slice(index + 1).filter(() => random() < 0.2),
          baselineStockEquivalent: random() < 0.15,
          protectedByActivities: random() < 0.2 ? ['orionQuests'] : [],
        }),
      );
      const tweakOverrides: AerisarConfigV1['tweakOverrides'] = Object.fromEntries(
        ids.map((id) => {
          const value = random();
          return [id, value < 0.25 ? 'enabled' : value < 0.5 ? 'disabled' : 'inherit'] as const;
        }),
      );
      const config: AerisarConfigV1 = {
        ...DEFAULT_CONFIG_V1,
        selectedPreset: 'balanced',
        safeMode: iteration % 5 === 0,
        tweakOverrides,
      };
      const registry = TweakRegistry.create(definitions);
      const reversed = TweakRegistry.create(definitions.toReversed());
      assert.equal(registry.ok, true);
      assert.equal(reversed.ok, true);
      if (!registry.ok || !reversed.ok) {
        continue;
      }
      const first = resolvePolicy(config, registry.value, PHASE0_FIXTURE_CAPABILITIES);
      const second = resolvePolicy(config, reversed.value, PHASE0_FIXTURE_CAPABILITIES);
      assert.deepEqual(first.enabledIds.toSorted(), second.enabledIds.toSorted());
      const enabled = new Set(first.enabledIds);
      for (const def of definitions) {
        if (!enabled.has(def.id)) {
          continue;
        }
        assert.equal(
          def.prerequisites.every((id) => enabled.has(id)),
          true,
        );
        assert.equal(
          def.conflictsWith.some((id) => enabled.has(id)),
          false,
        );
        if (config.safeMode) {
          assert.equal(def.baselineStockEquivalent, true);
        }
        if (!def.baselineStockEquivalent) {
          assert.equal(def.protectedByActivities.includes('orionQuests'), false);
        }
      }
    }
  });

  it('supports category, maturity, and query search filters on built-in registry', () => {
    const registryRes = TweakRegistry.create();
    assert.equal(registryRes.ok, true);
    if (!registryRes.ok) {
      return;
    }

    const memTweaks = registryRes.value.list({ category: 'memory-cache' });
    assert.deepEqual(
      memTweaks.map((t) => t.id),
      ['OPT-004', 'OPT-005'],
    );

    const byModuleQuery = registryRes.value.list({ query: '783592' });
    assert.deepEqual(
      byModuleQuery.map((t) => t.id),
      ['OPT-001'],
    );

    const stableOnly = registryRes.value.list({ maturity: 'verified-stable' });
    assert.equal(
      stableOnly.every((t) => t.maturity === 'verified-stable'),
      true,
    );
    assert.equal(stableOnly.length, 5);
  });
});
