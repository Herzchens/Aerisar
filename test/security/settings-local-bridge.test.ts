import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ConfigStore } from '../../src/config/store.ts';
import { DEFAULT_PROTECTED_ACTIVITIES, PHASE0_FIXTURE_CAPABILITIES } from '../../src/contracts/runtime.ts';
import { TweakRegistry } from '../../src/registry/registry.ts';
import { SettingsController } from '../../src/settings/controller.ts';
import { LocalSettingsBridge } from '../../src/settings/local-bridge.ts';

describe('local settings bridge', () => {
  it('binds actions to a specific trusted window and validates action fields', () => {
    const registry = TweakRegistry.create();
    assert.ok(registry.ok);
    const store = ConfigStore.createDefault();
    const controller = new SettingsController(store, registry.value, () => ({
      capabilities: PHASE0_FIXTURE_CAPABILITIES,
      protectedActivities: DEFAULT_PROTECTED_ACTIVITIES,
    }));
    const identity = { windowId: 1, exactUrl: 'aerisar://settings/index.html' };
    const sender = { windowId: 1, frameUrl: identity.exactUrl, isMainFrame: true };
    const bridge = new LocalSettingsBridge(controller, store, identity);
    assert.equal(bridge.dispatch({ ...sender, windowId: 2 }, { action: 'apply' }).ok, false);
    assert.equal(bridge.dispatch({ ...sender, isMainFrame: false }, { action: 'apply' }).ok, false);
    assert.equal(bridge.dispatch({ ...sender, frameUrl: 'https://discord.com/app' }, { action: 'apply' }).ok, false);
    assert.equal(bridge.dispatch(sender, { action: 'select', value: 'extreme', unsafe: true }).ok, false);
    assert.equal(bridge.dispatch(sender, { action: 'select', value: 'ram-altman' }).ok, false);
    assert.equal(bridge.dispatch(sender, { action: 'select', value: 'extreme' }).ok, true);
    assert.equal(store.getCommitted().selectedPreset, 'stock');
    assert.equal(bridge.dispatch(sender, { action: 'apply' }).ok, true);
    assert.equal(store.getCommitted().selectedPreset, 'extreme');
    assert.deepEqual(registry.getActiveIds(), []);
  });
});
