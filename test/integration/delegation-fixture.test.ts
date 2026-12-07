import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import { StockDelegation, type StockDelegationAdapter } from '../../src/bootstrap/delegation.ts';
import { planUpdatePersistence } from '../../src/bootstrap/update-persistence.ts';
import type { ArchiveFingerprint, TopologyObservation } from '../../src/compatibility/topology.ts';
import { PHASE0_FIXTURE_CAPABILITIES } from '../../src/contracts/runtime.ts';

const hostVersion = 'fixture-host';
const stockBytes = Buffer.from('stock fixture');
const stockSha = createHash('sha256').update(stockBytes).digest('hex');
const wrapperSha = 'f'.repeat(64);
const catalog: readonly ArchiveFingerprint[] = [
  { hostVersion, sha256: stockSha, kind: 'stock' },
  { hostVersion, sha256: wrapperSha, kind: 'vencord' },
];

const observation: TopologyObservation = {
  primary: { state: 'present', sha256: wrapperSha },
  wrapped: { state: 'present', sha256: stockSha },
  stockBackup: { state: 'absent' },
};

describe('stock delegation fixture', () => {
  it('delegates to verified stock exactly once without replacing the wrapper', () => {
    let calls = 0;
    const adapter: StockDelegationAdapter<string> = {
      hostVersion,
      electronVersion: 'fixture-electron',
      verifyStartupContract: () => true,
      observeArchives: () => observation,
      readArchive: (slot) => {
        assert.equal(slot, 'wrapped');
        return stockBytes;
      },
      startPreservedStock: (slot, digest) => {
        calls += 1;
        assert.equal(slot, 'wrapped');
        assert.equal(digest, stockSha);
        return 'stock-started';
      },
    };
    const delegate = new StockDelegation<string>();
    assert.deepEqual(delegate.start(adapter, catalog), { ok: true, value: 'stock-started' });
    assert.equal(delegate.start(adapter, catalog).ok, false);
    assert.equal(calls, 1);
  });

  it('refuses changed archive content or topology before startup', () => {
    let calls = 0;
    const adapter: StockDelegationAdapter<void> = {
      hostVersion,
      electronVersion: 'fixture-electron',
      verifyStartupContract: () => true,
      observeArchives: () => observation,
      readArchive: () => Buffer.from('changed archive'),
      startPreservedStock: () => { calls += 1; },
    };
    assert.equal(new StockDelegation<void>().start(adapter, catalog).ok, false);
    let observations = 0;
    assert.equal(new StockDelegation<void>().start({
      ...adapter,
      readArchive: () => stockBytes,
      observeArchives: () => {
        observations += 1;
        return observations === 1 ? observation : { ...observation, wrapped: { state: 'absent' } };
      },
    }, catalog).ok, false);
    assert.equal(calls, 0);
  });
});

describe('update persistence planning', () => {
  it('waits for both native and wrapper update completion before offering a candidate', () => {
    const update = {
      previousHostVersion: 'old',
      currentHostVersion: hostVersion,
      nativeUpdateComplete: true,
      nativeModulesComplete: true,
      wrapperPersistenceComplete: true,
      topology: { kind: 'vencord', target: 'wrapped', stockSource: 'wrapped' } as const,
      capabilities: {
        ...PHASE0_FIXTURE_CAPABILITIES,
        topology: 'vencord' as const,
        hostVersion,
        electronVersion: 'fixture-electron',
      },
    };
    const verified = new Set([hostVersion]);
    assert.deepEqual(planUpdatePersistence(update, verified), { action: 'candidate', target: 'wrapped' });
    assert.equal(planUpdatePersistence({ ...update, wrapperPersistenceComplete: false }, verified).action, 'defer');
    assert.equal(planUpdatePersistence(update, new Set()).action, 'manual-repair');
  });
});
