import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import { createPatchCandidate } from '../../src/optimizer/fingerprint.ts';
import { applyRecordBatch, type RecordBatchOperation } from '../../src/optimizer/record-batch.ts';
import { ResourceGovernor } from '../../src/governor/activity.ts';
import { DEFAULT_PROTECTED_ACTIVITIES, type ProtectedActivityState } from '../../src/contracts/runtime.ts';

describe('offline patch candidate', () => {
  const original = 'function fixture() { return 1; }';
  const definition = {
    id: 'OPT-TEST',
    hostVersion: 'fixture-host',
    electronVersion: 'fixture-electron',
    originalSha256: createHash('sha256').update(original).digest('hex'),
    expectedLiteral: 'return 1;',
    replacementLiteral: 'return 2;',
  };
  const context = {
    hostVersion: definition.hostVersion,
    electronVersion: definition.electronVersion,
    safeMode: false,
    experimentalOptIn: true,
    conflictingTransform: false,
  };

  it('requires exact fingerprint and version, explicit opt-in and no conflict', () => {
    assert.equal(createPatchCandidate(original, definition, context).state, 'candidate');
    for (const blocked of [
      { ...context, safeMode: true },
      { ...context, experimentalOptIn: false },
      { ...context, conflictingTransform: true },
      { ...context, hostVersion: 'other' },
    ]) {
      assert.equal(createPatchCandidate(original, definition, blocked).source, original);
    }
    assert.equal(createPatchCandidate(original + ' ', definition, context).state, 'skipped');
  });

  it('rejects overlapping or ambiguous literal matches', () => {
    const source = 'aaa';
    assert.equal(createPatchCandidate(source, {
      ...definition,
      originalSha256: createHash('sha256').update(source).digest('hex'),
      expectedLiteral: 'aa',
    }, context).state, 'skipped');
  });
});

describe('synthetic record batch', () => {
  it('preserves original data and nested references, and avoids copies for no-op batches', () => {
    const nested = { value: 1 };
    const original = { a: nested, b: nested };
    assert.equal(applyRecordBatch(original, [{ kind: 'set', key: 'a', value: nested }]), original);
    const result = applyRecordBatch(original, [{ kind: 'delete', key: 'a' }]);
    assert.deepEqual(original, { a: nested, b: nested });
    assert.equal(result['b'], nested);
    assert.equal(Object.hasOwn(result, 'a'), false);
  });

  it('rejects prototype keys and accessor records without invoking getters', () => {
    assert.throws(() => applyRecordBatch({}, [{ kind: 'set', key: '__proto__', value: 1 }]));
    const record = Object.defineProperty({}, 'x', {
      enumerable: true,
      get: () => { throw new Error('getter invoked'); },
    });
    assert.throws(() => applyRecordBatch(record, []), /data properties/);
  });

  it('matches a repeated-copy reference implementation for synthetic batches', () => {
    let seed = 17;
    const random = (): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed;
    };
    for (let batch = 0; batch < 250; batch += 1) {
      const initial: Readonly<Record<string, number>> = { '10001': 1, '10002': 2 };
      const ops: RecordBatchOperation<number>[] = [];
      for (let i = 0; i < 100; i += 1) {
        const key = String(10000 + (random() % 40));
        ops.push(random() % 3 === 0
          ? { kind: 'delete', key }
          : { kind: 'set', key, value: random() % 100 });
      }
      let reference = { ...initial };
      for (const op of ops) {
        reference = { ...reference };
        if (op.kind === 'set') {
          reference[op.key] = op.value;
        } else {
          delete reference[op.key];
        }
      }
      assert.deepEqual(applyRecordBatch(initial, ops), reference);
      assert.deepEqual(initial, { '10001': 1, '10002': 2 });
    }
  });
});

describe('resource governor', () => {
  const inactive: ProtectedActivityState = {
    voice: 'inactive', stream: 'inactive', video: 'inactive', media: 'inactive',
    notification: 'inactive', gatewayHeartbeat: 'inactive', questUi: 'inactive', orionQuests: 'inactive',
  };
  it('settles before declaring observe-only eligibility and immediately blocks protected activity', () => {
    const governor = new ResourceGovernor(100, 1000);
    governor.observe({ state: 'tray-idle', observedAtMs: 0, protectedActivities: inactive });
    assert.equal(governor.evaluate(99).eligibleForDeferral, false);
    assert.equal(governor.evaluate(100).reason, 'observe-only');
    governor.observe({ state: 'tray-idle', observedAtMs: 101, protectedActivities: { ...inactive, orionQuests: 'active' } });
    assert.equal(governor.evaluate(101).reason, 'protected');
    governor.observe({ state: 'foreground', observedAtMs: 102, protectedActivities: inactive });
    assert.equal(governor.evaluate(102).reason, 'foreground');
  });

  it('fails closed on unknown activities, stale or non-monotonic observations', () => {
    const governor = new ResourceGovernor(0, 10);
    governor.observe({ state: 'background', observedAtMs: 10, protectedActivities: DEFAULT_PROTECTED_ACTIVITIES });
    assert.equal(governor.evaluate(10).reason, 'protected');
    governor.observe({ state: 'background', observedAtMs: 11, protectedActivities: inactive });
    assert.equal(governor.evaluate(22).reason, 'stale');
    assert.equal(governor.observe({ state: 'background', observedAtMs: 9, protectedActivities: inactive }), false);
    assert.equal(governor.evaluate(22).eligibleForDeferral, false);
  });
});
