import { randomUUID } from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createAerisarError, type AerisarError } from '../contracts/errors.ts';
import { assertSafeJsonStructure, isPlainObject } from '../contracts/ipc.ts';
import { err, ok, tryCatchAsync, type Result } from '../contracts/result.ts';
import {
  assertNoSymlinkFileInside,
  resolveSafeDirectoryPath,
  resolveSafeDirectoryPathSync,
} from './path-guards.ts';

export const CRASH_STATE_FILENAME = 'crash-state.json';

export interface CrashLoopPolicyOptions {
  readonly stateDir: string;
  readonly maxUnhealthyBoots?: number;
  readonly windowMs?: number;
  readonly stabilityResetMs?: number;
  readonly forbidLiveDiscord?: boolean;
  readonly now?: () => number;
}

export interface CrashLoopState {
  readonly schemaVersion: 1;
  readonly recentIncompleteBootTimestampsMs: readonly number[];
  readonly bootInProgressSinceMs: number | null;
  readonly safeModeLatched: boolean;
  readonly safeModeReason: string | null;
  readonly safeModeEnteredAtMs: number | null;
  readonly lastHealthyBootAtMs: number | null;
  readonly consecutiveHealthySafeBoots: number;
}

export interface BootAttemptDecision {
  readonly safeModeActive: boolean;
  readonly triggeredThisBoot: boolean;
  readonly shouldRestart: false; // Never create restart loops
  readonly reason: string | null;
  readonly incompleteCountInWindow: number;
  readonly state: CrashLoopState;
}

export const DEFAULT_MAX_UNHEALTHY_BOOTS = 3;
export const DEFAULT_CRASH_WINDOW_MS = 120_000;
export const DEFAULT_STABILITY_RESET_MS = 30_000;

function createInitialState(): CrashLoopState {
  return {
    schemaVersion: 1,
    recentIncompleteBootTimestampsMs: [],
    bootInProgressSinceMs: null,
    safeModeLatched: false,
    safeModeReason: null,
    safeModeEnteredAtMs: null,
    lastHealthyBootAtMs: null,
    consecutiveHealthySafeBoots: 0,
  };
}

function getErrCode(cause: unknown): string {
  return typeof cause === 'object' && cause !== null && 'code' in cause
    ? String((cause as { code: unknown }).code)
    : '';
}

function parseState(raw: unknown): CrashLoopState | null {
  if (!isPlainObject(raw) || raw['schemaVersion'] !== 1) {
    return null;
  }
  const rawTimestamps = raw['recentIncompleteBootTimestampsMs'];
  if (!Array.isArray(rawTimestamps)) {
    return null;
  }
  const timestamps: number[] = [];
  for (const item of rawTimestamps) {
    if (typeof item !== 'number' || !Number.isFinite(item) || item < 0) {
      return null;
    }
    timestamps.push(item);
  }
  const bootInProgressSinceMs =
    raw['bootInProgressSinceMs'] === null ||
    (typeof raw['bootInProgressSinceMs'] === 'number' &&
      Number.isFinite(raw['bootInProgressSinceMs']))
      ? raw['bootInProgressSinceMs']
      : null;
  const safeModeLatched =
    typeof raw['safeModeLatched'] === 'boolean' ? raw['safeModeLatched'] : false;
  const safeModeReason = typeof raw['safeModeReason'] === 'string' ? raw['safeModeReason'] : null;
  const safeModeEnteredAtMs =
    raw['safeModeEnteredAtMs'] === null ||
    (typeof raw['safeModeEnteredAtMs'] === 'number' && Number.isFinite(raw['safeModeEnteredAtMs']))
      ? raw['safeModeEnteredAtMs']
      : null;
  const lastHealthyBootAtMs =
    raw['lastHealthyBootAtMs'] === null ||
    (typeof raw['lastHealthyBootAtMs'] === 'number' && Number.isFinite(raw['lastHealthyBootAtMs']))
      ? raw['lastHealthyBootAtMs']
      : null;
  const consecutiveHealthySafeBoots =
    typeof raw['consecutiveHealthySafeBoots'] === 'number' &&
    Number.isInteger(raw['consecutiveHealthySafeBoots']) &&
    raw['consecutiveHealthySafeBoots'] >= 0
      ? raw['consecutiveHealthySafeBoots']
      : 0;

  return {
    schemaVersion: 1,
    recentIncompleteBootTimestampsMs: timestamps.slice(-16),
    bootInProgressSinceMs,
    safeModeLatched,
    safeModeReason,
    safeModeEnteredAtMs,
    lastHealthyBootAtMs,
    consecutiveHealthySafeBoots,
  };
}

