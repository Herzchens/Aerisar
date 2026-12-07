import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { inspectGraphics, resolvePrivacy, resolveStartup } from '../../src/bootstrap/host-policy.ts';
import { PHASE0_FIXTURE_CAPABILITIES } from '../../src/contracts/runtime.ts';
import { resolvePolicy } from '../../src/config/resolver.ts';
import { DEFAULT_CONFIG_V1 } from '../../src/config/schema.ts';
import { TweakRegistry } from '../../src/registry/registry.ts';
import { buildInspector } from '../../src/settings/inspector.ts';

describe('host policy boundaries', () => {
  it('never enables an alternate startup path without a verified adapter', () => {
    const evidence = {
      exactHostContract: true,
      localModulesComplete: true,
      noRepairRequired: true,
      nativeUpdateHookVerified: true,
      manualRepairAvailable: true,
    };
    assert.equal(resolveStartup('quick-start', PHASE0_FIXTURE_CAPABILITIES, evidence, false).effective, 'standard');
    assert.equal(resolveStartup('skip-updater', PHASE0_FIXTURE_CAPABILITIES, evidence, true).effective, 'standard');
  });

  it('preserves stock privacy and GPU capabilities', () => {
    assert.equal(resolvePrivacy('strict', true).effective, 'standard');
    assert.equal(resolvePrivacy('enhanced', false).aerisarTelemetry, false);
    assert.deepEqual(inspectGraphics(PHASE0_FIXTURE_CAPABILITIES).flagOverrides, []);
    assert.equal(inspectGraphics({ ...PHASE0_FIXTURE_CAPABILITIES, webgl2Available: false }).state, 'degraded');
  });

  it('does not expose executable callbacks or allow unimplemented tweaks', () => {
    const registry = TweakRegistry.create();
    assert.ok(registry.ok);
    const policy = resolvePolicy(DEFAULT_CONFIG_V1, registry.value, PHASE0_FIXTURE_CAPABILITIES);
    const rows = buildInspector(policy, registry.value, 'OPT-001').flatMap((group) => group.rows);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.canRequestEnable, false);
    assert.equal(Object.hasOwn(rows[0] ?? {}, 'apply'), false);
  });
});
