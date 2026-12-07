import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { RAM_ALTMAN_LABELS } from '../../src/config/modes.ts';
import { RamAltmanGestureTracker } from '../../src/config/ram-altman.ts';

function performFullSweep(
  tracker: RamAltmanGestureTracker,
): ReturnType<RamAltmanGestureTracker['endDrag']> {
  tracker.beginDrag('user', 'extreme');
  tracker.moveDrag('user', 'performance');
  tracker.moveDrag('user', 'balanced');
  tracker.moveDrag('user', 'efficiency');
  tracker.moveDrag('user', 'battery');
  tracker.moveDrag('user', 'stock');
  return tracker.endDrag('user', 'stock');
}

describe('RAM Altman hidden preset gesture unlock', () => {
  it('unlocks strictly after three deliberate user sweeps from extreme to stock', () => {
    const tracker = new RamAltmanGestureTracker(false);

    const s1 = performFullSweep(tracker);
    assert.equal(s1.unlocked, false);
    assert.equal(s1.completedSweeps, 1);

    const s2 = performFullSweep(tracker);
    assert.equal(s2.unlocked, false);
    assert.equal(s2.completedSweeps, 2);

    const s3 = performFullSweep(tracker);
    assert.equal(s3.unlocked, true);
    assert.equal(s3.completedSweeps, 3);

    // Resetting re-locks cleanly
    const reset = tracker.resetUnlock();
    assert.equal(reset.unlocked, false);
    assert.equal(reset.completedSweeps, 0);
  });

  it('resets transient sweeps on leaving selector, pointer cancel, reverse direction, or non-extreme start', () => {
    const tracker = new RamAltmanGestureTracker(false);

    performFullSweep(tracker);
    performFullSweep(tracker);
    assert.equal(tracker.getSnapshot().completedSweeps, 2);

    // Interrupted sequence resets progress
    tracker.beginDrag('user', 'extreme');
    tracker.moveDrag('user', 'balanced');
    const interrupted = tracker.endDrag('user', 'balanced');
    assert.equal(interrupted.completedSweeps, 0);
    assert.equal(interrupted.unlocked, false);

    // Leave selector resets after 2 sweeps
    performFullSweep(tracker);
    performFullSweep(tracker);
    assert.equal(tracker.leaveSelector().completedSweeps, 0);

    // Cancel drag resets after 2 sweeps
    performFullSweep(tracker);
    performFullSweep(tracker);
    tracker.beginDrag('user', 'extreme');
    tracker.moveDrag('user', 'efficiency');
    assert.equal(tracker.cancelDrag().completedSweeps, 0);

    // Reversing direction mid-drag resets
    performFullSweep(tracker);
    tracker.beginDrag('user', 'extreme');
    tracker.moveDrag('user', 'balanced');
    const reversed = tracker.moveDrag('user', 'performance');
    assert.equal(reversed.completedSweeps, 0);
    assert.equal(reversed.sweepInProgress, false);

    // Starting at non-extreme or clicking extreme then jumping/releasing at stock never counts
    tracker.beginDrag('user', 'extreme');
    assert.equal(tracker.endDrag('user', 'extreme').completedSweeps, 0);
    tracker.beginDrag('user', 'extreme');
    assert.equal(tracker.endDrag('user', 'stock').completedSweeps, 0);
    tracker.beginDrag('user', 'extreme');
    tracker.moveDrag('user', 'stock');
    assert.equal(tracker.endDrag('user', 'stock').completedSweeps, 0);
    tracker.beginDrag('user', 'stock');
    assert.equal(tracker.endDrag('user', 'stock').completedSweeps, 0);
    tracker.beginDrag('user', 'performance');
    tracker.moveDrag('user', 'stock');
    assert.equal(tracker.endDrag('user', 'stock').completedSweeps, 0);

    // Repeated move events on the same detent still count as valid monotonic drag
    tracker.beginDrag('user', 'extreme');
    tracker.moveDrag('user', 'balanced');
    tracker.moveDrag('user', 'balanced');
    tracker.moveDrag('user', 'stock');
    assert.equal(tracker.endDrag('user', 'stock').completedSweeps, 1);

    // Starting a new drag while previous drag never completed resets accumulated sweeps
    tracker.beginDrag('user', 'extreme');
    tracker.moveDrag('user', 'balanced');
    const restarted = tracker.beginDrag('user', 'extreme');
    assert.equal(restarted.completedSweeps, 0);
    assert.equal(restarted.sweepInProgress, true);
    tracker.cancelDrag();

    // Ordinary clicks / keyboard stepping reset transient sweeps and never advance unlock
    performFullSweep(tracker);
    performFullSweep(tracker);
    assert.equal(tracker.getSnapshot().completedSweeps, 2);
    const ordinary = tracker.recordOrdinaryChange();
    assert.equal(ordinary.completedSweeps, 0);
    assert.equal(ordinary.unlocked, false);
  });

  it('never advances on programmatic hydration or programmatic drags', () => {
    const tracker = new RamAltmanGestureTracker(false);

    performFullSweep(tracker);
    performFullSweep(tracker);
    assert.equal(tracker.getSnapshot().completedSweeps, 2);

    // Programmatic hydration clears transient progress and stays locked
    const hydrated = tracker.hydrateProgrammatic();
    assert.equal(hydrated.completedSweeps, 0);
    assert.equal(hydrated.unlocked, false);

    // Programmatic drags never count
    for (let i = 0; i < 4; i += 1) {
      tracker.beginDrag('programmatic', 'extreme');
      tracker.moveDrag('programmatic', 'stock');
      tracker.endDrag('programmatic', 'stock');
    }
    assert.equal(tracker.getSnapshot().unlocked, false);
  });

  it('exposes exact Vietnamese and English localization strings', () => {
    assert.equal(
      RAM_ALTMAN_LABELS.descriptionVi,
      'Tối ưu RAM tối đa (phần dư ra sẽ được gửi tới Sam Altman 🐧)',
    );
    assert.equal(
      RAM_ALTMAN_LABELS.descriptionEn,
      'Maximum RAM optimization (any spare memory will be sent to Sam Altman 🐧)',
    );
  });
});