export class CrashLoopGuard {
  readonly #stateDir: string;
  readonly #maxUnhealthyBoots: number;
  readonly #windowMs: number;
  readonly #stabilityResetMs: number;
  readonly #forbidLiveDiscord: boolean;
  readonly #now: () => number;
  #attempt: { readonly previous: CrashLoopState; readonly startedAtMs: number } | null = null;

  constructor(options: CrashLoopPolicyOptions) {
    this.#stateDir = options.stateDir;
    this.#maxUnhealthyBoots = Math.max(
      2,
      Math.min(10, Math.trunc(options.maxUnhealthyBoots ?? DEFAULT_MAX_UNHEALTHY_BOOTS)),
    );
    this.#windowMs = Math.max(5_000, Math.trunc(options.windowMs ?? DEFAULT_CRASH_WINDOW_MS));
    this.#stabilityResetMs = Math.max(
      1_000,
      Math.trunc(options.stabilityResetMs ?? DEFAULT_STABILITY_RESET_MS),
    );
    this.#forbidLiveDiscord = options.forbidLiveDiscord ?? true;
    this.#now = options.now ?? (() => Date.now());
  }

  async loadState(): Promise<
    Result<{ readonly state: CrashLoopState; readonly recoveredFromCorrupt: boolean }, AerisarError>
  > {
    const dirRes = await resolveSafeDirectoryPath(this.#stateDir, {
      forbidLiveDiscord: this.#forbidLiveDiscord,
      checkExistingFiles: [CRASH_STATE_FILENAME],
    });
    if (!dirRes.ok) {
      return dirRes;
    }

    const fileRes = await assertNoSymlinkFileInside(dirRes.value, CRASH_STATE_FILENAME);
    if (!fileRes.ok) {
      return fileRes;
    }

    try {
      const text = await fs.readFile(fileRes.value, 'utf8');
      const parsed: unknown = JSON.parse(text);
      const safe = assertSafeJsonStructure(parsed);
      if (!safe.ok) {
        return ok({ state: createInitialState(), recoveredFromCorrupt: true });
      }
      const validated = parseState(parsed);
      if (validated === null) {
        return ok({ state: createInitialState(), recoveredFromCorrupt: true });
      }
      return ok({ state: validated, recoveredFromCorrupt: false });
    } catch (cause: unknown) {
      if (getErrCode(cause) === 'ENOENT') {
        return ok({ state: createInitialState(), recoveredFromCorrupt: false });
      }
      return ok({ state: createInitialState(), recoveredFromCorrupt: true });
    }
  }

  private async saveState(state: CrashLoopState): Promise<Result<void, AerisarError>> {
    const dirRes = await resolveSafeDirectoryPath(this.#stateDir, {
      forbidLiveDiscord: this.#forbidLiveDiscord,
      checkExistingFiles: [CRASH_STATE_FILENAME],
    });
    if (!dirRes.ok) {
      return dirRes;
    }

    const mkRes = await tryCatchAsync(
      () => fs.mkdir(dirRes.value, { recursive: true }),
      (cause) =>
        createAerisarError('IO_FAILED', 'Failed to create crash state directory', { cause }),
    );
    if (!mkRes.ok) {
      return mkRes;
    }

    const targetPath = path.join(dirRes.value, CRASH_STATE_FILENAME);
    const tmpPath = path.join(dirRes.value, `.${CRASH_STATE_FILENAME}.${randomUUID()}.tmp`);
    try {
      const handle = await fs.open(tmpPath, 'w', 0o600);
      try {
        await handle.writeFile(`${JSON.stringify(state, null, 2)}\n`, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fs.rename(tmpPath, targetPath);
      return ok(undefined);
    } catch (cause: unknown) {
      await fs.rm(tmpPath, { force: true }).catch(() => undefined);
      return err(createAerisarError('IO_FAILED', 'Failed persisting crash-loop state', { cause }));
    }
  }

  async recordBootAttempt(nowMs = this.#now()): Promise<Result<BootAttemptDecision, AerisarError>> {
    const loaded = await this.loadState();
    if (!loaded.ok) {
      return loaded;
    }

    const prev = loaded.value.state;
    const pruned = prev.recentIncompleteBootTimestampsMs.filter(
      (ts) => ts <= nowMs && nowMs - ts <= this.#windowMs,
    );

    // If previous boot never marked startup completed, record that incomplete boot timestamp.
    const nextIncomplete = [...pruned];
    if (
      prev.bootInProgressSinceMs !== null &&
      nowMs - prev.bootInProgressSinceMs <= this.#windowMs
    ) {
      nextIncomplete.push(prev.bootInProgressSinceMs);
    }

    // If safe mode is already latched, stay latched (no flapping or restart loops) until explicit recovery.
    if (prev.safeModeLatched) {
      const nextState: CrashLoopState = {
        ...prev,
        recentIncompleteBootTimestampsMs: nextIncomplete.slice(-16),
        bootInProgressSinceMs: nowMs,
      };
      const saved = await this.saveState(nextState);
      if (!saved.ok) {
        return saved;
      }
      return ok({
        safeModeActive: true,
        triggeredThisBoot: false,
        shouldRestart: false,
        reason: prev.safeModeReason ?? 'Safe Mode latched from prior crash-loop protection',
        incompleteCountInWindow: nextState.recentIncompleteBootTimestampsMs.length,
        state: nextState,
      });
    }

    // Count incomplete previous boots + current boot only if threshold of failed boots already hit:
    // After 3 incomplete boots (e.g. crash 1, crash 2, crash 3 -> boot 4 enters Safe Mode!).
    const crashedCount = nextIncomplete.length;
    const hitThreshold = crashedCount >= this.#maxUnhealthyBoots;
    const reason = hitThreshold
      ? `Entered Safe Mode after ${crashedCount} unrecovered startup(s) within ${Math.round(this.#windowMs / 1000)}s`
      : null;

    const nextState: CrashLoopState = {
      schemaVersion: 1,
      recentIncompleteBootTimestampsMs: nextIncomplete.slice(-16),
      bootInProgressSinceMs: nowMs,
      safeModeLatched: hitThreshold,
      safeModeReason: reason,
      safeModeEnteredAtMs: hitThreshold ? nowMs : null,
      lastHealthyBootAtMs: prev.lastHealthyBootAtMs,
      consecutiveHealthySafeBoots: 0,
    };

    const saved = await this.saveState(nextState);
    if (!saved.ok) {
      return saved;
    }

    return ok({
      safeModeActive: hitThreshold,
      triggeredThisBoot: hitThreshold,
      shouldRestart: false,
      reason,
      incompleteCountInWindow: crashedCount,
      state: nextState,
    });
  }

  async markStartupCompleted(nowMs = this.#now()): Promise<Result<CrashLoopState, AerisarError>> {
    const loaded = await this.loadState();
    if (!loaded.ok) {
      return loaded;
    }
    const prev = loaded.value.state;

    const bootElapsedMs =
      prev.bootInProgressSinceMs !== null ? Math.max(0, nowMs - prev.bootInProgressSinceMs) : 0;

    // Normal healthy boot clears incomplete boot markers.
    // If Safe Mode was latched, keep safeModeLatched=true until explicit recovery condition!
    const nextState: CrashLoopState = prev.safeModeLatched
      ? {
          ...prev,
          bootInProgressSinceMs: null,
          lastHealthyBootAtMs: nowMs,
          consecutiveHealthySafeBoots:
            bootElapsedMs >= 0
              ? prev.consecutiveHealthySafeBoots + 1
              : prev.consecutiveHealthySafeBoots,
        }
      : {
          schemaVersion: 1,
          recentIncompleteBootTimestampsMs: [],
          bootInProgressSinceMs: null,
          safeModeLatched: false,
          safeModeReason: null,
          safeModeEnteredAtMs: null,
          lastHealthyBootAtMs: nowMs,
          consecutiveHealthySafeBoots: 0,
        };

    const saved = await this.saveState(nextState);
    if (!saved.ok) {
      return saved;
    }
    return ok(nextState);
  }

  async recoverFromSafeMode(
    recoveryMode: 'manual-reset' | 'clean-recovery-verified',
    nowMs = this.#now(),
  ): Promise<Result<CrashLoopState, AerisarError>> {
    const loaded = await this.loadState();
    if (!loaded.ok) {
      return loaded;
    }
    const prev = loaded.value.state;

    if (recoveryMode === 'clean-recovery-verified') {
      const elapsedSinceEnter =
        prev.safeModeEnteredAtMs !== null ? nowMs - prev.safeModeEnteredAtMs : 0;
      if (prev.consecutiveHealthySafeBoots < 1 || elapsedSinceEnter < this.#stabilityResetMs) {
        return err(
          createAerisarError(
            'CRASH_LOOP_SAFE_MODE',
            'Clean recovery threshold not yet met; remain in Safe Mode or perform explicit manual reset',
            {
              metadata: {
                healthySafeBoots: prev.consecutiveHealthySafeBoots,
                elapsedSinceEnterMs: elapsedSinceEnter,
                requiredStabilityMs: this.#stabilityResetMs,
              },
            },
          ),
        );
      }
    }

    const cleared: CrashLoopState = {
      schemaVersion: 1,
      recentIncompleteBootTimestampsMs: [],
      bootInProgressSinceMs: null,
      safeModeLatched: false,
      safeModeReason: null,
      safeModeEnteredAtMs: null,
      lastHealthyBootAtMs: nowMs,
      consecutiveHealthySafeBoots: 0,
    };

    const saved = await this.saveState(cleared);
    if (!saved.ok) {
      return saved;
    }
    return ok(cleared);
  }

  private resolveSafeStateDirSync(): Result<string, AerisarError> {
    return resolveSafeDirectoryPathSync(this.#stateDir, {
      forbidLiveDiscord: this.#forbidLiveDiscord,
      checkExistingFiles: [CRASH_STATE_FILENAME],
    });
  }

  private loadStateSync(): Result<CrashLoopState, AerisarError> {
    const dirRes = this.resolveSafeStateDirSync();
    if (!dirRes.ok) {
      return dirRes;
    }
    try {
      const text = fsSync.readFileSync(path.join(dirRes.value, CRASH_STATE_FILENAME), 'utf8');
      const parsed: unknown = JSON.parse(text);
      const safe = assertSafeJsonStructure(parsed);
      if (!safe.ok) {
        return ok(createInitialState());
      }
      return ok(parseState(parsed) ?? createInitialState());
    } catch (cause: unknown) {
      if (getErrCode(cause) === 'ENOENT') {
        return ok(createInitialState());
      }
      return ok(createInitialState());
    }
  }

  private saveStateSync(state: CrashLoopState): Result<void, AerisarError> {
    const dirRes = this.resolveSafeStateDirSync();
    if (!dirRes.ok) {
      return dirRes;
    }
    const targetPath = path.join(dirRes.value, CRASH_STATE_FILENAME);
    const tmpPath = path.join(dirRes.value, `.${CRASH_STATE_FILENAME}.${randomUUID()}.tmp`);
    try {
      fsSync.mkdirSync(dirRes.value, { recursive: true });
      const fd = fsSync.openSync(tmpPath, 'w', 0o600);
      try {
        fsSync.writeFileSync(fd, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
        fsSync.fsyncSync(fd);
      } finally {
        fsSync.closeSync(fd);
      }
      fsSync.renameSync(tmpPath, targetPath);
      return ok(undefined);
    } catch (cause: unknown) {
      try {
        fsSync.rmSync(tmpPath, { force: true });
      } catch {
        // Ignore cleanup failure
      }
      return err(createAerisarError('IO_FAILED', 'Failed writing crash-loop state', { cause }));
    }
  }

  recordBootAttemptSync(nowMs = this.#now()): Result<BootAttemptDecision, AerisarError> {
    const loaded = this.loadStateSync();
    if (!loaded.ok) {
      return loaded;
    }
    const prev = loaded.value;
    const pruned = prev.recentIncompleteBootTimestampsMs.filter(
      (ts) => ts <= nowMs && nowMs - ts <= this.#windowMs,
    );
    const nextIncomplete = [...pruned];
    if (
      prev.bootInProgressSinceMs !== null &&
      nowMs - prev.bootInProgressSinceMs <= this.#windowMs
    ) {
      nextIncomplete.push(prev.bootInProgressSinceMs);
    }

    if (prev.safeModeLatched) {
      const nextState: CrashLoopState = {
        ...prev,
        recentIncompleteBootTimestampsMs: nextIncomplete.slice(-16),
        bootInProgressSinceMs: nowMs,
      };
      const saved = this.saveStateSync(nextState);
      if (!saved.ok) {
        return saved;
      }
      this.#attempt = { previous: prev, startedAtMs: nowMs };
      return ok({
        safeModeActive: true,
        triggeredThisBoot: false,
        shouldRestart: false,
        reason: prev.safeModeReason ?? 'Safe Mode latched from prior crash-loop protection',
        incompleteCountInWindow: nextState.recentIncompleteBootTimestampsMs.length,
        state: nextState,
      });
    }

    const crashedCount = nextIncomplete.length;
    const hitThreshold = crashedCount >= this.#maxUnhealthyBoots;
    const reason = hitThreshold
      ? `Entered Safe Mode after ${crashedCount} unrecovered startup(s) within ${Math.round(this.#windowMs / 1000)}s`
      : null;

    const nextState: CrashLoopState = {
      schemaVersion: 1,
      recentIncompleteBootTimestampsMs: nextIncomplete.slice(-16),
      bootInProgressSinceMs: nowMs,
      safeModeLatched: hitThreshold,
      safeModeReason: reason,
      safeModeEnteredAtMs: hitThreshold ? nowMs : null,
      lastHealthyBootAtMs: prev.lastHealthyBootAtMs,
      consecutiveHealthySafeBoots: 0,
    };

    const saved = this.saveStateSync(nextState);
    if (!saved.ok) {
      return saved;
    }
    this.#attempt = { previous: prev, startedAtMs: nowMs };

    return ok({
      safeModeActive: hitThreshold,
      triggeredThisBoot: hitThreshold,
      shouldRestart: false,
      reason,
      incompleteCountInWindow: crashedCount,
      state: nextState,
    });
  }

  /**
   * Withdraws this process's boot attempt: a second launch that hands over to the running
   * instance is not a startup. A state another process has written since is left alone.
   */
  discardBootAttemptSync(): Result<void, AerisarError> {
    const attempt = this.#attempt;
    if (attempt === null) {
      return ok(undefined);
    }
    const loaded = this.loadStateSync();
    if (!loaded.ok) {
      return loaded;
    }
    if (loaded.value.bootInProgressSinceMs !== attempt.startedAtMs) {
      return ok(undefined);
    }
    this.#attempt = null;
    return this.saveStateSync(attempt.previous);
  }

  markStartupCompletedSync(nowMs = this.#now()): Result<CrashLoopState, AerisarError> {
    const loaded = this.loadStateSync();
    if (!loaded.ok) {
      return loaded;
    }
    const prev = loaded.value;
    const bootElapsedMs =
      prev.bootInProgressSinceMs !== null ? Math.max(0, nowMs - prev.bootInProgressSinceMs) : 0;

    const nextState: CrashLoopState = prev.safeModeLatched
      ? {
          ...prev,
          bootInProgressSinceMs: null,
          lastHealthyBootAtMs: nowMs,
          consecutiveHealthySafeBoots:
            bootElapsedMs >= 0
              ? prev.consecutiveHealthySafeBoots + 1
              : prev.consecutiveHealthySafeBoots,
        }
      : {
          schemaVersion: 1,
          recentIncompleteBootTimestampsMs: [],
          bootInProgressSinceMs: null,
          safeModeLatched: false,
          safeModeReason: null,
          safeModeEnteredAtMs: null,
          lastHealthyBootAtMs: nowMs,
          consecutiveHealthySafeBoots: 0,
        };

    const saved = this.saveStateSync(nextState);
    if (!saved.ok) {
      return saved;
    }
    return ok(nextState);
  }
}
