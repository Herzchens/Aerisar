import { createHash } from 'node:crypto';
import type { ArchiveFingerprint, ArchiveSlot, TopologyObservation } from '../compatibility/topology.ts';
import { classifyTopology } from '../compatibility/topology.ts';
import { createAerisarError, type AerisarError } from '../contracts/errors.ts';
import { err, ok, type Result } from '../contracts/result.ts';

export interface StockDelegationAdapter<T> {
  readonly hostVersion: string;
  readonly electronVersion: string;
  // These are trusted adapter observations, never config or renderer assertions.
  readonly verifyStartupContract: () => boolean;
  readonly observeArchives: () => TopologyObservation;
  readonly readArchive: (slot: ArchiveSlot) => Uint8Array;
  // The adapter must delegate through the preserved stock runtime contract, without
  // overriding app paths, security options, GPU flags or native startup dependencies.
  readonly startPreservedStock: (slot: ArchiveSlot, expectedDigest: string) => T;
}

export class StockDelegation<T> {
  #attempted = false;

  start(
    adapter: StockDelegationAdapter<T>,
    catalog: readonly ArchiveFingerprint[],
  ): Result<T, AerisarError> {
    if (this.#attempted) {
      return err(createAerisarError('IO_FAILED', 'Native startup was already attempted', { recoverable: false }));
    }
    // Refuse reentrant calls even during adapter preflight. A failed attempt must be
    // recovered explicitly outside this delegate, not retried by calling startup again.
    this.#attempted = true;
    try {
      if (!adapter.hostVersion || !adapter.electronVersion || !adapter.verifyStartupContract()) {
        return err(createAerisarError('UNSUPPORTED_TOPOLOGY', 'Native startup contract unavailable'));
      }
      const observed = adapter.observeArchives();
      const topology = classifyTopology(adapter.hostVersion, observed, catalog);
      if (topology.kind === 'unknown') {
        return err(createAerisarError('UNSUPPORTED_TOPOLOGY', 'Cannot identify preserved stock archive'));
      }
      const stock = observed[topology.stockSource];
      if (stock.state !== 'present') {
        return err(createAerisarError('INTEGRITY_MISMATCH', 'Missing preserved stock identity'));
      }
      const archive = adapter.readArchive(topology.stockSource);
      const actual = createHash('sha256').update(archive).digest('hex');
      if (actual !== stock.sha256) {
        return err(createAerisarError('INTEGRITY_MISMATCH', 'Preserved stock archive changed'));
      }
      // Recheck observed layout before handoff. The production adapter must also
      // close the read-to-execution race using its verified file identity contract.
      const latest = adapter.observeArchives();
      const latestTopology = classifyTopology(adapter.hostVersion, latest, catalog);
      const latestStock = latest[topology.stockSource];
      if (
        latestTopology.kind !== topology.kind ||
        latestStock.state !== 'present' ||
        latestStock.sha256 !== stock.sha256 ||
        JSON.stringify(latest) !== JSON.stringify(observed)
      ) {
        return err(createAerisarError('INTEGRITY_MISMATCH', 'Archive topology changed before delegation'));
      }
      return ok(adapter.startPreservedStock(topology.stockSource, stock.sha256));
    } catch (cause: unknown) {
      return err(createAerisarError('IO_FAILED', 'Stock delegation failed; explicit recovery required', {
        cause,
        recoverable: false,
      }));
    }
  }
}
