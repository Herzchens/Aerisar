import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { CrashLoopGuard } from '../../src/compatibility/crash-loop.ts';
import { PolicyExecutionCoordinator } from '../../src/config/coordinator.ts';
import { FileConfigPersistence, loadConfigStoreFromFile } from '../../src/config/persistence.ts';
import { DEFAULT_CONFIG_V1 } from '../../src/config/schema.ts';
import { ok } from '../../src/contracts/result.ts';
import {
  DEFAULT_PROTECTED_ACTIVITIES,
  PHASE0_FIXTURE_CAPABILITIES,
} from '../../src/contracts/runtime.ts';
import { RingBufferLogger } from '../../src/logging/logger.ts';
import { createPhase1BuiltinTweaks } from '../../src/registry/builtin-tweaks.ts';
import { TweakRegistry } from '../../src/registry/registry.ts';
import type { TweakDefinition } from '../../src/registry/types.ts';

describe('Crash-loop Safe Mode policy, disk config persistence, and PolicyExecutionCoordinator', () => {
  it('latches Safe Mode after 3 incomplete boots without restart loops and requires explicit recovery', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aerisar-crash-'));
    try {
      let nowMs = 1_700_000_000_000;
      const guard = new CrashLoopGuard({
        stateDir: tmpDir,
        maxUnhealthyBoots: 3,
        windowMs: 60_000,
        stabilityResetMs: 15_000,
        now: () => nowMs,
      });

      // Normal healthy cycles must never trip crash-loop Safe Mode
      for (let i = 0; i < 5; i += 1) {
        const b = await guard.recordBootAttempt(nowMs);
        assert.equal(b.ok, true);
        if (b.ok) {
          assert.equal(b.value.safeModeActive, false);
        }
        nowMs += 2_000;
        const done = await guard.markStartupCompleted(nowMs);
        assert.equal(done.ok, true);
        nowMs += 1_000;
      }

      // Crash 1, 2, 3 (no markStartupCompleted called)
      for (let crash = 1; crash <= 3; crash += 1) {
        const res = await guard.recordBootAttempt(nowMs);
        assert.equal(res.ok, true);
        if (res.ok) {
          assert.equal(res.value.safeModeActive, false);
          assert.equal(res.value.shouldRestart, false);
        }
        nowMs += 5_000;
      }

      // 4th boot sees 3 prior incomplete boots inside window -> triggers Safe Mode (never restarts!)
      const latched = await guard.recordBootAttempt(nowMs);
      assert.equal(latched.ok, true);
      if (latched.ok) {
        assert.equal(latched.value.safeModeActive, true);
        assert.equal(latched.value.triggeredThisBoot, true);
        assert.equal(latched.value.shouldRestart, false);
        assert.equal(latched.value.incompleteCountInWindow, 3);
      }

      // Even after completing a Safe Mode boot, Safe Mode stays latched until stability window or manual reset
      nowMs += 2_000;
      const completedSafeBoot = await guard.markStartupCompleted(nowMs);
      assert.equal(completedSafeBoot.ok, true);
      if (completedSafeBoot.ok) {
        assert.equal(completedSafeBoot.value.safeModeLatched, true);
      }

      const tooEarlyRecover = await guard.recoverFromSafeMode('clean-recovery-verified', nowMs);
      assert.equal(tooEarlyRecover.ok, false);

      // Advance past stabilityResetMs -> clean recovery succeeds
      nowMs += 20_000;
      const cleanRecover = await guard.recoverFromSafeMode('clean-recovery-verified', nowMs);
      assert.equal(cleanRecover.ok, true);
      if (cleanRecover.ok) {
        assert.equal(cleanRecover.value.safeModeLatched, false);
      }

      // Sync parity check: sync incomplete boots also latch and manual-reset clears
      for (let i = 0; i < 4; i += 1) {
        guard.recordBootAttemptSync(nowMs + i * 1_000);
      }
      const syncBootAfter = guard.recordBootAttemptSync(nowMs + 4_000);
      assert.equal(syncBootAfter.ok, true);
      if (syncBootAfter.ok) {
        assert.equal(syncBootAfter.value.safeModeActive, true);
      }
      const manualRecover = await guard.recoverFromSafeMode('manual-reset', nowMs + 5_000);
      assert.equal(manualRecover.ok, true);
      if (manualRecover.ok) {
        assert.equal(manualRecover.value.safeModeLatched, false);
      }

      // Corrupt crash-state.json falls back gracefully instead of throwing
      await fs.writeFile(path.join(tmpDir, 'crash-state.json'), '{broken-json', 'utf8');
      const recoveredCorrupt = await guard.loadState();
      assert.equal(recoveredCorrupt.ok, true);
      if (recoveredCorrupt.ok) {
        assert.equal(recoveredCorrupt.value.recoveredFromCorrupt, true);
        assert.equal(recoveredCorrupt.value.state.safeModeLatched, false);
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('persists config atomically to disk, falls back on corruption, and wires ConfigStore to TweakRegistry', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aerisar-cfg-'));
    const configPath = path.join(tmpDir, 'nested', 'config.json');
    try {
      const initialLoad = loadConfigStoreFromFile({ filePath: configPath });
      assert.equal(initialLoad.ok, true);
      if (!initialLoad.ok) {
        return;
      }
      assert.equal(initialLoad.value.existed, false);
      assert.equal(initialLoad.value.usedFallback, false);
      assert.deepEqual(initialLoad.value.store.getCommitted(), DEFAULT_CONFIG_V1);

      let diagActive = false;
      const customProtected: TweakDefinition = {
        id: 'TEST-PROT',
        category: 'background-scheduling',
        title: 'Voice-guarded test tweak',
        description: 'Suspends while voice is active',
        maturity: 'verified-stable',
        supportedPlatforms: ['win32', 'linux', 'darwin'],
        supportedTopologies: ['stock'],
        prerequisites: ['CORE-000'],
        conflictsWith: [],
        protectedByActivities: ['voice'],
        restartRequired: false,
        defaultPresets: ['balanced'],
        memoryFirstEligible: false,
        rollbackNote: 'Instant revert',
        expectedEffect: 'None',
        apply: () => ok(undefined),
        revert: () => ok(undefined),
      };

      const registryRes = TweakRegistry.create([
        ...createPhase1BuiltinTweaks({
          onDiagnosticsActivate: () => {
            diagActive = true;
            return ok(undefined);
          },
          onDiagnosticsDeactivate: () => {
            diagActive = false;
            return ok(undefined);
          },
        }),
        customProtected,
      ]);
      assert.equal(registryRes.ok, true);
      if (!registryRes.ok) {
        return;
      }

      const logger = new RingBufferLogger();
      const coordinator = new PolicyExecutionCoordinator({
        store: initialLoad.value.store,
        registry: registryRes.value,
        capabilities: PHASE0_FIXTURE_CAPABILITIES,
        logger,
        protectedActivities: { ...DEFAULT_PROTECTED_ACTIVITIES, voice: 'inactive' },
        dryRun: false,
      });
      const bootSync = coordinator.start();
      assert.equal(bootSync.activeIds.includes('DIAG-001'), false);
      assert.equal(diagActive, false);

      // Update draft -> preview does NOT apply yet -> commit apply immediately wires to TweakRegistry + disk
      assert.equal(initialLoad.value.store.updateDraft({ selectedPreset: 'balanced' }).ok, true);
      assert.equal(diagActive, false);

      const applied = initialLoad.value.store.applyDraft(
        registryRes.value,
        PHASE0_FIXTURE_CAPABILITIES,
      );
      assert.equal(applied.ok, true);
      assert.equal(diagActive, true);
      assert.equal(registryRes.value.isActive('DIAG-001'), true);
      assert.equal(registryRes.value.isActive('TEST-PROT'), true);

      // Reload from disk in a new store instance and verify committed state persisted
      const reloaded = loadConfigStoreFromFile({ filePath: configPath });
      assert.equal(reloaded.ok, true);
      if (reloaded.ok) {
        assert.equal(reloaded.value.existed, true);
        assert.equal(reloaded.value.usedFallback, false);
        assert.equal(reloaded.value.store.getCommitted().selectedPreset, 'balanced');
      }

      // Protected activity transition automatically suspends TEST-PROT and restores on end
      const voiceOn = coordinator.updateProtectedActivities({ voice: 'active' });
      assert.equal(voiceOn.activeIds.includes('TEST-PROT'), false);
      assert.equal(voiceOn.activeIds.includes('DIAG-001'), true);

      const voiceOff = coordinator.updateProtectedActivities({ voice: 'inactive' });
      assert.equal(voiceOff.activeIds.includes('TEST-PROT'), true);

      // Forced Safe Mode reverts DIAG-001 & TEST-PROT while keeping persisted disk config untouched
      const forcedSafe = coordinator.setForcedSafeMode('Crash-loop Safe Mode');
      assert.equal(forcedSafe.resolution.safeModeActive, true);
      assert.equal(diagActive, false);
      assert.equal(registryRes.value.isActive('DIAG-001'), false);

      const persistenceCheck = new FileConfigPersistence({ filePath: configPath }).loadSync();
      assert.equal(persistenceCheck.ok, true);
      if (persistenceCheck.ok) {
        assert.equal(persistenceCheck.value.config.selectedPreset, 'balanced');
        assert.equal(persistenceCheck.value.config.safeMode, false);
      }

      coordinator.shutdown();
      assert.deepEqual(registryRes.value.getActiveIds(), []);

      // Corrupt config JSON on disk falls back cleanly to stock defaults
      await fs.writeFile(configPath, '{"schemaVersion":1,"__proto__":{"pwn":true}}', 'utf8');
      const corruptLoad = loadConfigStoreFromFile({ filePath: configPath });
      assert.equal(corruptLoad.ok, true);
      if (corruptLoad.ok) {
        assert.equal(corruptLoad.value.usedFallback, true);
        assert.deepEqual(corruptLoad.value.store.getCommitted(), DEFAULT_CONFIG_V1);
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
