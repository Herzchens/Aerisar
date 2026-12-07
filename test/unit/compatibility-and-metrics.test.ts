import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { decideRecovery, planReplacement, requiresSafeMode } from '../../src/compatibility/recovery.ts';
import { classifyTopology, type ArchiveFingerprint, type ArchiveObservation } from '../../src/compatibility/topology.ts';
import { privateBytesDelta, ProcessMetricBuffer, type ProcessMetricSample } from '../../src/diagnostics/metrics.ts';

const stock = 'a'.repeat(64);
const vencord = 'b'.repeat(64);
const aerisar = 'c'.repeat(64);
const host = 'fixture';
const catalog: readonly ArchiveFingerprint[] = [
  { sha256: stock, hostVersion: host, kind: 'stock' },
  { sha256: vencord, hostVersion: host, kind: 'vencord' },
  { sha256: aerisar, hostVersion: host, kind: 'aerisar' },
];
const absent: ArchiveObservation = { state: 'absent' };
const present = (sha256: string): ArchiveObservation => ({ state: 'present', sha256 });

describe('compatibility decisions', () => {
  it('preserves the Vencord wrapper and records the original stock source', () => {
    const topology = classifyTopology(
      host,
      { primary: present(vencord), wrapped: present(stock), stockBackup: absent },
      catalog,
    );
    assert.deepEqual(planReplacement(topology), {
      target: 'wrapped',
      stockSource: 'wrapped',
      preserveStockFirst: true,
    });
  });

  it('refuses duplicate fingerprints, unknown hosts and missing stock backups', () => {
    const layout = { primary: present(aerisar), wrapped: absent, stockBackup: absent };
    assert.equal(classifyTopology(host, layout, catalog).kind, 'unknown');
    assert.equal(classifyTopology('other', layout, catalog).kind, 'unknown');
    assert.equal(classifyTopology(host, layout, [...catalog, ...catalog]).kind, 'unknown');
    assert.equal(planReplacement(classifyTopology(host, layout, catalog)), null);
  });

  it('restores only a verified previous archive and refuses unknown target identity', () => {
    const journal = {
      stage: 'replacement-published' as const,
      previousDigest: stock,
      replacementDigest: aerisar,
      stockDigest: stock,
    };
    assert.equal(decideRecovery(journal, aerisar, stock, stock), 'restore-previous');
    assert.equal(decideRecovery(journal, vencord, stock, stock), 'manual-repair');
    assert.equal(decideRecovery(journal, aerisar, stock, null), 'manual-repair');
    assert.equal(decideRecovery({ ...journal, stage: 'committed' }, aerisar, stock, stock), 'keep');
  });

  it('counts distinct failed generations and resets at a completed launch', () => {
    const attempts = [1, 2, 3].map((n) => ({
      generation: String(n),
      startedAtMs: n,
      completed: false,
    }));
    assert.equal(requiresSafeMode(attempts, 10), true);
    assert.equal(requiresSafeMode(attempts.map((a) => ({ ...a, generation: 'same' })), 10), false);
    assert.equal(requiresSafeMode([...attempts, { generation: '4', startedAtMs: 4, completed: true }], 10), false);
  });
});

describe('bounded diagnostics', () => {
  const sample: ProcessMetricSample = {
    pid: 1,
    generation: 1,
    role: 'renderer',
    timestampMs: 1,
    cpuPercent: null,
    privateBytes: 100,
    workingSetBytes: null,
    jsHeapUsedBytes: null,
  };

  it('evicts old observations, strips unknown data and rejects invalid counters', () => {
    const buffer = new ProcessMetricBuffer(2);
    const extra = { ...sample, secret: 'not retained' };
    assert.equal(buffer.record(extra), true);
    assert.equal(buffer.record({ ...sample, timestampMs: 2 }), true);
    assert.equal(buffer.record({ ...sample, timestampMs: 3 }), true);
    assert.equal(buffer.record({ ...sample, privateBytes: -1 }), false);
    assert.deepEqual(buffer.snapshot().map((s) => s.timestampMs), [2, 3]);
    assert.equal(Object.hasOwn(buffer.snapshot()[0] ?? {}, 'secret'), false);
  });

  it('does not compare different process generations', () => {
    assert.equal(privateBytesDelta(sample, { ...sample, timestampMs: 2, privateBytes: 120 }), 20);
    assert.equal(privateBytesDelta(sample, { ...sample, timestampMs: 2, generation: 2 }), null);
  });
});
