import { PERFORMANCE_MODES, type PerformanceMode } from './modes.ts';

export type InteractionSource = 'user' | 'programmatic';

export const RAM_ALTMAN_REQUIRED_SWEEPS = 3;

const DETENT_INDEX: ReadonlyMap<PerformanceMode, number> = new Map(
  PERFORMANCE_MODES.map((mode, idx) => [mode, idx]),
);

interface ActiveSweepState {
  readonly startedAtExtreme: boolean;
  readonly lastIndex: number;
  readonly sawIntermediate: boolean;
}

export interface RamAltmanGestureSnapshot {
  readonly unlocked: boolean;
  readonly completedSweeps: number;
  readonly requiredSweeps: number;
  readonly sweepInProgress: boolean;
}

function getDetentIndex(mode: PerformanceMode): number {
  return DETENT_INDEX.get(mode) ?? -1;
}

export class RamAltmanGestureTracker {
  #unlocked: boolean;
  #completedSweeps = 0;
  #activeSweep: ActiveSweepState | null = null;

  constructor(initialUnlocked = false) {
    this.#unlocked = initialUnlocked;
  }

  getSnapshot(): RamAltmanGestureSnapshot {
    return {
      unlocked: this.#unlocked,
      completedSweeps: this.#completedSweeps,
      requiredSweeps: RAM_ALTMAN_REQUIRED_SWEEPS,
      sweepInProgress: this.#activeSweep !== null,
    };
  }

  beginDrag(source: InteractionSource, detent: PerformanceMode): RamAltmanGestureSnapshot {
    if (source !== 'user') {
      this.resetTransient();
      return this.getSnapshot();
    }

    if (this.#activeSweep !== null) {
      // Starting a new drag before the previous sweep completed cleanly is an interrupted sequence.
      this.resetTransient();
    }

    const index = getDetentIndex(detent);
    const extremeIndex = PERFORMANCE_MODES.length - 1;
    if (index === extremeIndex) {
      this.#activeSweep = {
        startedAtExtreme: true,
        lastIndex: extremeIndex,
        sawIntermediate: false,
      };
    } else {
      this.resetTransient();
    }

    return this.getSnapshot();
  }

  moveDrag(source: InteractionSource, detent: PerformanceMode): RamAltmanGestureSnapshot {
    if (source !== 'user') {
      this.resetTransient();
      return this.getSnapshot();
    }

    if (this.#activeSweep === null) {
      return this.getSnapshot();
    }

    const nextIndex = getDetentIndex(detent);
    if (nextIndex < 0) {
      this.resetTransient();
      return this.getSnapshot();
    }

    if (nextIndex > this.#activeSweep.lastIndex) {
      // Reversed direction mid-sweep: invalid sequence resets tracker.
      this.resetTransient();
      return this.getSnapshot();
    }

    const extremeIndex = PERFORMANCE_MODES.length - 1;
    const sawIntermediate =
      this.#activeSweep.sawIntermediate || (nextIndex > 0 && nextIndex < extremeIndex);

    this.#activeSweep = {
      startedAtExtreme: this.#activeSweep.startedAtExtreme,
      lastIndex: nextIndex,
      sawIntermediate,
    };

    return this.getSnapshot();
  }

  endDrag(source: InteractionSource, detent: PerformanceMode): RamAltmanGestureSnapshot {
    if (source !== 'user') {
      this.resetTransient();
      return this.getSnapshot();
    }

    if (this.#activeSweep === null) {
      return this.getSnapshot();
    }

    const finalIndex = getDetentIndex(detent);
    const isValidCompletion =
      this.#activeSweep.startedAtExtreme &&
      this.#activeSweep.sawIntermediate &&
      finalIndex === 0 &&
      finalIndex <= this.#activeSweep.lastIndex;

    this.#activeSweep = null;

    if (!isValidCompletion) {
      this.#completedSweeps = 0;
      return this.getSnapshot();
    }

    this.#completedSweeps += 1;
    if (this.#completedSweeps >= RAM_ALTMAN_REQUIRED_SWEEPS) {
      this.#unlocked = true;
    }

    return this.getSnapshot();
  }

  cancelDrag(): RamAltmanGestureSnapshot {
    this.resetTransient();
    return this.getSnapshot();
  }

  leaveSelector(): RamAltmanGestureSnapshot {
    this.resetTransient();
    return this.getSnapshot();
  }

  recordOrdinaryChange(): RamAltmanGestureSnapshot {
    this.resetTransient();
    return this.getSnapshot();
  }

  hydrateProgrammatic(): RamAltmanGestureSnapshot {
    this.resetTransient();
    return this.getSnapshot();
  }

  resetUnlock(): RamAltmanGestureSnapshot {
    this.#unlocked = false;
    this.resetTransient();
    return this.getSnapshot();
  }

  private resetTransient(): void {
    this.#activeSweep = null;
    this.#completedSweeps = 0;
  }
}
