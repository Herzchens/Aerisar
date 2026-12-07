import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import { DisposableArchiveTransaction } from '../../src/compatibility/fixture-transaction.ts';
import type { TransactionStage } from '../../src/compatibility/recovery.ts';

const original = Buffer.from('synthetic stock archive');
const replacement = Buffer.from('synthetic aerisar archive');
const sha = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

describe('disposable archive transaction', () => {
  it('publishes and retains a verified replacement', () => {
    const fixture = DisposableArchiveTransaction.create(original);
    try {
      assert.equal(fixture.replace(replacement, sha(original), sha(replacement)).ok, true);
      assert.equal(fixture.currentDigest(), sha(replacement));
      assert.deepEqual(fixture.recover(), { ok: true, value: 'keep' });
    } finally {
      fixture.dispose();
    }
  });

  it('recovers a known previous archive after interruption', () => {
    for (const stage of ['prepared', 'backup-verified', 'replacement-published'] as const satisfies readonly TransactionStage[]) {
      const fixture = DisposableArchiveTransaction.create(original);
      try {
        const result = fixture.replace(replacement, sha(original), sha(replacement), (current) => {
          if (current === stage) {
            throw new Error('Injected interruption');
          }
        });
        assert.equal(result.ok, false);
        assert.equal(fixture.recover().ok, true);
        assert.equal(fixture.currentDigest(), sha(original));
      } finally {
        fixture.dispose();
      }
    }
  });

  it('refuses an untrusted replacement digest', () => {
    const fixture = DisposableArchiveTransaction.create(original);
    try {
      assert.equal(fixture.replace(replacement, sha(original), 'a'.repeat(64)).ok, false);
      assert.equal(fixture.currentDigest(), sha(original));
    } finally {
      fixture.dispose();
    }
  });
});
