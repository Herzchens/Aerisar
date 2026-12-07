import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createOfflineRuntime } from '../../src/bootstrap/offline-runtime.ts';
import { evaluateReleaseReadiness, type ReleaseEvidence } from '../../src/packaging/release-gate.ts';
import { createReleaseManifest } from '../../src/packaging/manifest.ts';

describe('offline runtime integration', () => {
  it('shares a draft and never activates runtime changes while applying or cancelling settings', () => {
    const result = createOfflineRuntime();
    assert.ok(result.ok);
    const runtime = result.value;
    assert.equal(runtime.settings.selectPreset('extreme').ok, true);
    assert.equal(runtime.settings.snapshot().committed.selectedPreset, 'stock');
    assert.equal(runtime.settings.snapshot().draft.selectedPreset, 'extreme');
    assert.equal(runtime.settings.apply().ok, true);
    assert.equal(runtime.settings.snapshot().committed.selectedPreset, 'extreme');
    assert.equal(runtime.settings.snapshot().runtimeChangesApplied, false);
    assert.deepEqual(runtime.status(0).activeIds, []);
    assert.equal(runtime.settings.selectPreset('battery').ok, true);
    runtime.settings.cancel();
    assert.equal(runtime.settings.snapshot().draft.selectedPreset, 'extreme');
    assert.equal(runtime.settings.setOverride('OPT-001', 'enabled').ok, false);
  });

  it('unlocks the hidden preset only after three completed sweeps and cancels pending unlock', () => {
    const result = createOfflineRuntime();
    assert.ok(result.ok);
    const settings = result.value.settings;
    for (let i = 0; i < 3; i += 1) {
      settings.beginPresetDrag('extreme');
      settings.movePresetDrag('balanced');
      settings.endPresetDrag('stock');
      assert.equal(settings.snapshot().ramAltmanVisible, i === 2);
    }
    assert.equal(settings.selectPreset('ram-altman').ok, true);
    settings.cancel();
    assert.equal(settings.snapshot().ramAltmanVisible, false);
    assert.equal(settings.selectPreset('ram-altman').ok, false);
  });

  it('retains only bounded process samples and reports no unmeasured private bytes', () => {
    const result = createOfflineRuntime({ metricCapacity: 1 });
    assert.ok(result.ok);
    const runtime = result.value;
    assert.equal(runtime.sample(1, 'unknown', 1), true);
    assert.equal(runtime.sample(1, 'unknown', 2), true);
    const samples = runtime.status(2).metrics;
    assert.equal(samples.length, 1);
    assert.equal(samples[0]?.timestampMs, 2);
    assert.equal(samples[0]?.privateBytes, null);
    runtime.clearDiagnostics();
    assert.deepEqual(runtime.status(2).metrics, []);
  });
});

describe('release readiness', () => {
  const head = 'a'.repeat(40);
  const complete: ReleaseEvidence = {
    verifiedHead: head,
    signedHead: head,
    reviewedHead: head,
    ciHead: head,
    installationMatrixHead: head,
    rollbackMatrixHead: head,
    licenseAuditHead: head,
    maintainerApprovedHead: head,
  };
  const manifest = createReleaseManifest({
    version: '0.1.0',
    channel: 'beta',
    commitSha: head,
    supportedPlatforms: ['win32'],
    supportedDiscordHosts: ['1.0.9271'],
    supportedElectronRange: '>=33.0.0',
    artifacts: [{ filename: 'app.asar', sha256: 'b'.repeat(64), byteLength: 1 }],
  });

  it('rejects development fixtures and stale verification evidence', () => {
    assert.ok(manifest.ok);
    assert.equal(evaluateReleaseReadiness({ ...manifest.value, channel: 'dev' }, complete).ready, false);
    assert.deepEqual(
      evaluateReleaseReadiness(manifest.value, { ...complete, reviewedHead: 'b'.repeat(40) }).blockers,
      ['review'],
    );
  });
});
