import { PROTECTED_ACTIVITIES, type ProtectedActivityState } from '../contracts/runtime.ts';

export type WorkloadState = 'foreground' | 'background' | 'tray-idle';

export interface ActivityObservation {
  readonly state: WorkloadState;
  readonly observedAtMs: number;
  readonly protectedActivities: ProtectedActivityState;
}

export interface GovernorDecision {
  readonly state: WorkloadState;
  readonly eligibleForDeferral: boolean;
  readonly reason: 'foreground' | 'protected' | 'settling' | 'stale' | 'observe-only';
}

// Observer only: computes eligibility but never delays client work. All unknown protected
// activity states deny deferral. A foreground or protected transition clears hysteresis.
export class ResourceGovernor {
  readonly #settleMs: number;
  readonly #maxSampleAgeMs: number;
  #last: ActivityObservation | null = null;
  #eligibleSince: number | null = null;

  constructor(settleMs = 5_000, maxSampleAgeMs = 15_000) {
    if (
      !Number.isSafeInteger(settleMs) ||
      settleMs < 0 ||
      !Number.isSafeInteger(maxSampleAgeMs) ||
      maxSampleAgeMs <= 0
    ) {
      throw new RangeError('Invalid governor timing');
    }
    this.#settleMs = settleMs;
    this.#maxSampleAgeMs = maxSampleAgeMs;
  }

  observe(input: ActivityObservation): boolean {
    if (
      !Number.isSafeInteger(input.observedAtMs) ||
      input.observedAtMs < 0 ||
      (this.#last !== null && input.observedAtMs <= this.#last.observedAtMs) ||
      !['foreground', 'background', 'tray-idle'].includes(input.state)
    ) {
      this.#last = null;
      this.#eligibleSince = null;
      return false;
    }
    const protectedNow = PROTECTED_ACTIVITIES.some(
      (activity) => input.protectedActivities[activity] !== 'inactive',
    );
    const prior = this.#last;
    if (protectedNow || input.state === 'foreground') {
      this.#eligibleSince = null;
    } else if (
      prior === null ||
      input.state !== prior.state ||
      input.observedAtMs - prior.observedAtMs > this.#maxSampleAgeMs ||
      this.#eligibleSince === null
    ) {
      this.#eligibleSince = input.observedAtMs;
    }
    this.#last = {
      state: input.state,
      observedAtMs: input.observedAtMs,
      protectedActivities: { ...input.protectedActivities },
    };
    return true;
  }

  evaluate(nowMs: number): GovernorDecision {
    const last = this.#last;
    const state = last?.state ?? 'foreground';
    const blocked = (reason: GovernorDecision['reason']): GovernorDecision => ({
      state,
      eligibleForDeferral: false,
      reason,
    });
    if (
      last === null ||
      !Number.isSafeInteger(nowMs) ||
      nowMs < last.observedAtMs ||
      nowMs - last.observedAtMs > this.#maxSampleAgeMs
    ) {
      this.#eligibleSince = null;
      return blocked('stale');
    }
    if (state === 'foreground') {
      return blocked('foreground');
    }
    if (
      PROTECTED_ACTIVITIES.some((activity) => last.protectedActivities[activity] !== 'inactive')
    ) {
      return blocked('protected');
    }
    if (this.#eligibleSince === null || nowMs - this.#eligibleSince < this.#settleMs) {
      return blocked('settling');
    }
    // Eligibility is informational. No runtime work is actually deferred.
    return { state, eligibleForDeferral: true, reason: 'observe-only' };
  }
}
