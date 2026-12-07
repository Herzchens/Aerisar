import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PERFORMANCE_MODES } from '../../src/config/modes.ts';
import { resolvePolicy } from '../../src/config/resolver.ts';
import { DEFAULT_CONFIG_V1 } from '../../src/config/schema.ts';
import { createAerisarError } from '../../src/contracts/errors.ts';
import { err, ok } from '../../src/contracts/result.ts';
import {
  DEFAULT_PROTECTED_ACTIVITIES,
  PHASE0_FIXTURE_CAPABILITIES,
  SUPPORTED_PLATFORMS,
} from '../../src/contracts/runtime.ts';
import { RingBufferLogger } from '../../src/logging/logger.ts';
import { TweakRegistry } from '../../src/registry/registry.ts';
import type { TweakDefinition } from '../../src/registry/types.ts';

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

describe('TweakRegistry and Policy Resolution', () => {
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
    const report = registryRes.value.applyTargetIds(['CHILD', 'PARENT', 'BROKEN', 'RETURN-ERR'], {
      capabilities: PHASE0_FIXTURE_CAPABILITIES,
      logger,
      dryRun: true,
    });

    assert.deepEqual(report.appliedIds, ['PARENT', 'CHILD']);
    assert.equal(report.failed.length, 2);
    assert.deepEqual(order.slice(0, 2), ['apply:PARENT', 'apply:CHILD']);

    const rollback = registryRes.value.rollbackAll({
      capabilities: PHASE0_FIXTURE_CAPABILITIES,
      logger,
      dryRun: true,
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
      { ...DEFAULT_PROTECTED_ACTIVITIES, voice: true },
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
      dryRun: true,
    };

    // Child cannot apply when parent is missing from targetIds or fails during apply
    const missingParentReport = registryRes.value.applyTargetIds(['REQ-CHILD'], ctx);
    assert.deepEqual(missingParentReport.appliedIds, []);
    assert.equal(missingParentReport.failed[0]?.error.code, 'CONFLICT_DETECTED');

    const failedParentReport = registryRes.value.applyTargetIds(['REQ-BASE', 'REQ-CHILD'], ctx);
    assert.deepEqual(failedParentReport.appliedIds, []);
    assert.equal(failedParentReport.failed.length, 2);

    // Direct conflicting targets reject both rather than applying both
    const conflictingTargetsReport = registryRes.value.applyTargetIds(['PAIR-A', 'PAIR-B'], ctx);
    assert.deepEqual(conflictingTargetsReport.appliedIds, []);
    assert.equal(conflictingTargetsReport.failed.length, 2);

    // Switching from PAIR-A to PAIR-B cleanly reverts PAIR-A first, then activates PAIR-B
    assert.deepEqual(registryRes.value.applyTargetIds(['PAIR-A'], ctx).appliedIds, ['PAIR-A']);
    const switchReport = registryRes.value.applyTargetIds(['PAIR-B'], ctx);
    assert.deepEqual(switchReport.revertedIds, ['PAIR-A']);
    assert.deepEqual(switchReport.appliedIds, ['PAIR-B']);
    assert.deepEqual(registryRes.value.getActiveIds(), ['PAIR-B']);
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
      dryRun: true,
    };

    assert.deepEqual(registryRes.value.applyTargetIds(['PREREQ', 'STUCK-CHILD'], ctx).appliedIds, [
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
