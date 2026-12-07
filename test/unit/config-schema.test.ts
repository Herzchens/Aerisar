import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  CONFIG_SCHEMA_VERSION,
  DEFAULT_CONFIG_V1,
  parseConfigWithFallback,
  validateAndParseConfig,
} from '../../src/config/schema.ts';
import { ConfigStore, InMemoryConfigPersistence } from '../../src/config/store.ts';
import { PHASE0_FIXTURE_CAPABILITIES } from '../../src/contracts/runtime.ts';
import { TweakRegistry } from '../../src/registry/registry.ts';

describe('Configuration schema, validation, fallback, and ConfigStore lifecycle', () => {
  it('validates clean configs and normalizes inherit overrides', () => {
    const res = validateAndParseConfig({
      schemaVersion: CONFIG_SCHEMA_VERSION,
      selectedPreset: 'balanced',
      workloadProfile: 'gaming',
      startupMode: 'standard',
      privacyMode: 'enhanced',
      typingPrivacy: true,
      safeMode: false,
      allowExperimental: false,
      ramAltmanUnlocked: false,
      tweakOverrides: {
        'DIAG-001': 'disabled',
        'BOOT-001': 'inherit',
      },
    });

    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.value.selectedPreset, 'balanced');
      assert.equal(res.value.workloadProfile, 'gaming');
      assert.deepEqual(res.value.tweakOverrides, { 'DIAG-001': 'disabled' });
    }
  });

  it('rejects unsupported versions, invalid enums, prototype pollution, and locked ram-altman', () => {
    const badVersion = validateAndParseConfig({ schemaVersion: 99 });
    assert.equal(badVersion.ok, false);
    if (!badVersion.ok) {
      assert.equal(badVersion.error.code, 'CONFIG_MIGRATION_FAILED');
    }

    const lockedRamAltman = validateAndParseConfig({
      schemaVersion: 1,
      ramAltmanUnlocked: false,
      selectedPreset: 'ram-altman',
    });
    assert.equal(lockedRamAltman.ok, false);
    if (!lockedRamAltman.ok) {
      assert.equal(lockedRamAltman.error.code, 'SCHEMA_VALIDATION_FAILED');
    }

    const polluted = JSON.parse('{"schemaVersion":1,"__proto__":{"isAdmin":true}}') as unknown;
    const protoRes = validateAndParseConfig(polluted);
    assert.equal(protoRes.ok, false);
    if (!protoRes.ok) {
      assert.equal(protoRes.error.code, 'PROTOTYPE_POLLUTION_REJECTED');
    }

    const unknownKey = validateAndParseConfig({ schemaVersion: 1, safemode: true });
    assert.equal(unknownKey.ok, false);
    if (!unknownKey.ok) {
      assert.equal(unknownKey.error.code, 'SCHEMA_VALIDATION_FAILED');
    }

    const fallback = parseConfigWithFallback({ schemaVersion: 'broken' });
    assert.equal(fallback.usedFallback, true);
    assert.deepEqual(fallback.config, DEFAULT_CONFIG_V1);
    assert.equal(fallback.validationError?.code, 'CONFIG_MIGRATION_FAILED');
  });

  it('rejects reentrant Apply and keeps returned configuration and resolution consistent', () => {
    const registry = TweakRegistry.create();
    assert.equal(registry.ok, true);
    if (!registry.ok) {
      return;
    }
    const store = ConfigStore.createDefault();
    const observed: string[] = [];
    store.subscribe(() => {
      assert.equal(store.updateDraft({ selectedPreset: 'extreme' }).ok, false);
      assert.equal(store.applyDraft(registry.value, PHASE0_FIXTURE_CAPABILITIES).ok, false);
    });
    store.subscribe((config) => {
      observed.push(config.selectedPreset);
    });
    assert.equal(store.updateDraft({ selectedPreset: 'balanced' }).ok, true);
    const result = store.applyDraft(registry.value, PHASE0_FIXTURE_CAPABILITIES);
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.value.config.selectedPreset, 'balanced');
      assert.equal(result.value.resolution.effectivePreset, 'balanced');
      assert.deepEqual(result.value.listenerErrors, []);
    }
    assert.deepEqual(observed, ['balanced']);
    assert.equal(store.getCommitted().selectedPreset, 'balanced');
  });

  it('enforces draft/preview/apply/cancel lifecycle without premature patch application', () => {
    const registryRes = TweakRegistry.create();
    assert.equal(registryRes.ok, true);
    if (!registryRes.ok) {
      return;
    }

    const persistence = new InMemoryConfigPersistence();
    const listenerErrors: unknown[] = [];
    const store = ConfigStore.createDefault(persistence, (cause) => {
      listenerErrors.push(cause);
    });

    let committedNotifications = 0;
    const unsubscribe = store.subscribe(() => {
      committedNotifications += 1;
    });
    const unsubThrowing = store.subscribe(() => {
      throw new Error('subscriber failure');
    });

    // Reject malformed non-object draft patches and null tweakOverrides
    const rawUpdateDraft = (raw: unknown): boolean =>
      (Reflect.apply(store.updateDraft, store, [raw]) as { ok: boolean }).ok;
    assert.equal(rawUpdateDraft('invalid-patch'), false);
    assert.equal(rawUpdateDraft({ tweakOverrides: null }), false);
    assert.equal(rawUpdateDraft({ schemaVersion: 2 }), false);

    const draftUpdate = store.updateDraft({ selectedPreset: 'efficiency' });
    assert.equal(draftUpdate.ok, true);
    assert.equal(store.hasPendingDraft(), true);
    assert.equal(store.getCommitted().selectedPreset, 'stock');
    assert.equal(committedNotifications, 0);
    assert.equal(persistence.getLastSaved(), null);

    const preview = store.previewDraft(registryRes.value, PHASE0_FIXTURE_CAPABILITIES);
    assert.equal(preview.effectivePreset, 'efficiency');
    assert.equal(preview.enabledIds.includes('DIAG-001'), true);
    assert.equal(store.getCommitted().selectedPreset, 'stock');

    // Cancel discards pending edits cleanly
    store.cancelDraft();
    assert.equal(store.hasPendingDraft(), false);
    assert.equal(store.getDraft().selectedPreset, 'stock');
    assert.equal(committedNotifications, 0);

    // Update + Apply commits atomically, isolates subscriber throws, and returns cloned persistence state
    assert.equal(store.updateDraft({ selectedPreset: 'balanced' }).ok, true);
    const applied = store.applyDraft(registryRes.value, PHASE0_FIXTURE_CAPABILITIES);
    assert.equal(applied.ok, true);
    if (applied.ok) {
      assert.equal(applied.value.listenerErrors.length, 1);
    }
    assert.equal(store.hasPendingDraft(), false);
    assert.equal(store.getCommitted().selectedPreset, 'balanced');
    const savedCopy = persistence.getLastSaved();
    assert.equal(savedCopy?.selectedPreset, 'balanced');
    if (savedCopy !== null) {
      (savedCopy as { selectedPreset: string }).selectedPreset = 'extreme';
    }
    assert.equal(persistence.getLastSaved()?.selectedPreset, 'balanced');
    assert.equal(committedNotifications, 1);
    assert.equal(listenerErrors.length, 1);

    // Without onListenerError hook, applyDraft still commits and reports listenerErrors non-throwingly
    const noHookStore = ConfigStore.createDefault();
    noHookStore.subscribe(() => {
      throw new Error('listener without hook');
    });
    assert.equal(noHookStore.updateDraft({ selectedPreset: 'efficiency' }).ok, true);
    const noHookApply = noHookStore.applyDraft(registryRes.value, PHASE0_FIXTURE_CAPABILITIES);
    assert.equal(noHookApply.ok, true);
    if (noHookApply.ok) {
      assert.equal(noHookApply.value.config.selectedPreset, 'efficiency');
      assert.equal(noHookApply.value.listenerErrors.length, 1);
    }

    // Throwing onListenerError callback must not block subsequent subscribers or abort applyDraft
    const throwingHookStore = ConfigStore.createDefault(undefined, () => {
      throw new Error('error callback failed');
    });
    let secondSubscriberCalled = false;
    throwingHookStore.subscribe(() => {
      throw new Error('first subscriber failed');
    });
    throwingHookStore.subscribe(() => {
      secondSubscriberCalled = true;
    });
    assert.equal(throwingHookStore.updateDraft({ selectedPreset: 'balanced' }).ok, true);
    const throwingHookApply = throwingHookStore.applyDraft(
      registryRes.value,
      PHASE0_FIXTURE_CAPABILITIES,
    );
    assert.equal(throwingHookApply.ok, true);
    assert.equal(secondSubscriberCalled, true);
    if (throwingHookApply.ok) {
      assert.equal(throwingHookApply.value.listenerErrors.length, 2);
    }

    unsubThrowing();
    unsubscribe();
  });
});
