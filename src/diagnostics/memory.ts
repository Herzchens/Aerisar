// Allocation and retained-memory diagnostics. Both are read-only and user-initiated: no
// forced GC, no heap snapshots, no object contents. The sampling heap profiler reports the
// sampled allocations made since start that are still alive when it stops.
import type { DiagnosticsSnapshot, MetricField } from './collector.ts';

export interface ProcessGrowth {
  readonly role: string;
  readonly processGeneration: string;
  readonly samples: number;
  readonly spanMs: number;
  readonly workingSetDeltaBytes: number | null;
  readonly privateDeltaBytes: number | null;
  readonly heapUsedDeltaBytes: number | null;
}

function delta(first: MetricField, last: MetricField): number | null {
  return first.available && last.available ? last.value - first.value : null;
}

/** First-to-latest change per process generation; recycled PIDs are never compared. */
export function summarizeGrowth(snapshots: readonly DiagnosticsSnapshot[]): ProcessGrowth[] {
  const seen = new Map<string, { at: number; entry: DiagnosticsSnapshot['processes'][number] }[]>();
  for (const snapshot of snapshots) {
    for (const entry of snapshot.processes) {
      const list = seen.get(entry.processGeneration) ?? [];
      list.push({ at: snapshot.monotonicMs, entry });
      seen.set(entry.processGeneration, list);
    }
  }
  return [...seen].flatMap(([processGeneration, list]) => {
    const first = list[0];
    const last = list.at(-1);
    if (first === undefined || last === undefined || list.length < 2) {
      return [];
    }
    const { memory: before } = first.entry;
    const { memory: after } = last.entry;
    return [
      {
        role: last.entry.role,
        processGeneration,
        samples: list.length,
        spanMs: last.at - first.at,
        workingSetDeltaBytes: delta(before.workingSetBytes, after.workingSetBytes),
        privateDeltaBytes: delta(before.privateCommitBytes, after.privateCommitBytes),
        heapUsedDeltaBytes: delta(before.heapUsedBytes, after.heapUsedBytes),
      },
    ];
  });
}

export interface DebuggerLike {
  isAttached(): boolean;
  attach(): void;
  detach(): void;
  sendCommand(method: string, params?: Record<string, unknown>): Promise<unknown>;
}

export interface SamplingTarget {
  readonly debugger?: DebuggerLike;
  isDestroyed?(): boolean;
  isCurrentlyAudible?(): boolean;
}

export interface AllocationReport {
  readonly durationMs: number;
  /** Sampled estimate, not an exact byte count. */
  readonly retainedBytes: number;
  readonly sites: readonly { readonly site: string; readonly bytes: number }[];
}

export type SamplingStart = 'started' | 'busy' | 'protected' | 'unavailable';

interface ProfileNode {
  readonly callFrame?: { functionName?: string; url?: string; lineNumber?: number };
  readonly selfSize?: number;
  readonly children?: readonly ProfileNode[];
}

const SAMPLING_INTERVAL_BYTES = 32_768;
const MAX_DURATION_MS = 120_000;
const MAX_NODES = 100_000;
const TOP_SITES = 20;

function summarize(head: ProfileNode, durationMs: number): AllocationReport {
  const sites = new Map<string, number>();
  const pending: ProfileNode[] = [head];
  let retainedBytes = 0;
  for (let visited = 0; visited < MAX_NODES && pending.length > 0; visited += 1) {
    const node = pending.pop() as ProfileNode;
    pending.push(...(node.children ?? []));
    const bytes = node.selfSize ?? 0;
    if (bytes <= 0) {
      continue;
    }
    retainedBytes += bytes;
    const { functionName, url, lineNumber } = node.callFrame ?? {};
    // Keep the script's file name only; full URLs can carry identifiers.
    const file = (url ?? '').split(/[?#]/)[0]?.split('/').at(-1) ?? '';
    const location = file === '' ? '(native)' : `${file}:${(lineNumber ?? 0) + 1}`;
    const site = `${functionName === '' ? '(anonymous)' : functionName} ${location}`;
    sites.set(site, (sites.get(site) ?? 0) + bytes);
  }
  return {
    durationMs,
    retainedBytes,
    sites: [...sites]
      .toSorted((a, b) => b[1] - a[1])
      .slice(0, TOP_SITES)
      .map(([site, bytes]) => ({ site, bytes })),
  };
}

function scheduleTimeout(callback: () => void, delayMs: number): () => void {
  const timer = setTimeout(callback, delayMs);
  timer.unref?.();
  return () => clearTimeout(timer);
}

export function createAllocationSampler(options: {
  readonly target: () => SamplingTarget | null;
  readonly now?: () => number;
  readonly schedule?: (callback: () => void, delayMs: number) => () => void;
}): { start: () => Promise<SamplingStart>; stop: () => Promise<AllocationReport | null> } {
  const now = options.now ?? Date.now;
  const schedule = options.schedule ?? scheduleTimeout;
  let session: { debug: DebuggerLike; startedAt: number; cancel: () => void } | null = null;
  let finished: Promise<AllocationReport | null> | null = null;
  let starting = false;

  const detach = (debug: DebuggerLike): void => {
    try {
      debug.detach();
    } catch {
      // Already detached, for example because the window closed.
    }
  };

  const finish = async (): Promise<AllocationReport | null> => {
    const active = session;
    if (active === null) {
      return null;
    }
    session = null;
    active.cancel();
    try {
      const result = (await active.debug.sendCommand('HeapProfiler.stopSampling')) as {
        profile?: { head?: ProfileNode };
      };
      const head = result.profile?.head;
      return head === undefined ? null : summarize(head, now() - active.startedAt);
    } catch {
      return null;
    } finally {
      detach(active.debug);
    }
  };

  return {
    start: async () => {
      if (session !== null || starting) {
        return 'busy';
      }
      const target = options.target();
      const debug = target?.debugger;
      if (target === null || debug === undefined || target.isDestroyed?.() === true) {
        return 'unavailable';
      }
      if (target.isCurrentlyAudible?.() === true) {
        return 'protected';
      }
      // A debugger someone else attached is never taken over.
      if (debug.isAttached()) {
        return 'unavailable';
      }
      starting = true;
      finished = null;
      try {
        debug.attach();
        await debug.sendCommand('HeapProfiler.startSampling', {
          samplingInterval: SAMPLING_INTERVAL_BYTES,
        });
      } catch {
        detach(debug);
        return 'unavailable';
      } finally {
        starting = false;
      }
      const cancel = schedule(() => {
        finished = finish();
      }, MAX_DURATION_MS);
      session = { debug, startedAt: now(), cancel };
      return 'started';
    },
    stop: async () => {
      if (session !== null) {
        return finish();
      }
      const report = finished;
      finished = null;
      return report;
    },
  };
}
