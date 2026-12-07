import type { TopologyDecision } from '../compatibility/topology.ts';
import type { RuntimeCapabilities } from '../contracts/runtime.ts';

export interface HostUpdateObservation {
  readonly previousHostVersion: string;
  readonly currentHostVersion: string;
  readonly nativeUpdateComplete: boolean;
  readonly nativeModulesComplete: boolean;
  readonly wrapperPersistenceComplete: boolean;
  readonly topology: TopologyDecision;
  readonly capabilities: RuntimeCapabilities;
}

export type UpdatePersistenceDecision =
  | { readonly action: 'none'; readonly reason: 'same-host' | 'already-present' }
  | { readonly action: 'defer'; readonly reason: 'native-update' | 'wrapper-update' }
  | { readonly action: 'manual-repair'; readonly reason: 'unknown-topology' | 'unsupported-host' }
  | { readonly action: 'candidate'; readonly target: 'primary' | 'wrapped' };

// Only a candidate plan: no listener, timer, archive write or automatic update.
export function planUpdatePersistence(
  update: HostUpdateObservation,
  verifiedHosts: ReadonlySet<string>,
): UpdatePersistenceDecision {
  if (!update.nativeUpdateComplete || !update.nativeModulesComplete) {
    return { action: 'defer', reason: 'native-update' };
  }
  if (!update.wrapperPersistenceComplete) {
    return { action: 'defer', reason: 'wrapper-update' };
  }
  if (update.topology.kind === 'unknown' || update.capabilities.topology !== update.topology.kind) {
    return { action: 'manual-repair', reason: 'unknown-topology' };
  }
  if (
    !update.currentHostVersion ||
    update.capabilities.hostVersion !== update.currentHostVersion ||
    update.capabilities.electronVersion === null ||
    !verifiedHosts.has(update.currentHostVersion)
  ) {
    return { action: 'manual-repair', reason: 'unsupported-host' };
  }
  if (update.topology.kind === 'aerisar' || update.topology.kind === 'combined') {
    return { action: 'none', reason: 'already-present' };
  }
  if (update.previousHostVersion === update.currentHostVersion) {
    return { action: 'none', reason: 'same-host' };
  }
  if (update.topology.kind !== 'stock' && update.topology.kind !== 'vencord') {
    return { action: 'manual-repair', reason: 'unknown-topology' };
  }
  return { action: 'candidate', target: update.topology.target };
}
