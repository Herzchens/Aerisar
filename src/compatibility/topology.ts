import type { HostTopologyKind } from '../contracts/runtime.ts';

export type ArchiveSlot = 'primary' | 'wrapped' | 'stockBackup';
export type ArchiveKind = 'stock' | 'vencord' | 'aerisar' | 'openasar';

export type ArchiveObservation =
  | { readonly state: 'absent' }
  | { readonly state: 'unsafe' }
  | { readonly state: 'present'; readonly sha256: string };

export type TopologyObservation = Readonly<Record<ArchiveSlot, ArchiveObservation>>;

export interface ArchiveFingerprint {
  readonly sha256: string;
  readonly hostVersion: string;
  readonly kind: ArchiveKind;
}

export type TopologyDecision =
  | {
      readonly kind: 'unknown';
      readonly reason: 'invalid-catalog' | 'unsafe-archive' | 'unknown-archive' | 'unsupported-layout';
    }
  | {
      readonly kind: Exclude<HostTopologyKind, 'unknown'>;
      readonly target: 'primary' | 'wrapped';
      readonly stockSource: ArchiveSlot;
    };

const SHA256 = /^[a-f0-9]{64}$/;
const KINDS: readonly ArchiveKind[] = ['stock', 'vencord', 'aerisar', 'openasar'];
const SLOTS: readonly ArchiveSlot[] = ['primary', 'wrapped', 'stockBackup'];

// Catalog provenance must be verified independently. Logical slots are not live paths.
export function classifyTopology(
  hostVersion: string,
  observation: TopologyObservation,
  catalog: readonly ArchiveFingerprint[],
): TopologyDecision {
  const fingerprints = new Map<string, ArchiveKind>();
  if (hostVersion.trim().length === 0) {
    return { kind: 'unknown', reason: 'invalid-catalog' };
  }
  for (const entry of catalog) {
    if (
      !SHA256.test(entry.sha256) ||
      !KINDS.includes(entry.kind) ||
      entry.hostVersion.trim().length === 0
    ) {
      return { kind: 'unknown', reason: 'invalid-catalog' };
    }
    if (entry.hostVersion !== hostVersion) {
      continue;
    }
    if (fingerprints.has(entry.sha256)) {
      return { kind: 'unknown', reason: 'invalid-catalog' };
    }
    fingerprints.set(entry.sha256, entry.kind);
  }

  const resolved: Record<ArchiveSlot, ArchiveKind | null> = {
    primary: null,
    wrapped: null,
    stockBackup: null,
  };
  for (const slot of SLOTS) {
    const archive = observation[slot];
    if (archive.state === 'unsafe') {
      return { kind: 'unknown', reason: 'unsafe-archive' };
    }
    if (archive.state === 'absent') {
      continue;
    }
    const kind = SHA256.test(archive.sha256) ? fingerprints.get(archive.sha256) : undefined;
    if (kind === undefined) {
      return { kind: 'unknown', reason: 'unknown-archive' };
    }
    resolved[slot] = kind;
  }

  const { primary, wrapped, stockBackup } = resolved;
  if (primary === 'stock' && wrapped === null && stockBackup === null) {
    return { kind: 'stock', target: 'primary', stockSource: 'primary' };
  }
  if (primary === 'vencord' && wrapped === 'stock' && stockBackup === null) {
    return { kind: 'vencord', target: 'wrapped', stockSource: 'wrapped' };
  }
  if (primary === 'aerisar' && wrapped === null && stockBackup === 'stock') {
    return { kind: 'aerisar', target: 'primary', stockSource: 'stockBackup' };
  }
  if (primary === 'vencord' && wrapped === 'aerisar' && stockBackup === 'stock') {
    return { kind: 'combined', target: 'wrapped', stockSource: 'stockBackup' };
  }
  if (primary === 'openasar' && wrapped === null && stockBackup === 'stock') {
    return { kind: 'openasar-migration', target: 'primary', stockSource: 'stockBackup' };
  }
  return { kind: 'unknown', reason: 'unsupported-layout' };
}
